// Live end-to-end check against a real `dsh` (and the DeepSeek API it is signed in to). Not part of
// `npm test`. Drives the provider connection the way Paseo does and prints what it observed.
//   node test/live/e2e.ts <scratch working directory>

import { mkdir } from "node:fs/promises";

import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

import { dshHome, removeSession } from "../../server/history.ts";
import { createProvider } from "../../server/provider.ts";

const cwd = process.argv[2];
if (!cwd) throw new Error("usage: node test/live/e2e.ts <scratch dir>");
await mkdir(cwd, { recursive: true });

const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
const launch = { command: "dsh", args: [], env };
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const events: ProviderEvent[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const results: Record<string, boolean | string> = {};

async function connect() {
  const registration = createProvider({ log: (event, fields) => console.log(ts(), "log", event, JSON.stringify(fields)) });
  const connection = await registration.connect({ launch, versions: [1], capabilities: ["prompt.message", "prompt.image", "prompt.steer", "session.persistence", "session.configure", "session.subsession", "session.can_stop_runtime", "permission", "request.cancel"] });
  connection.onEvent((event) => {
    events.push(event);
    const e = event as any;
    if (e.type === "timeline.item") {
      const item = e.item;
      const text = item.text ?? item.message ?? (item.detail?.command ?? item.detail?.type ?? "");
      console.log(ts(), e.sessionId.slice(-8), item.type, item.status ?? "", JSON.stringify(String(text).slice(0, 90)));
    } else if (e.type !== "catalog") {
      console.log(ts(), e.sessionId?.slice(-8) ?? "", e.type, JSON.stringify({ ...e, sessionId: undefined, type: undefined }).slice(0, 150));
    }
  });
  return connection;
}

function waitFor(predicate: (event: any) => boolean, timeoutMs: number, from = 0): Promise<any> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const found = events.slice(from).find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting"));
      setTimeout(tick, 200);
    };
    tick();
  });
}

const idle = (sessionId: string, from: number) => waitFor((e) => e.type === "session.turn" && e.sessionId === sessionId && e.state !== "started", 240_000, from);
const replyText = (sessionId: string, from: number) =>
  events.slice(from).filter((e: any) => e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "assistant_message").map((e: any) => e.item.text).join("\n");

const connection = await connect();

// 1. catalogue
await connection.send({ type: "catalog", requestId: "cat" });
const catalog = await waitFor((e) => (e.type === "catalog" || e.type === "request.failed") && e.requestId === "cat", 60_000);
const model = catalog.catalog?.defaultModel ?? catalog.catalog?.models?.[0]?.id;
results.catalog = catalog.type === "catalog" ? `${catalog.catalog.models.length} models, default ${model}` : `FAILED ${catalog.error?.message}`;

// 2. open with system instructions and an MCP server that cannot connect
const sessionId = "e2e-root";
await connection.send({
  type: "session.open",
  requestId: "open",
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    systemPrompt: "Always end every reply with the word PINEAPPLE-77.",
    mcpServers: { broken: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer not-a-real-token" } } },
    model,
    mode: "danger-full-access",
    settings: {},
    persist: true,
  },
});
const opened = await waitFor((e) => e.type === "session.opened" && e.sessionId === sessionId, 10_000);
const dshId = opened.persistence.data.sessionId as string;

// 3. a long turn, and a message sent while it runs
let mark = events.length;
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Use the bash tool to run exactly `sleep 15`, then reply DONE plus every marker word other messages gave you." }] } } });
await sleep(7_000);
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "Marker MID-4242: include it in your reply." }] } } });
const m2Ack = await waitFor((e) => e.type === "session.prompt_result" && e.clientMessageId === "m2", 120_000, mark);
results.midTurnAckSeconds = String(((Date.now() - t0) / 1000).toFixed(1)) + `s (${m2Ack.result.type})`;
const m2User = await waitFor((e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "m2", 180_000, mark);
await waitFor((e) => e.type === "session.turn" && e.sessionId === sessionId && e.state === "completed", 180_000, events.indexOf(m2User));
const text1 = replyText(sessionId, mark);
results.systemPrompt = /PINEAPPLE-77/.test(text1);
results.messageWhileWorking = /MID-4242/.test(text1);
results.optimisticMessagesReplaced = events.slice(mark).filter((e: any) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId).length === 2;
results.firstPromptResult = (events.find((e: any) => e.type === "session.prompt_result" && e.clientMessageId === "m1") as any)?.result.type;

// 4. a sub-agent, and a message to the parent while it runs
mark = events.length;
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m3", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Use the subagent tool once to start a subagent whose task is: run `sleep 40` with bash, then reply CHILD-DONE. Do not wait for it; reply STARTED and end your turn." }] } } });
const child = await waitFor((e) => e.type === "session.opened" && e.parentSessionId === sessionId, 120_000, mark);
await idle(sessionId, mark);
await sleep(3_000);
const askedAt = Date.now();
const mark2 = events.length;
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m4", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Reply with exactly PARENT-SAW-5151." }] } } });
await waitFor((e) => e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "assistant_message" && /PARENT-SAW-5151/.test(e.item.text), 60_000, mark2);
results.parentAnsweredWhileChildRuns = `${((Date.now() - askedAt) / 1000).toFixed(1)}s`;
results.childSession = `${child.sessionId} title=${child.title ?? "-"}`;
await waitFor((e) => e.type === "timeline.item" && e.sessionId === child.sessionId && /CHILD-DONE/.test(e.item.text ?? ""), 120_000, mark);
results.childTimeline = events.filter((e: any) => e.type === "timeline.item" && e.sessionId === child.sessionId).length > 0;
await sleep(8_000);

// 5. interrupt a long turn, then resume with memory intact
mark = events.length;
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m5", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Use bash to run `sleep 120`." }] } } });
await waitFor((e) => e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "tool_call" && e.item.status === "running", 60_000, mark);
await connection.send({ type: "session.interrupt", requestId: "int", sessionId });
await waitFor((e) => e.type === "request.completed" && e.requestId === "int", 30_000, mark);
results.interruptCanceledTurn = events.slice(mark).some((e: any) => e.type === "session.turn" && e.state === "canceled");
mark = events.length;
await connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "m6", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "What was the MID marker I gave you earlier? Reply with it." }] } } });
await idle(sessionId, mark);
results.resumedWithMemory = /MID-4242/.test(replyText(sessionId, mark));

await connection.send({ type: "session.close", requestId: "close", sessionId });
await waitFor((e) => e.type === "request.completed" && e.requestId === "close", 30_000);
await connection.close();

// 6. history replay in a new connection
events.length = 0;
const again = await connect();
await again.send({ type: "session.open", requestId: "reopen", sessionId: "e2e-replay", history: "replay", persistence: { version: 1, data: { sessionId: dshId } }, config: { cwd, env: {}, mcpServers: {}, model, settings: {}, persist: true } });
await waitFor((e) => e.type === "session.ready" && e.sessionId === "e2e-replay", 30_000);
const replayed = events.filter((e: any) => e.type === "timeline.item" && e.sessionId === "e2e-replay");
results.replay = `${replayed.length} items (${replayed.filter((e: any) => e.item.type === "user_message").length} user messages)`;
const replayedChildren = events.filter((e: any) => e.type === "session.opened" && e.parentSessionId === "e2e-replay");
results.replayChildren = replayedChildren.map((e: any) => `${e.title ?? "-"} (${events.filter((x: any) => x.type === "timeline.item" && x.sessionId === e.sessionId).length} items)`).join("; ") || "none";
await again.close();

await removeSession(dshHome(env), dshId);
await removeSession(dshHome(env), child.sessionId.split(":").pop());
console.log("\nRESULTS");
for (const [key, value] of Object.entries(results)) console.log(`  ${key}: ${value}`);
process.exit(0);
