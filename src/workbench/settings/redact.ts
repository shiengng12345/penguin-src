// Error details shown folded under a one-sentence message: everything that could be a credential is replaced before
// a person (or a copied report) ever sees it. Applied to every detail Settings shows.

const RULES: Array<[RegExp, string]> = [
  // user:password@ in any URL
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1***@'],
  // Authorization: Bearer x / Basic x / token x
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***'],
  // key=value / "key": "value" for anything named like a secret
  [/(["']?\b[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|session)[\w-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1***'],
  // a JWT
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '***'],
  // long hex / base64 runs (keys, tokens): 32+ characters
  [/\b[A-Fa-f0-9]{32,}\b/g, '***'],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '***'],
  // a user's home folder
  [/\/Users\/[^/\s]+/g, '/Users/***'],
]

export function redact(text: string): string {
  return RULES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text)
}

/** An error as text, redacted, at most `max` characters (a folded detail, never a dump). */
export function redactedDetail(error: unknown, max = 600): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : (() => { try { return JSON.stringify(error) } catch { return String(error) } })()
  const clean = redact(raw ?? '')
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}
