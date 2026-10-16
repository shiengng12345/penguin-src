import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { runCli } from "../packages/knowledge-cli/dist/index.js";

const snapshotPath = join(new URL("..", import.meta.url).pathname, "tests/snapshots/knowledge-capabilities.json");
const captureCli = async () => {
  let output = "";
  let diagnostic = "";
  const code = await runCli(["capabilities", "--json"], {
    out: (value) => { output = value; },
    err: (value) => { diagnostic += value; },
    openStore: () => { throw new Error("capabilities must not open a store"); },
    storeExists: () => false,
    cwd: process.cwd(),
  });
  if (code !== 0) throw new Error(`capabilities failed (exit ${code}): ${diagnostic}`);
  return JSON.parse(output);
};
const captureMcp = async () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-mcp-example-"));
  try {
    const handler = join(root, "handler.mjs");
    const defs = join(root, "defs.mjs");
    const coreDist = new URL("../packages/knowledge-core/dist/index.js", import.meta.url).pathname;
    await build({ entryPoints: [new URL("../packages/mcp/src/knowledge-tools.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", outfile: handler, alias: { "@penguin/knowledge-core": coreDist } });
    await build({ entryPoints: [new URL("../packages/mcp/src/knowledge-tool-defs.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", outfile: defs });
    const { handleKnowledgeTool } = await import(`file://${handler}`);
    return handleKnowledgeTool("knowledge_capabilities", {}, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
};
const normalize = (value) => JSON.parse(JSON.stringify(value));
const captureExamples = async () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-knowledge-example-"));
  // Documentation describes an uninstalled local example. Read only this empty
  // private runtime root, and use the same identity for both executed surfaces.
  const identity = { PENGUIN_RUNTIME_ROOT: root, PENGUIN_MODEL_HASH: "unknown", PENGUIN_BUILD_ID: "local" };
  const previous = Object.fromEntries(Object.keys(identity).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, identity);
    return { cli: normalize(await captureCli()), mcp: normalize(await captureMcp()) };
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
};
const expected = await captureExamples();
if (process.argv.includes("--update")) {
  writeFileSync(snapshotPath, `${JSON.stringify(expected, null, 2)}\n`);
  console.log(JSON.stringify({ updated: snapshotPath }));
} else {
  if (!existsSync(snapshotPath)) throw new Error(`missing snapshot: ${snapshotPath}`);
  const actual = JSON.parse(readFileSync(snapshotPath, "utf8"));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("knowledge capability example snapshot drift");
  console.log(JSON.stringify({ snapshot: snapshotPath, ok: true }));
}
