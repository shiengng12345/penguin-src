// What a Grafana panel measures, said in a few words next to its title: the panel's own description when it has one,
// else a word Penguin knows from the title (CPU, memory, latency…), else nothing. The keywords are the metric words
// panels are titled with; the page words the key in the owner's language (ops.grafana.what.*).

/** Title keywords, checked in order; the first that a title contains names what the panel measures. i18n-ignore */
const KEYWORDS: ReadonlyArray<[string, RegExp]> = [
  ['cpu', /\bcpu\b/i],
  ['iops', /\biops\b/i],
  ['bandwidth', /bandwidth|mbps|throughput/i],
  ['memory', /\bmem(ory)?\b|\bheap\b|\brss\b/i],
  ['storage', /\bdisk\b|storage|\bvolume\b|\bpvc\b/i],
  ['network', /network|traffic|\bnet\b|\bin\/out\b|ingress|egress/i],
  ['latency', /latency|respon[sd] ?time|\brt\b|duration|\bp9[59]\b/i],
  ['error', /error|\b5xx\b|fail|exception/i],
  ['qps', /\bqps\b|\brps\b|\btps\b|requests?\b|opcounter|\bops\b/i],
  ['connection', /connection/i],
  ['queue', /queue|backlog|pending/i],
  ['lock', /\block\b/i],
  ['cache', /cache/i],
  ['slow', /\bslow\b/i],
  ['lag', /\blag\b|delay/i],
  ['replicas', /\breplicas?\b/i],
  ['pods', /\bpods?\b|container/i],
  ['restarts', /restart/i],
]

/** The `ops.grafana.what.*` key for a panel title, or null when Penguin does not know the word. */
export function whatKey(title: string): string | null {
  return KEYWORDS.find(([, pattern]) => pattern.test(title))?.[0] ?? null
}
