#!/usr/bin/env node
// Release gate: no trace of the retired code-index feature may ship. Scans, on request,
//   --source <dir>   every text file of a source tree (default: this repo when no other target is given)
//   --bundle <path>  every file of a built app bundle; binaries are read as their printable strings
//   --dist <dir>     the built web assets (they are embedded compressed in the app binary, so scan them as built)
//   --mcp <entry>    the MCP server's initialize instructions and tools/list, run over stdio with a temporary HOME
// Exit 0: clean. Exit 1: markers found (each printed as target:file:line: text). Exit 2: bad usage or a target failed.
// The allowlist (scripts/no-kb-markers-allow.json) names each exception with its reason.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
// "acknowledge" is not a marker: the lookbehind keeps it out.
export const MARKERS = /(?<![a-z])knowledge|知识库|代码知识|penguin-kb|(?<![a-z0-9_])kb_/i;
// Names that must not be spelled out even here: matched as a whole word (letters only, any case) by its sha256.
export const HIDDEN_WORDS = new Map([[5, new Set(["456f45fddc2e725c2948d03317e2262c2ec8e86745af28dc7b2221987b858b50"])]]);
const sha256 = (word) => createHash("sha256").update(word).digest("hex");

/** The first hidden word in a line, or null. Only words of a hidden word's length are hashed. */
export function findHiddenWord(line, hidden = HIDDEN_WORDS) {
  for (const word of line.toLowerCase().match(/[a-z]+/g) ?? []) {
    if (hidden.get(word.length)?.has(sha256(word))) return word;
  }
  return null;
}
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".cache", "coverage", "test-results", "playwright-report"]);
// Built runtime folders are generated from the source the scan already covers; --bundle scans what ships.
const SKIP_PATHS = ["packages/cli/bundle", "packages/mcp/bundle", "src-tauri/gen"];

export function loadAllowlist(file = join(here, "no-kb-markers-allow.json")) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  // A literal is also allowed JSON-escaped, as it appears in a source map's sourcesContent.
  const literals = raw.literals.flatMap((l) => [l.text, JSON.stringify(l.text).slice(1, -1)]);
  return { paths: raw.paths.map((p) => p.path), literals: [...new Set(literals)], files: new Set((raw.files ?? []).map((f) => f.sha256)) };
}

/** The marker hits of one text, after removing each allowed literal. */
export function findMarkers(text, allow) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    for (const literal of allow.literals) line = line.split(literal).join(" ");
    const match = MARKERS.exec(line)?.[0] ?? findHiddenWord(line);
    if (match) hits.push({ line: i + 1, text: lines[i].trim().slice(0, 200), match });
  }
  return hits;
}

/** Printable runs of at least 4 bytes, as `strings` does, one per line (UTF-8 runs kept whole). */
export function printableStrings(buffer) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= buffer.length; i++) {
    const b = i < buffer.length ? buffer[i] : 0;
    const printable = (b >= 0x20 && b < 0x7f) || b === 0x09 || b >= 0x80;
    if (printable && start < 0) start = i;
    if (!printable && start >= 0) {
      if (i - start >= 4) out.push(buffer.subarray(start, i).toString("utf8"));
      start = -1;
    }
  }
  return out.join("\n");
}

const isBinary = (buffer) => buffer.subarray(0, 8192).includes(0);

function* walk(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(root, path).split(sep).join("/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_PATHS.includes(rel)) continue;
      yield* walk(root, path);
    } else if (entry.isFile()) yield { path, rel };
  }
}

export function scanSource(root, allow) {
  const findings = [];
  for (const { path, rel } of walk(root)) {
    if (allow.paths.some((p) => rel === p || (p.endsWith("/") && rel.startsWith(p)))) continue;
    const buffer = readFileSync(path);
    if (isBinary(buffer)) continue; // images, fonts and archives in the source tree carry no text
    for (const hit of findMarkers(buffer.toString("utf8"), allow)) findings.push({ file: rel, ...hit });
  }
  return findings;
}

/** Every file of a built bundle; a binary is read as its printable strings. No path is exempt: only a file whose exact
 * bytes the allowlist pins by sha256 (an upstream binary shipped unchanged) is skipped. */
export function scanBundle(root, allow) {
  const findings = [];
  const files = lstatSync(root).isDirectory() ? walkAll(root) : [{ path: root, rel: root.split(sep).pop() }];
  for (const { path, rel } of files) {
    const buffer = readFileSync(path);
    if (allow.files?.has(createHash("sha256").update(buffer).digest("hex"))) continue;
    const text = isBinary(buffer) ? printableStrings(buffer) : buffer.toString("utf8");
    for (const hit of findMarkers(text, allow)) findings.push({ file: rel, ...hit, ...(isBinary(buffer) ? { line: undefined } : {}) });
  }
  return findings;
}

function walkAll(root, dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkAll(root, path, out);
    else if (entry.isFile()) out.push({ path, rel: relative(root, path).split(sep).join("/") });
  }
  return out;
}

/** initialize + tools/list of the MCP server, with a temporary HOME and no Penguin app behind it. */
export async function mcpSurface(entry, node = process.execPath) {
  const home = mkdtempSync(join(tmpdir(), "pg-marker-scan-"));
  try {
    const child = spawn(node, [entry], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PENGUIN_BRIDGE_DIR: join(home, "bridge") }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitFor = (id) => new Promise((resolveWait, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP answered no id ${id} in 20 s`)), 20_000);
      const poll = () => {
        const line = out.split("\n").find((l) => { try { return JSON.parse(l).id === id; } catch { return false; } });
        if (line) { clearTimeout(timer); resolveWait(JSON.parse(line)); } else if (child.exitCode !== null) { clearTimeout(timer); reject(new Error(`MCP exited ${child.exitCode}`)); } else setTimeout(poll, 20);
      };
      poll();
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "marker-scan", version: "1" } } });
    const init = await waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const list = await waitFor(2);
    child.kill();
    if (!Array.isArray(list.result?.tools)) throw new Error(`tools/list failed: ${JSON.stringify(list).slice(0, 300)}`);
    return { instructions: init.result?.instructions ?? "", tools: list.result.tools };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function scanMcpSurface(surface, allow) {
  const text = [surface.instructions, ...surface.tools.map((t) => JSON.stringify(t))].join("\n");
  return findMarkers(text, allow).map((hit) => ({ file: hit.line === 1 ? "initialize.instructions" : `tools/list:${surface.tools[hit.line - 2]?.name}`, ...hit, line: undefined }));
}

async function main(argv) {
  const targets = [];
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!["--source", "--bundle", "--dist", "--mcp"].includes(flag) || !value) {
      console.error("usage: check-no-kb-markers.mjs [--source <dir>] [--bundle <app or dir>] [--dist <dir>] [--mcp <server entry .js>] ...");
      return 2;
    }
    targets.push([flag.slice(2), resolve(value)]);
  }
  if (!targets.length) targets.push(["source", resolve(here, "..")]);
  const allow = loadAllowlist();
  let found = 0;
  for (const [kind, path] of targets) {
    if (!existsSync(path)) { console.error(`${kind} ${path}: does not exist`); return 2; }
    let findings;
    let scanned = "";
    if (kind === "source") findings = scanSource(path, allow);
    else if (kind === "bundle" || kind === "dist") findings = scanBundle(path, allow);
    else {
      const surface = await mcpSurface(path);
      scanned = ` (${surface.tools.length} tools listed)`;
      findings = scanMcpSurface(surface, allow);
    }
    for (const f of findings) console.log(`${kind}:${f.file}${f.line ? `:${f.line}` : ""}: [${f.match}] ${f.text}`);
    console.log(`${kind} ${path}${scanned}: ${findings.length ? `${findings.length} marker(s)` : "clean"}`);
    found += findings.length;
  }
  return found ? 1 : 0;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(String(error?.stack ?? error)); process.exitCode = 2; });
}
