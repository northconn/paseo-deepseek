// The startup patch every dsh process starts with: Paseo's system prompt, Paseo's MCP servers and
// the agent-messaging tools switched off. dsh applies `--patch` files after the profile's own
// layers; a patch row targets an existing row by id (replacing its whole config map) or inserts a
// new row.
//
// The system-prompt part is adapted from the DeepSeek Harness Paseo plugin
// (github.com/geoqiao/paseo-stuff, MIT, Copyright (c) 2026 geoqiao), where it was contributed from
// this project.

import { Document, isMap, isScalar, parseDocument } from "yaml";

import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";

export const SYSTEM_PROMPT_ROW = "system-prompt";
export const SYSTEM_PROMPT_PACKAGE = "@deepseek-ai/dsh-system-prompt";
export const MCP_CLIENT_PACKAGE = "@deepseek-ai/dsh-mcp-client";
export const SUBAGENT_CONTROL_ROW = "tool-subagent-control";

const MAX_DUMP_BYTES = 512 * 1024;
const ZERO_WIDTH_SPACE = "​";
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

export type SystemPromptBase = { config: string } | { error: string };

/**
 * dsh treats every `{{` followed later by `}}` as a strict template variable and fails prompt
 * assembly on an unknown name, with no escape syntax. Instructions are literal prose, so each `{{`
 * is broken with a zero-width space: readable text, never a reference.
 */
export function literalPromptText(text: string): string {
  return text.replace(/\{(?=\{)/g, "{" + ZERO_WIDTH_SPACE);
}

/** The composed `system-prompt` row config, as YAML, from `--dump-config` output. */
export function systemPromptBase(source: string): SystemPromptBase {
  if (Buffer.byteLength(source) > MAX_DUMP_BYTES) return { error: "its configuration dump is too large" };
  let doc;
  let entries: unknown;
  try {
    doc = parseDocument(source);
    if (doc.errors.length > 0) return { error: "its configuration dump could not be parsed" };
    entries = doc.toJS({ maxAliasCount: 20 });
  } catch {
    return { error: "its configuration dump could not be parsed" };
  }
  if (!Array.isArray(entries)) return { error: "its configuration dump is not a list of rows" };
  const indexes = entries.flatMap((entry, index) =>
    typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === SYSTEM_PROMPT_ROW ? [index] : []);
  if (indexes.length !== 1) {
    return { error: `its profile has ${indexes.length === 0 ? "no" : "more than one"} "${SYSTEM_PROMPT_ROW}" row` };
  }
  const [index] = indexes;
  if (doc.getIn([index, "name"]) !== SYSTEM_PROMPT_PACKAGE) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" row is not ${SYSTEM_PROMPT_PACKAGE}` };
  }
  const disabled = doc.getIn([index, "disabled"], true);
  if (isScalar(disabled) && disabled.value === true) return { error: `its "${SYSTEM_PROMPT_ROW}" row is disabled` };
  if (disabled !== undefined && (!isScalar(disabled) || disabled.value !== false ||
      (disabled.tag !== undefined && disabled.tag !== "tag:yaml.org,2002:bool"))) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" row does not have a static enabled state` };
  }
  const config = doc.getIn([index, "config"], true);
  if (config !== undefined && config !== null && !isMap(config)) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" config is not a map` };
  }
  const suffix = isMap(config) ? config.get("personaSuffix", true) : undefined;
  if (suffix !== undefined && (!isScalar(suffix) || typeof suffix.value !== "string" ||
      (suffix.tag && suffix.tag !== "tag:yaml.org,2002:str"))) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" personaSuffix is not plain text` };
  }
  try {
    const content = isMap(config) ? new Document(config.clone()).toString() : "{}\n";
    parseDocument(content).toJS({ maxAliasCount: 20 });
    return { config: content };
  } catch {
    return { error: `its "${SYSTEM_PROMPT_ROW}" config could not be copied` };
  }
}

/** The `system-prompt` row with `instructions` appended to the existing persona suffix. */
export function systemPromptRow(base: string, instructions: string): Record<string, unknown> {
  const doc = parseDocument(base);
  if (!isMap(doc.contents)) throw new Error("the dsh system-prompt config is not a map");
  const existing: unknown = doc.getIn(["personaSuffix"]);
  const text = literalPromptText(instructions);
  doc.setIn(["personaSuffix"], typeof existing === "string" && existing.trim() ? `${existing}\n\n${text}` : text);
  return { id: SYSTEM_PROMPT_ROW, config: doc.contents };
}

export interface McpRows {
  rows: Record<string, unknown>[];
  /** Variables the process needs: header values the rows read with `!!js process.env.<name>`. */
  env: Record<string, string>;
  /** Servers left out, with the reason (logged by id only). */
  skipped: { name: string; reason: string }[];
}

/**
 * One `dsh-mcp-client` row per Paseo MCP server. Header values never reach the patch file: each one
 * goes into a process-only variable that its row reads at startup. A server that fails to connect
 * is skipped by dsh (`failOnStartupError` stays false), so one bad server never stops the session.
 */
export function mcpRows(servers: Readonly<Record<string, ProviderMcpServerConfig>>): McpRows {
  const out: McpRows = { rows: [], env: {}, skipped: [] };
  let headerIndex = 0;
  const names = Object.keys(servers).sort();
  for (const [position, name] of names.entries()) {
    const server = servers[name]!;
    if (!MCP_SERVER_NAME.test(name)) {
      out.skipped.push({ name, reason: "the name is not 1-32 letters, digits, '-' or '_'" });
      continue;
    }
    const config: Record<string, unknown> = { serverName: name, startupTimeoutMs: 30_000 };
    if (server.type === "stdio") {
      Object.assign(config, { transport: "stdio", command: server.command, args: server.args ?? [] });
      if (server.env && Object.keys(server.env).length > 0) config.env = envReferences(server.env, out, () => headerIndex++);
    } else if (server.type === "http") {
      Object.assign(config, { transport: "streamable-http", url: server.url });
      if (server.headers && Object.keys(server.headers).length > 0) config.headers = envReferences(server.headers, out, () => headerIndex++);
    } else {
      out.skipped.push({ name, reason: "dsh has no SSE transport" });
      continue;
    }
    out.rows.push({ id: `paseo-mcp-${position}`, name: MCP_CLIENT_PACKAGE, config });
  }
  return out;
}

/** Marker for a value the YAML writer emits as `!!js process.env.<name>`. */
export class EnvReference {
  readonly variable: string;
  constructor(variable: string) {
    this.variable = variable;
  }
}

function envReferences(values: Readonly<Record<string, string>>, out: McpRows, next: () => number): Record<string, EnvReference> {
  const refs: Record<string, EnvReference> = {};
  for (const [key, value] of Object.entries(values)) {
    const variable = `PASEO_DSH_MCP_VALUE_${next()}`;
    out.env[variable] = value;
    refs[key] = new EnvReference(variable);
  }
  return refs;
}

export interface StartupPatchInput {
  /** `system-prompt` base config from `systemPromptBase`; required when `systemPrompt` is set. */
  systemPromptBase?: string;
  systemPrompt?: string;
  mcp: McpRows;
  disableAgentMessaging: boolean;
}

/** The YAML text of the startup patch. */
export function startupPatch(input: StartupPatchInput): string {
  const rows: unknown[] = [];
  if (input.systemPrompt && input.systemPrompt.trim()) {
    if (input.systemPromptBase === undefined) throw new Error("the dsh system-prompt base is missing");
    rows.push(systemPromptRow(input.systemPromptBase, input.systemPrompt));
  }
  if (input.disableAgentMessaging) rows.push({ id: SUBAGENT_CONTROL_ROW, disabled: true });
  // New rows go in an `insert` list; a bare entry may only target an existing row.
  if (input.mcp.rows.length > 0) rows.push({ insert: input.mcp.rows });
  const doc = new Document(rows, {
    customTags: [{
      tag: "!!js",
      identify: (value: unknown) => value instanceof EnvReference,
      resolve: (text: string) => text,
      stringify: (item) => `process.env.${(item.value as EnvReference).variable}`,
    }],
  });
  return doc.toString();
}
