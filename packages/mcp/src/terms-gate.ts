// 使用须知 on the MCP side (docs/upgrade/terms-and-mcp-intro-plan-2026-11-30.md). Once signed in, every tool but
// mcp_health, penguin_login_status and penguin_update_status refuses with TERMS_REQUIRED until the signed-in person
// accepted the current terms in the Penguin window; asked after the sign-in. The app writes the answer as
// one bool, `termsAccepted`, in ~/.penguin/login-state.json (never who). An app from before this writes no such field:
// nothing is required then. No tool accepts the terms: only the person can, in the window.
import { bridgeDir, type BridgeErrorShape } from "./bridge-client.js";
import { readLoginState } from "./login-gate.js";

export const TERMS_REQUIRED: BridgeErrorShape = {
  code: "TERMS_REQUIRED",
  message_zh: "请先在 Penguin 窗口里阅读并同意使用须知（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）",
  message_en: "Read and accept Penguin's terms of use in the Penguin window first (menu bar Penguin icon › 打开 Penguin 窗口; an AI cannot accept them for you)",
  retryable: true,
};

/** Refused while the signed-in person has not accepted the terms (asked after the sign-in let the call through). */
export function termsRefusal(name: string, options: { dir?: string } = {}): BridgeErrorShape | undefined {
  if (name === "mcp_health" || name === "penguin_login_status" || name === "penguin_update_status") return undefined;
  const state = readLoginState(options.dir ?? bridgeDir());
  return state?.setUp && state.termsAccepted === false ? TERMS_REQUIRED : undefined;
}
