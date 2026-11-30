import { copyTextToClipboard } from '../lib/clipboard'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  ArrowLeftRight,
  Ban,
  Braces,
  Code2,
  Copy,
  Download,
  FileText,
  Info,
  MoreHorizontal,
  Package,
  Pencil,
  Plus,
  RotateCcw,
  Settings,
  SlidersHorizontal,
  Terminal,
  TriangleAlert,
  X,
} from 'lucide-react'

import { getPersistedValue } from '@/lib/app-persistence'
import { fillCarriedVersions, legacyPlace, restoreClientTabs, versionlessTabIds } from '@/lib/client-tab-migration'
import {
  newCallId,
  type ClientNetworkCheck,
  type ClientMethod,
  type ClientPinnedPackage,
  type ClientProtocol,
  type ClientRegistryListing,
  type ClientRequestDefinition,
  type ClientService,
  type ClientVariable,
  type EnvironmentPair,
} from './clientApi'
import { activeEnvironmentIds, clientApi, placeGone, unresolvedHeaders, useClientPackages } from './penguinClientApi'
import { environmentRows } from './penguinEnvironments'
import { ConfirmDialog, Hint, KindBadge, QuickFind, Switch, TEXT_BUTTON, notify, useLeavePagePrompt } from '../components/page'
import { cn } from '../features/workbench/cn'
import { Button, EnvInput, PathInput } from '../features/workbench/ui'
import { fuzzyFilter } from '../lib/fuzzy'
import { VariableAddForm, type VariableAddTargets, type VariableTarget } from '../features/workbench/VariableAddForm'
import { ClientDialog, ClientStatusBar } from './ClientChrome'
import { AddressBarRow, WorkbenchFrame, WorkbenchPanelHead } from '../features/workbench/WorkbenchFrame'
import { BodyEditor, formatJson } from '../features/workbench/BodyEditor'
import { VariableCompletionContext, type VariableCompletionValue } from '../features/workbench/VariableSuggest'
import { variableRows } from '../features/workbench/variableCompletion'
import { ClientEnvironmentPicker } from './ClientEnvironmentPicker'
import {
  EMPTY_BODY,
  bodyForEditor,
  addressMissing,
  apiDefinition, followSelectedVersion,
  generateDefaultJson,
  interpolate,
  isLoopbackUrl,
  isStreaming,
  validateBody,
  variableEmpty,
  variableNames,
} from './clientAssist'
import { PROTOCOL_CHIPS, TRANSPORT_CHIPS, curlCommand } from './clientDesk'
import { ProtoDefinitionsDialog, RequestDocDialog } from './ClientDocDialogs'
import { applyCurl, environmentFromCurl, parseCommand, requestDocModel, type ParsedCurl } from './clientImportDoc'
import { currentPlatform, isMacPlatform, resolveShortcut, shortcutSections, type ShortcutAction, allowedInSettings } from './clientShortcuts'
import { diagnosticsReport, grpcurlCommand, mcpCall } from './clientDiagnostics'
import { ClientPackageInstaller, type ClientInstallOutcome } from './ClientPackageInstaller'
import { MissingPackageOffer, RequestFileInput, downloadRequestFile } from './RequestFileControls'
import { missingPackage, type MissingPackage } from './clientRequestFile'
import { pairListed, useEnvironmentLists, useSiteLists, valueName } from './siteLists'
import { useSites } from '../sites/sitesApi'
import { PLACE_STORAGE_KEY, keepPlace, startPlace } from './defaultPlace'
import { choiceVersions, pairChoice, pairLabel, pairRows, pairValues } from './environmentPair'
import { ClientResponsePane } from './ClientResponsePane'
import { aiCallTab, readAiCall } from './clientAiCall'
import { useOpenTarget } from '../openLink'
import { callInput, requestForMethod } from './clientRequest'
import { HeaderRows, ROW_INPUT } from './ClientHeaderRows'
import { errorDetails, pickFirst, plainError, plainInstallError } from './clientErrors'
import { registryPollDelay } from './clientPackages'
/** Whether the first read of packages and environments finished (a restored tab waits for it). */
type SettingsRead = { state: 'loading' | 'ready' } | { state: 'failed'; code: string; message: string }
import { pairSettingsHash, settingsHash, WORKBENCH_HASH, type OpenMethodRoute, type SettingsRoute } from './clientSettingsRoute'
import { RequestSigningDialog } from './RequestSigningDialog'
import { SendMascot } from '../shell/SendMascot'
import { identityLabel, isIdentityVariable, loadSigningMemory, missingSigningVariables, ownedSigningMemory, placeholderName, rememberSigning, saveOwnedSigningMemory, signingForPackage, withoutShadowingVariables, withVariables, type OwnedSigningMemory, type PackageSigning, type SigningNames, type SigningPlace } from './requestSigningForm'
import { ClientSidebar, packageKey } from './ClientSidebar'
import { ClientTabBar, ProtocolBadge } from './ClientTabBar'
import {
  PROTOCOL_LABELS,
  browserTabStorage,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  duplicateTab,
  emptyDefinition,
  executionKey as tabExecutionKey,
  selectionMissing,
  moveTab,
  newTab,
  nextProtocol,
  resetTab,
  reloadWouldLose,
  saveTabs,
  tabLabel,
  tabStorageKey,
  applyCallResult,
  tabStorageFailed,
  onTabStorageFailure,
  onPlaceRenamed,
  renamedChoice,
  switchProtocol,
  flipTransport,
  transportOf,
  type RequestTab,
  type TabsState,
} from './clientTabs'
import { t, tn } from '../lib/i18n'

// The Client page: tab bar, package sidebar, URL bar, request panel, response panel and status bar. Calls run on this
// machine through Penguin's own clients (penguinClientApi.ts). Requests and responses are shown exactly as sent and
// received; the open tabs are kept in Penguin's app storage. No Collections, history or saved requests.

export interface ClientPageProps {
  /** `#penguin/open/…`: opens a tab with that method of the installed version. */
  openMethod?: OpenMethodRoute
  /** `#penguin/settings/…`: the settings view over the workbench. */
  settings?: SettingsRoute | null
  /** False while another module shows: kept alive, hidden, its keyboard shortcuts off. */
  active?: boolean
  /** Counts the shell's "Keyboard shortcuts" requests: each new value opens the Client's own shortcuts dialog. */
  shortcutsRequest?: number
}

const SECTION_LABEL = 'text-xs font-semibold text-foreground'
/** The request header-row inputs. */
const TOOL_BUTTON = 'inline-flex h-8 w-8 [&>svg]:!h-4 [&>svg]:!w-4 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted hover:text-foreground'
const DIALOG_PRE = 'rounded-control max-h-[50vh] w-full overflow-auto whitespace-pre border border-border p-3 font-mono text-xs leading-5'

interface SearchEntry {
  key: string
  /** A method: its protocol badge. */
  protocol?: ClientProtocol
  /** Anything else: what it is. */
  kind?: string
  title: string
  subtitle: string
  /** The package: the only part of a row that may be cut. */
  detail?: string
  open: () => void
}

const startMessage = (): string => t('page.start')
const SAVE_TABS_MS = 250

/** Everything a result depends on: the request and its environment's variables. */
export function executionKey(
  tab: { definition: ClientRequestDefinition; environmentId: string | null },
  environments: ReadonlyArray<{ id: string; version: number | string }>,
): string {
  return tabExecutionKey(tab, environments, apiDefinition)
}

/**
 * The one place that knows whether an overlay is open: every dialog, popover
 * and menu of the Client is a `role="dialog"` / `role="menu"` element (or is
 * marked `data-pg-overlay`) inside the page. The shortcut dispatcher asks it
 * before ⌘↵ sends, so a new dialog is covered without touching the dispatcher.
 */
export const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [data-pg-overlay]'
export function overlayOpen(root: ParentNode | null): boolean {
  return root?.querySelector(OVERLAY_SELECTOR) != null
}

/** The SDK call target on the one path line: `Service.method`. */
export function sdkPathText(definition: Pick<ClientRequestDefinition, 'service_name' | 'method_name'>): string {
  return `${definition.service_name ?? ''}${definition.method_name === undefined ? '' : `.${definition.method_name}`}`
}

/** `Service.method` back to the two fields (the last dot splits; a lone name is the service). */
export function parseSdkPath(text: string): Pick<ClientRequestDefinition, 'service_name' | 'method_name'> {
  const dot = text.lastIndexOf('.')
  return dot < 0 ? { service_name: text, method_name: undefined } : { service_name: text.slice(0, dot), method_name: text.slice(dot + 1) }
}

/** The package explorer over the page under 768 px: its title and close, with the dialog's focus handling. */
function VariableRows(props: {
  prefix: string
  variables: ClientVariable[]
  onChange: (variables: ClientVariable[]) => void
}): ReactElement {
  const { prefix, variables, onChange } = props
  const set = (index: number, next: ClientVariable) => onChange(variables.map((item, position) => (position === index ? next : item)))
  return (
    <>
      {variables.map((variable, index) => (
        <div key={index} className="group flex items-center gap-1.5">
          <input className={ROW_INPUT} aria-label={t('page.rowKey', { prefix, number: index + 1 })} value={variable.key} onChange={(event) => set(index, { ...variable, key: event.target.value })} />
          <input className={cn(ROW_INPUT, 'flex-[2]')} aria-label={t('page.rowValue', { prefix, number: index + 1 })} value={variable.value ?? ''} onChange={(event) => set(index, { key: variable.key, value: event.target.value })} />
          <button type="button" className={TOOL_BUTTON} aria-label={t('page.rowRemove', { prefix: prefix.toLowerCase(), number: index + 1 })} onClick={() => onChange(variables.filter((_, position) => position !== index))}>−</button>
        </div>
      ))}
      <Button variant="ghost" size="sm" className="h-7 self-start px-2 text-xs" onClick={() => onChange([...variables, { key: '', value: '' }])}><Plus className="h-3.5 w-3.5" />{t('page.rowAdd', { prefix: prefix.toLowerCase() })}</Button>
    </>
  )
}

function freshTabs(): TabsState {
  const tab = newTab(emptyDefinition(), newCallId())
  return { tabs: [tab], activeTabId: tab.id }
}

export function ClientPage(props: ClientPageProps): ReactElement {
  const storageKey = tabStorageKey()
  const restoredCount = useRef(0)
  const carriedWithoutVersion = useRef<Set<string>>(new Set())
  /** The stored tabs are back (or there were none): a tab with no place may take the default one now. */
  const [restored, setRestored] = useState(false)
  const describing = useRef(new Set<string>())
  const [loaded, setLoaded] = useState(false)
  const packages = useClientPackages()
  const [described, setDescribed] = useState<Record<string, ClientService[] | undefined>>({})
  const [describeFailed, setDescribeFailed] = useState<Record<string, boolean>>({})
  // Penguin's environment lists, read again whenever they change anywhere (the environment manager too).
  const environmentLists = useEnvironmentLists()
  const environments = useMemo(() => environmentRows(environmentLists), [environmentLists])
  const [variableToFill, setVariableToFill] = useState<string | null>(null)
  const versions = useMemo(() => choiceVersions(environments), [environments])
  const [signingFormOpen, setSigningFormOpen] = useState(false)
  const [pathEditing, setPathEditing] = useState(false)
  const [signingState, setSigningState] = useState<OwnedSigningMemory>({ owner: null, memory: {} })
  const [settingsRead, setSettingsRead] = useState<SettingsRead>({ state: 'loading' })
  const [tabsState, setTabsStateRaw] = useState<TabsState>(freshTabs)
  const [message, setMessage] = useState(startMessage)
  const [messageDetails, setMessageDetails] = useState<string | undefined>(undefined)
  // The tab whose Send / check was refused for having no package and method: the sidebar says so too.
  const [pickHintTab, setPickHintTab] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [diagnostics, setDiagnostics] = useState<{ callId: string; text: string; part: 'report' | 'grpcurl' | 'mcp' } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [explorerOpen, setExplorerOpen] = useState(false)
  // A Send that cannot go: the reason, next to the URL bar (no panel, no toast); `link` offers to set the address.
  const [addressNudge, setAddressNudge] = useState<{ count: number; text: string; link: boolean } | null>(null)
  // The status line repeats the note; it goes with it, unless something newer has replaced it.
  const nudgeText = useRef<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [dialog, setDialog] = useState<null | 'proto' | 'doc' | 'packages' | 'shortcuts' | 'curl' | 'network'>(null)
  const [curlText, setCurlText] = useState('')
  const [curlParsed, setCurlParsed] = useState<ParsedCurl | null>(null)
  /** An opened request names a package version that is not installed: its install is offered. */
  const [packageOffer, setPackageOffer] = useState<MissingPackage | null>(null)
  const [network, setNetwork] = useState<ClientNetworkCheck | null>(null)
  const [networkRunning, setNetworkRunning] = useState(false)
  const [registryList, setRegistryList] = useState<ClientRegistryListing | null>(null)
  const [registryLoading, setRegistryLoading] = useState(false)
  const [registryError, setRegistryError] = useState<string | null>(null)
  /** The storage failed: tabs are kept in memory only for this run. */
  const [tabsNotKept, setTabsNotKept] = useState(tabStorageFailed)
  const [installBusy, setInstallBusy] = useState<string | null>(null)
  const mac = isMacPlatform(currentPlatform())
  /** Compact toggles that keep the request pane to METHOD / HEADERS / BODY. */
  const [variablesOpen, setVariablesOpen] = useState(false)
  const [headersMenuOpen, setHeadersMenuOpen] = useState(false)
  const [assistantOpen, setAssistantOpen] = useState(false)
  /** The sites and their environments: what the top bar offers. */
  const lists = useSiteLists()
  const tabs = tabsState.tabs
  // The tabs as last rendered: a late answer checks it is still awaited.
  const tabsNow = useRef(tabs)
  tabsNow.current = tabs
  const tab = tabs.find((candidate) => candidate.id === tabsState.activeTabId) ?? tabs[0]!
  const setTabsState = useCallback((change: (state: TabsState) => TabsState) => {
    setTabsStateRaw((state) => change(state))
  }, [])
  const updateTab = useCallback((id: string, change: (tab: RequestTab) => RequestTab) => {
    setTabsState((state) => ({ ...state, tabs: state.tabs.map((candidate) => (candidate.id === id ? change(candidate) : candidate)) }))
  }, [setTabsState])
  const setActiveTabId = (id: string) => setTabsState((state) => ({ ...state, activeTabId: id }))
  // The tab's site and environment, kept as `SITE/ENV` (environmentPair.ts).
  const environmentId = tab.environmentId ?? ''
  const setEnvironmentId = (choice: string) => updateTab(tab.id, (current) => ({ ...current, environmentId: choice || null }))
  // A tab with no pair starts on the last pick while it is still on, else the default rule (defaultPlace.ts);
  // once per tab, so a pick cleared on purpose stays cleared. A tab seen with a pair (restored, or opened with one)
  // is placed already: a site picked before its environment empties it for a moment and must not be filled again.
  const placed = useRef(new Set<string>())
  useEffect(() => {
    if (tab.environmentId !== null) {
      placed.current.add(tab.id)
      return
    }
    if (!restored || placed.current.has(tab.id)) return
    placed.current.add(tab.id)
    const start = startPlace(lists, PLACE_STORAGE_KEY)
    if (start) updateTab(tab.id, (current) => (current.environmentId === null ? { ...current, environmentId: start } : current))
  }, [lists, restored, tab.id, tab.environmentId, updateTab])
  const pickEnvironment = (choice: string): void => {
    setEnvironmentId(choice)
    keepPlace(PLACE_STORAGE_KEY, choice)
  }

  // The tabs come back from Penguin's app storage once the installed packages are known: the first time, the old
  // Client's tabs are carried over (client-tab-migration.ts). A tab already edited here is kept beside them.
  useEffect(() => {
    if (!loaded || restored) return
    setRestored(true)
    const storage = browserTabStorage()
    const context = { packages, lists: environmentLists, activeEnvironmentIds: activeEnvironmentIds() }
    if (storage.getItem(PLACE_STORAGE_KEY) === null) {
      const place = legacyPlace(context)
      if (place) keepPlace(PLACE_STORAGE_KEY, place)
    }
    const carrying = storage.getItem(storageKey) === null
    const stored = restoreClientTabs(storage, storageKey, getPersistedValue, context)
    setTabsNotKept(tabStorageFailed())
    restoredCount.current = stored?.tabs.length ?? 0
    if (!stored) return
    // Carried over before the packages could be read: their versions are filled in once the packages are listed.
    if (carrying) carriedWithoutVersion.current = versionlessTabIds(stored)
    setTabsStateRaw((state) => {
      const untouched = state.tabs.length === 1 && state.tabs[0]!.result === null
        && JSON.stringify(state.tabs[0]!.definition) === JSON.stringify(emptyDefinition())
      return untouched ? stored : { ...state, tabs: [...stored.tabs, ...state.tabs] }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the packages are first known
  }, [loaded])

  // A carried-over tab saved without a version gets the installed one as soon as Penguin lists its package (the
  // store's list: App's own listing and the packages watcher fill it even when the Client's read failed).
  useEffect(() => {
    if (!restored || carriedWithoutVersion.current.size === 0) return
    setTabsStateRaw((state) => {
      const filled = fillCarriedVersions(state, carriedWithoutVersion.current, packages)
      carriedWithoutVersion.current = filled.pending
      return filled.state
    })
  }, [restored, packages])

  // Keep the tabs in Penguin's app storage.
  useEffect(() => {
    if (!restored || tabStorageFailed()) return
    // False: the storage failed; tabs stay in memory only for this run.
    const save = (): void => { if (!saveTabs(browserTabStorage(), storageKey, tabsState)) setTabsNotKept(tabStorageFailed()) }
    const timer = setTimeout(save, SAVE_TABS_MS)
    // A reload right after a keystroke keeps it.
    window.addEventListener('pagehide', save)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pagehide', save)
    }
  }, [tabsState, storageKey, restored])

  // A site or environment renamed in Settings: the open tabs move with it (siteCascade.ts).
  useEffect(() => onPlaceRenamed((from, to) => setTabsStateRaw((state) => ({
    ...state,
    tabs: state.tabs.map((one) => {
      const moved = renamedChoice(one.environmentId, from, to)
      return moved === one.environmentId ? one : { ...one, environmentId: moved }
    }),
  }))), [])

  // A save the database refused later (the write is queued) switches to memory only and says so.
  useEffect(() => onTabStorageFailure(() => setTabsNotKept(true)), [])

  useLeavePagePrompt(reloadWouldLose(tabs, tabsNotKept))

  const setDefinition = (change: Partial<ClientRequestDefinition>) =>
    updateTab(tab.id, (current) => ({ ...current, definition: { ...current.definition, ...change } }))
  const report = (text: string, failed = false, details?: string) => {
    setMessage(text)
    setError(failed)
    setMessageDetails(details)
    if (text) notify(failed ? 'error' : 'success', text, details)
  }
  // Progress and a send's outcome, which the response panel shows: never a notification.
  const showProgress = (text: string) => {
    setMessage(text)
    setError(false)
    setMessageDetails(undefined)
  }
  const fail = (failure: { code: string; message: string }) => report(plainError(failure), true, errorDetails(failure))

  // A failed read: a notification; the settings window's own table says it there, so no toast over the window.
  const showLoadFailure = (failure: { code: string; message: string }) => {
    setMessage(plainError(failure)); setError(true); setMessageDetails(errorDetails(failure))
    if (!props.settings) notify('error', plainError(failure), errorDetails(failure))
  }

  const load = async (): Promise<void> => {
    setSettingsRead({ state: 'loading' })
    showProgress(t('common.loading'))
    const packagesResult = await clientApi.listPackages()
    if (!packagesResult.ok) {
      showLoadFailure(packagesResult)
      setSettingsRead({ state: 'failed', code: packagesResult.code, message: packagesResult.message })
      // The tabs and environments still work: only the packages could not be read.
      setLoaded(true)
      return
    }
    setSettingsRead({ state: 'ready' })
    setLoaded(true)
  }
  // Once restored, the status line says what came back.
  useEffect(() => {
    if (!restored || settingsRead.state !== 'ready') return
    showProgress(restoredCount.current > 0 ? t('page.restored', { count: restoredCount.current }) : t('page.loaded'))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, after the first load
  }, [restored])
  const loadRef = useRef(load)
  loadRef.current = load
  // The workspace loads by itself.
  useEffect(() => { void loadRef.current() }, [])

  // The sidebar shows every package of the tab's protocol with its services: describe the ones not read yet.
  const describePackage = useCallback(async (pkg: ClientPinnedPackage): Promise<void> => {
    const key = packageKey(pkg)
    if (describing.current.has(key)) return
    describing.current.add(key)
    setDescribeFailed((current) => ({ ...current, [key]: false }))
    const result = await clientApi.describePackage(pkg.protocol, pkg.package)
    if (result.ok) setDescribed((current) => ({ ...current, [key]: result.data }))
    else {
      describing.current.delete(key)
      setDescribeFailed((current) => ({ ...current, [key]: true }))
      fail(result)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fail only reports
  }, [])
  // Every protocol's packages are read (⌘E matches the method across them); a switched version is read again.
  useEffect(() => {
    describing.current = new Set([...describing.current].filter((key) => packages.some((pkg) => packageKey(pkg) === key)))
    for (const pkg of packages) void describePackage(pkg)
  }, [packages, describePackage])

  const selectedPackageKey = tab.definition.package.name ? packageKey({ protocol: tab.definition.protocol, package: tab.definition.package }) : null
  const selectedServices = selectedPackageKey ? described[selectedPackageKey] ?? [] : []
  const currentMethod = tab.definition.method_full_name
    ? selectedServices.flatMap((service) => service.methods).find((method) => method.fullName === tab.definition.method_full_name) ?? null
    : null

  /** A request on that method, from a tab's definition (the tab's URL, headers and variables stay). */
  const definitionFor = (base: ClientRequestDefinition, pkg: ClientPinnedPackage, service: ClientService, method: ClientMethod): ClientRequestDefinition =>
    requestForMethod(base, pkg, service, method, signingForPackage(base, pkg.package, ownedSigningMemory(signingState, storageKey)))

  const chooseMethod = (pkg: ClientPinnedPackage, service: ClientService, method: ClientMethod) => {
    if (isStreaming(method)) {
      report(t('page.streaming'), true)
      return
    }
    const definition = definitionFor(tab.definition, pkg, service, method)
    updateTab(tab.id, (current) => ({ ...current, definition, result: null, resultFor: null }))
  }

  // `#penguin/open/…` (a link into the Client): once that package is read, a new tab on the method; only the installed
  // version opens (nothing installs from a link). Done or not there, the address goes back to Penguin.
  const openRequest = props.openMethod
  const openKey = openRequest ? packageKey({ protocol: openRequest.protocol, package: { name: openRequest.package, version: openRequest.version } }) : null
  const openServices = openKey ? described[openKey] : undefined
  const openId = openRequest ? JSON.stringify(openRequest) : null
  const openedFrom = useRef<string | null>(null)
  useEffect(() => {
    // Off the open route, the next link (the same method again too) opens again.
    if (!openRequest) { openedFrom.current = null; return }
    if (!loaded || openedFrom.current === openId) return
    const pkg = packages.find((candidate) => candidate.protocol === openRequest.protocol && candidate.package.name === openRequest.package && candidate.package.version === openRequest.version)
    if (pkg && openServices === undefined && !describeFailed[packageKey(pkg)]) return // still reading it
    const service = openServices?.find((candidate) => candidate.fullName === openRequest.service || candidate.name === openRequest.service)
    const method = service?.methods.find((candidate) => candidate.name === openRequest.method)
    if (!pkg || !service || !method) report(t('page.openMissing'), true)
    else if (isStreaming(method)) report(t('page.streaming'), true)
    else {
      openedFrom.current = openId
      const opened = newTab(definitionFor(emptyDefinition(pkg.protocol), pkg, service, method), newCallId())
      setTabsState((state) => ({ tabs: [...state.tabs, opened], activeTabId: opened.id }))
    }
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${WORKBENCH_HASH}`)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one open per link, once its package is read
  }, [openId, loaded, openServices, packages, describeFailed])

  // "Open in Penguin": a call the AI made opens in a new tab with its stored request and answer, never sent again.
  useOpenTarget(['client'], (target) => {
    void readAiCall(target.call).then(async (call) => {
      if (!call || call.kind !== 'client') { notify('error', t('openLink.callGone')); return }
      const { definition, environmentId, result } = await aiCallTab(call)
      const id = newCallId()
      const opened: RequestTab = { ...newTab(definition, id), environmentId, result, resultFor: null }
      setTabsState((state) => ({ tabs: [...state.tabs, opened], activeTabId: opened.id }))
    }).catch((failure: unknown) => notify('error', t('openLink.callGone'), failure instanceof Error ? failure.message : String(failure)))
  })

  const executeInput = (current: RequestTab) => callInput(current.definition, current.environmentId, packages, current.exactPackage)

  // Send is not disabled until a method and a URL are there: the button says why instead, and nothing is sent.
  const chosen = pairRows(tab.environmentId, environments)
  // The tab's pair was removed from Settings (its site or environment): what needs one says so plainly.
  const sitesNow = useSites()
  const placeGoneText = chosen.pair && sitesNow.loaded && sitesNow.error === null && !pairListed(lists, chosen.pair) ? placeGone(chosen.pair) : null
  // The pair's values as this tab's protocol reads them (penguinEnvironments.ts: its own list first).
  const protocolRows = useMemo(() => environmentRows(environmentLists, tab.definition.protocol), [environmentLists, tab.definition.protocol])
  // `{{` completion: the values a send would use for this tab's place, where they come from.
  const completion: VariableCompletionValue = {
    rows: variableRows({ personal: pairValues(tab.environmentId, protocolRows), request: tab.definition.variables ?? [] }),
    placeChosen: chosen.pair !== null,
    onChoosePlace: () => document.querySelector<HTMLButtonElement>('[data-testid="client-place-site"] button')?.click(),
    // "Add NAME" in every list: saved through the same calls as the URL tag's form.
    add: { ...variableTargets(), canRequest: true },
    scope: `${tab.id}|${tab.environmentId ?? ''}`,
  }
  // Where the address can be set: this tab's site × environment, with or without Client values yet.
  const addressHref = chosen.pair === null ? undefined : pairSettingsHash(chosen.pair)
  const refusedLocally = (): boolean => {
    if (selectionMissing(tab.definition)) {
      setPickHintTab(tab.id)
      report(interpolate(tab.definition.url, literalVariables).includes('{{') || !tab.definition.url.trim() ? t('page.pickAndUrl', { first: pickFirst() }) : pickFirst(), true)
      return true
    }
    const nudge = (text: string, link: boolean): void => {
      nudgeText.current = text
      showProgress(text)
      setAddressNudge((current) => ({ count: (current?.count ?? 0) + 1, text, link }))
    }
    if (!tab.definition.url.trim()) {
      nudge(t('client.enterUrl'), false)
      return true
    }
    // The address goes as written; only a variable with no value at its start has nowhere to go.
    if (addressMissing(tab.definition.url, literalVariables)) {
      if (!chosen.pair) nudge(t('env.chooseOrWrite'), false)
      else if (placeGoneText !== null) nudge(placeGoneText, false)
      else nudge(t('env.noValueFor', { name: pairLabel(chosen.pair), variable: variableNames(tab.definition.url)[0]! }), true)
      return true
    }
    if (signingMissing.length > 0) {
      report(signingUnset, true)
      return true
    }
    return false
  }

  // Two Sends and ⌘↵ share this: `calling` is only seen after the next render, so a second press before it is held off here.
  const sendingNow = useRef<string | null>(null)
  const send = async (): Promise<void> => {
    if (tab.calling || sendingNow.current === tab.id || refusedLocally()) return
    const lacking = tab.exactPackage ? missingPackage(tab.definition, packages) : null
    if (lacking) {
      setPackageOffer(lacking)
      return
    }
    const callId = newCallId()
    const id = tab.id
    sendingNow.current = id
    queueMicrotask(() => { sendingNow.current = null })
    // The version sent is the version the tab keeps: the request and its response name the same one.
    const definition = followSelectedVersion(tab.definition, packages, tab.exactPackage)
    // A name with no value in the path or the body goes out as written, like Postman: said, not stopped. A header
    // whose name has no value is left out, as Penguin's send always did (penguinClientApi.ts `sentMetadata`): said too.
    const literal = variableNames([definition.service_path ?? '', definition.body].join(' ')).filter(isEmptyVariable)
    const dropped = unresolvedHeaders(definition, literalVariables)
    const notes = [
      ...(literal.length > 0 ? [t('page.sentAsWritten', { list: literal.map((name) => `{{ ${name} }}`).join(', ') })] : []),
      ...(dropped.length > 0 ? [t('page.headersLeftOut', { list: dropped.join(', ') })] : []),
    ]
    if (notes.length > 0) report(notes.join(' '), true)
    const sending = { ...tab, definition }
    const sent = executionKey(sending, versions)
    updateTab(id, (current) => ({ ...current, definition, calling: true, callId, result: null, resultFor: null }))
    showProgress(t('page.calling'))
    const input = executeInput(sending)
    // The x-penguin-id correlation header is added by the call (penguinClientApi.ts), never here.
    const result = await clientApi.execute({ ...input, call_id: callId })
    // Only the tab still waiting for THIS call takes the answer, its status line and its refusal box included.
    const awaited = tabsNow.current.some((candidate) => candidate.id === id && candidate.callId === callId)
    updateTab(id, (current) => applyCallResult(current, callId, result.ok ? result.data : null, sent))
    if (!awaited) return
    setDiagnostics(null)
    if (result.ok) {
      const line = `${result.data.outcome} · ${result.data.status} · ${result.data.duration_ms} ms`
      // A call that did not succeed notifies; a good one or a cancel the person asked for only shows in the response panel.
      if ((result.data.outcome === 'COMPLETED' && result.data.status === 'OK') || result.data.outcome === 'CANCELLED') showProgress(line)
      else report(line, true)
    } else {
      fail(result)
    }
  }

  const cancel = async (): Promise<void> => {
    if (!tab.callId) return
    const result = await clientApi.cancel(tab.callId)
    if (result.ok) report(t('page.cancelRequested'))
    else fail(result)
  }

  const copy = async (text: string, done: string): Promise<boolean> => {
    try {
      await copyTextToClipboard(text)
      report(done)
      return true
    } catch {
      report(t('page.noClipboard'), true)
      return false
    }
  }

  // B6: diagnostics / copy-as from the open tab's result (nothing is fetched).
  const copyDiagnostics = async (part: 'report' | 'grpcurl' | 'mcp'): Promise<void> => {
    if (!tab.result) return
    const text = part === 'report'
      // The place is named only while the request and pair are still exactly what produced this result.
      ? diagnosticsReport(tab.result, chosen.pair && tab.resultFor === executionKey(tab, versions)
        ? { site: valueName(lists.sites, chosen.pair.site), environment: valueName(lists.environments, chosen.pair.environment) }
        : null)
      : part === 'grpcurl'
        ? grpcurlCommand(tab.result)
        : JSON.stringify(mcpCall(apiDefinition(tab.definition), chosen.pair ? valueName(lists.environments, chosen.pair.environment) : null), null, 2)
    if (text === null) {
      report(t('page.grpcurlOnly'), true)
      return
    }
    setDiagnostics({ callId: tab.result.call_id, text, part })
    await copy(text, part === 'report' ? t('page.copiedDiagnostics') : part === 'grpcurl' ? t('page.copiedGrpcurl') : t('page.copiedMcp'))
  }

  // The pair's values, then the request's own over them.
  const placeValues = pairValues(environmentId, protocolRows)
  const literalVariables = [...(tab.definition.variables ?? []), ...placeValues]
  // One rule for every {{ NAME }} on the page: a value counts as filled; blank or unknown does not.
  const chosenVariables = literalVariables
  const isEmptyVariable = (name: string): boolean => variableEmpty(name, chosenVariables)
  const variablesKey = chosenVariables.map((variable) => `${variable.key}=${isEmptyVariable(variable.key) ? 0 : 1}`).join()

  // Request signing: what the chosen site and environment lacks. A blank value is no value.
  const signingServiceName = placeholderName(tab.definition.signing_service)
  const signingKeyName = placeholderName(tab.definition.signing_key?.variable)
  // A key is always the pair's; a service of an identity too: a variable of the request does not stand in.
  const signingFromEnvironment = isIdentityVariable(signingServiceName) || isIdentityVariable(signingKeyName)
  const signingVariables = [...(signingFromEnvironment ? [] : tab.definition.variables ?? []), ...placeValues]
  const filled = (variables: readonly ClientVariable[]): string[] => variables.filter((variable) => variable.value.trim()).map((variable) => variable.key)
  // The request's own variable hides the pair's at send, and is never a key.
  const keyHidden = (tab.definition.variables ?? []).some((own) => own.key.toLowerCase() === signingKeyName?.toLowerCase())
  const signingMissing = missingSigningVariables(tab.definition, filled(signingVariables), keyHidden ? [] : filled(placeValues))
  const signingPlaceLabel = chosen.pair ? pairLabel(chosen.pair) : null
  const signingFor = identityLabel({ service: signingServiceName ?? '', key: signingKeyName ?? '' }, [signingVariables, ...environments.map((candidate) => candidate.variables)])
  const signingUnset = !signingPlaceLabel
    ? t('hmac.chooseEnvironment')
    : placeGoneText !== null
      ? placeGoneText
    : t(signingMissing.includes(signingKeyName ?? '') ? 'hmac.noKey' : 'hmac.noService', { environment: signingPlaceLabel, service: signingFor })
  const signingNote = tab.definition.hmac_enabled !== true
    ? null
    : tab.definition.protocol !== 'grpc'
      ? t('hmac.grpcOnly')
      : signingMissing.length > 0
        ? signingUnset
        : null
  const applySigning = (signing: PackageSigning): void => {
    const variables = withoutShadowingVariables(tab.definition.variables, signing)
    const change = variables === undefined ? signing : { ...signing, variables }
    const next: ClientRequestDefinition = { ...tab.definition, ...change }
    if (signing.signing_key === undefined) delete next.signing_key
    updateTab(tab.id, (current) => ({ ...current, definition: { ...current.definition, ...change } }))
    setSigningState((state) => ({ owner: storageKey, memory: rememberSigning(ownedSigningMemory(state, storageKey), next) }))
  }
  /** Values into the row for a pair, made when there is none; false when refused (the reason is already shown). */
  const saveMyValues = async (pair: EnvironmentPair, next: ClientVariable[]): Promise<boolean> => {
    const { mine } = pairRows(pairChoice(pair), environments)
    const result = mine
      ? await clientApi.updateEnvironment(mine.id, mine.version, mine.color, withVariables(mine.variables, next))
      : await clientApi.createEnvironment(pair, 'green', next)
    if (!result.ok) {
      fail(result)
      return false
    }
    return true
  }

  /**
   * One identity for the pair: a typed key goes to this machine's keychain first (never into the values), then the
   * service name and the key's "set" mark into the pair's values. A key the keychain refuses writes nothing.
   */
  const writeSigningIdentity = async (place: SigningPlace, names: SigningNames, service: string, key: string | null): Promise<boolean> => {
    const result = await clientApi.saveSigningIdentity(place.pair, names, service, key)
    if (!result.ok) {
      fail(result)
      return false
    }
    return true
  }

  const copyCurl = async (): Promise<void> => {
    if (refusedLocally()) return
    const command = curlCommand(tab.definition, literalVariables)
    if (command === null) {
      report(t('page.curlOnly'), true)
      return
    }
    await copy(command, t('page.copiedCurl'))
  }
  // A request file opens in a new tab; a package version that is not installed is offered for install, never another one.
  const openRequestFile = (name: string, definition: ClientRequestDefinition): void => {
    const opened = { ...newTab({ ...definition, body: bodyForEditor(definition.body) }, newCallId()), exactPackage: true }
    setTabsState((state) => ({ tabs: [...state.tabs, opened], activeTabId: opened.id }))
    setDialog(null)
    setPackageOffer(missingPackage(definition, packages))
    report(t('page.requestFileOpened', { name }))
  }

  // A variable with no value, filled in where it is used: the pair's values, or the request's.
  const saveVariable = async (name: string, target: VariableTarget, value: string): Promise<boolean> => {
    if (target === 'request') {
      updateTab(tab.id, (current) => ({ ...current, definition: { ...current.definition, variables: withVariables(current.definition.variables ?? [], [{ key: name, value }]) } }))
      report(t('page.variableSaved', { name, place: t('vars.form.request') }))
      return true
    }
    if (!chosen.pair) return false
    const saved = await saveMyValues(chosen.pair, [{ key: name, value }])
    if (saved) report(t('page.variableSaved', { name, place: pairLabel(chosen.pair) }))
    return saved
  }

  /** Where a value for this tab's place may be saved, through saveVariable. */
  function variableTargets(): Omit<VariableAddTargets, 'canRequest'> {
    return { place: chosen.pair && pairLabel(chosen.pair), canMine: true, save: (target, value, name) => saveVariable(name, target, value) }
  }

  // A package's last HMAC setting, beside the tabs (never a key).
  useEffect(() => { setSigningState({ owner: storageKey, memory: loadSigningMemory(browserTabStorage(), storageKey) }) }, [storageKey])
  useEffect(() => { saveOwnedSigningMemory(browserTabStorage(), storageKey, signingState) }, [signingState, storageKey])

  // Tab bar actions.
  const addTab = () => {
    const created = newTab(emptyDefinition(tab.definition.protocol), newCallId())
    setTabsState((state) => ({ tabs: [...state.tabs, created], activeTabId: created.id }))
  }
  // ⌘E: match the method in the next protocol's packages, else clear it.
  const chooseProtocol = (next: ClientProtocol) => {
    const list = packages.map((pkg) => ({ protocol: pkg.protocol, package: pkg.package, services: described[packageKey(pkg)] ?? [] }))
    updateTab(tab.id, (current) => ({
      ...current,
      definition: switchProtocol(current.definition, next, list),
      result: null,
      resultFor: null,
    }))
  }
  const cycleProtocol = () => chooseProtocol(nextProtocol(tab.definition.protocol))

  // ⌘F searches the described methods / services / SDK functions and the environments.
  const query = searchQuery.trim()
  const searchEntries: SearchEntry[] = query
    ? [
        ...fuzzyFilter(packages.flatMap((pkg) => (described[packageKey(pkg)] ?? []).flatMap((service) =>
          service.methods
            .filter((method) => !isStreaming(method))
            .map((method) => ({
              key: `method:${packageKey(pkg)}:${method.fullName}`,
              protocol: pkg.protocol,
              title: method.name,
              subtitle: service.fullName,
              detail: pkg.package.name,
              open: () => chooseMethod(pkg, service, method),
            })),
        )), query, (entry) => `${entry.subtitle} ${entry.title}`).slice(0, 30),
        // The environments, by their site and environment: picking one chooses that pair for the tab.
        ...fuzzyFilter(environments.flatMap((candidate) => {
          const pair = candidate.site_code && candidate.environment_code ? { site: candidate.site_code, environment: candidate.environment_code } : null
          return pair ? [{ candidate, pair, label: pairLabel(pair) }] : []
        }), query, (entry) => entry.label)
          .map(({ candidate, pair, label }) => ({
            key: `environment:${candidate.id}`,
            kind: t('env.environment'),
            title: label,
            subtitle: `${candidate.variables.length} variable(s)`,
            open: () => setEnvironmentId(pairChoice(pair)),
          })),
      ]
    : []
  const pickSearch = (index: number): void => {
    searchEntries[index]?.open()
    setSearchOpen(false)
  }

  const runNetworkCheck = async (): Promise<void> => {
    if (refusedLocally()) return
    setNetworkRunning(true)
    setNetwork(null)
    const result = await clientApi.networkCheck(executeInput(tab))
    setNetworkRunning(false)
    if (result.ok) {
      setNetwork(result.data)
      report(result.data.reachable ? t('page.netOk', { target: result.data.target, ms: result.data.latency_ms ?? 0 }) : t('page.netFail', { error: result.data.error ?? t('page.notReachable') }), !result.data.reachable)
    } else {
      fail(result)
    }
  }

  // The package installer (⌘S / the sidebar "+"). The registry list answers from its cache at once; while the
  // registry is read (`refreshing`) the dialog asks again every 1.5 s, else every minute (penguinClientApi.ts).
  const registryFailedPolls = useRef(0)
  const registryAsked = useRef(0)
  const loadRegistry = (refresh = false) => {
    const asked = ++registryAsked.current
    setRegistryError(null)
    setRegistryLoading(true)
    void clientApi.packageRegistry(refresh).then((result) => {
      // Only the newest question counts: a slow older answer never replaces a newer list.
      if (asked !== registryAsked.current) return
      setRegistryLoading(false)
      if (result.ok) {
        registryFailedPolls.current = result.data.errors.length > 0 && !refresh ? registryFailedPolls.current + 1 : 0
        setRegistryList(result.data)
      } else setRegistryError(plainError(result))
    })
  }
  const registryRefreshing = registryList?.refreshing === true
  useEffect(() => {
    if (dialog !== 'packages' || registryLoading || registryList === null) return
    const timer = setTimeout(() => loadRegistry(false), registryPollDelay(registryList, Math.max(0, registryFailedPolls.current - 1)))
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadRegistry is recreated every render
  }, [dialog, registryLoading, registryList, registryRefreshing])
  const openInstaller = () => {
    setDialog('packages')
    loadRegistry()
  }
  const installPackage = async (name: string, versionOrTag: string): Promise<ClientInstallOutcome> => {
    setInstallBusy(`${name}@${versionOrTag}`)
    report(t('page.installing', { spec: `${name}@${versionOrTag}` }))
    // The installed list follows by itself (Penguin's store); a switched version is described again.
    const result = await clientApi.installPackage(name, versionOrTag)
    setInstallBusy(null)
    if (!result.ok) {
      // The dialog says what went wrong; the status bar stays out of it.
      report('')
      return { ok: false, message: `${name}@${versionOrTag}: ${plainInstallError(result)}`, details: errorDetails(result) }
    }
    const message = t('page.installed', { spec: `${name}@${result.data.selection.version}` })
    report(message)
    return { ok: true, message }
  }
  const uninstallPackage = async (pkg: ClientPinnedPackage): Promise<void> => {
    const name = pkg.package.name
    setInstallBusy(`${name}:remove`)
    const result = await clientApi.uninstallPackage(pkg.protocol, name)
    setInstallBusy(null)
    if (!result.ok) {
      fail(result)
      return
    }
    report(t('page.removedMine', { name }))
  }

  const toggle = (name: NonNullable<typeof dialog>) => setDialog((open) => (open === name ? null : name))
  // Every ⌘/Ctrl shortcut, wherever the focus is (the body editor included); Esc closes what is open, else
  // cancels the running call.
  const runShortcut = (action: ShortcutAction) => {
    switch (action) {
      case 'cheatSheet': return toggle('shortcuts')
      case 'networkCheck':
        if (dialog !== 'network') void runNetworkCheck()
        return toggle('network')
      case 'curlImport': return toggle('curl')
      // Dialog priority: any open dialog, popover or menu keeps ⌘↵ from sending.
      case 'send': return overlayOpen(pageRef.current?.closest('.pg-workbench') ?? pageRef.current) ? undefined : void send()
      case 'requestDoc': return toggle('doc')
      case 'proto': return toggle('proto')
      case 'cycleProtocol': return cycleProtocol()
      case 'search': return setSearchOpen((open) => !open)
      case 'newTab': return addTab()
      case 'closeTab': return setTabsState((state) => closeTab(state, tab.id, newCallId()))
      case 'resetTab':
        updateTab(tab.id, resetTab)
        return report(t('page.tabReset'))
      case 'packageInstaller':
        if (dialog === 'packages') return setDialog(null)
        return openInstaller()
    }
  }
  const pageRef = useRef<HTMLElement | null>(null)
  const shortcutRef = useRef<(event: globalThis.KeyboardEvent) => void>(() => undefined)
  shortcutRef.current = (event) => {
    if (props.active === false) return
    // The signing form acts on the tab it opened over: no shortcut may change it. It has its own Escape.
    if (signingFormOpen) return
    if (event.key === 'Escape') {
      if (searchOpen) setSearchOpen(false)
      else if (dialog) setDialog(null)
      else if (tab.calling && !props.settings) void cancel()
      return
    }
    const action = resolveShortcut(event, mac)
    if (!action) return
    event.preventDefault()
    if (props.settings && !allowedInSettings(action)) return
    runShortcut(action)
  }
  // The shell's "Keyboard shortcuts" entry, while the Client shows: the Client's own list, not the old cheat sheet.
  useEffect(() => {
    if (props.shortcutsRequest) setDialog('shortcuts')
  }, [props.shortcutsRequest])
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent) => shortcutRef.current(event)
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
  }, [])

  const bodyIssues = currentMethod && currentMethod.requestFields.length > 0 ? validateBody(currentMethod.requestFields, tab.definition.body) : []
  const resolvedUrl = interpolate(tab.definition.url, literalVariables)
  const webTransport = transportOf(tab.definition)
  // A note about this environment's address goes when the address or the environment changes.
  useEffect(() => {
    setAddressNudge(null)
    const text = nudgeText.current
    nudgeText.current = null
    if (text !== null) setMessage((current) => (current === text ? '' : current))
  }, [tab.id, environmentId, tab.definition.protocol, tab.definition.url, resolvedUrl])
  // What a {{ NAME }} tag means here: its value; a secret's is never shown.
  const variableHint = (name: string): string => {
    const same = (variable: { key: string }): boolean => variable.key.toLowerCase() === name.toLowerCase()
    const literal = literalVariables.find(same)?.value
    if (literal) return literal
    return t('page.variableUnsetAdd')
  }
  const loopback = isLoopbackUrl(resolvedUrl)
  const formatBody = () => {
    try {
      setDefinition({ body: bodyForEditor(formatJson(tab.definition.body)) })
    } catch {
      report(t('page.badJson'), true)
    }
  }
  const resetBody = () => setDefinition({ body: currentMethod && currentMethod.requestFields.length > 0 ? JSON.stringify(generateDefaultJson(currentMethod.requestFields), null, 2) : EMPTY_BODY })
  const responsePane = (
    <ClientResponsePane
      result={tab.result}
      calling={tab.calling}
      onCopy={(text, what) => copy(text, `${what} copied.`)}
      onDiagnostics={(part) => void copyDiagnostics(part)}
      start={selectionMissing(tab.definition) ? { packages: packages.filter((pkg) => pkg.protocol === tab.definition.protocol).length, onAddPackage: openInstaller, onSearch: () => setSearchOpen(true) } : undefined}
    />
  )
  // What a diagnostics copy put on the clipboard, shown in its own dialog: the response panel shows only the
  // response. Closed by default; the menu item opens it.
  const shownDiagnostics = diagnostics && tab.result && diagnostics.callId === tab.result.call_id ? diagnostics : null
  const diagnosticsDialog = shownDiagnostics && (
    <ConfirmDialog wide title={t(`resp.shown.${shownDiagnostics.part}`)} onClose={() => setDiagnostics(null)}
      footer={<>
        <button type="button" className={TEXT_BUTTON} onClick={() => void copy(shownDiagnostics.text, t('page.copiedDiagnostics'))}>{t('common.copy')}</button>
        <button type="button" className={TEXT_BUTTON} onClick={() => setDiagnostics(null)}>{t('common.close')}</button>
      </>}>
      <pre aria-label={t('resp.diagnosticsReport')} className="max-h-[60vh] overflow-auto whitespace-pre rounded-control border border-border bg-muted/30 p-3 font-mono text-xs leading-5">{shownDiagnostics.text}</pre>
    </ConfirmDialog>
  )
  const executionNote = t('page.execution', { note: t('page.executionDefault') })

  const requestPanel = (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden border-r border-border max-lg:border-b max-lg:border-r-0" aria-label={t('keys.request')}>
      {(signingNote !== null || loopback || addressNudge !== null) && (
        // Any refusal or signing message: here, so the URL bar never moves and no message covers another's action.
        <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1 text-xs" data-testid="client-method-line">
          {addressNudge && (
            <p role="alert" data-testid="client-address-nudge" className="pg-message-in flex min-w-0 max-w-full shrink-0 items-center gap-2 text-foreground">
              <span className="min-w-0 truncate" title={addressNudge.text}>{addressNudge.text}</span>
              {!addressNudge.link ? null : addressHref
                ? <a className="shrink-0 whitespace-nowrap font-medium text-primary underline-offset-2 hover:underline" href={addressHref}>{t('env.setAddress')}</a>
                : null}
              <button type="button" aria-label={t('common.close')} className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-tiny text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => setAddressNudge(null)}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
            </p>
          )}
          {signingNote !== null && (
            <p className="flex min-w-0 max-w-full shrink-0 items-center gap-2 text-muted-foreground" role="note" data-testid="client-hmac-note">
              <span className="min-w-0 truncate" title={signingNote}>{signingNote}</span>
              {signingMissing.length > 0 && <button type="button" className="shrink-0 whitespace-nowrap underline" onClick={() => setSigningFormOpen(true)}>{t('hmac.setUp')}</button>}
            </p>
          )}
          {loopback && (
            <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground" role="note" aria-label={t('page.localhostWarning')}>
              <span className="min-w-0 truncate" title={t('page.localhost')}>{t('page.localhost')}</span>
              <span className="shrink-0 cursor-help" tabIndex={0} aria-label={t('page.whereCalls')} title={executionNote}>
                <Info className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="sr-only">{executionNote}</span>
              </span>
            </p>
          )}
        </div>
      )}
      <div className="pg-form flex min-h-0 flex-1 flex-col overflow-auto" data-testid="client-request-scroll">
        <div className="shrink-0 border-b border-border">
          <div className="flex h-client-section items-center justify-between border-b border-border px-3 max-md:h-12" data-testid="client-headers-head">
            <span className={SECTION_LABEL}>{t('doc.headers')}</span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" aria-label={t('page.addMetadata')} onClick={() => setDefinition({ metadata: [...tab.definition.metadata, { key: '', value: '', enabled: true }] })}>
                <Plus className="mr-1 h-3.5 w-3.5" />
                {t('page.add')}
              </Button>
              {/* The request variables live in the HEADERS overflow menu. */}
              <div className="relative">
                <Button variant="ghost" size="sm" className={cn('h-8 w-8 px-0 text-xs', (headersMenuOpen || variablesOpen) && 'bg-accent text-accent-foreground')} aria-label={t('page.moreHeaderOptions')} aria-expanded={headersMenuOpen} title={t('page.requestVariables')} onClick={() => setHeadersMenuOpen((open) => !open)}>
                  <MoreHorizontal className="h-3.5 w-3.5" />
                  {(tab.definition.variables ?? []).length > 0 && <span className="ml-0.5 tabular-nums">{(tab.definition.variables ?? []).length}</span>}
                </Button>
                {headersMenuOpen && (
                  <div className="rounded-control absolute right-0 top-full z-40 mt-1 flex min-w-[200px] flex-col border border-border bg-popover p-1 text-popover-foreground shadow-md" role="menu" aria-label={t('page.headerOptions')} onMouseLeave={() => setHeadersMenuOpen(false)}>
                    <button type="button" role="menuitemcheckbox" aria-checked={variablesOpen} className="flex items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground" onClick={() => { setVariablesOpen((open) => !open); setHeadersMenuOpen(false) }}>
                      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('settings.variables')}{(tab.definition.variables ?? []).length > 0 ? ` (${(tab.definition.variables ?? []).length})` : ''}
                      <span className="ml-auto text-xs text-muted-foreground">{variablesOpen ? t('page.shown') : t('page.overrideEnv')}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          <HeaderRows metadata={tab.definition.metadata} onChange={(metadata) => setDefinition({ metadata })} isEmptyVariable={isEmptyVariable} variableHint={variableHint} />
          {variablesOpen && (
            <div className="flex flex-col gap-1.5 border-t border-border px-3 py-1.5 text-xs text-muted-foreground" aria-label={t('page.requestVariables')}>
              <span>{t('page.varsOverride')}</span>
              <VariableRows prefix={t('page.requestVariable')} variables={tab.definition.variables ?? []} onChange={(variables) => setDefinition({ variables })} />
            </div>
          )}
        </div>

        <div className="flex min-h-[220px] flex-1 flex-col">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
            <span className={SECTION_LABEL}>{t('page.body')}</span>
            <div className="flex items-center gap-2">
              {/* The assistant chip shows only with something to say, or open. */}
              {currentMethod && currentMethod.requestFields.length > 0 && (bodyIssues.length > 0 || assistantOpen) && (
                <button
                  type="button"
                  className={cn('inline-flex h-5 items-center gap-1 px-1.5 text-xs text-muted-foreground hover:bg-accent', assistantOpen && 'bg-accent text-accent-foreground', bodyIssues.some((issue) => issue.severity === 'error') && 'text-destructive')}
                  aria-label={t('page.assistant')}
                  aria-expanded={assistantOpen}
                  title={tn('page.assistantTitle', bodyIssues.length, { type: currentMethod.requestType })}
                  onClick={() => setAssistantOpen((open) => !open)}
                >
                  <TriangleAlert className="h-3.5 w-3.5" />
                  {bodyIssues.length}
                </button>
              )}
              <button type="button" className={TOOL_BUTTON} aria-label={t('page.formatJson')} title={t('page.formatJson')} onClick={formatBody}><Braces className="h-3.5 w-3.5" /></button>
              <button type="button" className={TOOL_BUTTON} aria-label={t('page.resetBody')} title={t('page.resetDefault')} onClick={resetBody}><RotateCcw className="h-3.5 w-3.5" /></button>
              <button type="button" className={TOOL_BUTTON} aria-label={t('page.copyBody')} title={t('common.copy')} onClick={() => void copy(tab.definition.body, t('page.bodyCopied'))}><Copy className="h-3.5 w-3.5" /></button>
            </div>
          </div>
          <BodyEditor key={tab.id} label={t('page.requestBody')} valueOf={variableHint} isEmpty={isEmptyVariable} variablesKey={variablesKey} value={tab.definition.body} onChange={(body) => setDefinition({ body })} />
        </div>
        {assistantOpen && currentMethod && currentMethod.requestFields.length > 0 && bodyIssues.length > 0 && (
          <section className="shrink-0 border-t border-border px-3 py-1.5 text-xs" aria-label={t('page.assistantNotes')}>
            <p className="text-muted-foreground">{tn('page.assistantHead', bodyIssues.length, { type: currentMethod.requestType })}</p>
            <ul aria-label={t('page.bodyIssues')} className="mt-1 space-y-0.5 font-mono text-xs">
              {bodyIssues.map((issue) => (
                <li key={`${issue.path}:${issue.message}`} className={issue.severity === 'error' ? 'text-destructive' : 'text-muted-foreground'}>
                  {issue.severity === 'error' ? t('page.error') : t('page.note')}: {issue.path} {issue.message}
                </li>
              ))}
            </ul>
            <Button variant="outline" size="sm" className="mt-1.5 h-6 px-2 text-xs" onClick={resetBody}>{t('page.fillDefaults')}</Button>
          </section>
        )}


      </div>

      <div className="relative flex h-client-bar shrink-0 items-center gap-2 border-t border-border px-3 max-md:h-auto max-md:flex-wrap max-md:py-1" data-testid="client-send-bar">
        {/* The request panel's second Send: the same send and cancel as the URL bar's. */}
        {tab.calling ? (
          <Button variant="destructive" size="sm" className="h-[34px] flex-1" onClick={() => void cancel()}>
            <Ban className="mr-1.5 h-3.5 w-3.5" />{t('page.cancelEsc')}</Button>
        ) : (
          <Button size="sm" className="h-[34px] flex-1" aria-label={t('keys.send')} onClick={() => void send()}>
            <SendMascot className="h-5" />
            {t('page.send')}
          </Button>
        )}
        <Button variant="outline" size="sm" className="h-8 w-8 px-0 [&_svg]:!h-4 [&_svg]:!w-4" aria-label={t('page.copyCurl')} title={t('page.copyCurl')} onClick={() => void copyCurl()}><Terminal className="h-3.5 w-3.5" /></Button>
        <Button variant="outline" size="sm" className="h-8 w-8 px-0 [&_svg]:!h-4 [&_svg]:!w-4" aria-label={t('page.downloadRequest')} title={t('page.downloadRequest')} onClick={() => downloadRequestFile(apiDefinition(tab.definition), tabLabel(tab))}><Download className="h-3.5 w-3.5" /></Button>
        <Button variant="outline" size="sm" className="h-8 w-8 px-0 [&_svg]:!h-4 [&_svg]:!w-4" aria-label={t('page.viewProto')} title={t('page.viewProtoTitle')} disabled={!currentMethod} onClick={() => setDialog('proto')}><Code2 className="h-3.5 w-3.5" /></Button>
        <Button variant="outline" size="sm" className="h-8 w-8 px-0 [&_svg]:!h-4 [&_svg]:!w-4" aria-label={t('page.asDoc')} title={t('page.asDocTitle')} onClick={() => setDialog('doc')}><FileText className="h-3.5 w-3.5" /></Button>
      </div>
    </div>
  )

  return (
    <section ref={pageRef} className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background text-foreground" data-testid="client-page" aria-labelledby="client-page-title">
      <h2 id="client-page-title" className="sr-only">Penguin</h2>
      {tabsNotKept && (
        <p className="shrink-0 border-b border-border bg-warning/10 px-4 py-1.5 text-xs text-warning" role="note" data-testid="client-tabs-not-kept">{t('page.tabsNotKept')}</p>
      )}
      <VariableCompletionContext.Provider value={completion}>
      <WorkbenchFrame
        strip={(
          <ClientTabBar
            tabs={tabs}
            activeTabId={tab.id}
            onSelect={setActiveTabId}
            onClose={(id) => setTabsState((state) => closeTab(state, id, newCallId()))}
            onCloseOthers={(id) => setTabsState((state) => closeOtherTabs(state, id))}
            onCloseToRight={(id) => setTabsState((state) => closeTabsToRight(state, id))}
            onCloseAll={() => setTabsState((state) => closeAllTabs(state, newCallId()))}
            onDuplicate={(id) => setTabsState((state) => duplicateTab(state, id, newCallId()))}
            onMove={(fromId, toId) => setTabsState((state) => ({ ...state, tabs: moveTab(state.tabs, fromId, toId) }))}
            onCycleProtocol={cycleProtocol}
            onNewTab={addTab}
            trailing={(
              <>
                <button type="button" data-testid="client-explorer-open" aria-haspopup="dialog" onClick={() => setExplorerOpen(true)} className="mr-auto inline-flex shrink-0 items-center gap-1.5 px-1 text-xs font-medium md:hidden"><Package className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="max-[400px]:sr-only">{t('sidebar.packages')}</span></button>
                <span className="sr-only" data-testid="client-protocol-badge">{PROTOCOL_LABELS[tab.definition.protocol]}</span>
                <ClientEnvironmentPicker lists={lists} value={environmentId} onChange={pickEnvironment} />
                <button type="button" aria-label={t('common.settings')} data-tip={t('common.settings')} data-testid="client-settings-open" className="inline-flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" onClick={() => { window.location.hash = settingsHash('environments') }}><Settings className="h-4 w-4" aria-hidden="true" /></button>
              </>
            )}
          />
        )}
        leftLabel={t('sidebar.nav')}
        leftResizeLabel={t('page.resizeExplorer')}
        // One choice for every protocol tab, kept in Penguin's app storage. i18n-ignore: a storage key, not words
        collapse={{ storageKey: 'penguin.client.packages-collapsed', collapseLabel: t('sidebar.collapse'), expandLabel: t('sidebar.expand') }}
        leftOpen={explorerOpen}
        leftOpenHead={<WorkbenchPanelHead title={t('sidebar.packages')} onClose={() => setExplorerOpen(false)} />}
        left={(
              <ClientSidebar
                protocol={tab.definition.protocol}
                packages={packages}
                services={described}
                describeFailed={describeFailed}
                selectedPackage={selectedPackageKey}
                selectedMethod={tab.definition.method_full_name ?? null}
                onAddPackage={() => { setExplorerOpen(false); openInstaller() }}
                onExpandPackage={(pkg) => void describePackage(pkg)}
                onRemoveVersion={(pkg) => void uninstallPackage(pkg)}
                removing={installBusy}
                onSelectMethod={(pkg, service, method) => { setExplorerOpen(false); chooseMethod(pkg, service, method) }}
                onSearch={() => { setExplorerOpen(false); setSearchOpen(true) }}
                hint={pickHintTab === tab.id && selectionMissing(tab.definition) ? pickFirst() : null}
              />
        )}
        address={(
          <AddressBarRow
            testId="client-url-bar"
            after={(
              <>
                {signingFormOpen && (
                  <RequestSigningDialog definition={tab.definition} environments={protocolRows} selected={environmentId}
                    onWriteIdentity={writeSigningIdentity}
                    keySet={(place, keyName) => clientApi.signingKeySet(place.pair, keyName)}
                    keyValue={(place, keyName) => clientApi.signingKeyValue(place.pair, keyName)}
                    lists={lists} onPickEnvironment={pickEnvironment}
                    onSave={(signing) => { applySigning(signing); setSigningFormOpen(false) }}
                    onClose={() => setSigningFormOpen(false)} />
                )}
              </>
            )}
          >
                  {/* A gRPC-Web tab: its wire transport flips here; picking a method from the search sets the protocol. */}
                  <div className="flex shrink-0 items-center gap-1" data-testid="client-protocol-chip">
                    {tab.definition.protocol === 'grpc-web' && (
                      <button type="button" data-testid="client-transport-flip" aria-label={t('page.transportChip', { transport: TRANSPORT_CHIPS[webTransport] })}
                        title={t(webTransport === 'connect' ? 'page.transportToGrpcWeb' : 'page.transportToConnect')}
                        onClick={() => setDefinition(flipTransport(tab.definition))}
                        className={cn('flex h-[34px] w-[132px] shrink-0 items-center justify-center gap-1.5 rounded-control border text-xs font-medium transition-colors', webTransport === 'connect' ? 'border-primary bg-primary text-primary-foreground hover:bg-primary/85' : 'border-input bg-transparent text-foreground hover:bg-accent')}>
                        <ArrowLeftRight className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                        <span>{TRANSPORT_CHIPS[webTransport]}</span>
                      </button>
                    )}
                    {tab.definition.protocol !== 'grpc-web' && (
                      <span className="flex h-[34px] w-[132px] shrink-0 items-center justify-center rounded-control border border-input text-xs font-medium text-foreground">{PROTOCOL_CHIPS[tab.definition.protocol]}</span>
                    )}
                  </div>
                  {/* One field: the address as wide as it needs up to a cap, the path everything else, HMAC at its end. */}
                  <div className="relative flex h-[34px] min-w-0 flex-1 items-center rounded-control border border-input transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 max-lg:order-last max-lg:basis-full max-md:h-[46px]">
                    <EnvInput label="URL" title={resolvedUrl} valueOf={variableHint} attention={addressNudge?.count} isEmpty={isEmptyVariable} narrow={pathEditing} value={tab.definition.url} onChange={(url) => setDefinition({ url })} onAddValue={chosen.pair ? setVariableToFill : undefined} />
                    {variableToFill !== null && chosen.pair && (
                      <VariableAddForm key={variableToFill} {...variableTargets()} canRequest name={variableToFill} adding={false} onSaved={() => setVariableToFill(null)} onCancel={() => setVariableToFill(null)}
                        inside='[data-testid="client-url-chip"]' className="absolute left-2 top-full z-40 mt-2 w-[340px] rounded-card border border-border bg-popover shadow-[var(--pg-shadow-pop)] max-md:right-2 max-md:w-auto" />
                    )}
                    <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
                    <label className="flex h-full min-w-0 flex-1 items-center px-2.5">
                      {/* What the box is for stays beside it: nothing is written inside an empty box. */}
                      <span className="mr-2 shrink-0 text-xs text-muted-foreground" data-testid="client-path-label">{t(tab.definition.protocol === 'sdk' ? 'page.sdkPathLabel' : 'page.servicePath')}</span>
                      {tab.definition.protocol === 'sdk'
                        ? <PathInput label={t('page.sdkPath')} onEditing={setPathEditing} valueOf={variableHint} isEmpty={isEmptyVariable} value={sdkPathText(tab.definition)} onChange={(value) => setDefinition(parseSdkPath(value))} />
                        : <PathInput label={t('page.servicePath')} onEditing={setPathEditing} valueOf={variableHint} isEmpty={isEmptyVariable} value={tab.definition.service_path ?? ''} onChange={(service_path) => setDefinition({ service_path })} />}
                    </label>
                    {(tab.definition.protocol === 'grpc' || tab.definition.hmac_enabled === true) && (
                      <span className="flex shrink-0 items-center gap-2 pr-2.5" data-testid="client-hmac-row">
                        <span className="text-xs text-muted-foreground">{t('hmac.label')}</span>
                        <Switch label={t('hmac.switch')} checked={tab.definition.hmac_enabled === true} onChange={(on) => { if (on) setSigningFormOpen(true); else applySigning({ hmac_enabled: false }) }} />
                        {tab.definition.hmac_enabled === true && (
                          <button type="button" className="text-muted-foreground hover:text-foreground" aria-label={t('hmac.edit')} title={t('hmac.edit')} data-testid="client-hmac-edit" onClick={() => setSigningFormOpen(true)}><Pencil className="h-3.5 w-3.5" aria-hidden="true" /></button>
                        )}
                      </span>
                    )}
                  </div>
                  {/* While a call runs: disabled, and Cancel is the bottom bar's. */}
                  <Button className="shrink-0 max-lg:ml-auto" disabled={tab.calling} onClick={() => void send()}>
                    <SendMascot className="h-6" busy={tab.calling} />
                    {tab.calling ? t('page.sending') : t('page.send')}
                  </Button>
          </AddressBarRow>
        )}
        centre={requestPanel}
        right={responsePane}
        splitLabel={t('page.resizePanes')}
      />
      </VariableCompletionContext.Provider>

      <ClientStatusBar
        message={message}
        details={messageDetails}
        error={error}
        onShortcuts={() => setDialog('shortcuts')}
      />

      {diagnosticsDialog}
      {searchOpen && (
        <QuickFind label={t('page.search')} inputLabel={t('page.searchLabel')} query={searchQuery} onQuery={setSearchQuery} onPick={pickSearch} onClose={() => setSearchOpen(false)} testIdPrefix="client-search"
          entries={searchEntries.map((entry) => ({ key: entry.key, badge: entry.protocol ? <ProtocolBadge protocol={entry.protocol} /> : <KindBadge>{entry.kind}</KindBadge>, subtitle: entry.subtitle, title: entry.title, detail: entry.detail }))} />
      )}


      {dialog === 'proto' && <ProtoDefinitionsDialog method={currentMethod} onClose={() => setDialog(null)} />}
      {dialog === 'doc' && <RequestDocDialog model={requestDocModel(tab.definition, currentMethod, literalVariables, tab.result)} onClose={() => setDialog(null)} />}
      {dialog === 'curl' && (
        <ClientDialog label={t('keys.curl')} wide onClose={() => setDialog(null)}>
          <div className="pg-form flex flex-col gap-2">
            <label htmlFor="client-curl-command" className="text-xs font-medium text-muted-foreground">{t('page.curlCommand')}</label>
            <textarea
              id="client-curl-command"
              className={DIALOG_PRE}
              rows={6}
              value={curlText}
              onChange={(event) => {
                setCurlText(event.target.value)
                setCurlParsed(null)
              }}
            />
            <button type="button" className={`${TEXT_BUTTON} self-start`} onClick={() => {
              const parsed = parseCommand(curlText)
              setCurlParsed(parsed)
              if (!parsed) report(t('page.commandUnreadable'), true)
            }}>{t('page.parse')}</button>
            <RequestFileInput onOpen={openRequestFile} onRefused={(message) => report(message, true)} />
            {curlParsed && (
              <div aria-label={t('page.parsedCurl')} className="flex flex-col gap-2 text-xs">
                <p className="break-all"><code className="font-mono">{curlParsed.method}</code> <code className="font-mono">{curlParsed.url}</code> · {t('page.headerCount', { count: Object.keys(curlParsed.headers).length })}</p>
                <button type="button" className={`${TEXT_BUTTON} self-start`} onClick={() => {
                  updateTab(tab.id, (current) => ({ ...current, definition: applyCurl(current.definition, curlParsed), result: null, resultFor: null }))
                  setDialog(null)
                  report(t('page.curlApplied'))
                }}>{t('page.applyTab')}</button>
                {/* Its address and headers as values of the tab's site and environment. */}
                <button type="button" className={`${TEXT_BUTTON} self-start`} disabled={!chosen.pair} onClick={async () => {
                  if (!chosen.pair) return
                  if (await saveMyValues(chosen.pair, environmentFromCurl(curlParsed))) report(t('page.curlSavedValues', { place: pairLabel(chosen.pair) }))
                }}>{chosen.pair ? t('page.curlSaveValues', { place: pairLabel(chosen.pair) }) : t('page.curlChoosePlace')}</button>
              </div>
            )}
          </div>
        </ClientDialog>
      )}
      {dialog === 'network' && (
        <ClientDialog label={t('page.networkCheck')} onClose={() => setDialog(null)}>
          <Hint>{t('page.measured', { state: typeof navigator !== 'undefined' && navigator.onLine === false ? t('page.browserOffline') : t('page.browserOnline') })}</Hint>
          <Button variant="outline" size="sm" className="self-start" disabled={networkRunning} onClick={() => void runNetworkCheck()}>{networkRunning ? t('common.checking') : t('page.runCheck')}</Button>
          {network && (
            <dl aria-label={t('page.networkResult')} className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs [&_dt]:text-muted-foreground">
              <dt>{t('page.target')}</dt><dd className="break-all">{network.target}{network.scope ? ` (${network.scope})` : ''}</dd>
              <dt>{t('page.reachable')}</dt><dd data-testid="client-network-reachable">{network.reachable ? t('page.yes') : t('page.no')}</dd>
              <dt>{t('page.latency')}</dt><dd data-testid="client-network-latency">{network.latency_ms === null ? '—' : `${network.latency_ms} ms`}</dd>
              <dt>{t('page.connects')}</dt><dd>{network.attempts_ms.length}/{network.attempts}</dd>
              <dt>{t('page.download')}</dt><dd>{network.download_mbps === null ? '—' : t('page.downloadValue', { mbps: network.download_mbps, bytes: network.download_bytes ?? 0 })}</dd>
              {network.error && <><dt>{t('page.error')}</dt><dd className="text-destructive">{network.error}</dd></>}
            </dl>
          )}
        </ClientDialog>
      )}
      {packageOffer && (
        <MissingPackageOffer
          offer={packageOffer}
          onInstall={() => installPackage(packageOffer.name, packageOffer.version)}
          onClose={() => setPackageOffer(null)}
        />
      )}
      {dialog === 'packages' && (
        <ClientPackageInstaller
          // A cold cache is "loading", never "no packages".
          registry={registryList && !(registryList.packages.length === 0 && (registryList.refreshing || registryList.errors.length > 0)) ? registryList.packages : null}
          loading={registryLoading || (registryRefreshing && registryList?.errors.length === 0)}
          freshness={registryList}
          error={registryError}
          onRefresh={() => loadRegistry(true)}
          installed={packages}
          onInstall={installPackage}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'shortcuts' && (
        <ClientDialog label={t('page.keyboardShortcuts')} wide onClose={() => setDialog(null)}>
          <table className="rounded-control w-full overflow-hidden border border-border text-sm">
            {shortcutSections(mac).map((section) => (
              <tbody key={section.category} aria-label={t('page.shortcutsOf', { category: section.category })}>
                <tr>
                  <td colSpan={2} className="border-b border-border bg-muted px-3 py-2 text-xs font-medium text-foreground">{section.category}</td>
                </tr>
                {section.items.map((item) => (
                  <tr key={item.action} className="border-b border-border last:border-b-0" data-testid={`shortcut-${item.action}`}>
                    <td className="w-[170px] border-r border-border px-3 py-2">
                      <kbd className="inline-block min-w-[60px] bg-muted px-2 py-0.5 text-center font-mono text-xs">{item.keys}</kbd>
                      {item.alternative && <> {t('page.or')} <kbd className="inline-block min-w-[60px] bg-muted px-2 py-0.5 text-center font-mono text-xs">{item.alternative}</kbd></>}
                    </td>
                    <td className="px-3 py-2 text-foreground">{item.description}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </ClientDialog>
      )}
    </section>
  )
}
