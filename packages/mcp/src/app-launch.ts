// 菜单栏 (2026-12-20): an AI call that finds Penguin not running starts it in the background and goes on. macOS only:
// `open -g -j -a Penguin.app --args --background` (no window, no Dock icon, the menu bar icon only), then the call waits
// for the app's bridge, at most BRIDGE_WAIT_MS. Penguin is started only when it truly is not running: a Penguin that
// runs (pgrep) is waited for (a restart renews its token, a start in progress has no bridge yet), never started twice.
// No loop: one launch per LAUNCH_COOLDOWN_MS for all MCP processes together (a stamp file next to the bridge), so a
// Penguin that quits or crashes right after starting is not started again and again.
// Only for the owner's real ~/.penguin: a test (another HOME or PENGUIN_BRIDGE_DIR), an Agent 任务 run (Penguin started
// it) or PENGUIN_NO_AUTO_LAUNCH=1 never starts the app.
import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { BridgeErrorShape } from "./bridge-client.js";

export const BRIDGE_WAIT_MS = 20_000;
/** A Penguin restarting has no process for a moment: look again once before starting one. */
export const RESTART_GRACE_MS = 1_500;
export const LAUNCH_COOLDOWN_MS = 120_000;
const POLL_MS = 250;
const BUNDLE_ID = "com.pengvi.app";
const STAMP = "auto-launch.stamp";

export const NOT_STARTED: BridgeErrorShape = {
  code: "APP_NOT_RUNNING",
  message_zh: "Penguin 没有运行，在后台启动它也没有成功（等了 20 秒）。请打开 Penguin App，再重试",
  message_en: "Penguin is not running, and starting it in the background did not work (waited 20 s). Open the Penguin app, then retry",
  retryable: true,
};
export const NOT_READY: BridgeErrorShape = {
  code: "APP_NOT_RUNNING",
  message_zh: "Penguin 在运行，但 20 秒内 AI 连接没有准备好。请点菜单栏的 Penguin 图标 › 打开 Penguin 窗口看看，再重试",
  message_en: "Penguin is running, but its AI connection was not ready within 20 s. Click the Penguin icon in the menu bar › 打开 Penguin 窗口 (Open Penguin window) to check, then retry",
  retryable: true,
};
export const NO_RESTART_LOOP: BridgeErrorShape = {
  code: "APP_NOT_RUNNING",
  message_zh: "Penguin 刚被自动启动过，现在又没有在运行；2 分钟内不会再自动启动（免得反复打开）。请手动打开 Penguin App，再重试",
  message_en: "Penguin was started automatically moments ago and is not running now; it is not started again for 2 minutes (no restart loop). Open the Penguin app yourself, then retry",
  retryable: true,
};
const CANCELLED: BridgeErrorShape = { code: "CANCELLED", message_zh: "调用已取消", message_en: "The call was cancelled", retryable: false };

/** Why the app could not be reached after trying to start it: the call's answer. */
export class LaunchFailure extends Error {
  readonly shape: BridgeErrorShape;
  constructor(shape: BridgeErrorShape) {
    super(shape.message_en);
    this.shape = shape;
  }
}

/** Whether this process may start Penguin for a bridge in `dir`. */
export function autoLaunchAllowed(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  realHome: string = userInfo().homedir,
): boolean {
  if (platform !== "darwin" || env.PENGUIN_NO_AUTO_LAUNCH === "1" || env.PENGUIN_AGENT_RUN_ID?.trim()) return false;
  return resolve(dir) === resolve(join(realHome, ".penguin"));
}

export type LaunchStep = "wait" | "launch" | "give_up";

/** The bridge does not answer: wait for a Penguin that runs (or that was started moments ago), start one that does
 * not, and never start one again within the cooldown. */
export function launchDecision(state: { running: boolean; lastLaunchAt?: number; now: number }): LaunchStep {
  if (state.running) return "wait";
  const since = state.lastLaunchAt === undefined ? Number.POSITIVE_INFINITY : state.now - state.lastLaunchAt;
  // A stamp from the future (a clock set back) blocks nothing.
  if (since < 0) return "launch";
  if (since < BRIDGE_WAIT_MS) return "wait";
  if (since < LAUNCH_COOLDOWN_MS) return "give_up";
  return "launch";
}

export interface LaunchDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The bridge answers a hello. */
  bridgeUp(): Promise<boolean>;
  /** A Penguin process of this user runs. */
  running(): boolean;
  lastLaunchAt(): number | undefined;
  /** Takes the launch for every MCP process (false: another one took it moments ago). */
  claimLaunch(now: number): boolean;
  launch(): Promise<void>;
}

/** Resolves once the bridge answers; throws LaunchFailure (its answer) otherwise. */
export async function ensureAppRunning(deps: LaunchDeps, signal?: AbortSignal): Promise<void> {
  const cancelled = () => {
    if (signal?.aborted) throw new LaunchFailure(CANCELLED);
  };
  if (await deps.bridgeUp()) return;
  if (!deps.running()) {
    await deps.sleep(RESTART_GRACE_MS);
    cancelled();
    if (await deps.bridgeUp()) return;
  }
  const step = launchDecision({ running: deps.running(), lastLaunchAt: deps.lastLaunchAt(), now: deps.now() });
  if (step === "give_up") throw new LaunchFailure(NO_RESTART_LOOP);
  if (step === "launch" && deps.claimLaunch(deps.now())) {
    try {
      await deps.launch();
    } catch {
      throw new LaunchFailure(NOT_STARTED);
    }
  }
  const deadline = deps.now() + BRIDGE_WAIT_MS;
  while (deps.now() < deadline) {
    cancelled();
    await deps.sleep(POLL_MS);
    if (await deps.bridgeUp()) return;
  }
  throw new LaunchFailure(deps.running() ? NOT_READY : NOT_STARTED);
}

// --- the real dependencies (macOS) ----------------------------------------------------------------

function penguinRunning(): boolean {
  try {
    // Exit 0: a process named exactly "penguin" of this user runs (Penguin.app's executable).
    execFileSync("/usr/bin/pgrep", ["-x", "-U", String(process.getuid?.() ?? userInfo().uid), "penguin"], { stdio: "ignore", timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

function stampAt(dir: string): number | undefined {
  try {
    return statSync(join(dir, STAMP)).mtimeMs;
  } catch {
    return undefined;
  }
}

function claim(dir: string, now: number): boolean {
  const path = join(dir, STAMP);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${now}\n`);
      closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const at = stampAt(dir);
      // Taken within the cooldown by another MCP process: theirs.
      if (at !== undefined && now - at >= 0 && now - at < LAUNCH_COOLDOWN_MS) return false;
      try {
        unlinkSync(path);
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** /Applications/Penguin.app, else ~/Applications/Penguin.app, else whatever LaunchServices knows by bundle id. */
export function openArguments(exists: (path: string) => boolean = existsSync, realHome: string = userInfo().homedir): string[] {
  const app = ["/Applications/Penguin.app", join(realHome, "Applications", "Penguin.app")].find(exists);
  return ["-g", "-j", ...(app ? ["-a", app] : ["-b", BUNDLE_ID]), "--args", "--background"];
}

function openPenguin(): Promise<void> {
  return new Promise((done, fail) => {
    execFile("/usr/bin/open", openArguments(), { timeout: 15_000 }, (error) => (error ? fail(error) : done()));
  });
}

export function realLaunchDeps(dir: string, bridgeUp: () => Promise<boolean>): LaunchDeps {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    bridgeUp,
    running: penguinRunning,
    lastLaunchAt: () => stampAt(dir),
    claimLaunch: (now) => claim(dir, now),
    launch: openPenguin,
  };
}

let inFlight: Promise<void> | undefined;

/** `ensureAppRunning` once for all the calls of this process that wait at the same time. */
export function ensureAppRunningShared(deps: LaunchDeps, signal?: AbortSignal): Promise<void> {
  inFlight ??= ensureAppRunning(deps).finally(() => {
    inFlight = undefined;
  });
  if (!signal) return inFlight;
  return new Promise((done, fail) => {
    const onAbort = () => fail(new LaunchFailure(CANCELLED));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    inFlight!.then(done, fail).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** A gate refused the call while Penguin is closed (its last sign-in / update state): start it in the background
 * anyway, without waiting, so the menu bar icon the answer points to is there and the app checks again. */
export function startInBackgroundIfClosed(deps: LaunchDeps): void {
  if (deps.running()) return;
  if (launchDecision({ running: false, lastLaunchAt: deps.lastLaunchAt(), now: deps.now() }) !== "launch") return;
  if (deps.claimLaunch(deps.now())) deps.launch().catch(() => undefined);
}
