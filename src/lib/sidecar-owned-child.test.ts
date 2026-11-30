import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir, constants } from "node:os";
import { join } from "node:path";

const fixture = vi.hoisted(() => ({ context: null as null | { home: string; env: Record<string, string> }, inherited: {} as Record<string, string>, cwd: "", failure: false, backendError: null as string | null, scripts: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (name: string, payload?: any) => {
  if (name === "application_child_context") {
    if (fixture.failure) throw new Error("owned root rejected");
    return fixture.context;
  }
  if (name === "ensure_packages_dir") return fixture.cwd;
  if (name === "node_sidecar_run") {
    // Stands in for the Rust command's owned branch: revalidate, then run
    // `node -` with only the validated environment and the script for
    // `payload.kind` on stdin. Rust embeds the two real scripts; this stand-in
    // lets a test choose the body behind a kind to observe the child's
    // environment. The Rust suite (node_sidecar_tests.rs) exercises the real
    // backend.
    if (fixture.failure || !fixture.context) throw new Error("owned root rejected");
    if ("script" in payload) throw new Error("the WebView must not send a script");
    const script = fixture.scripts[payload.kind];
    if (script === undefined) throw new Error(`unknown sidecar kind ${payload.kind}`);
    const stdin = `process.argv[1] = ${JSON.stringify(payload.input)};\n${script}`;
    return new Promise((resolve, reject) => {
      const child = spawn("node", ["-"], { cwd: fixture.context!.home, env: fixture.context!.env });
      let stdout = "", stderr = "";
      child.stdout.on("data", value => { stdout += value.toString(); });
      child.stderr.on("data", value => { stderr += value.toString(); });
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal: signal ? constants.signals[signal] : null, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }
  if (name === "client_package_uninstall") {
    // Stands in for the Rust command's owned branch (src-tauri/src/ai_bridge/client_tools.rs): revalidate the
    // fixture, then run npm with only its environment in the protocol's package directory. The Rust owned-child
    // suite exercises the real backend.
    if (fixture.failure || !fixture.context) throw new Error("owned root rejected");
    return new Promise((resolve, reject) => {
      const child = spawn("npm", ["uninstall", "--save", "--no-audit", "--no-fund", payload!.packageName], { cwd: fixture.cwd, env: fixture.context!.env });
      let output = "";
      child.stdout.on("data", value => { output += value.toString(); });
      child.stderr.on("data", value => { output += value.toString(); });
      child.on("error", reject);
      child.on("close", code => resolve({ ok: code === 0, exitCode: code, output, attempts: 1, dir: fixture.cwd }));
    });
  }
  throw new Error(`Unexpected command: ${name}`);
} }));
vi.mock("@tauri-apps/plugin-shell", () => ({ Command: { create: (alias: string, args: string[], options?: { cwd?: string; env?: Record<string, string> | null }) => {
  const events = new Map<string, ((value: any) => void)[]>();
  const out = new Map<string, ((value: string) => void)[]>();
  const err = new Map<string, ((value: string) => void)[]>();
  const emit = (map: Map<string, any[]>, key: string, value: unknown) => { for (const listener of map.get(key) || []) listener(value); };
  const on = (map: Map<string, any[]>, key: string, fn: any) => { map.set(key, [...map.get(key) || [], fn]); };
  const launch = () => {
    // Exercise real children while every inherited config/profile points at a
    // synthetic outside directory. Never launch the user's login shell here.
    const inherited = { ...process.env, ...fixture.inherited };
    const env = options?.env === null ? {} : { ...inherited, ...options?.env };
    if (alias.startsWith("owned-")) return spawn("/usr/bin/env", args, { cwd: options?.cwd, env });
    if (alias === "node-path") return spawn("/bin/zsh", ["-f", "-c", "command -v node"], { env });
    if (alias === "grpc-deps")
      return spawn("/bin/zsh", ["-f", "-c", args.at(-1)!], { env });
    throw new Error(`Unexpected alias: ${alias}`);
  };
  return {
    stdout: { on: (key: string, fn: any) => on(out, key, fn) },
    stderr: { on: (key: string, fn: any) => on(err, key, fn) },
    on: (key: string, fn: any) => on(events, key, fn),
    execute: () => new Promise((resolve, reject) => {
      const child = launch(); let stdout = "", stderr = "";
      child.stdout.on("data", d => { stdout += d.toString(); });
      child.stderr.on("data", d => { stderr += d.toString(); });
      child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr }));
    }),
    spawn: async () => {
      const child = launch();
      child.stdout.on("data", d => emit(out, "data", d.toString()));
      child.stderr.on("data", d => emit(err, "data", d.toString()));
      child.on("error", e => emit(events, "error", e));
      child.on("close", code => emit(events, "close", { code }));
      return { pid: child.pid, kill: async () => { child.kill(); } };
    },
  };
} } }));
vi.mock("@penguin/core", () => ({ callGrpcNative: async () => ({ statusCode: 200 }) }));
vi.mock("@/lib/logger", () => ({ logger: { info() {}, warn() {}, error() {} } }));
vi.mock("@/lib/app-persistence", () => ({ getPersistedValue: () => null, setPersistedValue() {}, deletePersistedValue() {} }));
vi.mock("@/lib/store", () => ({ useAppStore: { getState: () => ({}) } }));

import { getNodePath, invalidateNodePathCache, runNodeScript } from "./sidecar";
import { uninstallPackage } from "./package-manager";

describe("owned frontend children", () => {
  let root: string, outside: string, marker: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "penguin-owned-ui-child-"));
    outside = mkdtempSync(join(tmpdir(), "penguin-outside-ui-child-"));
    const home = join(root, "home"); mkdirSync(home);
    marker = join(outside, "node-hook-loaded");
    const hook = join(outside, "hook.cjs");
    writeFileSync(hook, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'outside hook');`);
    const cache = join(home, ".penguin", "child", "npm-cache"); mkdirSync(cache, { recursive: true });
    const globalConfig = join(home, "global.npmrc"); writeFileSync(globalConfig, "");
    fixture.context = { home, env: {
      HOME: home, ZDOTDIR: home, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      NPM_CONFIG_CACHE: cache, NPM_CONFIG_USERCONFIG: join(home, ".npmrc"), NPM_CONFIG_GLOBALCONFIG: globalConfig,
      LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TERM: "dumb", TZ: "UTC",
      TMPDIR: home, TMP: home, TEMP: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
      NPM_CONFIG_PREFIX: join(home, "npm-prefix"), PENGUIN_RUNTIME_ROOT: join(home, "runtimes"), NODE_REPL_HISTORY: join(home, "node-repl-history"),
    } };
    fixture.cwd = join(home, ".penguin", "sdk"); mkdirSync(fixture.cwd, { recursive: true });
    writeFileSync(join(fixture.cwd, "package.json"), JSON.stringify({ name: "owned-uninstall-fixture", version: "1.0.0", private: true }));
    const fakeConfig = join(outside, ".npmrc"); writeFileSync(fakeConfig, "");
    const outsideGlobalConfig = join(outside, "global.npmrc"); writeFileSync(outsideGlobalConfig, "");
    fixture.inherited = { HOME: outside, ZDOTDIR: outside, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", NODE_OPTIONS: `--require=${hook}`, NPM_CONFIG_USERCONFIG: fakeConfig, NPM_CONFIG_GLOBALCONFIG: outsideGlobalConfig, NPM_CONFIG_CACHE: join(outside, "cache"), PENGUIN_SYNTHETIC_SECRET: "fixture-only" };
    fixture.failure = false; fixture.backendError = null; fixture.scripts = {}; invalidateNodePathCache();
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

  it("runs a real Node script with private home and without inherited startup options or arbitrary variables", async () => {
    fixture.scripts.sdk = "const fs=require('node:fs'); fs.writeFileSync(process.env.HOME+'/child-output','owned'); console.log(JSON.stringify({home:process.env.HOME,secret:process.env.PENGUIN_SYNTHETIC_SECRET,options:process.env.NODE_OPTIONS}));";
    const result = await runNodeScript("sdk", "{}");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ home: fixture.context!.home });
    expect(readFileSync(join(fixture.context!.home, "child-output"), "utf8")).toBe("owned");
    expect(existsSync(marker)).toBe(false);
  });

  it("uses the owned npm configuration during actual package removal", async () => {
    expect(await uninstallPackage("sdk", "@snsoft/penguin-owned-fixture", () => {})).toBe(true);
    expect(existsSync(join(fixture.cwd, "package-lock.json"))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(outside, "cache"))).toBe(false);
  });

  it("makes an actual npm config probe resolve the private cache", async () => {
    fixture.scripts["grpc-native"] = "const r=require('node:child_process').spawnSync('npm',['config','get','cache'],{encoding:'utf8'}); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);";
    const result = await runNodeScript("grpc-native", "{}");
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(fixture.context!.env.NPM_CONFIG_CACHE);
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects npm execution before writes when the owned context fails", async () => {
    fixture.failure = true;
    await expect(uninstallPackage("sdk", "@snsoft/penguin-owned-fixture", () => {})).rejects.toThrow("owned root rejected");
    expect(existsSync(join(fixture.cwd, "package-lock.json"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects an invalid owned context even after Node resolution was cached", async () => {
    expect(await getNodePath()).toMatch(/^\//);
    fixture.failure = true;
    fixture.scripts.sdk = "console.log('must not execute')";
    await expect(runNodeScript("sdk", "{}")).rejects.toThrow("owned root rejected");
  });

  async function grpcFixture() {
    fixture.cwd = join(fixture.context!.home, ".penguin", "grpc");
    mkdirSync(fixture.cwd, { recursive: true });
    const names = ["@grpc/grpc-js", "@grpc/proto-loader"];
    writeFileSync(join(fixture.cwd, "package.json"), JSON.stringify({ name: "owned-grpc-fixture", version: "1.0.0", private: true, dependencies: Object.fromEntries(names.map(n => [n, "1.0.0"])) }));
    for (const name of names) {
      const directory = join(fixture.cwd, "node_modules", name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    }
    vi.resetModules();
    return import("./grpc-native-client");
  }

  it("checks actual private gRPC dependencies without loading inherited Node options", async () => {
    const grpc = await grpcFixture();
    expect(await grpc.callGrpcNative({} as any)).toEqual({ statusCode: 200 });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(outside, "cache"))).toBe(false);
  });

  it("revalidates the owned gRPC context before using the dependency cache", async () => {
    const grpc = await grpcFixture();
    await grpc.callGrpcNative({} as any);
    fixture.failure = true;
    await expect(grpc.callGrpcNative({} as any)).rejects.toThrow("owned root rejected");
  });
});
