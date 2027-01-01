// 通用: appearance and updates, connections and credentials, requests and history, AI access (MCP), the AI bridge's
// panels, data and cache, keyboard shortcuts.
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type CSSProperties, type ReactElement, type RefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getVersion } from '@tauri-apps/api/app'
import { ArrowDownToLine, ArrowUpFromLine, Check, FileCheck2, Coffee, Copy, FileJson, History, Info, Keyboard, Languages, Laptop, ListPlus, Palette, PanelLeft, Plug, Plus, RefreshCw, Search, ShieldCheck, Orbit, SlidersHorizontal, Sparkle, Sparkles, Trash2, Undo2, UserRound, X } from 'lucide-react'

import { useAppStore, type MetadataEntry, type VisibleProtocolTab } from '@/lib/store'
import { LAYOUTS, THEMES, type AppLayout, type AppTheme } from '@/lib/theme'
import { useAppUpdate } from '../../update/updateApi'
import { REST_HISTORY_SIZES, loadHistory as loadRestHistory, restHistoryMax, setRestHistoryMax } from '@/components/rest/rest-history'
import { deriveMcpStatusView, type McpHealthSnapshot, type McpStatusSnapshot } from '@/components/settings/mcp-status'
import { CodeSlab, ICON_BUTTON, INPUT, PageHead, PRIMARY_BUTTON, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, SectionCard, Segmented, Sheet, SheetHead, StatusPill, Switch, TEXT_BUTTON, Tile, DANGER_BUTTON, Wire, notify, usePinned, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { JsonEditor } from '@/components/ui/json-editor'
import { currentPlatform, isMacPlatform, shortcutSections } from '../../client/clientShortcuts'
import { PREVENT_SLEEP_SHORTCUT_KEY, comboOf, keyName, keysLabel, preventSleepShortcut, reservedCombo, setRecordingShortcut, type KeyPress } from '../../shell/preventSleep'
import { setPersistedValue } from '@/lib/app-persistence'
import { formatDate, getLanguage, setLanguage, t, tOr } from '../../lib/i18n'
import { ErrorNote } from '../parts'
import { s } from '../settings.strings'
import { useSettingsPanels, type SettingsPanels } from '../settingsPanels'
import { UnsitedEnvironments } from './UnsitedEnvironments'
import { ImportCompare, pickSummary } from './ImportCompare'
import { applyImportFile, EXPORT_AREAS, EXPORT_CREDENTIALS, exportAllSettings, exportSettingsText, keepImportFailure, keepImportResult, latestImportBackup, pickImportFile, previewPastedSettings, reloadPenguin, takeImportFailure, takeImportResult, transferError, undoImport, defaultSide, type AiAllow, type AiLoosened, type CompareSide, type ExportChoice, type ImportBackup, type ImportPreview, type ImportResult, type ImportWarning, type SaseChange, type SettingsCounts } from '../settingsTransfer'
import { a, capabilityLabel, moduleLabel } from '../../ai/ai.strings'
import { AgentCliSheet } from '../../agentTasks/AgentCliSheet'
import { SkillSheet } from './SkillSheet'
import { McpIntroDialog } from '@/components/onboarding/ReleaseWelcomeDialog'
import { TermsTextDialog } from '../../terms/TermsGate'
import { termsStatus, type TermsView } from '../../terms/termsApi'

const THEME_WORDS = {
  dark: 'theme.app.dark', light: 'theme.app.light', penguin: 'theme.app.penguin',
} as const

// A theme's picture is drawn in that theme's own colours (the new look, ui-premium/RULES.md): its side surface with
// the selected grey block, its main surface split by 1 px lines, its ink, and the primary (ink in every theme).
// Written out here because the dark palette is the page's default and cannot be asked for on an element inside another
// theme.
const THEME_LOOK: Record<(typeof THEMES)[number]['id'], { nav: string; canvas: string; sheet: string; sel: string; line: string; ink: string; accent: string }> = {
  dark: { nav: '#262626', canvas: '#0E0E0F', sheet: '#0E0E0F', sel: '#393939', line: '#2E2E2E', ink: '#F2F2F2', accent: '#F2F2F2' },
  light: { nav: '#F7F7F8', canvas: '#FFFFFF', sheet: '#FFFFFF', sel: '#E9E9EB', line: '#E4E4E7', ink: '#18181B', accent: '#18181B' },
  penguin: { nav: '#f0e5d6', canvas: '#fffdfa', sheet: '#fffdfa', sel: '#e8dac6', line: '#e4d8c7', ink: 'oklch(0.3 0.012 280)', accent: 'oklch(0.3 0.012 280)' },
}

/** A theme as a small picture of the app in it: the menu with its chosen item, a card, the accent. */
function ThemeCard(props: { id: (typeof THEMES)[number]['id']; on: boolean; onPick(): void }): ReactElement {
  const look = THEME_LOOK[props.id]
  const ink = (share: number): CSSProperties => ({ background: `color-mix(in oklab, ${look.ink} ${share}%, transparent)` })
  return (
    <button type="button" role="radio" aria-checked={props.on} onClick={props.onPick} data-testid={`theme-${props.id}`}
      className={cn('pg-ly-lift pg-ly-press flex flex-col gap-2 rounded-control border p-2 text-left', props.on ? 'border-transparent bg-[var(--pg-sel)]' : 'border-[var(--pg-ly-line-soft)] bg-card hover:bg-[var(--pg-hover)]')}>
      <span aria-hidden="true" className="flex h-[112px] overflow-hidden rounded-tip border" style={{ background: look.canvas, borderColor: look.line }}>
        <span className="flex w-[30%] flex-col gap-[7px] border-r p-2" style={{ background: look.nav, borderColor: look.line }}>
          <i className="h-1.5 w-8 rounded-round" style={ink(70)} />
          <i className="h-3.5 rounded-tiny" style={{ background: look.sel }} />
          <i className="h-1.5 w-10 rounded-round" style={ink(25)} />
          <i className="h-1.5 w-7 rounded-round" style={ink(25)} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-[7px] p-2">
          <i className="h-2 w-14 rounded-round" style={ink(75)} />
          <span className="flex flex-1 flex-col gap-[5px] rounded-tiny border p-1.5" style={{ background: look.sheet, borderColor: look.line }}>
            <i className="h-1.5 rounded-round" style={ink(20)} />
            <i className="h-1.5 w-2/3 rounded-round" style={ink(20)} />
            <i className="mt-auto h-3.5 w-10 self-end rounded-tiny" style={{ background: look.accent }} />
          </span>
        </span>
      </span>
      <span className="flex items-center gap-2 px-1 pb-0.5 text-sm font-medium">{t(THEME_WORDS[props.id])}{props.on && <Check aria-hidden="true" className="pg-ly-chip ml-auto h-4 w-4 text-primary" />}</span>
    </button>
  )
}

const LAYOUT_NAMES: Record<AppLayout, string> = { tako: '2 · Tako', avren: '3 · Avren' } // i18n-ignore: layout names

/** A layout as a small picture of the window in the theme now: only the left side differs, as in the app. */
function LayoutCard(props: { id: AppLayout; theme: AppTheme; on: boolean; onPick(): void }): ReactElement {
  const look = THEME_LOOK[props.theme]
  const ink = (share: number): CSSProperties => ({ background: `color-mix(in oklab, ${look.ink} ${share}%, transparent)` })
  const env = (name: 'qat' | 'uat' | 'stress', on = false): ReactElement => (
    <span className="flex items-center gap-1 rounded-tiny px-1 py-[3px]" style={on ? { background: look.sel } : undefined}>
      <i className="h-1 w-1 shrink-0 rounded-round" style={{ background: `var(--pg-env-${name})` }} /><i className="h-1 w-6 rounded-round" style={ink(on ? 55 : 25)} />
    </span>
  )
  const side = { background: look.nav, borderColor: look.line }
  return (
    <button type="button" role="radio" aria-checked={props.on} onClick={props.onPick} data-testid={`layout-${props.id}`}
      className={cn('pg-ly-press flex flex-col gap-2 rounded-control border p-2 text-left', props.on ? 'border-transparent bg-[var(--pg-sel)]' : 'border-[var(--pg-ly-line-soft)] bg-card hover:bg-[var(--pg-hover)]')}>
      <span aria-hidden="true" className="flex h-[112px] overflow-hidden rounded-tip border" style={{ background: look.canvas, borderColor: look.line }}>
        {props.id === 'tako' ? (
          <>
            <span className="flex w-[9%] min-w-[22px] flex-col items-center gap-[7px] border-r py-2" style={side}>
              <i className="h-3 w-3 rounded-tiny" style={ink(80)} />
              <i className="h-3 w-3 rounded-tiny" style={ink(22)} />
              <i className="h-3 w-3 rounded-tiny" style={ink(22)} />
              <i className="h-3 w-3 rounded-tiny" style={{ background: look.sel }} />
            </span>
            <span className="flex w-[25%] flex-col gap-[3px] border-r p-1.5" style={side}>
              <i className="mb-0.5 h-1.5 w-8 rounded-round" style={ink(70)} />
              {env('qat', true)}{env('uat')}{env('stress')}
              <i className="mb-0.5 mt-1 h-1.5 w-7 rounded-round" style={ink(70)} />
              {env('qat')}{env('uat')}
            </span>
          </>
        ) : (
          <span className="flex w-[34%] flex-col gap-[3px] border-r p-1.5" style={side}>
            <span className="mb-0.5 flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-tiny" style={ink(80)} /><i className="h-1.5 w-9 rounded-round" style={ink(70)} /></span>
            <i className="h-1 w-10 rounded-round" style={ink(25)} />
            <span className="rounded-tiny px-1 py-[3px]" style={{ background: look.sel }}><i className="block h-1 w-8 rounded-round" style={ink(55)} /></span>
            <i className="ml-2 h-1 w-9 rounded-round" style={ink(25)} />
            <i className="ml-2 h-1 w-7 rounded-round" style={ink(25)} />
            <i className="mb-0.5 mt-1 h-1.5 w-7 rounded-round" style={ink(70)} />
            {env('qat')}{env('uat')}
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-h-0 flex-1">
            <span className="flex w-[38%] min-w-0 flex-col gap-[5px] overflow-hidden border-r p-1.5" style={{ borderColor: look.line }}>
              <i className="h-1.5 w-3/4 max-w-10 rounded-round" style={ink(70)} />
              <i className="h-1 rounded-round" style={ink(20)} />
              <i className="h-1 w-3/4 rounded-round" style={ink(20)} />
              <i className="h-1 w-5/6 rounded-round" style={ink(20)} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-[5px] overflow-hidden p-1.5">
              <i className="h-2 w-1/2 max-w-12 rounded-round" style={ink(75)} />
              <i className="h-1 rounded-round" style={ink(20)} />
              <i className="h-1 w-2/3 rounded-round" style={ink(20)} />
            </span>
          </span>
          <i className="h-2.5 shrink-0 border-t" style={{ borderColor: look.line, background: look.nav }} />
        </span>
      </span>
      <span className="flex items-center gap-2 px-1 pb-0.5 text-sm font-medium">{LAYOUT_NAMES[props.id]}{props.on && <Check aria-hidden="true" className="pg-ly-chip ml-auto h-4 w-4 text-primary" />}</span>
    </button>
  )
}

export function AppearanceSection(): ReactElement {
  const theme = useAppStore((state) => state.theme)
  const setTheme = useAppStore((state) => state.setTheme)
  const layout = useAppStore((state) => state.layout)
  const setLayout = useAppStore((state) => state.setLayout)
  const userName = useAppStore((state) => state.userName)
  const setUserName = useAppStore((state) => state.setUserName)
  const [name, setName] = useState(userName)
  const [version, setVersion] = useState('')
  const language = getLanguage()
  useEffect(() => { getVersion().then(setVersion).catch(() => setVersion('')) }, [])
  // 强制更新: every release is required (the gate does the rest); here the version, the last check and 立即检查.
  const update = useAppUpdate()
  const state: { tone: LayerTone; word: string } | null = !update.enabled ? null
    : update.checking ? { tone: 'neutral', word: s('updates.checking') }
    : update.lastCheckOk === false ? { tone: 'neutral', word: s('updates.last_failed') }
    : update.lastCheckOk && update.lastCheckAt !== null ? { tone: 'ok', word: s('updates.last_ok', { time: formatDate(new Date(update.lastCheckAt), { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'short', timeStyle: 'short' }) }) }
    : { tone: 'neutral', word: s('updates.never') }
  const note = !update.enabled ? s('updates.off') : update.lastCheckOk === false ? s('updates.offline_note') : s('updates.forced_note')
  return (
    <div data-testid="settings-appearance">
      <Sheet label={s('appearance.theme')} testId="settings-themes">
        <SheetHead icon={<Palette />} tone="neutral" title={s('appearance.theme')} sub={s('appearance.theme_help')} />
        <div role="radiogroup" aria-label={s('appearance.theme')} className="grid grid-cols-3 gap-3 px-4 pb-4 max-md:grid-cols-1">
          {THEMES.map((option) => <ThemeCard key={option.id} id={option.id} on={theme === option.id} onPick={() => setTheme(option.id)} />)}
        </div>
      </Sheet>

      <Sheet label={s('appearance.layout')} testId="settings-layout">
        <SheetHead icon={<PanelLeft />} tone="neutral" title={s('appearance.layout')} sub={s('appearance.layout_help')} />
        <div role="radiogroup" aria-label={s('appearance.layout')} className="grid grid-cols-3 gap-3 px-4 pb-4 max-md:grid-cols-1">
          {LAYOUTS.map((id) => <LayoutCard key={id} id={id} theme={theme} on={layout === id} onPick={() => setLayout(id)} />)}
        </div>
      </Sheet>

      <div className="grid grid-cols-2 gap-x-3.5 max-md:grid-cols-1">
        <Sheet label={s('appearance.language')} testId="settings-language">
          <SheetHead icon={<Languages />} tone="neutral" title={s('appearance.language')} sub={s('appearance.language_help')} />
          <div className="px-4 pb-4">
            <Segmented<'zh' | 'en'> label={s('appearance.language')} value={language} onChange={(next) => setLanguage(next)}
              options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} />
          </div>
        </Sheet>
        <Sheet label={s('appearance.name')} testId="settings-name">
          <SheetHead icon={<UserRound />} tone="neutral" title={s('appearance.name')} sub={s('appearance.name_help')} />
          <form className="flex gap-2 px-4 pb-4" onSubmit={(event) => { event.preventDefault(); if (name.trim()) { setUserName(name.trim()); notify('success', s('common.saved')) } }}>
            <input className={cn(INPUT, 'h-8 min-w-0 flex-1 bg-card')} aria-label={s('appearance.name')} autoComplete="off" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={!name.trim() || name.trim() === userName}>{s('common.save')}</button>
          </form>
        </Sheet>
      </div>

      <Sheet label={s('updates.title')} testId="settings-updates-card">
        <SheetHead icon={<RefreshCw />} tone="neutral" title={s('updates.title')} sub={version ? s('updates.version', { version }) : undefined}>
          {state && <StatusPill tone={state.tone} dot live={update.checking} testId="settings-update-state">{state.word}</StatusPill>}
          {update.enabled && <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={update.checking} onClick={() => void update.checkNow()} data-testid="settings-update-check">{s('updates.check')}</button>}
        </SheetHead>
        <p className="flex items-start gap-2.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-sm text-muted-foreground" data-testid="settings-updates">
          <Info aria-hidden="true" className="mt-px h-4 w-4 shrink-0" /><span>{note}</span>
        </p>
      </Sheet>
    </div>
  )
}

function PanelOr(props: { panel: ComponentType | undefined }): ReactElement {
  const Panel = props.panel
  return Panel ? <Panel /> : <p className="text-sm text-muted-foreground" data-testid="settings-panel-pending">{s('ai.slot_pending')}</p>
}

export function ConnectionsSection(): ReactElement {
  const panels = useSettingsPanels()
  return <div data-testid="settings-connections"><PanelOr panel={panels.opsCredentials} /></div>
}

const PROTOCOLS: Array<{ id: VisibleProtocolTab; label: string }> = [
  { id: 'grpc-web', label: 'gRPC-Web' }, { id: 'grpc', label: 'gRPC' }, { id: 'sdk', label: 'JS-SDK' }, // i18n-ignore: protocol names
]
const CLIENT_HISTORY_SIZES = [100, 200, 500, 1000]

/** How many records are kept of how many may be: a bar that fills, and the limit as a choice of a few sizes. */
function HistoryRow(props: { label: string; help: string; count: number; max: number; sizes: readonly number[]; onPick(size: number): void; testId: string }): ReactElement {
  const full = props.count >= props.max
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,220px)_auto] items-center gap-x-5 gap-y-2 border-t border-[var(--pg-ly-line-soft)] px-4 py-3 max-md:grid-cols-1" data-testid={props.testId}>
      <div className="min-w-0">
        <div className="text-sm font-medium">{props.label}</div>
        <div className="mt-px text-xs text-muted-foreground">{props.help}</div>
      </div>
      <div>
        <div className="h-1.5 overflow-hidden rounded-round bg-[var(--pg-ly-line)]" role="img" aria-label={s('requests.kept', { count: props.count, max: props.max })}>
          <div className={cn('h-full rounded-round transition-[width] duration-300 motion-reduce:transition-none', full ? 'bg-warning' : 'bg-primary')} style={{ width: `${Math.min(100, (props.count / props.max) * 100)}%` }} />
        </div>
        <div className="mt-1 text-xs text-muted-foreground" data-testid={`${props.testId}-kept`}>{s('requests.kept', { count: props.count, max: props.max })}</div>
      </div>
      <Segmented label={props.label} value={String(props.max)} onChange={(size) => props.onPick(Number(size))} options={props.sizes.map((size) => ({ value: String(size), label: String(size) }))} />
    </div>
  )
}

export function RequestsSection(): ReactElement {
  const defaultHeaders = useAppStore((state) => state.defaultHeaders)
  const setDefaultHeaders = useAppStore((state) => state.setDefaultHeaders)
  const maxHistorySize = useAppStore((state) => state.maxHistorySize)
  const setMaxHistorySize = useAppStore((state) => state.setMaxHistorySize)
  const historyCount = useAppStore((state) => state.historyTotal)
  const [protocol, setProtocol] = useState<VisibleProtocolTab>('grpc-web')
  const [restMax, setRestMax] = useState(restHistoryMax())
  const [restCount] = useState(() => loadRestHistory().length)
  const headers: MetadataEntry[] = defaultHeaders[protocol] ?? []
  const update = (index: number, patch: Partial<MetadataEntry>): void => setDefaultHeaders(protocol, headers.map((header, at) => (at === index ? { ...header, ...patch } : header)))
  const field = cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')
  return (
    <div data-testid="settings-requests">
      <Sheet label={s('requests.headers')} testId="settings-headers">
        <SheetHead icon={<ListPlus />} tone="neutral" title={s('requests.headers')} sub={s('requests.headers_help')}>
          {/* Each protocol keeps its own list; the number says how many it has without opening it. */}
          <Segmented<VisibleProtocolTab> label={s('requests.headers_of')} value={protocol} onChange={setProtocol} testId="settings-headers-protocol"
            options={PROTOCOLS.map((one) => ({ value: one.id, label: <>{one.label}{(defaultHeaders[one.id]?.length ?? 0) > 0 && <span className="ml-1.5 text-muted-foreground">{defaultHeaders[one.id]!.length}</span>}</> }))} />
        </SheetHead>
        <div className="flex flex-col gap-2 px-4 pb-4">
          {headers.length === 0 && <p className="text-[12.5px] text-muted-foreground" data-testid="settings-headers-none">{s('requests.no_headers')}</p>}
          {headers.map((header, index) => (
            <div key={index} className="grid grid-cols-[auto_minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
              <Switch label={s('requests.header_on', { number: index + 1 })} checked={header.enabled !== false} onChange={(enabled) => update(index, { enabled })} />
              <input className={cn(field, header.enabled === false && 'opacity-55')} aria-label={s('requests.header_key', { number: index + 1 })} spellCheck={false} autoComplete="off" value={header.key} onChange={(event) => update(index, { key: event.target.value })} />
              <input className={cn(field, header.enabled === false && 'opacity-55')} aria-label={s('requests.header_value', { number: index + 1 })} spellCheck={false} autoComplete="off" value={header.value} onChange={(event) => update(index, { value: event.target.value })} />
              <button type="button" className={ICON_BUTTON} aria-label={s('requests.remove_header', { number: index + 1 })} onClick={() => setDefaultHeaders(protocol, headers.filter((_, at) => at !== index))}><X className="h-4 w-4" aria-hidden="true" /></button>
            </div>
          ))}
          <button type="button" className={cn(ROW_BUTTON, 'self-start')} onClick={() => setDefaultHeaders(protocol, [...headers, { key: '', value: '', enabled: true }])}><Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />{s('requests.add_header')}</button>
        </div>
      </Sheet>

      <Sheet label={s('requests.history')} testId="settings-history">
        <SheetHead icon={<History />} tone="neutral" title={s('requests.history')} sub={s('requests.history_help')} />
        <HistoryRow testId="settings-history-client" label={s('requests.client_history')} help={s('requests.client_history_help')} count={historyCount} max={maxHistorySize} sizes={CLIENT_HISTORY_SIZES} onPick={setMaxHistorySize} />
        <HistoryRow testId="settings-history-rest" label={s('requests.rest_history')} help={s('requests.rest_history_help')} count={Math.min(restCount, restMax)} max={restMax} sizes={REST_HISTORY_SIZES} onPick={(size) => { setRestHistoryMax(size); setRestMax(size) }} />
      </Sheet>
    </div>
  )
}

interface McpStatus extends McpStatusSnapshot {
  bundled_server_path: string | null
  node_path: string | null
  launcher_path: string | null
  claude_desktop_configured: boolean
  claude_code_configured: boolean
  codex_configured: boolean
  gemini_configured: boolean
  antigravity_configured: boolean
  installed_clients: string[]
}

/** A tool's card state: set up, installed but not set up, or not on this machine. */
export function aiToolState(status: McpStatus, id: (typeof AI_TOOLS)[number]['id']): 'on' | 'off' | 'absent' {
  if (status[id]) return 'on'
  return status.installed_clients.includes(AI_TOOLS.find((tool) => tool.id === id)!.client) ? 'off' : 'absent'
}

/** MCP's state in one sentence. */
export function mcpSentence(status: McpStatus | null, health: (McpHealthSnapshot & { error: string | null }) | 'checking' | 'failed', pendingReload: boolean): { sentence: string; tone: 'ok' | 'problem' | 'quiet' } {
  if (status === null || health === 'checking') return { sentence: s('ai.checking'), tone: 'quiet' }
  if (!status.node_path) return { sentence: s('ai.no_node'), tone: 'problem' }
  if (!status.bundled_server_path) return { sentence: s('ai.no_server'), tone: 'problem' }
  const view = deriveMcpStatusView({ status, health: health === 'failed' ? null : health, writeResult: 'not-run', pendingClientReload: pendingReload })
  if (view.runtimeOutdated) return { sentence: s('ai.outdated'), tone: 'problem' }
  if (health === 'failed' || health.initializeHealthy === false) return { sentence: s('ai.failed'), tone: 'problem' }
  if (pendingReload) return { sentence: s('ai.restart'), tone: 'quiet' }
  // Ready means every AI tool on this machine is set up; tools that are not installed do not hold it back.
  const configured = [status.claude_desktop_configured, status.claude_code_configured, status.codex_configured, status.gemini_configured, status.antigravity_configured]
  const states = AI_TOOLS.map((tool) => aiToolState(status, tool.id)).filter((state) => state !== 'absent')
  if (states.length > 0 && states.every((state) => state === 'on')) return { sentence: s('ai.ready'), tone: 'ok' }
  return { sentence: configured.some(Boolean) ? s('ai.partial') : s('ai.not_configured'), tone: 'quiet' }
}

// The AI tools Penguin sets up by itself (product names, the same in every language); `client` is the name
// mcp_status lists in installed_clients. Logos: Claude's mark is the public-domain (CC0) file on Wikimedia Commons;
// OpenAI's is the ChatGPT app's own icon; Gemini CLI and Antigravity get plain icons, no brand art.
const AI_TOOLS = [
  { id: 'claude_desktop_configured', mark: 'Cd', name: 'Claude Desktop', client: 'Claude Desktop', logo: 'claude', kind: 'ai.kind_desktop' }, // i18n-ignore: product names
  { id: 'claude_code_configured', mark: 'Cc', name: 'Claude Code', client: 'Claude Code', logo: 'claude', kind: 'ai.kind_cli' }, // i18n-ignore: product names
  { id: 'codex_configured', mark: 'Cx', name: 'Codex', client: 'Codex CLI', logo: 'openai', kind: 'ai.kind_openai_cli' }, // i18n-ignore: product names
  { id: 'gemini_configured', mark: 'Gm', name: 'Gemini CLI', client: 'Gemini CLI', logo: 'gemini', kind: 'ai.kind_google_cli' }, // i18n-ignore: product names
  { id: 'antigravity_configured', mark: 'Ag', name: 'Antigravity', client: 'Antigravity', logo: 'antigravity', kind: 'ai.kind_google_ide' }, // i18n-ignore: product names
] as const

/** A tool's badge: its maker's logo on a soft tile (OpenAI's on white, as it is drawn); Google's tools a plain icon. */
function ToolMark(props: { logo: (typeof AI_TOOLS)[number]['logo']; dim?: boolean; className?: string }): ReactElement {
  const Icon = props.logo === 'gemini' ? Sparkle : props.logo === 'antigravity' ? Orbit : null
  return (
    <span aria-hidden="true" className={cn('inline-grid h-[38px] w-[38px] shrink-0 place-items-center rounded-control transition-opacity',
      Icon ? 'bg-primary/15 text-primary' : props.logo === 'openai' ? 'bg-white' : 'bg-[#d97757]/15', props.dim && 'opacity-35', props.className)}>
      {Icon ? <Icon className="h-[22px] w-[22px]" />
        : <img src={props.logo === 'openai' ? '/brands/openai.png' : '/brands/claude.svg'} alt="" draggable={false} className={props.logo === 'openai' ? 'h-[26px] w-[26px]' : 'h-[22px] w-[22px]'} />}
    </span>
  )
}

type SnippetTab = 'file' | 'claude' | 'codex' | 'gemini' | 'antigravity'

export function AiSection(): ReactElement {
  const [status, setStatus] = useState<McpStatus | null>(null)
  const [health, setHealth] = useState<(McpHealthSnapshot & { error: string | null }) | 'checking' | 'failed'>('checking')
  const [healthError, setHealthError] = useState<unknown>(null)
  const [installing, setInstalling] = useState(false)
  const [installError, setInstallError] = useState<unknown>(null)
  const [pendingReload, setPendingReload] = useState(false)
  // MCP setup also installs the Penguin Skill: re-read its rows after.
  const [skillRead, setSkillRead] = useState(0)
  const [tab, setTab] = useState<SnippetTab>('file')
  const refresh = useCallback(async () => {
    setHealth('checking')
    invoke<McpStatus>('mcp_status').then(setStatus).catch(() => setStatus(null))
    try {
      const result = await invoke<McpHealthSnapshot & { error: string | null }>('mcp_server_health')
      setHealth(result); setHealthError(result.error)
    } catch (failure) { setHealth('failed'); setHealthError(failure) }
  }, [])
  useEffect(() => { void refresh() }, [refresh])
  const install = async (): Promise<void> => {
    setInstalling(true); setInstallError(null)
    try {
      const result = await invoke<{ wroteConfig: boolean; failedClients: string[] }>('mcp_install_to_local_clients')
      setPendingReload(result.wroteConfig)
      if (result.failedClients.length > 0) setInstallError(result.failedClients.join('\n'))
    } catch (failure) { setInstallError(failure) }
    setInstalling(false)
    setSkillRead((n) => n + 1)
    void refresh()
  }
  const { sentence, tone } = mcpSentence(status, health, pendingReload)
  const launcher = status?.launcher_path ?? '~/.penguin/bin/penguin-mcp'
  const json = JSON.stringify({ mcpServers: { penguin: { command: launcher, args: [] } } }, null, 2)
  const snippets: Record<SnippetTab, string> = {
    file: json,
    gemini: json,
    antigravity: json,
    claude: `claude mcp add --scope user penguin ${launcher}`, // i18n-ignore: a command
    codex: `codex mcp add penguin -- ${launcher}`, // i18n-ignore: a command
  }
  const set = AI_TOOLS.filter((tool) => status?.[tool.id] === true).length
  const allSet = status !== null && AI_TOOLS.every((tool) => aiToolState(status, tool.id) !== 'off')
  const pill: LayerTone = tone === 'ok' ? 'ok' : tone === 'problem' ? 'bad' : 'neutral'
  return (
    <div data-testid="settings-ai">
      <PageHead icon={<Sparkles />} title={s('nav.ai')} lead={s('ai.help')}>
        {/* Penguin and the tools it is wired to: the line flows while MCP answers. */}
        <div className="flex shrink-0 items-center max-md:hidden" data-testid="ai-scene">
          {/* This computer, in the colour of how MCP stands (RULES.md: no penguin on a page with content). */}
          <span aria-hidden="true" data-testid="ai-scene-computer" data-tone={tone} className={cn('grid h-11 w-11 shrink-0 place-items-center rounded-card border border-solid border-border', tone === 'ok' ? 'text-[var(--pg-ok)]' : tone === 'problem' ? 'text-[var(--pg-err)]' : 'text-muted-foreground')}><Laptop className="h-[22px] w-[22px]" /></span>
          <Wire live={tone === 'ok'} className="w-16 flex-none" />
          <span className="flex">{AI_TOOLS.map((tool, index) => <ToolMark key={tool.id} logo={tool.logo} dim={status?.[tool.id] !== true} className={cn('ring-2 ring-[var(--pg-ly-canvas)]', index > 0 && '-ml-1')} />)}</span>
        </div>
      </PageHead>

      <Sheet label={s('ai.tools')} testId="ai-tools">
        <SheetHead icon={<Plug />} tone={pill} title={s('ai.tools')} sub={status ? s('ai.tools_ready', { count: set }) : undefined}>
          <StatusPill tone={pill} live={tone === 'ok'} dot testId="mcp-state">{s(tone === 'ok' ? 'ai.state_ok' : tone === 'problem' ? 'ai.state_problem' : health === 'checking' || status === null ? 'ai.state_checking' : 'ai.state_todo')}</StatusPill>
          <button type="button" className={cn(allSet && tone === 'ok' ? ROW_BUTTON : ROW_PRIMARY_BUTTON, 'pg-ly-press')} disabled={installing} onClick={() => void install()}>{installing ? s('ai.installing') : s(allSet && set > 0 ? 'ai.reinstall' : 'ai.install')}</button>
        </SheetHead>
        {/* The state in one sentence where it is not simply "ready": what is wrong, or what to do next. */}
        {tone === 'problem' ? <div className="px-4 pb-3"><ErrorNote sentence={sentence} error={healthError ?? undefined} onRetry={() => void refresh()} /></div>
          : tone !== 'ok' && <p className="px-4 pb-3 text-sm text-muted-foreground" data-testid="mcp-sentence">{sentence}</p>}
        {installError !== null && <div className="px-4 pb-3"><ErrorNote sentence={s('error.generic')} error={installError} /></div>}
        <div className="grid grid-cols-3 gap-2.5 px-4 pb-4 max-md:grid-cols-2">
          {AI_TOOLS.map((tool) => {
            const state = status === null ? null : aiToolState(status, tool.id)
            const on = state === 'on'
            return (
              <div key={tool.id} className="pg-ly-lift flex min-h-[148px] flex-col gap-2 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] p-3.5" data-testid={`ai-tool-${tool.mark}`}>
                <ToolMark logo={tool.logo} dim={!on} />
                <span><b className="block text-sm font-semibold">{tool.name}</b><span className="text-xs text-muted-foreground">{s(tool.kind)}</span></span>
                <StatusPill tone={on ? 'ok' : 'neutral'} icon={on ? <Check /> : undefined} className={cn('mt-auto self-start', !on && 'bg-card')}>{state === null ? '…' : s(state === 'on' ? 'ai.tool_on' : state === 'off' ? 'ai.tool_off' : 'ai.tool_absent')}</StatusPill>
              </div>
            )
          })}
          <div className="flex min-h-[148px] flex-col gap-2 rounded-control border border-dashed border-muted-foreground/40 p-3.5 text-muted-foreground">
            <span aria-hidden="true" className="inline-grid h-[38px] w-[38px] place-items-center rounded-control border border-dashed border-muted-foreground/40"><Plus className="h-4 w-4" /></span>
            <b className="text-sm font-semibold text-foreground">{s('ai.other')}</b>
            <span className="mt-auto text-xs">{s('ai.other_help')}</span>
          </div>
        </div>
      </Sheet>

      {/* Which of the tools above can run Agent 任务 (installed, signed in), and the default one. */}
      <AgentCliSheet />

      {/* The Penguin Skill in the folders the AI tools read (owner 2026-12-01, mock A). */}
      <SkillSheet key={skillRead} />

      <Sheet label={s('ai.manual')} testId="ai-manual">
        <SheetHead icon={<SlidersHorizontal />} title={s('ai.manual')}>
          <Segmented<SnippetTab> label={s('ai.manual')} value={tab} onChange={setTab} testId="ai-manual-tabs"
            options={[{ value: 'file', label: s('ai.tab_file') }, { value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'gemini', label: 'Gemini' }, { value: 'antigravity', label: 'Antigravity' }]} />{/* i18n-ignore: product names */}
        </SheetHead>
        <div className="px-4 pb-4">
          <CodeSlab key={tab} className="pg-ly-open" code={snippets[tab]} json={tab === 'file' || tab === 'gemini' || tab === 'antigravity'} copyLabel={s('ai.copy_snippet')} testId="ai-snippet" />
          {(tab === 'gemini' || tab === 'antigravity') && <p className="mt-2 text-xs text-muted-foreground" data-testid="ai-snippet-path">{s('ai.paste_into', { path: tab === 'gemini' ? '~/.gemini/settings.json' : '~/.gemini/antigravity/mcp_config.json' })}</p>}{/* i18n-ignore: file paths */}
          {/* A snippet names the launcher: copied before it is there, it would point an AI tool at nothing. */}
          {status !== null && status.launcherHealthy !== true && <p className="mt-2 text-xs text-[var(--pg-ly-warn-ink)]" data-testid="ai-snippet-note">{s('ai.snippet_note')}</p>}
        </div>
      </Sheet>

      <div className="pg-ly-sheet flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
        <Tile icon={<ShieldCheck />} tone="accent" />
        <span className="min-w-0 flex-1">{s('ai.permissions_note')}</span>
        <a className={cn(ROW_BUTTON, 'no-underline')} href="#settings/ai-permissions">{s('ai.open_permissions')}</a>
      </div>
      <IntroAndTermsRows />
    </div>
  )
}

/** 再看一次 MCP 介绍 (its page alone, closable) and the terms this person accepted (read-only, the full text in a popup). */
export function IntroAndTermsRows(): ReactElement {
  const [intro, setIntro] = useState(false)
  const [full, setFull] = useState(false)
  const [terms, setTerms] = useState<TermsView | null>(null)
  useEffect(() => { termsStatus().then(setTerms, () => setTerms(null)) }, [])
  const record = terms?.record ?? null
  return (
    <>
      <div className="pg-ly-sheet mt-3 flex flex-wrap items-center gap-3 px-4 py-3 text-sm" data-testid="settings-mcp-intro">
        <Tile icon={<Sparkles />} tone="accent" />
        <span className="min-w-0 flex-1"><b className="block font-semibold">{t('mcpIntro.replay')}</b><span className="text-xs text-muted-foreground">{t('mcpIntro.replay_hint')}</span></span>
        <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={() => setIntro(true)} data-testid="settings-mcp-intro-open">{t('mcpIntro.replay_open')}</button>
      </div>
      <div className="pg-ly-sheet mt-3 flex flex-wrap items-center gap-3 px-4 py-3 text-sm" data-testid="settings-terms">
        <Tile icon={<FileCheck2 />} tone={record ? 'ok' : 'accent'} />
        <span className="min-w-0 flex-1">
          <b className="block font-semibold">{t('terms.settings_label')}</b>
          <span className="text-xs text-muted-foreground" data-testid="settings-terms-line">
            {record ? t('terms.settings_row', { time: formatDate(new Date(record.acceptedAt), { dateStyle: 'medium', timeStyle: 'short' }), version: record.termsVersion }) : t('terms.settings_none')}
          </span>
        </span>
        <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={() => setFull(true)} data-testid="settings-terms-view">{t('terms.view_full')}</button>
      </div>
      {intro && <McpIntroDialog onClose={() => setIntro(false)} />}
      {full && <TermsTextDialog version={record?.termsVersion ?? terms?.termsVersion ?? ''} onClose={() => setFull(false)} />}
    </>
  )
}

/** One of the AI bridge's panels, or a quiet placeholder until it is there. `bare`: the panel draws its own head. */
export function SlotSection(props: { title: string; help: string; kind: keyof Pick<SettingsPanels, 'aiPermissions' | 'aiAudit' | 'sase'>; bare?: boolean }): ReactElement {
  const panels = useSettingsPanels()
  if (props.bare && panels[props.kind]) return <PanelOr panel={panels[props.kind]} />
  return (
    <SectionCard title={props.title} description={props.help}>
      <PanelOr panel={panels[props.kind]} />
    </SectionCard>
  )
}

/** One line per area a file holds: "站点 2", or with `local` (a file that replaces) "站点 本机 5 → 文件 0", and a
 *  warning for each area the import would empty here. */
function CountList(props: { counts: SettingsCounts; local?: SettingsCounts; /** Rows come in one by one (an import just landed). */ stagger?: boolean }): ReactElement {
  const rows = Object.entries(props.counts)
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{s('data.nothing')}</p>
  const label = (key: string): string => tOr(`settingsPage.data.count.${key}`, key)
  const here = (key: string): number | undefined => props.local?.[key]
  const emptied = rows.filter(([key, count]) => count === 0 && (here(key) ?? 0) > 0)
  return (
    <>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm max-md:grid-cols-1" data-testid="settings-transfer-counts">
        {rows.map(([key, count], i) => (
          <li key={key} className={cn('flex justify-between gap-2', props.stagger && 'pg-ly-tick')} style={props.stagger ? { '--i': i } as CSSProperties : undefined}><span className="text-muted-foreground">{label(key)}</span>
            <span className="font-mono">{here(key) === undefined ? count : s('data.count_change', { here: here(key)!, file: count })}</span></li>
        ))}
      </ul>
      {emptied.length > 0 && (
        <ul className="list-disc rounded-control bg-destructive/10 py-2 pl-8 pr-3 text-sm font-medium text-destructive" role="alert" data-testid="settings-import-emptied">
          {emptied.map(([key]) => <li key={key}>{s('data.count_emptied', { count: here(key)!, what: label(key) })}</li>)}
        </ul>
      )}
    </>
  )
}

/** An AI operation in the owner's words, as AI permissions names it (`Vault · 永久销毁`); its id only when this Penguin
 *  has no name for it (an operation from a newer one). */
const operationWords = (module: string, op: string): { label: string; hint?: string } => {
  const id = `${module}.${op}`
  const { label, hint } = capabilityLabel(id)
  return label === id ? { label } : { label: `${moduleLabel(module)} · ${label}`, ...(hint ? { hint } : {}) }
}

const placeWords = (place: Pick<AiAllow, 'site' | 'env'>): string =>
  !place.site ? s('data.ai_place_all') : !place.env ? s('data.ai_place_site', { site: place.site }) : s('data.ai_place_env', { site: place.site, env: place.env })

/** How one AI limit loosens: its setting now and after, the owner's own 禁止 going, and what that lets through. */
const loosenedWords = (change: AiLoosened): string[] => [
  s('data.ai_loosened_change', { now: a(`perm.${change.now}`), after: a(`perm.${change.after}`) }), // i18n-ignore: catalog keys
  ...(change.denyDropped ? [s('data.ai_loosened_deny_dropped')] : []),
  // Copying a Vault value into the keychain stops only at the owner's own 禁止 on reading values (Rust `owner_denies`).
  ...(change.denyDropped && change.module === 'vault' && change.op === 'read_value' ? [s('data.ai_loosened_copy')] : []),
]

const SYSTEM_NAMES = { vault: 'Vault', argocd: 'Argo CD', client: 'Client' } as const // i18n-ignore: product names

const warningSentence = (warning: ImportWarning): string => {
  switch (warning.kind) {
    case 'aiUnknownOp': return s('data.warning.aiUnknownOp', { operation: operationWords(warning.module, warning.op).label })
    case 'aiRejected': return s('data.warning.aiRejected', { operation: operationWords(warning.module, warning.op).label, place: placeWords(warning) })
    case 'bindingFailed': return s('data.warning.bindingFailed', { connection: warning.connection, site: warning.site, env: warning.env })
    case 'signingKeysNotMoved': return s('data.warning.signingKeysNotMoved')
    case 'addressKept': return s('data.warning.addressKept', { system: SYSTEM_NAMES[warning.system] ?? warning.system, site: warning.site, env: warning.env })
    case 'slsLogstoresLeft': return s('data.warning.slsLogstoresLeft', { site: warning.site, env: warning.env, n: warning.left })
    case 'botsIgnored': return s('data.warning.bots_ignored')
  }
}

/** `undo`: the failure came from 撤销导入, whose restore puts back the state before the undo, not before the import. */
const importErrorSentence = (error: unknown, undo: boolean): string => {
  const code = transferError(error)
  return code === 'NEWER_VERSION' ? s('data.newer') : code === 'NOT_SETTINGS_FILE' ? s('data.invalid')
    : code === 'IMPORT_FAILED_RESTORED' ? s(undo ? 'data.undo_failed_restored' : 'data.failed_restored')
    : code === 'IMPORT_FAILED' ? s('data.failed_unrestored') : code === 'UNDO_GONE' ? s('data.undo_gone') : s('error.generic')
}

/** What an import changes in the network check's extra addresses, each list in one line. */
function SaseChangeNote(props: { change: SaseChange }): ReactElement {
  const { change } = props
  const lines = ([['data.sase_targets_added', change.targetsAdded], ['data.sase_targets_removed', change.targetsRemoved]] as const)
    .filter(([, list]) => list.length > 0)
  return (
    <div className="rounded-control bg-warning/10 px-3 py-2 text-sm" data-testid="settings-import-sase">
      <p className="font-medium">{s('data.sase_change')}</p>
      <ul className="list-disc pl-5 text-xs">{lines.map(([key, list]) => <li key={key} className="break-all">{s(key, { list: list.join(', ') })}</li>)}</ul>
    </div>
  )
}

const choiceLabel = (choice: ExportChoice): string => s(`data.choice.${choice}`) // i18n-ignore: a catalog key

/** A credential whose area is unticked goes out with it: shown unticked and locked. */
const credentialOff = (credential: (typeof EXPORT_CREDENTIALS)[number], leftOut: ReadonlySet<ExportChoice>): boolean =>
  'area' in credential && leftOut.has(credential.area)

/** What goes into the file: every area and credential ticked to start with; the owner unticks what is personal. */
function ExportChecklist(props: { leftOut: ReadonlySet<ExportChoice>; disabled: boolean; onChange: (choice: ExportChoice, on: boolean) => void }): ReactElement {
  const box = (choice: ExportChoice, on: boolean, locked: boolean, hint?: string): ReactElement => (
    <label key={choice} className={cn('flex min-h-8 items-center gap-2 text-sm', locked && 'text-muted-foreground')}>
      {/* Focus starts on the first box: Enter must not export before the owner has looked at what goes in. */}
      <input type="checkbox" className="h-3.5 w-3.5" checked={on} disabled={props.disabled || locked} data-testid={`settings-export-choice-${choice}`} autoFocus={choice === EXPORT_AREAS[0]}
        onChange={(event) => props.onChange(choice, event.target.checked)} />
      <span>{choiceLabel(choice)}</span>
      {hint && <span className="text-xs">{hint}</span>}
    </label>
  )
  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="settings-export-choices">
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 font-medium">{s('data.choose_areas')}</legend>
        <div className="grid grid-cols-2 gap-x-6 max-md:grid-cols-1">{EXPORT_AREAS.map((area) => box(area, !props.leftOut.has(area), false))}</div>
        <p className="text-xs text-muted-foreground">{s('data.choose_areas_help')}</p>
      </fieldset>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 font-medium">{s('data.choose_credentials')}</legend>
        <div className="grid grid-cols-2 gap-x-6 max-md:grid-cols-1">{EXPORT_CREDENTIALS.map((credential) => {
          const locked = credentialOff(credential, props.leftOut)
          return box(credential.id, !locked && !props.leftOut.has(credential.id), locked, locked && 'area' in credential ? s('data.choose_needs', { area: choiceLabel(credential.area) }) : undefined)
        })}</div>
        <p className="text-xs text-muted-foreground">{s('data.choose_credentials_help')}</p>
      </fieldset>
    </div>
  )
}

export function DataSection(): ReactElement {
  const [exportStep, setExportStep] = useState<'idle' | 'confirm' | 'busy'>('idle')
  const exportWarning = useId()
  const [exportError, setExportError] = useState<unknown>(null)
  const [leftOut, setLeftOut] = useState<ReadonlySet<ExportChoice>>(() => new Set())
  // Something ticked that actually goes out: an area (every credential goes out with its area only).
  const exportsSomething = EXPORT_AREAS.some((area) => !leftOut.has(area))
  // The red warning only when a password or token actually goes out: a warning about nothing teaches to ignore it.
  const exportsSecrets = EXPORT_CREDENTIALS.some((c) => !credentialOff(c, leftOut) && !leftOut.has(c.id))
  const [picked, setPicked] = useState<{ preview: ImportPreview } | null>(null)
  const [importBusy, setImportBusy] = useState<'import' | 'undo' | null>(null)
  const [undoConfirm, setUndoConfirm] = useState(false)
  const undoWarning = useId()
  const [result, setResult] = useState<ImportResult | null>(takeImportResult)
  // Just imported (this load follows the import's reload): the scene plays the file landing once.
  const [landed, setLanded] = useState(() => result !== null && !result.undone)
  useEffect(() => {
    if (!landed) return
    const done = window.setTimeout(() => setLanded(false), 2600)
    return () => window.clearTimeout(done)
  }, [landed])
  // An import or undo that stopped half-way reloaded the page; its error is said after the reload.
  const [failedBefore] = useState(takeImportFailure)
  const [importError, setImportError] = useState<unknown>(failedBefore ? failedBefore.message : null)
  const [undoFailed, setUndoFailed] = useState(failedBefore?.undo ?? false)
  const exportTrigger = useRef<HTMLButtonElement>(null)
  const undoTrigger = useRef<HTMLButtonElement>(null)
  const importTrigger = useRef<HTMLButtonElement>(null)
  const previewTitle = useRef<HTMLParagraphElement>(null)
  // Where focus goes once the step it moves to is rendered: back to a trigger, or into the import preview.
  const refocus = useRef<RefObject<HTMLElement | null> | null>(null)
  useEffect(() => { refocus.current?.current?.focus(); refocus.current = null })
  const [backup, setBackup] = useState<ImportBackup | null>(null)
  const [clearing, setClearing] = useState<'idle' | 'ask' | 'busy' | 'done'>('idle')
  const [clearError, setClearError] = useState<unknown>(null)
  useEffect(() => { latestImportBackup().then(setBackup).catch(() => setBackup(null)) }, [])
  const doExport = async (): Promise<void> => {
    setExportStep('busy'); setExportError(null)
    try {
      // A credential of an unticked area goes out with it: Rust leaves it out too.
      if (await exportAllSettings([...leftOut])) notify('success', s('data.exported'))
    } catch (failure) { setExportError(failure) }
    refocus.current = exportTrigger
    setExportStep('idle')
  }
  // The same settings as text: shown, and copied, for pasting into a colleague's Penguin.
  const [copied, setCopied] = useState<string | null>(null)
  const doCopy = async (): Promise<void> => {
    setExportStep('busy'); setExportError(null)
    try {
      const { text } = await exportSettingsText([...leftOut])
      setCopied(text)
      await navigator.clipboard?.writeText(text)
      notify('success', s('data.copied'))
    } catch (failure) { setExportError(failure) }
    setExportStep('confirm')
  }
  // Pasted settings: previewed and imported exactly as a chosen file is.
  const [pasting, setPasting] = useState(false)
  // The side picked for each compared item (none: `defaultSide`).
  const [picks, setPicks] = useState<Record<string, CompareSide>>({})
  const [pasted, setPasted] = useState('')
  const pastedNow = useRef(false)
  const checkPasted = async (): Promise<void> => {
    setImportError(null); setUndoFailed(false); setResult(null); setUndoConfirm(false)
    try {
      const preview = await previewPastedSettings(pasted)
      refocus.current = previewTitle
      setPasting(false)
      setPicks({})
      setPicked({ preview })
    } catch (failure) { setImportError(failure) }
  }
  const pick = async (): Promise<void> => {
    setImportError(null); setUndoFailed(false); setResult(null); setUndoConfirm(false)
    try {
      const file = await pickImportFile()
      // Into the preview: its warning and 导入 come next; the button that had focus is gone.
      if (file) refocus.current = previewTitle
      setPicks({})
      setPicked(file)
    } catch (failure) { setPicked(null); setImportError(failure) }
  }
  const failed = (failure: unknown, undo: boolean): void => {
    // Stopped half-way and not put back: the pages' in-memory settings no longer match the database, and their next
    // write would go over it. Reloaded like a success, the error said after.
    if (transferError(failure) === 'IMPORT_FAILED') { keepImportFailure(failure, undo); reloadPenguin(); return }
    // The backup went (a credential changed since, or it aged out): 撤销导入 is offered no more.
    if (transferError(failure) === 'UNDO_GONE') setBackup(null)
    setImportError(failure); setImportBusy(null)
  }
  const comparing = picked !== null && picked.preview.version !== 2 && (picked.preview.items?.length ?? 0) > 0
  const summary = comparing ? pickSummary(picked.preview.items, picks) : null
  const nothingChanges = summary !== null && summary.change + summary.add + summary.remove === 0
  const doImport = async (): Promise<void> => {
    if (!picked) return
    setImportBusy('import'); setImportError(null); setUndoFailed(false)
    // Reloaded at once: until then the pages' in-memory settings could be written back over the imported ones.
    // Compared: every item goes with its side, so Rust builds the import the owner saw.
    const sides = comparing ? Object.fromEntries(picked.preview.items.filter((item) => item.state !== 'same').map((item) => [item.id, picks[item.id] ?? defaultSide(item)])) : undefined
    try { keepImportResult(await applyImportFile(picked.preview, sides)); reloadPenguin() } catch (failure) { failed(failure, false) }
  }
  const doUndo = async (id: string): Promise<void> => {
    setImportBusy('undo'); setImportError(null); setUndoFailed(true); setUndoConfirm(false)
    // Kept like an import's result: the owner sees it was undone, and anything it left out.
    try { keepImportResult({ ...await undoImport(id), undone: true }); reloadPenguin() } catch (failure) { failed(failure, true) }
  }
  const clear = async (): Promise<void> => {
    setClearing('busy'); setClearError(null)
    try {
      await invoke<string>('clear_all_packages')
      // What the old dialog's caller did: tabs back to a fresh one, and the (now empty) package lists.
      const state = useAppStore.getState()
      state.resetPackageTabs()
      state.setGrpcWebPackages([]); state.setGrpcPackages([]); state.setSdkPackages([])
      setClearing('done')
    } catch (failure) { setClearing('idle'); setClearError(failure) }
  }
  const cancelExport = (): void => { refocus.current = exportTrigger; setExportStep('idle') }
  const cancelUndo = (): void => { refocus.current = undoTrigger; setUndoConfirm(false) }
  const undoId = backup?.id ?? null
  const undoAt = backup?.at
  const undoTime = undoAt ? formatDate(new Date(undoAt), { dateStyle: 'medium', timeStyle: 'short' }) : '?'
  const PANEL = 'pg-ly-open flex flex-col gap-3 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-3'
  const HELP = 'max-w-[78ch] px-4 pb-3 text-[12.5px] leading-[1.6] text-muted-foreground'
  return (
    <div data-testid="settings-data">
      {/* What this page is for, drawn: these settings go into one file, and from the file into another Penguin. A leg
          flows while that is happening. */}
      <div role="img" aria-label={s('data.scene')} className="pg-ly-sheet mb-3.5 grid grid-cols-[auto_minmax(24px,1fr)_auto_minmax(24px,1fr)_auto] items-center px-[18px] py-4 max-md:hidden" data-testid="settings-data-scene">
        <div className="flex items-center gap-2.5">
          <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-card border border-solid border-border text-muted-foreground"><Laptop className="h-[22px] w-[22px]" /></span>
          <div><div className="text-sm font-semibold">{s('data.scene_here')}</div><div className="text-xs text-muted-foreground">{s('data.scene_here_sub')}</div></div>
        </div>
        <Wire live={exportStep === 'busy'} still={exportStep !== 'busy'} />
        <div className="flex items-center gap-2.5">
          <Tile icon={<FileJson />} tone="accent" className="h-11 w-11 [&>svg]:h-[22px] [&>svg]:w-[22px]" />
          <div><div className="text-sm font-semibold">{s('data.scene_file')}</div><div className="text-xs text-muted-foreground">{s('data.scene_file_sub')}</div></div>
        </div>
        <span className="relative flex min-w-6 items-center self-stretch">
          <Wire live={importBusy === 'import' || landed} still={importBusy !== 'import' && !landed} />
          {landed && <span aria-hidden="true" className="pg-ly-fly absolute top-1/2 grid h-7 w-7 place-items-center rounded-tip bg-primary text-primary-foreground shadow-md [&>svg]:h-4 [&>svg]:w-4" data-testid="settings-import-landing"><FileJson /></span>}
        </span>
        <div className="flex items-center gap-2.5">
          <div className="text-right"><div className="text-sm font-semibold">{s('data.scene_there')}</div><div className="text-xs text-muted-foreground">{s('data.scene_there_sub')}</div></div>
          <span className="relative shrink-0">
            {/* The other Penguin: green once the file has landed (a state colour). */}
            <span aria-hidden="true" data-testid="settings-data-there" className={cn('grid h-11 w-11 place-items-center rounded-card border border-solid border-border', landed ? 'text-[var(--pg-ok)]' : 'text-muted-foreground')}><Laptop className="h-[22px] w-[22px]" /></span>
            {landed && [['-left-2 -top-1', '1.45s'], ['-right-2 top-0', '1.55s'], ['-right-1 bottom-1', '1.65s']].map(([at, delay]) => (
              <Sparkle key={at} aria-hidden="true" style={{ animationDelay: delay }} className={cn('pg-ly-spark pointer-events-none absolute h-3.5 w-3.5 fill-current text-[var(--pg-ly-gold)] opacity-0', at)} />
            ))}
          </span>
        </div>
      </div>

      <Sheet label={s('data.export')} testId="settings-export-card">
        <SheetHead icon={<ArrowUpFromLine />} tone="neutral" title={s('data.export')} sub={s('data.export_sub')}>
          {/* Never while an import or undo is writing: the file would hold settings only half replaced. */}
          {exportStep === 'idle' && <button ref={exportTrigger} type="button" className={cn(ROW_PRIMARY_BUTTON, 'pg-ly-press')} disabled={importBusy !== null} onClick={() => { setLeftOut(new Set()); setCopied(null); setExportStep('confirm') }}>{s('data.export_button')}</button>}
        </SheetHead>
        <p className={HELP}>{s('data.export_help')}</p>
        <p className={HELP} data-testid="settings-export-lark">{s('data.export_lark')}</p>
        {exportStep !== 'idle' && (
          <div role="alertdialog" aria-label={s('data.export')} aria-describedby={exportWarning} className={PANEL} data-testid="settings-export-confirm"
            onKeyDown={(event) => { if (event.key === 'Escape' && exportStep !== 'busy') { event.stopPropagation(); cancelExport() } }}>
            <ExportChecklist leftOut={leftOut} disabled={exportStep === 'busy'} onChange={(choice, on) => setLeftOut((now) => {
              const next = new Set(now)
              if (on) next.delete(choice); else next.add(choice)
              return next
            })} />
            {/* Only the plain-text warning is a danger; choosing what goes in is an everyday step. */}
            {exportsSecrets
              ? <p id={exportWarning} className="rounded-control bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive" data-testid="settings-export-warning">{s('data.export_warning')}</p>
              : <p id={exportWarning} className="text-sm text-muted-foreground" data-testid="settings-export-no-secrets">{s('data.export_no_secrets')}</p>}
            {!exportsSomething && <p className="text-sm text-muted-foreground" data-testid="settings-export-nothing">{s('data.choose_none')}</p>}
            <div className="flex gap-2">
              <button type="button" className={PRIMARY_BUTTON} disabled={exportStep === 'busy' || importBusy !== null || !exportsSomething} onClick={() => void doExport()}>{exportStep === 'busy' ? s('data.exporting') : s('data.export_confirm')}</button>
              <button type="button" className={TEXT_BUTTON} disabled={exportStep === 'busy' || importBusy !== null || !exportsSomething} onClick={() => void doCopy()} data-testid="settings-export-copy"><Copy className="h-4 w-4" aria-hidden="true" />{s('data.copy_json')}</button>
              <button type="button" className={TEXT_BUTTON} disabled={exportStep === 'busy'} onClick={() => { setCopied(null); cancelExport() }}>{s('common.cancel')}</button>
            </div>
            {copied !== null && (
              <div className="relative" data-testid="settings-export-json">
                <pre className="max-h-[320px] overflow-auto rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-code)] p-3 pr-24 font-mono text-[12px] leading-[1.6] text-[var(--pg-ly-code-ink)]">{copied}</pre>
                <button type="button" className={cn(ROW_BUTTON, 'absolute right-2 top-2 gap-1')} onClick={() => { void navigator.clipboard?.writeText(copied).then(() => notify('success', s('data.copied'))) }}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{s('data.copy_again')}</button>
              </div>
            )}
          </div>
        )}
        {exportError !== null && <div className="px-4 pb-3"><ErrorNote sentence={s('error.generic')} error={exportError} /></div>}
      </Sheet>

      <Sheet label={s('data.import')} testId="settings-import-card" className="overflow-clip">
        <SheetHead icon={<ArrowDownToLine />} tone="neutral" title={s('data.import')} sub={s('data.import_sub')}>
          {!picked && !pasting && <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={importBusy !== null} onClick={() => { setPasted(''); setPasting(true) }} data-testid="settings-import-paste">{s('data.paste_json')}</button>}
          {!picked && <button ref={importTrigger} type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={importBusy !== null} onClick={() => void pick()}>{s('data.import_button')}</button>}
        </SheetHead>
        <p className={HELP}>{s('data.import_help')}</p>
        {pasting && !picked && (
          <div className={PANEL} data-testid="settings-import-paste-panel" onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setPasting(false) } }}>
            <div className="h-[300px] resize-y overflow-hidden rounded-control border border-[var(--pg-ly-line-soft)] focus-within:border-ring" role="group" aria-label={s('data.paste_label')}
              onPasteCapture={() => { pastedNow.current = true }}>
              <JsonEditor value={pasted} onChange={(text) => { setPasted(pastedNow.current ? tidyJson(text) : text); pastedNow.current = false }} />
            </div>
            <div className="flex gap-2">
              <button type="button" className={PRIMARY_BUTTON} disabled={pasted.trim() === '' || importBusy !== null} onClick={() => void checkPasted()} data-testid="settings-import-paste-check">{s('data.paste_check')}</button>
              <button type="button" className={TEXT_BUTTON} onClick={() => setPasting(false)}>{s('common.cancel')}</button>
            </div>
          </div>
        )}
        {picked && (
          <div className={PANEL} data-testid="settings-import-preview">
            <p ref={previewTitle} tabIndex={-1} className="text-sm font-medium outline-none" data-testid="settings-import-preview-title">{s(picked.preview.version === 2 ? 'data.preview_title_v2' : comparing ? 'data.cmp.title' : 'data.preview_title')}</p>
            {picked.preview.exportedAt !== null && <p className="text-xs text-muted-foreground">{s('data.preview_from', { time: formatDate(new Date(picked.preview.exportedAt), { dateStyle: 'medium', timeStyle: 'short' }), version: picked.preview.appVersion ?? '?' })}</p>}
            {/* A v2 file merges: nothing here is replaced, so only what it brings is counted. */}
            {comparing
              ? <ImportCompare items={picked.preview.items} picks={picks} onPick={(id, side) => setPicks((now) => ({ ...now, [id]: side }))}
                  onPickAll={(side) => setPicks(Object.fromEntries(picked.preview.items.filter((item) => item.state !== 'same').map((item) => [item.id, side])))} />
              : <CountList counts={picked.preview.counts} local={picked.preview.version === 2 ? undefined : picked.preview.local} />}
            {picked.preview.version === 2 && (
              <div className="text-sm" data-testid="settings-import-v2">
                <p>{s('data.v2_merge')}</p>
                <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                  <li>{s('data.v2_merge_address')}</li>
                  <li>{s('data.v2_merge_headers')}</li>
                </ul>
              </div>
            )}
            {picked.preview.aiAllows.length > 0 && (
              <div className="rounded-control bg-warning/10 px-3 py-2 text-sm" data-testid="settings-import-ai-allows"><p className="font-medium">{s('data.ai_allows')}</p><ul className="list-disc pl-5 text-xs">{picked.preview.aiAllows.map((allow) => {
                const { label, hint } = operationWords(allow.module, allow.op)
                return <li key={`${allow.module}.${allow.op}\u0000${allow.site}\u0000${allow.env}`}><span className="font-medium">{label}</span><span className="text-muted-foreground"> · {placeWords(allow)}</span>{hint && <span className="block text-muted-foreground">{hint}</span>}</li>
              })}</ul></div>
            )}
            {picked.preview.aiLoosened.length > 0 && (
              <div className="rounded-control bg-warning/10 px-3 py-2 text-sm" data-testid="settings-import-ai-loosened"><p className="font-medium">{s('data.ai_loosened')}</p><ul className="list-disc pl-5 text-xs">{picked.preview.aiLoosened.map((change) => (
                <li key={`${change.module}.${change.op}\u0000${change.site}\u0000${change.env}`}><span className="font-medium">{operationWords(change.module, change.op).label}</span><span className="text-muted-foreground"> · {placeWords(change)}</span>
                  {loosenedWords(change).map((line) => <span key={line} className="block text-muted-foreground">{line}</span>)}</li>
              ))}</ul></div>
            )}
            {picked.preview.sase && <SaseChangeNote change={picked.preview.sase} />}
            {picked.preview.botsIgnored && <p className="text-sm text-muted-foreground" data-testid="settings-import-bots-ignored">{s('data.warning.bots_ignored')}</p>}
            {summary
              ? <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-[var(--pg-ly-line-soft)] pt-3 text-sm" role="status" data-testid="settings-import-summary">
                  {nothingChanges
                    ? <span className="text-muted-foreground">{s('data.cmp.nothing')}</span>
                    : <>
                        <span>{s('data.cmp.sum_change', { count: summary.change })}</span>
                        <span>{s('data.cmp.sum_add', { count: summary.add })}</span>
                        <span className={summary.remove > 0 ? 'font-semibold text-destructive' : ''}>{s('data.cmp.sum_remove', { count: summary.remove })}</span>
                        <span className="text-muted-foreground">{s('data.cmp.sum_keep', { count: summary.keep })}</span>
                        <span className="text-muted-foreground">{s('data.cmp.backed_up')}</span>
                      </>}
                </p>
              : <p className="rounded-control bg-warning/10 px-3 py-2 text-sm font-medium" role="alert" data-testid="settings-import-warning">{s(picked.preview.version === 2 ? 'data.import_warning_v2' : 'data.import_warning')}</p>}
            <div className="flex gap-2">
              <button type="button" className={DANGER_BUTTON} disabled={importBusy !== null || Object.keys(picked.preview.counts).length === 0 || nothingChanges} onClick={() => void doImport()} data-testid="settings-import-apply">{importBusy === 'import' ? s('data.importing') : s('data.import_apply')}</button>
              <button type="button" className={TEXT_BUTTON} disabled={importBusy !== null} onClick={() => { refocus.current = importTrigger; setPicked(null) }}>{s('common.cancel')}</button>
            </div>
          </div>
        )}
        {result && (
          <div className={PANEL} data-testid="settings-import-result">
            <p className="flex items-center gap-2 text-sm font-medium text-[var(--pg-ly-ok-ink)]"><Check className="h-4 w-4" aria-hidden="true" />{s(result.undone ? 'data.undone' : 'data.imported')}</p>
            <CountList counts={result.counts} stagger={!result.undone} />
            {result.warnings.length > 0 && (
              <div className="text-sm"><p>{s('data.warnings')}</p><ul className="list-disc pl-5 text-xs text-muted-foreground">{result.warnings.map((warning, i) => <li key={i}>{warningSentence(warning)}</li>)}</ul></div>
            )}
          </div>
        )}
        {undoId && (
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5" data-testid="settings-import-undo">
            <Undo2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">{s('data.undo_help', { time: undoTime })}</span>
            {!undoConfirm && <button ref={undoTrigger} type="button" className={ROW_BUTTON} disabled={importBusy !== null} onClick={() => setUndoConfirm(true)}>{importBusy === 'undo' ? s('data.undoing') : s('data.undo')}</button>}
            {undoConfirm && (
              <div role="alertdialog" aria-label={s('data.undo')} aria-describedby={undoWarning} className="pg-ly-open flex w-full flex-col gap-3 rounded-control border border-destructive/40 bg-destructive/10 px-3 py-3" data-testid="settings-undo-confirm"
                onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); cancelUndo() } }}>
                <p id={undoWarning} className="text-sm font-medium text-destructive">{s('data.undo_warning', { time: undoTime })}</p>
                <div className="flex gap-2">
                  <button type="button" className={DANGER_BUTTON} disabled={importBusy !== null} onClick={() => void doUndo(undoId)}>{s('data.undo_confirm')}</button>
                  {/* Focus starts on 取消: one Enter must not replace every setting. */}
                  <button type="button" autoFocus className={TEXT_BUTTON} onClick={cancelUndo}>{s('common.cancel')}</button>
                </div>
              </div>
            )}
          </div>
        )}
        {importError !== null && <div className="px-4 pb-3"><ErrorNote sentence={importErrorSentence(importError, undoFailed)} error={importError} /></div>}
      </Sheet>

      <Sheet label={s('data.cache')} testId="settings-cache-card">
        <SheetHead icon={<Trash2 />} tone="neutral" title={s('data.cache')} sub={s('data.cache_help')}>
          {clearing === 'done' && <StatusPill tone="ok" icon={<Check />} testId="settings-cache-done">{s('data.cleared')}</StatusPill>}
          {/* Asked once, in place: one click must not delete every installed package. */}
          {clearing === 'ask' ? (
            <>
              <button type="button" className={ROW_BUTTON} autoFocus onClick={() => setClearing('idle')}>{s('common.cancel')}</button>
              <button type="button" className={cn(ROW_PRIMARY_BUTTON, 'bg-destructive text-destructive-foreground hover:bg-destructive/90')} onClick={() => void clear()} data-testid="settings-cache-confirm">{s('data.clear_confirm')}</button>
            </>
          ) : <button type="button" className={ROW_DANGER_BUTTON} disabled={clearing === 'busy'} onClick={() => setClearing('ask')} data-testid="settings-cache-clear">{clearing === 'busy' ? s('data.clearing') : s('data.clear')}</button>}
        </SheetHead>
        {clearError !== null && <div className="px-4 pb-3"><ErrorNote sentence={s('error.generic')} error={clearError} /></div>}
      </Sheet>
      {/* Only while there are any: environments an earlier Penguin kept without a site. */}
      <UnsitedEnvironments />
    </div>
  )
}

const KEYCAP = 'inline-flex h-6 min-w-6 items-center justify-center rounded-tip border border-b-2 border-[var(--pg-ly-line)] bg-card px-1.5 font-mono text-xs font-medium text-foreground'

/** A combination as keys one would press: each on its own cap. */
function Keys(props: { keys: string; big?: boolean }): ReactElement {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {props.keys.split(' + ').map((key, index) => <kbd key={index} className={cn(KEYCAP, props.big && 'pg-ly-chip h-8 min-w-8 px-2 text-sm')}>{key}</kbd>)}
    </span>
  )
}

/** The keys just pressed, written the way the list writes them (`⌘ + Shift + I`, `⌃ + ⌥ + ⌘ + S`); null for a key alone
 *  that is no shortcut. The physical key is read, so ⌥S is S, not ß. */
export function pressedKeys(event: KeyPress, mac: boolean): string | null {
  const combo = comboOf(event)
  if (combo === null) return null
  const main = event.ctrlKey || (mac && event.metaKey)
  if (!main && !event.altKey && keyName(event) !== 'Esc') return null // i18n-ignore: key names
  return keysLabel(combo, mac)
}

type ShortcutList = Array<{ category: string; items: Array<{ keys: string; description: string; alternative?: string }> }>

/** 防止休眠's shortcut: the keys now, change them (the next press, refused when another shortcut has it, it has no
 *  ⌘ / ⌃ to keep it away from typing, or typing / Penguin already uses it (⌘C, ⌘Z…); Esc cancels) or clear them. Kept in Penguin's storage. */
function SleepShortcutCard(props: { mac: boolean; combo: string | null; onChange(combo: string | null): void; others: ShortcutList }): ReactElement {
  const { mac, combo, onChange } = props
  const others = useRef(props.others)
  others.current = props.others
  const [recording, setRecording] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    if (!recording) return
    setRecordingShortcut(true)
    const listen = (event: KeyboardEvent): void => {
      const next = comboOf(event)
      if (next === null) return
      // The press is the new shortcut: no page shortcut runs on it.
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') { setRecording(false); return }
      const keys = keysLabel(next, mac)
      const taken = others.current.flatMap((section) => section.items).find((item) => item.keys === keys || item.alternative === keys)
      if (taken) { setProblem(s('sleep.clash', { keys, name: taken.description })); return }
      if (!event.ctrlKey && !(mac && event.metaKey)) { setProblem(s('sleep.need_mod', { mods: mac ? `⌘ ${s('shortcuts.or')} ⌃` : 'Ctrl' })); return } // i18n-ignore: key names
      if (reservedCombo(next, mac)) { setProblem(s('sleep.reserved', { keys })); return }
      setPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY, next)
      onChange(next)
      setRecording(false)
    }
    window.addEventListener('keydown', listen, true)
    return () => { window.removeEventListener('keydown', listen, true); setRecordingShortcut(false); setProblem(null) }
  }, [recording, mac, onChange])
  const clear = (): void => { setPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY, ''); onChange(null) }
  return (
    <Sheet label={s('sleep.title')} testId="sleep-shortcut">
      <SheetHead icon={<Coffee />} tone="neutral" title={s('sleep.title')} sub={s('sleep.sub')} />
      <div className="flex flex-wrap items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-sm">
        <span className="min-w-0 flex-1">{s('sleep.toggle')}</span>
        {recording
          ? <span className="inline-flex h-7 items-center rounded-control border border-dashed border-primary px-3 text-xs text-primary">{s('sleep.listening')}</span>
          : combo === null ? <span className="text-xs text-muted-foreground">{s('sleep.none')}</span> : <Keys keys={keysLabel(combo, mac)} />}
        <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={() => setRecording((on) => !on)}>{s(recording ? 'common.cancel' : 'sleep.change')}</button>
        {!recording && combo !== null && <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={clear}>{s('sleep.clear')}</button>}
      </div>
      {problem !== null && <p role="alert" className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2 text-xs text-destructive">{problem}</p>}
      <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-xs text-muted-foreground">{s('sleep.startup')}</p>
    </Sheet>
  )
}

export function ShortcutsSection(): ReactElement {
  const mac = isMacPlatform(currentPlatform())
  const mod = mac ? '⌘' : 'Ctrl' // i18n-ignore: key names
  const [text, setText] = useState('')
  const searchBar = usePinned<HTMLDivElement>(text)
  // The last combination pressed while this page is open: it finds its own row.
  const [pressed, setPressed] = useState<string | null>(null)
  const [sleepCombo, setSleepCombo] = useState(() => preventSleepShortcut(mac))
  useEffect(() => {
    const seen = (event: KeyboardEvent): void => {
      // Typing in the search field is typing, not trying a shortcut.
      if (event.target instanceof HTMLInputElement && !event.metaKey && !event.ctrlKey && !event.altKey) return
      const keys = pressedKeys(event, mac)
      if (keys !== null) setPressed(keys)
    }
    window.addEventListener('keydown', seen)
    return () => window.removeEventListener('keydown', seen)
  }, [mac])
  const sections = [
    { category: s('shortcuts.global'), items: [
      { keys: `${mod} + ,`, description: s('shortcuts.open_settings'), alternative: undefined as string | undefined },
      { keys: `${mod} + /`, description: s('shortcuts.cheat_sheet'), alternative: undefined },
      { keys: `${mod} + I`, description: s('shortcuts.network'), alternative: undefined },
    ] },
    ...shortcutSections(mac).map((section) => ({ category: `${s('shortcuts.client')} · ${section.category}`, items: section.items.map((item) => ({ keys: item.keys, description: item.description, alternative: item.alternative })) })),
  ]
  // Every other shortcut: a new prevent-sleep shortcut may not take one of these.
  const others: ShortcutList = sections.map((section) => ({ ...section, items: [...section.items] }))
  if (sleepCombo !== null) sections[0]!.items.push({ keys: keysLabel(sleepCombo, mac), description: s('sleep.toggle'), alternative: undefined })
  const needle = text.trim().toLowerCase()
  const shown = sections.map((section) => ({ ...section, items: section.items.filter((item) => needle === '' || item.description.toLowerCase().includes(needle) || item.keys.toLowerCase().includes(needle) || section.category.toLowerCase().includes(needle)) })).filter((section) => section.items.length > 0)
  const total = sections.reduce((sum, section) => sum + section.items.length, 0)
  const known = pressed !== null && sections.some((section) => section.items.some((item) => item.keys === pressed || item.alternative === pressed))
  return (
    <div data-testid="settings-shortcuts">
      <PageHead icon={<Keyboard />} title={s('nav.shortcuts')} lead={s('lead.shortcuts')}>
        {/* Press one and see it: the page answers with the keys it heard, and marks the row that is theirs. */}
        <div className="flex min-h-[58px] w-[232px] shrink-0 flex-col items-center justify-center gap-1.5 rounded-card border border-dashed border-muted-foreground/40 px-3 py-2 max-md:hidden" data-testid="shortcut-pressed" aria-live="polite">
          {pressed === null ? <span className="text-xs text-muted-foreground">{s('shortcuts.try')}</span> : (
            <>
              <Keys key={pressed} keys={pressed} big />
              <span className={cn('text-xs', known ? 'text-[var(--pg-ly-ok-ink)]' : 'text-muted-foreground')}>{s(known ? 'shortcuts.found' : 'shortcuts.unknown')}</span>
            </>
          )}
        </div>
      </PageHead>
      <SleepShortcutCard mac={mac} combo={sleepCombo} onChange={setSleepCombo} others={others} />
      {/* Pinned at the top of the page as the list scrolls under it (owner 2026-12-06). */}
      <div ref={searchBar} className="sticky top-0 z-10 -mx-7 -mt-2 mb-1.5 bg-[var(--pg-ly-canvas)] px-7 py-2 max-md:-mx-4 max-md:px-4" data-testid="shortcut-search-bar">
      <label className="relative block">
        <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
        <input type="search" value={text} aria-label={s('shortcuts.search')} onChange={(event) => setText(event.target.value)} data-testid="shortcut-search"
          className="h-[34px] w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-9 pr-3 text-sm shadow-[var(--pg-ly-shadow)] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
      </label>
      </div>
      <Sheet label={s('nav.shortcuts')} testId="shortcut-list">
        <header className="flex items-center gap-2 px-4 py-3">
          <h3 className="flex-1 text-[14.5px] font-semibold">{s('shortcuts.all')}</h3>
          <span className="text-xs text-muted-foreground">{s('shortcuts.count', { count: total })}</span>
        </header>
        {shown.length === 0 && <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3 text-[12.5px] text-muted-foreground" data-testid="shortcut-none">{s('shortcuts.none_match')}</p>}
        {shown.map((section) => (
          <section key={section.category} aria-label={section.category}>
            <h4 className="border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-1.5 text-xs font-semibold text-muted-foreground">{section.category}</h4>
            <div className="grid grid-cols-2 gap-x-8 px-4 max-md:grid-cols-1">
              {section.items.map((item) => {
                const hit = pressed !== null && (item.keys === pressed || item.alternative === pressed)
                return (
                  // Keyed by the press, so pressing the same keys again marks the row again.
                  <div key={`${item.keys}${hit ? pressed : ''}`} data-testid="shortcut-row" data-hit={hit || undefined}
                    className={cn('-mx-2 flex min-h-[40px] items-center gap-2.5 rounded-control px-2 text-sm', hit && 'pg-ly-arrive bg-[var(--pg-ly-accent-soft)]')}>
                    <span className="min-w-0 flex-1">{item.description}</span>
                    <Keys keys={item.keys} />
                    {item.alternative && <><span className="text-xs text-muted-foreground">{s('shortcuts.or')}</span><Keys keys={item.alternative} /></>}
                  </div>
                )
              })}
            </div>
          </section>
        ))}
      </Sheet>
    </div>
  )
}

/** Pasted settings, laid out two spaces deep; text that is not whole JSON yet is left as it is. A long digit run is
 *  left too: JSON.parse would round a number past 2^53 and the import would then hold a different value. */
export function tidyJson(text: string): string {
  if (/\d{16,}/.test(text)) return text
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
}
