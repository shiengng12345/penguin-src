// 菜单栏 (2026-12-20): an AI call that finds Penguin not running starts it in the background (packages/mcp/src/
// app-launch.ts). Only the owner's real ~/.penguin on macOS, only when Penguin truly is not running, never in a loop.
// Every launch here is a fake: nothing starts an app.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;

async function load() {
  const entry = `export * from "./app-launch.ts"; export { probeBridge, bridgeCall } from "./bridge-client.ts";`;
  const result = await build({
    stdin: { contents: entry, resolveDir: join(root, "packages/mcp/src"), loader: "ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const mod = await load();

/** A fake Mac: a clock that `sleep` moves, a Penguin that runs or not, a bridge that comes up after `upAfterPolls`. */
function fakeMac({ running = false, upAfterPolls = Infinity, upAtOnce = false, lastLaunchAt, claim = true, launchFails = false, startsOnLaunch = true } = {}) {
  const state = { now: 1_000_000, running, launches: 0, probes: 0, polls: 0, stamp: lastLaunchAt, up: upAtOnce };
  const deps = {
    now: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
      state.polls += 1;
      if (state.launches > 0 || state.running) {
        if (state.polls >= upAfterPolls) state.up = true;
      }
    },
    bridgeUp: async () => {
      state.probes += 1;
      return state.up;
    },
    running: () => state.running,
    lastLaunchAt: () => state.stamp,
    claimLaunch: (now) => {
      if (!claim) return false;
      state.stamp = now;
      return true;
    },
    launch: async () => {
      state.launches += 1;
      if (launchFails) throw new Error("open failed");
      if (startsOnLaunch) state.running = true;
    },
  };
  return { state, deps };
}

test("auto-launch only for the owner's real ~/.penguin on macOS, never in tests, Agent runs or when switched off", () => {
  const home = "/Users/someone";
  assert.equal(mod.autoLaunchAllowed("/Users/someone/.penguin", {}, "darwin", home), true);
  assert.equal(mod.autoLaunchAllowed("/Users/someone/.penguin/", {}, "darwin", home), true);
  // A test's HOME or PENGUIN_BRIDGE_DIR points elsewhere.
  assert.equal(mod.autoLaunchAllowed("/tmp/pengvi-sandbox-1/home/.penguin", {}, "darwin", home), false);
  assert.equal(mod.autoLaunchAllowed("/tmp/pgb-123", {}, "darwin", home), false);
  assert.equal(mod.autoLaunchAllowed("/Users/someone/.penguin", {}, "linux", home), false);
  assert.equal(mod.autoLaunchAllowed("/Users/someone/.penguin", { PENGUIN_NO_AUTO_LAUNCH: "1" }, "darwin", home), false);
  assert.equal(mod.autoLaunchAllowed("/Users/someone/.penguin", { PENGUIN_AGENT_RUN_ID: "run-1" }, "darwin", home), false);
  // This very test process: its default bridge dir follows $HOME, the real home comes from the user database.
  assert.equal(mod.autoLaunchAllowed(join(homedir(), ".penguin")), process.platform === "darwin" && homedir() === userInfo().homedir);
});

test("the decision: wait for a running or just-started Penguin, start a closed one, never start one again within the cooldown", () => {
  const now = 10_000_000;
  assert.equal(mod.launchDecision({ running: true, now }), "wait");
  assert.equal(mod.launchDecision({ running: true, lastLaunchAt: now - 1_000, now }), "wait");
  assert.equal(mod.launchDecision({ running: false, now }), "launch");
  assert.equal(mod.launchDecision({ running: false, lastLaunchAt: now - 5_000, now }), "wait");
  assert.equal(mod.launchDecision({ running: false, lastLaunchAt: now - mod.BRIDGE_WAIT_MS, now }), "give_up");
  assert.equal(mod.launchDecision({ running: false, lastLaunchAt: now - 60_000, now }), "give_up");
  assert.equal(mod.launchDecision({ running: false, lastLaunchAt: now - mod.LAUNCH_COOLDOWN_MS, now }), "launch");
  assert.equal(mod.launchDecision({ running: false, lastLaunchAt: now + 60_000, now }), "launch");
});

test("bridge already up: nothing is started", async () => {
  const { state, deps } = fakeMac({ upAtOnce: true });
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 0);
});

test("not running: one launch in the background, then the call goes on once the bridge answers", async () => {
  const { state, deps } = fakeMac({ upAfterPolls: 8 });
  const started = state.now;
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 1);
  assert.equal(state.stamp, started + mod.RESTART_GRACE_MS);
  assert.ok(state.now - started <= mod.RESTART_GRACE_MS + mod.BRIDGE_WAIT_MS);
});

test("running with a stale token (mid-restart, still starting): waited for, never started a second time", async () => {
  const { state, deps } = fakeMac({ running: true, upAfterPolls: 5 });
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 0);
});

test("a restart's gap (no process for a moment, then the bridge is back): no launch", async () => {
  const { state, deps } = fakeMac({});
  deps.sleep = async (ms) => {
    state.now += ms;
    state.up = true; // the restarted app is up after the grace
  };
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 0);
});

test("running but the bridge never answers: NOT_READY after 20 s, nothing started", async () => {
  const { state, deps } = fakeMac({ running: true });
  const started = state.now;
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e instanceof mod.LaunchFailure && e.shape === mod.NOT_READY && e.shape.code === "APP_NOT_RUNNING");
  assert.equal(state.launches, 0);
  assert.ok(state.now - started >= mod.BRIDGE_WAIT_MS && state.now - started <= mod.BRIDGE_WAIT_MS + 1_000);
});

test("started and gone again: NOT_STARTED, and the next call within the cooldown does not start it again (no loop)", async () => {
  const { state, deps } = fakeMac({ startsOnLaunch: false });
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e.shape === mod.NOT_STARTED);
  assert.equal(state.launches, 1);
  // Right after: the stamp is fresh, Penguin is not running.
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e.shape === mod.NO_RESTART_LOOP);
  state.now += 30_000;
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e.shape === mod.NO_RESTART_LOOP);
  assert.equal(state.launches, 1);
  // After the cooldown one more try is allowed.
  state.now += mod.LAUNCH_COOLDOWN_MS;
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e.shape === mod.NOT_STARTED);
  assert.equal(state.launches, 2);
});

test("`open` fails: NOT_STARTED at once", async () => {
  const { state, deps } = fakeMac({ launchFails: true });
  await assert.rejects(mod.ensureAppRunning(deps), (e) => e.shape === mod.NOT_STARTED);
  assert.equal(state.launches, 1);
});

test("another MCP process took the launch moments ago: this one waits for it and starts nothing", async () => {
  const { state, deps } = fakeMac({ claim: false, upAfterPolls: 3 });
  // The other process's launch: Penguin runs a moment later.
  const sleep = deps.sleep;
  deps.sleep = async (ms) => {
    state.running = true;
    await sleep(ms);
  };
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 0);
});

test("a launch in flight from another process (stamp 3 s old, no process yet): waited for, not started again", async () => {
  const { state, deps } = fakeMac({ upAfterPolls: 4 });
  state.stamp = state.now - 3_000;
  deps.sleep = async (ms) => {
    state.now += ms;
    state.polls += 1;
    if (state.polls >= 4) {
      state.running = true;
      state.up = true;
    }
  };
  await mod.ensureAppRunning(deps);
  assert.equal(state.launches, 0);
});

test("calls waiting at the same time share one start", async () => {
  const { state, deps } = fakeMac({ upAfterPolls: 6 });
  await Promise.all([mod.ensureAppRunningShared(deps), mod.ensureAppRunningShared(deps), mod.ensureAppRunningShared(deps)]);
  assert.equal(state.launches, 1);
});

test("a cancelled call stops waiting (the shared start goes on)", async () => {
  const { state, deps } = fakeMac({ running: true });
  deps.sleep = (ms) => {
    state.now += ms;
    return new Promise((done) => setTimeout(done, 1));
  };
  const controller = new AbortController();
  const waiting = mod.ensureAppRunningShared(deps, controller.signal);
  controller.abort();
  await assert.rejects(waiting, (e) => e.shape?.code === "CANCELLED");
});

test("a gate refusal starts a closed Penguin without waiting, once per cooldown, and never a running one", () => {
  const closed = fakeMac({});
  mod.startInBackgroundIfClosed(closed.deps);
  mod.startInBackgroundIfClosed(closed.deps);
  assert.equal(closed.state.launches, 1);
  const running = fakeMac({ running: true });
  mod.startInBackgroundIfClosed(running.deps);
  assert.equal(running.state.launches, 0);
});

test("open arguments: background, hidden, /Applications first, the bundle id last", () => {
  assert.deepEqual(mod.openArguments((p) => p === "/Applications/Penguin.app", "/Users/x"), ["-g", "-j", "-a", "/Applications/Penguin.app", "--args", "--background"]);
  assert.deepEqual(mod.openArguments((p) => p === "/Users/x/Applications/Penguin.app", "/Users/x"), ["-g", "-j", "-a", "/Users/x/Applications/Penguin.app", "--args", "--background"]);
  assert.deepEqual(mod.openArguments(() => false, "/Users/x"), ["-g", "-j", "-b", "com.pengvi.app", "--args", "--background"]);
});

test("probeBridge: true only when the app answers the hello with this token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pgl-"));
  chmodSync(dir, 0o700);
  const token = "cd".repeat(32);
  assert.equal(await mod.probeBridge(dir), false); // no token
  writeFileSync(join(dir, "bridge.token"), token, { mode: 0o600 });
  assert.equal(await mod.probeBridge(dir), false); // no socket
  const seen = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      const hello = JSON.parse(chunk.split("\n")[0]);
      seen.push(hello);
      socket.write(`${JSON.stringify(hello.token === token ? { t: "hello_ok", protocol: 1 } : { t: "error" })}\n`);
    });
  });
  await new Promise((done) => server.listen(join(dir, "bridge.sock"), done));
  try {
    assert.equal(await mod.probeBridge(dir), true);
    assert.equal(seen.at(-1).t, "hello");
    assert.equal(Object.hasOwn(seen.at(-1), "id"), false); // a hello only: no call is sent
    writeFileSync(join(dir, "bridge.token"), "ef".repeat(32), { mode: 0o600 });
    assert.equal(await mod.probeBridge(dir), false);
    // A temporary bridge dir never starts the app: a call answers APP_NOT_RUNNING as before.
    rmSync(join(dir, "bridge.token"));
    await assert.rejects(mod.bridgeCall("install_package", {}, { dir }), (e) => e.code === "APP_NOT_RUNNING");
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});
