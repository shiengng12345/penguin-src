import { invoke } from "@tauri-apps/api/core";
import { isAllowedSnsoftPackageSpec } from "@penguin/core";
import type { ProtocolTab, InstalledPackage } from "./store";

interface RawProtoFile {
  name: string;
  path: string;
  content: string;
}

interface RawInstalledPackage {
  name: string;
  version: string;
  protos: RawProtoFile[];
}

export async function ensurePackagesDir(
  protocol: ProtocolTab
): Promise<string> {
  return invoke<string>("ensure_packages_dir", { protocol });
}

export async function getPackagesDir(protocol: ProtocolTab): Promise<string> {
  return invoke<string>("get_packages_dir", { protocol });
}

export async function listInstalledPackages(
  protocol: ProtocolTab
): Promise<InstalledPackage[]> {
  const raw = await invoke<RawInstalledPackage[]>("list_installed_packages", {
    protocol,
  });

  const { parseProtoContent, parseSdkDts } = await import("@penguin/core");

  const previous = parsedCache.get(protocol);
  const next = new Map<string, ParsedEntry>();
  const listed = raw.map((pkg) => {
    // Keyed by the files' own text, so an install, reinstall or removal re-parses (or drops) exactly that package.
    const key = JSON.stringify([pkg.version, pkg.protos.map((p) => [p.name, p.content])]);
    let entry = previous?.get(pkg.name);
    if (entry?.key !== key) {
      const files = pkg.protos.map((p) => ({ name: p.name, content: p.content }));
      const services =
        protocol === "sdk" ? parseSdkDts(files) : parseProtoContent(files);
      entry = {
        key,
        pkg: {
          name: pkg.name,
          version: pkg.version,
          protoFiles: pkg.protos.map((p) => p.name),
          services,
        },
      };
    }
    next.set(pkg.name, entry);
    // A fresh copy per call: the cached parse must not be changed by a caller (cloning costs far less than parsing).
    return structuredClone(entry.pkg);
  });
  parsedCache.set(protocol, next);
  return listed;
}

// Every package-list (re)open re-reads the files in Rust (cheap); parsing them is the cost (~10 ms a package).
interface ParsedEntry {
  key: string;
  pkg: InstalledPackage;
}
const parsedCache = new Map<ProtocolTab, Map<string, ParsedEntry>>();

// Installs and removals run in Rust (src-tauri/src/ai_bridge/client_tools.rs): the install serves the Client and
// the AI's install_package tool (removal is the owner's, in the Client, never the AI's), so both get the app-owned npm cache
// (--cache <dir>/.npm-cache), bounded fetches, --prefer-online, the 5-minute deadline per npm run and the
// ETARGET publish-race retries. The log is shown when npm finishes.
interface NpmOutcome {
  ok: boolean;
  exitCode: number | null;
  output: string;
  attempts: number;
  dir: string;
}

function logOutput(output: string, onLog: (line: string) => void): void {
  for (const line of output.split("\n")) if (line.trim()) onLog(line.trimEnd());
}

/** A refusal (bad spec, an owned fixture that fails its check, no package directory) is logged, then thrown. */
async function runNpm(command: "client_package_install" | "client_package_uninstall", args: Record<string, string>, onLog: (line: string) => void): Promise<NpmOutcome> {
  try {
    return await invoke<NpmOutcome>(command, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onLog(`Error: ${message}`);
    throw error;
  }
}

const installLocks = new Map<string, Promise<boolean>>();

async function installPackageOnce(
  protocol: ProtocolTab,
  packageSpec: string,
  onLog: (line: string) => void,
): Promise<boolean> {
  if (!isAllowedSnsoftPackageSpec(packageSpec)) {
    onLog(`Invalid package spec: ${packageSpec}`);
    return false;
  }

  onLog(`Installing ${packageSpec}...`);
  onLog(`Protocol: ${protocol.toUpperCase()}`);
  const result = await runNpm("client_package_install", { protocol, packageSpec }, onLog);
  onLog(`Target: ${result.dir}`);
  logOutput(result.output, onLog);

  if (result.ok) {
    onLog("Installation complete!");
    return true;
  }

  onLog(`Installation failed (exit code ${result.exitCode ?? "unknown"})`);
  onLog("");
  onLog("Common causes:");
  onLog("  • Just published? A pinned dependency may still be landing on the registry — wait a minute and retry");
  onLog("  • Network / VPN — check connectivity to your registry");
  onLog("  • Auth expired — update token in Settings → Package Registry");
  onLog("  • Registry URL wrong — verify scope (@snsoft) points to correct URL");
  return false;
}

export async function installPackage(
  protocol: ProtocolTab,
  packageSpec: string,
  onLog: (line: string) => void,
): Promise<boolean> {
  const key = `${protocol}:${packageSpec}`;
  const existing = installLocks.get(key);
  if (existing) return existing;

  const current = installPackageOnce(protocol, packageSpec, onLog);
  installLocks.set(key, current);
  try {
    return await current;
  } finally {
    if (installLocks.get(key) === current) installLocks.delete(key);
  }
}

export async function uninstallPackage(
  protocol: ProtocolTab,
  packageName: string,
  onLog: (line: string) => void
): Promise<boolean> {
  onLog(`Removing ${packageName}...`);
  const result = await runNpm("client_package_uninstall", { protocol, packageName }, onLog);
  logOutput(result.output, onLog);

  if (result.ok) onLog("Package removed!");
  else onLog(`Removal failed (exit code ${result.exitCode ?? "unknown"})`);

  return result.ok;
}
