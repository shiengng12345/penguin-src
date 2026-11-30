// SemVer 2 precedence for 强制更新: an update is required only when strictly newer, never when merely "not equal".
// Same rule as packages/mcp/src/update-gate.ts (isNewer) and src-tauri/src/app_update (semver crate).
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** Is `a` strictly newer than `b`? Unparseable text is never newer. */
export function isNewer(a: string, b: string): boolean {
  const x = SEMVER.exec(a.trim())
  const y = SEMVER.exec(b.trim())
  if (!x || !y) return false
  for (let i = 1; i <= 3; i += 1) {
    const d = BigInt(x[i]!) - BigInt(y[i]!)
    if (d !== 0n) return d > 0n
  }
  const [pa, pb] = [x[4], y[4]]
  if (pa === pb) return false
  if (pa === undefined) return true // a release is newer than its pre-release
  if (pb === undefined) return false
  const ia = pa.split('.')
  const ib = pb.split('.')
  for (let i = 0; i < Math.max(ia.length, ib.length); i += 1) {
    const [s, t] = [ia[i], ib[i]]
    if (s === undefined) return false
    if (t === undefined) return true
    if (s === t) continue
    const [ns, nt] = [/^\d+$/.test(s), /^\d+$/.test(t)]
    if (ns && nt) return BigInt(s) > BigInt(t)
    if (ns !== nt) return !ns // numeric identifiers rank lower
    return s > t
  }
  return false
}
