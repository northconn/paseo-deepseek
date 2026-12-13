// The DeepSeek usage source: the API balance of the key dsh uses, and today's token use counted
// from dsh's own session logs.
//
// The balance part is adapted from the deepseek-harness Paseo plugin
// (https://github.com/geoqiao/paseo-stuff), MIT licence, Copyright (c) 2026 geoqiao.

import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";

import { hashAccountKey, type UsageDetail, type UsageReport, type UsageScope, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { parse } from "yaml";
import { z } from "zod";

import { decodeFrames, dshHome as resolveDshHome } from "./history.ts";
import { PROVIDER_ID } from "./provider.ts";

const KEY_NAME = "DEEPSEEK_API_KEY";
const BALANCE_URL = "https://api.deepseek.com/user/balance";
const FETCH_TIMEOUT_MS = 10_000;
const LOG_FILE = "session.v4.jsonl.zstd";

const InputSchema = z.object({ dshHome: z.string().min(1) }).strict();

const BalanceSchema = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(z.object({ currency: z.string(), total_balance: z.string(), granted_balance: z.string(), topped_up_balance: z.string() })),
});

export interface UsageOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  /** The current time, for tests. */
  now?: () => Date;
}

export function createUsageSource(options: UsageOptions = {}): UsageSourceRegistration {
  const env = options.env ?? process.env;
  const fetchBalance = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const counter = new TodayCounter();
  return {
    id: "deepseek",
    label: "DeepSeek",
    icon: "assets/icon.svg",
    providers: [PROVIDER_ID],
    input: InputSchema,
    async discover(scope: UsageScope) {
      if (scope.kind === "session" && scope.provider !== PROVIDER_ID) return [];
      const home = homeOf(scope, env);
      if (!(await apiKey(env, home))) return [];
      // One dsh home is one login; the key itself may rotate.
      return [{ key: hashAccountKey(home), label: "DeepSeek API", harness: "DeepSeek Harness", provider: PROVIDER_ID, input: { dshHome: home } }];
    },
    async fetch(input) {
      const { dshHome } = InputSchema.parse(input);
      const key = await apiKey(env, dshHome);
      if (!key) return { status: "error", error: "No DeepSeek API key is configured for dsh." };
      const [balance, today] = await Promise.all([
        balanceReport(fetchBalance, key).catch((): UsageReport => ({ status: "error", error: "DeepSeek balance request failed" })),
        counter.today(dshHome, now()).catch(() => null),
      ]);
      if (!today) return balance;
      if (balance.status === "available") return { ...balance, details: [...(balance.details ?? []), ...todayDetails(today)] };
      // A rejected key or an empty balance is the report; a failed request still shows today's use.
      if (balance.status === "unavailable") return balance;
      return { status: "available", windows: [], details: [{ id: "balance", label: "Balance", value: "unavailable", tone: "warning" }, ...todayDetails(today)] };
    },
  };
}

async function balanceReport(fetchBalance: typeof fetch, key: string): Promise<UsageReport> {
  const response = await fetchBalance(BALANCE_URL, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) return { status: "unavailable", problem: { kind: "rejected", status: response.status } };
  if (!response.ok) return { status: "error", error: `DeepSeek balance request failed with HTTP ${response.status}` };
  const body = BalanceSchema.parse(await response.json());
  const tone = body.is_available ? "ok" : "danger";
  // Paseo balance units have no CNY, so every currency is reported as text.
  const details: UsageDetail[] = body.balance_infos.flatMap((info) => {
    const currency = info.currency.toLowerCase();
    const rows: UsageDetail[] = [{ id: `balance-${currency}`, label: "Balance", value: amount(info.currency, info.total_balance), tone }];
    if (Number(info.granted_balance) > 0) rows.push({ id: `granted-${currency}`, label: "Granted", value: amount(info.currency, info.granted_balance) });
    return rows;
  });
  if (!body.is_available && details.length === 0) return { status: "unavailable", problem: { kind: "no_quota", detail: "Insufficient balance" } };
  return { status: "available", windows: [], details };
}

export interface DayTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  requests: number;
}

export function todayDetails(today: DayTotals): UsageDetail[] {
  if (today.requests === 0) return [{ id: "today", label: "Today", value: "no requests yet" }];
  const input = today.inputTokens + today.cachedInputTokens;
  const cached = input > 0 ? Math.round((today.cachedInputTokens / input) * 100) : 0;
  return [
    { id: "today-tokens", label: "Today", value: `${compact(input)} in · ${compact(today.outputTokens)} out` },
    { id: "today-cache", label: "Today cached", value: `${cached}% of input` },
    { id: "today-requests", label: "Today requests", value: String(today.requests) },
  ];
}

interface FileState {
  offset: number;
  carry: string;
  /** Totals by local day, "YYYY-MM-DD". */
  days: Map<string, DayTotals>;
}

/**
 * Sums the model requests dsh logged today in every session of a dsh home. Logs are appended in
 * independent zstd frames, so each refresh reads only the bytes added since the last one.
 */
export class TodayCounter {
  private readonly files = new Map<string, FileState>();

  async today(home: string, now: Date): Promise<DayTotals> {
    const day = localDay(now);
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const totals: DayTotals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0 };
    const root = join(home, "sessions");
    let slugs: string[];
    try {
      slugs = await readdir(root);
    } catch {
      return totals;
    }
    for (const slug of slugs) {
      let sessions: string[];
      try {
        sessions = await readdir(join(root, slug));
      } catch {
        continue;
      }
      for (const session of sessions) {
        const file = join(root, slug, session, LOG_FILE);
        let info;
        try {
          info = await stat(file);
        } catch {
          continue;
        }
        if (info.mtimeMs < midnight) continue;
        const state = await this.advance(file, info.size);
        const found = state?.days.get(day);
        if (found) {
          totals.inputTokens += found.inputTokens;
          totals.cachedInputTokens += found.cachedInputTokens;
          totals.outputTokens += found.outputTokens;
          totals.requests += found.requests;
        }
      }
    }
    return totals;
  }

  private async advance(file: string, size: number): Promise<FileState | undefined> {
    let state = this.files.get(file);
    if (!state || size < state.offset) {
      state = { offset: 0, carry: "", days: new Map() };
      this.files.set(file, state);
    }
    if (size === state.offset) return state;
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(size - state.offset);
      await handle.read(buffer, 0, buffer.length, state.offset);
      const { text, consumed } = decodeFrames(buffer);
      state.offset += consumed;
      const lines = (state.carry + text).split("\n");
      state.carry = lines.pop() ?? "";
      for (const line of lines) addLine(state.days, line);
    } finally {
      await handle.close();
    }
    return state;
  }
}

function addLine(days: Map<string, DayTotals>, line: string): void {
  if (!line.includes('"assistant/message"')) return;
  let event: { type?: unknown; time?: unknown; data?: { usage?: Record<string, unknown> } };
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (event.type !== "assistant/message" || typeof event.time !== "number") return;
  const usage = event.data?.usage;
  if (!usage) return;
  const day = localDay(new Date(event.time));
  const totals = days.get(day) ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0 };
  totals.inputTokens += num(usage.inputTokens);
  totals.cachedInputTokens += num(usage.cacheReadTokens);
  totals.outputTokens += num(usage.outputTokens);
  totals.requests += 1;
  days.set(day, totals);
}

function homeOf(scope: UsageScope, env: Readonly<Record<string, string | undefined>>): string {
  const fromScope = scope.kind === "session" ? scope.env.DSH_HOME : undefined;
  return resolveDshHome({ DSH_HOME: fromScope ?? env.DSH_HOME ?? "" });
}

/** The key dsh would use: launch environment, dsh's credential store, then `$DSH_HOME/.env`. */
async function apiKey(env: Readonly<Record<string, string | undefined>>, home: string): Promise<string | undefined> {
  return nonEmpty(env[KEY_NAME]) ?? nonEmpty(await storedKey(join(home, ".credentials.yaml"))) ?? nonEmpty(await envFileKey(join(home, ".env")));
}

async function storedKey(path: string): Promise<string | undefined> {
  const text = await optional(path);
  if (text === undefined) return undefined;
  // dsh's version-1 layout: `version: 1` with names under `refs`.
  const document: unknown = parse(text);
  if (!isRecord(document) || document.version !== 1 || !isRecord(document.refs)) return undefined;
  const value = document.refs[KEY_NAME];
  return typeof value === "string" ? value : undefined;
}

async function envFileKey(path: string): Promise<string | undefined> {
  const text = await optional(path);
  return text === undefined ? undefined : parseEnv(text)[KEY_NAME];
}

async function optional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function amount(currency: string, value: string): string {
  if (currency === "CNY") return `¥${value}`;
  if (currency === "USD") return `$${value}`;
  return `${value} ${currency}`;
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function compact(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
