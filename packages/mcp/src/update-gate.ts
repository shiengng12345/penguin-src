// 强制更新 on the MCP side (docs/upgrade/force-update-plan-2026-11-30.md). While a newer Penguin is required, every
// tool but mcp_health, penguin_login_status and penguin_update_status refuses with UPDATE_REQUIRED; that is asked
// before the sign-in. The running app (src-tauri/src/app_update) writes ~/.penguin/update-state.json (0600):
// {version, enabled, current, required, phase, downloaded, total, lastCheckAt, lastCheckOk, updatedAt, pid}. The
// requirement holds while the app is closed too (it is remembered until installed or withdrawn). Nothing here, and no
// tool, downloads, installs or restarts: only the person can, in the Penguin window.
// No file (an app from before this, or never run) or an off build (dev, fixture: enabled false): nothing required.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bridgeDir, type BridgeErrorShape } from "./bridge-client.js";

export const UPDATE_REQUIRED: BridgeErrorShape = {
  code: "UPDATE_REQUIRED",
  message_zh: "Penguin 有新版本，需要先在 Penguin 窗口里更新（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）；更新后 AI 工具自动恢复（AI 不能代你更新）",
  message_en: "A newer Penguin is out and must be installed first, in the Penguin window (menu bar Penguin icon › 打开 Penguin 窗口); AI tools resume after the update (an AI cannot update it)",
  retryable: true,
};

/** The tools that still answer while an update is required: all three only read Penguin's own state. */
export const UPDATE_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["mcp_health", "penguin_login_status", "penguin_update_status"]);

const PHASES = ["idle", "checking", "required", "busy", "downloading", "installed", "failed"] as const;
type Phase = (typeof PHASES)[number];

export interface UpdateState {
  version: number;
  enabled: boolean;
  current: string;
  required: string | null;
  phase: Phase;
  downloaded: number | null;
  total: number | null;
  lastCheckAt: number | null;
  lastCheckOk: boolean | null;
  updatedAt: number;
}

export type UpdateStateName = "not_set_up" | "up_to_date" | "update_required";

export interface UpdateDecision {
  open: boolean;
  state: UpdateStateName;
  current: string | null;
  required: string | null;
  phase: Phase | null;
  downloaded: number | null;
  total: number | null;
  lastCheckAt: number | null;
  lastCheckOk: boolean | null;
  error?: BridgeErrorShape;
}

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** SemVer 2 precedence: is `a` strictly newer than `b`? Unparseable text is never newer. */
export function isNewer(a: string, b: string): boolean {
  const x = SEMVER.exec(a.trim());
  const y = SEMVER.exec(b.trim());
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i += 1) {
    const d = BigInt(x[i]!) - BigInt(y[i]!);
    if (d !== 0n) return d > 0n;
  }
  const [pa, pb] = [x[4], y[4]];
  if (pa === pb) return false;
  if (pa === undefined) return true; // a release is newer than its pre-release
  if (pb === undefined) return false;
  const ia = pa.split(".");
  const ib = pb.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i += 1) {
    const [s, t] = [ia[i], ib[i]];
    if (s === undefined) return false;
    if (t === undefined) return true;
    if (s === t) continue;
    const [ns, nt] = [/^\d+$/.test(s), /^\d+$/.test(t)];
    if (ns && nt) return BigInt(s) > BigInt(t);
    if (ns !== nt) return !ns; // numeric identifiers rank lower
    return s > t;
  }
  return false;
}

/** The app's state, only from a private file of this user. */
export function readUpdateState(dir = bridgeDir()): UpdateState | undefined {
  const path = join(dir, "update-state.json");
  try {
    const st = statSync(path);
    if (!st.isFile()) return undefined;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o077) !== 0) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as UpdateState;
    if (value.version !== 1 || typeof value.enabled !== "boolean" || typeof value.current !== "string") return undefined;
    if (value.required !== null && typeof value.required !== "string") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Whether a tool may run now, by Penguin's update state. */
export function checkUpdate(options: { dir?: string } = {}): UpdateDecision {
  const path = join(options.dir ?? bridgeDir(), "update-state.json");
  let present = true;
  try { statSync(path); } catch { present = false; }
  const none = { current: null, required: null, phase: null, downloaded: null, total: null, lastCheckAt: null, lastCheckOk: null };
  if (!present) return { open: true, state: "not_set_up", ...none };
  const state = readUpdateState(options.dir);
  // A file this user does not own, or others could write: closed (as the sign-in's).
  if (!state) return { open: false, state: "update_required", ...none, error: UPDATE_REQUIRED };
  const facts = {
    current: state.current,
    required: state.required,
    phase: PHASES.includes(state.phase) ? state.phase : null,
    downloaded: num(state.downloaded),
    total: num(state.total),
    lastCheckAt: num(state.lastCheckAt),
    lastCheckOk: typeof state.lastCheckOk === "boolean" ? state.lastCheckOk : null,
  };
  if (!state.enabled) return { open: true, state: "not_set_up", ...facts };
  if (state.required !== null && isNewer(state.required, state.current)) {
    return { open: false, state: "update_required", ...facts, error: UPDATE_REQUIRED };
  }
  return { open: true, state: "up_to_date", ...facts, required: null };
}

const MESSAGES: Record<UpdateStateName, [string, string]> = {
  not_set_up: ["这个 Penguin 不检查更新（开发版或测试版），或还没有运行过", "This Penguin does not check for updates (a dev or test build), or has not run yet"],
  up_to_date: ["Penguin 不需要更新", "Penguin needs no update"],
  update_required: [UPDATE_REQUIRED.message_zh, UPDATE_REQUIRED.message_en],
};

/** penguin_update_status: versions, the window's state and the download progress; read-only, never an action. */
export function updateStatusResult(decision: UpdateDecision): {
  state: UpdateStateName;
  currentVersion: string | null;
  requiredVersion: string | null;
  phase: Phase | null;
  progress: { downloadedBytes: number | null; totalBytes: number | null; percent: number | null } | null;
  lastCheckAt: number | null;
  lastCheckOk: boolean | null;
  message_zh: string;
  message_en: string;
} {
  const [zh, en] = MESSAGES[decision.state];
  const downloading = decision.phase === "downloading" || decision.phase === "installed";
  const percent = decision.downloaded !== null && decision.total ? Math.min(100, Math.round((decision.downloaded / decision.total) * 100)) : null;
  return {
    state: decision.state,
    currentVersion: decision.current,
    requiredVersion: decision.state === "update_required" ? decision.required : null,
    phase: decision.phase,
    progress: downloading ? { downloadedBytes: decision.downloaded, totalBytes: decision.total, percent } : null,
    lastCheckAt: decision.lastCheckAt,
    lastCheckOk: decision.lastCheckOk,
    message_zh: zh,
    message_en: en,
  };
}

/** The server's first question for a tool call: refused while an update is required, but for the three exempt tools. */
export function updateRefusal(name: string, options: { dir?: string } = {}): BridgeErrorShape | undefined {
  if (UPDATE_EXEMPT_TOOLS.has(name)) return undefined;
  const decision = checkUpdate(options);
  return decision.open ? undefined : decision.error;
}
