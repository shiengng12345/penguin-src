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
  assert.equal(rest.capabilityHash, before.capabilityHash, "capabilityHash");
  for (const key of ["sessionId", "clientConnectedAt"]) assert.equal(typeof rest[key], typeof before[key], key);
  assert.ok(guided.result.instructions.length - plain.result.instructions.length === `,"guide":${JSON.stringify(guide)}`.length);
});

test("Claude Code shows the model the first 4,096 characters: the whole instructions fit", () => {
  assert.ok(guided.result.instructions.length <= 4096, `${guided.result.instructions.length} characters`);
  assert.ok(GUIDE.length > 100, "the guide is real text");
});

test("the app's parse_mcp_capability_hash (src-tauri/src/runtime/penguin_runtime.rs) accepts it", () => {
  // Line for line: the first line with result.instructions, parsed as JSON; a 64-hex capabilityHash from a server
  // named penguin-mcp. Unknown keys are ignored (serde_json::Value).
  const parse = (stdout) => {
    for (const line of stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      const result = value.result;
      if (!result || typeof result.instructions !== "string") continue;
      const c = JSON.parse(result.instructions);
      const hash = typeof c.capabilityHash === "string" ? c.capabilityHash : "";
      if (result.serverInfo?.name === "penguin-mcp" && /^[0-9a-f]{64}$/.test(hash)) return hash;
    }
    throw new Error("RUNTIME_VERIFY_FAILED: MCP health handshake had no Penguin capability hash");
  };
  assert.equal(parse(`${JSON.stringify(guided)}\n`), parse(`${JSON.stringify(plain)}\n`));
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
