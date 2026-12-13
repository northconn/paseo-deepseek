// One `dsh --profile sdk` process: the startup patch in a private temporary file, `initialize`,
// and the JSON-RPC peer. dsh's SDK has no cancel, so stopping the process is how a turn is
// abandoned; the session is resumed in the next process.

import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

import { JsonRpcError, JsonRpcPeer } from "./jsonrpc.ts";

export const SDK_SERVER_NAME = "deepseek-harness-sdk-runtime";
const STOP_GRACE_MS = 5_000;
const STDERR_LIMIT = 16 * 1024;

export interface RuntimeStart {
  launch: ProviderLaunch;
  cwd: string;
  /** Extra variables for this process only (permission mode, MCP header values). */
  env: Record<string, string>;
  patch: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
  wrap?: readonly [string, ...string[]];
  onNotification(method: string, params: any): void;
  onRequest(method: string, params: any): Promise<unknown>;
  onExit(error: Error | null): void;
}

export class DshRuntime {
  private child: ChildProcess | null = null;
  private peer: JsonRpcPeer | null = null;
  private patchDir: string | null = null;
  private stderr = "";
  private stopping = false;
  private exited = false;

  static async start(options: RuntimeStart): Promise<DshRuntime> {
    const runtime = new DshRuntime();
    await runtime.spawn(options);
    return runtime;
  }

  get alive(): boolean {
    return !this.exited && this.peer !== null && !this.peer.isClosed;
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    if (!this.peer) return Promise.reject(new Error("the dsh process is not running"));
    return this.peer.request<T>(method, params);
  }

  /** The last lines dsh wrote to stderr, for diagnostics (never logged with environment values). */
  get diagnostics(): string {
    return this.stderr.trim();
  }

  async stop(): Promise<void> {
    if (this.exited || !this.child) return;
    this.stopping = true;
    const child = this.child;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stdin?.end();
    const timer = setTimeout(() => void terminateProcess(child), STOP_GRACE_MS);
    await closed;
    clearTimeout(timer);
  }

  private async spawn(options: RuntimeStart): Promise<void> {
    this.patchDir = await mkdtemp(join(tmpdir(), "paseo-dsh-sdk-"));
    const patchFile = join(this.patchDir, "startup.patch.yml");
    await writeFile(patchFile, options.patch, { mode: 0o600 });

    const args = [...options.launch.args, "--profile", "sdk", "--patch", patchFile];
    const child = spawnProcess(options.launch.command, args, {
      cwd: options.cwd,
      env: { ...options.launch.env, ...options.env },
      stdio: "pipe",
      ...(options.wrap ? { wrap: options.wrap } : {}),
    }) as ChildProcess;
    this.child = child;
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_LIMIT);
    });
    let spawnError: Error | null = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, signal) => {
      this.exited = true;
      void this.cleanup();
      const error = this.stopping
        ? null
        : spawnError ?? new Error(`dsh exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})${this.diagnosticSuffix()}`);
      this.peer?.close(error ?? new Error("the dsh process was stopped"));
      options.onExit(error);
    });

    this.peer = new JsonRpcPeer({
      input: child.stdout!,
      output: child.stdin!,
      onNotification: (method, params) => options.onNotification(method, params),
      onRequest: (method, params) => options.onRequest(method, params),
    });

    try {
      const result = await this.peer.request<{ serverInfo?: { name?: string; version?: string } }>("initialize", {
        cwd: options.cwd,
        provider: options.provider,
        model: options.model,
        approvalRequests: true,
        capabilities: { userQuestions: true },
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      });
      const name = result?.serverInfo?.name;
      if (name !== SDK_SERVER_NAME) {
        throw new Error(`dsh answered as "${name ?? "unknown"}", not ${SDK_SERVER_NAME}; this dsh version is not supported`);
      }
    } catch (error) {
      await this.stop();
      throw describe(error, "dsh did not start", this.diagnosticSuffix());
    }
  }

  private diagnosticSuffix(): string {
    const lines = this.diagnostics.split("\n").filter(Boolean).slice(-5).join("\n");
    return lines ? `\n${lines}` : "";
  }

  private async cleanup(): Promise<void> {
    if (!this.patchDir) return;
    const dir = this.patchDir;
    this.patchDir = null;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A readable error from a dsh failure, including dsh's `data.details`. */
export function describe(error: unknown, context: string, suffix = ""): Error {
  if (error instanceof JsonRpcError) {
    return new Error(`${context}: ${error.details ?? error.message}${suffix}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}${suffix}`);
}
