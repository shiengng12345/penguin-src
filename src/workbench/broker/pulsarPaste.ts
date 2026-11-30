// The Add Pulsar page's reading of what was pasted: which piece is a Pulsar address, which the admin address, which a
// token, and what a JWT says about itself. All of it here in the page: a token is decoded locally, never sent anywhere.

/** `readToken`: a token pasted under a label that says it is for reading (`read`, `consume`, 读). */
export type PasteKind = 'service' | 'admin' | 'token' | 'readToken'

export interface PulsarHost { tls: boolean; host: string; port: string }

export interface TokenFacts { subject: string | null; expiresAt: number | null }

// One host (a name or a bracketed IPv6), an optional port, an optional trailing slash: what the client and the save take.
const SERVICE = /^pulsar(\+ssl)?:\/\/([^\s/:,[\]@?#]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?\/?$/i
const ADMIN = /^https?:\/\/([^\s/:,[\]@?#]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?\/?$/i
// One piece of a name: letters then digits (`events2024`, `OrderCreatedV2`), or a short run of one case and digits
// (`k8s`, `V2`, a UUID's groups). A token's runs are long, or mix cases and digits at random.
const WORD = /^(?:[A-Za-z]+\d*|[a-z\d]{1,16}|[A-Z\d]{1,16})$/
// A label in front of a value: `PULSAR_TOKEN=`, `token:`, `authParams=token:`, `读取令牌：` (full-width too).
const LABELLED = /^([\p{L}_][\p{L}\p{N}_.-]*)\s*[:=：＝]\s*(.+)$/u

function base64Json(part: string): unknown {
  const text = part.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(text + '==='.slice((text.length + 3) % 4))
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))))
}

/** A JWT's own claims (unverified: only what it says of itself). Null when it is not a JWT. */
export function tokenFacts(token: string): TokenFacts | null {
  const parts = token.trim().split('.')
  if (parts.length !== 3) return null
  try {
    const head = base64Json(parts[0]!) as { alg?: unknown }
    const claims = base64Json(parts[1]!) as { sub?: unknown; role?: unknown; exp?: unknown }
    if (typeof head?.alg !== 'string') return null
    const subject = typeof claims.sub === 'string' ? claims.sub : typeof claims.role === 'string' ? claims.role : null
    return { subject, expiresAt: typeof claims.exp === 'number' ? claims.exp : null }
  } catch {
    return null
  }
}

/** A name, not a secret: a path (`a/b/c`, `/Users/…`), or words joined by `/ _ - .` (`public/default/events-2024`, `PULSAR_TOPIC_V2_ORDERS`, a UUID). */
const isName = (word: string): boolean => word.startsWith('/') || /\/.*\//.test(word) || word.split(/[/_.-]+/).every((piece) => piece === '' || WORD.test(piece))

/**
 * What one value is. Addresses by their scheme (the field then says what is wrong with one). A token is a JWT, or a
 * long opaque string of token characters with letters and digits and no dot that is not a name (see `isName`).
 */
export function kindOf(word: string): Exclude<PasteKind, 'readToken'> | null {
  if (/^pulsar(\+ssl)?:\/\//i.test(word)) return 'service'
  if (/^https?:\/\//i.test(word)) return 'admin'
  if (tokenFacts(word) !== null) return 'token'
  const opaque = /^[A-Za-z0-9_\-+/=]{24,}$/.test(word) && /\d/.test(word) && /[A-Za-z]/.test(word) && !isName(word)
  return opaque ? 'token' : null
}

/** The piece of each kind to use: the first one, except that a JWT beats an opaque string pasted before it. */
export function choose(found: Array<{ kind: PasteKind; value: string }>): Map<PasteKind, string> {
  const chosen = new Map<PasteKind, string>()
  for (const one of found) {
    const taken = chosen.get(one.kind)
    if (taken === undefined || (tokenFacts(taken) === null && tokenFacts(one.value) !== null)) chosen.set(one.kind, one.value)
  }
  return chosen
}

/** A value with the labels in front of it taken off (`authParams=token:eyJ…` -> `eyJ…`), and whether one said "read". */
function unlabel(word: string): { value: string; reading: boolean } {
  let value = word
  let reading = false
  for (let i = 0; i < 2; i += 1) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) break
    const match = LABELLED.exec(value)
    // `dGVzdA==`: the "value" after the first `=` is only padding, so there was no label.
    if (match === null || /^=*$/.test(match[2]!)) break
    reading ||= isReadLabel(match[1]!)
    value = match[2]!
  }
  return { value, reading }
}

const isReadLabel = (label: string): boolean => /read|consum|读/i.test(label)
/** A word that is only a label (`token:`, `Authorization:`, `Bearer`, `读取令牌：`): it names the value after it. */
const LABEL_ONLY = /^(bearer|[^\s:=：＝]{1,40}[:=：＝])$/i

/** Every recognised piece of a paste, in order: a whole env block, a client.conf or a `Bearer …` line reads as well as one value. */
export function readPaste(text: string): Array<{ kind: PasteKind; value: string }> {
  // Commas split only between values (`a, b`): a comma inside an address stays, and the field says it takes one host.
  // A JSON key is a label like any other: `"readToken": "eyJ…"` reads as `readToken: eyJ…`.
  const words = text.replace(/"([^"\s:]{1,40})"\s*:/g, '$1: ').split(/[\s"'`;]+|,(?=\s|$)/).filter(Boolean)
  const found: Array<{ kind: PasteKind; value: string }> = []
  let labelSaysRead = false
  for (const word of words) {
    if (LABEL_ONLY.test(word)) {
      labelSaysRead = isReadLabel(word)
      continue
    }
    const { value, reading } = unlabel(word)
    const kind = kindOf(value)
    if (kind === 'token' && (reading || labelSaysRead)) found.push({ kind: 'readToken', value })
    // An admin address copied with its API path (`…:8080/admin/v2`): Penguin adds that path itself.
    else if (kind !== null) found.push({ kind, value: kind === 'admin' ? value.replace(/(?:\/admin\/v2)?\/*$/i, '') : value })
    labelSaysRead = false
  }
  return found
}

const portOk = (port: string | undefined): boolean => port === undefined || (Number(port) >= 1 && Number(port) <= 65535)

/** The Pulsar a service address names, or null when the client could not use it (see `serviceProblem`). */
export function pulsarHost(url: string): PulsarHost | null {
  const match = SERVICE.exec(url.trim())
  if (match === null || !portOk(match[3])) return null
  const tls = match[1] !== undefined
  return { tls, host: match[2]!.replace(/^\[|\]$/g, ''), port: match[3] ?? (tls ? '6651' : '6650') }
}

export type AddressProblem = 'scheme' | 'list' | 'path' | 'port' | 'host'

/** Why an address that cannot be used is wrong: its scheme, a list of hosts, a path after the host, its port, or its host. */
function problemOf(text: string, scheme: RegExp): AddressProblem {
  if (!scheme.test(text)) return 'scheme'
  if (text.includes(',')) return 'list'
  const [, at = '', after = ''] = /^[^:]+:\/\/([^/?#]*)(.*)$/.exec(text) ?? []
  if (after !== '' && after !== '/') return 'path'
  const port = /:(\d+)$/.exec(at)?.[1]
  return port !== undefined && !portOk(port) ? 'port' : 'host'
}

/** Why a typed service address cannot be used, or null. */
export function serviceProblem(url: string): AddressProblem | null {
  const text = url.trim()
  return text === '' || pulsarHost(text) !== null ? null : problemOf(text, /^pulsar(\+ssl)?:\/\//i)
}

/** An admin address the save takes: http(s), one host, an optional port, nothing after it. */
export const isAdminUrl = (url: string): boolean => {
  const match = ADMIN.exec(url.trim())
  return match !== null && portOk(match[2])
}

/** Why a typed admin address cannot be used, or null. */
export function adminProblem(url: string): AddressProblem | null {
  const text = url.trim()
  return text === '' || isAdminUrl(text) ? null : problemOf(text, /^https?:\/\//i)
}

/**
 * Where the admin API usually is on the same host, in the order a test tries them: 8080 in the clear; over TLS the
 * host itself first (hosted Pulsars answer on https's own port), then 8443. Guesses, until a test confirms one.
 */
export function guessAdminUrls(serviceUrl: string): string[] {
  const host = pulsarHost(serviceUrl)
  if (host === null) return []
  const name = host.host.includes(':') ? `[${host.host}]` : host.host
  return host.tls ? [`https://${name}`, `https://${name}:8443`] : [`http://${name}:8080`]
}

export interface Expiry { tone: 'ok' | 'warn' | 'bad'; when: 'in' | 'today' | 'ago'; days: number }

/** How far a token's `exp` (seconds) is from `now` (ms), in whole days. */
export function expiryOf(expiresAt: number, now: number): Expiry {
  const days = (expiresAt * 1000 - now) / 864e5
  if (days < 0) return { tone: 'bad', when: 'ago', days: Math.max(1, Math.round(-days)) }
  if (days < 1) return { tone: 'warn', when: 'today', days: 0 }
  return { tone: days < 7 ? 'warn' : 'ok', when: 'in', days: Math.round(days) }
}
