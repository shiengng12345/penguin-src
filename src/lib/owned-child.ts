import { invoke } from "@tauri-apps/api/core";
import { Command, type SpawnOptions } from "@tauri-apps/plugin-shell";

export interface OwnedChildContext {
  home: string;
  env: Record<string, string>;
}

// Owned contexts are checked by Rust for every launch. An IPC/validation
// failure must propagate, including after a Node path was cached.
export async function getOwnedChildContext(cwd?: string): Promise<OwnedChildContext | null> {
  return invoke<OwnedChildContext | null>("application_child_context", { cwd: cwd ?? null });
}

// Rust revalidates the fixture and owns stdin, the deadline and group cleanup.
// Markdown crosses IPC once; it never becomes a shell script or CLI argument.
export async function runOwnedLark(operation: "fetch" | "update", payload: { url: string; markdown?: string }) {
  return invoke<{ code: number | null; signal: number | null; stdout: string; stderr: string }>("owned_lark_command", {
    operation, url: payload.url, markdown: payload.markdown ?? null,
  });
}

export function ownedChildCommand(
  context: OwnedChildContext,
  kind: "node-path" | "node-eval" | "npm-install" | "npm-uninstall" | "grpc-deps-check" | "grpc-deps-install",
  args: string[],
  cwd?: string,
) {
  const environment = Object.entries(context.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`);
  // plugin-shell 2.3.x publicly documents env:null as env_clear(), but its
  // TypeScript declaration omits null. An env map alone inherits the parent.
  // /usr/bin/env sets only the validated whitelist and execs the real child.
  const options = { cwd: cwd ?? context.home, env: null } as unknown as SpawnOptions;
  const program = kind === "node-path" ? ["/bin/zsh", "-f", "-c", "command -v node"]
    : kind === "node-eval" ? ["node", "-e", ...args]
    : ["npm", ...args];
  return Command.create(`owned-${kind}`, ["-i", ...environment, ...program], options);
}
