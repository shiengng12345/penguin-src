// Settings: one full page for the whole app (the rail's foot, ⌘,). Three layers a glance tells apart: the menu, the
// canvas, and each section's cards raised from it (components/page/layered). Every section is a route
// (`#settings/<section>`), so Back works and other modules link straight to the place they need
// (`#settings/sites/CP/QAT`).
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Activity, Database, Globe, History, Keyboard, Layers, Package, Palette, PenLine, Plug, RadioTower, ShieldCheck, Sparkles, UserRoundCheck, type LucideIcon } from 'lucide-react'

import { LAYERED, PageHead } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSiteLists } from '../client/siteLists'
import { AiSection, AppearanceSection, ConnectionsSection, DataSection, RequestsSection, ShortcutsSection, SlotSection } from './sections/GeneralSections'
import { BrokerDefaultsSection, ClientRequestsSection, ClientSigningSection } from './sections/ModuleSections'
import { SitesSection } from './sections/SitesSection'
import { LarkLoginSection } from '../login/LarkLoginSection'
import { s, useSettingsLanguage, type SettingsKey } from './settings.strings'
import { parseSettingsRoute, settingsRouteHash, type SettingsRoute, type SettingsSection } from './settingsRoute'

type Item = [SettingsSection, SettingsKey, LucideIcon]
const MENU: Array<{ group: SettingsKey; items: Item[] }> = [
  { group: 'group.general', items: [
    ['sites', 'nav.sites', Layers], ['connections', 'nav.connections', Plug], ['appearance', 'nav.appearance', Palette],
    ['requests', 'nav.requests', History], ['data', 'nav.data', Database], ['shortcuts', 'nav.shortcuts', Keyboard],
  ] },
  { group: 'group.ai', items: [['ai', 'nav.ai', Sparkles], ['ai-permissions', 'nav.ai_permissions', ShieldCheck], ['ai-audit', 'nav.ai_audit', Activity], ['sase', 'nav.sase', Globe], ['lark-login', 'nav.lark_login', UserRoundCheck]] },
  { group: 'group.client', items: [['client-requests', 'nav.client_requests', Package], ['client-signing', 'nav.client_signing', PenLine]] },
  { group: 'group.broker', items: [['broker-defaults', 'nav.broker_defaults', RadioTower]] },
]
const ITEMS = MENU.flatMap((group) => group.items)

function useRoute(): SettingsRoute {
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const read = (): void => setHash(window.location.hash)
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  return parseSettingsRoute(hash)
}

/** A section's page: it scrolls by itself, keeps a readable width, and arrives with a short rise after a click. */
function Page(props: { section: SettingsSection; arrived: boolean; children: ReactNode }): ReactElement {
  return (
    <main className="min-w-0 flex-1 overflow-y-auto" data-testid={`settings-page-${props.section}`}>
      <div key={props.section} className={cn('w-full px-7 pb-10 pt-6 max-md:px-4', props.arrived && 'pg-ly-page')}>{props.children}</div>
    </main>
  )
}

function Section(props: { route: SettingsRoute; arrived: boolean }): ReactElement {
  const { route } = props
  const item = ITEMS.find(([section]) => section === route.section)!
  const Icon = item[2]
  /** The plain head: the section's icon, its name and one sentence. A section with a scene of its own draws its head. */
  const titled = (lead: SettingsKey, body: ReactElement): ReactElement => (
    <Page section={route.section} arrived={props.arrived}>
      <PageHead icon={<Icon />} title={s(item[1])} lead={s(lead)} />
      {body}
    </Page>
  )
  const own = (body: ReactElement): ReactElement => <Page section={route.section} arrived={props.arrived}>{body}</Page>
  switch (route.section) {
    case 'sites': return <SitesSection site={route.site} env={route.env} onPlace={(site, env) => { window.location.hash = settingsRouteHash({ section: 'sites', site, env }) }} />
    case 'appearance': return titled('lead.appearance', <AppearanceSection />)
    case 'connections': return own(<ConnectionsSection />)
    case 'requests': return titled('lead.requests', <RequestsSection />)
    case 'ai': return own(<AiSection />)
    case 'ai-permissions': return own(<SlotSection bare title={s('nav.ai_permissions')} help={s('ai.permissions_help')} kind="aiPermissions" />)
    case 'ai-audit': return own(<SlotSection bare title={s('nav.ai_audit')} help={s('ai.audit_help')} kind="aiAudit" />)
    case 'sase': return own(<SlotSection bare title={s('nav.sase')} help={s('ai.sase_help')} kind="sase" />)
    case 'lark-login': return own(<LarkLoginSection />)
    case 'data': return titled('lead.data', <DataSection />)
    case 'shortcuts': return own(<ShortcutsSection />)
    case 'client-requests': return own(<ClientRequestsSection />)
    case 'client-signing': return own(<ClientSigningSection />)
    case 'broker-defaults': return own(<BrokerDefaultsSection />)
  }
}

export function SettingsPage(): ReactElement {
  useSettingsLanguage()
  // Existing environments land on their site while Settings is open, as they do under the Client's picker.
  useSiteLists()
  const route = useRoute()
  const nav = useRef<HTMLElement>(null)
  // The raised plate under the current item: it slides to the one clicked.
  const [plate, setPlate] = useState<{ top: number; height: number } | null>(null)
  useLayoutEffect(() => {
    const current = nav.current?.querySelector<HTMLElement>('[aria-current="page"]')
    setPlate(current && current.offsetHeight > 0 ? { top: current.offsetTop, height: current.offsetHeight } : null)
  }, [route.section])
  // Nothing moves on first paint; after the first click a section arrives with a short rise.
  const first = useRef(route.section)
  const [arrived, setArrived] = useState(false)
  useEffect(() => { if (route.section !== first.current) setArrived(true) }, [route.section])
  return (
    <div className={cn(LAYERED, 'pg-ly-canvas flex min-h-0 min-w-0 flex-1 max-md:flex-col')} data-testid="settings-page" aria-labelledby="settings-title">
      {/* Below md the menu is one scrolling row, so the section keeps the height of the window. */}
      <nav ref={nav} className="pg-ly-nav relative flex w-[212px] shrink-0 flex-col overflow-y-auto border-r border-border px-2.5 py-4 max-md:w-full max-md:flex-row max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-r-0 max-md:py-1.5" aria-label={s('title')} data-testid="settings-nav">
        {plate && <span aria-hidden="true" className="pg-ly-slide pointer-events-none absolute inset-x-2.5 top-0 rounded-control bg-card shadow-[0_1px_2px_rgb(0_0_0_/_14%),0_6px_14px_-8px_rgb(0_0_0_/_30%)] max-md:hidden" style={{ height: plate.height, transform: `translateY(${plate.top}px)` }} />}
        <h2 id="settings-title" className="pg-ly-display mx-2 mb-2.5 mt-0.5 whitespace-nowrap text-[17px] font-bold max-md:mb-0">{s('title')}</h2>
        {MENU.map((group) => (
          <div key={group.group} className="flex flex-col max-md:flex-row max-md:items-center max-md:gap-1">
            <div className="mx-2.5 mb-1 mt-3.5 whitespace-nowrap text-[11.5px] text-muted-foreground max-md:hidden">{s(group.group)}</div>
            {group.items.map(([section, label, Icon]) => {
              const current = route.section === section
              return (
                <a key={section} href={settingsRouteHash({ section })} aria-current={current ? 'page' : undefined} data-testid={`settings-nav-${section}`}
                  className={cn('relative z-[1] flex h-[34px] shrink-0 items-center gap-2.5 whitespace-nowrap rounded-control px-2.5 text-sm text-foreground no-underline transition-colors',
                    current ? cn('font-semibold', !plate && 'bg-card', 'max-md:bg-card') : 'hover:bg-card/45')}>
                  <Icon aria-hidden="true" className={cn('h-4 w-4 shrink-0 transition-colors', current ? 'text-primary' : 'text-muted-foreground')} />
                  {s(label)}
                </a>
              )
            })}
          </div>
        ))}
        <a href="#penguin" className="mx-2.5 mt-auto whitespace-nowrap pt-6 text-sm text-muted-foreground no-underline hover:text-foreground max-md:mt-0 max-md:pt-0">‹ {s('back')}</a>
      </nav>
      <Section route={route} arrived={arrived} />
    </div>
  )
}
