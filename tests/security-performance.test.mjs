import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { evaluateCspPolicy } from "../scripts/csp-policy.mjs";

async function loadSource(relPath) {
  return readFile(new URL(relPath, import.meta.url), "utf8");
}

test("generic app_kv commands never expose reserved secret keys", async () => {
  const db = await loadSource("../src-tauri/src/db.rs");
  const keychain = await loadSource("../src-tauri/src/rest/keychain.rs");

  assert.match(db, /const SENSITIVE_APP_VALUE_PREFIXES:/);
  assert.match(db, /fn is_sensitive_app_value_key\(/);
  assert.match(db, /"rest:secret:"/);
  assert.match(db, /"redis:secret:"/);
  assert.match(db, /pub\(crate\) fn app_value_set_internal\(/);
  assert.match(db, /pub\(crate\) fn app_value_get_internal\(/);
  assert.match(db, /pub\(crate\) fn app_value_delete_internal\(/);
  assert.match(db, /WHERE key NOT LIKE 'rest:secret:%'/);
  assert.match(db, /db_get_app_value[\s\S]*?reject_sensitive_app_value_key\(&key\)/);
  assert.match(db, /db_set_app_value[\s\S]*?reject_sensitive_app_value_key\(&key\)/);
  assert.match(db, /db_delete_app_value[\s\S]*?reject_sensitive_app_value_key\(&key\)/);
  assert.match(keychain, /app_value_get_internal/);
  assert.match(keychain, /app_value_delete_internal/);
  // The platform keychain is now the only write destination. Legacy app_kv is
  // read once for migration and deleted after a successful secure-store write;
  // it must never receive a new plaintext secret.
  assert.doesNotMatch(keychain, /app_value_set_internal/);
  assert.doesNotMatch(keychain, /crate::db::db_set_app_value/);
  assert.doesNotMatch(keychain, /crate::db::db_get_app_value/);
  // The MCP process reads no app data of its own: everything goes through the app (AI bridge).
  const mcpIndex = await loadSource("../packages/mcp/src/index.ts");
  assert.doesNotMatch(mcpIndex, /app-db/);
});

test("Tauri shell capability does not expose arbitrary zsh scripts", async () => {
  const capabilities = await loadSource("../src-tauri/capabilities/default.json");
  const sidecar = await loadSource("../src/lib/sidecar.ts");
  const packageManager = await loadSource("../src/lib/package-manager.ts");
  const grpcNative = await loadSource("../src/lib/grpc-native-client.ts");

  assert.doesNotMatch(capabilities, /\(\?s\)\.\+/);
  assert.doesNotMatch(capabilities, /"name":\s*"zsh"/);
  assert.doesNotMatch(capabilities, /"name":\s*"zsh-login"/);
  for (const commandName of [
    "node-path",
    "grpc-deps",
  ]) {
    assert.match(capabilities, new RegExp(`"name":\\s*"${commandName}"`));
  }
  // Sidecar scripts go over stdin through Rust commands: the WebView can no longer launch node with code.
  // npm installs run in Rust (the same function the AI's install_package tool uses): no npm shell scope.
  // The Lark sync of the old Vault is gone with it: no lark-cli scope at all.
  for (const removed of ["node-eval", "node-eval-login", "lark-update", "lark-fetch", "npm-package"]) {
    assert.doesNotMatch(capabilities, new RegExp(`"name":\\s*"${removed}"`));
  }

  assert.match(sidecar, /Command\.create\("node-path"/);
  assert.doesNotMatch(sidecar, /node-eval/);
  assert.match(sidecar, /invoke(<[^>]*>)?\(\s*"node_sidecar_run"/);
  assert.match(sidecar, /invoke\("node_sidecar_cancel"/);
  // The WebView names an embedded script; it never sends code.
  assert.match(sidecar, /\{ kind, input, timeoutMs:/);
  assert.doesNotMatch(sidecar, /\{ script,/);
  assert.match(await loadSource("../src/lib/sdk-client.ts"), /\(_script, input, kind\) => runNodeScript\(kind, input, signal\)/);
  // A signed native gRPC call names its key for Rust; the key itself never passes through the WebView.
  assert.match(grpcNative, /\(_script, input, kind\) => runNodeScript\(kind, input, signal, signing \? \{ signing \} : \{\}\)/);
  assert.doesNotMatch(packageManager, /Command\.create\(/);
  assert.match(packageManager, /invoke<NpmOutcome>\(command, args\)/);
  assert.match(grpcNative, /Command\.create\("grpc-deps"/);
});

test("the app's npm install keeps the cache-isolated, bounded, prefer-online command", async () => {
  const capabilities = JSON.parse(await loadSource("../src-tauri/capabilities/default.json"));
  const names = capabilities.permissions
    .filter((permission) => permission && typeof permission === "object")
    .flatMap((permission) => permission.allow ?? [])
    .map((entry) => entry.name);
  assert.ok(!names.includes("npm-package"), "the WebView cannot launch npm");
  const rust = await loadSource("../src-tauri/src/ai_bridge/client_tools.rs");
  for (const flag of ['"install"', '"--save"', '"--ignore-scripts"', '"--no-audit"', '"--no-fund"', '"--fetch-timeout=30000"', '"--fetch-retries=1"', '"--cache"', '"--prefer-online"']) {
    assert.ok(rust.includes(flag), flag);
  }
  assert.match(rust, /format!\("\{dir\}\/\.npm-cache"\)/);
  assert.match(rust, /fn valid_package_spec/);
  assert.match(rust, /const NPM_TIMEOUT: Duration = Duration::from_secs\(300\)/);
});

test("package installer logs a refused install back into the install log", async () => {
  const packageManager = await loadSource("../src/lib/package-manager.ts");

  assert.match(packageManager, /try\s*\{\s*return await invoke<NpmOutcome>\(command, args\);/);
  assert.match(packageManager, /catch\s*\(\s*error\s*\)\s*\{[\s\S]*?onLog\(`Error:/);
});

test("HTTP proxy and REST sender stream responses through explicit byte caps", async () => {
  const proxy = await loadSource("../src-tauri/src/proxy.rs");
  const rest = await loadSource("../src-tauri/src/rest/commands.rs");
  const cargo = await loadSource("../src-tauri/Cargo.toml");

  assert.match(cargo, /reqwest = \{ version = "0\.12", default-features = false, features = \[[^\]]*"stream"/);
  assert.match(proxy, /const MAX_PROXY_RESPONSE_BYTES:/);
  assert.match(proxy, /const PROXY_TIMEOUT_SECS:/);
  assert.match(proxy, /\.timeout\(std::time::Duration::from_secs\(PROXY_TIMEOUT_SECS\)\)/);
  assert.match(proxy, /read_response_with_cap\(/);
  assert.match(proxy, /response\.chunk\(\)\.await/);
  assert.doesNotMatch(proxy, /response\.bytes\(\)\.await/);

  assert.match(rest, /read_response_with_cap\(/);
  assert.match(rest, /ResponseBytes/);
  assert.match(rest, /response\.chunk\(\)\.await/);
  assert.doesNotMatch(rest, /response\.bytes\(\)\.await/);
});

test("Tauri security config uses a real CSP instead of disabling it", async () => {
  const config = await loadSource("../src-tauri/tauri.conf.json");
  const capabilities = await loadSource("../src-tauri/capabilities/default.json");

  assert.doesNotMatch(config, /"csp":\s*null/);
  assert.match(config, /"csp":\s*"default-src 'self'/);
  assert.match(capabilities, /"args":\s*\[/);
  assert.doesNotMatch(capabilities, /"cmd": "\/bin\/zsh", "args": true/);
});

test("Release CSP is strict and preserves the observe-only broker boundary", async () => {
  const config = JSON.parse(await loadSource("../src-tauri/tauri.conf.json"));
  const observe = await loadSource("../src-tauri/src/broker/observe.rs");
  const commands = await loadSource("../src-tauri/src/broker/commands/mod.rs");
  const csp = evaluateCspPolicy(config.app.security.csp, { mode: "release" });

  assert.equal(csp.status, "pass");
  assert.deepEqual(csp.findings, []);
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.ok(config.plugins.updater.pubkey.length > 0);
  assert.ok(config.plugins.updater.endpoints.every((endpoint) => endpoint.startsWith("https://")));

  // Descriptive stats fields are allowed; creating a live Consumer/Reader or
  // Subscription in the shipped observe path is not.
  assert.doesNotMatch(observe, /\b(?:Consumer|Reader|Subscription)::(?:new|create|subscribe)\b/);
  assert.doesNotMatch(commands, /\b(?:Consumer|Reader|Subscription)::(?:new|create|subscribe)\b/);
});

test("Release CSP keeps the explicit current-origin and IPC allowlist", async () => {
  const config = JSON.parse(await loadSource("../src-tauri/tauri.conf.json"));
  const csp = evaluateCspPolicy(config.app.security.csp, { mode: "release" });

  assert.equal(csp.status, "pass");
  assert.deepEqual(csp.directives["connect-src"], [
    "'self'",
    "ipc:",
    "http://ipc.localhost",
    "https://www.google.com",
    "https://raw.githubusercontent.com",
  ]);
  assert.deepEqual(csp.directives["frame-src"], ["'none'"]);
  for (const directive of ["base-uri", "form-action", "object-src"]) assert.deepEqual(csp.directives[directive], ["'none'"], directive);
});

test("No embedded web pages: the native child webview and its commands are gone", async () => {
  const lib = await loadSource("../src-tauri/src/lib.rs");
  assert.doesNotMatch(lib, /inline_webview/);
  await assert.rejects(loadSource("../src-tauri/src/inline_webview.rs"));
  assert.doesNotMatch(await loadSource("../src/App.tsx"), /inline-webview|InlineWebview/);
});

test("Package install backs off and retries on a lingering ETARGET (publish-race)", async () => {
  const rust = await loadSource("../src-tauri/src/ai_bridge/client_tools.rs");
  // Backoff schedule exists with at least two escalating waits.
  assert.match(rust, /ETARGET_RETRY_DELAYS: \[Duration; 2\] = \[Duration::from_secs\(30\), Duration::from_secs\(60\)\]/);
  // The retry loop must be gated on the stale/ETARGET detector — never an
  // unconditional retry that would loop on real failures (auth, network).
  assert.match(rust, /is_likely_stale_packument\(&log\) && retry < ETARGET_RETRY_DELAYS\.len\(\)/);
  // It must actually wait between retries.
  assert.match(rust, /tokio::time::sleep\(wait\)\.await/);
});
