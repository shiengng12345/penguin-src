// Shared Node.js sidecar plumbing: gRPC native and SDK calls run through the
// Rust `node_sidecar_run` command; NODE_PATH_SETUP is shared with npm and
// lark-cli. Rust resolves and caches node itself (same login-shell lookup as
// getNodePath below) and re-resolves once if the cached path went stale.
import { Command } from "@tauri-apps/plugin-shell";
import { invoke } from "@tauri-apps/api/core";
import type { SidecarKind } from "@penguin/core";
import { getOwnedChildContext, ownedChildCommand } from "./owned-child";

// Single source of truth for the Node PATH setup (package-manager.ts uses it).
export const NODE_PATH_SETUP = [
  'export NVM_DIR="$HOME/.nvm"',
  '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"',
  // 业务原因：source nvm.sh 只加载函数；不激活版本时 ~/.nvm/versions/node/<v>/bin 不在 PATH，nvm 安装的工具（如 lark-cli / npm）找不到。
  'command -v nvm >/dev/null 2>&1 && (nvm use default >/dev/null 2>&1 || nvm use node >/dev/null 2>&1) || true',
  'export VOLTA_HOME="$HOME/.volta"',
  'export PATH="$VOLTA_HOME/bin:$HOME/.fnm:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'command -v fnm >/dev/null 2>&1 && eval "$(fnm env 2>/dev/null)"',
  // 业务原因：npm install -g 若配了自定义 prefix（npm config set prefix …），全局 bin
  // 不在上面任何路径里（如 ~/.npm-global/bin）。直接问 npm 拿全局 prefix，覆盖所有安装方式。
  'command -v npm >/dev/null 2>&1 && export PATH="$(npm prefix -g)/bin:$PATH" || true',
].join("; ");

export interface SidecarResult {
  stdout: string;
  stderr: string;
  code: number;
}

let cachedNodePath: string | null = null;
let resolveInFlight: Promise<string | null> | null = null;

async function resolveNodePathViaLoginShell(): Promise<string | null> {
  try {
    const out = await Command.create("node-path", [
      "-l",
      "-c",
      `${NODE_PATH_SETUP}; command -v node`,
    ]).execute();
    const path = out.stdout.trim().split("\n").pop()?.trim() ?? "";
    return out.code === 0 && path.startsWith("/") ? path : null;
  } catch {
    return null;
  }
}

// Resolve (and cache) the absolute node path. Concurrent callers share one
// login-shell resolution instead of each spawning their own.
export async function getNodePath(): Promise<string | null> {
  const owned = await getOwnedChildContext();
  if (owned) {
    const out = await ownedChildCommand(owned, "node-path", []).execute();
    const path = out.stdout.trim();
    return out.code === 0 && path.startsWith("/") ? path : null;
  }
  if (cachedNodePath) return cachedNodePath;
  if (!resolveInFlight) {
    resolveInFlight = resolveNodePathViaLoginShell().finally(() => {
      resolveInFlight = null;
    });
  }
  const resolved = await resolveInFlight;
  if (resolved) cachedNodePath = resolved;
  return resolved;
}

// Test hook / manual invalidation (e.g. after the user changes node managers).
export function invalidateNodePathCache(): void {
  cachedNodePath = null;
}

export interface RunNodeScriptOptions {
  // Wall-clock limit enforced in Rust (node lookup included); the whole
  // process group is killed. Rust's default is SIDECAR_DEFAULT_TIMEOUT_MS.
  timeoutMs?: number;
  // A signed native gRPC call names its key (environment and variable) and
  // service; Rust reads the key from the keychain and adds it to the input it
  // writes to the child (src-tauri/src/client_signing.rs). Never the key itself.
  signing?: { service: string; envId: string | null; variable: string | null };
}

// Run one of the two scripts Rust embeds ("grpc-native" or "sdk") through the
// Rust sidecar command. The WebView sends only the kind and the JSON input
// (delivered to the script as process.argv[1]); it cannot send code. Script
// and input go to `node -` over stdin; the child's argv is just `node -`, its
// environment an allowlist. The optional signal cancels the call and kills
// the process group. Rust errors (owned-context rejection, launch failure,
// timeout, output cap) reject with Rust's message; callGrpcNative/callSdk
// turn that into an ERROR response.
export async function runNodeScript(
  kind: SidecarKind,
  input: string,
  signal?: AbortSignal,
  options: RunNodeScriptOptions = {},
): Promise<SidecarResult> {
  if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
  const requestId = crypto.randomUUID();
  const onAbort = () => { invoke("node_sidecar_cancel", { requestId }).catch(() => {}); };
  signal?.addEventListener("abort", onAbort);
  try {
    const result = await invoke<{ code: number | null; signal: number | null; stdout: string; stderr: string }>(
      "node_sidecar_run",
      { kind, input, timeoutMs: options.timeoutMs ?? null, requestId, signing: options.signing ?? null },
    );
    if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const stderr = result.code === null && result.signal !== null
      ? `${result.stderr}${result.stderr ? "\n" : ""}node sidecar terminated by signal ${result.signal}`
      : result.stderr;
    return { stdout: result.stdout, stderr, code: result.code ?? 1 };
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
