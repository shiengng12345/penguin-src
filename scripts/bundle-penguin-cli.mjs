// Bundle the `penguin` CLI into ONE self-contained ESM file so the packaged app needs no pnpm node_modules tree
// at runtime. Run after `pnpm -F @penguin/cli build`.
import { build } from "esbuild";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(repoRoot, "packages/cli/bundle");
const outfile = join(outdir, "penguin.mjs");
mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: [join(repoRoot, "packages/cli/dist/bin.js")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  // Always run as `node penguin.mjs`, so no shebang. ESM output has no require/__dirname for bundled CJS deps:
  // shim them from import.meta.url.
  banner: {
    js: [
      "import { createRequire as __pgvCreateRequire } from 'node:module';",
      "import { fileURLToPath as __pgvFileURLToPath } from 'node:url';",
      "import { dirname as __pgvDirname } from 'node:path';",
      "const require = __pgvCreateRequire(import.meta.url);",
      "const __filename = __pgvFileURLToPath(import.meta.url);",
      "const __dirname = __pgvDirname(__filename);",
    ].join("\n"),
  },
  logLevel: "info",
});
chmodSync(outfile, 0o755);
console.log(`[bundle] wrote ${outfile}`);
