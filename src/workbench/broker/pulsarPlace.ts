// Where a Pulsar is: the site × environment of the owner's that it is bound to. A Pulsar is in one place or in
// none; the same binding is made on Settings › 站点与环境. No site or environment here is Penguin's own.
import type { Site } from '../sites/sitesApi'

export interface PulsarPlace { site: string; env: string }

export function placeOf(sites: readonly Site[], connectionId: string): PulsarPlace | null {
  for (const site of sites) for (const env of site.environments) if (env.pulsars.includes(connectionId)) return { site: site.key, env: env.env }
  return null
}

export const placeName = (place: PulsarPlace): string => `${place.site} / ${place.env}`

/** A place as one select's value (a site or environment code never holds a slash); '' is no place. */
export const placeValue = (place: PulsarPlace | null): string => (place === null ? '' : `${place.site}/${place.env}`)

export function placeOfValue(value: string): PulsarPlace | null {
  const at = value.indexOf('/')
  return at <= 0 || at === value.length - 1 ? null : { site: value.slice(0, at), env: value.slice(at + 1) }
}
