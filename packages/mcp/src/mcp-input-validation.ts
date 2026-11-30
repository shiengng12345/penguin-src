export interface ServiceNameLike {
  name: string;
  fullName: string;
}

export function serviceNameMatches(service: ServiceNameLike, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  return service.name.toLowerCase() === normalized || service.fullName.toLowerCase() === normalized;
}

export interface MethodCandidate {
  packageName: string;
  serviceName: string;
  method: string;
}

type MethodService = ServiceNameLike & { methods: Array<{ name: string }> };

/**
 * The one service across `packages` that has `methodName` (any case), narrowed to `serviceName` when given;
 * undefined when none has it. A name in more than one service throws with every candidate: Penguin never guesses.
 */
export function findMethodTarget(
  packages: Array<{ packageName: string; services: MethodService[] }>,
  methodName: string,
  serviceName?: string,
): MethodCandidate | undefined {
  const lowered = methodName.toLowerCase();
  const found = new Map<string, MethodCandidate>();
  for (const { packageName, services } of packages) {
    for (const svc of services) {
      if (serviceName && !serviceNameMatches(svc, serviceName)) continue;
      const method = svc.methods.find((m) => m.name.toLowerCase() === lowered);
      // One service parsed twice (a _connect.d.ts in dist/cjs and dist/esm) is one candidate, not two.
      if (method) found.set(`${packageName}\u0000${svc.fullName}`, { packageName, serviceName: svc.fullName, method: method.name });
    }
  }
  const candidates = [...found.values()];
  if (candidates.length <= 1) return candidates[0];
  throw Object.assign(
    new Error(
      `Method ${methodName} is in ${candidates.length} services: ${candidates.map((c) => JSON.stringify(c)).join(", ")}. Pick one and pass packageName and serviceName with methodName.`,
    ),
    {
      code: "AMBIGUOUS_METHOD",
      details: { candidates },
      remediation: "Retry with packageName and serviceName from one of details.candidates.",
    },
  );
}

/** Typed error: INVALID_ARGS for wrong input, NOT_FOUND for a missing record (INTERNAL stays for Penguin's own bugs). */
export function typedError(code: "INVALID_ARGS" | "NOT_FOUND", message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function validateCompareEnvironmentNames(names: unknown): void {
  if (!Array.isArray(names) || names.length < 2) throw typedError("INVALID_ARGS", "compare_environments requires at least two environment names in `environmentNames`");
}

export function serviceCallability(fullName: string): { routable: boolean; reason?: string } {
  if (fullName === "grpc.health.v1.Health") {
    return { routable: false, reason: "gateway does not route grpc.health.v1.Health" };
  }
  return { routable: true };
}

// call_method requires a target: either an explicit url or an environmentName
// to resolve one from. Neither present is a caller error, not a runtime one.
export function requireCallTarget(url: string | undefined, environmentName: string | undefined): void {
  if (!url && !environmentName) {
    throw typedError("INVALID_ARGS", "call_method requires either `url` or `environmentName`.");
  }
}

// Request signing (HMAC) happens in the Penguin app: the key stays in the
// app's keychain entry and reaches its native gRPC child on stdin. This
// server forwards a signed call to the app over the AI bridge, naming the key
// by its environment variable only. Anything else asking for signing is
// refused, never sent unsigned.
export const MCP_SIGNING_REFUSAL =
  "Request signing (HMAC) works only inside the Penguin app: pass `hmac` as {\"variable\": \"HMAC_<NAME>_KEY\", \"service\"?: \"<requester id>\"} with protocol `grpc` and an `environmentName`, and the app signs with the key it keeps in this machine's keychain. Nothing was sent.";

export interface SigningRequest {
  variable: string;
  service?: string;
}

const KEY_VARIABLE = /^(HMAC_[A-Za-z0-9_]+_KEY|[A-Za-z0-9_]+_HMAC_KEY)$/i;

/** `undefined`/`false`: no signing. A valid object: signed in the app. Anything else throws. */
export function signingRequest(hmac: unknown): SigningRequest | undefined {
  if (hmac === undefined || hmac === false) return undefined;
  if (!hmac || typeof hmac !== "object" || Array.isArray(hmac)) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
  const { variable, service, ...rest } = hmac as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
  if (typeof variable !== "string" || variable.length > 128 || !KEY_VARIABLE.test(variable)) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
  if (service !== undefined && (typeof service !== "string" || !service.trim() || service.length > 128)) throw typedError("INVALID_ARGS", MCP_SIGNING_REFUSAL);
  return service === undefined ? { variable } : { variable, service: service.trim() };
}

// Stamp the correlation id onto a header map, always overriding whatever was
// already there under that key — used both to build the outgoing request
// metadata and to echo the same id back onto the returned response headers,
// so the AI never has to guess or re-derive it.
export function attachRequestId(
  headers: Record<string, string> | undefined,
  headerName: string,
  requestId: string,
): Record<string, string> {
  return { ...headers, [headerName]: requestId };
}

interface PropertySchema {
  type?: string | string[];
  enum?: readonly unknown[];
  maxLength?: number;
}

export interface ToolInputSchema {
  required?: readonly string[];
  properties?: Record<string, PropertySchema>;
}

function typeMatches(value: unknown, type: string): boolean {
  if (type === "integer") return Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return !!value && typeof value === "object" && !Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

/** A caller mistake, typed so the AI corrects its request (never a raw Node error). */
export function invalidArgs(tool: string, problems: string[]): Error {
  return Object.assign(new Error(`${tool}: ${problems.join("; ")}`), {
    code: "INVALID_ARGS",
    details: { problems },
    remediation: `correct the named arguments of ${tool} (see its input schema) and retry`,
  });
}

/**
 * Checks the top-level arguments against the tool's own listed schema: required present and non-blank, declared
 * type, enum and maxLength. Unknown argument names are named only alongside a real problem (a misnamed field).
 */
export function validateToolArgs(tool: string, schema: ToolInputSchema, args: Record<string, unknown>): void {
  const properties = schema.properties ?? {};
  const problems: string[] = [];
  for (const key of schema.required ?? []) {
    const value = args[key];
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) problems.push(`\`${key}\` is required`);
  }
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key];
    // null is "not given"; false too for an object option (hmac: false means no signing).
    if (!property || value === undefined || value === null) continue;
    if (value === false && [property.type].flat().includes("object")) continue;
    const types = property.type === undefined ? [] : [property.type].flat();
    if (types.length > 0 && !types.some((type) => typeMatches(value, type))) {
      problems.push(`\`${key}\` must be ${types.join(" or ")}`);
      continue;
    }
    if (property.enum && !property.enum.includes(value)) problems.push(`\`${key}\` must be one of ${property.enum.join(", ")}`);
    if (typeof value === "string" && property.maxLength !== undefined && value.length > property.maxLength) {
      problems.push(`\`${key}\` is ${value.length} characters; at most ${property.maxLength}`);
    }
  }
  if (problems.length === 0) return;
  const unknown = Object.keys(args).filter((key) => !(key in properties));
  if (unknown.length > 0) problems.push(`unknown argument${unknown.length > 1 ? "s" : ""} ${unknown.map((key) => `\`${key}\``).join(", ")}`);
  throw invalidArgs(tool, problems);
}
