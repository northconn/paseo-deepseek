// Maps committed dsh session-log events (the `session.event` notifications of dsh's SDK protocol,
// and the lines of a stored `session.v4.jsonl.zstd` log) to Paseo provider events for one session.
// dsh commits whole assistant messages per step, so every item is published once complete; a tool
// call is published running and again when its result arrives.

import type {
  ProviderEvent,
  ProviderMetric,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** One dsh session-log event envelope. */
export interface DshEvent {
  type: string;
  seq?: number;
  time?: number;
  data?: unknown;
}

/** A prompt Paseo sent and dsh acknowledged, awaiting the user message that carries it. */
export interface PendingPrompt {
  clientMessageId: string;
  delivery: "auto" | "steer";
  /** Paseo already has this prompt's result (a steer acknowledged against the running turn). */
  acknowledged?: boolean;
}

const SEEN_LIMIT = 64;

const MAX_TOOL_OUTPUT = 64 * 1024;

export interface TimelineMapperOptions {
  /** Paseo's id for the session these events belong to. */
  sessionId: string;
  /** dsh's id for the session, used to make turn ids unique across sessions. */
  dshSessionId: string;
  /** Live sessions publish turn lifecycle; replay publishes items and completed turns only. */
  replay?: boolean;
}

type ToolState = { name: string; input: Record<string, unknown>; mcp?: { server: string; tool: string } };

export class TimelineMapper {
  private readonly options: TimelineMapperOptions;
  private turnId: string | null = null;
  /** The running turn has shown its input; until then a prompt's receipt may be that very input. */
  private turnClaimed = false;
  private turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  private model: string | undefined;
  private readonly tools = new Map<string, ToolState>();
  /** dsh message id of a queued prompt → the Paseo prompt that sent it. */
  private readonly pending = new Map<string, PendingPrompt>();
  /** User messages dsh started before their receipt reached us: dsh message id → turn id. */
  private readonly seen = new Map<string, string>();
  private readonly todoId: string;

  constructor(options: TimelineMapperOptions) {
    this.options = options;
    this.todoId = `todo:${options.dshSessionId}`;
  }

  get currentTurnId(): string | null {
    return this.turnId;
  }

  /**
   * Links a dsh prompt receipt to the Paseo prompt, so its user message replaces the optimistic one
   * and Paseo gets the prompt's result. When dsh already started the message (its event outran the
   * receipt), the result is returned at once.
   */
  expectPrompt(messageId: string, prompt: PendingPrompt): ProviderEvent[] {
    const turnId = this.seen.get(messageId);
    if (turnId !== undefined) {
      // dsh already started this message: it began that turn.
      this.seen.delete(messageId);
      return prompt.acknowledged ? [] : [this.promptResult(prompt, turnId)];
    }
    this.pending.set(messageId, prompt);
    // dsh is mid-turn: the message runs right after this turn, so it is acknowledged against it.
    if (!prompt.acknowledged && this.turnId && this.turnClaimed && !this.options.replay) {
      prompt.acknowledged = true;
      return [this.promptResult({ ...prompt, delivery: "steer" }, this.turnId)];
    }
    return [];
  }

  private promptResult(prompt: PendingPrompt, turnId: string): ProviderEvent {
    return {
      type: "session.prompt_result",
      sessionId: this.options.sessionId,
      clientMessageId: prompt.clientMessageId,
      result: prompt.delivery === "steer" ? { type: "steer", turnId } : { type: "turn", turnId },
    };
  }

  /** Ends an open turn that dsh will never close, for example after the process was stopped. */
  abandonTurn(state: "canceled" | "failed", message?: string): ProviderEvent[] {
    if (!this.turnId) return [];
    const turnId = this.turnId;
    this.turnId = null;
    this.tools.clear();
    return [{
      type: "session.turn",
      sessionId: this.options.sessionId,
      turnId,
      state,
      ...(message ? { error: { message } } : {}),
    }];
  }

  /**
   * Prompts dsh accepted but has not started are queued behind the running turn. Paseo waits for
   * each prompt's result before it follows a turn, so they are acknowledged against that turn.
   */
  private acknowledgeWaiting(): ProviderEvent[] {
    if (this.options.replay || !this.turnId) return [];
    const out: ProviderEvent[] = [];
    for (const prompt of this.pending.values()) {
      if (prompt.acknowledged) continue;
      prompt.acknowledged = true;
      out.push(this.promptResult({ ...prompt, delivery: "steer" }, this.turnId));
    }
    return out;
  }

  map(event: DshEvent): ProviderEvent[] {
    const out = this.mapEvent(event);
    if (event.type === "turn/start" || event.type === "turn/end") this.turnClaimed = false;
    else if (event.type === "user/message" || event.type === "assistant/message" || event.type === "tool/call") this.turnClaimed = true;
    // Once the turn shows its input, what is still pending waits behind it.
    if (this.turnClaimed) out.push(...this.acknowledgeWaiting());
    return out;
  }

  private mapEvent(event: DshEvent): ProviderEvent[] {
    const data = (event.data ?? {}) as Record<string, any>;
    switch (event.type) {
      case "model/selection":
        if (typeof data.model === "string") this.model = data.model;
        return [];
      case "turn/start":
        return this.startTurn(event, data);
      case "turn/end":
        return this.endTurn(data);
      case "user/message":
        return this.userMessage(event, data);
      case "assistant/message":
        return this.assistantMessage(event, data);
      case "tool/call":
        return this.toolCall(event, data);
      case "tool/result":
        return this.toolResult(event, data);
      case "todo/write":
        return this.todo(event, data);
      case "compaction/start":
        return [this.item(event, { type: "compaction", id: `compaction:${data.compactionId ?? event.seq}`, status: "loading", trigger: "auto" })];
      case "compaction/end":
        return [this.item(event, { type: "compaction", id: `compaction:${data.compactionId ?? event.seq}`, status: "completed", trigger: "auto" })];
      default:
        return [];
    }
  }

  private startTurn(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const out = this.turnId ? this.abandonTurn("canceled") : [];
    this.turnId = `${this.options.dshSessionId}:${data.turn ?? event.seq}`;
    this.turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    if (!this.options.replay) out.push({ type: "session.turn", sessionId: this.options.sessionId, turnId: this.turnId, state: "started" });
    return out;
  }

  private endTurn(data: Record<string, any>): ProviderEvent[] {
    if (!this.turnId) return [];
    const turnId = this.turnId;
    this.turnId = null;
    const kind = data.reason?.kind;
    if (kind === "aborted" || kind === "cancelled" || kind === "canceled") {
      return this.options.replay ? [] : [{ type: "session.turn", sessionId: this.options.sessionId, turnId, state: "canceled" }];
    }
    if (kind && kind !== "completed") {
      const message = describeReason(data.reason);
      return this.options.replay ? [] : [{ type: "session.turn", sessionId: this.options.sessionId, turnId, state: "failed", error: { message } }];
    }
    const out: ProviderEvent[] = [];
    const usage = this.turnUsage;
    if (!this.options.replay && usage.inputTokens + usage.outputTokens > 0) {
      out.push({ type: "session.usage", sessionId: this.options.sessionId, turnId, usage: { ...usage } });
    }
    out.push({ type: "session.turn", sessionId: this.options.sessionId, turnId, state: "completed", metrics: this.metrics() });
    return out;
  }

  private metrics(): ProviderMetric[] {
    const metrics: ProviderMetric[] = [];
    if (this.model) metrics.push({ label: "Model", value: this.model });
    const usage = this.turnUsage;
    if (usage.inputTokens + usage.outputTokens > 0) {
      metrics.push({ label: "Tokens", value: `${compact(usage.inputTokens + usage.cachedInputTokens)} ↑ · ${compact(usage.outputTokens)} ↓` });
      const total = usage.inputTokens + usage.cachedInputTokens;
      if (total > 0) metrics.push({ label: "Cache", value: `${Math.round((usage.cachedInputTokens / total) * 100)}%` });
    }
    return metrics;
  }

  private userMessage(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const source = data.source ?? {};
    const kind = source.kind ?? "user";
    const text = textOf(data.content);
    if (kind === "user") {
      const messageId = typeof data.id === "string" ? data.id : undefined;
      const pending = messageId ? this.pending.get(messageId) : undefined;
      if (messageId) this.pending.delete(messageId);
      const out: ProviderEvent[] = [this.item(event, {
        type: "user_message",
        id: `user:${messageId ?? `${this.options.dshSessionId}:${event.seq}`}`,
        text,
        ...(messageId ? { messageId } : {}),
        ...(pending ? { clientMessageId: pending.clientMessageId } : {}),
      })];
      const turnId = this.turnId ?? `${this.options.dshSessionId}:${event.seq}`;
      if (pending && !pending.acknowledged && !this.options.replay) out.push(this.promptResult(pending, turnId));
      if (!pending && messageId && !this.options.replay) {
        this.seen.set(messageId, turnId);
        if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.keys().next().value!);
      }
      return out;
    }
    if (kind === "subagent-settled" || kind === "agent-message") {
      const summary = typeof source.summary === "string" ? source.summary : text;
      return [this.item(event, { type: "notification", id: `notice:${this.options.dshSessionId}:${event.seq}`, level: "info", message: truncate(summary, 2000) })];
    }
    // Runtime context, skill catalogues and instructions are dsh's own scaffolding.
    return [];
  }

  private assistantMessage(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const usage = data.usage ?? {};
    this.turnUsage.inputTokens += num(usage.inputTokens);
    this.turnUsage.cachedInputTokens += num(usage.cacheReadTokens);
    this.turnUsage.outputTokens += num(usage.outputTokens);
    const message = data.message ?? {};
    const id = typeof message.id === "string" ? message.id : `${this.options.dshSessionId}:${event.seq}`;
    const out: ProviderEvent[] = [];
    const parts: any[] = Array.isArray(message.content) ? message.content : [];
    parts.forEach((part, index) => {
      if (part?.type === "reasoning" && typeof part.text === "string" && part.text.trim()) {
        out.push(this.item(event, { type: "reasoning", id: `reasoning:${id}:${index}`, text: part.text }));
      } else if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        out.push(this.item(event, { type: "assistant_message", id: `assistant:${id}:${index}`, text: part.text, messageId: id }));
      }
    });
    return out;
  }

  private toolCall(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const callId = String(data.callId ?? event.seq);
    const name = String(data.name ?? "tool");
    const input = parseArguments(data.arguments);
    const mcp = mcpIdentity(name);
    this.tools.set(callId, { name, input, ...(mcp ? { mcp } : {}) });
    return [this.item(event, {
      type: "tool_call",
      id: `tool:${callId}`,
      callId,
      name,
      ...(mcp ? { mcp } : {}),
      status: "running",
      error: null,
      detail: toolDetail(name, input, undefined),
    })];
  }

  private toolResult(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const message = data.message ?? {};
    const callId = String(message.toolCallId ?? message.source?.callId ?? "");
    if (!callId) return [];
    const tool = this.tools.get(callId) ?? { name: "tool", input: {} };
    this.tools.delete(callId);
    const output = truncate(textOf(message.content), MAX_TOOL_OUTPUT);
    const aborted = data.error?.name === "AbortError";
    const base = {
      type: "tool_call" as const,
      id: `tool:${callId}`,
      callId,
      name: tool.name,
      ...(tool.mcp ? { mcp: tool.mcp } : {}),
      detail: toolDetail(tool.name, tool.input, output),
    };
    if (aborted) return [this.item(event, { ...base, status: "canceled", error: null })];
    if (message.isError === true) return [this.item(event, { ...base, status: "failed", error: output || "failed" })];
    return [this.item(event, { ...base, status: "completed", error: null })];
  }

  private todo(event: DshEvent, data: Record<string, any>): ProviderEvent[] {
    const todos: any[] = Array.isArray(data.todos) ? data.todos : [];
    return [this.item(event, {
      type: "todo",
      id: this.todoId,
      items: todos.map((todo, index) => {
        const status = todo?.status === "completed" || todo?.status === "in_progress" ? todo.status : "pending";
        return { id: String(index), text: String(todo?.content ?? ""), completed: status === "completed", status };
      }),
    })];
  }

  private item(event: DshEvent, item: ProviderTimelineItem): ProviderEvent {
    return {
      type: "timeline.item",
      sessionId: this.options.sessionId,
      item,
      ...(typeof event.time === "number" ? { timestamp: new Date(event.time).toISOString() } : {}),
    };
  }
}

/** Paseo's structured view of a dsh tool call, from its name and arguments. */
export function toolDetail(name: string, input: Record<string, unknown>, output: string | undefined): ProviderToolCallDetail {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  switch (name) {
    case "bash": {
      const exit = output?.match(/\[exit code: (-?\d+)\]/);
      return { type: "shell", command: str("command") ?? "", ...(output !== undefined ? { output } : {}), ...(exit ? { exitCode: Number(exit[1]) } : {}) };
    }
    case "read":
      return { type: "read", filePath: str("path") ?? str("file_path") ?? str("filePath") ?? "", ...(output !== undefined ? { content: output } : {}) };
    case "write":
      return { type: "write", filePath: str("path") ?? str("file_path") ?? str("filePath") ?? "", ...(str("content") !== undefined ? { content: str("content") } : {}) };
    case "edit":
      return {
        type: "edit",
        filePath: str("path") ?? str("file_path") ?? str("filePath") ?? "",
        ...(str("old_string") ?? str("oldString") ? { oldString: str("old_string") ?? str("oldString") } : {}),
        ...(str("new_string") ?? str("newString") ? { newString: str("new_string") ?? str("newString") } : {}),
      };
    case "grep":
    case "glob":
      return { type: "search", query: str("pattern") ?? str("query") ?? "", toolName: name, ...(output !== undefined ? { content: output } : {}) };
    case "web_search":
      return { type: "search", query: str("query") ?? "", toolName: "web_search", ...(output !== undefined ? { content: output } : {}) };
    case "web_fetch":
      return { type: "fetch", url: str("url") ?? "", ...(str("prompt") ? { prompt: str("prompt") } : {}), ...(output !== undefined ? { result: output } : {}) };
    case "subagent":
    case "subagent_fork":
      return { type: "sub_agent", subAgentType: name, ...(str("description") ? { description: str("description") } : {}), log: output ?? "" };
    default:
      return { type: "unknown", input: input as JsonValue, output: output ?? null };
  }
}

function mcpIdentity(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(name);
  return match ? { server: match[1]!, tool: match[2]! } : undefined;
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { arguments: value };
  }
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function describeReason(reason: unknown): string {
  if (typeof reason !== "object" || reason === null) return "the turn failed";
  const r = reason as Record<string, unknown>;
  const detail = typeof r.message === "string" ? r.message : typeof r.error === "string" ? r.error : undefined;
  return detail ? `the turn failed: ${detail}` : `the turn ended: ${String(r.kind ?? "unknown")}`;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}
