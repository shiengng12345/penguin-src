// Assemble the runtime the app installs under ~/.penguin/runtimes/<build>: the `penguin` CLI bundle and the MCP
// server, with the Node binary they run on, so a shipped app needs no Node on the Mac and no pnpm tree.
//
//   packages/cli/bundle/   penguin.mjs (bundle-penguin-cli.mjs) + node
//   packages/mcp/bundle/   dist/ + package.json + node   (self-contained, for local black-box tests)
//
// Neither has a native addon, so only the Node binary is target-specific. The release matrix cross-builds
// arm64 and x64 on an arm64 runner: the binary must match PENGUIN_TARGET_ARCH, not the host. The host's own node
// is reused when arch and major match; otherwise the official binary is downloaded (cached in .cache/vendor).
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliBundleDir = join(repoRoot, "packages/cli/bundle");
const mcpBundleDir = join(repoRoot, "packages/mcp/bundle");
const cacheDir = join(repoRoot, ".cache/vendor");

// A new version ships a new bin/node: pin its sha256 (both arches) in scripts/no-kb-markers-allow.json "files", or the
// release marker scan fails on the strings inside Node itself.
const NODE_VERSION = process.env.PENGUIN_NODE_VERSION ?? "v22.23.1"; // Node 22 LTS
const nodeMajor = Number(NODE_VERSION.replace(/^v/, "").split(".")[0]);
const normArch = (a) => (a === "x86_64" ? "x64" : a === "aarch64" ? "arm64" : a);
const targetArch = normArch(process.env.PENGUIN_TARGET_ARCH ?? process.arch);
const hostArch = normArch(process.arch);

function download(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) return dest;
  console.log(`[vendor] download ${url}`);
  execFileSync("curl", ["-fsSL", "-o", dest, url], { stdio: ["ignore", "ignore", "inherit"] });
  return dest;
}

mkdirSync(cliBundleDir, { recursive: true });
const nodeDst = join(cliBundleDir, "node");
const hostMatches = targetArch === hostArch && nodeMajor === Number(process.versions.node.split(".")[0]);
if (hostMatches) {
  cpSync(process.execPath, nodeDst, { dereference: true });
} else {
  const tarName = `node-${NODE_VERSION}-darwin-${targetArch}.tar.gz`;
  const tgz = download(`https://nodejs.org/dist/${NODE_VERSION}/${tarName}`, join(cacheDir, tarName));
  const tmp = join(cacheDir, `node-${NODE_VERSION}-${targetArch}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", tmp]);
  cpSync(join(tmp, `node-${NODE_VERSION}-darwin-${targetArch}/bin/node`), nodeDst, { dereference: true });
}
chmodSync(nodeDst, 0o755);
// A leftover vendored tree from an older build must not ship.
rmSync(join(cliBundleDir, "node_modules"), { recursive: true, force: true });
console.log(`[vendor] target=darwin-${targetArch} node=${NODE_VERSION}${hostMatches ? " [reused host]" : " [downloaded]"} → ${cliBundleDir}`);

rmSync(mcpBundleDir, { recursive: true, force: true });
mkdirSync(mcpBundleDir, { recursive: true });
cpSync(join(repoRoot, "packages/mcp/dist"), join(mcpBundleDir, "dist"), { recursive: true, dereference: true });
cpSync(join(repoRoot, "packages/mcp/package.json"), join(mcpBundleDir, "package.json"), { dereference: true });
cpSync(nodeDst, join(mcpBundleDir, "node"), { dereference: true });
chmodSync(join(mcpBundleDir, "node"), 0o755);
console.log(`[vendor] materialized self-contained MCP runtime → ${mcpBundleDir}`);
