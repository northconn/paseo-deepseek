// Newline-delimited JSON-RPC 2.0 over a child process's stdio, as both dsh's SDK profile and its
// ACP profile speak it. One frame per line; a frame with `id` and `method` is a request, `id` alone
// a response, `method` alone a notification. Malformed lines are ignored, as dsh does.

import type { Readable, Writable } from "node:stream";

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(error: RpcError) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
  /** dsh puts the useful explanation in `data.details`; the message is often just "Internal error". */
  get details(): string | undefined {
    const details = (this.data as { details?: unknown } | undefined)?.details;
    return typeof details === "string" ? details : undefined;
  }
}

type RequestHandler = (method: string, params: unknown) => Promise<unknown>;
type NotificationHandler = (method: string, params: unknown) => void;

export interface JsonRpcPeerOptions {
  input: Readable;
  output: Writable;
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;
  /** Called once when the input ends or errors; every pending request is rejected first. */
  onClose?: (reason: Error) => void;
}

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = "";
  private closed: Error | null = null;
  private readonly output: Writable;
  private readonly options: JsonRpcPeerOptions;

  constructor(options: JsonRpcPeerOptions) {
    this.options = options;
    this.output = options.output;
    options.input.setEncoding("utf8");
    options.input.on("data", (chunk: string) => this.receive(chunk));
    options.input.on("end", () => this.close(new Error("the dsh process closed its output")));
    options.input.on("error", (error: Error) => this.close(error));
    // Writes after the process exited must not crash the daemon's plugin process.
    this.output.on("error", (error: Error) => this.close(error));
  }

  get isClosed(): boolean {
    return this.closed !== null;
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  close(reason: Error): void {
    if (this.closed) return;
    this.closed = reason;
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    this.options.onClose?.(reason);
  }

  private write(frame: unknown): void {
    try {
      this.output.write(`${JSON.stringify(frame)}\n`);
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.dispatch(line);
    }
  }

  private dispatch(line: string): void {
    let frame: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: RpcError };
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame === null || typeof frame !== "object") return;
    if (frame.method !== undefined && frame.id !== undefined) {
      void this.answer(frame.id, frame.method, frame.params);
    } else if (frame.method !== undefined) {
      this.options.onNotification?.(frame.method, frame.params);
    } else if (typeof frame.id === "number") {
      const waiter = this.pending.get(frame.id);
      if (!waiter) return;
      this.pending.delete(frame.id);
      if (frame.error) waiter.reject(new JsonRpcError(frame.error));
      else waiter.resolve(frame.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    if (!this.options.onRequest) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await this.options.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result: result ?? {} });
    } catch (error) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }
}
