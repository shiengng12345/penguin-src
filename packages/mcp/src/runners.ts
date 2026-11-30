// Node-flavored implementations of the abstractions @penguin/core requires.
// Penguin desktop has its own Tauri-backed versions; the MCP server lives in a
// regular Node process so it gets to use child_process + fs.readFile directly.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  composeSidecarStdin,
  SIDECAR_DEFAULT_TIMEOUT_MS,
  SIDECAR_ENV_ALLOWLIST,
  SIDECAR_OUTPUT_LIMIT_BYTES,
  type SidecarRunner,
  type LoadPackageModule,
} from "@penguin/core";
import { protocolDir, type Protocol } from "./penguin-paths.js";

// Dynamic-imports the @snsoft package's main entry point. Resolves the same
// way Penguin desktop does: read the package's package.json, follow `main`.
export function makeLoadModule(protocol: Protocol): LoadPackageModule {
  return async (packageName: string) => {
    const dir = join(protocolDir(protocol), "node_modules", packageName);
    if (!existsSync(dir)) {
      throw new Error(
        `Package ${packageName} not installed for ${protocol} (looked in ${dir})`,
      );
    }
    const pkgJsonPath = join(dir, "package.json");
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
      main?: string;
      module?: string;
    };
    const entryRel = pkgJson.module ?? pkgJson.main ?? "index.js";
    const entry = join(dir, entryRel);
    if (!existsSync(entry)) {
      throw new Error(
        `Entry point ${entryRel} missing for ${packageName} (expected at ${entry})`,
      );
    }
    return await import(pathToFileURL(entry).href);
  };
}

// install_package runs inside the Penguin app now (the AI bridge:
// src-tauri/src/ai_bridge/client_tools.rs), behind its AI permissions. There is no
// uninstall tool: removing a package is the owner's, in the app (2026-11-26).

// Streams the sidecar script and its input into `node -` via stdin, so ps
// shows only `node -`. Uses process.execPath (the node running THIS MCP
// server) instead of bare "node" — Claude Desktop launches the server without
// an interactive shell, so $PATH may not contain "node". The child gets only
// the allowlisted environment, its own process group, a deadline and a
// per-stream output cap (stdout and stderr each, like the Rust runner); on
// timeout, cap or leader exit the whole group is killed. A failure settles at
// once and closes our ends of the pipes, so a descendant that escaped the
// group (setsid) and still holds them cannot keep the call open.
export function makeNodeSidecarRunner(
  options: { timeoutMs?: number; outputLimitBytes?: number; nodePath?: string } = {},
): SidecarRunner {
  const timeoutMs = options.timeoutMs ?? SIDECAR_DEFAULT_TIMEOUT_MS;
  const limit = options.outputLimitBytes ?? SIDECAR_OUTPUT_LIMIT_BYTES;
  return async (script: string, input: string) => {
    const payload = composeSidecarStdin(script, input);
    const env: NodeJS.ProcessEnv = {};
    for (const key of SIDECAR_ENV_ALLOWLIST) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return await new Promise((resolve, reject) => {
      const child = spawn(options.nodePath ?? process.execPath, ["-"], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        detached: true, // own process group: one signal reaches every descendant
      });
      const killGroup = () => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // ESRCH: the group is already gone.
        }
      };
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const finish = (result: { stdout: string; stderr: string; code: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const fail = (message: string) => {
        if (settled) return;
        killGroup();
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        const stderr = Buffer.concat(err).toString();
        finish({
          stdout: Buffer.concat(out).toString(),
          stderr: stderr ? `${stderr}\n${message}` : message,
          code: 1,
        });
      };
      const collect = (sink: Buffer[]) => {
        let bytes = 0;
        return (chunk: Buffer) => {
          if (settled) return;
          bytes += chunk.length;
          if (bytes > limit) return fail(`node sidecar output exceeds ${limit} bytes`);
          sink.push(chunk);
        };
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(err));
      const timer = setTimeout(() => fail(`node sidecar timed out after ${timeoutMs}ms`), timeoutMs);
      // Descendants can keep stdout open after the leader exits; end them too.
      child.on("exit", killGroup);
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        finish({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), code: code ?? 1 });
      });
      child.stdin.on("error", () => {}); // EPIPE when the child exits early; close reports it.
      child.stdin.end(payload);
    });
  };
}

export const nodeSidecarRunner: SidecarRunner = makeNodeSidecarRunner();
