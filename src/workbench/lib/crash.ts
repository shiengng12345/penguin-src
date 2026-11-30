// What a crash page shows and Copy details gives out. Nothing is sent anywhere.

export const UNKNOWN_VERSION = 'unknown'
const IMPORT_FAILURE = /dynamically imported module|importing a module script failed|unable to preload css/i

/** The app's own version (vite defines it at build time). */
export function buildVersion(): string {
  return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ !== '' ? __APP_VERSION__ : UNKNOWN_VERSION
}

/** A chunk the current build no longer has, in each engine's words (and Vite's for CSS). */
export function isImportFailure(error: unknown): boolean {
  return error instanceof Error && IMPORT_FAILURE.test(error.message)
}

/** Only a route's first two parts: a token or a query never comes along. */
export function crashRoute(location: Pick<Location, 'pathname' | 'hash'>): string {
  return `${location.pathname}${location.hash.split(/[=?&]/)[0]!.split('/').slice(0, 2).join('/')}`
}

/** A class name and nothing else: an error's message can hold anything. */
export function crashErrorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  return /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : 'Error' // i18n-ignore: a class name
}

export function crashId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function crashDetails(details: { id: string; version: string; route: string; errorClass: string }): string {
  return [`id: ${details.id}`, `version: ${details.version}`, `route: ${details.route}`, `error: ${details.errorClass}`].join('\n')
}
