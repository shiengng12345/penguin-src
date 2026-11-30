// A call an AI made through Penguin (src-tauri/src/ai_bridge/ai_calls.rs), opened from `penguin://open/client?call=<id>`
// in a new tab: the request as it was sent and the answer it got, read from the stored record. Nothing is sent again:
// the stored sidecar answer goes through the Client's own parsers (callGrpcNative / callSdk with a runner that only
// hands the stored output back), so the tab shows exactly what a fresh call would have shown, 请求详情 included.
import { invoke } from '@tauri-apps/api/core'
import { callGrpcNative, callSdk, isWire, type ResponseState, type SidecarRunner, type WireRecord } from '@penguin/core'

import type { ClientCallRecord, ClientMetadataInput, ClientProtocol, ClientRequestDefinition } from './clientApi'
import { emptyDefinition } from './clientTabs'

export interface AiCall { id: string; at: number; kind: 'client' | 'rest'; client: string; record: Record<string, unknown> }

/** The stored call, or null when Penguin no longer keeps it (the last 200 of 7 days). */
export async function readAiCall(id: string): Promise<AiCall | null> {
  return (await invoke<AiCall | null>('ai_call_get', { id })) ?? null
}

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2))
const RECORD_PROTOCOL: Record<ClientProtocol, string> = { 'grpc-web': 'GRPC_WEB', grpc: 'GRPC', sdk: 'SDK' }

/** Native gRPC metadata is `{name: value}`, the JS-SDK's `[{key, value, enabled}]`, a proxy request's `{name: value}`. */
function rows(metadata: unknown): ClientMetadataInput[] {
  if (Array.isArray(metadata)) return metadata.filter(isObj).map((m) => ({ key: String(m.key ?? ''), value: String(m.value ?? ''), enabled: m.enabled !== false }))
  return isObj(metadata) ? Object.entries(metadata).map(([key, value]) => ({ key, value: String(value), enabled: true })) : []
}

const wireHeaders = (headers: unknown) => (isObj(headers) ? Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })) : [])

/** call_method's decoded answer (a ResponseState) when it is one. */
function asResponse(value: unknown): ResponseState | null {
  if (!isObj(value) || typeof value.body !== 'string' || typeof value.status !== 'string') return null
  return {
    status: value.status, statusCode: typeof value.statusCode === 'number' ? value.statusCode : 0, body: value.body,
    headers: isObj(value.headers) ? (value.headers as Record<string, string>) : {}, duration: typeof value.duration === 'number' ? value.duration : 0,
    ...(typeof value.error === 'string' ? { error: value.error } : {}), ...(isWire(value.wire) ? { wire: value.wire } : {}),
  }
}

/** The tab a stored Client call opens as: its request, its place (`SITE/ENV`) and its answer as a call record. */
export async function aiCallTab(call: AiCall): Promise<{ definition: ClientRequestDefinition; environmentId: string | null; result: ClientCallRecord }> {
  const record = call.record
  const protocol = record.protocol
  if (protocol !== 'grpc-web' && protocol !== 'grpc' && protocol !== 'sdk') throw new Error(`unknown protocol ${String(protocol)}`)
  const view: Obj = isObj(record.view) ? record.view : {}
  const env = isObj(record.environment) ? record.environment : null
  const environmentId = env && str(env.site) && str(env.name) ? `${env.site}/${env.name}` : null
  const base = { ...emptyDefinition(protocol), package: { name: str(view.packageName) ?? '', version: '' } }
  let definition: ClientRequestDefinition
  let response: ResponseState
  if (protocol === 'grpc-web') {
    const request: Obj = isObj(record.request) ? record.request : {}
    const answer: Obj = isObj(record.answer) ? record.answer : {}
    const full = str(request.url) ?? ''
    const servicePath = str(view.servicePath) ?? (() => { try { return new URL(full).pathname } catch { return '' } })()
    const url = servicePath && full.endsWith(servicePath) ? full.slice(0, -servicePath.length) : full
    definition = { ...base, url, service_path: servicePath, body: str(view.body) ?? '', metadata: rows(request.headers) }
    const wire: WireRecord = { method: str(request.method) ?? 'POST', url: full, request: wireHeaders(request.headers), response: wireHeaders(answer.headers), trailers: [] }
    const decoded = asResponse(view.response)
    const error = str(answer.error) ?? undefined
    response = decoded
      ? { ...decoded, wire: decoded.wire ?? wire }
      : { status: error ? 'ERROR' : `HTTP ${String(answer.status ?? 0)}`, statusCode: Number(answer.status ?? 0), body: view.response === undefined ? '' : text(view.response), headers: isObj(answer.headers) ? (answer.headers as Record<string, string>) : {}, duration: 0, wire, ...(error ? { error } : {}) }
  } else {
    const input: Obj = isObj(record.input) ? record.input : {}
    const output: Obj = isObj(record.output) ? record.output : { error: 'no answer was kept' } // i18n-ignore: a call record's own words, shown as its error
    const url = str(input.url) ?? ''
    const body = typeof input.body === 'string' ? input.body : text(input.body)
    definition = protocol === 'grpc'
      ? { ...base, url, service_path: str(input.servicePath) ?? str(view.servicePath) ?? '', body, metadata: rows(input.metadata) }
      : { ...base, url, service_name: str(input.serviceName) ?? str(view.serviceName), method_name: str(input.methodName) ?? str(view.methodName), body, metadata: rows(input.metadata) }
    if (typeof output.error === 'string') {
      response = { status: 'ERROR', statusCode: 0, body: '', headers: {}, duration: 0, error: output.error }
    } else {
      // The stored answer, parsed by the same code a live call uses; the runner never starts a process.
      const runner: SidecarRunner = async () => ({ code: typeof output.code === 'number' ? output.code : 1, stdout: str(output.stdout) ?? '', stderr: str(output.stderr) ?? '' })
      response = protocol === 'grpc'
        ? await callGrpcNative({ url, servicePath: definition.service_path ?? '', body, metadata: [], packagesDir: '' }, runner)
        : await callSdk({ url, serviceName: definition.service_name ?? '', methodName: definition.method_name ?? '', body, metadata: [], packagesDir: '' }, runner)
    }
  }
  const operation = protocol === 'sdk' ? `${definition.service_name ?? ''}.${definition.method_name ?? ''}` : definition.service_path ?? ''
  const result: ClientCallRecord = {
    call_id: call.id,
    protocol: RECORD_PROTOCOL[protocol],
    package_name: definition.package.name,
    package_version: '',
    target_url: definition.url,
    operation,
    request: { url: definition.url, ...(protocol === 'sdk' ? { service_name: definition.service_name, method_name: definition.method_name } : { service_path: definition.service_path }), metadata: definition.metadata.map(({ key, value }) => ({ key, value })), body: definition.body },
    outcome: response.status === 'ERROR' ? 'FAILED' : 'COMPLETED',
    status: response.status,
    status_code: response.statusCode,
    error: response.error ?? null,
    body: response.body,
    body_truncated: response.bodyTruncated === true,
    headers: response.headers ?? {},
    duration_ms: response.duration,
    created_at_ms: call.at,
    ...(response.wire ? { wire: response.wire } : {}),
  }
  return { definition, environmentId, result }
}
