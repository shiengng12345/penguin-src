// The Client as the workbench's module: the page, told what the address asks for (a method to open; an old settings
// address is sent to Settings). It stays mounted while another module shows, so tabs, answers and calls under way are as they
// were on the way back; `active` turns its keyboard shortcuts off meanwhile.
import { useEffect, useState, type ReactElement } from 'react'

import { ClientPage } from './ClientPage'
import { clientModuleRoute, settingsHash } from './clientSettingsRoute'

export function ClientModule(props: { active: boolean; shortcutsRequest?: number }): ReactElement {
  const [hash, setHash] = useState(() => (typeof window === 'undefined' ? '' : window.location.hash))
  useEffect(() => {
    const read = (): void => setHash(window.location.hash)
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  const route = clientModuleRoute(props.active ? hash : '')
  // The Client's settings are in Settings now: an old address goes there.
  useEffect(() => { if (route.settings) window.location.replace(settingsHash(route.settings.section, route.settings.page ?? undefined)) }, [route.settings])
  return <ClientPage openMethod={route.openMethod} settings={null} active={props.active} shortcutsRequest={props.shortcutsRequest} />
}
