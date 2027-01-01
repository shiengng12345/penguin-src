import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { ChevronDown, ChevronRight, Globe, Network, Package, Plus, Search, Server, Trash2, Zap } from 'lucide-react'

import type { ClientMethod, ClientPinnedPackage, ClientProtocol, ClientService } from './clientApi'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { ColumnCollapseButton } from '../features/workbench/WorkbenchFrame'
import { isStreaming } from './clientAssist'
import { PROTOCOL_LABELS } from './clientTabs'
import { t, tn } from '../lib/i18n'

// The old Penguin Client's package sidebar: "<protocol> Packages" with "+", the Packages tab with its
// count, the tree package (version,
// service count) → service (method count) → method with the selected method
// highlighted, and the footer "N packages · M services".

export function packageKey(pkg: Pick<ClientPinnedPackage, 'protocol' | 'package'>): string {
  return `${pkg.protocol}|${pkg.package.name}@${pkg.package.version}`
}

/** `@snsoft/auth-grpc-web` → `auth-grpc-web`. */
export function shortPackageName(name: string): string {
  return name.replace(/^@[\w.-]+\//, '')
}

export interface ClientSidebarProps {
  protocol: ClientProtocol
  packages: ClientPinnedPackage[]
  /** Described services per `packageKey` (undefined = not read yet). */
  services: Record<string, ClientService[] | undefined>
  /** Packages whose last read failed (per `packageKey`); opening one again retries. */
  describeFailed?: Record<string, boolean>
  selectedPackage: string | null
  selectedMethod: string | null
  onAddPackage: () => void
  onExpandPackage: (pkg: ClientPinnedPackage) => void
  /** Uninstall the package. */
  onRemoveVersion?: (pkg: ClientPinnedPackage) => void
  /** The package action in progress (disables Remove). */
  removing?: string | null
  onSelectMethod: (pkg: ClientPinnedPackage, service: ClientService, method: ClientMethod) => void
  /** Opens the Client search (⌘F). */
  onSearch?: () => void
  /** Why a Send was refused: shown where the choice is made. */
  hint?: string | null
}

function Chevron({ open, className }: { open: boolean; className: string }): ReactElement {
  const Icon = open ? ChevronDown : ChevronRight
  return <Icon className={cn('shrink-0 text-muted-foreground', className)} aria-hidden="true" />
}

const PROTOCOL_HEAD_ICONS = { 'grpc-web': Globe, grpc: Network, sdk: Zap } as const

export function ClientSidebar(props: ClientSidebarProps): ReactElement {
  const { protocol } = props
  const [openPackages, setOpenPackages] = useState<Set<string>>(new Set())
  const [openServices, setOpenServices] = useState<Set<string>>(new Set())
  const packages = useMemo(
    () => props.packages.filter((pkg) => pkg.protocol === protocol).sort((a, b) => a.package.name.localeCompare(b.package.name)),
    [props.packages, protocol],
  )
  // The tree collapses when the protocol changes.
  useEffect(() => {
    setOpenPackages(new Set())
    setOpenServices(new Set())
  }, [protocol])
  // The selected method's package and service stay open.
  useEffect(() => {
    if (!props.selectedPackage || !props.selectedMethod) return
    const service = props.selectedMethod.slice(0, props.selectedMethod.lastIndexOf('.'))
    setOpenPackages((current) => (current.has(props.selectedPackage!) ? current : new Set(current).add(props.selectedPackage!)))
    setOpenServices((current) => (current.has(service) ? current : new Set(current).add(service)))
  }, [props.selectedPackage, props.selectedMethod])

  const serviceTotal = packages.reduce((total, pkg) => total + (props.services[packageKey(pkg)]?.length ?? 0), 0)
  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  }

  const HeadIcon = PROTOCOL_HEAD_ICONS[protocol]
  return (
    <aside className="flex h-full w-full min-w-0 flex-col border-r border-border bg-card" aria-label={t('sidebar.nav')}>
      {/* One height with the URL bar; the tab row under it lines up with the request's method row. */}
      <div className="flex h-[var(--pg-client-bar-h)] shrink-0 items-center justify-between border-b border-border px-3" data-testid="client-sidebar-head">
        <div className="flex min-w-0 items-center gap-1.5">
          <HeadIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-xs font-semibold text-foreground">{t('sidebar.packagesOf', { protocol: PROTOCOL_LABELS[protocol] })}</span>
        </div>
        <div className="flex shrink-0 items-center">
          {props.onSearch && (
            <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('sidebar.searchMethods')} title={t('sidebar.searchTitle')} onClick={props.onSearch}>
              <Search className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('sidebar.addPackage')} title={t('sidebar.installTitle')} onClick={props.onAddPackage}>
            <Plus className="h-4 w-4" />
          </Button>
          <ColumnCollapseButton />
        </div>
      </div>
      <div className="flex h-client-section shrink-0 border-b border-border px-2" role="tablist" aria-label={t('sidebar.label')} data-testid="client-sidebar-tabs">
        <button type="button" role="tab" aria-selected="true" className="flex h-full min-w-0 items-center justify-center gap-1.5 border-b-2 border-primary px-2 text-xs font-medium text-foreground transition-colors">
          <Package className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{t('sidebar.packages')}</span>
          <span className="ml-auto rounded-round bg-muted px-1.5 py-0.5 text-xs leading-none text-foreground" data-testid="client-package-count">{packages.length}</span>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {props.hint && <p className="rounded-control mx-3 mt-2 border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive" data-testid="client-pick-hint">{props.hint}</p>}
        <ul className="flex flex-col gap-0.5 px-1 py-1" aria-label={t('sidebar.servicesMethods')}>
          {packages.length === 0 && (
            <li className="flex flex-col items-center justify-center gap-3 p-6 text-center">
              <Package className="h-10 w-10 text-muted-foreground" aria-hidden="true" />
              <span className="text-sm text-muted-foreground">{t('sidebar.noPackages', { protocol: PROTOCOL_LABELS[protocol] })}</span>
              <Button size="sm" onClick={props.onAddPackage} data-testid="client-sidebar-install">{t('client.start.install')}</Button>
            </li>
          )}
          {packages.map((pkg) => {
            const key = packageKey(pkg)
            const open = openPackages.has(key)
            const described = props.services[key]
            const name = shortPackageName(pkg.package.name)
            return (
              <li key={key}>
                <div className={cn('group flex items-center rounded-control hover:bg-muted/60', props.selectedPackage === key && 'bg-muted/60')}>
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left"
                  aria-expanded={open}
                  data-selected={props.selectedPackage === key ? 'true' : undefined}
                  title={`${pkg.package.name}@${pkg.package.version}`}
                  onClick={() => {
                    setOpenPackages((current) => toggle(current, key))
                    if (!open && described === undefined) props.onExpandPackage(pkg)
                  }}
                >
                  <Chevron open={open} className="h-3.5 w-3.5" />
                  <Package className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="flex-1 truncate text-xs font-medium">{name}</span>
                  {described !== undefined && <span className="inline-flex items-center rounded-round bg-muted px-1.5 text-xs font-medium text-foreground">{described.length}</span>}
                </button>
                {props.onRemoveVersion && (
                  <button
                    type="button"
                    className="mr-2 inline-flex h-7 w-7 rounded-control shrink-0 items-center justify-center opacity-0 transition-opacity hover:bg-destructive/20 focus-visible:opacity-100 group-hover:opacity-100 disabled:pointer-events-none max-md:opacity-100"
                    title={t('sidebar.uninstall')}
                    aria-label={t('sidebar.removeMine', { name: pkg.package.name })}
                    disabled={!!props.removing}
                    onClick={() => props.onRemoveVersion!(pkg)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </button>
                )}
                </div>
                <div className="flex items-center gap-1 px-2 pl-8">
                  <span className="truncate font-mono text-xs text-muted-foreground" title={pkg.package.version}>v{pkg.package.version}</span>
                </div>
                {open && (
                  <ul className="ml-3">
                    {described === undefined && <li className="px-2 py-1 text-xs text-muted-foreground" data-testid="client-package-state">{props.describeFailed?.[key] ? t('sidebar.readFailed') : t('sidebar.reading')}</li>}
                    {(described ?? []).map((service) => {
                      const serviceOpen = openServices.has(service.fullName)
                      return (
                        <li key={service.fullName}>
                          <button
                            type="button"
                            className="flex w-full items-center gap-1.5 px-2 py-1 text-left rounded-control hover:bg-muted/60"
                            aria-expanded={serviceOpen}
                            title={service.fullName}
                            onClick={() => setOpenServices((current) => toggle(current, service.fullName))}
                          >
                            <Chevron open={serviceOpen} className="h-3.5 w-3.5" />
                            <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate text-xs">{service.name}</span>
                            <span className="ml-auto pl-1 text-xs text-muted-foreground">{service.methods.length}</span>
                          </button>
                          {serviceOpen && (
                            <ul className="ml-5">
                              {service.methods.map((method) => {
                                const streaming = isStreaming(method)
                                const selected = props.selectedMethod === method.fullName && props.selectedPackage === key
                                return (
                                  <li key={method.fullName}>
                                    <button
                                      type="button"
                                      className={cn('flex w-full items-center gap-1.5 px-2 py-1 text-left rounded-control hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-50', selected && 'bg-primary/10 text-primary')}
                                      aria-current={selected ? 'true' : undefined}
                                      disabled={streaming}
                                      title={streaming ? t('sidebar.streamingTitle') : method.fullName}
                                      onClick={() => props.onSelectMethod(pkg, service, method)}
                                    >
                                      <Zap className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                      <span className="truncate text-xs">{method.name}{streaming ? t('sidebar.streaming') : ''}</span>
                                    </button>
                                  </li>
                                )
                              })}
                            </ul>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      </div>
      <div className="flex h-client-bar shrink-0 items-center border-t border-border px-3 text-xs text-muted-foreground" data-testid="client-sidebar-footer">
        {tn('sidebar.packagesFooter', packages.length)} · {tn('sidebar.servicesFooter', serviceTotal)}
      </div>
    </aside>
  )
}
