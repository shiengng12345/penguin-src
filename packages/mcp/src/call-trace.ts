// call_method's `trace: true` (session speed Phase 2, 2026-12-01): the call, then its logs, in one answer. Pure
// helpers here; index.ts sends the call and asks the app's sls_find (same permissions and audit as calling it).
import { BridgeCallError } from "./bridge-client.js";

/** What a response's body says about the business result: transport OK is not success (HTTP 200 with
 * STATUS_INTERNAL_ERROR in the body is a failure). `unknown` when the body names no status Penguin recognises. */
export interface BusinessStatus {
  state: "ok" | "failed" | "unknown";
  /** Where the status was read, e.g. `status` or `status.code`. */
  field?: string;
  value?: unknown;
  message?: string;
}

const SUCCESS = /^(STATUS_)?(OK|SUCCESS|SUCCEEDED|SUCCESSFUL|DONE)$/i;
const FAILURE = /^STATUS_|ERROR|FAIL|DENIED|INVALID|NOT_?FOUND|UNAUTHENTICATED|UNAUTHORI[SZ]ED|FORBIDDEN|TIMEOUT|UNAVAILABLE|REJECT|EXCEPTION/i;
const FLAG_KEYS = ["success", "issuccess", "ok"];
const STATUS_KEYS = ["status", "code", "resultcode", "errorcode", "retcode", "errcode", "statuscode"];
const MESSAGE_KEYS = ["message", "msg", "errormessage", "errmsg", "error", "description"];

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const keyOf = (o: Record<string, unknown>, names: string[]) => Object.keys(o).find((k) => names.includes(k.toLowerCase()));

function messageOf(...objects: Record<string, unknown>[]): string | undefined {
  for (const o of objects) {
    const key = keyOf(o, MESSAGE_KEYS);
    const value = key ? o[key] : undefined;
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300);
  }
  return undefined;
}

/** Reads the body's own status: the top level, then a nested `status` / `result` / `header` object. */
export function businessStatus(body: string | undefined): BusinessStatus {
  let parsed: unknown;
  try {
    parsed = body ? JSON.parse(body) : undefined;
  } catch {
    return { state: "unknown" };
  }
  if (!isRecord(parsed)) return { state: "unknown" };
  const places: [string, Record<string, unknown>][] = [["", parsed]];
  for (const nest of ["status", "result", "header"]) {
    const key = keyOf(parsed, [nest]);
    if (key && isRecord(parsed[key])) places.push([`${key}.`, parsed[key] as Record<string, unknown>]);
  }
  for (const [prefix, o] of places) {
    const flag = keyOf(o, FLAG_KEYS);
    if (flag && typeof o[flag] === "boolean") {
      return { state: o[flag] ? "ok" : "failed", field: `${prefix}${flag}`, value: o[flag], ...(o[flag] ? {} : { message: messageOf(o, parsed) }) };
    }
    for (const name of STATUS_KEYS) {
      const key = keyOf(o, [name]);
      const value = key ? o[key] : undefined;
      if (typeof value === "string" && value.trim()) {
        if (SUCCESS.test(value.trim())) return { state: "ok", field: `${prefix}${key}`, value };
        if (FAILURE.test(value.trim())) return { state: "failed", field: `${prefix}${key}`, value, message: messageOf(o, parsed) };
      } else if (typeof value === "number" && name !== "status") {
        // A numeric code: 0 / 200 succeed; another one fails only when a message says why (else it may be data).
        if (value === 0 || value === 200) return { state: "ok", field: `${prefix}${key}`, value };
        const message = messageOf(o, parsed);
        if (message) return { state: "failed", field: `${prefix}${key}`, value, message };
      }
    }
  }
  return { state: "unknown" };
}

/** The environment as the app describes it (redacted: names, never a secret value). */
export interface TraceEnvironment {
  site: string;
  name: string;
  variables?: { key: string; value?: unknown }[];
  defaultHeaderNames?: string[];
}

// The headers an environment adds and the variable each comes from (client_env.rs default_headers).
const ENV_HEADERS: [variable: string, header: string][] = [["TOKEN", "authorization"], ["X_ENV_TAG", "x-env-tag"]];

/**
 * The headers a traced call would send empty, said before anything is sent: a header you gave with an empty value,
 * and a header the environment declares (its variable exists) but adds nothing for (the variable is empty). Penguin's
 * method contracts (proto / SDK) declare no request headers, so these two are what it can know.
 */
export function emptyHeaders(environment: TraceEnvironment | undefined, headers: Record<string, unknown> | undefined): { header: string; why: string }[] {
  const out: { header: string; why: string }[] = [];
  const given = Object.entries(headers ?? {});
  for (const [name, value] of given) {
    if (typeof value !== "string" || !value.trim()) out.push({ header: name, why: "you gave it with an empty value" });
  }
  const overridden = (header: string) => given.some(([name, value]) => name.toLowerCase() === header && typeof value === "string" && value.trim());
  for (const [variable, header] of ENV_HEADERS) {
    const declared = environment?.variables?.some((v) => typeof v.key === "string" && v.key.trim().toUpperCase() === variable);
    const added = environment?.defaultHeaderNames?.some((h) => h.toLowerCase() === header);
    if (declared && !added && !overridden(header)) {
      out.push({ header, why: `the environment ${environment!.site}/${environment!.name} has ${variable} but it is empty` });
    }
  }
  return out;
}

export function emptyHeadersError(problems: { header: string; why: string }[]): BridgeCallError {
  const list = problems.map((p) => `${p.header} (${p.why})`).join("; ");
  return new BridgeCallError({
    code: "EMPTY_HEADER",
    message_zh: `没有发送：这些请求头是空的：${list}`,
    message_en: `Nothing was sent: these request headers would be empty: ${list}`,
    retryable: false,
    details: {
      candidates: problems,
      fix: "Fill the variable in Penguin › Client environments (the owner does it), or pass the header with a value in headers. call_method without trace sends as it is.",
    },
  });
}

/** The window a traced call's logs are read in (unix seconds): a minute before it to two after. */
export function traceWindow(startedMs: number, endedMs: number): { from: number; to: number } {
  return { from: Math.floor(startedMs / 1000) - 60, to: Math.ceil(endedMs / 1000) + 120 };
}

const MAX_HITS = 5;
const MAX_FIELDS = 12;
const MAX_VALUE = 300;

function trimFields(fields: unknown): Record<string, unknown> | undefined {
  if (!isRecord(fields)) return undefined;
  return Object.fromEntries(
    Object.entries(fields)
      .slice(0, MAX_FIELDS)
      .map(([k, v]) => [k, typeof v === "string" && v.length > MAX_VALUE ? `${v.slice(0, MAX_VALUE)}…` : v]),
  );
}

/**
 * sls_find's answer over a site · environment, as the call's `trace`: found (the newest hits, each with its
 * openInPenguin), or notYet with the ready search link and `retryLogs` (sls_find again: reads logs, never sends).
 */
export function traceFromFind(find: unknown, args: Record<string, unknown>): Record<string, unknown> {
  const data = isRecord(find) ? find : {};
  const stores = Array.isArray(data.logstores) ? (data.logstores as Record<string, unknown>[]) : [];
  const hits = stores
    .flatMap((s) => {
      const logs = isRecord(s.result) && Array.isArray(s.result.logs) ? (s.result.logs as Record<string, unknown>[]) : [];
      return logs.map((log) => ({ time: log.time, project: s.project, logstore: s.logstore, ...(log.openInPenguin ? { openInPenguin: log.openInPenguin } : {}), fields: trimFields(log.fields) }));
    })
    .sort((x, y) => Number(y.time ?? 0) - Number(x.time ?? 0));
  const searched = stores.map((s) => {
    const r = isRecord(s.result) ? s.result : undefined;
    return {
      project: s.project,
      logstore: s.logstore,
      ...(r ? { query: r.query, logs: Array.isArray(r.logs) ? r.logs.length : 0, ...(r.fallback ? { fallback: r.fallback } : {}) } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  });
  const found = hits.length > 0;
  const outcome = typeof data.outcome === "string" ? data.outcome : found ? "found" : "none";
  return {
    state: found ? "found" : outcome === "none" ? "notYet" : outcome,
    requestId: args.id,
    site: args.site,
    env: args.env,
    window: { from: args.from, to: args.to },
    hitCount: hits.length,
    hits: hits.slice(0, MAX_HITS),
    searched,
    ...(typeof data.openInPenguin === "string" ? { openInPenguin: data.openInPenguin } : {}),
    ...(found
      ? {}
      : {
          retryLogs: { tool: "sls_find", args },
          note: "No log yet: SLS can take a minute. Give the owner openInPenguin (the search, ready to open), or call sls_find with retryLogs.args later. That reads logs only; the request is never sent again.",
        }),
  };
}

/** The trace when the log lookup itself could not run (the call was still made once). */
export function traceFailed(err: unknown, args: Record<string, unknown>): Record<string, unknown> {
  return {
    state: "failed",
    requestId: args.id,
    site: args.site,
    env: args.env,
    window: { from: args.from, to: args.to },
    error: err instanceof BridgeCallError ? err.toJSON().error : { message: err instanceof Error ? err.message : String(err) },
    retryLogs: { tool: "sls_find", args },
  };
}
