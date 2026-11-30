// Secret-safe sidecar: @penguin/core keeps script and input apart, and the MCP
// runner delivers both over `node -` stdin with an allowlisted environment,
// its own process group, a deadline and an output cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  buildGrpcNativeScript,
  buildSdkScript,
  composeSidecarStdin,
  SIDECAR_ENV_ALLOWLIST,
} from "../packages/core/dist/index.js";

const SECRET = "Bearer SIDECAR-SECRET-7f3a9c";
const BODY_MARKER = "SIDECAR-BODY-MARKER-e41b";
const metadata = [{ key: "authorization", value: SECRET, enabled: true }];

async function loadMcpRunners() {
  const source = await readFile(new URL("../packages/mcp/src/runners.ts", import.meta.url), "utf8");
  const core = pathToFileURL(new URL("../packages/core/dist/index.js", import.meta.url).pathname).href;
  const paths = `data:text/javascript,${encodeURIComponent("export const ensurePackageDir=()=>'';export const protocolDir=()=>'';")}`;
  const { outputText } = ts.transpileModule(source.replace('"@penguin/core"', JSON.stringify(core)).replace('"./penguin-paths.js"', JSON.stringify(paths)), {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

async function waitDead(pids, ms = 3000) {
  const until = Date.now() + ms;
  while (pids.some(alive)) {
    assert.ok(Date.now() < until, `still alive: ${pids.filter(alive)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("core builders return the script without the request, and the request as JSON input", () => {
  for (const [expectedKind, { kind, script, input }] of [
    ["grpc-native", buildGrpcNativeScript({ url: "http://127.0.0.1:1", servicePath: "/a.B/C", body: `{"t":"${BODY_MARKER}"}`, metadata, packagesDir: "/p" })],
    ["sdk", buildSdkScript({ url: "http://127.0.0.1:1", serviceName: "S", methodName: "M", body: `{"t":"${BODY_MARKER}"}`, metadata, packagesDir: "/p" })],
  ]) {
    assert.equal(kind, expectedKind, "the kind names the script Rust embeds");
    assert.ok(!script.includes(SECRET) && !script.includes(BODY_MARKER), "script must not embed the request");
    assert.ok(!script.startsWith("process.argv[1] ="), "the preamble belongs to the runner");
    assert.match(script, /JSON\.parse\(process\.argv\[1\]\);\s*process\.argv\[1\] = '';/, "argv[1] is cleared right after parsing");
    const parsed = JSON.parse(input);
    assert.ok(JSON.stringify(parsed).includes(SECRET));
    assert.ok(parsed.body.includes(BODY_MARKER));
  }
});

test("composeSidecarStdin rejects non-JSON input", () => {
  assert.throws(() => composeSidecarStdin("1", "not json"));
});

test("hostile input survives the stdin preamble byte for byte", () => {
  const input = JSON.stringify({ a: "quote\" backslash\\ newline\n     </script> ${x} `t` 中文 \u{1F600}" });
  const out = spawnSync(process.execPath, ["-"], {
    input: composeSidecarStdin("process.stdout.write(process.argv[1]);", input), encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, input);
});

test("MCP runner: child argv is `node -`, the request never appears in ps, env is allowlisted", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  const dir = mkdtempSync(join(tmpdir(), "penguin-sidecar-"));
  const pidFile = join(dir, "pid");
  process.env.PENGUIN_SIDECAR_FIXTURE_SECRET = "fixture-only";
  process.env.NODE_OPTIONS = "--max-old-space-size=4096";
  try {
    const run = makeNodeSidecarRunner({ timeoutMs: 15_000 })(
      `const input = JSON.parse(process.argv[1]); process.argv[1] = '';
       require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
       setTimeout(() => process.stdout.write(JSON.stringify({ env: Object.keys(process.env).sort(), seen: input.metadata.authorization })), 1500);`,
      JSON.stringify({ metadata: { authorization: SECRET }, body: BODY_MARKER }),
    );
    const until = Date.now() + 5000;
    while (!existsSync(pidFile)) {
      assert.ok(Date.now() < until, "child never started");
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid = readFileSync(pidFile, "utf8");
    const argv = execFileSync("/bin/ps", ["-ww", "-o", "command=", "-p", pid], { encoding: "utf8" }).trim();
    assert.equal(argv, `${process.execPath} -`);
    const everything = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 })
      + execFileSync("/bin/ps", ["-axeww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
    const hits = everything.split("\n").filter((line) => line.includes(SECRET) || line.includes(BODY_MARKER));
    assert.deepEqual(hits, [], "request bytes visible in some process's argv/env");
    // Control: the same scan sees a secret that IS on argv (the old -e transport).
    const leak = spawn(process.execPath, ["-e", `setTimeout(()=>{},5000)//${SECRET}`]);
    try {
      const control = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
      assert.ok(control.includes(SECRET), "scan self-check failed: argv leak not detected");
    } finally { leak.kill("SIGKILL"); }
    const result = await run;
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.seen, SECRET, "the child received the input");
    const allowed = new Set(SIDECAR_ENV_ALLOWLIST);
    assert.deepEqual(out.env.filter((key) => !allowed.has(key) && key !== "__CF_USER_TEXT_ENCODING"), []);
    assert.ok(out.env.includes("HOME"));
  } finally {
    delete process.env.PENGUIN_SIDECAR_FIXTURE_SECRET;
    delete process.env.NODE_OPTIONS;
  }
});

test("MCP runner: timeout kills the whole process group, grandchildren included", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  const dir = mkdtempSync(join(tmpdir(), "penguin-sidecar-"));
  const pidFile = join(dir, "pids");
  const started = Date.now();
  const result = await makeNodeSidecarRunner({ timeoutMs: 1500 })(
    `const cp = require('child_process');
     const a = cp.spawn('/bin/sleep', ['300'], { stdio: 'inherit' });
     const b = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });
     require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, a.pid, b.pid]));
     setInterval(() => {}, 1000);`,
    "{}",
  );
  assert.ok(Date.now() - started < 6000, "timeout did not end the call promptly");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /timed out after 1500ms/);
  await waitDead(JSON.parse(readFileSync(pidFile, "utf8")));
});

test("MCP runner: leader exit ends descendants that still hold the output pipes", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  const dir = mkdtempSync(join(tmpdir(), "penguin-sidecar-"));
  const pidFile = join(dir, "pids");
  const started = Date.now();
  const result = await makeNodeSidecarRunner({ timeoutMs: 30_000 })(
    `const a = require('child_process').spawn('/bin/sleep', ['300'], { stdio: 'inherit' });
     require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([a.pid]));
     process.stdout.write('done'); process.exit(0);`,
    "{}",
  );
  assert.ok(Date.now() - started < 10_000, "lingering descendant kept the call open");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "done");
  await waitDead(JSON.parse(readFileSync(pidFile, "utf8")));
});

test("MCP runner: output over the cap fails, settles at once and leaves no group member", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  const dir = mkdtempSync(join(tmpdir(), "penguin-sidecar-"));
  const pidFile = join(dir, "pids");
  const result = await makeNodeSidecarRunner({ timeoutMs: 15_000, outputLimitBytes: 1024 })(
    `const a = require('child_process').spawn('/bin/sleep', ['300'], { stdio: 'inherit' });
     require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, a.pid]));
     process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000);`,
    "{}",
  );
  assert.equal(result.code, 1);
  assert.match(result.stderr, /output exceeds 1024 bytes/);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  await waitDead(pids);
  // The whole group is gone, not only the recorded members.
  assert.throws(() => process.kill(-pids[0], 0), (error) => error.code === "ESRCH");
});

test("MCP runner: the cap is per stream, like the Rust runner", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  // 800 + 800 bytes: over 1024 together, under it per stream.
  const result = await makeNodeSidecarRunner({ timeoutMs: 15_000, outputLimitBytes: 1024 })(
    "process.stdout.write('o'.repeat(800)); process.stderr.write('e'.repeat(800));",
    "{}",
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, 800);
  assert.equal(result.stderr.length, 800);
});

test("MCP runner: a descendant that left the group and holds the pipes cannot keep a timed-out call open", async () => {
  const { makeNodeSidecarRunner } = await loadMcpRunners();
  const dir = mkdtempSync(join(tmpdir(), "penguin-sidecar-"));
  const pidFile = join(dir, "pids");
  const started = Date.now();
  let escaped = [];
  try {
    const result = await makeNodeSidecarRunner({ timeoutMs: 1500 })(
      // detached: true calls setsid(), so the sleep escapes killpg while it
      // keeps the inherited stdout/stderr open.
      `const a = require('child_process').spawn('/bin/sleep', ['300'], { stdio: 'inherit', detached: true });
       require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, a.pid]));
       setInterval(() => {}, 1000);`,
      "{}",
    );
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    escaped = [pids[1]];
    assert.ok(Date.now() - started < 6000, "the escaped descendant kept the call open");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /timed out after 1500ms/);
    assert.ok(alive(pids[1]), "fixture check: the descendant really escaped the group");
    await waitDead([pids[0]]);
  } finally {
    for (const pid of escaped) { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
});

test("desktop sidecar scripts embedded by Rust match the built @penguin/core", () => {
  const out = spawnSync(process.execPath, [new URL("../scripts/emit-sidecar-scripts.mjs", import.meta.url).pathname, "--check"], { encoding: "utf8" });
  assert.equal(out.status, 0, `run pnpm -F @penguin/core build: ${out.stderr}`);
});
