import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

test("canonical knowledge docs have no generated drift", () => {
  const output = execFileSync(process.execPath, ["scripts/knowledge-docs-generate.mjs", "--check"], { encoding: "utf8" });
  const report = JSON.parse(output);
  assert.equal(report.drift.length, 0);
  assert.match(report.capabilityHash, /^[a-f0-9]{64}$/);
});

test("schema reference is generated from migration metadata", () => {
  const source = readFileSync("docs/knowledge-v2/schema-reference.md", "utf8");
  assert.match(source, /Current schema version:\*\*\s*18/);
  assert.match(source, /source-snapshots/);
  assert.doesNotMatch(source, /TODO|placeholder/i);
});

test("canonical CLI and MCP example output matches an executed snapshot", () => {
  const output = execFileSync(process.execPath, ["scripts/knowledge-example-snapshot.mjs"], { encoding: "utf8" });
  const report = JSON.parse(output);
  assert.equal(report.ok, true);
  assert.match(report.snapshot, /tests\/snapshots\/knowledge-capabilities\.json$/);
});

const withExampleFixture = (run) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-example-test-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "tests/snapshots"), { recursive: true });
    copyFileSync("scripts/knowledge-example-snapshot.mjs", join(root, "scripts/knowledge-example-snapshot.mjs"));
    copyFileSync("tests/snapshots/knowledge-capabilities.json", join(root, "tests/snapshots/knowledge-capabilities.json"));
    symlinkSync(resolve("packages"), join(root, "packages"), "dir");
    symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
    // Import the real script bytes in a child so its finally block is observable
    // for both successful writes/checks and thrown errors.
    writeFileSync(join(root, "run.mjs"), `
      import assert from "node:assert/strict";
      import { readdirSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      const before = { ...process.env };
      const roots = () => readdirSync(tmpdir()).filter(name => /^penguin-(?:mcp|knowledge)-example-/.test(name)).sort();
      const beforeRoots = roots();
      try { await import("./scripts/knowledge-example-snapshot.mjs"); }
      catch (error) { console.error(error.stack); process.exitCode = 1; }
      finally {
        assert.deepEqual({ ...process.env }, before, "example capture must restore parent environment");
        assert.deepEqual(roots(), beforeRoots, "example capture must remove its private roots");
        writeFileSync("cleanup-proof.json", '{"ok":true}', { mode: 0o600 });
      }
    `);
    return run({
      root,
      snapshot: join(root, "tests/snapshots/knowledge-capabilities.json"),
      replaceCli: (source) => {
        unlinkSync(join(root, "packages"));
        mkdirSync(join(root, "packages/knowledge-cli/dist"), { recursive: true });
        writeFileSync(join(root, "packages/knowledge-cli/package.json"), '{"type":"module"}');
        writeFileSync(join(root, "packages/knowledge-cli/dist/index.js"), source);
        for (const name of ["knowledge-core", "mcp"]) {
          symlinkSync(resolve("packages", name), join(root, "packages", name), "dir");
        }
      },
      execute: (args, env) => {
        const proof = join(root, "cleanup-proof.json");
        rmSync(proof, { force: true });
        const result = spawnSync(process.execPath, [join(root, "run.mjs"), ...args], {
          cwd: root, env: { ...process.env, ...env }, encoding: "utf8",
        });
        assert.equal(existsSync(proof), true, result.stderr);
        assert.deepEqual(JSON.parse(readFileSync(proof, "utf8")), { ok: true });
        return result;
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  }
};

const ambientIdentity = (root, suffix) => {
  const runtimeRoot = join(root, `runtime-${suffix}`);
  mkdirSync(join(runtimeRoot, "current"), { recursive: true });
  writeFileSync(join(runtimeRoot, "current/manifest.json"), JSON.stringify({
    buildId: `manifest-${suffix}`, modelHash: suffix.repeat(64), nativeDependencies: [],
  }));
  return {
    PENGUIN_RUNTIME_ROOT: runtimeRoot,
    PENGUIN_MODEL_HASH: (suffix === "a" ? "c" : "d").repeat(64),
    PENGUIN_BUILD_ID: `ambient-${suffix}`,
  };
};

test("canonical capability examples ignore conflicting ambient runtime identities", () => {
  withExampleFixture(({ root, snapshot, execute }) => {
    const first = execute(["--update"], ambientIdentity(root, "a"));
    assert.equal(first.status, 0, first.stderr);
    const a = JSON.parse(readFileSync(snapshot, "utf8"));
    const second = execute(["--update"], ambientIdentity(root, "b"));
    assert.equal(second.status, 0, second.stderr);
    const b = JSON.parse(readFileSync(snapshot, "utf8"));
    assert.ok(isDeepStrictEqual(a, b), "complete executed CLI/MCP snapshots must be identical across conflicting manifest/model/build identities");
    assert.deepEqual(a, JSON.parse(readFileSync("tests/snapshots/knowledge-capabilities.json", "utf8")));
    for (const surface of ["cli", "mcp"]) {
      assert.equal(a[surface].buildId, "local");
      assert.equal(a[surface].modelHash, "unknown");
      assert.equal(a[surface].schemaVersion, "18");
      assert.equal(a[surface].contractVersion, "2");
      assert.match(a[surface].capabilityHash, /^[a-f0-9]{64}$/);
      assert.equal(a[surface].capabilities.length, 101);
      assert.equal(a[surface].registrations.length, 101);
    }
    const check = execute([], ambientIdentity(root, "e"));
    assert.equal(check.status, 0, check.stderr);
    assert.equal(JSON.parse(check.stdout).ok, true);
    const explicitCheck = execute(["--check"], {});
    assert.equal(explicitCheck.status, 0, explicitCheck.stderr);
    assert.equal(JSON.parse(explicitCheck.stdout).ok, true);
  });
});


test("snapshot capture reports a failing CLI return code and diagnostic", () => {
  withExampleFixture(({ execute, replaceCli, snapshot }) => {
    // Inject only the CLI failure boundary; the snapshot script is unmodified.
    replaceCli(`export async function runCli(args, deps) {
      deps.err("synthetic capability failure"); deps.out("{}"); return 7;
    }`);
    const before = readFileSync(snapshot);
    const result = execute(["--update"], {});
    assert.equal(result.status, 1, "CLI failure must prevent snapshot updates");
    assert.match(result.stderr, /capabilities failed.*7.*synthetic capability failure/);
    assert.deepEqual(readFileSync(snapshot), before);
  });
});

test("snapshot capture cleans up and restores identity when CLI execution throws", () => {
  withExampleFixture(({ execute, replaceCli, snapshot }) => {
    replaceCli('export async function runCli() { throw new Error("synthetic CLI exception"); }');
    const before = readFileSync(snapshot);
    const result = execute(["--update"], { PENGUIN_MODEL_HASH: "throw-model", PENGUIN_BUILD_ID: "throw-build" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /synthetic CLI exception/);
    assert.deepEqual(readFileSync(snapshot), before);
  });
});

test("snapshot checks reject drift and missing snapshots without updating them", () => {
  withExampleFixture(({ execute, snapshot }) => {
    const value = JSON.parse(readFileSync(snapshot, "utf8"));
    value.cli.modelHash = "intentional drift";
    writeFileSync(snapshot, JSON.stringify(value));
    const before = readFileSync(snapshot);
    for (const args of [[], ["--check"]]) {
      const result = execute(args, {});
      assert.equal(result.status, 1);
      assert.match(result.stderr, /knowledge capability example snapshot drift/);
      assert.deepEqual(readFileSync(snapshot), before);
    }
    rmSync(snapshot);
    const missing = execute([], {});
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /missing snapshot/);
    assert.equal(existsSync(snapshot), false);
  });
});

test("explicit snapshot update reports write failures and cleans up", () => {
  withExampleFixture(({ execute, snapshot }) => {
    rmSync(snapshot);
    mkdirSync(snapshot);
    const result = execute(["--update"], { PENGUIN_MODEL_HASH: "write-model", PENGUIN_BUILD_ID: "write-build" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EISDIR/);
  });
});
