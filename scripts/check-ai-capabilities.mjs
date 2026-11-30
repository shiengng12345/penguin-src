#!/usr/bin/env node
// AI capability coverage: every UI capability ships with its MCP tool, its AI-permission row and tests.
// Fails when any of these is missing:
//   1. the bridge manifest (packages/mcp/src/bridge-manifest.json, generated from the Rust registry) is current
//      in shape: every capability has a tool, every tool a known capability;
//   2. every tool's UI command is a registered Tauri command (UI and MCP call the same Rust function), and no
//      tool reaches a command that changes what the AI may do;
//   3. the MCP server lists every tool (bridgeToolDefs) or routes to it by name, with no clash with a local tool;
//   4. every capability has its row label in Settings › AI permissions (aiBridge.cap.<id> in src/workbench/lib/i18n/en.ts and zh.ts);
//   5. every tool is named in at least one test besides the generic Rust coverage test, which must exist, and has a
//      behaviour-contract fixture (or a reasoned skip) in src-tauri/src/ai_bridge/contract_tests.rs;
//   6. every Tauri command is a tool's UI command or listed in scripts/ai-capability-exemptions.json;
//   7. every tool the MCP process serves itself is read-only by design (LOCAL_READ_ONLY_TOOLS) or only shapes a
//      request the app runs (BRIDGE_ROUTED_LOCAL_TOOLS), and the MCP process has no call or credential path of its own;
//   8. every key the UI persists through the generic app storage (db_set_app_value, setPersistedValue, appStorage...)
//      is mapped to the tools that read or change it (and the Rust bridge names it) or exempted with a reason; a write
//      whose key the check cannot work out is listed with a reason too. A user setting can no longer slip past 6.
//   9. every input property of every tool (top level, nested object properties, array items) has a description of
//      at least 8 characters, and every tool has a tier (0 index, 1 entry, 2 read, 3 write) and access (read / write)
//      from src-tauri/src/ai_bridge/catalog.rs, which tools/list orders by.
// `--strict` also fails while any command is still listed as pending.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), "utf8");
const strict = process.argv.includes("--strict");
const problems = [];
const fail = (message) => problems.push(message);

const manifest = JSON.parse(read("packages/mcp/src/bridge-manifest.json"));
const exemptions = JSON.parse(read("scripts/ai-capability-exemptions.json"));
const libRs = read("src-tauri/src/lib.rs");
const mcpIndex = read("packages/mcp/src/index.ts");
const catalogs = [read("src/workbench/lib/i18n/en.ts"), read("src/workbench/lib/i18n/zh.ts")];

// 1. Manifest shape.
if (manifest.version !== 1) fail("bridge-manifest.json: unknown version");
const capabilityIds = new Set(manifest.capabilities.map((c) => c.id));
for (const capability of manifest.capabilities) {
  if (!["deny", "ask", "allow"].includes(capability.default)) fail(`${capability.id}: default permission ${capability.default} is not deny/ask/allow`);
  if (!manifest.tools.some((t) => t.capability === capability.id)) fail(`${capability.id}: no MCP tool`);
}
for (const tool of manifest.tools) {
  if (!capabilityIds.has(tool.capability)) fail(`${tool.name}: capability ${tool.capability} is not in the manifest`);
  if (tool.inputSchema?.type !== "object") fail(`${tool.name}: input schema must be an object schema`);
  if (!tool.description || tool.description.length < 20) fail(`${tool.name}: needs a real description`);
}

// 9. An agent can tell what each argument is, and where to start.
function undescribed(schema, at, out = []) {
  for (const [key, sub] of Object.entries(schema?.properties ?? {})) {
    if (typeof sub.description !== "string" || sub.description.trim().length < 8) out.push(`${at}.${key}`);
    undescribed(sub, `${at}.${key}`, out);
    if (sub.items && typeof sub.items === "object") undescribed(sub.items, `${at}.${key}[]`, out);
  }
  if (schema?.additionalProperties && typeof schema.additionalProperties === "object") undescribed(schema.additionalProperties, `${at}{}`, out);
  return out;
}
for (const tool of manifest.tools) {
  for (const path of undescribed(tool.inputSchema, tool.name)) fail(`${path}: input property needs a description of at least 8 characters`);
  if (![0, 1, 2, 3].includes(tool.tier)) fail(`${tool.name}: tier ${tool.tier} is not 0-3 (src-tauri/src/ai_bridge/catalog.rs)`);
  if (!["read", "write"].includes(tool.access)) fail(`${tool.name}: access ${tool.access} is not read / write`);
  if (tool.tier === 1 && tool.access !== "read") fail(`${tool.name}: an entry tool (tier 1) must only read`);
}
if (manifest.tools.filter((t) => t.tier === 0).map((t) => t.name).join() !== "penguin_tools") fail("penguin_tools must be the one tier-0 tool (the index)");
for (const module of new Set(manifest.capabilities.map((c) => c.module))) {
  if (!manifest.modules?.some((m) => m.module === module && m.purpose && m.environment)) fail(`module ${module}: no purpose / environment in catalog::MODULES`);
}

// 2. The same Rust command layer.
const handler = libRs.slice(libRs.indexOf("generate_handler!["), libRs.indexOf("])", libRs.indexOf("generate_handler![")));
const commands = handler
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.endsWith(",") && !line.startsWith("//") && !line.startsWith("#"))
  .map((line) => line.slice(0, -1).split("::").pop());
const commandSet = new Set(commands);
for (const tool of manifest.tools) {
  if (!commandSet.has(tool.uiCommand)) fail(`${tool.name}: UI command ${tool.uiCommand} is not a registered Tauri command`);
  if (manifest.aiForbiddenCommands.includes(tool.uiCommand)) fail(`${tool.name}: reaches ${tool.uiCommand}, which only the owner may use`);
}
for (const forbidden of manifest.aiForbiddenCommands) {
  if (!commandSet.has(forbidden)) fail(`aiForbiddenCommands: ${forbidden} is not a registered Tauri command`);
}

// 3. The MCP server exposes every tool.
if (!mcpIndex.includes("...bridgeToolDefs()")) fail("packages/mcp/src/index.ts does not list the bridged tools (bridgeToolDefs)");
if (!mcpIndex.includes("listedBridgeTool(name)")) fail("packages/mcp/src/index.ts does not forward bridged tools (listedBridgeTool)");
const localToolNames = new Set([...mcpIndex.matchAll(/^\s+name: "([a-z0-9_]+)",$/gm)].map((m) => m[1]));
for (const tool of manifest.tools) {
  if (tool.mcpName === tool.name) {
    if (localToolNames.has(tool.name)) fail(`${tool.name}: also defined locally in packages/mcp/src/index.ts`);
  } else {
    if (!localToolNames.has(tool.mcpName)) fail(`${tool.name}: reached through MCP tool ${tool.mcpName}, which does not exist`);
    if (!mcpIndex.includes(`bridgeTool("${tool.name}")`)) fail(`${tool.name}: ${tool.mcpName} never routes to it`);
  }
}

// 4. A row in Settings › AI permissions.
for (const id of capabilityIds) {
  if (!catalogs.every((catalog) => catalog.includes(`"aiBridge.cap.${id}":`))) fail(`${id}: no row label aiBridge.cap.${id} in src/workbench/lib/i18n/en.ts and zh.ts`);
}

// 5. Tests.
function files(dir, match, out = []) {
  for (const name of readdirSync(join(root, dir))) {
    if (name === "node_modules" || name === "target" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) files(path, match, out);
    else if (match(path)) out.push(path);
  }
  return out;
}
const testFiles = [
  ...files("src-tauri/src", (p) => /(^|\/)tests?\.rs$|_tests\.rs$/.test(p)),
  ...files("src-tauri/tests", (p) => p.endsWith(".rs")),
  ...files("tests", (p) => p.endsWith(".test.mjs")),
  ...files("src", (p) => /\.test\.tsx?$/.test(p)),
];
const testText = testFiles.map((path) => ({ path, text: read(path) }));
const generic = testText.find((t) => t.path === "src-tauri/src/ai_bridge/tests.rs");
if (!generic || !generic.text.includes("fn every_tool_refuses_under_deny_and_checks_arguments")) {
  fail("the generic Rust test every_tool_refuses_under_deny_and_checks_arguments is missing");
}
for (const tool of manifest.tools) {
  const named = testText.filter((t) => t.text.includes(`"${tool.name}"`) || t.text.includes(`'${tool.name}'`));
  if (named.length === 0) fail(`${tool.name}: no test names it (allow path); add one next to its handler`);
}
// 5b. The behaviour contract (src-tauri/src/ai_bridge/contract_tests.rs) runs every tool through the real dispatch
// against fakes; its own Rust test fails a tool without a fixture, and this check says so without building Rust.
const contract = read("src-tauri/src/ai_bridge/contract_tests.rs");
if (!contract.includes("fn every_tool_keeps_its_contract") || !contract.includes("fn every_tool_has_a_contract")) fail("the Rust behaviour contract (ai_bridge/contract_tests.rs) is missing");
for (const tool of manifest.tools) {
  if (!contract.includes(`("${tool.name}",`)) fail(`${tool.name}: no behaviour-contract fixture (CONTRACTS) or reasoned skip (ALLOW_SKIPPED) in src-tauri/src/ai_bridge/contract_tests.rs`);
}

// 6. Every command accounted for.
const pending = [];
for (const command of commands) {
  const isTool = manifest.tools.some((t) => t.uiCommand === command);
  if (isTool) continue;
  if (exemptions.uiOnly[command]) continue;
  if (exemptions.pending[command]) {
    pending.push(command);
    continue;
  }
  fail(`${command}: a Tauri command with no MCP tool; add the tool (ai_bridge::register_tool) or list it in scripts/ai-capability-exemptions.json with a reason`);
}
for (const listed of [...Object.keys(exemptions.uiOnly), ...Object.keys(exemptions.pending)]) {
  if (!commandSet.has(listed)) fail(`ai-capability-exemptions.json: ${listed} is not a registered Tauri command any more; remove it`);
  if (manifest.tools.some((t) => t.uiCommand === listed)) fail(`ai-capability-exemptions.json: ${listed} has a tool now; remove it from the exemptions`);
}

// 7. No MCP tool outside the app's permission table.
const listOf = (name) => {
  const match = mcpIndex.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`));
  if (!match) fail(`packages/mcp/src/index.ts: ${name} is missing`);
  return new Set([...(match?.[1] ?? "").matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));
};
const localReadOnly = listOf("LOCAL_READ_ONLY_TOOLS");
const bridgeRouted = listOf("BRIDGE_ROUTED_LOCAL_TOOLS");
for (const name of localToolNames) {
  if (!localReadOnly.has(name) && !bridgeRouted.has(name)) fail(`${name}: an MCP tool served outside the app's AI permissions; bridge it or (read-only by design) list it in LOCAL_READ_ONLY_TOOLS`);
}
for (const name of [...localReadOnly, ...bridgeRouted]) {
  if (!localToolNames.has(name)) fail(`${name}: listed in packages/mcp/src/index.ts but not defined there; remove it from the list`);
}
for (const forbidden of ["invokeRpc", "nodeSidecarRunner", "readDefaultHeaders", "findEnvironment", "buildDefaultHeaders", "readAppValues"]) {
  if (new RegExp(`\\b${forbidden}\\b`).test(mcpIndex)) fail(`packages/mcp/src/index.ts uses ${forbidden}: calls and app data go through the app (bridge)`);
}

// 8. Every persisted app-storage key accounted for.
const appValues = exemptions.appValues ?? {};
const WRITERS = /\b(setPersistedValue|setPersistedValueConfirmed|deletePersistedValue|setAppValueInDatabase|deleteAppValueFromDatabase|appStorage)\(/g;
// The generic layers themselves: their `key` parameter is whatever their callers pass, and the callers are scanned.
const GENERIC = new Set(appValues.genericLayers ? Object.keys(appValues.genericLayers) : []);
const sourceFiles = files("src", (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.startsWith("src/test/"));
const sources = new Map(sourceFiles.map((path) => [path, read(path)]));

/** The first argument of the call whose `(` is at `open` (balanced brackets, strings skipped). */
function firstArgument(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i).trim();
    } else if (ch === "," && depth === 1) return text.slice(open + 1, i).trim();
  }
  return "";
}

/** `const NAME = <expr>` in `text`: the expression's text, or null. */
function constantIn(text, name) {
  const at = text.search(new RegExp(`\\bconst ${name}\\s*(?::[^=]+)?=\\s*`));
  if (at < 0) return null;
  const start = text.indexOf("=", at) + 1;
  const rest = text.slice(start).trimStart();
  if (rest[0] === "{" || rest[0] === "[") return balanced(rest).replace(/\/\/[^\n]*/g, "");
  return rest.slice(0, rest.search(/;|\n/)).trim();
}

function balanced(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ("([{".includes(text[i])) depth += 1;
    else if (")]}".includes(text[i]) && --depth === 0) return text.slice(0, i + 1);
  }
  return text;
}

/** NAME's definition: this file first, else (a CONSTANT_NAME, imported) the one file that defines it. */
function definition(file, name) {
  const here = constantIn(sources.get(file) ?? "", name);
  if (here !== null) return { file, expr: here };
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return null;
  const found = [...sources].map(([path, text]) => ({ file: path, expr: constantIn(text, name) })).filter((d) => d.expr !== null);
  return found.length === 1 ? found[0] : null;
}

/** The keys an expression can be, or null when the check cannot tell. */
function keysOf(file, expr, depth = 0) {
  expr = expr.replace(/\s+as\s+(const|[A-Za-z_][\w<>]*)$/, "").trim();
  if (depth > 6) return null;
  const literal = expr.match(/^(["'])([^"'`$]*)\1$/) ?? expr.match(/^`([^`$]*)`$/);
  if (literal) return [literal[2] ?? literal[1]];
  if (expr.startsWith("[")) {
    const items = expr.slice(1, -1).split(",").map((one) => one.trim()).filter(Boolean);
    const all = items.map((one) => keysOf(file, one, depth + 1));
    return all.every(Boolean) ? all.flat() : null;
  }
  const member = expr.match(/^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*)|\[[^\]]+\])?$/);
  if (!member) return null;
  const found = definition(file, member[1]);
  if (!found) return null;
  if (!expr.includes(".") && !expr.includes("[")) return keysOf(found.file, found.expr, depth + 1);
  if (!found.expr.startsWith("{")) return null;
  const entries = [...found.expr.matchAll(/(?:^|[,{\s])(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\s*:\s*(["'])([^"']+)\4/g)].map((m) => [m[1] ?? m[2] ?? m[3], m[5]]);
  if (member[2]) {
    const hit = entries.find(([name]) => name === member[2]);
    return hit ? [hit[1]] : null;
  }
  return entries.length > 0 ? entries.map(([, value]) => value) : null;
}

const persisted = new Map(); // key -> where it is written
const dynamicSeen = new Set();
for (const [file, text] of sources) {
  if (GENERIC.has(file)) continue;
  const calls = [...text.matchAll(WRITERS)].map((m) => ({ index: m.index + m[0].length - 1 }));
  for (const m of text.matchAll(/invoke(?:<[^>]*>)?\(\s*["'](db_set_app_value|db_delete_app_value)["']\s*,\s*\{[^}]*?\bkey\s*:\s*([^,}\n]+)/g)) {
    calls.push({ expr: m[2].trim() });
  }
  for (const call of calls) {
    const expr = call.expr ?? firstArgument(text, call.index);
    if (!expr) continue;
    const keys = keysOf(file, expr);
    if (keys === null) {
      const id = `${file}: ${expr}`;
      dynamicSeen.add(id);
      if (!appValues.dynamicWriters?.[id]) fail(`${id}: a persisted app-storage key the check cannot work out; list it under appValues.dynamicWriters in scripts/ai-capability-exemptions.json with a reason`);
      continue;
    }
    for (const key of keys) persisted.set(key, persisted.get(key) ?? file);
  }
}
const bridgeRust = files("src-tauri/src/ai_bridge", (p) => p.endsWith(".rs") && !/tests?\.rs$/.test(p)).map(read).join("\n");
const toolNames = new Set(manifest.tools.map((t) => t.name));
for (const [key, file] of persisted) {
  const tools = appValues.tools?.[key];
  const reason = appValues.exempt?.[key];
  if (tools && reason) fail(`app storage key ${key}: both mapped to tools and exempted; keep one`);
  if (tools) {
    if (!Array.isArray(tools) || tools.length === 0) fail(`app storage key ${key}: map it to at least one tool`);
    for (const name of tools ?? []) if (!toolNames.has(name)) fail(`app storage key ${key}: tool ${name} is not in the bridge manifest`);
    if (!bridgeRust.includes(`"${key}"`)) fail(`app storage key ${key}: mapped to tools, but no bridge Rust code (src-tauri/src/ai_bridge) names it`);
  } else if (typeof reason !== "string" || reason.trim().length < 10) {
    fail(`app storage key ${key} (written in ${file}): a persisted user value with no MCP tool; add the tool and map it under appValues.tools, or exempt it under appValues.exempt with a reason`);
  }
}
for (const key of [...Object.keys(appValues.tools ?? {}), ...Object.keys(appValues.exempt ?? {})]) {
  if (!persisted.has(key)) fail(`ai-capability-exemptions.json: app storage key ${key} is not written by the UI any more; remove it`);
}
for (const id of Object.keys(appValues.dynamicWriters ?? {})) {
  if (!dynamicSeen.has(id)) fail(`ai-capability-exemptions.json: dynamic writer "${id}" is not in the code any more; remove it`);
}
for (const file of GENERIC) if (!sources.has(file)) fail(`ai-capability-exemptions.json: generic layer ${file} does not exist; remove it`);

const summary = `${manifest.capabilities.length} capabilities, ${manifest.tools.length} tools, ${commands.length} Tauri commands (${pending.length} pending), ${persisted.size} app storage keys, ${testFiles.length} test files scanned`;
if (problems.length > 0) {
  console.error(`AI capability coverage FAILED (${problems.length}):\n${problems.map((p) => `  - ${p}`).join("\n")}\n${summary}`);
  process.exit(1);
}
if (pending.length > 0) {
  const message = `AI capability coverage: ${pending.length} Tauri commands still have no MCP tool (pending in scripts/ai-capability-exemptions.json):\n  ${pending.join(", ")}`;
  if (strict) {
    console.error(`${message}\n${summary}`);
    process.exit(1);
  }
  console.warn(message);
}
console.log(`AI capability coverage OK: ${summary}`);

