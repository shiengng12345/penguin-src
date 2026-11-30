// The workbench rail's modules: Penguin's own, each a hash route like the workbench's other pages. The Client keeps
// the `#penguin` route its port will grow under (`#penguin/…`), the Broker `#broker/…`. Every module shows for
// everyone: there are no gates. Settings is a full page too, opened from the rail's foot (`#settings/…`).
export type MainModule = 'client' | 'broker' | 'rest' | 'vault' | 'bots' | 'settings'

export const MODULE_HASH: Record<MainModule, string> = {
  client: '#penguin',
  broker: '#broker',
  rest: '#rest',
  vault: '#vault',
  bots: '#bots',
  settings: '#settings',
}

/** The rail's order, top to bottom. Settings is not in it: it sits alone at the rail's foot. */
export const RAIL_ORDER: readonly MainModule[] = ['client', 'broker', 'rest', 'vault', 'bots']

export const MODULES: readonly MainModule[] = [...RAIL_ORDER, 'settings']

/** The module a hash names by its first part (`#broker/c1/…` is the Broker), or null for any other hash. */
export function moduleOfHash(hash: string): MainModule | null {
  const head = hash.replace(/^#/, '').split(/[/?]/)[0] ?? ''
  return MODULES.find((key) => MODULE_HASH[key] === `#${head}`) ?? null
}

/** A remembered module, or null when it is not one (an old build's Docs, Wiki or Extras). */
export function asModule(value: string | null): MainModule | null {
  return MODULES.find((key) => key === value) ?? null
}
