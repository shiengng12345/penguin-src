// The Add Pulsar page's two Rust checks (src-tauri/src/broker/commands/draft_check.rs) and how their answers read.
// `checkDraft` carries the owner's typed token to Penguin's own Rust only; it is a UI command, never an AI tool.
import { invoke } from '@tauri-apps/api/core'

import { t, type MessageKey } from '../lib/i18n'

export type GateKey = 'host' | 'tls' | 'login' | 'tenants' | 'access'
export type GateState = 'ok' | 'warn' | 'skip' | 'bad'
/** `readOnlyUnverified`: a read token alone (read-only by the owner's rule) whose reading the broker did not show. */
export type Outcome = 'ok' | 'readOnly' | 'readOnlyUnverified' | 'unverified' | 'limited' | 'expired' | 'rejected' | 'unreachable' | 'tls' | 'admin' | 'invalid'

/** `detail`: the host:port the first gate tried, the identity that logged in, or the broker's own words (a tooltip). */
export interface DraftStage { key: GateKey; state: GateState; code: string; detail?: string }
export interface DraftTenant { name: string; namespaces: number | null }
export interface DraftCheck {
  stages: DraftStage[]
  outcome: Outcome
  host: string
  port: number
  subject: string | null
  tenants: DraftTenant[]
  /** The admin address the last two gates used: the first tried that answered, else the one given. */
  adminUrl: string
  adminAnswered: boolean
  brokerVersion: string | null
  /** The last gate, each side judged with its own token; null when the broker's word on it could not be read. */
  canSend: boolean | null
  canRead: boolean | null
  timeoutMs: number
  /** Beside the last gate, never a gate or the outcome. Absent in answers from before it existed. */
  brokerReach?: BrokerReach
}
/** The broker serving one topic a producer or consumer is using, reached as every send and live view reaches it (lookup,
 *  then that broker). `code`: ok `reached`; bad `lookup` | `dns` | `refused` | `timeout` | `tls` | `rejected` | `unreachable`;
 *  skip `notChecked` | `tenantsHidden` | `statsHidden` | `noTopicInUse`. `broker`: the host:port the lookup named.
 *  `via` (ok only): `direct`; `serviceAddress` (its own address did not answer in time, so through the service address by
 *  its name); `proxy` (the service address is a Pulsar proxy that every connection goes through).
 *  `detail`: the admin API's own words when its list of loaded topics was refused (a tooltip). */
export interface BrokerReach {
  state: 'ok' | 'bad' | 'skip'; code: string; topic: string | null; broker: string | null; via?: 'direct' | 'serviceAddress' | 'proxy'; detail?: string
}
export interface LocalPulsar { serviceUrl: string | null; adminUrl: string | null; brokerVersion: string | null; tried: string[] }
/** The timeout and certificate check are the ones the saved connection will use (Settings › Broker defaults).
 *  `adminFallbacks`: when `adminUrl` is a guess, the other guesses, tried in order while it does not answer. */
export interface DraftInput { serviceUrl: string; adminUrl: string; adminFallbacks: string[]; token: string; readToken: string; timeoutMs: number; tlsVerify: boolean }

export const GATES: readonly GateKey[] = ['host', 'tls', 'login', 'tenants', 'access']
/** Through every gate: the block parks on the deck, and the Pulsar can be added as it is. */
export const THROUGH: ReadonlySet<Outcome> = new Set<Outcome>(['ok', 'readOnly', 'readOnlyUnverified', 'unverified', 'limited'])

export const checkDraft = (input: DraftInput): Promise<DraftCheck> =>
  invoke<DraftCheck>('broker_check_draft', { input: { ...input, token: input.token || null, readToken: input.readToken || null } })

export const findLocal = (): Promise<LocalPulsar> => invoke<LocalPulsar>('broker_find_local')

// i18n-ignore: CSS lengths and catalog keys
const key = (name: string): MessageKey => `broker.connect.${name}` as MessageKey
const say = (name: string, params?: Record<string, string | number>): string =>
  (t as (k: MessageKey, p?: Record<string, string | number>) => string)(key(name), params)
// i18n-ignore: an invisible break after each dot, so a long host wraps between its labels and never inside a port
export const breakable = (at: string): string => at.replace(/\./g, '.​')
/** host:port as an address writes it: an IPv6 host in brackets, so its colons never read as the port's. */
export const hostPort = (host: string, port: number | string): string => `${host.includes(':') ? `[${host}]` : host}:${port}`
const side = (value: boolean | null, yes: string, no: string, unknown: string): string => say(value === true ? yes : value === false ? no : unknown)

/** One gate's line under the stage, in the page's language. The broker's own words are never in it (a tooltip). */
export function stageWords(stage: DraftStage, check: DraftCheck): string {
  const namespaces = check.tenants.reduce((sum, tenant) => sum + (tenant.namespaces ?? 0), 0)
  if (stage.key === 'access' && (stage.code === 'rights' || stage.code === 'noSendToken')) {
    const read = side(check.canRead, 'p.readYes', 'p.readNo', 'p.readUnknown')
    return stage.code === 'noSendToken' ? say('s.noSendToken', { read }) : say('s.rights', { read, send: side(check.canSend, 'p.sendYes', 'p.sendNo', 'p.sendUnknown') })
  }
  // Built from the check's host and port, as the plan before a test is, so an IPv6 host is bracketed whatever gate 1's detail says.
  const at = breakable(hostPort(check.host, check.port))
  const params: Record<string, string | number> = {
    at, port: check.port, secs: Math.round((check.timeoutMs || 10_000) / 1000), who: stage.detail ?? '', tenants: check.tenants.length, namespaces,
  }
  const code = stage.code === 'accepted' && !stage.detail ? 'acceptedAnon' : stage.code
  return say(`s.${code}`, params)
}

export interface Verdict { tone: 'ok' | 'ro' | 'bad'; big: string; small: string; fix: { title: string; text: string } | null }

/** A failing gate with its own headline, line and fix: worded from what failed, not only from the outcome. */
const OWN_VERDICT = new Set(['tokenRequired', 'hungUp', 'adminRejected', 'adminNeedsToken', 'adminTls', 'adminExpired', 'badUrl', 'readExpired', 'readRejected'])
/** A first-gate (or handshake) failure: the line under the headline names the gate and a short reason. */
const SHORT = new Set(['dns', 'dnsTimeout', 'timeout', 'refused', 'unreachable', 'binaryTimeout', 'binaryFailed'])
/** Fixes that differ from the outcome's own. */
const OWN_FIX: Record<string, string> = { refused: 'f.refused', dns: 'f.dns', dnsTimeout: 'f.dns', adminFailed: 'f.admin', adminInvalid: 'f.admin' }

export function verdictOf(check: DraftCheck): Verdict {
  const outcome = check.outcome
  const bad = check.stages.find((stage) => stage.state === 'bad') ?? null
  const access = check.stages.find((stage) => stage.key === 'access') ?? null
  const tone = outcome === 'ok' ? 'ok' : THROUGH.has(outcome) ? 'ro' : 'bad'
  const own = bad !== null && OWN_VERDICT.has(bad.code) ? bad.code : null
  // A read token alone that was shown to read: the fix says where a sending token goes.
  const readerFix = outcome === 'readOnly' && access?.code === 'noSendToken' ? 'f.noSendToken' : null
  // i18n-ignore: catalog keys
  const fixKey = OWN_FIX[bad?.code ?? ''] ?? readerFix ?? `f.${own ?? outcome}`
  const fix = outcome === 'ok' ? null : { title: say(tone === 'ro' ? 'fixAnyway' : 'fix'), text: say(fixKey) }
  const params = {
    count: check.tenants.length,
    who: check.subject ?? say('noSubject'),
    gate: bad === null ? '' : say(`g.${bad.key}`),
    // i18n-ignore: catalog keys
    short: bad !== null && SHORT.has(bad.code) ? say(`sh.${bad.code}`) : '',
  }
  // i18n-ignore: catalog keys
  if (own !== null) return { tone, big: say(`v.${own}`), small: say(`vs.${own}`, params), fix }
  if (outcome === 'unreachable' && bad !== null && SHORT.has(bad.code)) return { tone, big: say('v.unreachable'), small: say('vs.unreachable', params), fix }
  if (outcome === 'admin' && bad !== null) return { tone, big: say('v.admin'), small: say('vs.admin', params), fix }
  if (outcome === 'unverified') {
    // "Can read" only when reading was shown, "can send" only when sending was.
    const [big, small] = check.canRead === true ? ['v.unverified', 'vs.unverified'] : check.canSend === true ? ['v.unverifiedSend', 'vs.unverifiedRead'] : ['v.connected', 'vs.unverifiedBoth']
    return { tone, big: say(big), small: say(small), fix }
  }
  if (outcome === 'limited') return { tone, big: say('v.limited'), small: say('vs.limited', { gate: say('g.access') }), fix }
  if (outcome === 'readOnlyUnverified') return { tone, big: say('v.readOnlyUnverified'), small: say('vs.unverifiedRead'), fix }
  const noToken = outcome === 'ok' && check.stages.some((stage) => stage.code === 'noTokenBoth')
  // i18n-ignore: catalog keys
  return { tone, big: say(`v.${outcome}`), small: say(noToken ? 'vs.okNoToken' : `vs.${outcome}`, params), fix }
}
