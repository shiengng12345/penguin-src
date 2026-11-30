// Writes the two sidecar script bodies from the built @penguin/core into
// src-tauri/sidecar-scripts/, where Rust embeds them with include_str!. The
// desktop WebView only names a kind; Rust runs its embedded copy.
// `--check` fails instead of writing when a file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GRPC_NATIVE_SIDECAR_SCRIPT, SDK_SIDECAR_SCRIPT } from "../packages/core/dist/index.js";

const dir = new URL("../src-tauri/sidecar-scripts/", import.meta.url);
const files = { "grpc-native.js": GRPC_NATIVE_SIDECAR_SCRIPT, "sdk.js": SDK_SIDECAR_SCRIPT };
const check = process.argv.includes("--check");
let stale = 0;
for (const [name, body] of Object.entries(files)) {
  const path = fileURLToPath(new URL(name, dir));
  let current = null;
  try { current = readFileSync(path, "utf8"); } catch {}
  if (current === body) continue;
  if (check) { console.error(`stale: ${path}`); stale += 1; continue; }
  writeFileSync(path, body);
  console.log(`wrote ${path}`);
}
if (stale) process.exit(1);
