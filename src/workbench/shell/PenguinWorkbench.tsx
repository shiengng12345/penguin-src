import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { AlertCircle, Box, Check, ChevronDown, ChevronUp, Code, Coffee, Globe, Keyboard, LogOut, Palette, RefreshCw, Rows3, Settings, UserRound } from 'lucide-react'

import { useErrorLogUnread } from '@/hooks/useErrorLogUnread'
import { useRuntime } from '@/hooks/useRuntime'
import { togglePreventSleep } from '@/lib/runtime-store'
import { useAppStore } from '@/lib/store'
import { THEMES, type AppTheme } from '@/lib/theme'
import { ErrorBoundary, LANGUAGES, LanguageFlag, LeaveSiteGuard, Notifications, UnsavedChangesDialog, navigationAllowed, type SidebarPinned, type SidebarSection } from '../components/page'
import { installButtonFocus } from '../components/page/buttonFocus'
import { installTooltips } from '../components/page/tooltip'
import { cn } from '../features/workbench/cn'
import { buildVersion } from '../lib/crash'
import { languageTag, setLanguage, t, tn, useLanguage } from '../lib/i18n'
import { workbenchThemeAttributes } from '../lib/theme'
import { LegacyLayer } from './LegacyModule'
import { PlatformStrip } from '../vault/PlatformStrip'
import { Avatar } from '../login/LoginGate'
import { SignOutConfirm } from '../login/LarkLoginSection'
import { signedIn, useLarkLogin } from '../login/loginApi'
import { ago, l } from '../login/login.strings'
import { MODULE_HASH, RAIL_ORDER, moduleOfHash, type MainModule } from './modules'
import { isMac, keysLabel, preventSleepShortcut, usePreventSleepShortcut } from './preventSleep'
import { AvrenSidebar } from './AvrenSidebar'
import { ShellSlotsProvider, type ShellSlotTargets } from './slots'
import { StatusBar } from './StatusBar'
import { TakoRail } from './TakoRail'

const ErrorLogDialog = lazy(() => import('@/components/error-log/ErrorLogDialog').then((m) => ({ default: m.ErrorLogDialog })))

// The whole window is the workbench frame (ui-premium/RULES.md): the left side of the layout chosen in 设置 → 外观 → 布局
// (2 · Tako: the rail and the sites column; 3 · Avren: one wide sidebar), then the module column, the same in both:
// the platform strip, the module, the status bar. Columns meet at 1 px lines. The frame owns slots (the sites column,
// Ops' tools, the status bar's two ends) that the module shown fills.

export interface PenguinWorkbenchProps {
  /** The module shown. */
  active: MainModule
  /** Asks to switch: App runs the module's own leave check (the Broker's) and switches or stays. */
  onSelect(module: MainModule): void
  onOpenSettings(): void
  onOpenShortcuts(): void
  /** The module, as App renders it. */
  children: ReactNode
  /** Modules kept mounted while others show (the Client, Ops): beside the module, outside its per-module boundary. */
  kept?: ReactNode
  /** Penguin's own dialogs and notices, in their legacy layer. */
  overlays?: ReactNode
}

/** Each module's line icon (no mascot tiles: the penguin is only the app icon and one empty state). */
const RAIL_ICONS = {
  client: Code,
  broker: Rows3,
  rest: Globe,
  vault: Box,
  settings: Settings,
} as const satisfies Record<MainModule, typeof Code>

const RAIL_WORDS = {
  client: 'shell.client',
  broker: 'shell.broker',
  rest: 'shell.rest',
  vault: 'shell.vault',
  settings: 'shell.settings',
} as const satisfies Record<MainModule, string>

const THEME_WORDS = {
  dark: 'theme.app.dark',
  light: 'theme.app.light',
  penguin: 'theme.app.penguin',
} as const satisfies Record<AppTheme, string>

const MENU_ITEM = 'flex w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-sm text-popover-foreground no-underline transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0'
const MENU_CHOICE = 'flex w-full items-center gap-2.5 rounded-control border border-solid px-2.5 py-1.5 text-left text-sm text-popover-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50'
const COUNT = 'min-w-4 rounded-tip px-1 text-center text-xs font-medium leading-4 tabular-nums'

/** The current choice: a filled check; the others an outlined circle. */
function ChoiceMark(props: { on: boolean }): ReactElement {
  return props.on
    ? <span aria-hidden="true" className="ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-round bg-primary text-primary-foreground"><Check className="h-3 w-3" /></span>
    : <span aria-hidden="true" className="ml-auto h-4 w-4 shrink-0 rounded-round border border-solid border-input" />
}

/** A menu row that opens what is under it, by click or by the arrow keys. Language and theme use this one. */
function ExpandingRow(props: { icon: ReactElement; label: string; testId: string; open: boolean; onOpen(open: boolean): void }): ReactElement {
  const { onOpen, open } = props
  return (
    <button type="button" role="menuitem" aria-expanded={open} data-testid={props.testId} className={cn(MENU_ITEM, open && 'bg-accent')} onClick={() => onOpen(!open)}
      onKeyDown={(event) => { if (event.key === 'ArrowRight') onOpen(true); if (event.key === 'ArrowLeft') onOpen(false) }}>
      {props.icon}<span className="flex-1">{props.label}</span>{open ? <ChevronUp aria-hidden="true" className="text-muted-foreground" /> : <ChevronDown aria-hidden="true" className="text-muted-foreground" />}
    </button>
  )
}

/** Penguin's themes: each recolours every module, and the mascot themes swap the rail's tiles. */
function ThemeChoices(): ReactElement {
  const appTheme = useAppStore((state) => state.theme)
  const setAppTheme = useAppStore((state) => state.setTheme)
  return (
    <div role="group" aria-label={t('theme.title')} className="ml-4 mt-1 flex flex-col gap-1" data-testid="theme-choices">
      {THEMES.map((option) => (
        <button key={option.id} type="button" role="menuitemradio" aria-checked={appTheme === option.id} data-app-theme={option.id} className={cn(MENU_CHOICE, appTheme === option.id ? 'border-input bg-accent' : 'border-transparent')} onClick={() => setAppTheme(option.id)}>
          <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-round border border-solid border-border" style={{ backgroundColor: option.color }} />
          {t(THEME_WORDS[option.id])}<ChoiceMark on={appTheme === option.id} />
        </button>
      ))}
    </div>
  )
}

interface MenuActions {
  close(): void
  online: boolean
  unread: number
  preventSleep: boolean
  onOpenSettings(): void
  onOpenShortcuts(): void
  onOpenErrorLog(): void
  onSignOut(): void
}

/** What the person at the rail's (the sidebar's) foot opens: who and where (version, online), language, theme, and Penguin's tools. */
function AccountMenuItems(props: MenuActions): ReactElement {
  const language = useLanguage()
  const userName = useAppStore((state) => state.userName)
  const [languagesOpen, setLanguagesOpen] = useState(false)
  const [themeOpen, setThemeOpen] = useState(false)
  const line = <div role="separator" className="-mx-1 my-1 h-px bg-border" />
  const act = (run: () => void) => () => { props.close(); run() }
  const mac = isMac()
  const shortcut = preventSleepShortcut(mac)
  // Signed in with Lark: the person's photo, name, 部门 · 职务 and when Lark last confirmed them (never the mobile).
  const lark = useLarkLogin()
  const me = signedIn(lark) ? lark!.identity : null
  const grace = lark?.phase === 'grace'
  const field = (f: { state: string; value?: string } | undefined): string | null => (f?.state === 'value' ? f.value ?? null : null)
  const role = me ? [field(me.profile.department), field(me.profile.jobTitle)].filter(Boolean).join(' · ') : ''
  return (
    <>
      <div data-testid="account-menu-header" className="-mx-1 -mt-1 mb-1 flex items-center gap-3 border-b border-solid border-border bg-muted/50 px-3 py-3">
        {me ? <Avatar src={me.avatar} name={me.name} className="h-11 w-11 text-lg" /> : <span aria-hidden="true" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-round bg-[var(--pg-sel)] text-muted-foreground"><UserRound className="h-5 w-5" /></span>}
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <span data-testid="account-menu-name" className="max-w-full truncate text-base font-semibold leading-5">{me ? <>{me.name}{me.enName && me.enName.trim().toLowerCase() !== (me.name ?? '').trim().toLowerCase() && <small className="ml-1 text-xs font-medium text-muted-foreground">{me.enName}</small>}</> : userName.trim() || t('shell.productName')}</span>
          {role && <span data-testid="account-menu-role" className="-mt-1 max-w-full truncate text-xs text-muted-foreground">{role}</span>}
          <span className="flex max-w-full items-center gap-2">
            <span data-testid="account-menu-status" className="inline-flex h-6 min-w-0 items-center gap-1.5 whitespace-nowrap rounded-round bg-muted px-2.5 text-xs font-medium text-foreground">
              <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-round', me ? (grace ? 'bg-warning' : 'bg-success') : props.online ? 'bg-success' : 'bg-destructive')} />
              <span className="truncate">{me && lark ? (grace ? l('menu.grace', { hours: Math.max(0, Math.round(((lark.validUntil ?? 0) - Date.now()) / 3_600_000)) }) : l('menu.confirmed', { ago: ago(me.verifiedAt) })) : props.online ? t('shell.online') : t('shell.offline')}</span>
            </span>
            <span data-testid="account-menu-version" className="shrink-0 text-xs text-muted-foreground">v{buildVersion()}</span>
          </span>
        </div>
      </div>
      <button type="button" role="menuitem" data-testid="menu-settings" className={MENU_ITEM} onClick={act(props.onOpenSettings)}>
        <Settings aria-hidden="true" /><span className="flex-1">{t('shell.settings')}</span>
      </button>
      <button type="button" role="menuitem" data-testid="menu-shortcuts" className={MENU_ITEM} onClick={act(props.onOpenShortcuts)}>
        <Keyboard aria-hidden="true" /><span className="flex-1">{t('shell.shortcuts')}</span><kbd className="font-mono text-xs text-muted-foreground">⌘/</kbd>
      </button>
      <button type="button" role="menuitem" data-testid="menu-error-log" className={MENU_ITEM} onClick={act(props.onOpenErrorLog)}>
        <AlertCircle aria-hidden="true" /><span className="flex-1">{t('shell.errorLog')}</span>
        {props.unread > 0 && <span data-testid="menu-error-count" className={cn(COUNT, 'bg-destructive/10 text-destructive')} aria-label={tn('shell.unreadErrors', props.unread)}>{props.unread > 99 ? '99+' : props.unread}</span>}
      </button>
      {/* Switches at once and the menu stays open, so the new state is seen; the toast says it too. */}
      <button type="button" role="menuitemcheckbox" aria-checked={props.preventSleep} data-testid="menu-runtime" className={MENU_ITEM} onClick={() => void togglePreventSleep()}>
        <Coffee aria-hidden="true" /><span className="flex-1">{t('shell.preventSleep')}</span>
        <span data-testid="menu-prevent-sleep-state" className={cn(COUNT, 'px-1.5', props.preventSleep ? 'bg-success/10 text-success' : 'bg-muted text-muted-foreground')}>{t(props.preventSleep ? 'shell.preventSleepOn' : 'shell.preventSleepOff')}</span>
        {shortcut !== null && <kbd className="font-mono text-xs text-muted-foreground">{keysLabel(shortcut, mac).replaceAll(' + ', mac ? '' : '+')}</kbd>}
      </button>
      {line}
      <ExpandingRow icon={<Globe aria-hidden="true" />} label={t('language.switch')} testId="language-row" open={languagesOpen} onOpen={setLanguagesOpen} />
      {languagesOpen && (
        <div role="group" aria-label={t('language.switch')} data-testid="language-switch" className="ml-4 mt-1 flex flex-col gap-1">
          {LANGUAGES.map((option) => (
            <button key={option.code} type="button" role="menuitemradio" aria-checked={language === option.code} lang={option.tag} className={cn(MENU_CHOICE, language === option.code ? 'border-input bg-muted/50' : 'border-transparent')} onClick={() => setLanguage(option.code)}>
              <LanguageFlag code={option.code} />{option.long}<ChoiceMark on={language === option.code} />
            </button>
          ))}
        </div>
      )}
      <ExpandingRow icon={<Palette aria-hidden="true" />} label={t('theme.title')} testId="theme-row" open={themeOpen} onOpen={setThemeOpen} />
      {themeOpen && <ThemeChoices />}
      {line}
      <button type="button" role="menuitem" data-testid="menu-reload" className={MENU_ITEM} onClick={act(hardReload)}>
        <RefreshCw aria-hidden="true" /><span className="flex-1">{t('shell.reload')}</span>
      </button>
      {me && (
        <button type="button" role="menuitem" data-testid="menu-lark-sign-out" className={cn(MENU_ITEM, 'text-destructive hover:bg-destructive/10 [&>svg]:text-destructive')} onClick={act(props.onSignOut)}>
          <LogOut aria-hidden="true" /><span className="flex-1">{l('menu.sign_out')}</span>
        </button>
      )}
    </>
  )
}

/** The wedged-UI escape hatch. Modules and data are persisted, so only a half-typed form is lost (as with ⌘R). */
function hardReload(): void {
  window.location.reload()
}

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    const on = (): void => setOnline(true)
    const off = (): void => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])
  return online
}

/**
 * The address bar follows the module shown; a hash link to another module asks to switch (and to leave unsaved
 * work). The link's own path (`#settings/mcp`) comes back once that module shows, for the page to read.
 */
function useModuleRoute(current: MainModule, go: (module: MainModule) => void): void {
  const state = useRef({ current, go, requested: null as string | null })
  state.current.current = current
  state.current.go = go
  useEffect(() => {
    const onHash = (): void => {
      const requested = window.location.hash
      const target = moduleOfHash(requested)
      const { current: shown } = state.current
      if (target === null || target === shown) return
      // Until the switch happens (or is refused), the address stays the module on screen.
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${MODULE_HASH[shown]}`)
      void navigationAllowed().then((allowed) => {
        if (!allowed) return
        state.current.requested = requested
        state.current.go(target)
      })
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  useEffect(() => {
    const requested = state.current.requested
    state.current.requested = null
    if (moduleOfHash(window.location.hash) === current) return
    const hash = requested !== null && moduleOfHash(requested) === current ? requested : MODULE_HASH[current]
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`)
    // The module mounted (and read the address) before this effect: say the link's own path changed, so a page
    // that routes on the hash (Settings › AI permissions, a site × environment) shows it.
    if (hash !== MODULE_HASH[current]) window.dispatchEvent(new HashChangeEvent('hashchange'))
  }, [current])
}

export function PenguinWorkbench(props: PenguinWorkbenchProps): ReactElement {
  const appTheme = useAppStore((state) => state.theme)
  const theme = workbenchThemeAttributes(appTheme)
  useLanguage()
  useEffect(() => {
    const removeTooltips = installTooltips()
    const removeButtonFocus = installButtonFocus()
    return () => { removeTooltips(); removeButtonFocus() }
  }, [])

  const online = useOnline()
  // Was the status bar's lit ☕: kept in sight on the avatar while prevent sleep is on.
  const preventSleep = useRuntime().status?.prevent_sleep ?? false
  const { unread, markSeen } = useErrorLogUnread()
  const [errorLogOpen, setErrorLogOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const lark = useLarkLogin()
  const me = signedIn(lark) ? lark!.identity : null
  usePreventSleepShortcut()

  const current = props.active
  useModuleRoute(current, props.onSelect)

  const userName = useAppStore((state) => state.userName).trim()
  const layout = useAppStore((state) => state.layout)
  // The slots' elements, set as the left side and the status bar mount (a layout switch moves `sites` and `tools`).
  const [sitesSlot, setSitesSlot] = useState<HTMLElement | null>(null)
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null)
  const [statusStart, setStatusStart] = useState<HTMLElement | null>(null)
  const [statusEnd, setStatusEnd] = useState<HTMLElement | null>(null)
  const slots = useMemo<ShellSlotTargets>(() => ({ sites: sitesSlot, tools: toolsSlot, statusStart, statusEnd, layout }), [sitesSlot, toolsSlot, statusStart, statusEnd, layout])

  const section = (key: MainModule): SidebarSection => {
    const Icon = RAIL_ICONS[key]
    return { key, label: t(RAIL_WORDS[key]), href: MODULE_HASH[key], current: key === current, icon: <Icon /> }
  }
  const sections = RAIL_ORDER.map(section)
  const attention = unread > 0
  // Signed in: the Lark photo; else the name's first letter, or a plain person icon (the penguin is not an avatar).
  const initial = [...userName][0]
  const pinned: SidebarPinned = {
    label: t('shell.account'),
    entryLabel: t('shell.userMenu'),
    entryTitle: attention ? t('shell.userMenuAttention') : t('shell.userMenu'),
    menuLabel: t('shell.account'),
    name: me?.name ?? (userName || t('shell.productName')),
    avatar: (
      <span className="relative inline-flex h-[var(--pg-avatar,28px)] w-[var(--pg-avatar,28px)] shrink-0" data-testid="profile-avatar">
        {me ? <Avatar src={me.avatar} name={me.name} className="h-full w-full text-xs" />
          : <span aria-hidden="true" className="inline-flex h-full w-full items-center justify-center rounded-round bg-[var(--pg-sel)] text-[11.5px] font-semibold text-foreground">{initial ?? <UserRound className="h-[60%] w-[60%] text-muted-foreground" />}</span>}
        {lark?.phase === 'grace' && <span data-testid="profile-lark-grace" aria-hidden="true" className="absolute -bottom-0.5 -left-0.5 h-2.5 w-2.5 rounded-round border-2 border-[var(--pg-side)] bg-warning" />}
        {attention && <span data-testid="profile-attention" aria-hidden="true" className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-round bg-destructive" />}
        {preventSleep && <span data-testid="profile-prevent-sleep" aria-hidden="true" className="absolute -bottom-0.5 -right-0.5 inline-flex h-3 w-3 items-center justify-center rounded-round bg-success text-white"><Coffee className="h-2 w-2" /></span>}
      </span>
    ),
    menu: (close) => (
      <AccountMenuItems close={close} online={online} unread={unread} preventSleep={preventSleep}
        onOpenSettings={props.onOpenSettings} onOpenShortcuts={props.onOpenShortcuts}
        onOpenErrorLog={() => { markSeen(); setErrorLogOpen(true) }} onSignOut={() => setSigningOut(true)} />
    ),
  }

  return (
    // A flex row, not a grid: an empty sites column is not drawn, and the module column takes the rest.
    <div className="pg-workbench flex h-screen w-full overflow-hidden bg-background" {...theme} lang={languageTag()} data-shell="product" data-layout={layout} data-module={current} data-testid="workbench">
      <Notifications />
      <UnsavedChangesDialog />
      <LeaveSiteGuard />
      <ShellSlotsProvider value={slots}>
        {/* The left side is ONE element in either layout, so the module column keeps its place and is never remounted. */}
        {layout === 'avren'
          ? <AvrenSidebar sections={sections} pinned={pinned} footer={section('settings')} toolsRef={setToolsSlot} sitesRef={setSitesSlot} />
          : (
            <div className="contents">
              <TakoRail sections={sections} pinned={pinned} footer={section('settings')} />
              <aside ref={setSitesSlot} data-testid="shell-sites" className="flex w-[var(--pg-col2-w)] shrink-0 flex-col overflow-hidden border-r border-solid border-border bg-[var(--pg-side)] empty:hidden" />
            </div>
          )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--pg-main)]" data-testid="module-content">
          {/* The platform token's warning: a row of its own over every module, never on top of one. */}
          <PlatformStrip />
          {props.kept}
          <ErrorBoundary key={current}>{props.children}</ErrorBoundary>
          <StatusBar onOpenShortcuts={props.onOpenShortcuts} startRef={setStatusStart} endRef={setStatusEnd} />
        </div>
      </ShellSlotsProvider>
      <LegacyLayer>
        {props.overlays}
        {signingOut && <SignOutConfirm onClose={() => setSigningOut(false)} />}
        {errorLogOpen && (
          <Suspense fallback={null}>
            <ErrorLogDialog open={errorLogOpen} onClose={() => setErrorLogOpen(false)} />
          </Suspense>
        )}
      </LegacyLayer>
    </div>
  )
}
