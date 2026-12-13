import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { acpModelToId, catalogFromConfigOptions, splitModelId } from "../server/catalog.ts";
import { decompressFrames } from "../server/history.ts";
import { mcpRows, startupPatch, systemPromptBase, systemPromptRow } from "../server/patch.ts";
import { answersFrom, defaultMode, toContentBlocks } from "../server/provider.ts";
import { TimelineMapper, toolDetail } from "../server/timeline.ts";

test("MCP rows keep header values out of the patch", () => {
  const mcp = mcpRows({
    paseo: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer SECRET" } },
    tools: { type: "stdio", command: "tool", args: ["--x"], env: { TOKEN: "SECRET2" } },
    "bad name": { type: "http", url: "http://x" },
    old: { type: "sse", url: "http://y" },
  });
  assert.equal(mcp.rows.length, 2);
  assert.deepEqual(mcp.skipped.map((entry) => entry.name), ["bad name", "old"]);
  assert.deepEqual(Object.values(mcp.env).sort(), ["Bearer SECRET", "SECRET2"]);
  const patch = startupPatch({ mcp, disableAgentMessaging: true });
  assert.ok(!patch.includes("SECRET"));
  assert.match(patch, /Authorization: !!js process\.env\.PASEO_DSH_MCP_VALUE_\d/);
  assert.match(patch, /- insert:\n/);
  assert.match(patch, /id: tool-subagent-control\n\s+disabled: true/);
});

test("the agent-messaging row is left alone when asked", () => {
  const patch = startupPatch({ mcp: mcpRows({}), disableAgentMessaging: false });
  assert.ok(!patch.includes("tool-subagent-control"));
});

test("system instructions append to the persona suffix with templates neutralised", () => {
  const base = systemPromptBase("- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n  config:\n    personaSuffix: kept\n");
  assert.ok("config" in base, JSON.stringify(base));
  const row = systemPromptRow(base.config, "Use {{var}} literally");
  const suffix = String((row.config as { toJSON(): Record<string, unknown> }).toJSON().personaSuffix);
  assert.equal(suffix, "kept\n\nUse {\u200b{var}} literally");
});

test("model ids", () => {
  assert.deepEqual(splitModelId("deepseek-official/deepseek-flash"), { provider: "deepseek-official", model: "deepseek-flash" });
  assert.equal(splitModelId("flash"), null);
  assert.equal(acpModelToId('["deepseek-official","deepseek-flash"]'), "deepseek-official/deepseek-flash");
  assert.equal(acpModelToId("nope"), null);
  const catalog = catalogFromConfigOptions([
    { id: "model", currentValue: '["p","a"]', options: [{ value: '["p","a"]', name: "A" }, { value: '["p","b"]', name: "B" }] },
    { id: "reasoning_effort", currentValue: "high", options: [{ value: "high", name: "High" }, { value: "max", name: "Max" }] },
  ]);
  assert.deepEqual(catalog.models.map((model) => [model.id, model.isDefault ?? false]), [["p/a", true], ["p/b", false]]);
  assert.equal(catalog.defaultThinkingOption, "high");
});

test("session logs of many zstd frames decode whole", () => {
  const lines = Array.from({ length: 50 }, (_, index) => `${JSON.stringify({ type: "x", seq: index })}\n`);
  const data = Buffer.concat(lines.map((line) => zstdCompressSync(Buffer.from(line))));
  assert.equal(decompressFrames(data), lines.join(""));
  assert.equal(decompressFrames(Buffer.concat([data, data.subarray(0, 7)])), lines.join(""));
});

test("a turn maps to Paseo events, linking the queued prompt", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d" });
  mapper.expectPrompt("m1", { clientMessageId: "c1", delivery: "auto" });
  const events = [
    { type: "model/selection", data: { model: "flash" } },
    { type: "turn/start", seq: 1, data: { turn: 1 } },
    { type: "user/message", seq: 2, data: { id: "m1", content: [{ type: "text", text: "hi" }], source: { kind: "user" } } },
    { type: "user/message", seq: 3, data: { content: "ctx", source: { kind: "runtime-context" } } },
    { type: "assistant/message", seq: 4, data: { message: { id: "a1", content: [{ type: "reasoning", text: "think" }, { type: "text", text: "hello" }, { type: "tool-call" }] }, usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 30 } } },
    { type: "tool/call", seq: 5, data: { callId: "t1", name: "bash", arguments: '{"command":"false"}' } },
    { type: "tool/result", seq: 6, data: { message: { toolCallId: "t1", content: [{ type: "text", text: "[exit code: 1]" }], isError: true } } },
    { type: "tool/call", seq: 7, data: { callId: "t2", name: "mcp__paseo__list", arguments: "{}" } },
    { type: "tool/result", seq: 8, data: { message: { toolCallId: "t2", content: "x" }, error: { name: "AbortError" } } },
    { type: "turn/end", seq: 9, data: { reason: { kind: "completed" } } },
  ].flatMap((event) => mapper.map(event));
  const summary = events.map((event: any) => (event.type === "timeline.item" ? `${event.item.type}${event.item.status ? `:${event.item.status}` : ""}` : event.type === "session.turn" ? `turn:${event.state}` : event.type));
  assert.deepEqual(summary, ["turn:started", "user_message", "session.prompt_result", "reasoning", "assistant_message", "tool_call:running", "tool_call:failed", "tool_call:running", "tool_call:canceled", "session.usage", "turn:completed"]);
  const user: any = events[1];
  assert.equal(user.item.clientMessageId, "c1");
  const mcp: any = events[7];
  assert.deepEqual(mcp.item.mcp, { server: "paseo", tool: "list" });
  const failed: any = events[6];
  assert.equal(failed.item.detail.exitCode, 1);
  const done: any = events.at(-1);
  assert.deepEqual(done.metrics.map((metric: any) => metric.label), ["Model", "Tokens", "Cache"]);
});

test("replay publishes items without live turn events", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d", replay: true });
  const events = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "assistant/message", data: { message: { id: "a", content: [{ type: "text", text: "x" }] }, usage: { inputTokens: 1, outputTokens: 1 } } },
    { type: "turn/end", data: { reason: { kind: "aborted" } } },
  ].flatMap((event) => mapper.map(event));
  assert.deepEqual(events.map((event) => event.type), ["timeline.item"]);
});

test("an abandoned turn is closed once", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d" });
  mapper.map({ type: "turn/start", data: { turn: 3 } });
  assert.deepEqual(mapper.abandonTurn("canceled").map((event: any) => event.state), ["canceled"]);
  assert.deepEqual(mapper.abandonTurn("canceled"), []);
});

test("tool details", () => {
  assert.deepEqual(toolDetail("read", { path: "a.ts" }, "x"), { type: "read", filePath: "a.ts", content: "x" });
  assert.equal(toolDetail("subagent", { description: "d" }, undefined).type, "sub_agent");
  assert.equal(toolDetail("other", {}, undefined).type, "unknown");
});

test("question answers and content blocks", () => {
  const questions = [{ id: "q", question: "Pick?", options: [{ label: "A" }, { label: "B" }] }];
  assert.deepEqual(answersFrom(questions, { answers: { "Pick?": "A, something else" } }), [{ id: "q", selected: ["A"], custom: "something else" }]);
  assert.deepEqual(toContentBlocks([{ type: "text", text: "hi" }, { type: "image", data: "AA==", mimeType: "image/png" }]), [{ type: "text", text: "hi" }, { type: "image", data: "AA==", mimeType: "image/png" }]);
  assert.equal(defaultMode({ DSH_PERMISSION_MODE: "danger-full-access" }), "danger-full-access");
  assert.equal(defaultMode({ DSH_PERMISSION_MODE: "bogus" }), "workspace-write");
});

test("a prompt waiting behind a turn dsh started on its own is acknowledged against that turn, once", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d" });
  const results = (events: any[]) => events.filter((event) => event.type === "session.prompt_result");
  // Paseo sends while dsh is between turns; dsh starts a turn with an older queued message first.
  assert.deepEqual(mapper.expectPrompt("mine", { clientMessageId: "c-mine", delivery: "auto" }), []);
  const turn2 = [
    { type: "turn/start", data: { turn: 2 } },
    { type: "user/message", data: { id: "older", content: "older message", source: { kind: "user" } } },
    { type: "assistant/message", data: { message: { id: "a", content: [{ type: "text", text: "x" }] } } },
    { type: "turn/end", data: { reason: { kind: "completed" } } },
  ].flatMap((event) => mapper.map(event));
  assert.deepEqual(results(turn2).map((event) => [event.clientMessageId, event.result]), [["c-mine", { type: "steer", turnId: "d:2" }]]);
  const turn3 = [
    { type: "turn/start", data: { turn: 3 } },
    { type: "user/message", data: { id: "mine", content: "my message", source: { kind: "user" } } },
  ].flatMap((event) => mapper.map(event));
  assert.deepEqual(results(turn3), []);
  const user = turn3.find((event: any) => event.type === "timeline.item") as any;
  assert.equal(user.item.clientMessageId, "c-mine");
});

test("a receipt that arrives after its turn started but before its message is that turn's own prompt", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d" });
  mapper.map({ type: "turn/start", data: { turn: 1 } });
  assert.deepEqual(mapper.expectPrompt("m1", { clientMessageId: "c1", delivery: "auto" }), []);
  const events = mapper.map({ type: "user/message", data: { id: "m1", content: "hi", source: { kind: "user" } } });
  const result = events.find((event: any) => event.type === "session.prompt_result") as any;
  assert.deepEqual(result.result, { type: "turn", turnId: "d:1" });
  // Once the turn shows its input, a new receipt waits behind it.
  const later = mapper.expectPrompt("m2", { clientMessageId: "c2", delivery: "auto" }) as any[];
  assert.deepEqual(later[0].result, { type: "steer", turnId: "d:1" });
});

test("housekeeping events before a turn shows its input do not acknowledge waiting prompts", () => {
  const mapper = new TimelineMapper({ sessionId: "s", dshSessionId: "d" });
  mapper.expectPrompt("m1", { clientMessageId: "c1", delivery: "auto" });
  const early = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "agent/inbox/spliced", data: {} },
    { type: "step/start", data: {} },
    { type: "request/header", data: {} },
  ].flatMap((event) => mapper.map(event));
  assert.deepEqual(early.filter((event) => event.type === "session.prompt_result"), []);
  const own = mapper.map({ type: "user/message", data: { id: "m1", content: "hi", source: { kind: "user" } } });
  assert.deepEqual((own.find((event: any) => event.type === "session.prompt_result") as any).result, { type: "turn", turnId: "d:1" });
});
