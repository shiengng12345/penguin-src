import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Regression guard for the "cargo run could not determine which binary to
// run" failure that broke `pnpm tauri dev`.
//
// Tauri's dev command shells out to a bare `cargo run` (no `--bin`). Cargo
// only resolves that unambiguously when the crate has exactly one binary
// target, OR `[package].default-run` names one. `src-tauri/src/bin/*.rs`
// files are each their own implicit binary target, so adding one alongside
// `src/main.rs` reintroduces the ambiguity unless `default-run` is set (and
// kept pointed at the real app entrypoint, not just any binary name).
//
// Use Cargo's metadata so explicit fixture binaries are counted as well as
// implicit src/bin targets, without compiling or launching the application.

const cargoTomlUrl = new URL("../src-tauri/Cargo.toml", import.meta.url);
const binDirUrl = new URL("../src-tauri/src/bin/", import.meta.url);
const mainRsUrl = new URL("../src-tauri/src/main.rs", import.meta.url);
const repoDir = fileURLToPath(new URL("../", import.meta.url));
const cargoManifest = fileURLToPath(cargoTomlUrl);

function withCargoSandbox(run) {
  const root = mkdtempSync(join(tmpdir(), "penguin-cargo-binary-test-"));
  const cargoHome = join(root, "cargo-home");
  const targetDir = join(root, "target");
  mkdirSync(cargoHome, { mode: 0o700 });
  mkdirSync(targetDir, { mode: 0o700 });
  const env = {
    ...process.env,
    CARGO_HOME: cargoHome,
    CARGO_TARGET_DIR: targetDir,
    CARGO_BUILD_JOBS: "1",
    CARGO_INCREMENTAL: "0",
  };
  try {
    return run({ root, cargoHome, targetDir, env });
  } finally {
    // This is the exact fresh directory created above, never a user cache.
    rmSync(root, { recursive: true });
  }
}

function readCargoPackage(features = []) {
  return withCargoSandbox(({ cargoHome, env }) => {
    const result = spawnSync("cargo", [
      "metadata", "--no-deps", "--offline", "--locked",
      "--format-version", "1", "--manifest-path", cargoManifest,
      ...(features.length ? ["--features", features.join(",")] : []),
    ], { cwd: repoDir, env, encoding: "utf8", timeout: 30_000, shell: false });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(cargoHome), [], "manifest metadata must not populate or require a Cargo cache");
    const metadata = JSON.parse(result.stdout);
    const appPackage = metadata.packages.find((pkg) => pkg.manifest_path === cargoManifest);
    assert.ok(appPackage, "Cargo metadata must include the app package");
    return appPackage;
  });
}

// Cargo.toml here is a flat, simple manifest (no nested tables inside
// [package]) — a small regex reader is enough to pin
// the fields this test cares about without pulling in a TOML dependency.
function readPackageField(tomlText, field) {
  const packageSection = tomlText.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
  assert.ok(packageSection, "Cargo.toml must have a [package] section");
  const match = packageSection[1].match(
    new RegExp(`^${field}\\s*=\\s*"([^"]+)"`, "m"),
  );
  return match ? match[1] : undefined;
}

test("src-tauri binary target count matches what default-run resolves", async () => {
  const cargoToml = await readFile(cargoTomlUrl, "utf8");
  const packageName = readPackageField(cargoToml, "name");
  assert.ok(packageName, "Cargo.toml [package] must declare a name");

  const appPackage = readCargoPackage();
  const binaryNames = appPackage.targets
    .filter((target) => target.kind.includes("bin"))
    .map((target) => target.name);
  const hasMainRs = await readFile(mainRsUrl, "utf8").then(
    () => true,
    () => false,
  );
  if (binaryNames.length <= 1) {
    // Only one binary target exists — bare `cargo run` is unambiguous
    // without a default-run key. Nothing further to assert.
    return;
  }

  const defaultRun = readPackageField(cargoToml, "default-run");
  assert.ok(
    defaultRun,
    `src-tauri has ${binaryNames.length} binary targets (${binaryNames.join(", ")}) ` +
      "but no [package].default-run — `cargo run` (what `pnpm tauri dev` shells out to) " +
      "cannot pick one, and `pnpm tauri dev` will fail to launch.",
  );
  assert.ok(
    binaryNames.includes(defaultRun),
    `[package].default-run = "${defaultRun}" does not name any discovered binary target ` +
      `(${binaryNames.join(", ")})`,
  );

  // default-run must resolve to the actual Tauri launcher (src/main.rs),
  // not merely to *some* valid binary name — otherwise `pnpm tauri dev`
  // would start the wrong process without cargo ever erroring.
  assert.equal(
    defaultRun,
    packageName,
    "[package].default-run must point at the src/main.rs binary (named after the package) " +
      "so `pnpm tauri dev` launches the Tauri app, not a helper binary like broker_sim",
  );

  const libName = readPackageField(cargoToml, "name") &&
    (cargoToml.match(/\[lib\][\s\S]*?name\s*=\s*"([^"]+)"/) || [])[1];
  if (hasMainRs && libName) {
    const mainRs = await readFile(mainRsUrl, "utf8");
    assert.match(
      mainRs,
      new RegExp(`${libName}\\s*::\\s*run\\s*\\(`),
      "src/main.rs must call into the app lib's run() — confirms default-run really " +
        "launches the Tauri app rather than a binary that merely happens to share its name",
    );
  }
});

test("default product binary selection excludes the opt-in broker simulator", () => {
  const appPackage = readCargoPackage();
  assert.deepEqual(appPackage.features.default, [], "product builds must keep default features empty");
  const defaultBinaries = appPackage.targets
    .filter((target) => target.kind.includes("bin") && !(target["required-features"]?.length))
    .map((target) => target.name)
    .sort();
  assert.deepEqual(defaultBinaries, ["penguin"], "only the product launcher may be admitted by default");
});

test("Tauri's src/bin scan cannot re-add the feature-gated simulator", async () => {
  // Tauri CLI 2.10.1 scans src/bin after filtering explicit [[bin]] entries.
  // Keeping the fixture there would therefore bypass required-features.
  const appPackage = readCargoPackage(["broker-sim"]);
  assert.deepEqual(appPackage.features["broker-sim"], [], "the opt-in fixture feature must be declared");
  const simulator = appPackage.targets.find((target) => target.name === "broker_sim" && target.kind.includes("bin"));
  assert.ok(simulator, "the simulator must remain an explicitly selectable Cargo target");
  assert.deepEqual(simulator["required-features"], ["broker-sim"]);
  const sourceRelativeToBin = relative(fileURLToPath(binDirUrl), simulator.src_path);
  assert.ok(sourceRelativeToBin.startsWith(`..${sep}`), "the fixture source must live outside Tauri's src/bin scan");
  const entries = await readdir(binDirUrl, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  assert.ok(!entries.some((entry) => entry.name === "broker_sim.rs" || entry.name === "broker_sim"),
    "no implicit simulator binary may remain in src/bin");
});

test("Cargo rejects the verified simulator gate in a dependency-free admission probe", () => {
  const appPackage = readCargoPackage();
  const simulator = appPackage.targets.find((target) => target.name === "broker_sim" && target.kind.includes("bin"));
  assert.ok(simulator);
  // Fail closed before invoking cargo run if a future manifest edit removes
  // the gate or enables it by default. This test must never seed a broker.
  assert.deepEqual(appPackage.features.default, []);
  assert.deepEqual(appPackage.features["broker-sim"], []);
  assert.deepEqual(simulator["required-features"], ["broker-sim"]);
  // The real application has registry dependencies, which Cargo resolves
  // before target admission. Project its verified gate into an independent
  // dependency-free manifest so an empty-cache CI job exercises rejection
  // without compiling the application or executing the consumer fixture.
  withCargoSandbox(({ root, targetDir, env }) => {
    const manifest = join(root, "Cargo.toml");
    writeFileSync(manifest, [
      "[package]",
      'name = "penguin-binary-admission-probe"',
      'version = "0.0.0"',
      'edition = "2021"',
      "autobins = false",
      "[workspace]",
      "[features]",
      `default = ${JSON.stringify(appPackage.features.default)}`,
      `"broker-sim" = ${JSON.stringify(appPackage.features["broker-sim"])}`,
      "[[bin]]",
      `name = ${JSON.stringify(simulator.name)}`,
      `path = ${JSON.stringify(simulator.src_path)}`,
      `required-features = ${JSON.stringify(simulator["required-features"])}`,
      "",
    ].join("\n"));
    const result = spawnSync("cargo", [
      "run", "--offline", "--manifest-path", manifest, "--bin", simulator.name,
    ], { cwd: root, env, encoding: "utf8", timeout: 30_000, shell: false });
    assert.ifError(result.error);
    assert.equal(result.status, 101, "Cargo must reject the disabled fixture target");
    assert.match(`${result.stdout}${result.stderr}`, /target `broker_sim`.*requires the features: `broker-sim`/u);
    const artifacts = readdirSync(targetDir).filter((name) => name !== ".rustc_info.json");
    assert.deepEqual(artifacts, [], "target admission must not produce compilation artifacts");
  });
});
