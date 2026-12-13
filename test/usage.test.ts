import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { createUsageSource, TodayCounter, todayDetails } from "../server/usage.ts";

const home = await mkdtemp(join(tmpdir(), "paseo-deepseek-usage-"));
after(() => rm(home, { recursive: true, force: true }));
const now = new Date(2026, 11, 13, 15, 0, 0);
const yesterday = new Date(2026, 11, 12, 23, 0, 0).getTime();
const today = new Date(2026, 11, 13, 9, 0, 0).getTime();

const frame = (events: object[]) => zstdCompressSync(Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join("")));
const message = (time: number, inputTokens: number, outputTokens: number, cacheReadTokens: number) =>
  ({ type: "assistant/message", time, data: { message: { content: [] }, usage: { inputTokens, outputTokens, cacheReadTokens } } });

async function session(slug: string, id: string, events: object[]) {
  const dir = join(home, "sessions", slug, id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl.zstd");
  await writeFile(file, frame(events));
  return file;
}

test("today's totals count only today's requests, across sessions, reading only new frames", async () => {
  const a = await session("--work--", "11111111-1111-1111-1111-111111111111", [message(yesterday, 999, 999, 999), message(today, 100, 10, 900), { type: "turn/end", time: today }]);
  await session("--other--", "22222222-2222-2222-2222-222222222222", [message(today, 50, 5, 50)]);
  const old = await session("--old--", "33333333-3333-3333-3333-333333333333", [message(yesterday, 7, 7, 7)]);
  await utimes(old, new Date(yesterday), new Date(yesterday));
  const counter = new TodayCounter();
  assert.deepEqual(await counter.today(home, now), { inputTokens: 150, cachedInputTokens: 950, outputTokens: 15, requests: 2 });
  await appendFile(a, frame([message(today + 1000, 1, 1, 1)]));
  assert.deepEqual(await counter.today(home, now), { inputTokens: 151, cachedInputTokens: 951, outputTokens: 16, requests: 3 });
});

test("today's details", () => {
  assert.deepEqual(todayDetails({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0 }), [{ id: "today", label: "Today", value: "no requests yet" }]);
  const details = todayDetails({ inputTokens: 100_000_000, cachedInputTokens: 1_900_000_000, outputTokens: 3_900_000, requests: 12 });
  assert.deepEqual(details.map((detail) => detail.value), ["2.0B in · 3.9M out", "95% of input", "12"]);
});

test("the balance and today's use make one report; a failed balance still shows today", async () => {
  await writeFile(join(home, ".credentials.yaml"), "version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-test\n");
  let seen = "";
  const ok = createUsageSource({
    env: { DSH_HOME: home },
    now: () => now,
    fetch: (async (_url: string, init: RequestInit) => {
      seen = String((init.headers as Record<string, string>).Authorization);
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "12.50", granted_balance: "0.00", topped_up_balance: "12.50" }] }));
    }) as typeof fetch,
  });
  const [account] = await ok.discover({ kind: "global" });
  assert.ok(account);
  const report = await ok.fetch(account.input);
  assert.equal(seen, "Bearer sk-test");
  assert.ok(report.status === "available");
  assert.deepEqual(report.details?.map((detail) => detail.label), ["Balance", "Today", "Today cached", "Today requests"]);
  assert.equal(report.details?.[0]?.value, "$12.50");

  const down = createUsageSource({ env: { DSH_HOME: home }, now: () => now, fetch: (async () => { throw new Error("offline"); }) as typeof fetch });
  const degraded = await down.fetch(account.input);
  assert.ok(degraded.status === "available");
  assert.equal(degraded.details?.[0]?.value, "unavailable");

  const rejected = createUsageSource({ env: { DSH_HOME: home }, now: () => now, fetch: (async () => new Response("", { status: 401 })) as typeof fetch });
  assert.equal((await rejected.fetch(account.input)).status, "unavailable");

  assert.deepEqual(await ok.discover({ kind: "session", provider: "claude", env: {} }), []);
});
