import type { WireRecord } from "@penguin/core"
// The Client's data shapes and the pure helpers over them. Calls run on this machine: penguinClientApi.ts answers
// every call through Penguin's own sidecar, proxy, package and storage code. Nothing about a request is kept but the
// open tabs (in Penguin's app storage); there is no server history, saved request or share link here.

export type ClientProtocol = 'grpc' | 'grpc-web' | 'sdk'
/** The wire transport of a `grpc-web` request: old services use gRPC-Web, new ones Connect. Not a protocol. */
export type ClientTransport = 'grpc-web' | 'connect'

export interface ClientPackageRef {
  name: string
  version: string
}

/** One package installed on this machine, for one protocol. */
export interface ClientPinnedPackage {
  protocol: ClientProtocol
  package: ClientPackageRef
}

/** The installer list with how fresh it is. */
export interface ClientRegistryListing {
  packages: ClientRegistryPackage[]
  /** When the listed packages were read (unix ms), or null. */
  freshAsOf: number | null
  stale: boolean
  /** A registry read is running: ask again shortly. */
  refreshing: boolean
  /** Some package is not known yet, or failed. */
  partial: boolean
  errors: Array<{ name: string; code: string }>
  revision: number
}

export function registryListing(packages: ClientRegistryPackage[], meta: Record<string, unknown>): ClientRegistryListing {
  const errors = Array.isArray(meta.errors)
    ? meta.errors.filter((error): error is { name: string; code: string } => typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string' && typeof (error as { code?: unknown }).code === 'string')
    : []
  return {
    packages: Array.isArray(packages) ? packages : [],
    freshAsOf: typeof meta.fresh_as_of === 'number' ? meta.fresh_as_of : null,
    stale: meta.stale === true,
    refreshing: meta.refreshing === true,
    partial: meta.partial === true,
    errors,
    revision: typeof meta.revision === 'number' ? meta.revision : 0,
  }
}

/** One package's versions and branches in the registry. */
export interface ClientRegistryPackage {
  name: string
  latest_version: string
  newest_version: string
  description: string | null
  /** dist-tags (branches), newest build first, `latest` excluded. */
  tags: string[]
  versions: string[]
  dist_tags: Record<string, string>
  /** When a tagged version was published (the packument's `time`), by tag; absent when the registry gives none. */
  dist_tag_times?: Record<string, string>
}

export interface ClientPackageSelection {
  package_name: string
  protocol: string
  version: string
}

export interface ClientPackageInstalled {
  selection: ClientPackageSelection
}

export interface ClientMetadataInput {
  key: string
  value?: string
  enabled?: boolean
}

export interface ClientRequestDefinition {
  protocol: ClientProtocol
  package: ClientPackageRef
  connection_id?: string
  url: string
  service_path?: string
  /** `grpc-web` only. Tabs from before it have none: gRPC-Web. */
  transport?: ClientTransport
  service_name?: string
  method_name?: string
  method_full_name?: string
  body: string
  metadata: ClientMetadataInput[]
  /** Request-level `{{var}}` overrides (highest precedence). */
  variables?: ClientVariable[]
  timeout_ms?: number
  /** Request signing on this request (native gRPC). Older requests have none of these: off. */
  hmac_enabled?: boolean
  /** Typed or `{{ NAME }}`. Goes on the wire as x-requester-id. Not the RPC service_name. */
  signing_service?: string
  /** A reference to the key; never the key. */
  signing_key?: ClientSigningKey
}

/** `{{ NAME }}` of a value of the chosen environment. */
export interface ClientSigningKey {
  variable: string
}

export interface ClientFieldInfo {
  name: string
  type: string
  repeated: boolean
  optional: boolean
  fields?: ClientFieldInfo[]
  enumValues?: string[]
  /** A map field: its `type` is the word `map`. */
  map?: { keyType: string; valueType: string; valueFields?: ClientFieldInfo[]; valueEnumValues?: string[] }
}

export interface ClientMethod {
  name: string
  fullName: string
  requestType: string
  responseType: string
  requestFields: ClientFieldInfo[]
  responseFields: ClientFieldInfo[]
  defaultBody?: string
  requestStream?: boolean
  responseStream?: boolean
}

export interface ClientService {
  name: string
  fullName: string
  methods: ClientMethod[]
}

export interface ClientVariable {
  key: string
  value: string
}

/** A site and an environment, by code. */
export interface EnvironmentPair {
  site: string
  environment: string
}

/** The values of one site and environment (one row per pair). */
export interface ClientEnvironment {
  id: string
  /** Always null here: every row has its pair. */
  name: string | null
  site_code: string | null
  environment_code: string | null
  color: string
  variables: ClientVariable[]
  version: number
}

export type ClientOutcome = 'COMPLETED' | 'TIMED_OUT' | 'CANCELLED' | 'FAILED'

/** One call's result. */
export interface ClientCallRecord {
  /** The call id (the cancel key). */
  call_id: string
  request_id?: string
  connection_id?: string
  protocol: string
  package_name: string
  package_version: string
  target_url: string
  operation: string
  request: Record<string, unknown>
  outcome: ClientOutcome
  status: string
  status_code: number
  error: string | null
  body: string
  body_truncated: boolean
  headers: Record<string, string>
  duration_ms: number
  created_at_ms: number
  egress_denied?: string[]
  /** The identity header the call added (never in `request`). Check with {@link parseSentIdentityHeaders}. */
  sent_identity_headers?: SentIdentityHeaders
  /** Request signing was on for this call. */
  hmac_enabled?: boolean
  /** The call was signed: signed, never verified. */
  signed?: boolean
  /** Every header sent and received, as on the wire (「请求详情」); absent when the call never left. */
  wire?: WireRecord
}

export type IdentityHeaderSource = 'user' | 'auto'

/**
 * What a call sent as `requestId` / `x-penguin-id` / `reqId` (the identity headers, owner 2026-11-23).
 * `source` says whether the user typed it or the call added it (`auto`: one fresh id shared by all three).
 */
export const IDENTITY_HEADER_NAMES = ['requestId', 'x-penguin-id', 'reqId'] as const
export type IdentityHeaderName = (typeof IDENTITY_HEADER_NAMES)[number]

export type SentIdentityHeaders = Record<IdentityHeaderName, string | null> & { source: Record<IdentityHeaderName, IdentityHeaderSource> }

/** The record's `sent_identity_headers`, or null when it is missing or malformed. */
export function parseSentIdentityHeaders(value: unknown): SentIdentityHeaders | null {
  if (!isObject(value) || !isObject(value.source)) return null
  const source = value.source
  for (const name of IDENTITY_HEADER_NAMES) {
    const header = value[name]
    if (header !== null && typeof header !== 'string') return null
    if (source[name] !== 'user' && source[name] !== 'auto') return null
  }
  const pick = <T>(from: Record<string, unknown>) => Object.fromEntries(IDENTITY_HEADER_NAMES.map((name) => [name, from[name]])) as Record<IdentityHeaderName, T>
  return { ...pick<string | null>(value), source: pick<IdentityHeaderSource>(source) }
}

/** The network check (⌘I) of the open tab's target, measured from this machine. */
export interface ClientNetworkCheck {
  url: string
  target: string
  scope: 'PUBLIC' | 'PRIVATE' | 'LOOPBACK' | null
  reachable: boolean
  attempts_ms: number[]
  attempts: number
  latency_ms: number | null
  download_bytes: number
  download_mbps: number | null
  error: string | null
}

export interface ClientExecuteInput {
  definition: ClientRequestDefinition
  /** The site and environment the call runs on. */
  site?: string
  environment?: string
  call_id?: string
}

export type ClientResult<T> =
  | { ok: true; data: T; status: number; envelope?: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string; retryable: boolean; details?: Record<string, unknown> }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** gRPC-Web service path `/<gateway prefix>/<pkg.Service>/<Method>`. */
export function computeServicePath(methodFullName: string): string {
  const typeName = methodFullName.substring(0, methodFullName.lastIndexOf('.'))
  const methodName = methodFullName.substring(methodFullName.lastIndexOf('.') + 1)
  const gatewayPrefix = typeName.split('.')[0].toLowerCase()
  return `/${gatewayPrefix}/${typeName}/${methodName}`
}

/** Connect path `/<pkg.Service>/<Method>`, served at the root (a mount prefix belongs in the URL). */
export function computeConnectServicePath(methodFullName: string): string {
  const typeName = methodFullName.substring(0, methodFullName.lastIndexOf('.'))
  return `/${typeName}/${methodFullName.substring(methodFullName.lastIndexOf('.') + 1)}`
}

/**
 * Split a call result into the three statuses the Client shows separately: the transport outcome, the RPC status
 * (gRPC code) and the business status (SDK statusCode / baseResponse.status in the body).
 */
export function describeStatuses(record: ClientCallRecord): { transport: string; rpc: string; business: string } {
  const transport = record.outcome
  let rpc = '—'
  let business = '—'
  if (record.protocol === 'SDK') {
    business = record.status === 'OK' ? `OK (${record.status_code})` : `${record.status} (${record.status_code})`
  } else if (record.outcome === 'COMPLETED') {
    rpc = record.status === 'OK' ? 'OK (0)' : record.status
  }
  try {
    const body: unknown = JSON.parse(record.body)
    if (isObject(body)) {
      const base = isObject(body.baseResponse) ? body.baseResponse : isObject(body.data) && isObject(body.data.baseResponse) ? body.data.baseResponse : null
      if (base && typeof base.status === 'string') business = base.status
    }
  } catch {
    // Non-JSON or truncated body: no business status to show.
  }
  return { transport, rpc, business }
}

export function newCallId(): string {
  return crypto.randomUUID()
}
