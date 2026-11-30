import type { ReactElement, ReactNode } from 'react'
import { Box, Globe, Server } from 'lucide-react'

import type { ClientProtocol } from './clientApi'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { WorkbenchTabStrip } from '../features/workbench/WorkbenchTabStrip'
import { PROTOCOL_LABELS, tabLabel, type RequestTab } from './clientTabs'
import { t } from '../lib/i18n'

// The old Penguin Client's request tab bar, ported to the web Client: one tab per request with its
// protocol badge and method name, a horizontally scrollable row, close on ×
// or middle click, drag to reorder, a context menu (duplicate, close, close
// others, close to the right, close all — bulk closes of 3+ tabs ask first),
// and at the right the cycle-protocol button (⌘E) and "+" for a new tab.

const PROTOCOL_ICONS = { 'grpc-web': Globe, grpc: Server, sdk: Box } as const
/** The protocol badge colours. */
const PROTOCOL_BADGE_CLASSES: Record<ClientProtocol, string> = { 'grpc-web': 'bg-muted text-foreground', grpc: 'bg-muted text-foreground', sdk: 'bg-muted text-foreground' }

function ProtocolIcon({ protocol, className }: { protocol: ClientProtocol; className: string }): ReactElement {
  const Icon = PROTOCOL_ICONS[protocol]
  return <Icon className={className} aria-hidden="true" />
}

/** The protocol badge: colour, icon and label in one fixed width, so rows and tabs line up. */
export function ProtocolBadge({ protocol, muted = false }: { protocol: ClientProtocol; muted?: boolean }): ReactElement {
  return (
    <span className={cn('flex h-5 w-[5.5rem] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-tip border border-border px-1 text-xs font-medium', muted ? 'opacity-50' : PROTOCOL_BADGE_CLASSES[protocol])} data-testid="client-tab-protocol">
      <ProtocolIcon protocol={protocol} className="h-3 w-3 shrink-0" />
      {PROTOCOL_LABELS[protocol]}
    </span>
  )
}

export interface ClientTabBarProps {
  tabs: RequestTab[]
  activeTabId: string
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onCloseOthers: (id: string) => void
  onCloseToRight: (id: string) => void
  onCloseAll: () => void
  onDuplicate: (id: string) => void
  onMove: (fromId: string, toId: string) => void
  onCycleProtocol: () => void
  onNewTab: () => void
  /** The Client-only controls at the row's right end (protocol, environment). */
  trailing?: ReactNode
}

export function ClientTabBar(props: ClientTabBarProps): ReactElement {
  const active = props.tabs.find((tab) => tab.id === props.activeTabId) ?? null
  return (
    <WorkbenchTabStrip
      testId="client-tab-bar"
      labelTestId="client-tab-label"
      activeId={props.activeTabId}
      tabs={props.tabs.map((tab) => {
        const { protocol } = tab.definition
        const label = tabLabel(tab)
        return {
          id: tab.id,
          label,
          ariaLabel: `${PROTOCOL_LABELS[protocol]} ${label}`,
          leading: (isActive: boolean) => <ProtocolBadge protocol={protocol} muted={!isActive} />,
          busy: tab.calling ? <span data-pg-round="" className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-round bg-primary" aria-label={t('tabs.calling')} /> : undefined,
        }
      })}
      onSelect={props.onSelect}
      onClose={props.onClose}
      onCloseOthers={props.onCloseOthers}
      onCloseToRight={props.onCloseToRight}
      onCloseAll={props.onCloseAll}
      onDuplicate={props.onDuplicate}
      onMove={props.onMove}
      onNew={props.onNewTab}
      actions={(
        <>
        {/* Under 768 px the URL bar's protocol choice does this. */}
        <Button variant="ghost" size="icon" className="h-8 w-8 rounded-control" aria-label={t('tabs.cycle')} title={t('tabs.cycleTitle')} disabled={!active} onClick={props.onCycleProtocol}>
          {active && <ProtocolIcon protocol={active.definition.protocol} className="h-3.5 w-3.5" />}
        </Button>
        </>
      )}
      trailing={props.trailing}
    />
  )
}
