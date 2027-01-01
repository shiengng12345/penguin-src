#!/usr/bin/env node
// The MCP command each AI CLI launches in the live replay: starts the built Penguin MCP server with an env built from
// scratch (only the sandbox HOME and the fake app's bridge dir, nothing inherited, so the real app's ~/.penguin bridge is
// unreachable) and logs every tools/call and its answer, as seen on the wire, to a JSONL file.
//   node tap.mjs <server.js> <log.jsonl> <bridgeDir> <sandboxHome>
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const [server, log, bridgeDir, home] = process.argv.slice(2);
const write = (entry) => appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const env = { HOME: home, PENGUIN_BRIDGE_DIR: bridgeDir, TMPDIR: bridgeDir, LANG: "en_US.UTF-8" };
write({ t: "env", env });

const child = spawn(process.execPath, [server], { env, stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();

/** Splits NDJSON chunks into messages; the bytes themselves pass through untouched. */
function lines(onMessage) {
  const decoder = new StringDecoder("utf8"); // a chunk may end inside a multi-byte character
  let buffer = "";
  return (chunk) => {
    buffer += decoder.write(chunk);
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try { onMessage(JSON.parse(line)); } catch { /* not JSON: nothing to log */ }
    }
  };
}

process.stdin.on("data", lines((m) => {
  if (m.method === "tools/call") { pending.set(m.id, m.params?.name); write({ t: "call", id: m.id, name: m.params?.name, args: m.params?.arguments }); }
  if (m.method === "tools/list") pending.set(m.id, "tools/list");
}));
child.stdout.on("data", lines((m) => {
  const name = pending.get(m.id);
  if (!name) return;
  pending.delete(m.id);
  const bytes = Buffer.byteLength(JSON.stringify(m.result ?? m.error ?? null));
  write(name === "tools/list" ? { t: "list", tools: m.result?.tools?.length, bytes } : { t: "result", id: m.id, name, isError: m.result?.isError === true || Boolean(m.error), bytes });
}));
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
process.stdin.on("end", () => child.stdin.end());
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
child.on("exit", (code) => process.exit(code ?? 0));
