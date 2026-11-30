// Every search box matches the same way: the typed letters
// in order anywhere in the searched text, case ignored. Ranked whole match,
// then starts-with, then contains, then scattered; ties keep the list's order.

const normalize = (text: string): string => text.trim().toLowerCase()

/** 0 whole, 1 starts with, 2 contains, 3 letters in order; null when they are not all there. Nothing typed matches everything. */
export function fuzzyRank(query: string, text: string): number | null {
  const needle = normalize(query)
  if (needle === '') return 0
  const hay = text.toLowerCase()
  if (hay === needle) return 0
  if (hay.startsWith(needle)) return 1
  if (hay.includes(needle)) return 2
  let from = 0
  for (const character of needle) {
    const at = hay.indexOf(character, from)
    if (at < 0) return null
    from = at + 1
  }
  return 3
}

export function fuzzyMatch(query: string, text: string): boolean {
  return fuzzyRank(query, text) !== null
}

/** The items that match, best rank first, the list's order among equals. */
export function fuzzyFilter<T>(items: readonly T[], query: string, text: (item: T) => string): T[] {
  if (normalize(query) === '') return [...items]
  return items
    .flatMap((item, index) => {
      const rank = fuzzyRank(query, text(item))
      return rank === null ? [] : [{ item, rank, index }]
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item)
}
