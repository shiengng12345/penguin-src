import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const HEALTH_HASH = "c".repeat(64);

/** scripts/knowledge-mcp-session-diagnostic.mjs against a stand-in server whose knowledge_capabilities answers `reply`. */
function diagnose(reply) {
  const dir = mkdtempSync(join(tmpdir(), "penguin-session-diagnostic-"));
  try {
    const server = join(dir, "server.mjs");
    writeFileSync(server, `import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const name = request.params?.name;
  const result = request.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "penguin-mcp", version: "test" } }
    : request.method === "tools/list" ? { tools: [{ name: "mcp_health" }] }
    : name === "mcp_health" ? { content: [], structuredContent: { status: "ok", serverGeneration: { runningBuildId: "build-1", availableBuildId: "build-1" }, contract: { capabilityHash: "${HEALTH_HASH}" } } }
    : ${JSON.stringify(reply)};
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
});
`);
    const command = join(dir, "penguin-mcp");
    writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`);
    chmodSync(command, 0o755);
    const report = join(dir, "report.md");
    const run = spawnSync(process.execPath, [join(root, "scripts/knowledge-mcp-session-diagnostic.mjs")], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, PENGUIN_MCP_COMMAND: command, PENGUIN_MCP_DIAGNOSTIC_REPORT: report, PENGUIN_MCP_DIAGNOSTIC_TIMEOUT_MS: "5000" },
    });
    return { status: run.status, record: JSON.parse(run.stdout), report: readFileSync(report, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const refusal = (error) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }], structuredContent: { error } });

test("session diagnostic skips the capability check, with a clear line, while the server has code knowledge turned off", () => {
  // The real server's refusal while CODE_KNOWLEDGE_TOOLS_ENABLED is false (pinned in tests/knowledge-mcp-tools.test.mjs).
  const off = diagnose(refusal({ code: "CODE_KNOWLEDGE_OFF", message: "代码知识库已关闭 / The code knowledge base is turned off", retryable: false }));
  assert.equal(off.status, 0, JSON.stringify(off.record));
  assert.equal(off.record.failureClass, "NONE");
  assert.match(off.record.knowledge_capabilities.skipped, /code knowledge is turned off for AI clients \(CODE_KNOWLEDGE_OFF\)/);
  assert.equal(off.record.capabilityHash, HEALTH_HASH, "the contract hash still comes from mcp_health");
  assert.match(off.report, new RegExp(`capabilityHash: \`${HEALTH_HASH}\``));
});

test("session diagnostic negotiates capabilities as before with code knowledge on, and fails any other capability error", () => {
  const on = diagnose({ content: [], structuredContent: { capabilityHash: "d".repeat(64) } });
  assert.equal(on.status, 0, JSON.stringify(on.record));
  assert.equal(on.record.failureClass, "NONE");
  assert.equal(on.record.capabilityHash, "d".repeat(64));
  assert.equal(on.record.knowledge_capabilities.skipped, undefined);
  const failed = diagnose(refusal({ code: "INTERNAL", message: "boom", retryable: false }));
  assert.equal(failed.status, 1, JSON.stringify(failed.record));
  assert.equal(failed.record.failureClass, "CAPABILITY_NEGOTIATION_FAILED");
});
