// The Lark sign-in on the MCP side (design §6.7). Every tool but mcp_health and penguin_login_status refuses while
// nobody is signed in to Penguin. The running app writes its state to
// ~/.penguin/login-state.json (0600): {version, setUp, signedIn, validUntil, checking, updatedAt, pid}. It never holds
// who signed in, a token or the sign-in link, and neither does anything here (the AI sees no profile data).
// No file (Penguin never ran a build with the sign-in) or a fixture build (setUp false): not set up, open.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bridgeDir, type BridgeErrorShape } from "./bridge-client.js";

const CHECKING_FRESH_MS = 20_000;
const DECISION_WAIT_MS = 15_000;
const DECISION_POLL_MS = 200;

export const LOGIN_REQUIRED: BridgeErrorShape = {
  code: "LOGIN_REQUIRED",
  message_zh: "Penguin 需要先用 Lark 登录：点菜单栏的 Penguin 图标 › 打开 Penguin 窗口，在窗口里登录（AI 不能代你登录）",
  message_en: "Penguin needs a Lark sign-in first: click the Penguin icon in the menu bar › 打开 Penguin 窗口 (Open Penguin window) and sign in there (an AI cannot sign in for you)",
  retryable: true,
};
export const LOGIN_CHECKING: BridgeErrorShape = {
  code: "LOGIN_CHECKING",
  message_zh: "Penguin 正在确认登录，请几秒后重试",
  message_en: "Penguin is checking the sign-in; retry in a few seconds",
  retryable: true,
};

export interface LoginState {
  version: number;
  setUp: boolean;
  signedIn: boolean;
  validUntil: number | null;
  checking: boolean;
  /** 使用须知 (terms-gate.ts): absent in apps from before it. */
  termsAccepted?: boolean;
  updatedAt: number;
}

export type LoginStateName = "not_set_up" | "signed_in" | "needs_login" | "checking";

export interface LoginDecision {
  open: boolean;
  state: LoginStateName;
  validUntil: number | null;
  error?: BridgeErrorShape;
}

/** The app's state, only from a private file of this user. */
export function readLoginState(dir = bridgeDir()): LoginState | undefined {
  const path = join(dir, "login-state.json");
  try {
    const st = statSync(path);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o077) !== 0) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as LoginState;
    if (value.version !== 1 || typeof value.updatedAt !== "number" || typeof value.signedIn !== "boolean" || typeof value.setUp !== "boolean") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** Whether a tool may run now, by Penguin's sign-in. */
export function checkLogin(options: { dir?: string; now?: number } = {}): LoginDecision {
  const now = options.now ?? Date.now();
  const path = join(options.dir ?? bridgeDir(), "login-state.json");
  let present = true;
  try { statSync(path); } catch { present = false; }
  const state = readLoginState(options.dir);
  // No file at all: not set up. A file this user does not own, or others could write: closed.
  if (!present) return { open: true, state: "not_set_up", validUntil: null };
  if (!state) return { open: false, state: "needs_login", validUntil: null, error: LOGIN_REQUIRED };
  if (!state.setUp) return { open: true, state: "not_set_up", validUntil: null };
  // A file from the future is not trusted.
  if (state.updatedAt - now > 5_000) return { open: false, state: "needs_login", validUntil: null, error: LOGIN_REQUIRED };
  const validUntil = typeof state.validUntil === "number" ? state.validUntil : null;
  if (state.signedIn && validUntil !== null && now < validUntil) return { open: true, state: "signed_in", validUntil };
  if (state.checking && now - state.updatedAt <= CHECKING_FRESH_MS) return { open: false, state: "checking", validUntil, error: LOGIN_CHECKING };
  return { open: false, state: "needs_login", validUntil: null, error: LOGIN_REQUIRED };
}

/** `checkLogin` for a tool call: while the app is checking, re-read its file until it decides, at most `waitMs`. */
export async function waitForLogin(options: { dir?: string; waitMs?: number } = {}): Promise<LoginDecision> {
  const deadline = Date.now() + (options.waitMs ?? DECISION_WAIT_MS);
  let decision = checkLogin(options);
  while (decision.state === "checking" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, DECISION_POLL_MS));
    decision = checkLogin(options);
  }
  return decision;
}

const MESSAGES: Record<LoginStateName, [string, string]> = {
  not_set_up: ["这个 Penguin 不需要 Lark 登录", "This Penguin does not ask for a Lark sign-in"],
  signed_in: ["Penguin 已用 Lark 登录", "Penguin is signed in with Lark"],
  needs_login: [LOGIN_REQUIRED.message_zh, LOGIN_REQUIRED.message_en],
  checking: [LOGIN_CHECKING.message_zh, LOGIN_CHECKING.message_en],
};

/** The tool's answer: exactly {state, validUntil, message_zh, message_en}; never a person, a link or a code. */
export function loginStatusResult(decision: LoginDecision): { state: LoginStateName; validUntil: number | null; message_zh: string; message_en: string } {
  const [zh, en] = MESSAGES[decision.state];
  return { state: decision.state, validUntil: decision.validUntil, message_zh: zh, message_en: en };
}
