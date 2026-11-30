import type { SlsTargetConfig } from "./config.js";

export interface SlsTarget extends SlsTargetConfig {
  /** The site × environment it was set for (Settings › 站点与环境). */
  site?: string;
  env?: string;
  aliases: string[];
  services: string[];
  enabled: boolean;
  /** Why a target is off, in plain words (a logstore whose project's SLS region Penguin could not find). */
  disabledReason?: string;
  source: "config" | "verified_discovery" | "user_supplied";
}

/** One logstore of a site × environment as `sites_list` returns it (Settings › 站点与环境 › SLS 日志). */
interface SiteSlsLogstore { project?: unknown; logstore?: unknown; region?: unknown; regionError?: unknown }
interface SiteLike { key?: unknown; environments?: Array<{ env?: unknown; slsLogstores?: SiteSlsLogstore[] }> }

/** The SLS targets: every logstore the owner set for a site × environment, in Settings' order. Penguin ships none.
 *  Penguin finds a missing region itself as `sites_list` lists them; one it could not find is listed but off, with
 *  `sites_list`'s plain reason (an investigation needs the region to reach SLS; nobody guesses it). */
export function slsTargetsFromSites(sites: unknown): SlsTarget[] {
  const out: SlsTarget[] = [];
  for (const site of Array.isArray(sites) ? (sites as SiteLike[]) : []) {
    const key = String(site?.key ?? "");
    for (const place of site?.environments ?? []) {
      const env = String(place?.env ?? "");
      for (const one of place?.slsLogstores ?? []) {
        const project = String(one.project ?? "");
        const logstore = String(one.logstore ?? "");
        const regionId = typeof one.region === "string" ? one.region : "";
        const targetId = `${key}-${env}-${project}-${logstore}`.toLowerCase();
        const target: SlsTarget = { targetId, environment: env.toLowerCase(), site: key, env, aliases: [targetId, `${key} ${env}`, `${key}-${env}`], regionId, project, logstore, services: [], enabled: regionId !== "", source: "config" };
        if (regionId === "") target.disabledReason = typeof one.regionError === "string" && one.regionError !== "" ? one.regionError : `Penguin has not found the SLS region of project ${project} yet`;
        out.push(target);
      }
    }
  }
  return out;
}

export function slsTargetKey(target: Pick<SlsTarget, "regionId" | "project" | "logstore">): string {
  return `${target.regionId}\u0000${target.project}\u0000${target.logstore}`;
}

function normalizeConfig(input: SlsTargetConfig): SlsTarget {
  return {
    ...input,
    aliases: [...new Set([input.targetId, ...(input.aliases ?? [])])],
    services: [...new Set(input.services ?? [])],
    enabled: input.enabled !== false,
    source: input.source ?? "config",
  };
}

export function mergeSlsTargets(seed: SlsTarget[], configured: SlsTargetConfig[]): SlsTarget[] {
  const byKey = new Map(seed.map((target) => [slsTargetKey(target), { ...target, aliases: [...target.aliases], services: [...target.services] }]));
  const byId = new Map(seed.map((target) => [target.targetId, target]));
  const configuredKeys = new Map<string, string>();
  for (const raw of configured) {
    const target = normalizeConfig(raw);
    const identity = slsTargetKey(target);
    const priorConfiguredId = configuredKeys.get(identity);
    if (priorConfiguredId && priorConfiguredId !== target.targetId) {
      throw new Error(`duplicate SLS target identity: ${identity}`);
    }
    configuredKeys.set(identity, target.targetId);
    const existingById = byId.get(target.targetId);
    const existing = byKey.get(slsTargetKey(target));
    if (existingById && existing && existingById !== existing && slsTargetKey(existingById) !== slsTargetKey(existing)) {
      throw new Error(`conflicting SLS targetId: ${target.targetId}`);
    }
    if (existing) {
      existing.aliases = [...new Set([...existing.aliases, ...target.aliases])];
      existing.services = [...new Set([...existing.services, ...target.services])];
      existing.enabled = target.enabled;
      if (target.source === "user_supplied" || target.source === "config") existing.source = target.source;
      byId.set(existing.targetId, existing);
    } else {
      byKey.set(slsTargetKey(target), target);
      byId.set(target.targetId, target);
    }
  }
  const identities = new Map<string, SlsTarget>();
  for (const target of byKey.values()) {
    const prior = identities.get(slsTargetKey(target));
    if (prior && prior.targetId !== target.targetId) throw new Error(`duplicate SLS target identity: ${slsTargetKey(target)}`);
    identities.set(slsTargetKey(target), target);
  }
  return [...identities.values()];
}

export function dedupeUrls(urls: string[]): string[] {
  const entries: Array<{ path: string; region: string | null; raw: string }> = [];
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      const path = `${url.hostname}${url.pathname.replace(/\/$/, "")}`;
      const region = url.searchParams.get("slsRegion");
      const existing = entries.find((entry) => entry.path === path && (entry.region === region || !entry.region || !region));
      if (existing && !existing.region) existing.region = region;
      else if (!existing) entries.push({ path, region, raw });
    } catch {
      entries.push({ path: raw, region: null, raw });
    }
  }
  return entries.map((entry) => entry.raw);
}

export type ParsedSlsConsoleUrl =
  | ({ status: "resolved" } & SlsTarget)
  | { status: "missing_region" | "malformed" | "unsupported_host" | "ambiguous"; reason: string; candidates: SlsTarget[] };

export function parseSlsConsoleUrl(urlString: string, verifiedRegistry: SlsTarget[] = []): ParsedSlsConsoleUrl {
  let url: URL;
  try { url = new URL(urlString); } catch { return { status: "malformed", reason: "invalid URL", candidates: [] }; }
  if (url.hostname !== "sls.console.alibabacloud.com") return { status: "unsupported_host", reason: `unsupported host: ${url.hostname}`, candidates: [] };
  const match = url.pathname.match(/^\/lognext\/project\/([^/]+)\/logsearch\/([^/]+)\/?$/);
  if (!match) return { status: "malformed", reason: "expected /lognext/project/<project>/logsearch/<logstore>", candidates: [] };
  const project = decodeURIComponent(match[1]);
  const logstore = decodeURIComponent(match[2]);
  const regionId = url.searchParams.get("slsRegion");
  const candidates = verifiedRegistry.filter((target) => target.project === project && target.logstore === logstore);
  const region = regionId ?? (candidates.length === 1 ? candidates[0].regionId : null);
  if (!region) return { status: candidates.length > 1 ? "ambiguous" : "missing_region", reason: "slsRegion is required unless one verified registry target matches", candidates };
  const target = verifiedRegistry.find((item) => item.regionId === region && item.project === project && item.logstore === logstore);
  if (target) return { status: "resolved", ...target };
  return {
    status: "resolved",
    targetId: `${project}-${logstore}`.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase(),
    environment: /prod/i.test(logstore) || /prod/i.test(project) ? "prod" : "unknown",
    aliases: [], services: [], enabled: true, source: "user_supplied", regionId: region, project, logstore,
  };
}

export interface SlsTargetResolution {
  status: "resolved" | "ambiguous" | "not_found" | "invalid";
  targets: SlsTarget[];
  candidates: SlsTarget[];
  reason?: string;
}

export function resolveSlsTargets(input: { request: { scope?: "auto" | "all" | "targets"; targetIds?: string[]; slsUrls?: string[]; clues?: Record<string, unknown> }; registry: SlsTarget[] }): SlsTargetResolution {
  const enabled = input.registry.filter((target) => target.enabled);
  const request = input.request;
  const fromUrls = (request.slsUrls ?? []).map((url) => parseSlsConsoleUrl(url, enabled));
  if (fromUrls.some((result) => result.status !== "resolved")) {
    const bad = fromUrls.find((result) => result.status !== "resolved")!;
    return { status: bad.status === "ambiguous" ? "ambiguous" : "invalid", targets: [], candidates: bad.candidates, reason: bad.reason };
  }
  const urlTargets = fromUrls.filter((result): result is Extract<ParsedSlsConsoleUrl, { status: "resolved" }> => result.status === "resolved");
  if (request.scope === "targets" || request.targetIds?.length) {
    const wanted = request.targetIds ?? [];
    const targets = enabled.filter((target) => wanted.includes(target.targetId) || wanted.some((id) => target.aliases.includes(id)));
    // Each id names at least one target (a place's alias names all of its logstores).
    if (!wanted.every((id) => targets.some((target) => target.targetId === id || target.aliases.includes(id)))) return { status: "not_found", targets: [], candidates: enabled, reason: "one or more target IDs were not found" };
    return { status: "resolved", targets: [...new Map([...targets, ...urlTargets].map((target) => [target.targetId, target])).values()], candidates: enabled };
  }
  if (urlTargets.length) return { status: "resolved", targets: [...new Map(urlTargets.map((target) => [slsTargetKey(target), target])).values()], candidates: enabled };
  const targets = request.scope === "all" ? enabled : enabled;
  return { status: "resolved", targets, candidates: enabled };
}
