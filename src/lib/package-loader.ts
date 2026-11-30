import { invoke } from "@tauri-apps/api/core";
import type {
  ConnectMethodDef as CoreConnectMethodDef,
  ConnectServiceDef as CoreConnectServiceDef,
} from "@penguin/core";

// Re-exported from @penguin/core so existing imports from this file keep working.
export type ConnectMethodDef = CoreConnectMethodDef;
export type ConnectServiceDef = CoreConnectServiceDef;

// Dynamically imported npm package — shape is unknowable at compile time
// because it depends on whichever @snsoft package the user installs at runtime.
// Index signature with `unknown` is the documented escape hatch in the
// coding-standards "If the type genuinely cannot be known" rule.
interface PackageExports {
  [key: string]: unknown;
}

const moduleCache = new Map<string, PackageExports>();

export async function loadPackageModule(
  packageName: string,
  protocol: string = "grpc-web"
): Promise<PackageExports> {
  const cacheKey = `${protocol}:${packageName}`;
  if (moduleCache.has(cacheKey)) {
    return moduleCache.get(cacheKey)!;
  }

  const bundleJs: string = await invoke("read_package_bundle", {
    protocol,
    packageName,
  });

  // The packaged app's CSP loads scripts only from its own origin (no blob:), so there the bundle is
  // imported from the app's package route (package_assets.rs). The read above still gives the errors.
  if (servedByTauri()) {
    const mod = await import(/* @vite-ignore */ `${packageRoute(protocol, packageName)}?load=${++loads}`);
    moduleCache.set(cacheKey, mod);
    return mod;
  }

  const blob = new Blob([bundleJs], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);

  try {
    const mod = await import(/* @vite-ignore */ url);
    moduleCache.set(cacheKey, mod);
    return mod;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The app's same-origin address for a package bundle; package_assets.rs reads it back. */
export const packageRoute = (protocol: string, packageName: string): string =>
  `/__penguin-package/${[protocol, ...packageName.split("/")].map(encodeURIComponent).join("/")}.js`;

/** Served by Tauri's own protocol (the built app), not a dev server or browser harness. */
export const servedByTauri = (where: Location = window.location): boolean =>
  where.protocol === "tauri:" || where.hostname === "tauri.localhost";

// A new address per load, so a reinstalled package is not served from the module map.
let loads = 0;

// discoverServices now lives in @penguin/core. Re-exported here for backward
// compatibility with existing call sites.
export { discoverServices } from "@penguin/core";

export function clearModuleCache(packageName?: string): void {
  if (packageName) {
    moduleCache.delete(packageName);
  } else {
    moduleCache.clear();
  }
}
