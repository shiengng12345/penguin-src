// docs/upgrade/ai-session-speed-plan-2026-12-01.md: the MCP `instructions` JSON carries a short `guide` (Phase 0
// proved it safe with a sample; Phase 2 ships packages/mcp/skills/penguin/guide.txt). It stays valid JSON and every
// reader of it keeps working. "Before" is the server built with the guide patched out, here only. Each check below is
// the reader's own, copied from it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildServer, makeSandbox, startMcp } from "../packages/mcp/bench/session-speed/harness.mjs";

// The SDK is a dependency of packages/mcp only (the repo root does not hoist it).
const sdk = new URL("../packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/", import.meta.url);
const { Client } = await import(new URL("index.js", sdk).href);
const { StdioClientTransport } = await import(new URL("stdio.js", sdk).href);

const GUIDE = readFileSync(new URL("../packages/mcp/skills/penguin/guide.txt", import.meta.url), "utf8").trim();
const ANCHOR = "clientConnectedAt: mcpClientConnectedAt, guide: PENGUIN_GUIDE })";
const source = readFileSync(new URL("../packages/mcp/src/index.ts", import.meta.url), "utf8");
const withoutGuide = (text) => text.replace(ANCHOR, "clientConnectedAt: mcpClientConnectedAt })");

const box = makeSandbox();
const env = { PENGUIN_BRIDGE_DIR: box.dir, HOME: box.home };
const plainScript = await buildServer(join(box.dir, "plain"), withoutGuide);
const guideScript = await buildServer(join(box.dir, "guide"));
const initOf = async (script) => {
  const mcp = startMcp(script, env);
  try {
    return await mcp.init();
  } finally {
    mcp.close();
  }
};
const plain = await initOf(plainScript);
const guided = await initOf(guideScript);
const contract = JSON.parse(guided.result.instructions);
const before = JSON.parse(plain.result.instructions);

test.after(() => box.cleanup());

test("the shipped guide is exactly the extra field, and instructions stay a JSON string", () => {
  assert.equal(source.split(ANCHOR).length, 2, "index.ts builds instructions in one place");
  assert.equal(typeof guided.result.instructions, "string");
  assert.equal(contract.guide, GUIDE);
  const { guide, ...rest } = contract;
  assert.deepEqual(Object.keys(rest), Object.keys(before), "the existing keys, in their order");
  for (const key of ["contractVersion", "schemaVersion", "capabilityHash", "modelHash"]) assert.equal(rest[key], before[key], key);
  for (const key of ["sessionId", "clientConnectedAt"]) assert.equal(typeof rest[key], typeof before[key], key);
  assert.ok(guided.result.instructions.length - plain.result.instructions.length === `,"guide":${JSON.stringify(guide)}`.length);
});

test("Claude Code shows the model the first 4,096 characters: the whole instructions fit", () => {
  assert.ok(guided.result.instructions.length <= 4096, `${guided.result.instructions.length} characters`);
  assert.ok(GUIDE.length > 100, "the guide is real text");
});

test("scripts/knowledge-release-bundle-gate.mjs:150-168 and knowledge-mcp-parity-test.mjs:338-343 accept it", () => {
  const raw = guided.result.instructions;
  assert.equal(typeof raw, "string", "MCP initialize must expose contract instructions");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.capabilityHash, before.capabilityHash);
  assert.equal(parsed.schemaVersion, 18);
  assert.equal(parsed.modelHash, before.modelHash);
  assert.ok(Boolean(guided.result.serverInfo) && parsed.contractVersion === "2" && parsed.schemaVersion === 18);
});

test("scripts/knowledge-install-upgrade-test.mjs:153 and knowledge-round13-blackbox.mjs:202 accept it", () => {
  assert.equal(JSON.parse(guided.result.instructions).capabilityHash, before.capabilityHash);
  assert.equal(JSON.parse(guided?.result?.instructions ?? "null")?.schemaVersion, 18);
});

test("the app's parse_mcp_contract (src-tauri/src/runtime/knowledge_runtime.rs:660-712) accepts it", () => {
  // Line for line: the first line with result.instructions, parsed as JSON; hash, schema (number or numeric string)
  // and model hash, from a server named penguin-mcp. Unknown keys are ignored (serde_json::Value).
  const parse = (stdout) => {
    for (const line of stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      const result = value.result;
      if (!result || typeof result.instructions !== "string") continue;
      const c = JSON.parse(result.instructions);
      const hash = typeof c.capabilityHash === "string" ? c.capabilityHash : "";
      const schema = Number.isInteger(c.schemaVersion) ? c.schemaVersion : Number.parseInt(String(c.schemaVersion), 10);
      const modelHash = typeof c.modelHash === "string" ? c.modelHash : "";
      if (Number.isNaN(schema)) throw new Error("RUNTIME_VERIFY_FAILED: schemaVersion is invalid");
      if (result.serverInfo?.name === "penguin-mcp" && hash && modelHash) return [hash, schema, modelHash];
    }
    throw new Error("RUNTIME_VERIFY_FAILED: MCP health handshake had no Penguin contract");
  };
  assert.deepEqual(parse(`${JSON.stringify(guided)}\n`), parse(`${JSON.stringify(plain)}\n`));
});

// Codex CLI's client is Rust (rmcp) and is not run here; its initialize result also types instructions as a string.
test("the official TypeScript MCP SDK client initializes and reads the instructions", async () => {
  const client = new Client({ name: "guide-check", version: "1.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [guideScript], env: { ...process.env, ...env }, stderr: "ignore" });
  await client.connect(transport);
  try {
    assert.equal(JSON.parse(client.getInstructions()).guide, GUIDE);
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0);
  } finally {
    await client.close();
  }
});
