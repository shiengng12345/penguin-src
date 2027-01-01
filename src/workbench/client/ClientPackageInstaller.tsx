import { copyTextToClipboard } from '../lib/clipboard'
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import {
  Box,
  Braces,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Download,
  GitBranch,
  Globe,
  LayoutGrid,
  Loader2,
  Package,
  RefreshCw,
  Search,
  TriangleAlert,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react'

import type { ClientPinnedPackage, ClientProtocol, ClientRegistryListing, ClientRegistryPackage } from './clientApi'
import { scrollOptionIntoView, wrapIndex } from '../features/workbench/useComboList'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { usePinned } from '../components/page'
import { useDialogFocus } from '../features/workbench/dialogFocus'
import {
  completePackageSpec,
  filterPackageRows,
  fmtStamp,
  emptyResultsMessage,
  failedPackageNames,
  normalizePackageSpec,
  parsePackageSpec,
  protocolOfPackage,
  registryFailure,
  stampFromVersion,
  suggestPackageStems,
  type PackageProtocolFilter,
  type PackageResultRow,
} from './clientPackages'
import { t, tn } from '../lib/i18n'

// The package installer (⌘S / the sidebar "+"): type chips, the product-line combobox, the branch box, the refresh
// button, the result rows with build time, branch and copy, multi-select, the manual spec box, Cancel / Install.
// One version per package is installed here: picking another row of a package replaces the earlier pick, and a pick
// that replaces the installed version says so.

export interface ClientInstallOutcome {
  ok: boolean
  message: string
  /** The code behind a failure (a tooltip). */
  details?: string
}

export interface ClientPackageInstallerProps {
  /** The registry list (null = not read yet). */
  registry: ClientRegistryPackage[] | null
  loading: boolean
  /** How fresh the list is (the registry cache). */
  freshness?: Pick<ClientRegistryListing, 'stale' | 'refreshing' | 'errors' | 'freshAsOf'> | null
  error: string | null
  onRefresh: () => void
  installed: ClientPinnedPackage[]
  onInstall: (name: string, versionOrTag: string) => Promise<ClientInstallOutcome>
  onClose: () => void
}

const TYPE_FILTERS: Array<{ value: PackageProtocolFilter; label: string; Icon?: LucideIcon; iconClass: string }> = [
  { value: 'all', get label() { return t('installer.all') }, Icon: LayoutGrid, iconClass: 'text-primary' },
  { value: 'grpc', label: 'gRPC', Icon: Box, iconClass: 'text-primary' },
  { value: 'grpc-web', label: 'gRPC-Web', Icon: Globe, iconClass: 'text-success' },
  { value: 'sdk', label: 'JS-SDK', iconClass: 'text-muted-foreground' },
]

const PROTOCOL_LABELS: Record<ClientProtocol, string> = { grpc: 'gRPC', 'grpc-web': 'gRPC-Web', sdk: 'JS-SDK' }

const PROTOCOL_ICON: Record<ClientProtocol, { Icon: LucideIcon; box: string; icon: string }> = {
  grpc: { Icon: Box, box: 'border-primary/20 bg-primary/10', icon: 'text-primary' },
  'grpc-web': { Icon: Globe, box: 'border-success/20 bg-success/10', icon: 'text-success' },
  sdk: { Icon: Braces, box: 'border-border bg-muted', icon: 'text-muted-foreground' },
}

// The shadcn Input class string.
const INPUT = 'rounded-control flex h-9 w-full border border-input bg-transparent px-3 py-1 text-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'

export function packageRowKey(pkg: Pick<PackageResultRow, 'name' | 'install_tag' | 'version'>): string {
  return `${pkg.name}@${pkg.install_tag}:${pkg.version}`
}

function packageInstallSpec(pkg: Pick<PackageResultRow, 'name' | 'version'>): string {
  return `${pkg.name}@${pkg.version}`
}

function formatElapsed(s: number): string {
  const m = Math.floor(s / 60)
  const sec = s % 60
  return m > 0 ? `${m}m ${sec}s` : `${sec}s`
}

function RowCheck({ selected }: { selected: boolean }): ReactElement {
  return (
    <span className={cn('flex h-[18px] w-[18px] shrink-0 items-center justify-center border-2 transition-colors', selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border')} aria-hidden="true">
      {selected && <Check className="h-3 w-3" strokeWidth={3} />}
    </span>
  )
}

function ProtocolIcon({ protocol }: { protocol: ClientProtocol }): ReactElement {
  const meta = PROTOCOL_ICON[protocol]
  return (
    <div title={PROTOCOL_LABELS[protocol]} className={cn('flex h-10 w-10 shrink-0 items-center justify-center border', meta.box)}>
      <meta.Icon className={cn('h-[18px] w-[18px]', meta.icon)} />
    </div>
  )
}

function BranchChip({ branch }: { branch: string }): ReactElement | null {
  if (!branch) return null
  return (
    <span title={branch} className="inline-flex max-w-[160px] items-center gap-1 whitespace-nowrap bg-muted/45 px-2 py-0.5 text-xs text-muted-foreground ring-1 ring-border">
      <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{branch}</span>
    </span>
  )
}

/** One version per package per member: the installed entry a row would replace (if another version). */
export function replacedBy(row: Pick<PackageResultRow, 'name' | 'version'>, installed: ClientPinnedPackage[]): ClientPinnedPackage | null {
  const current = installed.find((entry) => entry.package.name === row.name)
  return current && current.package.version !== row.version ? current : null
}

/** Toggle a row; a pick of another row of the same package replaces the earlier pick. */
export function toggleSelection(current: ReadonlyMap<string, string>, row: Pick<PackageResultRow, 'name' | 'install_tag' | 'version'>): Map<string, string> {
  const next = new Map(current)
  const key = packageRowKey(row)
  if (next.get(row.name) === key) next.delete(row.name)
  else next.set(row.name, key)
  return next
}

export function ClientPackageInstaller(props: ClientPackageInstallerProps): ReactElement {
  const { registry, installed, onClose } = props
  // No list and read errors: every package failed.
  const failure = registry === null ? registryFailure(props.freshness?.errors ?? []) : null
  const [typeFilter, setTypeFilter] = useState<PackageProtocolFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  // Filtering thousands of versions must not hold up the keystroke.
  const deferredQuery = useDeferredValue(searchQuery)
  const [selectedFamilies, setSelectedFamilies] = useState<Set<string>>(new Set())
  const [branchQuery, setBranchQuery] = useState('')
  const [masterOnly, setMasterOnly] = useState(false)
  const effectiveBranch = masterOnly ? 'master' : branchQuery
  const [manualSpec, setManualSpec] = useState('')
  // package name -> the picked row's key (one version per package).
  const [selected, setSelected] = useState<Map<string, string>>(new Map())
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [copyToast, setCopyToast] = useState<string | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [nameSuggestOpen, setNameSuggestOpen] = useState(false)
  const [nameSuggestIdx, setNameSuggestIdx] = useState(-1)
  const nameBlurTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [isInstalling, setIsInstalling] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [outcome, setOutcome] = useState<ClientInstallOutcome | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef)

  useEffect(() => {
    if (!isInstalling) return
    setElapsed(0)
    const timer = setInterval(() => setElapsed((t) => t + 1), 1000)
    return () => clearInterval(timer)
  }, [isInstalling])

  const searchResults = useMemo(
    () => (registry ? filterPackageRows(registry, { query: deferredQuery, branch: effectiveBranch, protocol: typeFilter, families: [...selectedFamilies] }) : []),
    [registry, deferredQuery, effectiveBranch, typeFilter, selectedFamilies],
  )

  // Other results are read from the first one.
  const filters = usePinned<HTMLDivElement>(searchResults)
  const nameSuggestions = useMemo(() => suggestPackageStems(registry ?? [], deferredQuery, 50), [registry, deferredQuery])
  useEffect(() => { if (nameSuggestIdx >= 0) scrollOptionIntoView(`client-installer-line-${nameSuggestIdx}`) }, [nameSuggestIdx])
  const toggleFamily = (stem: string) => setSelectedFamilies((cur) => {
    const next = new Set(cur)
    if (next.has(stem)) next.delete(stem)
    else next.add(stem)
    return next
  })
  useEffect(() => () => {
    if (nameBlurTimer.current) clearTimeout(nameBlurTimer.current)
    if (copyTimer.current) clearTimeout(copyTimer.current)
  }, [])

  // Picks no longer in the results are dropped.
  useEffect(() => {
    setSelected((cur) => {
      if (cur.size === 0) return cur
      const visible = new Set(searchResults.map(packageRowKey))
      const next = new Map([...cur].filter(([, key]) => visible.has(key)))
      return next.size === cur.size ? cur : next
    })
  }, [searchResults])

  const hasManualSpec = manualSpec.trim().length > 0
  const manualCompletedSpec = completePackageSpec(manualSpec)
  const manualParsed = hasManualSpec ? parsePackageSpec(manualCompletedSpec) : null
  const manualProtocol = manualParsed ? protocolOfPackage(manualParsed.name) : null
  const selectedKeys = new Set(selected.values())
  const selectedRows = searchResults.filter((pkg) => selectedKeys.has(packageRowKey(pkg)))
  const installTargets: Array<{ name: string; versionOrTag: string; version: string | null }> = hasManualSpec
    ? manualParsed ? [{ ...manualParsed, version: null }] : []
    : selectedRows.map((row) => ({ name: row.name, versionOrTag: row.version, version: row.version }))
  const canInstall = !isInstalling && installTargets.length > 0 && (!hasManualSpec || manualParsed !== null)
  const replacing = installTargets
    .map((target) => {
      const current = installed.find((entry) => entry.package.name === target.name)
      return current && current.package.version !== target.version ? { target, current } : null
    })
    .filter((entry) => entry !== null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isInstalling) {
        e.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [isInstalling, onClose])

  const handleInstall = async () => {
    if (!canInstall) return
    const targets = installTargets
    setIsInstalling(true)
    setOutcome(null)
    setBatchProgress(targets.length > 1 ? { done: 0, total: targets.length } : null)
    const messages: string[] = []
    const details: string[] = []
    let okCount = 0
    try {
      for (let i = 0; i < targets.length; i++) {
        if (targets.length > 1) setBatchProgress({ done: i, total: targets.length })
        const target = targets[i]!
        const result = await props.onInstall(target.name, target.versionOrTag)
        if (result.ok) okCount += 1
        messages.push(result.message)
        if (result.details) details.push(result.details)
      }
      if (okCount === targets.length) {
        setManualSpec('')
        setSelected(new Map())
      }
      setOutcome({ ok: okCount === targets.length, message: messages.join(' '), details: details.join('\n') || undefined })
    } finally {
      setIsInstalling(false)
      setBatchProgress(null)
    }
  }

  const toggleRow = (row: PackageResultRow) => {
    setSelected((cur) => toggleSelection(cur, row))
    setManualSpec('')
  }

  const copySpec = async (key: string, spec: string) => {
    try {
      await copyTextToClipboard(spec)
    } catch {
      return
    }
    setCopiedKey(key)
    setCopyToast(spec)
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      setCopiedKey(null)
      setCopyToast(null)
    }, 1500)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="pg-scrim-in fixed inset-0 bg-[var(--pg-scrim)]" onClick={onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('sidebar.packages')}
        data-testid="client-package-installer"
        className="pg-dialog-in relative z-50 flex h-[86vh] max-h-[880px] min-h-[min(560px,calc(100vh-2rem))] w-full max-w-[1040px] flex-col overflow-hidden rounded-popup border border-border bg-background shadow-[var(--pg-shadow-popup)]"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-6 py-4 max-md:px-4 max-md:py-2">
          <div className="flex min-w-0 items-center gap-3">
            <div className="rounded-control flex h-9 w-9 shrink-0 items-center justify-center border border-primary/25 bg-primary/10 text-primary">
              <Package className="h-[18px] w-[18px]" />
            </div>
            <div>
              <h2 className="text-lg font-semibold leading-6 text-foreground">{t('installer.title')}</h2>
              <p className="mt-0.5 text-[13px] text-muted-foreground">{t('installer.subtitle')}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} disabled={isInstalling} className=" p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50" aria-label={t('common.closeNamed', { name: t('sidebar.packages') })}>
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-6 py-4 max-md:px-4">
          {/* Pinned whenever this box scrolls (a short window, a narrow one) as the results scroll under it (owner 2026-12-06):
              -top-4 undoes the box's top padding; opaque and across its side padding. */}
          <div ref={filters} className="sticky -top-4 z-30 -mx-6 -my-2 flex shrink-0 flex-col gap-3.5 bg-background px-6 py-2 max-md:-mx-4 max-md:px-4" data-testid="client-installer-filters">
          <section className="shrink-0">
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('installer.type')}</label>
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('installer.type')}>
              {TYPE_FILTERS.map((item) => {
                const active = typeFilter === item.value
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTypeFilter(item.value)}
                    disabled={isInstalling}
                    className={cn('rounded-control flex h-9 items-center gap-2 border px-4 text-sm font-medium transition-colors', active ? 'border-primary/60 bg-primary/20 text-primary' : 'border-border bg-background/40 text-muted-foreground hover:border-border hover:text-foreground')}
                  >
                    {item.Icon ? (
                      <item.Icon className={cn('h-4 w-4', active ? 'text-primary' : item.iconClass)} />
                    ) : (
                      <span className={cn('grid h-4 w-4 place-items-center text-xs font-bold leading-none', active ? 'bg-primary/30 text-primary' : 'bg-muted text-muted-foreground')}>JS</span>
                    )}
                    {item.label}
                  </button>
                )
              })}
            </div>
          </section>

          <section className="flex shrink-0 flex-col gap-3 sm:flex-row sm:items-end">
            <div className="min-w-0 sm:flex-[65_1_0%]">
              <label htmlFor="client-package-search" className="mb-1 block text-xs font-medium text-muted-foreground">{t('installer.search')}</label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  id="client-package-search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value)
                    setNameSuggestOpen(true)
                    setNameSuggestIdx(-1)
                  }}
                  onFocus={() => {
                    if (searchQuery.trim()) setNameSuggestOpen(true)
                  }}
                  onClick={() => setNameSuggestOpen(true)}
                  onBlur={() => {
                    nameBlurTimer.current = setTimeout(() => setNameSuggestOpen(false), 120)
                  }}
                  onKeyDown={(e) => {
                    const open = nameSuggestOpen && nameSuggestions.length > 0
                    if (open && e.key === 'ArrowDown') {
                      e.preventDefault()
                      setNameSuggestIdx((i) => wrapIndex(i, nameSuggestions.length, 1))
                      return
                    }
                    if (open && e.key === 'ArrowUp') {
                      e.preventDefault()
                      setNameSuggestIdx((i) => wrapIndex(i, nameSuggestions.length, -1))
                      return
                    }
                    if (e.key === 'Escape' && open) {
                      e.preventDefault()
                      e.stopPropagation()
                      setNameSuggestOpen(false)
                      return
                    }
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      if (open && nameSuggestIdx >= 0) toggleFamily(nameSuggestions[nameSuggestIdx]!)
                      else if (searchResults.length > 0) toggleRow(searchResults[0]!)
                    }
                  }}
                  name="client-package-search"
                  disabled={isInstalling}
                  autoFocus
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  role="combobox"
                  aria-expanded={nameSuggestOpen && nameSuggestions.length > 0}
                  aria-autocomplete="list"
                  aria-controls="client-installer-lines"
                  aria-activedescendant={nameSuggestOpen && nameSuggestIdx >= 0 ? `client-installer-line-${nameSuggestIdx}` : undefined}
                  aria-label={t('installer.search')}
                  className={cn(INPUT, 'h-9 border-primary/55 bg-background/35 pl-10 pr-14 max-md:h-11 max-md:pr-24 text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-primary/70')}
                />
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    setSelectedFamilies(new Set())
                    setNameSuggestIdx(-1)
                  }}
                  disabled={isInstalling}
                  className="absolute right-8 top-1/2 flex -translate-y-1/2 items-center justify-center p-0.5 text-muted-foreground hover:text-foreground max-md:right-11"
                  aria-label={t('installer.clearSearch')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t('installer.showLines')}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    setNameSuggestOpen((o) => !o)
                  }}
                  disabled={isInstalling}
                  className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center justify-center p-1 text-muted-foreground hover:text-muted-foreground max-md:right-0"
                >
                  <ChevronDown className={cn('h-4 w-4 transition-transform', nameSuggestOpen && 'rotate-180')} />
                </button>
                {nameSuggestOpen && nameSuggestions.length > 0 && (
                  <div id="client-installer-lines" role="listbox" aria-label={t('installer.lines')} className="rounded-control absolute left-0 right-0 top-[calc(100%+4px)] z-20 max-h-64 overflow-y-auto border border-border bg-background py-1 shadow-[0_16px_40px_rgba(0,0,0,0.5)]">
                    {nameSuggestions.map((stem, i) => {
                      const checked = selectedFamilies.has(stem)
                      return (
                        <button
                          key={stem}
                          id={`client-installer-line-${i}`}
                          type="button"
                          role="option"
                          aria-selected={checked}
                          onMouseDown={(e) => {
                            e.preventDefault()
                            toggleFamily(stem)
                          }}
                          onMouseEnter={() => setNameSuggestIdx(i)}
                          className={cn('flex w-full items-center gap-2.5 px-3 py-1.5 text-left font-mono text-[13px]', i === nameSuggestIdx ? 'bg-primary/15 text-primary' : 'text-foreground hover:bg-muted')}
                        >
                          <span className={cn('rounded-control flex h-4 w-4 shrink-0 items-center justify-center border transition-colors', checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border')}>
                            {checked && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                          </span>
                          {stem}
                        </button>
                      )
                    })}
                    {selectedFamilies.size > 0 && (
                      <div className="mt-1 border-t border-border px-3 pb-0.5 pt-1.5">
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault()
                            setSelectedFamilies(new Set())
                          }}
                          className="text-xs text-muted-foreground hover:text-primary"
                        >
                          {t('installer.clearFilter', { count: selectedFamilies.size })}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="min-w-0 sm:flex-[35_1_0%]">
              <div className="mb-1 flex items-center justify-between gap-2">
                <label htmlFor="client-branch-search" className="block text-xs font-medium text-muted-foreground">{t('installer.searchBranches')}</label>
                <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-muted-foreground">
                  <input type="checkbox" checked={masterOnly} onChange={(e) => setMasterOnly(e.target.checked)} disabled={isInstalling} className="h-3.5 w-3.5 accent-primary" />{t('installer.masterOnly')}</label>
              </div>
              <div className="relative">
                <GitBranch className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  id="client-branch-search"
                  // Locked to master: the box says the branch it is locked to, as its value.
                  value={masterOnly ? 'master' /* i18n-ignore: a branch name */ : branchQuery}
                  onChange={(e) => {
                    setBranchQuery(e.target.value)
                    setMasterOnly(false)
                  }}
                  name="client-branch-search"
                  aria-label={t('installer.searchBranches')}
                  disabled={isInstalling || masterOnly}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className={cn(INPUT, 'h-9 border-border bg-background/35 pl-10 pr-9 max-md:h-11 max-md:pr-12 text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-primary/70 disabled:opacity-50')}
                />
                <button type="button" onClick={() => setBranchQuery('')} disabled={isInstalling || masterOnly} className="absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center justify-center p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-40 max-md:right-0" aria-label={t('installer.clearBranch')}>
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <button
              type="button"
              title={t('common.refresh')}
              aria-label={t('common.refresh')}
              onClick={props.onRefresh}
              disabled={isInstalling || props.loading}
              className="rounded-control flex h-9 w-9 shrink-0 items-center justify-center border border-border bg-background text-foreground transition-colors hover:bg-muted disabled:opacity-45"
            >
              <RefreshCw className={cn('h-4 w-4', props.loading && 'animate-spin')} />
            </button>
          </section>
          </div>

          <section className="flex min-h-[220px] flex-1 flex-col max-md:flex-none">
            <div className="mb-1.5 flex shrink-0 items-center justify-between gap-3 max-md:flex-wrap">
              <div className="flex items-center gap-2">
                <label className="block text-xs font-medium text-muted-foreground">{t('installer.results')}</label>
                {selected.size > 0 && <span className="bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary">{t('token.selected', { count: selected.size })}</span>}
              </div>
              <div className="flex items-center gap-3 text-xs text-muted-foreground max-md:min-w-0 max-md:flex-wrap">
                {selected.size > 0 && (
                  <button type="button" onClick={() => setSelected(new Map())} disabled={isInstalling} className="text-muted-foreground hover:text-foreground disabled:opacity-50">{t('installer.clearSelection')}</button>
                )}
                {props.freshness?.refreshing && registry && <span className="flex items-center gap-1 text-primary/80" data-testid="client-package-refreshing"><Loader2 className="h-3 w-3 animate-spin" />{t('installer.updating')}</span>}
                {props.freshness?.stale && !props.freshness.refreshing && props.freshness.freshAsOf !== null && (
                  <span title={t('installer.oldList')}>{t('installer.listFrom', { time: fmtStamp(new Date(props.freshness.freshAsOf)).slice(11) })}</span>
                )}
                {registry && props.freshness && props.freshness.errors.length > 0 && (
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground" title={props.freshness.errors.map((error) => `${error.name}: ${error.code}`).join('\n')} data-testid="client-package-read-errors">
                    <span className="truncate">{tn('installer.unreadable', props.freshness.errors.length, { names: failedPackageNames(props.freshness.errors) })}</span>
                    <button type="button" onClick={props.onRefresh} disabled={isInstalling || props.loading} className="shrink-0 text-primary hover:text-primary disabled:opacity-50">{t('common.retry')}</button>
                  </span>
                )}
                {registry && <span data-testid="client-package-result-count">{tn('installer.resultCount', searchResults.length)}</span>}
              </div>
            </div>
            <div className="rounded-control flex min-h-0 flex-1 flex-col overflow-hidden border border-border bg-background/25">
              {props.error ? (
                <div className="rounded-control m-2 border border-warning/25 bg-warning/10 px-3 py-3 text-sm text-warning" role="alert">{t('installer.searchUnavailable', { error: props.error ?? '' })}</div>
              ) : failure ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center" role="alert" data-testid="client-registry-failed" title={props.freshness?.errors.map((error) => `${error.name}: ${error.code}`).join('\n')}>
                  <TriangleAlert className="h-6 w-6 text-warning" aria-hidden="true" />
                  <p className="max-w-md text-sm text-foreground">{failure.message}</p>
                  {props.freshness && <p className="max-w-md break-words font-mono text-[13px] text-muted-foreground" data-testid="client-registry-failed-names">{failedPackageNames(props.freshness.errors)}</p>}
                  {!failure.autoRetry && <Button variant="outline" onClick={props.onRefresh} disabled={isInstalling || props.loading} className="h-8 border-border bg-transparent px-4 text-foreground hover:bg-muted hover:text-foreground">{t('common.retry')}</Button>}
                </div>
              ) : props.loading && !registry ? (
                <div className="flex items-center gap-2 px-3 py-8 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />{t('installer.loading')}</div>
              ) : registry && searchResults.length === 0 ? (
                <div className="px-3 py-8 text-sm text-muted-foreground" data-testid="client-package-empty">{emptyResultsMessage(registry, { query: searchQuery, branch: effectiveBranch, masterOnly, protocol: typeFilter, families: [...selectedFamilies] })}</div>
              ) : registry ? (
                <div className="min-h-0 flex-1 divide-y divide-border/70 overflow-y-auto pb-1 max-md:overflow-y-visible" role="list" aria-label={t('installer.results')}>
                  {searchResults.map((pkg) => {
                    const key = packageRowKey(pkg)
                    const isSelected = selectedKeys.has(key) && !hasManualSpec
                    const isInstalled = installed.some((entry) => entry.package.name === pkg.name && entry.package.version === pkg.version)
                    const stamp = stampFromVersion(pkg.version)
                    return (
                      <div
                        key={key}
                        role="listitem"
                        tabIndex={0}
                        aria-label={`${pkg.name}@${pkg.version}`}
                        aria-selected={isSelected}
                        data-testid="client-package-row"
                        onClick={() => {
                          void copySpec(key, packageInstallSpec(pkg))
                          if (!isInstalling) toggleRow(pkg)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            void copySpec(key, packageInstallSpec(pkg))
                            if (!isInstalling) toggleRow(pkg)
                          }
                        }}
                        className={cn('rounded-control group grid min-h-[63px] w-full cursor-pointer grid-cols-[minmax(0,1fr)_190px_168px_84px_44px] items-center gap-4 border px-4 py-2 text-left max-lg:grid-cols-[minmax(0,1fr)_44px] max-lg:gap-x-2 max-lg:gap-y-1 max-lg:px-2 transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/60', isSelected ? 'border-primary/70 bg-primary/10' : 'border-transparent hover:bg-card/55')}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              if (!isInstalling) toggleRow(pkg)
                            }}
                            disabled={isInstalling}
                            aria-pressed={isSelected}
                            aria-label={isSelected ? t('installer.deselectNamed', { spec: `${pkg.name}@${pkg.version}` }) : t('installer.selectNamed', { spec: `${pkg.name}@${pkg.version}` })}
                            title={isSelected ? t('installer.deselect') : t('installer.select')}
                            data-testid="client-package-check"
                            className="shrink-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:opacity-50 max-md:flex max-md:items-center max-md:justify-center"
                          >
                            <RowCheck selected={isSelected} />
                          </button>
                          <ProtocolIcon protocol={pkg.protocol} />
                          <div className="min-w-0">
                            <div title={pkg.name} data-testid="client-package-name" className="truncate font-mono text-sm font-semibold text-foreground max-lg:whitespace-normal max-lg:[overflow-wrap:anywhere]">{pkg.name}</div>
                            <div title={pkg.version} className="mt-1 truncate font-mono text-[12px] text-muted-foreground max-lg:whitespace-normal max-lg:[overflow-wrap:anywhere]">{pkg.version}</div>
                          </div>
                        </div>
                        <span data-testid="client-package-date" className="flex items-center gap-1.5 whitespace-nowrap font-mono text-[12px] tabular-nums text-muted-foreground max-lg:col-span-full max-lg:row-start-2">
                          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          {stamp ? fmtStamp(stamp) : '-'}
                        </span>
                        <div className="min-w-0 max-lg:col-span-full empty:max-lg:hidden">{pkg.branch ? <BranchChip branch={pkg.branch} /> : null}</div>
                        <div className="flex justify-end max-lg:col-span-full max-lg:justify-start empty:max-lg:hidden">
                          {isInstalled && (
                            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap bg-success/15 px-2 py-0.5 text-xs font-medium text-success">
                              <CheckCircle2 className="h-3 w-3" />{t('installer.installed')}</span>
                          )}
                        </div>
                        <div className="flex justify-end max-lg:col-start-2 max-lg:row-start-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              void copySpec(key, packageInstallSpec(pkg))
                            }}
                            title={t('copy.spaced', { label: packageInstallSpec(pkg) })}
                            aria-label={t('copy.spaced', { label: packageInstallSpec(pkg) })}
                            className={cn('flex h-7 w-7 items-center justify-center transition-all hover:bg-muted hover:text-foreground focus:outline-none focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-primary/60', copiedKey === key ? 'text-success opacity-100' : 'text-muted-foreground opacity-0 group-hover:opacity-100 max-lg:opacity-100')}
                          >
                            {copiedKey === key ? <Check className="h-4 w-4" /> : <Copy className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </section>

          <section className="rounded-control shrink-0 border border-l-2 border-primary/25 border-l-primary/70 bg-primary/[0.04] p-3">
            <div className="mb-2 flex items-center gap-1.5">
              <Braces className="h-3.5 w-3.5 text-primary" />
              <span className="text-xs font-semibold text-primary">{t('installer.cantFind')}</span>
            </div>
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 font-mono text-sm text-muted-foreground">@</span>
              <input
                value={manualSpec}
                aria-label={t('installer.byName')}
                onChange={(e) => {
                  setManualSpec(normalizePackageSpec(e.target.value))
                  setSelected(new Map())
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canInstall) void handleInstall()
                }}
                disabled={isInstalling}
                className={cn(INPUT, 'h-9 border-border bg-background/35 pl-9 font-mono text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-primary/70')}
              />
              {manualProtocol && (
                <span className="rounded-control absolute right-3 top-1/2 -translate-y-1/2 border border-primary/25 bg-primary/10 px-2 py-0.5 text-xs text-primary">{PROTOCOL_LABELS[manualProtocol]}</span>
              )}
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground">{t('installer.noVersion')}</p>
            {hasManualSpec && !manualParsed && <p className="mt-1 text-xs text-warning">{t('installer.onlyPackages')}</p>}
          </section>

          {(isInstalling || outcome) && (
            <section className="shrink-0 space-y-2">
              {isInstalling && (
                <div className="rounded-control flex items-center gap-3 border border-primary/25 bg-primary/10 px-3 py-2">
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-primary">{t('installer.installing')}</p>
                    <p className="text-xs text-primary/65">{t('installer.large')}</p>
                  </div>
                  <span className="font-mono text-xs tabular-nums text-primary">{formatElapsed(elapsed)}</span>
                </div>
              )}
              {!isInstalling && outcome?.ok && (
                <div className="rounded-control flex items-center gap-3 border border-success/25 bg-success/10 px-3 py-2" role="status">
                  <CheckCircle2 className="h-5 w-5 text-success" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-success">{t('installer.complete')}</p>
                    <p className="text-xs text-success">{outcome.message} ({formatElapsed(elapsed)})</p>
                  </div>
                </div>
              )}
              {!isInstalling && outcome && !outcome.ok && (
                <div className="rounded-control flex items-center gap-3 border border-destructive/25 bg-destructive/10 px-3 py-2" role="alert">
                  <XCircle className="h-5 w-5 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-destructive">{t('installer.failed')}</p>
                    <p className="text-xs text-destructive/70" title={outcome.details} data-testid="client-install-error">{outcome.message}</p>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2.5 border-t border-border px-6 py-4 max-md:flex-wrap max-md:px-4 max-md:py-2">
          {replacing.length > 0 && !isInstalling && (
            <p className="mr-auto flex min-w-0 items-center gap-1.5 text-[12px] text-warning max-md:basis-full" data-testid="client-package-replace-notice">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {t('installer.replaces', { list: replacing.map(({ current }) => `${current.package.name} v${current.package.version}`).join(', ') })}
              </span>
            </p>
          )}
          <Button variant="outline" onClick={onClose} disabled={isInstalling} className="h-10 border-border bg-transparent px-5 text-foreground hover:bg-muted hover:text-foreground max-md:flex-1">{t('common.cancel')}</Button>
          <Button onClick={() => void handleInstall()} disabled={!canInstall} className="h-10 bg-primary px-6 font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/30 disabled:text-white/70 max-md:flex-1">
            {isInstalling ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {isInstalling ? (batchProgress ? t('installer.progress', { done: batchProgress.done + 1, total: batchProgress.total }) : t('installer.installingShort')) : !hasManualSpec && selectedRows.length > 1 ? t('installer.installCount', { count: selectedRows.length }) : t('installer.install')}
          </Button>
        </footer>
      </div>

      {copyToast &&
        createPortal(
          <div className="pointer-events-none fixed inset-x-0 bottom-8 z-[80] flex justify-center">
            <div className="rounded-control flex max-w-[90vw] items-center gap-2 border border-success/30 bg-background px-4 py-2.5 shadow-[0_12px_32px_rgba(0,0,0,0.6)]">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
              <span className="text-sm font-medium text-foreground">{t('common.copied')}</span>
              <span className="truncate font-mono text-[12px] text-muted-foreground">{copyToast}</span>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
