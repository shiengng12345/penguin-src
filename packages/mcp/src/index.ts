#!/usr/bin/env node
// Penguin MCP server — exposes Penguin's installed @snsoft packages and
// protocol clients (gRPC-Web / gRPC native / @snsoft SDK) as MCP tools so AI
// assistants (Claude, Cursor, etc.) can list and call backend RPCs directly.
//
// Reads from the same ~/.penguin/ tree that the desktop app manages — packages
// you installed via Penguin UI work here automatically. No duplicate install.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LOG_INVESTIGATION_TOOL_DEFS, isLogInvestigationTool } from "./log-investigation-tool-defs.js";
import { runLogEvidenceTool } from "./log-evidence-tools.js";
import { normalizeToolError } from "./tool-errors.js";
import { capabilityHash, runtimeIdentity } from "../../cli/src/runtime-identity.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { accessSync, constants as fsConstants } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  checkGeneration,
  createGenerationState,
  acquireGenerationLease,
  releaseGenerationLease,
  generationAction,
  generationMeta,
  generationNotice,
  generationRoot,
  manifestPath,
} from "./generation-watch.js";
import { bridgeSummaryText, hasTypedMcpToolError, mcpResultText } from "./result-text.js";
import {
  callGrpcWeb,
  callGrpcNative,
  callSdk,
  computeServicePath,
  generateDefaultJson,
  snsoftPackageNameFromSpec,
  type FieldInfo,
  type MetadataEntry,
  type ProtoMethod,
  type ResponseState,
  type SidecarRunner,
} from "@penguin/core";
import {
  configPath,
  getSection,
  readConfig,
  type EnvironmentEntry,
} from "./config.js";
import {
  listInstalledPackages,
  penguinRoot,
  protocolDir,
  type Protocol,
} from "./penguin-paths.js";
import { parseServicesForPackage } from "./parse-services.js";
import { PENGUIN_REQUEST_ID_HEADER, generatePenguinRequestId } from "./request-id.js";
import { makeLoadModule } from "./runners.js";
import { AGENT_RUN_ID, BridgeCallError, bridgeDir, probeBridge, type BridgeErrorDetails, type BridgeMeta } from "./bridge-client.js";
import { autoLaunchAllowed, realLaunchDeps, startInBackgroundIfClosed } from "./app-launch.js";
import { checkLogin, loginStatusResult, waitForLogin } from "./login-gate.js";
import { checkUpdate, updateRefusal, updateStatusResult } from "./update-gate.js";
import { termsRefusal } from "./terms-gate.js";
import { businessStatus, emptyHeaders, emptyHeadersError, traceFailed, traceFromFind, traceWindow } from "./call-trace.js";
import { PENGUIN_GUIDE, PENGUIN_SKILL_MD } from "./penguin-guide.js";
import {
  BRIDGE_MANIFEST,
  bridgeTool,
  bridgeToolDefs,
  forwardToBridge,
  forwardToBridgeWithMeta,
  listedBridgeTool,
  ownerWaitReporter,
  readStream,
  STREAM_READ_TOOL,
} from "./bridge-tools.js";
import {
  attachRequestId,
  findMethodTarget,
  MCP_SIGNING_REFUSAL,
  requireCallTarget,
  signingRequest,
  serviceCallability,
  serviceNameMatches,
  typedError,
  validateCompareEnvironmentNames,
  validateToolArgs,
  type SigningRequest,
  type ToolInputSchema,
} from "./mcp-input-validation.js";

// Tools this MCP process serves itself: read-only by design (installed package metadata and health; no
// credential, no network, no app data). Every other tool runs in the Penguin app through the bridge, and
// call_method / compare_environments (BRIDGE_ROUTED_LOCAL_TOOLS) only shape the request: the app runs the call;
// client_plan_call shapes it and stops there (the app only resolves the environment, nothing is sent).
// scripts/check-ai-capabilities.mjs fails on a local tool in neither list.
export const LOCAL_READ_ONLY_TOOLS = ["mcp_health", "penguin_login_status", "penguin_update_status", "penguin_guide", "search_methods", "list_packages", "list_methods", "describe_method", "describe_service", "package_status"] as const;
export const BRIDGE_ROUTED_LOCAL_TOOLS = ["call_method", "compare_environments", "client_plan_call"] as const;

const PROTOCOLS: readonly Protocol[] = ["grpc-web", "grpc", "sdk"] as const;

const mcpSessionId = randomUUID();
const mcpClientConnectedAt = new Date().toISOString();

function stableMcpLauncherHealthy(): boolean {
  const launcher = process.env.PENGUIN_MCP_LAUNCHER?.trim()
    || join(homedir(), ".penguin", "bin", "penguin-mcp");
  try {
    accessSync(launcher, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function asMetadata(headers: Record<string, string> | undefined): MetadataEntry[] {
  if (!headers) return [];
  return Object.entries(headers).map(([k, v]) => ({ key: k, value: v, enabled: true }));
}

/** An environment as the Penguin app describes it to the AI: no secret value. */
interface AppEnvironment {
  protocol: Protocol;
  site: string;
  name: string;
  url: string | null;
  /** Stable id of the saved entry (an older app sends none). */
  environmentId?: string;
  /** Set when the app chose this entry among several of that name on the site (owner rule A): why, and the others. */
  picked?: unknown;
  /** Its variables, secret values masked, and the header names it adds (client_env.rs `redacted`). */
  variables?: { key: string; value?: unknown }[];
  defaultHeaderNames?: string[];
}

/** How a call names its environment: environmentId, else environmentName (and site). */
interface EnvironmentWant {
  environmentName?: string;
  environmentId?: string;
  site?: string;
}

const trimmed = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function environmentWant(a: Record<string, unknown>): EnvironmentWant {
  return { environmentName: trimmed(a.environmentName), environmentId: trimmed(a.environmentId), site: trimmed(a.site) };
}

// Shared by call_method and compare_environments: the app resolves the
// environment (its address; secret values stay in the app, which adds the
// environment's headers itself when the call runs).
async function resolveAppEnvironment(protocol: Protocol, want: EnvironmentWant, signal: AbortSignal): Promise<AppEnvironment> {
  const tool = bridgeTool("resolve_environment");
  if (!tool) throw new Error("this Penguin MCP build has no resolve_environment tool");
  const args = Object.fromEntries(Object.entries({ protocol, ...want }).filter(([, v]) => v !== undefined));
  return (await forwardToBridge(tool, args, { client: mcpClientName(), signal })) as AppEnvironment;
}

/** The arguments the app's Client tools take to name exactly this environment. */
function environmentArgs(environment: AppEnvironment): Record<string, string> {
  return { site: environment.site, environmentName: environment.name, ...(environment.environmentId ? { environmentId: environment.environmentId } : {}) };
}

/** Arguments larger than this get no ready `retry` copies. */
const MAX_RETRY_ARGS = 16 * 1024;

/**
 * An error naming candidates (an ambiguous environment or method), with each candidate's ready `retry`: THIS call's
 * arguments with what picks that candidate (the app's candidates say it in `set`; a method candidate picks by
 * packageName + serviceName). One candidate: its retry is also the error's own `retry`. Never a guess between several.
 */
function withRetry(err: unknown, args: Record<string, unknown>): unknown {
  const details = (err as { details?: BridgeErrorDetails } | null)?.details;
  if (!details || !Array.isArray(details.candidates) || JSON.stringify(args).length > MAX_RETRY_ARGS) return err;
  const retries: Record<string, unknown>[] = [];
  for (const candidate of details.candidates as Record<string, unknown>[]) {
    if (!candidate || typeof candidate !== "object") continue;
    const set = candidate.set && typeof candidate.set === "object"
      ? (candidate.set as Record<string, unknown>)
      : typeof candidate.packageName === "string" && typeof candidate.serviceName === "string"
        ? { packageName: candidate.packageName, serviceName: candidate.serviceName }
        : undefined;
    if (!set) continue;
    const retry: Record<string, unknown> = { ...args };
    for (const [key, value] of Object.entries(set)) {
      if (value === null) delete retry[key];
      else retry[key] = value;
    }
    candidate.retry = retry;
    retries.push(retry);
  }
  if (retries.length === 1) details.retry = retries[0];
  else delete details.retry;
  if (!details.fix && (err as { code?: string }).code === "AMBIGUOUS_METHOD") {
    details.fix = "Retry with the packageName and serviceName of the service you mean (each candidate's retry has them); Penguin never guesses between services.";
  }
  return err;
}

// The Client's identity headers, one shared id; a header the caller typed wins (as in the desktop Client).
const IDENTITY_HEADERS = ["requestId", PENGUIN_REQUEST_ID_HEADER, "reqId"] as const;

function withIdentityHeaders(headers: Record<string, string> | undefined, requestId: string): { headers: Record<string, string>; sentId: string } {
  const out = { ...headers };
  const typed = (name: string) => Object.keys(out).find((key) => key.toLowerCase() === name.toLowerCase());
  for (const name of IDENTITY_HEADERS) if (!typed(name)) out[name] = requestId;
  return { headers: out, sentId: out[typed(PENGUIN_REQUEST_ID_HEADER)!] };
}

function findService(protocol: Protocol, packageName: string, serviceName: string) {
  const services = parseServicesForPackage(protocol, packageName);
  // Match by short name OR fullName so callers can pass either "Auth" or
  // "pengvi.auth.Auth".
  const service = services.find((s) => serviceNameMatches(s, serviceName));
  if (!service) {
    throw typedError("NOT_FOUND",
      `Service ${serviceName} not found in ${packageName} (have: ${services
        .map((s) => s.fullName)
        .join(", ")})`,
    );
  }
  return service;
}

function findMethod(
  protocol: Protocol,
  packageName: string,
  serviceName: string,
  methodName: string,
): { service: { fullName: string }; method: ProtoMethod } {
  // A short serviceName two proto packages share must list both, not silently take the first.
  const target = findMethodTarget([{ packageName, services: parseServicesForPackage(protocol, packageName) }], methodName, serviceName);
  const service = findService(protocol, packageName, target?.serviceName ?? serviceName);
  // Methods are matched case-insensitively because SDK uses camelCase
  // ("lookupNationalId") while proto uses PascalCase ("LookupNationalId") —
  // same RPC, different stringly-typed conventions.
  const lowered = methodName.toLowerCase();
  const method = service.methods.find(
    (m) => m.name === methodName || m.name.toLowerCase() === lowered,
  );
  if (!method) {
    throw typedError("NOT_FOUND",
      `Method ${methodName} not found on ${service.fullName} (have: ${service.methods
        .map((m) => m.name)
        .join(", ")})`,
    );
  }
  return { service, method };
}

// One-shot discovery: call_method arrived with a method name but no packageName or no serviceName — the
// common case for an agent that only knows the method string. Find which installed package and service
// provide it instead of forcing a search_methods round-trip first. Ambiguity is an error that lists every
// candidate; it never guesses.
function discoverCallTarget(
  protocol: Protocol,
  serviceName: string | undefined,
  methodName: string,
  packageName?: string,
): { packageName: string; serviceFullName: string } {
  const packages: Parameters<typeof findMethodTarget>[0] = [];
  for (const name of packageName ? [packageName] : listInstalledPackages(protocol).map((pkg) => pkg.name)) {
    try {
      packages.push({ packageName: name, services: parseServicesForPackage(protocol, name) });
    } catch (err) {
      if (packageName) throw err; // the package the caller named: its own error says what is installed
      // one unparseable package must not block discovery in the rest
    }
  }
  const found = findMethodTarget(packages, methodName, serviceName);
  if (!found) {
    throw typedError("NOT_FOUND",
      `Method ${serviceName ? `${serviceName}.` : ""}${methodName} not found in ${packageName ?? `any installed ${protocol} package`} — use search_methods to locate it, or install_package first.`,
    );
  }
  return { packageName: found.packageName, serviceFullName: found.serviceName };
}

// Build the protocol-specific routing fields from the unified
// (packageName, serviceName, methodName) triple. Uses the same
// computeServicePath as the desktop app —
// `/<lowercased_gateway_prefix>/<full_typename>/<method>`. For SDK we only
// need the serviceName/methodName fields the SDK runner already expects.
function resolveCallRouting(args: {
  protocol: Protocol;
  packageName?: string;
  serviceName?: string;
  methodName?: string;
  servicePath?: string;
}): {
  servicePath?: string;
  serviceName?: string;
  methodName?: string;
  packageName?: string;
} {
  // One-shot ergonomics: a method name with no package — discover the package
  // across installed ones so a single call_method round-trip suffices.
  if (!args.servicePath && !(args.packageName && args.serviceName) && args.methodName && args.protocol !== "sdk") {
    const found = discoverCallTarget(args.protocol, args.serviceName, args.methodName, args.packageName);
    args = { ...args, packageName: found.packageName, serviceName: found.serviceFullName };
  }

  // Legacy mode: caller already provided servicePath / (sdk) serviceName+methodName.
  if (args.servicePath || !args.packageName || !args.serviceName || !args.methodName) {
    return {
      servicePath: args.servicePath,
      serviceName: args.serviceName,
      methodName: args.methodName,
      packageName: args.packageName,
    };
  }

  const { service, method } = findMethod(
    args.protocol,
    args.packageName,
    args.serviceName,
    args.methodName,
  );

  if (args.protocol === "sdk") {
    return {
      packageName: args.packageName,
      serviceName: service.fullName,
      methodName: method.name,
    };
  }

  // grpc + grpc-web: rebuild servicePath from the fully-qualified method name.
  const lastDot = method.fullName.lastIndexOf(".");
  if (lastDot === -1) {
    throw new Error(
      `Cannot build servicePath: method ${method.name} has no proto package in fullName=${method.fullName}`,
    );
  }
  return {
    packageName: args.packageName,
    servicePath: computeServicePath(method.fullName),
  };
}

// Presentation cap for describe_* output. Shared enums can be huge — one
// StatusCode enum carries 260 values and was >90% of a describe_method
// response's tokens. The first values plus an explicit "+N more" marker keep
// the schema readable; generateDefaultJson always runs on the UNTRIMMED
// fields, so defaultBody is unaffected.
const ENUM_PREVIEW_VALUES = 15;

// Truncation is STRUCTURED, never in-band prose: a "… +N more" string inside
// enumValues looks like a legal enum member to an agent (and its absence from
// enumNumbers contradicts it). Consumers check enumValuesTruncated/Total.
type TrimmedFieldInfo = Omit<FieldInfo, "fields" | "map"> & {
  enumValuesTruncated?: boolean;
  enumValuesTotal?: number;
  fields?: TrimmedFieldInfo[];
  map?: NonNullable<FieldInfo["map"]> & {
    valueFields?: TrimmedFieldInfo[];
    valueEnumValuesTruncated?: boolean;
    valueEnumValuesTotal?: number;
  };
};

function trimFieldEnums(fields: FieldInfo[]): TrimmedFieldInfo[] {
  return fields.map((field) => {
    const next: TrimmedFieldInfo = { ...field, fields: undefined, map: undefined };
    if (field.enumValues && field.enumValues.length > ENUM_PREVIEW_VALUES) {
      const preview = field.enumValues.slice(0, ENUM_PREVIEW_VALUES);
      next.enumValues = preview;
      next.enumValuesTruncated = true;
      next.enumValuesTotal = field.enumValues.length;
      if (field.enumNumbers) {
        next.enumNumbers = Object.fromEntries(
          Object.entries(field.enumNumbers).filter(([key]) => preview.includes(key)),
        );
      }
    }
    if (field.fields) next.fields = trimFieldEnums(field.fields);
    else delete next.fields;
    if (field.map) {
      const map: NonNullable<TrimmedFieldInfo["map"]> = { ...field.map, valueFields: undefined };
      if (field.map.valueFields) map.valueFields = trimFieldEnums(field.map.valueFields);
      else delete map.valueFields;
      if (field.map.valueEnumValues && field.map.valueEnumValues.length > ENUM_PREVIEW_VALUES) {
        map.valueEnumValues = field.map.valueEnumValues.slice(0, ENUM_PREVIEW_VALUES);
        map.valueEnumValuesTruncated = true;
        map.valueEnumValuesTotal = field.map.valueEnumValues.length;
      }
      next.map = map;
    } else {
      delete next.map;
    }
    return next;
  });
}

function trimMethodEnums(method: ProtoMethod): Omit<ProtoMethod, "requestFields" | "responseFields"> & {
  requestFields: TrimmedFieldInfo[];
  responseFields: TrimmedFieldInfo[];
} {
  return {
    ...method,
    requestFields: trimFieldEnums(method.requestFields),
    responseFields: trimFieldEnums(method.responseFields),
  };
}

// Header names a protocol's transport adds itself, and the ones request signing adds (no value is shown).
const TRANSPORT_HEADERS: Record<Protocol, string[]> = {
  "grpc-web": ["content-type", "x-grpc-web", "x-user-agent"],
  grpc: ["content-type", "te", "user-agent"],
  sdk: [],
};
const SIGNING_HEADERS = ["x-requester-id", "x-hmac-timestamp", "x-hmac-signature"];

/**
 * client_plan_call: what call_method would do with these arguments, without calling the backend. Routing, URL,
 * default body and header NAMES with their source; the environment comes from the app (resolve_environment), the
 * method from the installed packages. Every problem call_method would stop on is listed instead of thrown.
 */
async function planCall(a: Record<string, unknown>, signal: AbortSignal) {
  const protocol = a.protocol as Protocol;
  if (!PROTOCOLS.includes(protocol)) throw typedError("INVALID_ARGS", "protocol is grpc-web, grpc or sdk");
  const problems: string[] = [];
  const want = environmentWant(a);
  const environmentName = want.environmentName ?? want.environmentId;
  const explicitUrl = typeof a.url === "string" && a.url.trim() ? a.url.trim() : undefined;
  let signing: SigningRequest | undefined;
  try {
    signing = signingRequest(a.hmac);
    if (signing && (protocol !== "grpc" || !environmentName)) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  if (!explicitUrl && !environmentName) problems.push("call_method requires either `url` or `environmentName` (or `environmentId`).");
  let environment: (AppEnvironment & { defaultHeaderNames?: string[] }) | undefined;
  let environmentError: unknown;
  if (environmentName) {
    try {
      environment = await resolveAppEnvironment(protocol, want, signal);
    } catch (err) {
      environmentError = withRetry(err, a);
      problems.push(err instanceof BridgeCallError ? `environment: ${err.message}` : `environment: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // The method: discovered as call_method discovers it, kept whole for its default body.
  let target: { packageName?: string; serviceName?: string; methodName?: string; servicePath?: string } = {};
  let defaultBody: unknown;
  try {
    const routing = resolveCallRouting({
      protocol,
      packageName: a.packageName as string | undefined,
      serviceName: a.serviceName as string | undefined,
      methodName: a.methodName as string | undefined,
      servicePath: a.servicePath as string | undefined,
    });
    target = routing;
    const methodName = a.methodName as string | undefined;
    if (!a.servicePath && methodName) {
      const discovered = !(a.packageName && a.serviceName) && protocol !== "sdk" ? discoverCallTarget(protocol, a.serviceName as string | undefined, methodName, a.packageName as string | undefined) : undefined;
      const packageName = (a.packageName as string | undefined) ?? discovered?.packageName;
      const serviceName = (a.serviceName as string | undefined) ?? discovered?.serviceFullName;
      if (packageName && serviceName) {
        const { service, method } = findMethod(protocol, packageName, serviceName, methodName);
        target = { ...routing, packageName, serviceName: service.fullName, methodName: method.name };
        defaultBody = generateDefaultJson(method.requestFields);
      }
    }
    if (protocol !== "sdk" && !target.servicePath) problems.push("no servicePath: give methodName (with packageName / serviceName when ambiguous) or servicePath");
    if (protocol === "sdk" && (!target.serviceName || !target.methodName)) problems.push("sdk calls need packageName, serviceName and methodName");
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  let body: string | undefined;
  if (typeof a.body === "string") {
    try {
      preflightJsonBody(a.body);
      body = a.body;
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  const baseUrl = explicitUrl ?? environment?.url ?? undefined;
  if (environmentName && environment && !baseUrl) problems.push(`Environment ${environmentName} has no URL variable`);
  const finalUrl = baseUrl && protocol !== "sdk" && target.servicePath ? `${baseUrl.replace(/\/+$/, "")}${target.servicePath}` : baseUrl;
  // Header names only, each with where it comes from; a name you typed wins over a default or an automatic one.
  const typed = Object.keys((a.headers as Record<string, string> | undefined) ?? {});
  const has = (name: string) => typed.some((k) => k.toLowerCase() === name.toLowerCase());
  const headers = [
    ...typed.map((name) => ({ name, source: "you" })),
    ...IDENTITY_HEADERS.filter((name) => !has(name)).map((name) => ({ name, source: "auto" })),
    ...(environment?.defaultHeaderNames ?? []).filter((name) => !has(name)).map((name) => ({ name, source: "default" })),
    ...(signing ? SIGNING_HEADERS.map((name) => ({ name, source: "signing" })) : []),
    ...TRANSPORT_HEADERS[protocol].map((name) => ({ name, source: "transport" })),
  ];
  const capability = signing ? "client.call_signed" : "client.call";
  return {
    dryRun: true,
    sent: false,
    ok: problems.length === 0,
    problems,
    // An environment that could not be told apart: its candidates and each one's ready call_method arguments.
    ...(environmentError instanceof BridgeCallError && environmentError.details ? { environmentDetails: environmentError.details } : {}),
    protocol,
    environment: environment ? { site: environment.site, name: environment.name, ...(environment.environmentId ? { environmentId: environment.environmentId } : {}), ...(environment.picked ? { picked: environment.picked } : {}) } : null,
    target,
    url: finalUrl ?? null,
    body: body ?? null,
    defaultBody: defaultBody ?? null,
    headers,
    signing: signing ? { variable: signing.variable, ...(signing.service ? { service: signing.service } : {}), signedBy: "the Penguin app, with the key in its keychain" } : null,
    permission: capability,
    note: "header values are never shown here; default headers (x-env-tag, authorization) are added by the Penguin app for that environment's own address",
  };
}

interface ProxyAnswer {
  status: number;
  headers: Record<string, string>;
  body_base64: string;
  error: string | null;
}

/**
 * One Client call run by the Penguin app: the AI permission check, the audit row and, with an environment, its
 * headers (TOKEN and the like) are added there, only for that environment's own address. Nothing here holds a
 * credential. grpc / sdk run the Client's sidecar in the app; grpc-web's HTTP goes through the app's proxy.
 */
async function appRpc(args: {
  protocol: Protocol;
  url: string;
  body: string;
  metadata: MetadataEntry[];
  environment?: AppEnvironment;
  servicePath?: string;
  packageName?: string;
  serviceName?: string;
  methodName?: string;
  signal: AbortSignal;
  /** Told the app's "open in Penguin" link of the call (the app recorded it). */
  onLink?: (link: string) => void;
  /**
   * grpc / sdk in one round trip: the environment as named (no `url`); the app resolves it, sends to its address and
   * records `view` with the call. Its answer's entry goes to `onEnvironment`; a refusal of the environment is thrown,
   * not an ERROR answer.
   */
  oneTrip?: { want: EnvironmentWant; view: Record<string, unknown>; onEnvironment: (environment: AppEnvironment) => void };
  /** call_method with trace: the app refuses a header the environment declares but leaves empty. */
  refuseEmptyHeaders?: boolean;
}): Promise<ResponseState> {
  const tool = bridgeTool("client_call");
  if (!tool) throw new Error("this Penguin MCP build has no client call tool");
  const want = args.oneTrip ? Object.fromEntries(Object.entries(args.oneTrip.want).filter(([, v]) => v !== undefined)) : undefined;
  const place = {
    protocol: args.protocol,
    ...(args.environment ? environmentArgs(args.environment) : want ?? {}),
    ...(args.refuseEmptyHeaders ? { refuseEmptyHeaders: true } : {}),
  };
  const options = { client: mcpClientName(), signal: args.signal };
  // The app's refusal before sending is the call's answer, not an ERROR response (`refusedBeforeSending`).
  let refused: unknown;
  const forward = async (toolArgs: Record<string, unknown>) => {
    try {
      return await forwardToBridgeWithMeta(tool, toolArgs, options);
    } catch (err) {
      if (refusedBeforeSending(err, !!args.oneTrip)) refused = err;
      throw err;
    }
  };
  if (args.protocol === "grpc-web") {
    const viaApp: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body == null ? undefined : Buffer.from(init.body as Uint8Array).toString("base64");
      const { data, meta } = await forward({
        ...place,
        request: {
          url,
          method: (init?.method ?? "POST").toUpperCase(),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          ...(body ? { bodyBase64: body } : {}),
        },
      });
      tellLink(meta, args.onLink);
      const answer = data as ProxyAnswer;
      if (answer.error) throw new TypeError(answer.error);
      const empty = answer.status === 204 || answer.status === 304;
      return new Response(empty ? null : Buffer.from(answer.body_base64 ?? "", "base64"), { status: answer.status, headers: answer.headers });
    };
    const response = await callGrpcWeb({
      url: args.url,
      servicePath: args.servicePath as string,
      body: args.body,
      metadata: args.metadata,
      packageName: args.packageName,
      loadModule: makeLoadModule("grpc-web"),
      fetch: viaApp,
    });
    if (refused) throw refused;
    return response;
  }
  const runner: SidecarRunner = async (_script, input) => {
    const answer = await forward({ ...place, input, ...(args.oneTrip ? { view: args.oneTrip.view } : {}) });
    tellLink(answer.meta, args.onLink);
    const output = answer.data as { code: number | null; stdout: string; stderr: string; environment?: AppEnvironment };
    if (output.environment) args.oneTrip?.onEnvironment(output.environment);
    return { code: output.code ?? 1, stdout: output.stdout, stderr: output.stderr };
  };
  const response = args.protocol === "grpc"
    ? await callGrpcNative(
        { url: args.url, servicePath: args.servicePath as string, body: args.body, metadata: args.metadata, packagesDir: protocolDir("grpc") },
        runner,
      )
    : await callSdk(
        {
          url: args.url,
          serviceName: args.serviceName as string,
          methodName: args.methodName as string,
          body: args.body,
          metadata: args.metadata,
          packagesDir: protocolDir("sdk"),
        },
        runner,
      );
  if (refused) throw refused;
  return response;
}

/** The app refused a traced call before sending: a header would go empty (refuseEmptyHeaders). */
function isEmptyHeaderRefusal(err: unknown): boolean {
  return err instanceof BridgeCallError && err.code === "EMPTY_HEADER";
}

// One round trip: the app's refusals of the named environment, before anything is sent (unknown or ambiguous, with
// candidates for withRetry; no address; client.read denied). Any other failure (sidecar timeout, the app gone mid-call)
// may come after sending, so it stays an ERROR answer with the request id and trace.
const ENVIRONMENT_REFUSALS = new Set(["INVALID_ARGS", "AMBIGUOUS_ENVIRONMENT", "NOT_FOUND", "PERMISSION_DENIED"]);

function refusedBeforeSending(err: unknown, oneTrip: boolean): boolean {
  return isEmptyHeaderRefusal(err) || (oneTrip && err instanceof BridgeCallError && ENVIRONMENT_REFUSALS.has(err.code));
}

/** The app's "open in Penguin" link on a call's answer (an older app sends none). */
function tellLink(meta: BridgeMeta | undefined, onLink: ((link: string) => void) | undefined): void {
  if (onLink && typeof meta?.openInPenguin === "string") onLink(meta.openInPenguin);
}

/**
 * call_method's decoded request and answer, added to the call the app recorded, so the owner opens it in Penguin as
 * it was (penguin://open/client?call=...). Best effort: a call is never failed for it.
 */
async function recordCallView(link: string, view: Record<string, unknown>, signal: AbortSignal): Promise<void> {
  const call = /[?&]call=([A-Za-z0-9-]{1,64})(?:&|$)/.exec(link)?.[1];
  const tool = bridgeTool("client_call_record");
  if (!call || !tool) return;
  try {
    await forwardToBridge(tool, { call, view }, { client: mcpClientName(), signal });
  } catch {
    // An older app, a denied app.open_view or an answer too large to record: the link still opens the request.
  }
}

function packageNameFromSpec(spec: string): string | null {
  return snsoftPackageNameFromSpec(spec);
}

/** `bridgeMeta`: a bridged tool's answer. Its data stays as the app sent it; `meta` joins structuredContent (as
 * `penguinMeta` when the data has its own `meta`), and the text is the JSON data (compact) plus a one-line summary,
 * or the summary alone with PENGUIN_MCP_RESULT_TEXT=summary for a client that reads structuredContent. */
function jsonResult(value: unknown, isError = false, bridgeMeta?: BridgeMeta) {
  const enriched = value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>), ...("hits" in (value as Record<string, unknown>) ? { stats: { rawBytesEstimate: Buffer.byteLength(JSON.stringify(value), "utf8"), sentBytesEstimate: Buffer.byteLength(JSON.stringify(value), "utf8"), compactRatio: 1, timingsMs: ((value as Record<string, unknown>).diagnostics as Record<string, unknown> | undefined)?.timingsMs ?? {} } } : {}) }
    : value;
  const data = Array.isArray(enriched) ? { items: enriched } : (enriched && typeof enriched === "object" ? enriched : { result: enriched });
  const structuredContent = bridgeMeta ? { ...data, [("meta" in data) ? "penguinMeta" : "meta"]: bridgeMeta } : data;
  const blocks = bridgeMeta
    ? [...(process.env.PENGUIN_MCP_RESULT_TEXT === "summary" ? [] : [JSON.stringify(enriched)]), bridgeSummaryText(enriched, bridgeMeta)]
    : [mcpResultText(enriched)];
  const hasTypedToolError = hasTypedMcpToolError(enriched);
  const { notice, meta, runtimeError } = generationExtras();
  return {
    isError: isError || hasTypedToolError || undefined,
    content: [...blocks, ...(notice ? [`[penguin] ${notice}`] : [])].map((text) => ({ type: "text" as const, text })),
    structuredContent,
    ...(meta ? { _meta: meta } : {}),
    ...(runtimeError ? { error: runtimeError, action: "restart_mcp_session" } : {}),
  };
}

// Update propagation (1.16.2): a long-lived stdio server keeps serving the
// old build after an app update. `_meta` carries the machine-readable
// signal on every call while outdated; the notice text is appended to
// `content` ONCE per session because a search result's text is replaced by
// a summary line, which would otherwise swallow the warning entirely.
function generationExtras() {
  const meta = generationMeta(generationState);
  const runtimeError = generationAction(generationState);
  const notice = !generationState.noticeDelivered ? generationNotice(generationState) : null;
  if (notice) generationState.noticeDelivered = true;
  return { notice, meta, runtimeError };
}

/** A plain-text answer (penguin_guide's Markdown), with the same update notice as jsonResult. */
function textResult(text: string) {
  const { notice, meta, runtimeError } = generationExtras();
  return {
    content: [text, ...(notice ? [`[penguin] ${notice}`] : [])].map((t) => ({ type: "text" as const, text: t })),
    ...(meta ? { _meta: meta } : {}),
    ...(runtimeError ? { error: runtimeError, action: "restart_mcp_session" } : {}),
  };
}

// tools/list order: by tier (0 the penguin_tools index, 1 entry points, 2 other reads, 3 writes / rare), then
// bridged tools (manifest order: grouped by module), this process's own tools, and anything else by name.
// Bridged tiers come from the manifest (src-tauri/src/ai_bridge/catalog.rs).
const BRIDGED_ORDER = new Map(BRIDGE_MANIFEST.tools.map((tool, index) => [tool.name, { tier: tool.tier, index }]));
const LOCAL_TIERS = new Map<string, number>([
  ["penguin_guide", 0], ["search_methods", 1], ["call_method", 1],
  ["list_packages", 2], ["list_methods", 2], ["describe_method", 2], ["describe_service", 2], ["package_status", 2],
  ["compare_environments", 2], ["client_plan_call", 2], ["stream_read", 2], ["mcp_health", 2], ["penguin_login_status", 2], ["penguin_update_status", 2],
  ["list_sls_targets", 2], ["plan_log_investigation", 2], ["list_evidence_notes", 2], ["evidence_doctor", 2],
  ["capture_log_investigation", 3], ["set_evidence_status", 3], ["repair_evidence", 3],
]);
const LOCAL_ORDER = new Map([...LOCAL_TIERS.keys()].map((name, index) => [name, index]));

/** Sort key: [tier, group, index]; compared element by element, then by name. */
function listedToolRank(name: string): [number, number, number] {
  const bridged = BRIDGED_ORDER.get(name);
  if (bridged) return [bridged.tier, 0, bridged.index];
  const local = LOCAL_TIERS.get(name);
  if (local !== undefined) return [local, 1, LOCAL_ORDER.get(name)!];
  return [2, 3, 0];
}

// Recorded at startup; refreshed by a single stat() per tool call.
const generationState = createGenerationState();
const generationManifestFile = manifestPath();
const generationMtime = { value: -1 };
let generationLease = acquireGenerationLease(generationManifestFile, generationState.startupBuildId);
const releaseGeneration = () => {
  if (generationLease === null) return;
  releaseGenerationLease(generationLease);
  generationLease = null;
};
process.once("exit", releaseGeneration);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    releaseGeneration();
    process.exit(0);
  });
}

// Cap the response body MCP returns to AI tools. Backend list endpoints can
// emit megabytes of JSON, which blows through context windows and triggers
// platform-side truncation that hides what was lost. A 32KB cap keeps even
// chatty responses survivable while preserving an explicit `truncated`
// signal the AI can use to ask for a narrower query.
const MAX_RESPONSE_BYTES = 32_000;

interface GuardedResponse extends ResponseState {
  truncated?: true;
  totalBytes?: number;
  hint?: string;
}

function applyResponseGuard(response: ResponseState): GuardedResponse {
  if (!response.body || response.body.length <= MAX_RESPONSE_BYTES) return response;
  return {
    ...response,
    body: response.body.slice(0, MAX_RESPONSE_BYTES),
    truncated: true,
    totalBytes: response.body.length,
    hint: `Response body truncated to ${MAX_RESPONSE_BYTES} bytes (original ${response.body.length}). Narrow the query or call against the live backend if you need the full payload.`,
  };
}

// Catch malformed JSON before we hand it off to the protocol client. The
// downstream errors (e.g. "Invalid JSON request body" from grpc-web-client,
// or whatever the Node SDK produces) lose the position info JSON.parse
// gives us — surfacing this here means the AI sees exactly what to fix.
function preflightJsonBody(body: string): void {
  try {
    JSON.parse(body);
  } catch (e) {
    const preview = body.length > 100 ? `${body.slice(0, 100)}…` : body;
    throw typedError("INVALID_ARGS",
      `Invalid JSON request body: ${e instanceof Error ? e.message : String(e)}. body starts: ${preview}`,
    );
  }
}

// Cross-package fuzzy match against installed services + methods. We try a
// few common shapes in priority order rather than rolling Levenshtein — for
// 10–50 installed packages this is plenty fast and gives interpretable
// scores the caller can reason about ("exact match" vs. "substring match").
interface SearchHit {
  protocol: Protocol;
  package: string;
  service: string;
  method: string;
  score: number;
  matchedOn: "method-exact" | "method-prefix" | "method-substring" | "service-substring" | "package-substring";
}

function scoreSearchHit(
  query: string,
  methodName: string,
  serviceName: string,
  packageName: string,
): { score: number; matchedOn: SearchHit["matchedOn"] } | null {
  const q = query.toLowerCase();
  const m = methodName.toLowerCase();
  const s = serviceName.toLowerCase();
  const p = packageName.toLowerCase();
  if (m === q) return { score: 100, matchedOn: "method-exact" };
  if (m.startsWith(q)) return { score: 90, matchedOn: "method-prefix" };
  if (m.includes(q)) return { score: 70, matchedOn: "method-substring" };
  if (s.includes(q)) return { score: 40, matchedOn: "service-substring" };
  if (p.includes(q)) return { score: 20, matchedOn: "package-substring" };
  return null;
}

function searchAllMethods(
  query: string,
  protocolFilter: Protocol | undefined,
  limit: number,
): SearchHit[] {
  const targets = protocolFilter ? [protocolFilter] : PROTOCOLS;
  const hits: SearchHit[] = [];
  for (const protocol of targets) {
    for (const pkg of listInstalledPackages(protocol)) {
      let services;
      try {
        services = parseServicesForPackage(protocol, pkg.name);
      } catch {
        // Parser may fail for half-installed packages — skip rather than
        // erroring out the whole search.
        continue;
      }
      for (const svc of services) {
        for (const method of svc.methods) {
          const scored = scoreSearchHit(query, method.name, svc.fullName, pkg.name);
          if (!scored) continue;
          hits.push({
            protocol,
            package: pkg.name,
            service: svc.fullName,
            method: method.name,
            score: scored.score,
            matchedOn: scored.matchedOn,
          });
        }
      }
    }
  }
  hits.sort((a, b) => b.score - a.score || a.method.localeCompare(b.method));
  return hits.slice(0, limit);
}

// Hash of every tool definition this build serves (name + input schema): the runtime manifest records it at install
// and mcp_health reports it, so a client can tell two builds' tool surfaces apart.
const MCP_CAPABILITY_HASH = capabilityHash(unhintedTools());

const server = new Server(
  { name: "penguin-mcp", version: process.env.PENGUIN_BUILD_ID || `0.0.1+${MCP_CAPABILITY_HASH.slice(0, 12)}` },
  {
    // listChanged: penguin_tools(module) turns a module's listed stubs into whole definitions (listedTools).
    capabilities: { tools: { listChanged: true } },
    // MCP initialize has no portable custom metadata field: capabilityHash rides in instructions so clients (and the
    // app's install probe) can read it before calling a tool.
    // `guide` (packages/mcp/skills/penguin/guide.txt): where to start, for the model; last, so every reader of the
    // fields above keeps working. Claude Code shows the model the first 4,096 characters of instructions.
    instructions: JSON.stringify({ capabilityHash: MCP_CAPABILITY_HASH, sessionId: mcpSessionId, clientConnectedAt: mcpClientConnectedAt, guide: PENGUIN_GUIDE }),
  },
);

// MCP annotations are hints for the client only: Penguin's own permissions decide what runs (owner 2026-11-29).
// Local tools that only read this machine; those that write here; those that send requests out.
const LOCAL_READ_HINT = new Set<string>([...LOCAL_READ_ONLY_TOOLS, "client_plan_call", "list_sls_targets", "plan_log_investigation", "list_evidence_notes", "evidence_doctor", STREAM_READ_TOOL.name]);
const LOCAL_WRITE_HINT = new Set(["capture_log_investigation", "set_evidence_status", "repair_evidence"]);
const REMOTE_CALL_HINT = new Set(["call_method", "compare_environments"]);

/** readOnly / destructive / openWorld hints, in one place: a tool's own annotations win; a bridged tool's come from
 * its manifest access and its module (local or remote); a local tool's from the sets above. */
function withHints<T extends { name: string; annotations?: Record<string, unknown> }>(tool: T): T {
  const bridged = listedBridgeTool(tool.name);
  let hints: Record<string, boolean> | undefined;
  if (bridged) {
    const module = bridged.capability.split(".")[0];
    const remote = (BRIDGE_MANIFEST.modules.find((m) => m.module === module)?.environment ?? "remote").startsWith("remote");
    hints = bridged.access === "read" ? { readOnlyHint: true, destructiveHint: false, openWorldHint: remote } : { readOnlyHint: false, openWorldHint: remote };
  } else if (LOCAL_READ_HINT.has(tool.name)) {
    hints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  } else if (LOCAL_WRITE_HINT.has(tool.name)) {
    hints = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  } else if (REMOTE_CALL_HINT.has(tool.name)) {
    hints = { readOnlyHint: false, openWorldHint: true };
  }
  if (!hints && !tool.annotations) return tool;
  const annotations: Record<string, unknown> = { ...hints, ...tool.annotations };
  // destructiveHint means nothing on a read-only tool (MCP spec; absent reads as false in Claude Code and Codex, KB
  // Phase 0): left out, it frees 24 B per read-only tool in tools/list.
  if (annotations.readOnlyHint === true) delete annotations.destructiveHint;
  return { ...tool, annotations };
}

/** Every tool this server serves, whole, in tools/list order: what a call's arguments are checked against, and the
 * source of penguin_tools' "mcp" module and of the definitions it hands out. */
function allTools() {
  return unhintedTools().map(withHints);
}

// tools/list on demand (session speed Phase 2, 2026-12-01; owner: first turn ≤80 KB, the 7 old log tools folded).
// Listed whole from the start: the index and guide, the composite tools, the playbooks' first tools and the checks.
// Every other tool is listed as a stub (its name, its first sentence, its hints, no arguments) until penguin_tools
// names it: that answer carries the full definitions, and tools/list then gives them whole (list_changed for the
// clients that re-read the list: Claude Code does). A call by name works either way; nothing is refused for being a
// stub, and Penguin's permissions decide what runs as before.
const CORE_TOOLS = new Set([
  "penguin_tools", "penguin_guide", "mcp_health", "penguin_login_status", "penguin_update_status",
  "call_method", "search_methods", "describe_method", "sites_list", "list_environments",
  "sls_find", "sls_logs", "sls_error_summary", "ops_pod_triage", "ops_env_changes", "ops_investigate",
  "jenkins_list_jobs", "jenkins_builds", "jenkins_console", "argocd_list_apps", "argocd_app", "grafana_alert_summary", "stream_read",
]);
/** Folded out of tools/list (owner 12-01, decision 3: sls_* covers them); still served by name. */
const FOLDED_TOOLS = new Set<string>(LOG_INVESTIGATION_TOOL_DEFS.map((tool) => tool.name));
/** Tools penguin_tools has handed out whole this session: tools/list lists them whole from then on. */
const expandedTools = new Set<string>();
const STUB_SUMMARY = 100;

/** A tool's first sentence, at most STUB_SUMMARY characters. */
function firstSentence(description: string): string {
  const end = description.search(/(?<!\be\.g|\bi\.e)\.(\s|$)/);
  const first = (end >= 0 ? description.slice(0, end + 1) : description).trim();
  return first.length <= STUB_SUMMARY ? first : `${first.slice(0, STUB_SUMMARY - 1).replace(/\s+\S*$/, "")}…`;
}

type ListedTool = ReturnType<typeof allTools>[number];
const isWhole = (name: string) => CORE_TOOLS.has(name) || expandedTools.has(name) || isLogInvestigationTool(name);

/** Stubs the playbooks lead to: listed with their required arguments' names and types (no descriptions), so a first
 *  call needs no penguin_tools round trip (session speed round 3: whole they would cost ~10.8 KB, these ~0.6 KB).
 *  vault_read_values is here for its `keys`: a client that only sees `{ type: "object" }` sends a list as text. */
const SIGNED_STUBS = new Set(["resolve_environment", "penguin_open", "argocd_pod", "jenkins_image_origin", "vault_read_values"]);
const SIGNED_ENUM_MAX = 12;

const SIGNED_ALL_MAX = 6;

/** `schema` cut to its argument names, each its type (and its values when few): every argument when it has few, else
 *  the required ones. */
function requiredOnly(schema: unknown): Record<string, unknown> {
  const s = (schema ?? {}) as { properties?: Record<string, { type?: unknown; enum?: unknown[]; items?: { type?: unknown } }>; required?: string[] };
  const required = (s.required ?? []).filter((name) => s.properties?.[name]);
  const all = Object.keys(s.properties ?? {});
  const names = all.length <= SIGNED_ALL_MAX ? all : required;
  const properties = Object.fromEntries(names.map((name) => {
    const p = s.properties![name]!;
    return [name, { type: p.type, ...(Array.isArray(p.enum) && p.enum.length <= SIGNED_ENUM_MAX ? { enum: p.enum } : {}), ...(p.type === "array" && p.items?.type ? { items: { type: p.items.type } } : {}) }];
  }));
  return { type: "object", properties, required };
}

/** tools/list: the core tools and those penguin_tools named whole, every other one a stub; the folded ones not at all. */
function listedTools(): ListedTool[] {
  return allTools()
    .filter((tool) => !FOLDED_TOOLS.has(tool.name))
    .map((tool) => (isWhole(tool.name) ? tool : {
      name: tool.name,
      description: firstSentence(tool.description ?? ""),
      inputSchema: SIGNED_STUBS.has(tool.name) ? requiredOnly(tool.inputSchema) : { type: "object" },
      ...("annotations" in tool ? { annotations: tool.annotations } : {}),
    } as ListedTool));
}

function unhintedTools() {
  return [
    ...LOG_INVESTIGATION_TOOL_DEFS,
    // Served by the running Penguin app (install_package, sites_*, ai_permissions_read, ...; never a delete, clear or uninstall).
    ...bridgeToolDefs(),
    STREAM_READ_TOOL,
    // Read-only by design: the AI never signs in or out (owner 2026-11-28), it only learns whether Penguin is signed in.
    {
      name: "penguin_login_status",
      description:
        "Whether Penguin is signed in with Lark (read-only): not_set_up, signed_in, needs_login or checking, and until when the sign-in counts. It never says who signed in. An AI cannot sign in or out: the person signs in in the Penguin window.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Penguin Lark sign-in status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // Read-only by design: the AI never downloads, installs or restarts Penguin (owner 2026-11-30), it only learns
    // whether an update is required and how far the person's update has come.
    {
      name: "penguin_update_status",
      description:
        "Whether Penguin must be updated before AI tools run again (read-only): state (not_set_up, up_to_date, update_required), this Penguin's version, the required version, what the update screen is doing (phase) and the download progress. While an update is required every other tool answers UPDATE_REQUIRED. An AI cannot download, install or restart: the person updates in the Penguin window.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Penguin update status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // Read-only by design: the Penguin Skill text, bundled into this server (penguin-guide.ts); no argument, no app data.
    {
      name: "penguin_guide",
      description:
        "The Penguin playbooks (read-only, no arguments): which tool to start with for calling a method and opening its log, why a pod failed, what changed in an environment, Jenkins builds and SLS searches, and the rules (never guess sites or ids, confirm writes, give openInPenguin links). Read it once when unsure where to start.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Penguin playbooks",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "mcp_health",
      description:
        "Lightweight liveness check with runtime paths. This tool deliberately avoids package, environment, and database scans so it remains responsive while another query is slow.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Penguin MCP health",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "search_methods",
      description:
        "Fuzzy-search installed @snsoft packages for a method by name. Returns the top matches with package/service/method paths, ranked by score. Pair with describe_method on the top hit to bridge from natural-language ('find the lookup national id one') to a callable method.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Substring to match against method, service, or package name" },
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Only packages of this kind (grpc-web, grpc or sdk); every kind when omitted." },
          limit: { type: "number", description: "Max hits (default 20)" },
        },
      },
    },
    {
      name: "list_packages",
      description:
        "List @snsoft packages installed under ~/.penguin/. Optional `protocol` filter (grpc-web | grpc | sdk).",
      inputSchema: {
        type: "object",
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Only packages of this kind (grpc-web, grpc or sdk); every kind when omitted." },
        },
      },
    },
    {
      name: "list_methods",
      description:
        "List services + methods exposed by a specific @snsoft package for a given protocol.",
      inputSchema: {
        type: "object",
        required: ["protocol", "packageName"],
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          packageName: { type: "string", description: "e.g. @snsoft/auth-grpc-web" },
        },
      },
    },
    {
      name: "describe_method",
      description:
        "Return one RPC method's full schema — request/response type names plus nested FieldInfo trees (name, type, repeated, optional, enumValues). SDK packages may be unavailable in Node when they require browser APIs or a missing dist/module directory; errors are explicit.",
      inputSchema: {
        type: "object",
        // packageName / serviceName are discovered from methodName when omitted (as call_method does).
        required: ["protocol", "methodName"],
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          packageName: { type: "string", description: "e.g. @snsoft/auth-grpc-web" },
          serviceName: {
            type: "string",
            description: "Short name (e.g. 'Auth') or fullName (e.g. 'pengvi.auth.Auth')",
          },
          methodName: {
            type: "string",
            description: "PascalCase or camelCase — match is case-insensitive",
          },
        },
      },
    },
    {
      name: "describe_service",
      description:
        "Return every method on a service with its full schema and defaultBody in one call — preferred over running describe_method N times when exploring a service. Pair with search_methods → describe_service → call_method for an efficient discover-and-invoke loop.",
      inputSchema: {
        type: "object",
        required: ["protocol", "packageName", "serviceName"],
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          packageName: { type: "string", description: "e.g. @snsoft/auth-grpc-web" },
          serviceName: {
            type: "string",
            description: "Short name (e.g. 'Auth') or fullName (e.g. 'pengvi.auth.Auth')",
          },
        },
      },
    },
    {
      name: "package_status",
      description:
        "Diagnose package install state — lists every package declared in .penguin config alongside what's actually present in ~/.penguin/<protocol>/node_modules, plus any installed packages that aren't declared. Useful when debugging 'why is this method missing?'",
      inputSchema: {
        type: "object",
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
        },
      },
    },
    {
      name: "compare_environments",
      description:
        "Invoke the same RPC across multiple environments and return all responses side-by-side. The AI can then diff them. Routing fields work the same as call_method.",
      inputSchema: {
        type: "object",
        required: ["protocol", "environmentNames"], // body defaults to {}
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          environmentNames: {
            type: "array",
            items: { type: "string" },
            description: "Two or more environment names from list_environments (or their environmentIds, which name one entry exactly)",
          },
          site: { type: "string", description: "The site of those environments (needed when several sites have the same name)" },
          packageName: { type: "string", description: "Required when using serviceName+methodName routing" },
          serviceName: { type: "string", description: "Short or fullName, e.g. 'Auth' or 'pengvi.auth.Auth'" },
          methodName: { type: "string", description: "Case-insensitive, e.g. 'lookupNationalId'" },
          servicePath: { type: "string", description: "Legacy/manual override (grpc-web/grpc only)" },
          body: { type: "string", description: "JSON-stringified request body" },
          headers: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "Extra HTTP headers applied to every environment",
          },
        },
      },
    },
    {
      name: "client_plan_call",
      description:
        "Dry run of call_method: nothing is sent to the backend. Takes call_method's arguments and answers what it would do: the resolved package / service / method (or servicePath), the environment (site, name), the final URL, your body checked or the method's generated defaultBody, every header NAME that would be sent with its source (you: typed; auto: requestId / x-penguin-id / reqId; default: the environment's headers the app adds, e.g. x-env-tag, authorization; signing: x-requester-id / x-hmac-*; transport: the protocol's own) — never a value — the permission the call runs under (client.call or client.call_signed), and the problems call_method would stop on.",
      inputSchema: {
        type: "object",
        required: ["protocol"],
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          environmentName: { type: "string", description: "Environment name from list_environments (as call_method takes it)." },
          environmentId: { type: "string", description: "The environment's environmentId from list_environments (as call_method takes it)." },
          site: { type: "string", description: "The environment's site, when several sites have that environment name." },
          url: { type: "string", description: "Explicit target URL instead of the environment's." },
          packageName: { type: "string", description: "Optional, auto-discovered from methodName, e.g. @snsoft/auth-grpc-web" },
          serviceName: { type: "string", description: "Optional disambiguator: short or full name, e.g. 'Auth'" },
          methodName: { type: "string", description: "Case-insensitive method name, e.g. 'lookupNationalId'" },
          servicePath: { type: "string", description: "Manual route instead of methodName (grpc-web / grpc only)" },
          body: { type: "string", description: "JSON-stringified request body to check; omit to get the method's defaultBody" },
          headers: { type: "object", additionalProperties: { type: "string", description: "Header value (never echoed back)" }, description: "Extra headers you would send; only their names come back." },
          hmac: {
            type: "object",
            required: ["variable"],
            additionalProperties: false,
            properties: {
              variable: { type: "string", description: "The environment's signing key variable, e.g. HMAC_PAYMENT_KEY" },
              service: { type: "string", description: "Requester id; default: the environment's HMAC_<NAME>_SERVICE" },
            },
            description: "Request signing as call_method takes it (grpc with environmentName only).",
          },
        },
      },
      annotations: { title: "Plan a Client call (dry run)", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "call_method",
      description:
        "Invoke an RPC method on the live backend in ONE call — when you already know a method name, call this directly; do NOT run search_methods/describe_method/resolve_environment first. `methodName` alone is enough (`packageName`/`serviceName` are auto-discovered across installed packages; an ambiguous name errors with the candidate list). `environmentName` is case-insensitive; the Penguin app resolves its url and adds its headers (x-env-tag, authorization) itself, so no token passes through here. Runs inside the Penguin app (open it first), governed by Penguin's AI permissions (client.call; client.call_signed with hmac). Errors are self-correcting: an unknown or ambiguous method / service / environment answers error.details { candidates, fix } and each candidate's retry (these arguments with what picks it): send the retry you mean. Two entries of one name on one site at one address, one adding x-env-tag: Penguin uses the one without it and says so in picked { environmentId, why, others }; the answer always names the entry by environmentId. The call carries the Client's identity headers requestId / x-penguin-id / reqId (one id; a typed one wins); the result's `headers` includes the real `x-penguin-id` that was sent — never guess or synthesize one. businessStatus reads the body: transport OK with a body status like STATUS_INTERNAL_ERROR is failed, not success. trace: true also finds the call's logs in one answer (see trace).",
      inputSchema: {
        type: "object",
        required: ["protocol"], // body defaults to {}
        properties: {
          protocol: { type: "string", enum: ["grpc-web", "grpc", "sdk"], description: "Package kind: grpc-web (@snsoft/*-grpc-web), grpc (@snsoft/*-grpc) or sdk (@snsoft/*-sdk)." },
          environmentName: {
            type: "string",
            description:
              "Environment name from list_environments. Resolves url + default headers (x-env-tag, authorization) automatically; explicit `url`/`headers` override the resolved values. Either this or `url` is required.",
          },
          environmentId: { type: "string", description: "The environment's environmentId from list_environments / resolve_environment / an earlier answer: names exactly one saved entry (wins over environmentName and site)." },
          site: { type: "string", description: "The environment's site (needed when several sites have that environment name)." },
          url: { type: "string", description: "Explicit target URL. Either this or `environmentName` is required. With `environmentName` it must be on that environment's own address (Penguin refuses any other)." },
          packageName: {
            type: "string",
            description:
              "Optional — auto-discovered from methodName across installed packages. Pass only to disambiguate, e.g. @snsoft/auth-grpc-web",
          },
          serviceName: { type: "string", description: "Optional disambiguator. Short or fullName, e.g. 'Auth'" },
          methodName: { type: "string", description: "Case-insensitive, e.g. 'lookupNationalId'" },
          servicePath: { type: "string", description: "Legacy/manual override (grpc-web/grpc only)" },
          body: {
            type: "string",
            description:
              "JSON-stringified request body, the method's request message in proto JSON (field names as describe_method lists them; describe_method / client_plan_call give a defaultBody). grpc-web: encoded with the package's generated client and POSTed to url + servicePath. grpc: serialized by @grpc/grpc-js to host:port + servicePath (url may be host:port or http(s)://host:port). sdk: passed as the argument of serviceName.methodName of the @snsoft/*-sdk package, url its base URL.",
          },
          headers: {
            type: "object",
            additionalProperties: { type: "string", description: "Header value" },
            description: "Extra headers, e.g. {x-env-tag: brazil, platform-id: 550}: HTTP headers for grpc-web, gRPC metadata for grpc, request headers for sdk. A name you give wins over the environment's default (x-env-tag, authorization) and over the identity headers. client_plan_call lists every header name a call would send.",
          },
          hmac: {
            type: "object",
            required: ["variable"],
            additionalProperties: false,
            properties: {
              variable: { type: "string", description: "The environment's signing key variable, e.g. HMAC_PAYMENT_KEY" },
              service: { type: "string", description: "Requester id; default: the environment's HMAC_<NAME>_SERVICE" },
            },
            description: "Request signing (HMAC), protocol grpc with environmentName only. The Penguin app signs with the key in its keychain (open Penguin first); the key never reaches this server. Governed by Penguin's AI permissions (client.call_signed).",
          },
          reason: { type: "string", maxLength: 500, description: "For signed calls: one sentence why, kept in Penguin's AI activity log." },
          trace: {
            type: "boolean",
            description: "true: call, then look its x-penguin-id up in the SLS logstores set for the environment's site and env (sls_find, a minute before to two after the call): trace { state found | notYet | failed, hits with openInPenguin, openInPenguin }. notYet: openInPenguin is the ready search and retryLogs the sls_find arguments to read the logs again later; the request is never sent again. Before sending, a header that would go empty (one you gave, or the environment's TOKEN / X_ENV_TAG left empty) stops the call: EMPTY_HEADER. Needs environmentName or environmentId.",
          },
        },
      },
    },
  ].sort((a, b) => {
    const rankA = listedToolRank(a.name);
    const rankB = listedToolRank(b.name);
    for (let i = 0; i < 3; i += 1) if (rankA[i] !== rankB[i]) return rankA[i] - rankB[i];
    return a.name.localeCompare(b.name);
  });
}

/** An Agent 任务 run (PENGUIN_AGENT_RUN_ID): only the app's read tools and the health / sign-in checks are listed or
 * served here; the app refuses any tool outside its own read-only list for the run too. */
const AGENT_RUN_LOCAL_TOOLS = new Set(["mcp_health", "penguin_login_status", "penguin_update_status", "penguin_guide"]);
function agentRunAllows(name: string): boolean {
  return AGENT_RUN_LOCAL_TOOLS.has(name) || listedBridgeTool(name)?.access === "read";
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: AGENT_RUN_ID ? listedTools().filter((tool) => agentRunAllows(tool.name)) : listedTools() }));

/**
 * penguin_tools with a module or query: each matched tool listed as a stub gets its whole definition (description and
 * inputSchema) in the answer, and tools/list lists it whole from then on; clients that re-read the list are told
 * (notifications/tools/list_changed). Without a filter the index stays short.
 */
function withDefinitions(index: unknown, args: Record<string, unknown>): unknown {
  const filtered = (typeof args.module === "string" && args.module.trim()) || (typeof args.query === "string" && args.query.trim());
  if (!filtered || !index || typeof index !== "object" || !Array.isArray((index as { modules?: unknown }).modules)) return index;
  const whole = new Map(allTools().map((tool) => [tool.name, tool]));
  const named: string[] = [];
  const modules = (index as { modules: unknown[] }).modules.map((module) => {
    const tools = (module as { tools?: unknown }).tools;
    if (!module || typeof module !== "object" || !Array.isArray(tools)) return module;
    return {
      ...(module as Record<string, unknown>),
      tools: tools.map((entry) => {
        const name = (entry as { name?: unknown })?.name;
        const tool = typeof name === "string" ? whole.get(name) : undefined;
        // Every time, not only the first: a client that ignores list_changed still lists the stub.
        if (!tool || CORE_TOOLS.has(tool.name) || (isLogInvestigationTool(tool.name) && !FOLDED_TOOLS.has(tool.name))) return entry;
        if (!FOLDED_TOOLS.has(tool.name)) named.push(tool.name);
        return { ...(entry as Record<string, unknown>), description: tool.description, inputSchema: tool.inputSchema };
      }),
    };
  });
  const fresh = named.filter((name) => !expandedTools.has(name));
  for (const name of fresh) expandedTools.add(name);
  if (fresh.length) server.sendToolListChanged().catch(() => undefined);
  return { ...(index as Record<string, unknown>), modules };
}

/** penguin_tools answers for the app's tools; the tools this process serves itself join as the module "mcp"
 * (same module / query filters), from the same definitions a call is checked against. */
function withLocalTools(index: unknown, args: Record<string, unknown>): unknown {
  if (!index || typeof index !== "object" || !Array.isArray((index as { modules?: unknown }).modules)) return index;
  const module = typeof args.module === "string" ? args.module : undefined;
  if (module && module !== "mcp") return index;
  const words = (typeof args.query === "string" ? args.query : "").toLowerCase().split(/\s+/).filter(Boolean);
  const tools = allTools()
    .filter((tool) => !BRIDGED_ORDER.has(tool.name))
    .filter((tool) => {
      const haystack = `${tool.name} ${tool.description ?? ""} mcp`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .map((tool) => {
      const tier = listedToolRank(tool.name)[0];
      const readOnly = (tool as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint;
      const description = tool.description ?? "";
      const end = description.indexOf(". ");
      return {
        name: tool.name,
        summary: end >= 0 ? description.slice(0, end + 1) : description,
        access: readOnly === true ? "read" : readOnly === false || tier >= 3 ? "write" : "read",
        tier,
        permission: "not in Penguin's AI permissions: served by the MCP process (the sign-in and terms gates apply)",
      };
    });
  if (!tools.length) return index;
  const entryTools = tools.filter((tool) => tool.tier <= 1).map((tool) => tool.name);
  return {
    ...(index as Record<string, unknown>),
    modules: [
      ...(index as { modules: unknown[] }).modules,
      { module: "mcp", purpose: `Tools the Penguin MCP process serves itself: installed @snsoft packages and calls (search_methods, call_method), streams, log investigation plans and evidence.`, environment: "local", entryTools, tools },
    ],
  };
}

/** A gate refused the call (Penguin's last sign-in / update state): a closed Penguin is started in the background so
 * the menu bar icon the answer points to is there (app-launch.ts; nothing is waited for). */
function refusedByGate(error: BridgeCallError) {
  const dir = bridgeDir();
  if (autoLaunchAllowed(dir)) startInBackgroundIfClosed(realLaunchDeps(dir, () => probeBridge(dir)));
  return jsonResult(error.toJSON(), true);
}

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  const a = args as Record<string, unknown>;
  checkGeneration(generationState, generationManifestFile, generationMtime);

  try {
    if (AGENT_RUN_ID && !agentRunAllows(name)) {
      return jsonResult(new BridgeCallError({ code: "AGENT_READ_ONLY", message_zh: `Agent 任务只能用只读工具，${name} 没有开放；什么都没做`, message_en: `An Agent task may use read-only tools only; ${name} is not open to it. Nothing was done.`, retryable: false }).toJSON(), true);
    }
    // Every tool but the health check and the sign-in state refuses while nobody is signed in to Penguin with Lark,
    // then until 使用须知 is accepted. Order: update → sign-in → terms. No network check here: a bridged Vault /
    // Argo CD / Jenkins / Grafana tool is refused in Rust (`authorize`) only while its own service is down.
    // 强制更新 first: while a newer Penguin is required every tool but the health check, the sign-in state and the
    // update state refuses, whatever the sign-in says (docs/upgrade/force-update-plan-2026-11-30.md).
    if (name === "penguin_update_status") return jsonResult(updateStatusResult(checkUpdate()));
    const updateBlock = updateRefusal(name);
    if (updateBlock) return refusedByGate(new BridgeCallError(updateBlock));
    if (name === "penguin_login_status") return jsonResult(loginStatusResult(checkLogin()));
    if (name !== "mcp_health") {
      const login = await waitForLogin();
      if (!login.open) return login.state === "checking" ? jsonResult(new BridgeCallError(login.error!).toJSON(), true) : refusedByGate(new BridgeCallError(login.error!));
      // 使用须知: after the sign-in; the AI cannot accept for the person.
      const terms = termsRefusal(name);
      if (terms) return refusedByGate(new BridgeCallError(terms));
      // Asked again: the requirement may have come in while the sign-in was being waited for.
      const updateAfterWait = updateRefusal(name);
      if (updateAfterWait) return refusedByGate(new BridgeCallError(updateAfterWait));
    }
    const bridged = listedBridgeTool(name);
    if (bridged) {
      // While the app waits for the owner's confirmation: MCP progress, when the client gave a progressToken.
      const progressToken = request.params._meta?.progressToken;
      const reporter = progressToken === undefined ? undefined : ownerWaitReporter((progress) => {
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, ...progress } }).catch(() => undefined);
      });
      try {
        const { data, meta } = await forwardToBridgeWithMeta(bridged, a, { client: mcpClientName(), signal: extra.signal, onStatus: reporter?.onStatus });
        return jsonResult(name === "penguin_tools" ? withDefinitions(withLocalTools(data, a), a) : data, false, meta);
      } finally {
        reporter?.stop();
      }
    }
    if (name === STREAM_READ_TOOL.name) {
      return jsonResult(await readStream(a, { client: mcpClientName(), signal: extra.signal }));
    }
    if (isLogInvestigationTool(name)) return jsonResult(await runLogEvidenceTool(name, a));
    // Local tools check their arguments against their own listed schema first: a missing or misnamed one is
    // INVALID_ARGS naming the field, never a raw Node error from deeper down (UAT 1.16.0).
    const localDef = allTools().find((tool) => tool.name === name);
    if (localDef) validateToolArgs(name, localDef.inputSchema as ToolInputSchema, a);
    if (name === "mcp_health") {
      const identity = runtimeIdentity({
        runtimeRoot: generationRoot(),
        capabilityHash: MCP_CAPABILITY_HASH,
        runningBuildId: generationState.startupBuildId,
        availableBuildId: generationState.currentBuildId,
        outdated: generationState.outdated,
      });
      return jsonResult({
        ...identity,
        configPath: configPath(),
        penguinRoot: penguinRoot(),
        cwd: process.cwd(),
        status: generationState.outdated ? "outdated" : "ok",
        // This handler is reachable only after the MCP client completed
        // initialize, so this is a local protocol gate — not proof that a
        // different client has loaded a newly-written config.
        // A health call is possible only after this process completed the
        // client's initialize handshake, so the active session is configured.
        configured: true,
        launcherHealthy: stableMcpLauncherHealthy(),
        // The Lark sign-in, state only (never who): every other tool refuses while it is not signed_in / not_set_up.
        login: checkLogin().state,
        update: checkUpdate().state,
        initializeHealthy: true,
        sessionId: mcpSessionId,
        clientConnectedAt: mcpClientConnectedAt,
        serverTimeUtc: new Date().toISOString(),
        clientRestartRequired: generationState.outdated,
        runtimeOutdated: generationState.outdated,
        // Always present so a user (or agent) checking health sees whether
        // this process is still serving a superseded build.
        serverGeneration: {
          ...identity.generation,
          ...(generationState.outdated ? { action: generationNotice(generationState) } : {}),
        },
      });
    }

    if (name === "penguin_guide") return textResult(PENGUIN_SKILL_MD);

    if (name === "search_methods") {
      const query = a.query as string;
      const protocolFilter = a.protocol as Protocol | undefined;
      const limit = Math.max(1, Math.min(100, (a.limit as number | undefined) ?? 20));
      if (!query || !query.trim()) {
        throw typedError("INVALID_ARGS", "search_methods requires a non-empty `query`.");
      }
      const hits = searchAllMethods(query.trim(), protocolFilter, limit);
      return jsonResult({ query, total: hits.length, hits });
    }

    if (name === "list_packages") {
      const protocol = a.protocol as Protocol | undefined;
      const all = (protocol ? [protocol] : PROTOCOLS).flatMap((p) =>
        listInstalledPackages(p).map((pkg) => ({ protocol: p, ...pkg })),
      );
      return jsonResult(all);
    }

    if (name === "list_methods") {
      const services = parseServicesForPackage(
        a.protocol as Protocol,
        a.packageName as string,
      );
      const summary = services.map((svc) => ({
        name: svc.name,
        fullName: svc.fullName,
        methods: svc.methods.map((m) => m.name),
        callability: serviceCallability(svc.fullName),
      }));
      return jsonResult(summary);
    }

    if (name === "describe_method") {
      // A missing packageName or serviceName is discovered as call_method does (an ambiguous name lists its candidates).
      let found: ReturnType<typeof discoverCallTarget> | undefined;
      try {
        found = a.packageName && a.serviceName
          ? undefined
          : discoverCallTarget(a.protocol as Protocol, a.serviceName as string | undefined, a.methodName as string, a.packageName as string | undefined);
      } catch (err) {
        throw withRetry(err, a);
      }
      const { service, method } = findMethod(
        a.protocol as Protocol,
        found?.packageName ?? (a.packageName as string),
        found?.serviceFullName ?? (a.serviceName as string),
        a.methodName as string,
      );
      // defaultBody seeds call_method — zero-valued JSON matching the request
      // schema. AI fills in the real values without having to guess field
      // names or nesting structure. Computed BEFORE enum trimming so defaults
      // stay exact.
      const defaultBody = generateDefaultJson(method.requestFields);
      return jsonResult({ service: service.fullName, ...trimMethodEnums(method), defaultBody });
    }

    if (name === "describe_service") {
      const service = findService(
        a.protocol as Protocol,
        a.packageName as string,
        a.serviceName as string,
      );
      // Synthesize defaultBody per method so the AI gets everything it needs
      // for follow-up call_method without further describe_method round trips.
      // defaultBody uses the untrimmed fields; the returned trees are trimmed.
      const methods = service.methods.map((m) => ({
        ...trimMethodEnums(m),
        defaultBody: generateDefaultJson(m.requestFields),
      }));
      return jsonResult({
        service: service.fullName,
        callability: serviceCallability(service.fullName),
        methodCount: methods.length,
        methods,
      });
    }

    if (name === "package_status") {
      const protocol = a.protocol as Protocol | undefined;
      const cfg = readConfig();
      const targets = protocol ? [protocol] : PROTOCOLS;
      const out = targets.map((p) => {
        const declared = getSection(cfg, p).packages ?? [];
        const installed = listInstalledPackages(p);
        const installedMap = new Map(installed.map((i) => [i.name, i.version]));

        const declaredStatus = declared.map((spec) => {
          const name = packageNameFromSpec(spec);
          const installedVersion = name ? installedMap.get(name) : undefined;
          return {
            spec,
            name,
            installed: installedVersion !== undefined,
            installedVersion: installedVersion ?? null,
          };
        });

        const declaredNames = new Set(
          declaredStatus.map((d) => d.name).filter((n): n is string => Boolean(n)),
        );
        const unmanaged = installed
          .filter((i) => !declaredNames.has(i.name))
          .map((i) => ({ name: i.name, version: i.version }));

        return { protocol: p, declared: declaredStatus, unmanaged };
      });
      return jsonResult(out);
    }

    if (name === "compare_environments") {
      const protocol = a.protocol as Protocol;
      validateCompareEnvironmentNames(a.environmentNames);
      const envNames = a.environmentNames as string[];
      const body = (a.body as string) ?? "{}";
      preflightJsonBody(body);
      const headers = a.headers as Record<string, string> | undefined;
      const site = typeof a.site === "string" && a.site.trim() ? a.site.trim() : undefined;
      // Resolve routing once — the same RPC is invoked across every env.
      let routing: ReturnType<typeof resolveCallRouting>;
      try {
        routing = resolveCallRouting({
          protocol,
          packageName: a.packageName as string | undefined,
          serviceName: a.serviceName as string | undefined,
          methodName: a.methodName as string | undefined,
          servicePath: a.servicePath as string | undefined,
        });
      } catch (err) {
        throw withRetry(err, a);
      }

      const results = await Promise.all(
        envNames.map(async (envName) => {
          let environment: AppEnvironment;
          // An entry of environmentNames may be an environmentId (list_environments gives each one's).
          const want: EnvironmentWant = /^(grpc-web|grpc|sdk):/.test(envName) ? { environmentId: envName } : { environmentName: envName, ...(site ? { site } : {}) };
          try {
            environment = await resolveAppEnvironment(protocol, want, extra.signal);
          } catch (err) {
            return { environment: envName, error: err instanceof BridgeCallError ? err.toJSON() : String(err) };
          }
          if (!environment.url) return { environment: envName, error: `Environment ${envName} has no URL variable` };
          // Each environment gets its own correlation id — same as separate
          // desktop-UI sends would each generate their own.
          const { headers: sent, sentId } = withIdentityHeaders(headers, generatePenguinRequestId());
          try {
            const response = await appRpc({ protocol, url: environment.url, body, metadata: asMetadata(sent), environment, ...routing, signal: extra.signal });
            const guarded = applyResponseGuard(response);
            return {
              environment: envName,
              site: environment.site,
              ...(environment.environmentId ? { environmentId: environment.environmentId } : {}),
              ...(environment.picked ? { picked: environment.picked } : {}),
              url: environment.url,
              response: { ...guarded, headers: attachRequestId(guarded.headers, PENGUIN_REQUEST_ID_HEADER, sentId) },
            };
          } catch (err) {
            return {
              environment: envName,
              url: environment.url,
              error: err instanceof BridgeCallError ? err.toJSON() : err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );
      return jsonResult({ protocol, results });
    }

    if (name === "client_plan_call") {
      return jsonResult(await planCall(a, extra.signal));
    }

    if (name === "call_method") {
      const protocol = a.protocol as Protocol;
      const want = environmentWant(a);
      const environmentName = want.environmentName ?? want.environmentId;
      const explicitUrl = a.url as string | undefined;
      const signing = signingRequest(a.hmac);
      if (signing && (protocol !== "grpc" || !environmentName)) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
      requireCallTarget(explicitUrl, environmentName);
      // One bridge round trip (grpc / sdk naming an environment, no url, unsigned): the app resolves the environment,
      // sends to its own address and records the call with its view. grpc-web needs the address to build its request.
      const oneTrip = !signing && !explicitUrl && !!environmentName && protocol !== "grpc-web";
      let environment: AppEnvironment | undefined;
      let routing: ReturnType<typeof resolveCallRouting>;
      try {
        environment = environmentName && !oneTrip ? await resolveAppEnvironment(protocol, want, extra.signal) : undefined;
        routing = resolveCallRouting({
          protocol,
          packageName: a.packageName as string | undefined,
          serviceName: a.serviceName as string | undefined,
          methodName: a.methodName as string | undefined,
          servicePath: a.servicePath as string | undefined,
        });
      } catch (err) {
        // An ambiguous environment or method: every candidate with these arguments ready to send again.
        throw withRetry(err, a);
      }
      const url = explicitUrl ?? environment?.url ?? (oneTrip ? "" : undefined);
      if (url === undefined || (!url && !oneTrip)) throw typedError("NOT_FOUND", `Environment ${environmentName} has no URL variable`);
      const trace = a.trace === true;
      if (trace && !environmentName) throw typedError("INVALID_ARGS", "trace needs environmentName or environmentId: its logs are looked up in that environment's site and env");
      // trace: a header that would go empty is said before anything is sent (nothing is sent for nothing); one the
      // environment declares but leaves empty is refused by the app (refuseEmptyHeaders).
      const empty = trace ? emptyHeaders(a.headers as Record<string, unknown> | undefined) : [];
      if (empty.length) throw emptyHeadersError(empty);
      const { headers, sentId } = withIdentityHeaders(a.headers as Record<string, string> | undefined, generatePenguinRequestId());
      const metadata = asMetadata(headers);
      const body = (a.body as string) ?? "{}";
      preflightJsonBody(body);
      const view = { packageName: routing.packageName, serviceName: routing.serviceName, methodName: routing.methodName, servicePath: routing.servicePath, body };
      const startedAt = Date.now();
      let openInPenguin: string | undefined;
      const onLink = (link: string) => { openInPenguin = link; };
      let result: ResponseState;
      try {
        result = signing
          ? await signedCall(url, routing.servicePath as string, body, metadata, signedSidecarRunner(environment!, signing, typeof a.reason === "string" ? a.reason : undefined, extra.signal, onLink, trace))
          : await appRpc({
              protocol, url, body, metadata, environment, ...routing, signal: extra.signal, onLink, refuseEmptyHeaders: trace,
              ...(oneTrip ? { oneTrip: { want, view: stripUndefined(view), onEnvironment: (e: AppEnvironment) => { environment = e; } } } : {}),
            });
      } catch (err) {
        throw withRetry(err, a);
      }
      const endedAt = Date.now();
      // One round trip that failed after the app resolved the environment (its answer never came): look it up again so
      // the answer still names it and trace finds the call's logs.
      if (oneTrip && !environment) environment = await resolveAppEnvironment(protocol, want, extra.signal).catch(() => undefined);
      const guarded = applyResponseGuard(result);
      // In one round trip the view went with the call; otherwise it is added to the call the app recorded.
      if (openInPenguin && !oneTrip) {
        await recordCallView(openInPenguin, { ...view, environmentName: environment?.name, site: environment?.site, response: guarded }, extra.signal);
      }
      return jsonResult({
        ...guarded,
        environment: environment?.name,
        site: environment?.site,
        ...(environment?.environmentId ? { environmentId: environment.environmentId } : {}),
        // The app chose this entry among several of that name on the site (owner rule A): why, and the others' ids.
        ...(environment?.picked ? { picked: environment.picked } : {}),
        url: url || environment?.url,
        headers: attachRequestId(guarded.headers, PENGUIN_REQUEST_ID_HEADER, sentId),
        // The owner opens this call in Penguin (a new Client tab with its answer; nothing is sent again).
        ...(openInPenguin ? { openInPenguin } : {}),
        // What the body says: transport OK is not success when the body's own status failed.
        businessStatus: businessStatus(guarded.body),
        ...(trace && environment ? { trace: await traceCall(environment, sentId, traceWindow(startedAt, endedAt), extra.signal) } : {}),
      });
    }

    throw Object.assign(new Error(`capability not implemented: ${name}`), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  } catch (err) {
    if (err instanceof BridgeCallError) return jsonResult(err.toJSON(), true);
    return jsonResult({ error: normalizeToolError(err) }, true);
  }
});

/**
 * call_method's trace: the call's x-penguin-id looked up once with the app's own sls_find over the environment's site
 * and env (the logstores the owner set there, read in parallel; id fields, then the quoted id in full text). The
 * call was already sent: a lookup that fails or finds nothing yet never fails or repeats the call.
 */
async function traceCall(environment: AppEnvironment, id: string, window: { from: number; to: number }, signal: AbortSignal): Promise<Record<string, unknown>> {
  const args = { site: environment.site, env: environment.name, id, ...window };
  const tool = bridgeTool("sls_find");
  try {
    if (!tool) throw new Error("this Penguin MCP build has no sls_find tool");
    return traceFromFind((await forwardToBridgeWithMeta(tool, args, { client: mcpClientName(), signal })).data, args);
  } catch (err) {
    return traceFailed(err, args);
  }
}

/** The MCP client's name and version, for Penguin's AI activity log. */
function mcpClientName(): string {
  const info = server.getClientVersion();
  return info ? `${info.name} ${info.version}`.slice(0, 120) : "penguin-mcp";
}

/** A signed native gRPC call; the app's EMPTY_HEADER refusal (trace) is the call's answer, not an ERROR response. */
async function signedCall(url: string, servicePath: string, body: string, metadata: MetadataEntry[], runner: SidecarRunner): Promise<ResponseState> {
  let refused: unknown;
  const result = await callGrpcNative({ url, servicePath, body, metadata, packagesDir: protocolDir("grpc") }, async (...run) => {
    try {
      return await runner(...run);
    } catch (err) {
      if (isEmptyHeaderRefusal(err)) refused = err;
      throw err;
    }
  });
  if (refused) throw refused;
  return result;
}

const stripUndefined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The native gRPC sidecar, run by the Penguin app with the signing key from its keychain. */
function signedSidecarRunner(
  environment: AppEnvironment,
  signing: SigningRequest,
  reason: string | undefined,
  signal: AbortSignal,
  onLink?: (link: string) => void,
  refuseEmptyHeaders?: boolean,
): SidecarRunner {
  return async (_script, input) => {
    const tool = bridgeTool("client_call_signed");
    if (!tool) throw new Error("this Penguin MCP build has no signed-call tool");
    const { data, meta } = await forwardToBridgeWithMeta(
      tool,
      { input, ...environmentArgs(environment), variable: signing.variable, ...(signing.service ? { service: signing.service } : {}), ...(reason ? { reason } : {}), ...(refuseEmptyHeaders ? { refuseEmptyHeaders: true } : {}) },
      { client: mcpClientName(), signal },
    );
    tellLink(meta, onLink);
    const output = data as { code: number | null; stdout: string; stderr: string };
    return { code: output.code ?? 1, stdout: output.stdout, stderr: output.stderr };
  };
}

// Silence the unused-import warning while keeping EnvironmentEntry in the
// public surface — downstream tooling may want to import it from this module.
export type { EnvironmentEntry };

const transport = new StdioServerTransport();
await server.connect(transport);
