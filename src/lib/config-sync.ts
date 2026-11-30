export type ConfigProtocol = "grpc-web" | "grpc" | "sdk" | "rest";

export interface ConfigEnvironment {
  name: string;
  color?: string;
  variables?: Record<string, string>;
  /** The site this environment belongs to; none is the default site. */
  site?: string;
}

/** A site in the shared config: its environments and their Vault / Argo CD addresses (never a credential). */
export interface ConfigSite {
  key: string;
  environments: Array<{ env: string; vaultUrl?: string | null; argoUrl?: string | null }>;
}

export interface ConfigProtocolSection {
  environments?: ConfigEnvironment[];
  packages?: string[];
}

export type ConfigShape = Record<string, unknown> & Partial<Record<ConfigProtocol, ConfigProtocolSection>>;

export interface EnvVariable {
  key: string;
  value: string;
}

export interface Environment {
  id: string;
  name: string;
  color: string;
  variables: EnvVariable[];
  site?: string;
}

export interface ConfigSyncConflict {
  name: string;
  local: Environment;
  remote: Environment;
}

export interface ConfigSyncResult {
  environments: Environment[];
  added: string[];
  skipped: string[];
  conflicts: ConfigSyncConflict[];
  changed: boolean;
}


function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function slugify(value: string): string {
  return normalizeName(value)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "environment";
}

// A request-signing key (HMAC_<ALIAS>_KEY, or an older <PREFIX>_HMAC_KEY) is never imported: the remote config is
// a public URL, and a key belongs only in this machine's keychain (src-tauri/src/client_signing.rs).
const SIGNING_KEY_VARIABLE = /^(?:HMAC_[A-Za-z0-9_]+_KEY|[A-Za-z0-9_]+_HMAC_KEY)$/i;

function variablesFromRecord(variables?: Record<string, string>): EnvVariable[] {
  return Object.entries(variables ?? {})
    .filter(([key]) => !SIGNING_KEY_VARIABLE.test(key.trim()))
    .map(([key, value]) => ({ key, value }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isConfigEnvironment(value: unknown): value is ConfigEnvironment {
  if (!isPlainObject(value)) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0) return false;
  if (value.color !== undefined && typeof value.color !== "string") return false;
  if (value.variables !== undefined && !isStringRecord(value.variables)) return false;
  if (value.site !== undefined && (typeof value.site !== "string" || !SITE_CODE.test(value.site.trim()))) return false;
  return true;
}

// The same rule as Rust's sites::validate_code.
const SITE_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

const optionalAddress = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || (typeof value === "string" && value.length <= 2048);

/** The shared config's sites (`"sites": [{ key, environments: [{ env, vaultUrl, argoUrl }] }]`); bad entries are left out. Rust checks every address again. */
export function configSites(config: ConfigShape): ConfigSite[] {
  const raw = config.sites;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): ConfigSite[] => {
    if (!isPlainObject(entry) || typeof entry.key !== "string" || !SITE_CODE.test(entry.key.trim())) return [];
    const environments = Array.isArray(entry.environments) ? entry.environments : [];
    return [{
      key: entry.key.trim(),
      environments: environments.flatMap((env) => {
        if (!isPlainObject(env) || typeof env.env !== "string" || !SITE_CODE.test(env.env.trim())) return [];
        if (!optionalAddress(env.vaultUrl) || !optionalAddress(env.argoUrl)) return [];
        return [{ env: env.env.trim(), vaultUrl: env.vaultUrl ?? null, argoUrl: env.argoUrl ?? null }];
      }),
    }];
  });
}

/** The shared Jenkins address, if the config names one. */
export function configJenkinsUrl(config: ConfigShape): string | null {
  return typeof config.jenkinsUrl === "string" && config.jenkinsUrl.trim() !== "" ? config.jenkinsUrl.trim() : null;
}

function variablesKey(variables: EnvVariable[]): string {
  return variables
    .map((entry) => [entry.key.trim(), entry.value] as const)
    .filter(([key]) => key.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}\u0000${value}`)
    .join("\u0001");
}

export function parseConfig(raw: string): ConfigShape {
  const parsed = JSON.parse(raw);
  return isPlainObject(parsed) ? (parsed as ConfigShape) : {};
}

export function configEnvsForProtocol(
  config: ConfigShape,
  protocol: ConfigProtocol,
): ConfigEnvironment[] {
  const section = config[protocol];
  if (!isPlainObject(section) || !Array.isArray(section.environments)) return [];
  return section.environments.filter(isConfigEnvironment);
}

export function configEnvToEnvironment(
  cfg: ConfigEnvironment,
  protocol: ConfigProtocol,
): Environment {
  const name = cfg.name.trim();
  const site = cfg.site?.trim();
  return {
    id: `remote-${protocol}-${site ? `${slugify(site)}-` : ""}${slugify(name)}`,
    name,
    color: cfg.color ?? "green",
    variables: variablesFromRecord(cfg.variables),
    ...(site ? { site } : {}),
  };
}

export function mergeConfigEnvironments(
  existing: Environment[],
  configEnvs: ConfigEnvironment[],
  protocol: ConfigProtocol,
): ConfigSyncResult {
  const environments = [...existing];
  // One environment per site and name: the same name on another site is another environment.
  const keyOf = (env: { name: string; site?: string }) => `${normalizeName(env.site ?? "")}\u0000${normalizeName(env.name)}`;
  const byName = new Map(existing.map((env) => [keyOf(env), env]));
  const added: string[] = [];
  const skipped: string[] = [];
  const conflicts: ConfigSyncConflict[] = [];

  for (const cfg of configEnvs) {
    if (!isConfigEnvironment(cfg)) continue;

    const remote = configEnvToEnvironment(cfg, protocol);
    const local = byName.get(keyOf(remote));
    if (!local) {
      environments.push(remote);
      byName.set(keyOf(remote), remote);
      added.push(remote.name);
      continue;
    }

    if (variablesKey(local.variables) === variablesKey(remote.variables)) {
      skipped.push(remote.name);
    } else {
      conflicts.push({ name: remote.name, local, remote });
    }
  }

  return {
    environments,
    added,
    skipped,
    conflicts,
    changed: added.length > 0,
  };
}
