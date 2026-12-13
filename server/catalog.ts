// The model catalogue. dsh's SDK protocol has no model listing, but its ACP profile reports the
// live provider/model choices and reasoning efforts on `session/new`. A short-lived ACP process in
// an empty temporary directory reads them and is closed at once.

import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderCatalog, ProviderLaunch, ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";

import { dshHome, removeSession } from "./history.ts";
import { JsonRpcPeer } from "./jsonrpc.ts";
import { describe } from "./runtime.ts";

const CATALOG_TIMEOUT_MS = 45_000;

/** A Paseo model id is `<dsh provider route>/<model>`, for example `deepseek-official/deepseek-flash`. */
export function splitModelId(id: string): { provider: string; model: string } | null {
  const index = id.indexOf("/");
  if (index <= 0 || index === id.length - 1) return null;
  return { provider: id.slice(0, index), model: id.slice(index + 1) };
}

interface AcpSelectOption {
  value?: unknown;
  name?: unknown;
  description?: unknown;
  options?: AcpSelectOption[];
  group?: unknown;
}

/** Paseo catalogue entries from the ACP `configOptions` of a new session. */
export function catalogFromConfigOptions(configOptions: unknown): ProviderCatalog {
  const options = Array.isArray(configOptions) ? (configOptions as Record<string, any>[]) : [];
  const modelOption = options.find((option) => option?.id === "model");
  const effortOption = options.find((option) => option?.id === "reasoning_effort");
  const models: ProviderModel[] = [];
  const visit = (entries: AcpSelectOption[] | undefined) => {
    for (const entry of entries ?? []) {
      if (Array.isArray(entry.options)) visit(entry.options);
      else if (typeof entry.value === "string") {
        const id = acpModelToId(entry.value);
        if (id) models.push({ id, label: typeof entry.name === "string" ? entry.name : id, ...(typeof entry.description === "string" ? { description: entry.description } : {}) });
      }
    }
  };
  visit(modelOption?.options);
  const thinkingOptions: ProviderThinkingOption[] = [];
  const efforts: AcpSelectOption[] = Array.isArray(effortOption?.options) ? effortOption.options : [];
  for (const entry of efforts) {
    if (typeof entry.value === "string") thinkingOptions.push({ id: entry.value, label: typeof entry.name === "string" ? entry.name : entry.value });
  }
  const defaultModel = typeof modelOption?.currentValue === "string" ? acpModelToId(modelOption.currentValue) ?? undefined : undefined;
  const defaultThinking = typeof effortOption?.currentValue === "string" ? effortOption.currentValue : undefined;
  return {
    models: models.map((model) => ({ ...model, ...(model.id === defaultModel ? { isDefault: true } : {}), ...(thinkingOptions.length ? { thinkingOptions, ...(defaultThinking ? { defaultThinkingOptionId: defaultThinking } : {}) } : {}) })),
    modes: [],
    thinkingOptions,
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultThinking ? { defaultThinkingOption: defaultThinking } : {}),
  };
}

/** dsh's ACP model value is a JSON array `["<provider>","<model>"]`. */
export function acpModelToId(value: string): string | null {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((part) => typeof part === "string" && part)) {
      return `${parsed[0]}/${parsed[1]}`;
    }
  } catch {
    // not a JSON pair
  }
  return null;
}

export async function readCatalog(launch: ProviderLaunch, signal?: AbortSignal): Promise<ProviderCatalog> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-dsh-catalog-"));
  let child: ChildProcess | null = null;
  try {
    child = spawnProcess(launch.command, [...launch.args, "--profile", "acp"], { cwd: dir, env: launch.env, stdio: "pipe" }) as ChildProcess;
    child.stderr?.resume();
    const peer = new JsonRpcPeer({ input: child.stdout!, output: child.stdin! });
    const exited = new Promise<never>((_, reject) => child!.once("error", reject));
    const abort = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(new Error("canceled"));
      signal?.addEventListener("abort", () => reject(new Error("canceled")), { once: true });
    });
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), CATALOG_TIMEOUT_MS).unref());
    const work = (async () => {
      await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "paseo-deepseek", version: "0.1.0" } });
      const session = await peer.request<{ sessionId: string; configOptions?: unknown }>("session/new", { cwd: dir, mcpServers: [] });
      await peer.request("session/close", { sessionId: session.sessionId }).catch(() => undefined);
      // dsh keeps a closed session on disk; this throwaway one is removed.
      await removeSession(dshHome(launch.env), session.sessionId).catch(() => undefined);
      return catalogFromConfigOptions(session.configOptions);
    })();
    return await Promise.race([work, exited, abort, timeout]);
  } catch (error) {
    throw describe(error, "could not read the DeepSeek Harness models");
  } finally {
    if (child) {
      child.stdin?.end();
      const done = child;
      setTimeout(() => void terminateProcess(done), 2_000).unref();
    }
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
