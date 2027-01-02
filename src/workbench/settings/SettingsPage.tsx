// Settings: one full page for the whole app (the rail's foot, ⌘,): its menu is the frame's second column (side surface,
// grey sliding block), each section a flat page of 1 px-lined sheets (components/page/layered). Every section is a route
// (`#settings/<section>`), so Back works and other modules link straight to the place they need
// (`#settings/sites/CP/QAT`).
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Activity, Database, Globe, History, Keyboard, Layers, Package, Palette, PenLine, Plug, RadioTower, ShieldCheck, Sparkles, UserRoundCheck, type LucideIcon } from 'lucide-react'

import { LAYERED, SlideMark, useThumb } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSiteLists } from '../client/siteLists'
import { AiSection, AppearanceSection, ConnectionsSection, DataSection, RequestsSection, ShortcutsSection, SlotSection } from './sections/GeneralSections'
import { BrokerDefaultsSection, ClientRequestsSection, ClientSigningSection } from './sections/ModuleSections'
import { SitesSection } from './sections/SitesSection'
import { LarkLoginSection } from '../login/LarkLoginSection'
import { SettingsHead } from './parts'
import { s, useSettingsLanguage, type SettingsKey } from './settings.strings'
import { parseSettingsRoute, settingsRouteHash, type SettingsRoute, type SettingsSection } from './settingsRoute'
import { motionWanted } from '../vault/motion'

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
  // 连接与凭据 keeps the cards the owner approved (2026-11-25); every other page is flat.
  return (
    <main className="min-w-0 flex-1 overflow-y-auto" data-testid={`settings-page-${props.section}`}>
      <div key={props.section} className={cn('w-full px-7 pb-10 max-md:px-4', props.section === 'connections' ? 'pt-6' : 'pg-flat', props.arrived && 'pg-ly-page')}>{props.children}</div>
    </main>
  )
}

function Section(props: { route: SettingsRoute; arrived: boolean }): ReactElement {
  const { route } = props
  const item = ITEMS.find(([section]) => section === route.section)!
  /** The plain head: the section's name and one sentence. A section with more to say there draws its own. */
  const titled = (lead: SettingsKey, body: ReactElement): ReactElement => (
    <Page section={route.section} arrived={props.arrived}>
      <SettingsHead title={s(item[1])} lead={s(lead)} />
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
  // The grey block under the current item (RULES.md): it slides down the column to the one clicked.
  const thumb = useThumb(nav, '[aria-current="page"]', route.section, 'y')
  useLayoutEffect(() => {
    // Below md the menu is one scrolling row: bring the current item into it.
    nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: motionWanted() ? 'smooth' : 'auto' })
  }, [route.section])
  // Nothing moves on first paint; after the first click a section arrives with a short rise.
  const first = useRef(route.section)
  const [arrived, setArrived] = useState(false)
  useEffect(() => { if (route.section !== first.current) setArrived(true) }, [route.section])
  return (
    <div className={cn(LAYERED, 'pg-ly-canvas flex min-h-0 min-w-0 flex-1 max-md:flex-col')} data-testid="settings-page" aria-labelledby="settings-title">
      {/* The frame's second column (Tako's sites column, its width in both layouts): side surface, 30 px rows. Below md
          the menu is one scrolling row, so the section keeps the height of the window. */}
      <nav ref={nav} className="pg-ly-nav relative flex w-[var(--pg-col2-w,208px)] min-w-[208px] shrink-0 flex-col overflow-y-auto border-r border-border px-[10px] pb-3 max-md:w-full max-md:min-w-0 max-md:flex-row max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-r-0 max-md:py-1.5" aria-label={s('title')} data-testid="settings-nav">
        <SlideMark thumb={thumb} testId="settings-nav-mark" className="pointer-events-none absolute inset-x-[10px] top-0 rounded-control bg-[var(--pg-sel)] max-md:hidden" />
        <h2 id="settings-title" className="flex h-[var(--pg-head-h,56px)] shrink-0 items-center whitespace-nowrap px-[10px] text-[19px] font-[650] max-md:h-auto">{s('title')}</h2>
        {MENU.map((group, index) => (
          <div key={group.group} className="flex flex-col max-md:flex-row max-md:items-center max-md:gap-1">
            <div className={cn('mb-1 whitespace-nowrap px-[10px] text-[12px] font-medium text-muted-foreground max-md:hidden', index > 0 && 'mt-3')}>{s(group.group)}</div>
            {group.items.map(([section, label, Icon]) => {
              const current = route.section === section
              return (
                <a key={section} href={settingsRouteHash({ section })} aria-current={current ? 'page' : undefined} data-testid={`settings-nav-${section}`}
                  className={cn('relative z-[1] flex h-[var(--pg-site-row-h,30px)] shrink-0 items-center gap-[9px] whitespace-nowrap rounded-control px-[10px] text-[13.5px] text-foreground no-underline transition-colors',
                    current ? cn('font-medium', !thumb && 'bg-[var(--pg-sel)]', 'max-md:bg-[var(--pg-sel)]') : 'hover:bg-[var(--pg-hover-side)]')}>
                  <Icon aria-hidden="true" className={cn('h-4 w-4 shrink-0 transition-colors', current ? 'text-foreground' : 'text-[var(--pg-ink-3)]')} />
                  {s(label)}
                </a>
              )
            })}
          </div>
        ))}
        <a href="#penguin" className="mt-auto whitespace-nowrap px-[10px] pt-6 text-[13px] text-muted-foreground no-underline hover:text-foreground max-md:mt-0 max-md:pt-0">‹ {s('back')}</a>
      </nav>
      <Section route={route} arrived={arrived} />
    </div>
  )
}
