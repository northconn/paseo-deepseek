import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";

import { createProvider } from "../server/provider.ts";

const fake = fileURLToPath(new URL("./fixtures/fake-dsh.mjs", import.meta.url));
const cwd = await mkdtemp(join(tmpdir(), "paseo-deepseek-test-"));
after(() => rm(cwd, { recursive: true, force: true }));

async function start(extraEnv: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH ?? "", HOME: cwd, DSH_HOME: join(cwd, ".dsh"), ...extraEnv };
  const logs: string[] = [];
  const registration = createProvider({ log: (event) => logs.push(event) });
  const connection = await registration.connect({
    launch: { command: process.execPath, args: [fake], env },
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence", "session.configure", "session.subsession", "permission"],
  });
  const events: ProviderEvent[] = [];
  const waiters: { predicate: (event: any) => boolean; resolve: (event: any) => void }[] = [];
  connection.onEvent((event) => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
    if (event.type === "session.permission") void answer(connection, event);
  });
  let answer: (connection: ProviderConnection, event: any) => Promise<void> = async () => {};
  const next = (predicate: (event: any) => boolean, from = 0) => {
    const found = events.slice(from).find(predicate);
    return found ? Promise.resolve(found as any) : new Promise<any>((resolve) => waiters.push({ predicate, resolve }));
  };
  return { connection, events, logs, next, onPermission: (fn: typeof answer) => (answer = fn) };
}

const open = (connection: ProviderConnection, sessionId: string, config: Record<string, unknown> = {}) =>
  connection.send({ type: "session.open", requestId: `open-${sessionId}`, sessionId, history: "skip", config: { cwd, env: {}, mcpServers: {}, model: "deepseek-official/deepseek-flash", settings: {}, persist: true, ...config } } as never);
const prompt = (connection: ProviderConnection, sessionId: string, clientMessageId: string, text: string) =>
  connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
const reply = (event: any, sessionId: string) => event.type === "timeline.item" && event.sessionId === sessionId && event.item.type === "assistant_message";

test("a prompt runs a turn in the chosen mode, with a persisted dsh session id", async () => {
  const { connection, next } = await start();
  await open(connection, "s1", { mode: "read-only" });
  const opened = await next((event) => event.type === "session.opened" && event.sessionId === "s1");
  assert.match(opened.persistence.data.sessionId, /^[0-9a-f-]{36}$/);
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s1", "c1", "hello");
  const result = await next((event) => event.type === "session.prompt_result");
  assert.equal(result.clientMessageId, "c1");
  assert.equal(result.result.type, "turn");
  const message = await next((event) => reply(event, "s1"));
  assert.equal(message.item.text, "echo: hello mode=read-only prompt=no");
  await next((event) => event.type === "session.turn" && event.state === "completed");
  await connection.close();
});

test("system instructions reach the startup patch", async () => {
  const { connection, next } = await start();
  await open(connection, "s2", { systemPrompt: "Be brief." });
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s2", "c1", "hi");
  assert.match((await next((event) => reply(event, "s2"))).item.text, /prompt=yes/);
  await connection.close();
});

test("approvals and questions go through Paseo permissions", async () => {
  const { connection, next, onPermission } = await start();
  onPermission(async (conn, event) => {
    if (event.request.kind === "question") {
      await conn.send({ type: "session.permission", sessionId: event.sessionId, permissionId: event.request.id, response: { behavior: "allow", updatedInput: { answers: { "Which color?": "Blue" } } } } as never);
    } else {
      await conn.send({ type: "session.permission", sessionId: event.sessionId, permissionId: event.request.id, response: { behavior: "deny", message: "no" } } as never);
    }
  });
  await open(connection, "s3");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s3", "c1", "ASK");
  assert.match((await next((event) => reply(event, "s3"))).item.text, /approval=rejected/);
  await next((event) => event.type === "session.turn" && event.state === "completed");
  const mark = 0;
  await prompt(connection, "s3", "c2", "QUESTION");
  const answer = await next((event) => reply(event, "s3") && /answers=/.test(event.item.text), mark);
  assert.match(answer.item.text, /"selected":\["Blue"\]/);
  await connection.close();
});

test("an interrupt stops the process, cancels the turn, and the next prompt resumes", async () => {
  const { connection, events, next } = await start();
  await open(connection, "s4", { mode: "danger-full-access" });
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s4", "c1", "SLEEP");
  await next((event) => event.type === "session.turn" && event.state === "started");
  await connection.send({ type: "session.interrupt", requestId: "i1", sessionId: "s4" });
  await next((event) => event.type === "request.completed" && event.requestId === "i1");
  assert.ok(events.some((event: any) => event.type === "session.turn" && event.state === "canceled"));
  const mark = events.length;
  await prompt(connection, "s4", "c2", "again");
  const message = await next((event) => reply(event, "s4"), mark);
  assert.equal(message.item.text, "echo: again mode=danger-full-access prompt=no");
  await connection.close();
});

test("a steer during a turn is acknowledged against that turn at once, and sent only once", async () => {
  const { connection, events, next } = await start();
  await open(connection, "s7");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s7", "c1", "PAUSE first");
  const started = await next((event) => event.type === "session.turn" && event.state === "started");
  const sentAt = Date.now();
  await connection.send({ type: "session.prompt", sessionId: "s7", prompt: { clientMessageId: "c2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "second" }] } } });
  const ack = await next((event) => event.type === "session.prompt_result" && event.clientMessageId === "c2");
  assert.deepEqual(ack.result, { type: "steer", turnId: started.turnId });
  assert.ok(Date.now() - sentAt < 1_000, "acknowledged before the running turn ended");
  const second = await next((event) => reply(event, "s7") && /second/.test(event.item.text));
  assert.match(second.item.text, /echo: second/);
  const user = events.find((event: any) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.text === "second") as any;
  assert.equal(user.item.clientMessageId, "c2");
  assert.equal(events.filter((event: any) => event.type === "session.prompt_result" && event.clientMessageId === "c2").length, 1);
  await connection.close();
});

test("messages queued behind an interrupted turn still run, once", async () => {
  const { connection, events, next } = await start();
  await open(connection, "s9");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s9", "c1", "SLEEP");
  await next((event) => event.type === "session.turn" && event.state === "started");
  await connection.send({ type: "session.prompt", sessionId: "s9", prompt: { clientMessageId: "c2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "queued one" }] } } });
  await next((event) => event.type === "session.prompt_result" && event.clientMessageId === "c2");
  await connection.send({ type: "session.interrupt", requestId: "i9", sessionId: "s9" });
  await next((event) => event.type === "request.completed" && event.requestId === "i9");
  const ran = await next((event) => reply(event, "s9") && /queued one/.test(event.item.text));
  assert.match(ran.item.text, /echo: queued one/);
  const user = events.find((event: any) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.text === "queued one") as any;
  assert.equal(user.item.clientMessageId, "c2");
  assert.equal(events.filter((event: any) => event.type === "session.prompt_result" && event.clientMessageId === "c2").length, 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(events.filter((event: any) => reply(event, "s9") && /queued one/.test(event.item.text)).length, 1);
  await connection.close();
});

test("an ordinary message during a turn is acknowledged against that turn at once", async () => {
  const { connection, next } = await start();
  await open(connection, "s11");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s11", "c1", "PAUSE first");
  const started = await next((event) => event.type === "session.turn" && event.state === "started");
  const sentAt = Date.now();
  await prompt(connection, "s11", "c2", "plain second");
  const ack = await next((event) => event.type === "session.prompt_result" && event.clientMessageId === "c2");
  assert.deepEqual(ack.result, { type: "steer", turnId: started.turnId });
  assert.ok(Date.now() - sentAt < 1_000);
  await next((event) => reply(event, "s11") && /plain second/.test(event.item.text));
  await connection.close();
});

test("a message that starts before its receipt still gets its result", async () => {
  const { connection, next } = await start();
  await open(connection, "s8");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s8", "c1", "RACE");
  const result = await next((event) => event.type === "session.prompt_result" && event.clientMessageId === "c1");
  assert.equal(result.result.type, "turn");
  await next((event) => event.type === "session.turn" && event.state === "completed");
  await connection.close();
});

test("the agent-messaging toggle is offered and applies on the next start", async () => {
  const { connection, events, next } = await start();
  await open(connection, "s10");
  const config = await next((event) => event.type === "session.config" && event.sessionId === "s10");
  assert.deepEqual(config.config.controls.map((control: any) => [control.type, control.key, control.defaultValue]), [["toggle", "dshAgentMessaging", false]]);
  assert.equal(config.config.providerOptions.dshAgentMessaging, false);
  await prompt(connection, "s10", "c1", "MESSAGING");
  assert.match((await next((event) => reply(event, "s10"))).item.text, /messaging=off/);
  await next((event) => event.type === "session.turn" && event.state === "completed");
  await connection.send({ type: "session.configure", requestId: "cfg", sessionId: "s10", changes: { providerOptions: { dshAgentMessaging: true } } } as never);
  await next((event) => event.type === "request.completed" && event.requestId === "cfg");
  const mark = events.length;
  await prompt(connection, "s10", "c2", "MESSAGING again");
  assert.match((await next((event) => reply(event, "s10"), mark)).item.text, /messaging=on/);
  await connection.close();
});

test("a wrong SDK server is refused", async () => {
  const { connection, next } = await start({ FAKE_DSH_NAME: "something-else" });
  await open(connection, "s5");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s5", "c1", "hi");
  const failed = await next((event) => event.type === "session.prompt_result");
  assert.match(failed.result.error.message, /not supported/);
  await connection.close();
});

test("the patch file is removed after the process ends", async () => {
  const leftovers = (await readdir(tmpdir())).filter((name) => name.startsWith("paseo-dsh-sdk-"));
  const { connection, next } = await start();
  await open(connection, "s6");
  await next((event) => event.type === "session.ready");
  await prompt(connection, "s6", "c1", "hi");
  await next((event) => event.type === "session.turn" && event.state === "completed");
  await connection.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const now = (await readdir(tmpdir())).filter((name) => name.startsWith("paseo-dsh-sdk-"));
  assert.deepEqual(now.filter((name) => !leftovers.includes(name)), []);
});
