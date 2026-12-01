// MCP tools served by the running Penguin app through the AI bridge. The list
// comes from bridge-manifest.json, which the app's Rust registry generates
// (src-tauri/src/ai_bridge/registry.rs) and a Rust test keeps current, so the
// tools are listed even while the app is closed (they then answer
// APP_NOT_RUNNING). Every bridged write tool takes an optional `reason`: the
// AI's one-sentence why, shown to the owner in the confirm dialog and kept in
// the audit log. Read-only tools no longer list it (session speed Phase 2,
// 2026-12-01; a `reason` sent anyway still reaches the audit log).
import manifest from "./bridge-manifest.json";
import { bridgeCall, bridgeCallWithMeta, bridgeRead, BridgeCallError, type BridgeMeta, type BridgeOptions } from "./bridge-client.js";

export interface ManifestTool {
  name: string;
  mcpName: string;
  capability: string;
  uiCommand: string;
  description: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  exampleArgs: Record<string, unknown>;
  timeoutSeconds: number;
  /** tools/list order: 0 the index (penguin_tools), 1 entry points, 2 other reads, 3 writes. */
  tier: number;
  access: "read" | "write";
}

export interface ManifestCapability {
  id: string;
  module: string;
  op: string;
  default: "deny" | "ask" | "allow";
  needsSite: boolean;
}

export const BRIDGE_MANIFEST = manifest as unknown as {
  version: number;
  capabilities: ManifestCapability[];
  modules: { module: string; purpose: string; environment: string }[];
  tools: ManifestTool[];
  aiForbiddenCommands: string[];
};

/** The owner's confirm dialog waits up to 300 s; the tool's own time comes on top. */
const CONFIRM_SECONDS = 300;

const REASON = {
  type: "string",
  maxLength: 500,
  description: "One sentence: why you are doing this. Shown to the owner when Penguin asks for confirmation, and kept in the AI activity log.",
} as const;

/** Tools listed under their own names (call_method's signed path is internal). Every one runs inside the Penguin app
 * under its AI permissions: the guide and penguin_tools say so once, not each description (it cost 16.6 KB). */
export function bridgeToolDefs() {
  return BRIDGE_MANIFEST.tools
    .filter((tool) => tool.mcpName === tool.name)
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.access === "write"
        ? { ...tool.inputSchema, properties: { ...(tool.inputSchema.properties ?? {}), reason: REASON } }
        : tool.inputSchema,
    }));
}

export function listedBridgeTool(name: string): ManifestTool | undefined {
  return BRIDGE_MANIFEST.tools.find((tool) => tool.name === name && tool.mcpName === name);
}

export function bridgeTool(name: string): ManifestTool | undefined {
  return BRIDGE_MANIFEST.tools.find((tool) => tool.name === name);
}

/** Splits the AI's `reason` off the tool arguments. */
export function splitReason(args: Record<string, unknown>): { reason?: string; rest: Record<string, unknown> } {
  const { reason, ...rest } = args;
  if (typeof reason !== "string" || !reason.trim()) return { rest };
  // The schema says maxLength 500: refused, not silently cut (UAT 1.16.0).
  if (reason.trim().length > REASON.maxLength) {
    throw Object.assign(new Error(`\`reason\` is ${reason.trim().length} characters; at most ${REASON.maxLength}`), { code: "INVALID_ARGS", remediation: "shorten reason to one sentence and retry" });
  }
  return { reason: reason.trim(), rest };
}

export function bridgeTimeoutMs(tool: ManifestTool): number {
  return (tool.timeoutSeconds + CONFIRM_SECONDS + 15) * 1000;
}

/** Forwards one tool call to the app. Throws BridgeCallError. */
export async function forwardToBridge(tool: ManifestTool, args: Record<string, unknown>, options: BridgeOptions): Promise<unknown> {
  const { reason, rest } = splitReason(args);
  return await bridgeCall(tool.name, rest, { ...options, reason, timeoutMs: bridgeTimeoutMs(tool) });
}

/** `forwardToBridge` for a listed tool: also the answer's `meta`, and `onStatus` while the owner decides. */
export async function forwardToBridgeWithMeta(tool: ManifestTool, args: Record<string, unknown>, options: BridgeOptions): Promise<{ data: unknown; meta?: BridgeMeta }> {
  const { reason, rest } = splitReason(args);
  return await bridgeCallWithMeta(tool.name, rest, { ...options, reason, timeoutMs: bridgeTimeoutMs(tool) });
}

export const OWNER_WAIT_MESSAGE = "waiting for the owner to approve in Penguin";

export interface OwnerWaitProgress {
  progress: number;
  total: number;
  message: string;
}

/** MCP progress while a call waits for the owner's confirmation: one at once, then every `everyMs`. `progress` is
 * the seconds since the first wait began (only ever grows, across several dialogs); `total` the confirm window. */
export function ownerWaitReporter(send: (progress: OwnerWaitProgress) => void, everyMs = 10_000) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let started: number | undefined;
  const tick = () => send({ progress: Math.round((Date.now() - started!) / 1000), total: CONFIRM_SECONDS, message: OWNER_WAIT_MESSAGE });
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  return {
    onStatus(waiting: boolean) {
      if (!waiting) return stop();
      if (timer) return;
      started ??= Date.now();
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref?.();
    },
    stop,
  };
}

export const STREAM_READ_TOOL = {
  name: "stream_read",
  description:
    "Read more of a stream a Penguin tool opened (live Pulsar messages, a Jenkins console, Argo logs): pass the tool's `cursor` and the `next` from the previous read as `from`. `done: true` means the stream ended.",
  inputSchema: {
    type: "object",
    required: ["cursor"],
    additionalProperties: false,
    properties: {
      cursor: { type: "string", pattern: "^s-[0-9a-f-]{36}$", description: "The stream cursor a tool returned (s-<uuid>), e.g. from broker_live_open, jenkins_console or argocd_logs." },
      from: { type: "integer", minimum: 0, description: "Position to read from: the `next` of the previous read; 0 (the start) when omitted." },
      max: { type: "integer", minimum: 1, maximum: 500, description: "Most items to return in this read, 1-500; 100 when omitted." },
    },
  },
};

export async function readStream(args: Record<string, unknown>, options: BridgeOptions): Promise<unknown> {
  const cursor = args.cursor;
  if (typeof cursor !== "string" || !/^s-[0-9a-f-]{36}$/.test(cursor)) {
    throw new BridgeCallError({ code: "INVALID_ARGS", message_zh: "参数不对：cursor", message_en: "invalid arguments: cursor", retryable: false });
  }
  const from = Number.isInteger(args.from) && (args.from as number) >= 0 ? (args.from as number) : 0;
  const max = Number.isInteger(args.max) ? Math.min(500, Math.max(1, args.max as number)) : 100;
  return await bridgeRead(cursor, from, max, options);
}
