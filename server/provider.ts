// The `deepseek` Paseo provider: DeepSeek Harness over its SDK protocol. One dsh process per Paseo
// root session, started on the first prompt and resumed after an interrupt or a configuration
// change. dsh sub-agents become Paseo child sessions.

import { randomUUID } from "node:crypto";

import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderMode,
  type ProviderPermissionResponse,
  type ProviderRegistration,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";

import { readCatalog, splitModelId } from "./catalog.ts";
import { dshHome, readSessionLog } from "./history.ts";
import { mcpRows, startupPatch, systemPromptBase } from "./patch.ts";
import { describe, DshRuntime } from "./runtime.ts";
import { TimelineMapper, type DshEvent } from "./timeline.ts";

export const PROVIDER_ID = "deepseek";
const PERSISTENCE_VERSION = 1;
const DUMP_CACHE_MS = 30_000;
const DUMP_TIMEOUT_MS = 30_000;
const MAX_REPLAY_DEPTH = 3;

const SUPPORTED = [
  "prompt.message",
  "prompt.image",
  "prompt.steer",
  "session.persistence",
  "session.configure",
  "session.subsession",
  "session.can_stop_runtime",
  "session.launch_wrap",
  "permission",
  "request.cancel",
] as const;

/** dsh permission presets, applied through `DSH_PERMISSION_MODE` when the process starts. */
export const MODES: ProviderMode[] = [
  { id: "workspace-write", label: "Ask", description: "Writes inside the workspace; asks before anything else", permissionTier: "moderate", isUnattended: false },
  { id: "read-only", label: "Read only", description: "No writes; asks before anything that changes state", permissionTier: "safe", isUnattended: false },
  { id: "danger-full-access", label: "Full access", description: "No sandbox and no approvals", permissionTier: "dangerous", isUnattended: true, colorTier: "dangerous" },
];
const MODE_IDS = new Set(MODES.map((mode) => mode.id));

export interface ProviderDeps {
  log(event: string, fields?: Record<string, unknown>): void;
}

/**
 * Provider option keeping dsh's own agent-messaging tools (`wait_agent`, `send_message`,
 * `list_agents`). Off by default: they reach only dsh's in-process sub-agents, and an agent that
 * waits on `wait_agent` holds its turn open. Set it per agent, or as a default in `config.json`.
 */
export const AGENT_MESSAGING_OPTION = "dshAgentMessaging";

interface SessionNode {
  paseoId: string;
  dshId: string;
  mapper: TimelineMapper;
  root: RootSession;
}

interface RootSession {
  paseoId: string;
  dshId: string;
  config: ProviderSessionConfig;
  model: string;
  mode: string;
  thinking?: string;
  /** Set by `session.configure`; otherwise read from the session's provider options. */
  agentMessaging?: boolean;
  /** False until dsh has stored the session (first prompt), so a resume would find nothing. */
  stored: boolean;
  runtime: DshRuntime | null;
  starting: Promise<DshRuntime> | null;
  /** A configuration change waits for the process to go idle, then restarts it. */
  restartPending: boolean;
  busy: Set<string>;
  nodes: Map<string, SessionNode>;
  titles: Map<string, string>;
  /** Sub-agent tool calls per parent dsh session, oldest first, waiting for their child to start. */
  spawning: Map<string, { callId: string; description?: string }[]>;
  /**
   * Messages dsh accepted for the root session but has not started yet, by dsh message id. dsh
   * keeps them only in the running process: they are sent again after a restart.
   */
  queued: Map<string, QueuedPrompt>;
}

interface QueuedPrompt {
  clientMessageId: string;
  delivery: "auto" | "steer";
  contentBlocks: Record<string, unknown>[];
}

export function createProvider(deps: ProviderDeps): ProviderRegistration {
  return {
    id: PROVIDER_ID,
    label: "DeepSeek (dsh SDK)",
    description: "DeepSeek Harness over its SDK protocol",
    icon: "assets/icon.svg",
    command: ["dsh"],
    launchWrap: true,
    catalogRefresh: "on_demand",
    async status({ launch }) {
      if (!launch) return { available: false, diagnostic: "no dsh command is configured" };
      try {
        const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], { env: launch.env, timeout: 10_000 });
        return { available: true, diagnostic: `dsh ${stdout.trim()} · home ${dshHome(launch.env)}` };
      } catch (error) {
        return { available: false, diagnostic: describe(error, "dsh --version failed").message };
      }
    },
    async connect(request) {
      if (!request.launch) throw new Error("no dsh command is configured");
      return new DeepSeekConnection(request.launch, negotiateProviderCapabilities(request.capabilities, SUPPORTED), deps);
    },
  };
}

class DeepSeekConnection implements ProviderConnection {
  readonly version = 1;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly roots = new Map<string, RootSession>();
  /** Every live node by dsh session id, across roots. */
  private readonly byDshId = new Map<string, SessionNode>();
  private readonly pendingPermissions = new Map<string, { sessionId: string; resolve: (response: ProviderPermissionResponse) => void }>();
  private readonly catalogRequests = new Map<string, AbortController>();
  private dumpCache: { at: number; base: ReturnType<typeof systemPromptBase> } | null = null;
  private closed = false;

  private readonly launch: ProviderLaunch;
  readonly capabilities: readonly string[];
  private readonly deps: ProviderDeps;

  constructor(launch: ProviderLaunch, capabilities: readonly string[], deps: ProviderDeps) {
    this.launch = launch;
    this.capabilities = capabilities;
    this.deps = deps;
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.catalogRequests.values()) controller.abort();
    await Promise.all([...this.roots.values()].map((root) => this.stopRuntime(root)));
    this.roots.clear();
    this.byDshId.clear();
  }

  async send(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        return this.catalog(input.requestId);
      case "request.cancel":
        this.catalogRequests.get(input.requestId)?.abort();
        return;
      case "session.open":
        return this.guard(input.requestId, () => this.open(input));
      case "session.prompt":
        return this.prompt(input.sessionId, input.prompt);
      case "session.interrupt":
        return this.guard(input.requestId, () => this.interrupt(input.sessionId));
      case "session.permission":
        return this.permission(input.permissionId, input.response);
      case "session.configure":
        return this.guard(input.requestId, () => this.configure(input.sessionId, input.changes));
      case "session.can_stop_runtime":
        return this.canStop(input.requestId, input.sessionId);
      case "session.close":
        return this.guard(input.requestId, () => this.closeSession(input.sessionId));
      default:
        if ("requestId" in input && typeof input.requestId === "string") {
          this.emit({ type: "request.failed", requestId: input.requestId, error: { message: `${input.type} is not supported by the DeepSeek provider` } });
        }
    }
  }

  private emit(event: ProviderEvent): void {
    if (this.closed && event.type !== "session.closed") return;
    for (const listener of this.listeners) listener(event);
  }

  private async guard(requestId: string, work: () => Promise<boolean | void>): Promise<void> {
    try {
      const done = await work();
      if (done !== false) this.emit({ type: "request.completed", requestId });
    } catch (error) {
      this.emit({ type: "request.failed", requestId, error: { message: error instanceof Error ? error.message : String(error) } });
    }
  }

  // --- catalogue -----------------------------------------------------------------------------

  private async catalog(requestId: string): Promise<void> {
    const controller = new AbortController();
    this.catalogRequests.set(requestId, controller);
    try {
      const catalog = await readCatalog(this.launch, controller.signal);
      if (!controller.signal.aborted) this.emit({ type: "catalog", requestId, catalog: { ...catalog, modes: MODES, defaultMode: defaultMode(this.launch.env) } });
    } catch (error) {
      if (!controller.signal.aborted) this.emit({ type: "request.failed", requestId, error: { message: error instanceof Error ? error.message : String(error) } });
    } finally {
      this.catalogRequests.delete(requestId);
    }
  }

  // --- sessions ------------------------------------------------------------------------------

  private async open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<boolean> {
    const stored = persistedId(input.persistence);
    const dshId = stored ?? randomUUID();
    const model = input.config.model && splitModelId(input.config.model) ? input.config.model : undefined;
    if (!model) throw new Error(input.config.model ? `"${input.config.model}" is not a DeepSeek Harness model id (provider/model)` : "no DeepSeek Harness model was selected");
    const mode = input.config.mode && MODE_IDS.has(input.config.mode) ? input.config.mode : defaultMode({ ...this.launch.env, ...input.config.env });
    const root: RootSession = {
      paseoId: input.sessionId,
      dshId,
      config: input.config,
      model,
      mode,
      ...(input.config.thinkingOption ? { thinking: input.config.thinkingOption } : {}),
      stored: stored !== null,
      runtime: null,
      starting: null,
      restartPending: false,
      busy: new Set(),
      nodes: new Map(),
      titles: new Map(),
      spawning: new Map(),
      queued: new Map(),
    };
    const node: SessionNode = { paseoId: input.sessionId, dshId, root, mapper: new TimelineMapper({ sessionId: input.sessionId, dshSessionId: dshId }) };
    root.nodes.set(dshId, node);
    this.roots.set(input.sessionId, root);
    this.byDshId.set(dshId, node);

    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: this.sessionCapabilities(),
      restoration: "core",
      persistence: { version: PERSISTENCE_VERSION, data: { sessionId: dshId } },
      cwd: input.config.cwd,
    });
    if (stored && input.history === "replay") await this.replay(root);
    this.emit({ type: "session.config", sessionId: input.sessionId, config: this.configState(root) });
    this.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    this.deps.log("session.opened", { sessionId: input.sessionId, resumed: stored !== null });
    return false;
  }

  private sessionCapabilities(): string[] {
    return this.capabilities.filter((capability) => capability !== "request.cancel");
  }

  private configState(root: RootSession): ProviderConfigState {
    return {
      model: root.model,
      mode: root.mode,
      ...(root.thinking ? { thinkingOption: root.thinking } : {}),
      models: [],
      modes: MODES,
      thinkingOptions: [],
      controls: [
        {
          type: "toggle",
          key: AGENT_MESSAGING_OPTION,
          label: "dsh agent messaging",
          description: "Keep dsh's wait_agent, send_message and list_agents tools. An agent waiting on wait_agent cannot take your messages. Applies when the agent is next idle.",
          icon: "MessagesSquare",
          defaultValue: false,
        },
      ],
      providerOptions: { [AGENT_MESSAGING_OPTION]: agentMessaging(root) },
    };
  }

  /** Replays a stored session and, below it, the sub-agents it started (to a bounded depth). */
  private async replay(root: RootSession, dshId = root.dshId, paseoId = root.paseoId, depth = 0): Promise<void> {
    const events = await readSessionLog(dshHome(this.launch.env), dshId).catch(() => []);
    const mapper = new TimelineMapper({ sessionId: paseoId, dshSessionId: dshId, replay: true });
    const children: { id: string; title?: string; callId?: string }[] = [];
    const spawnCalls: { callId: string; description?: string }[] = [];
    for (const event of events) {
      const data = (event.data ?? {}) as Record<string, unknown>;
      if (event.type === "tool/call" && (data.name === "subagent" || data.name === "subagent_fork") && typeof data.callId === "string") {
        const description = describeSpawn(data.arguments);
        spawnCalls.push({ callId: data.callId, ...(description ? { description } : {}) });
      }
      if (event.type === "subagent/catalog" && typeof data.childId === "string" && !children.some((c) => c.id === data.childId)) {
        const spawn = spawnCalls.shift();
        const title = typeof data.label === "string" ? data.label : spawn?.description;
        children.push({ id: data.childId, ...(title ? { title } : {}), ...(spawn ? { callId: spawn.callId } : {}) });
      }
      for (const out of mapper.map(event)) this.emit(out);
    }
    if (depth >= MAX_REPLAY_DEPTH) return;
    for (const child of children) {
      const childPaseoId = `${root.paseoId}:${child.id}`;
      if (!root.nodes.has(child.id)) {
        const node: SessionNode = { paseoId: childPaseoId, dshId: child.id, root, mapper: new TimelineMapper({ sessionId: childPaseoId, dshSessionId: child.id }) };
        root.nodes.set(child.id, node);
        this.byDshId.set(child.id, node);
      }
      this.emit({
        type: "session.opened",
        sessionId: childPaseoId,
        parentSessionId: paseoId,
        capabilities: ["prompt.message", "prompt.steer"],
        restoration: "parent",
        cwd: root.config.cwd,
        ...(child.title ? { title: child.title } : {}),
        ...(child.callId ? { toolCallId: child.callId } : {}),
      });
      await this.replay(root, child.id, childPaseoId, depth + 1);
      this.emit({ type: "session.ready", sessionId: childPaseoId });
    }
  }

  private async closeSession(sessionId: string): Promise<void> {
    const root = this.roots.get(sessionId);
    if (!root) return;
    await this.stopRuntime(root);
    for (const node of root.nodes.values()) this.byDshId.delete(node.dshId);
    this.roots.delete(sessionId);
    this.emit({ type: "session.closed", sessionId });
  }

  private nodeFor(paseoId: string): SessionNode | undefined {
    const root = this.roots.get(paseoId);
    if (root) return root.nodes.get(root.dshId);
    for (const candidate of this.roots.values()) {
      for (const node of candidate.nodes.values()) if (node.paseoId === paseoId) return node;
    }
    return undefined;
  }

  // --- prompts -------------------------------------------------------------------------------

  private async prompt(sessionId: string, prompt: Extract<ProviderInput, { type: "session.prompt" }>["prompt"]): Promise<void> {
    const fail = (message: string) =>
      this.emit({ type: "session.prompt_result", sessionId, clientMessageId: prompt.clientMessageId, result: { type: "failed", error: { message } } });
    const node = this.nodeFor(sessionId);
    if (!node) return fail("the session is not open");
    if (prompt.input.type !== "message") return fail("DeepSeek Harness commands are not supported yet");
    try {
      // A configuration change waits for idle; dsh's idle status can trail the turn's end, so a
      // message right after the turn applies the pending restart first when no turn is running.
      const root = node.root;
      if (root.restartPending && root.runtime && [...root.nodes.values()].every((each) => !each.mapper.currentTurnId)) {
        root.restartPending = false;
        await this.stopRuntime(root);
      }
      const runtime = await this.ensureRuntime(node.root);
      const contentBlocks = toContentBlocks(prompt.input.content);
      if (contentBlocks.length === 0) return fail("the message is empty");
      const receipt = await runtime.request<{ messageId: string }>("session/prompt", { sessionId: node.dshId, contentBlocks });
      node.root.stored = true;
      if (node.dshId === node.root.dshId) {
        node.root.queued.set(receipt.messageId, { clientMessageId: prompt.clientMessageId, delivery: prompt.delivery, contentBlocks });
      }
      // dsh's SDK cannot add input to a running turn: it queues the message and starts it the moment
      // the turn ends. Paseo waits for a prompt's result before it follows the turn, so a message
      // that arrives mid-turn is acknowledged against the running turn as soon as dsh has queued it.
      for (const event of node.mapper.expectPrompt(receipt.messageId, { clientMessageId: prompt.clientMessageId, delivery: prompt.delivery })) this.emit(event);
    } catch (error) {
      fail(describe(error, "DeepSeek Harness did not accept the message").message);
    }
  }

  private ensureRuntime(root: RootSession): Promise<DshRuntime> {
    if (root.runtime?.alive) return Promise.resolve(root.runtime);
    if (!root.starting) {
      root.starting = this.startRuntime(root).finally(() => {
        root.starting = null;
      });
    }
    return root.starting;
  }

  private async startRuntime(root: RootSession): Promise<DshRuntime> {
    const env = { ...root.config.env, DSH_PERMISSION_MODE: root.mode };
    const mcp = mcpRows(root.config.mcpServers);
    for (const skipped of mcp.skipped) this.deps.log("mcp.skipped", { sessionId: root.paseoId, server: skipped.name, reason: skipped.reason });
    const systemPrompt = root.config.systemPrompt?.trim() ? root.config.systemPrompt : undefined;
    let base: string | undefined;
    if (systemPrompt) {
      const result = await this.systemPromptBase();
      if ("error" in result) throw new Error(`DeepSeek Harness cannot apply the session's system instructions because ${result.error}; the session was not started without them`);
      base = result.config;
    }
    const patch = startupPatch({
      mcp,
      disableAgentMessaging: !agentMessaging(root),
      ...(systemPrompt ? { systemPrompt, systemPromptBase: base } : {}),
    });
    const route = splitModelId(root.model)!;
    let runtime: DshRuntime | undefined;
    runtime = await DshRuntime.start({
      launch: { ...this.launch, env: { ...this.launch.env } },
      cwd: root.config.cwd,
      env: { ...env, ...mcp.env },
      patch,
      provider: route.provider,
      model: route.model,
      ...(root.thinking ? { reasoningEffort: root.thinking } : {}),
      ...(root.config.wrap ? { wrap: root.config.wrap } : {}),
      onNotification: (method, params) => this.notification(root, method, params),
      onRequest: (method, params) => this.request(root, method, params),
      onExit: (error) => this.runtimeExited(root, runtime, error),
    });
    if (root.stored) {
      try {
        await runtime.request("session/resume", { sessionId: root.dshId });
      } catch (error) {
        await runtime.stop();
        throw describe(error, "DeepSeek Harness could not resume the session");
      }
    }
    root.runtime = runtime;
    this.deps.log("runtime.started", { sessionId: root.paseoId, mcpServers: mcp.rows.length, systemPrompt: systemPrompt ? systemPrompt.length : 0 });
    await this.redeliver(root, runtime);
    return runtime;
  }

  private async systemPromptBase(): Promise<ReturnType<typeof systemPromptBase>> {
    if (this.dumpCache && Date.now() - this.dumpCache.at < DUMP_CACHE_MS) return this.dumpCache.base;
    try {
      const { stdout } = await execCommand(this.launch.command, [...this.launch.args, "--profile", "sdk", "--dump-config"], { env: this.launch.env, timeout: DUMP_TIMEOUT_MS });
      const base = systemPromptBase(stdout);
      this.dumpCache = { at: Date.now(), base };
      return base;
    } catch (error) {
      return { error: describe(error, "its configuration could not be read").message };
    }
  }

  private runtimeExited(root: RootSession, runtime: DshRuntime | undefined, error: Error | null): void {
    if (root.runtime && runtime && root.runtime !== runtime) return;
    root.runtime = null;
    root.busy.clear();
    for (const node of root.nodes.values()) {
      for (const event of node.mapper.abandonTurn(error ? "failed" : "canceled", error?.message)) this.emit(event);
    }
    if (error) {
      this.deps.log("runtime.exited", { sessionId: root.paseoId, unexpected: true });
      this.emit({ type: "timeline.item", sessionId: root.paseoId, item: { type: "error", id: `error:${randomUUID()}`, message: error.message } });
    }
  }

  private async stopRuntime(root: RootSession): Promise<void> {
    const runtime = root.runtime ?? (root.starting ? await root.starting.catch(() => null) : null);
    if (!runtime) return;
    await runtime.stop();
  }

  private async interrupt(sessionId: string): Promise<void> {
    const node = this.nodeFor(sessionId);
    if (!node) return;
    // dsh's SDK has no cancel: stopping the process abandons the turn (and its in-process
    // sub-agents); the next prompt resumes the session in a new process.
    await this.stopRuntime(node.root);
    // Messages Paseo already counts as delivered run next, as they would have without the stop.
    if (node.root.queued.size > 0) void this.ensureRuntime(node.root).catch(() => undefined);
  }

  /** Sends again, in order, the messages the previous process accepted but never started. */
  private async redeliver(root: RootSession, runtime: DshRuntime): Promise<void> {
    if (root.queued.size === 0) return;
    const queued = [...root.queued.values()];
    root.queued.clear();
    const node = root.nodes.get(root.dshId)!;
    for (const prompt of queued) {
      try {
        const receipt = await runtime.request<{ messageId: string }>("session/prompt", { sessionId: root.dshId, contentBlocks: prompt.contentBlocks });
        root.queued.set(receipt.messageId, prompt);
        // Paseo already has these prompts' results; only the user message is still to come.
        node.mapper.expectPrompt(receipt.messageId, { clientMessageId: prompt.clientMessageId, delivery: prompt.delivery, acknowledged: true });
      } catch (error) {
        this.emit({ type: "timeline.item", sessionId: root.paseoId, item: { type: "error", id: `error:${randomUUID()}`, message: describe(error, "A queued message could not be sent again after the restart").message } });
      }
    }
    this.deps.log("queue.redelivered", { sessionId: root.paseoId, count: queued.length });
  }

  // --- configuration -------------------------------------------------------------------------

  private async configure(sessionId: string, changes: Extract<ProviderInput, { type: "session.configure" }>["changes"]): Promise<void> {
    const root = this.roots.get(sessionId);
    if (!root) throw new Error("only a root session can be reconfigured");
    if (changes.model !== undefined && changes.model !== null) {
      if (!splitModelId(changes.model)) throw new Error(`"${changes.model}" is not a DeepSeek Harness model id`);
      root.model = changes.model;
    }
    if (changes.mode !== undefined && changes.mode !== null) {
      if (!MODE_IDS.has(changes.mode)) throw new Error(`"${changes.mode}" is not a DeepSeek Harness mode`);
      root.mode = changes.mode;
    }
    if (changes.providerOptions && AGENT_MESSAGING_OPTION in changes.providerOptions) {
      const value = changes.providerOptions[AGENT_MESSAGING_OPTION];
      if (value !== null && typeof value !== "boolean") throw new Error(`${AGENT_MESSAGING_OPTION} must be true or false`);
      root.agentMessaging = value === null ? undefined : value;
    }
    if (changes.thinkingOption !== undefined) {
      if (changes.thinkingOption === null) delete root.thinking;
      else root.thinking = changes.thinkingOption;
    }
    if (root.runtime) {
      // The process reads model, effort and permission mode only when it starts.
      if (root.busy.size === 0) await this.stopRuntime(root);
      else root.restartPending = true;
    }
    this.emit({ type: "session.config", sessionId, config: this.configState(root) });
  }

  private canStop(requestId: string, sessionId: string): void {
    const root = this.nodeFor(sessionId)?.root;
    this.emit({ type: "session.can_stop_runtime", requestId, sessionId, canStop: !root || root.busy.size === 0 });
  }

  // --- notifications from dsh ----------------------------------------------------------------

  private notification(root: RootSession, method: string, params: any): void {
    if (method === "session.event") return this.sessionEvent(root, params?.sessionId, params?.event);
    if (method === "session.status") return this.status(root, params?.sessionId, params?.status);
    if (method === "subagent.started") return this.subagentStarted(root, params?.parentSessionId, params?.childSessionId);
  }

  private sessionEvent(root: RootSession, dshId: unknown, event: DshEvent | undefined): void {
    if (typeof dshId !== "string" || !event || typeof event.type !== "string") return;
    if (event.type === "subagent/catalog") {
      const data = (event.data ?? {}) as { childId?: unknown; label?: unknown; name?: unknown };
      if (typeof data.childId === "string") {
        const title = typeof data.label === "string" ? data.label : typeof data.name === "string" ? data.name : undefined;
        if (title) root.titles.set(data.childId, title);
      }
      return;
    }
    const node = root.nodes.get(dshId);
    if (!node) return;
    if (event.type === "user/message" && dshId === root.dshId) {
      const id = (event.data as { id?: unknown } | undefined)?.id;
      if (typeof id === "string") root.queued.delete(id);
    }
    if (event.type === "tool/call") {
      const data = (event.data ?? {}) as { name?: unknown; callId?: unknown; arguments?: unknown };
      if ((data.name === "subagent" || data.name === "subagent_fork") && typeof data.callId === "string") {
        const description = describeSpawn(data.arguments);
        const queue = root.spawning.get(dshId) ?? [];
        queue.push({ callId: data.callId, ...(description ? { description } : {}) });
        root.spawning.set(dshId, queue);
      }
    }
    for (const out of node.mapper.map(event)) this.emit(out);
  }

  private status(root: RootSession, dshId: unknown, status: unknown): void {
    if (typeof dshId !== "string") return;
    if (status === "running") root.busy.add(dshId);
    else root.busy.delete(dshId);
    if (root.busy.size === 0 && root.restartPending) {
      root.restartPending = false;
      void this.stopRuntime(root);
    }
  }

  private subagentStarted(root: RootSession, parent: unknown, child: unknown): void {
    if (typeof parent !== "string" || typeof child !== "string") return;
    const parentNode = root.nodes.get(parent);
    if (!parentNode || root.nodes.has(child)) return;
    const paseoId = `${root.paseoId}:${child}`;
    const node: SessionNode = { paseoId, dshId: child, root, mapper: new TimelineMapper({ sessionId: paseoId, dshSessionId: child }) };
    root.nodes.set(child, node);
    this.byDshId.set(child, node);
    const spawn = root.spawning.get(parent)?.shift();
    const title = root.titles.get(child) ?? spawn?.description;
    this.emit({
      type: "session.opened",
      sessionId: paseoId,
      parentSessionId: parentNode.paseoId,
      ...(spawn ? { toolCallId: spawn.callId } : {}),
      capabilities: ["prompt.message", "prompt.steer"],
      restoration: "parent",
      cwd: root.config.cwd,
      ...(title ? { title } : {}),
    });
    this.emit({ type: "session.ready", sessionId: paseoId });
  }

  // --- approvals and questions from dsh ------------------------------------------------------

  private async request(root: RootSession, method: string, params: any): Promise<unknown> {
    const node = typeof params?.sessionId === "string" ? root.nodes.get(params.sessionId) : undefined;
    const sessionId = node?.paseoId ?? root.paseoId;
    if (method === "approval/request") {
      const response = await this.ask(sessionId, {
        name: String(params?.toolName ?? "tool"),
        kind: "tool",
        title: `Allow ${String(params?.toolName ?? "this tool")}?`,
        ...(typeof params?.reason === "string" ? { description: params.reason } : {}),
      });
      return { outcome: response.behavior === "allow" ? "allowed-once" : "rejected" };
    }
    if (method === "user-question/ask") {
      const questions: any[] = Array.isArray(params?.questions) ? params.questions : [];
      const response = await this.ask(sessionId, {
        name: "AskUserQuestion",
        kind: "question",
        title: questions.length === 1 ? String(questions[0]?.question ?? "Question") : "Questions",
        input: {
          questions: questions.map((question) => ({
            question: String(question?.question ?? ""),
            header: String(question?.header ?? ""),
            multiSelect: question?.multiSelect === true,
            options: (Array.isArray(question?.options) ? question.options : []).map((option: any) => ({
              label: String(option?.label ?? ""),
              description: String(option?.description ?? ""),
            })),
          })),
        },
      });
      if (response.behavior !== "allow") return { cancelled: true };
      return { answers: answersFrom(questions, response.updatedInput) };
    }
    throw new Error(`unsupported request ${method}`);
  }

  private ask(sessionId: string, request: { name: string; kind: "tool" | "question"; title: string; description?: string; input?: Record<string, any> }): Promise<ProviderPermissionResponse> {
    const id = randomUUID();
    return new Promise((resolve) => {
      this.pendingPermissions.set(id, { sessionId, resolve });
      this.emit({ type: "session.permission", sessionId, request: { id, ...request } });
    });
  }

  private async permission(permissionId: string, response: ProviderPermissionResponse): Promise<void> {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending) return;
    this.pendingPermissions.delete(permissionId);
    pending.resolve(response);
    this.emit({ type: "session.permission_resolved", sessionId: pending.sessionId, permissionId });
  }
}

/** The answers dsh expects, from Paseo's question response (`answers` keyed by question text). */
export function answersFrom(questions: any[], updatedInput: Record<string, unknown> | undefined): { id: string; selected: string[]; custom?: string }[] {
  const answers = (updatedInput?.answers ?? {}) as Record<string, unknown>;
  return questions.map((question) => {
    const raw = answers[String(question?.question ?? "")];
    const values = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/,\s*/).filter(Boolean) : [];
    const labels = new Set((Array.isArray(question?.options) ? question.options : []).map((option: any) => String(option?.label ?? "")));
    const selected = values.filter((value) => labels.has(value));
    const custom = values.filter((value) => !labels.has(value)).join(", ");
    return { id: String(question?.id ?? ""), selected, ...(custom ? { custom } : {}) };
  });
}

/** SDK content blocks from Paseo prompt content; attachments become text. */
export function toContentBlocks(content: readonly ProviderContent[]): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  for (const part of content) {
    switch (part.type) {
      case "text":
        if (part.text) blocks.push({ type: "text", text: part.text });
        break;
      case "image":
        blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
        break;
      case "uploaded_file":
        blocks.push({ type: "text", text: `[attached file: ${part.fileName} at ${part.path}]` });
        break;
      default: {
        const attachment = part as { type: string; title?: string | null; url?: string; body?: string | null; text?: string };
        const lines = [`[${attachment.type}${attachment.title ? `: ${attachment.title}` : ""}${attachment.url ? ` (${attachment.url})` : ""}]`];
        if (attachment.text) lines.push(attachment.text);
        else if (attachment.body) lines.push(attachment.body);
        blocks.push({ type: "text", text: lines.join("\n") });
      }
    }
  }
  return blocks;
}

/** A short title for a sub-agent, from its spawning tool call's arguments. */
function describeSpawn(argumentsValue: unknown): string | undefined {
  let args: unknown = argumentsValue;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  const description = (args as { description?: unknown } | null)?.description;
  return typeof description === "string" && description.trim() ? description.trim().slice(0, 120) : undefined;
}

function agentMessaging(root: RootSession): boolean {
  if (root.agentMessaging !== undefined) return root.agentMessaging;
  return root.config.providerOptions?.[AGENT_MESSAGING_OPTION] === true;
}

function persistedId(persistence: { version: number; data: unknown } | undefined): string | null {
  if (!persistence || persistence.version !== PERSISTENCE_VERSION) return null;
  const id = (persistence.data as { sessionId?: unknown } | null)?.sessionId;
  return typeof id === "string" && id ? id : null;
}

/** The mode a session starts in: `DSH_PERMISSION_MODE` from the provider's env, else "Ask". */
export function defaultMode(env: Readonly<Record<string, string>>): string {
  const configured = env.DSH_PERMISSION_MODE;
  return configured && MODE_IDS.has(configured) ? configured : "workspace-write";
}

