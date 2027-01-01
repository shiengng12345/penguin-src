// An environment's dot colour, by its name (ui-premium/RULES.md): QAT, UAT and STRESS have their own; any other name
// takes one of five fixed colours by a stable hash of the upper-cased name, so the same name is always the same colour.
// Colour only: nothing behaves differently by an environment's name.
export type EnvColour = 'qat' | 'uat' | 'stress' | 'p0' | 'p1' | 'p2' | 'p3' | 'p4'

const NAMED: Record<string, EnvColour> = { QAT: 'qat', UAT: 'uat', STRESS: 'stress' }
const PALETTE = ['p0', 'p1', 'p2', 'p3', 'p4'] as const

export function envColour(name: string): EnvColour {
  const key = name.trim().toUpperCase()
  const named = NAMED[key]
  if (named) return named
  // FNV-1a over the UTF-16 units: small, stable across runs and platforms.
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
  return PALETTE[(hash >>> 0) % PALETTE.length]!
}

/** The CSS colour for an environment's dot (tokens.css, per theme). */
export const envDotColour = (name: string): string => `var(--pg-env-${envColour(name)})`
