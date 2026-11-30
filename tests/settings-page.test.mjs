import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// Settings is a full page now (src/workbench/settings). These lock the contracts the old dialog carried.
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const GENERAL = "../src/workbench/settings/sections/GeneralSections.tsx";

test("MCP setup shows Codex, Claude Code and the JSON config for Claude Desktop / Cursor", async () => {
  const source = await read(GENERAL);
  assert.match(source, /codex mcp add penguin -- \$\{launcher\}/);
  assert.match(source, /claude mcp add --scope user penguin \$\{launcher\}/);
  assert.match(source, /mcpServers: \{ penguin: \{ command: launcher, args: \[\] \} \}/);
});

test("MCP state is one sentence, client-neutral, and the one-click setup notes a restart only when it wrote config", async () => {
  const source = await read(GENERAL);
  const strings = (await read("../src/workbench/lib/i18n/en.ts")) + (await read("../src/workbench/lib/i18n/zh.ts"));
  const viewSource = await read("../src/components/settings/mcp-status.ts");
  assert.match(source, /setPendingReload\(result\.wroteConfig\)/);
  assert.match(source, /invoke<\{ wroteConfig: boolean; failedClients: string\[\] \}>\('mcp_install_to_local_clients'\)/);
  // A tool whose config Penguin could not write is named, even when the others were set up.
  assert.match(source, /if \(result\.failedClients\.length > 0\) setInstallError\(result\.failedClients\.join\('\\n'\)\)/);
  // All three local clients are checked, Claude Code included.
  assert.match(source, /claude_code_configured: boolean/);
  assert.match(source, /status\.claude_desktop_configured, status\.claude_code_configured, status\.codex_configured/);
  // Words: partial, ready, restart; never the old Claude-Desktop-only labels.
  assert.match(strings, /"settingsPage\.ai\.partial"/);
  assert.match(strings, /"settingsPage\.ai\.restart"/);
  assert.doesNotMatch(strings, /MCP Ready|Add to Claude Desktop|Restart Claude Desktop/);
  assert.match(viewSource, /Runtime Outdated — Restart Required/);
  assert.match(viewSource, /Server Check Failed/);
});

test("MCP setup reads the status again after a failed install", async () => {
  const source = await read(GENERAL);
  const start = source.indexOf("  const install = async");
  const handler = source.slice(start, source.indexOf("  const { sentence, tone }", start));
  assert.match(handler, /catch \(failure\) \{ setInstallError\(failure\) \}/);
  assert.match(handler, /void refresh\(\)/);
});

test("MCP status checks server runtime health, not only client config presence", async () => {
  const source = await read(GENERAL);
  const backendSource = await read("../src-tauri/src/mcp.rs");
  const libSource = await read("../src-tauri/src/lib.rs");
  assert.match(backendSource, /struct McpServerHealth/);
  assert.match(backendSource, /fn mcp_server_health/);
  assert.match(backendSource, /fn check_mcp_server_runtime/);
  assert.match(backendSource, /"method":"initialize"/);
  assert.match(libSource, /mcp_server_health,/);
  assert.doesNotMatch(backendSource, /server_healthy:\s*bool/);
  // The slow probe is its own call, fired without blocking the page.
  assert.match(source, /invoke<McpHealthSnapshot & \{ error: string \| null \}>\('mcp_server_health'\)/);
  assert.match(source, /useEffect\(\(\) => \{ void refresh\(\) \}, \[refresh\]\)/);
  // Runtime outdated and a failed initialize are problems, said in one sentence with folded, redacted details.
  assert.match(source, /if \(view\.runtimeOutdated\) return \{ sentence: s\('ai\.outdated'\), tone: 'problem' \}/);
  assert.match(source, /<ErrorNote sentence=\{sentence\} error=\{healthError \?\? undefined\}/);
});

test("MCP backend exposes only the dual-client install command", async () => {
  const libSource = await read("../src-tauri/src/lib.rs");
  const mcpSource = await read("../src-tauri/src/mcp.rs");
  assert.match(mcpSource, /fn mcp_install_to_local_clients/);
  assert.match(libSource, /mcp_install_to_local_clients,/);
  assert.doesNotMatch(mcpSource, /fn mcp_install_to_claude_desktop/);
  assert.doesNotMatch(libSource, /mcp_install_to_claude_desktop,/);
});

test("clear cache refreshes package state without reloading the app", async () => {
  const appSource = await read("../src/App.tsx");
  const storeSource = await read("../src/lib/store.ts");
  const storeTypesSource = await read("../src/lib/store-types.ts");
  const source = await read(GENERAL);
  const start = source.indexOf("  const clear = async");
  const handler = source.slice(start, source.indexOf("  return (", start));
  assert.match(storeTypesSource, /resetPackageTabs: \(\) => void/);
  assert.match(storeSource, /resetPackageTabs: \(\) => \{/);
  assert.match(storeSource, /const fresh = createTab\(\)/);
  assert.doesNotMatch(appSource, /SettingsDialog/);
  assert.match(handler, /await invoke<string>\('clear_all_packages'\)/);
  assert.match(handler, /state\.resetPackageTabs\(\)/);
  assert.doesNotMatch(handler, /window\.location\.reload/);
});

test("environments are managed in Settings › 站点与环境, and the Client links there", async () => {
  const route = await read("../src/workbench/client/clientSettingsRoute.ts");
  const page = await read("../src/workbench/settings/SettingsPage.tsx");
  assert.match(route, /'#settings\/sites'/);
  assert.match(page, /\['sites', 'nav\.sites', \w+\]/);
});

test("default header tabs cover the gRPC family only (REST headers are per collection)", async () => {
  const source = await read(GENERAL);
  const tabs = source.slice(source.indexOf("const PROTOCOLS"), source.indexOf("const CLIENT_HISTORY_SIZES"));
  assert.match(tabs, /id: 'grpc-web'/);
  assert.match(tabs, /id: 'grpc'/);
  assert.match(tabs, /id: 'sdk'/);
  assert.doesNotMatch(tabs, /id: 'rest'/);
});
