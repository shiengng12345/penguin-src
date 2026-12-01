// Client for the Penguin app's AI bridge (src-tauri/src/ai_bridge/server.rs).
// The MCP process holds no credential: every tool that needs one (or that
// changes something) is sent to the running app, which checks the AI
// permission table, asks the owner when needed, audits, and runs the SAME
// Rust function its UI uses. NDJSON over ~/.penguin/bridge.sock; the first
// line carries this app launch's token from ~/.penguin/bridge.token.
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BRIDGE_PROTOCOL = 1;
/** This MCP process (one AI client session): the app lets only this session read or close the streams it opens. */
const BRIDGE_SESSION = randomUUID();
const MAX_LINE = 9 * 1024 * 1024;

/** What the app says an AI can do next: the candidates to pick from (each with its own ready `retry` when the app
 * could build one), one sentence `fix`, and `retry` (ready arguments) when there is a single way out. */
export interface BridgeErrorDetails {
  candidates?: unknown[];
  fix?: string;
  retry?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BridgeErrorShape {
  code: string;
  message_zh: string;
  message_en: string;
  retryable: boolean;
  details?: BridgeErrorDetails;
}

export class BridgeCallError extends Error {
  readonly code: string;
  readonly message_zh: string;
  readonly message_en: string;
  readonly retryable: boolean;
  readonly details?: BridgeErrorDetails;
  constructor(shape: BridgeErrorShape) {
    super(shape.message_en);
    this.code = shape.code;
    this.message_zh = shape.message_zh;
    this.message_en = shape.message_en;
    this.retryable = shape.retryable;
    if (shape.details) this.details = shape.details;
  }
  toJSON(): { error: BridgeErrorShape & { message: string } } {
    return {
      error: {
        code: this.code,
        message: `${this.message_zh} / ${this.message_en}`,
        message_zh: this.message_zh,
        message_en: this.message_en,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export const APP_NOT_RUNNING: BridgeErrorShape = {
  code: "APP_NOT_RUNNING",
  message_zh: "请先打开 Penguin：这个工具由 Penguin App 执行",
  message_en: "Open Penguin first: this tool runs inside the Penguin app",
  retryable: true,
};

export function bridgeDir(): string {
  return process.env.PENGUIN_BRIDGE_DIR?.trim() || join(homedir(), ".penguin");
}

/** The token, only from a private file of this user (anything else: not running). */
export function readBridgeToken(dir = bridgeDir()): string | undefined {
  const path = join(dir, "bridge.token");
  try {
    const st = statSync(path);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o077) !== 0) return undefined;
    const token = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Set when Penguin started this process for an Agent 任务 run: the app then serves read-only tools only. */
export const AGENT_RUN_ID = process.env.PENGUIN_AGENT_RUN_ID?.trim() || undefined;

export interface BridgeOptions {
  client?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  dir?: string;
  /** Told true while the call waits for the owner's confirmation in Penguin, false once answered. Asking for it
   * tells the app this process understands status lines (an older one would read one as the answer). */
  onStatus?: (waitingForOwner: boolean) => void;
}

let nextId = 0;

/** One connection, one request, one answer. Cancels the call when `signal` aborts. */
export async function bridgeRequest(message: Record<string, unknown>, options: BridgeOptions = {}): Promise<Record<string, unknown>> {
  const dir = options.dir ?? bridgeDir();
  const token = readBridgeToken(dir);
  if (!token) throw new BridgeCallError(APP_NOT_RUNNING);
  const id = `m${process.pid}-${++nextId}`;
  const timeoutMs = options.timeoutMs ?? 120_000;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let helloOk = false;
    let buffer = "";
    const socket: Socket = createConnection({ path: join(dir, "bridge.sock") });
    const finish = (error: unknown, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.end();
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      finish(new BridgeCallError({ code: "TIMEOUT", message_zh: "Penguin 没有及时回复", message_en: "Penguin did not answer in time", retryable: true }));
    }, timeoutMs);
    const onAbort = () => {
      if (helloOk) socket.write(`${JSON.stringify({ t: "cancel", id })}\n`);
      finish(new BridgeCallError({ code: "CANCELLED", message_zh: "调用已取消", message_en: "The call was cancelled", retryable: false }));
    };
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.setEncoding("utf8");
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ECONNREFUSED", "ENOTSOCK", "EACCES"].includes(error.code ?? "")) {
        finish(new BridgeCallError(APP_NOT_RUNNING));
      } else {
        finish(new BridgeCallError({ code: "BRIDGE_ERROR", message_zh: `无法连接 Penguin：${error.code ?? "error"}`, message_en: `Cannot reach Penguin: ${error.code ?? error.message}`, retryable: true }));
      }
    });
    socket.on("close", () => finish(new BridgeCallError(APP_NOT_RUNNING)));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ t: "hello", token, client: options.client ?? "penguin-mcp", session: BRIDGE_SESSION, ...(options.onStatus ? { features: ["status"] } : {}), ...(AGENT_RUN_ID ? { run: AGENT_RUN_ID } : {}) })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) {
        finish(new BridgeCallError({ code: "RESULT_TOO_LARGE", message_zh: "结果太大", message_en: "The result is too large", retryable: false }));
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          finish(new BridgeCallError({ code: "BRIDGE_ERROR", message_zh: "Penguin 的回复看不懂", message_en: "Unreadable answer from Penguin", retryable: false }));
          return;
        }
        if (!helloOk) {
          if (parsed.t === "hello_ok") {
            helloOk = true;
            socket.write(`${JSON.stringify({ ...message, id })}\n`);
            continue;
          }
          // A stale token (the app restarted between read and connect) reads as not running.
          finish(new BridgeCallError(APP_NOT_RUNNING));
          return;
        }
        if (parsed.id !== id) continue;
        if (parsed.t === "status") {
          options.onStatus?.(parsed.waiting === "owner");
          continue;
        }
        finish(undefined, parsed);
        return;
      }
    });
  });
}

function asError(value: unknown): BridgeCallError {
  const e = (value ?? {}) as Partial<BridgeErrorShape>;
  return new BridgeCallError({
    code: typeof e.code === "string" ? e.code : "BRIDGE_ERROR",
    message_zh: typeof e.message_zh === "string" ? e.message_zh : "Penguin 返回了错误",
    message_en: typeof e.message_en === "string" ? e.message_en : "Penguin returned an error",
    retryable: e.retryable === true,
    ...(e.details && typeof e.details === "object" && !Array.isArray(e.details) ? { details: e.details } : {}),
  });
}

/** Runs a bridge tool in the app; resolves with its data or throws BridgeCallError. */
export async function bridgeCall(tool: string, args: Record<string, unknown>, options: BridgeOptions & { reason?: string } = {}): Promise<unknown> {
  const answer = await bridgeRequest({ t: "call", tool, args, ...(options.reason ? { reason: options.reason } : {}) }, options);
  if (answer.ok === true) return answer.data;
  throw asError(answer.error);
}

/** What the app sends beside a tool's data (src-tauri/src/ai_bridge/envelope.rs). */
export interface BridgeMeta {
  tool: string;
  truncated: boolean;
  bytes: number;
  requestId: string;
  nextCursor?: string;
  nextTools?: string[];
  cache?: "hit" | "miss";
  [key: string]: unknown;
}

/** `bridgeCall`, also returning the answer's `meta` (absent from an older app). */
export async function bridgeCallWithMeta(tool: string, args: Record<string, unknown>, options: BridgeOptions & { reason?: string } = {}): Promise<{ data: unknown; meta?: BridgeMeta }> {
  const answer = await bridgeRequest({ t: "call", tool, args, ...(options.reason ? { reason: options.reason } : {}) }, options);
  if (answer.ok === true) return { data: answer.data, meta: answer.meta as BridgeMeta | undefined };
  throw asError(answer.error);
}

/** Reads a stream a tool opened: items after `from`, until `done`. */
export async function bridgeRead(cursor: string, from: number, max: number, options: BridgeOptions = {}): Promise<unknown> {
  const answer = await bridgeRequest({ t: "read", cursor, from, max }, options);
  if (answer.ok === true) return answer.data;
  throw asError(answer.error);
}

export async function bridgeEcho(data: unknown, options: BridgeOptions = {}): Promise<unknown> {
  const answer = await bridgeRequest({ t: "echo", data }, options);
  return answer.data;
}
