// A stand-in for `dsh --profile sdk`: speaks the SDK protocol's NDJSON JSON-RPC over stdio.
// A prompt containing ASK asks for an approval first; QUESTION asks a user question.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("0.0.0-fake");
  process.exit(0);
}
if (process.argv.includes("--dump-config")) {
  console.log("- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n  config:\n    personaSuffix: base");
  process.exit(0);
}
const patchIndex = process.argv.indexOf("--patch");
const patch = patchIndex > 0 ? readFileSync(process.argv[patchIndex + 1], "utf8") : "";
let seq = 0;
let nextId = 1000;
const waiting = new Map();
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const emit = (sessionId, type, data) => send({ jsonrpc: "2.0", method: "session.event", params: { sessionId, event: { type, seq: ++seq, time: Date.now(), data } } });
const ask = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});
let turn = 0;
let busy = false;
const queue = [];

function enqueue(sessionId, messageId, text) {
  queue.push({ sessionId, messageId, text });
  if (!busy) void drain();
}

async function drain() {
  busy = true;
  while (queue.length > 0) {
    const next = queue.shift();
    await run(next.sessionId, next.messageId, next.text);
  }
  busy = false;
}

async function run(sessionId, messageId, text) {
  send({ jsonrpc: "2.0", method: "session.status", params: { sessionId, status: "running" } });
  turn += 1;
  emit(sessionId, "turn/start", { turn });
  emit(sessionId, "user/message", { id: messageId, content: [{ type: "text", text }], source: { kind: "user" } });
  let extra = "";
  if (text.includes("ASK")) {
    const result = await ask("approval/request", { sessionId, toolName: "bash", reason: "run a command" });
    extra = ` approval=${result.outcome}`;
  }
  if (text.includes("QUESTION")) {
    const result = await ask("user-question/ask", { requestId: "q1", sessionId, questions: [{ id: "color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }] });
    extra = ` answers=${JSON.stringify(result)}`;
  }
  if (text.includes("PAUSE")) await new Promise((resolve) => setTimeout(resolve, 1_500));
  if (text.includes("SLEEP")) await new Promise((resolve) => setTimeout(resolve, 30_000));
  const mode = process.env.DSH_PERMISSION_MODE;
  const prompt = patch.includes("id: system-prompt") ? "yes" : "no";
  const messaging = patch.includes("id: tool-subagent-control") ? "off" : "on";
  emit(sessionId, "assistant/message", { message: { id: `a${seq}`, content: [{ type: "text", text: `echo: ${text} mode=${mode} prompt=${prompt}${extra}${text.includes("MESSAGING") ? ` messaging=${messaging}` : ""}` }] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90 } });
  emit(sessionId, "turn/end", { reason: { kind: "completed" } });
  send({ jsonrpc: "2.0", method: "session.status", params: { sessionId, status: "idle" } });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && !message.method) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const { id, method, params } = message;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { serverInfo: { name: process.env.FAKE_DSH_NAME ?? "deepseek-harness-sdk-runtime", version: "0.0.0" } } });
  if (method === "session/resume") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "session/prompt") {
    const messageId = `m${nextId++}`;
    const text = params.contentBlocks.map((block) => block.text ?? "").join("");
    if (text.includes("RACE") && !busy) {
      // The message starts before its receipt is sent.
      busy = true;
      const done = run(params.sessionId, messageId, text);
      setTimeout(() => send({ jsonrpc: "2.0", id, result: { messageId } }), 50);
      void done.then(() => { busy = false; if (queue.length) void drain(); });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { messageId } });
    setTimeout(() => enqueue(params.sessionId, messageId, text), 10);
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
});
lines.on("close", () => process.exit(0));
