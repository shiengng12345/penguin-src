// The SASE gate on the MCP side. Every tool refuses while the company
// intranet is unreachable. The running app writes its decision to
// ~/.penguin/gate-state.json (0600) every 5 s; that is read here at no cost.
// When the file is stale (the app is closed), one light probe of at most 2 s
// of the app's last ranges and targets decides, with the same rule as the app
// (src-tauri/src/sase_gate): a TCP connection to a target at an address inside
// a SASE range; system resolver only. Nothing is preset: with no range saved
// (or no file at all) the gate is not set up, checks nothing and stays open.
// While the app is still checking (its start, a wake), a tool call waits for
// its decision (at most 15 s) instead of refusing at once.
import { lookup } from "node:dns/promises";
import { readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { isIP } from "node:net";
import { join } from "node:path";
import { bridgeDir, type BridgeErrorShape } from "./bridge-client.js";

const STALE_AFTER_MS = 20_000;
const PROBE_BUDGET_MS = 2_000;
const PROBE_CACHE_MS = 5_000;
const DECISION_WAIT_MS = 15_000;
const DECISION_POLL_MS = 200;

export const SASE_REQUIRED: BridgeErrorShape = {
  code: "SASE_REQUIRED",
  message_zh: "请先连接 SASE",
  message_en: "Connect SASE first",
  retryable: true,
};
export const SASE_CHECKING: BridgeErrorShape = {
  code: "SASE_CHECKING",
  message_zh: "正在检查 SASE 连接，请几秒后重试",
  message_en: "Checking the SASE connection; retry in a few seconds",
  retryable: true,
};

export interface GateState {
  version: number;
  phase: "checking" | "open" | "blocked";
  open: boolean;
  overrideUntil: number | null;
  /** False: the owner saved no SASE range, so there is nothing to check (older apps leave it out). */
  setUp?: boolean;
  updatedAt: number;
  ranges: string[];
  targets: string[];
}

export interface GateDecision {
  open: boolean;
  source: "app" | "probe";
  error?: BridgeErrorShape;
}

/** The app's decision, only from a private file of this user. */
export function readGateState(dir = bridgeDir()): GateState | undefined {
  const path = join(dir, "gate-state.json");
  try {
    const st = statSync(path);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o077) !== 0) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as GateState;
    if (value.version !== 1 || typeof value.updatedAt !== "number" || typeof value.open !== "boolean") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

// --- the rule ---------------------------------------------------------------------------

function v4ToBig(ip: string): bigint {
  return ip.split(".").reduce((acc, part) => (acc << 8n) + BigInt(Number(part)), 0n);
}

function v6ToBig(ip: string): bigint {
  let text = ip;
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = v4ToBig(v4[1]!);
    text = text.replace(v4[1]!, `${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`);
  }
  const [head, tail] = text.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || "0", 16)), 0n);
}

/** Is `ip` inside `cidr`? IPv4-mapped IPv6 addresses count as IPv4. */
export function inRange(ip: string, cidr: string): boolean {
  const [net, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (!net || !Number.isInteger(prefix)) return false;
  let address = ip;
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) address = mapped[1]!;
  const kind = isIP(address);
  if (kind !== isIP(net) || kind === 0) return false;
  const bits = kind === 4 ? 32 : 128;
  if (prefix < 1 || prefix > bits) return false;
  const toBig = kind === 4 ? v4ToBig : v6ToBig;
  const mask = ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
  return (toBig(address) & mask) === (toBig(net) & mask);
}

export function parseTarget(text: string): { host: string; port: number } | undefined {
  try {
    const url = new URL(text.includes("://") ? text : `http://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return { host: url.hostname.replace(/^\[|\]$/g, ""), port };
  } catch {
    return undefined;
  }
}

function tcp(host: string, port: number, deadline: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), Math.max(1, deadline - Date.now()));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export type Probe = (targets: string[], ranges: string[]) => Promise<boolean>;

/** Same rule as `probe_target` in src-tauri/src/sase_gate/probe.rs: only an address inside a SASE range counts. */
export function counts(address: string, ranges: string[]): boolean {
  return ranges.some((r) => inRange(address, r));
}

/** Within 2 s: any target connected at an address inside `ranges`. */
export const probeOnce: Probe = async (targets, ranges) => {
  const deadline = Date.now() + PROBE_BUDGET_MS;
  const one = async (target: string): Promise<boolean> => {
    const parsed = parseTarget(target);
    if (!parsed) return false;
    let addresses: { address: string }[];
    try {
      addresses = await lookup(parsed.host, { all: true });
    } catch {
      return false;
    }
    const counted = addresses.filter((a) => counts(a.address, ranges));
    const results = await Promise.all(counted.map((a) => tcp(a.address, parsed.port, deadline)));
    return results.some(Boolean);
  };
  const budget = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PROBE_BUDGET_MS).unref());
  return await Promise.race([
    Promise.all(targets.map(one)).then((all) => all.some(Boolean)),
    budget,
  ]);
};

let cached: { at: number; open: boolean } | undefined;

/** Decides whether a tool may run now. */
export async function checkGate(options: { dir?: string; now?: number; probe?: Probe } = {}): Promise<GateDecision> {
  const now = options.now ?? Date.now();
  const state = readGateState(options.dir);
  if (state && now - state.updatedAt <= STALE_AFTER_MS && state.updatedAt - now <= 5_000) {
    const overridden = typeof state.overrideUntil === "number" && state.overrideUntil > now;
    if (state.open || overridden) return { open: true, source: "app" };
    return { open: false, source: "app", error: state.phase === "checking" ? SASE_CHECKING : SASE_REQUIRED };
  }
  if (!options.probe && cached && now - cached.at < PROBE_CACHE_MS) {
    return cached.open ? { open: true, source: "probe" } : { open: false, source: "probe", error: SASE_REQUIRED };
  }
  const ranges = state?.ranges ?? [];
  // Not set up (no range saved, or no app state at all): nothing to check against. A config the app could not
  // verify is set up with no range, and the probe below lets nothing through.
  if (!(state?.setUp ?? ranges.length > 0)) return { open: true, source: "probe" };
  const targets = state?.targets ?? [];
  const open = await (options.probe ?? probeOnce)(targets, ranges);
  if (!options.probe) cached = { at: now, open };
  return open ? { open: true, source: "probe" } : { open: false, source: "probe", error: SASE_REQUIRED };
}

/** `checkGate` for a tool call: while the app says "checking", re-read its file until it decides, at most `waitMs`. */
export async function waitForGate(options: { dir?: string; probe?: Probe; waitMs?: number } = {}): Promise<GateDecision> {
  const deadline = Date.now() + (options.waitMs ?? DECISION_WAIT_MS);
  let decision = await checkGate(options);
  while (decision.error?.code === SASE_CHECKING.code && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, DECISION_POLL_MS));
    decision = await checkGate(options);
  }
  return decision;
}
