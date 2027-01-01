// The path a request takes: this computer, the network check, and what is on the other side of it. A leg flows while
// it is live. Settings › 连接与凭据 draws Jenkins, Vault and Argo CD at its end; the Broker draws its Pulsars.
import { type ReactElement, type ReactNode } from 'react'
import { Laptop, ShieldCheck, ShieldX } from 'lucide-react'

import { StatusPill, Tile, Wire, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { networkLink, useNetworkStatus } from '../ai/network'
import { o } from './ops.strings'

/** The network as one word: 'checking' until the first round; 'partial' while some services answer and some do not. */
export type SaseLink = 'checking' | 'open' | 'partial' | 'blocked'

/** The network check as it stands, followed while the page is open. */
export function useSaseLink(): SaseLink {
  return networkLink(useNetworkStatus())
}

/** One thing at the far end: its mark, its name and, in a few words, how it stands. */
export interface SceneRow { key: string; icon: ReactNode; tone: LayerTone; name: string; state: { tone: LayerTone; word: string; live: boolean } }

export function RouteScene(props: { link: SaseLink; rows: readonly SceneRow[]; testId: string }): ReactElement {
  const { link, testId } = props
  const net = useNetworkStatus()
  const count = { up: net?.up ?? 0, total: net?.total ?? 0 }
  const open = link === 'open' || link === 'partial'
  return (
    // Flat (RULES.md): no card, no shadow, no mascot on a page that is not empty; a hairline under it.
    <div className="mb-4 grid grid-cols-[auto_minmax(24px,1fr)_auto_minmax(24px,1fr)_auto] items-center border-b border-solid border-border px-1 pb-4 pt-1" data-testid={testId} data-link={link}>
      <div className="flex items-center gap-2.5">
        <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-card border border-solid border-border text-muted-foreground max-md:h-9 max-md:w-9"><Laptop className="h-[22px] w-[22px]" /></span>
        <div><div className="text-sm font-semibold">{o('creds.scene_computer')}</div><div className="text-xs text-muted-foreground">{o('creds.scene_local')}</div></div>
      </div>
      <Wire live={open} />
      <div className="flex items-center gap-2.5">
        <span aria-hidden="true" className={cn('grid h-11 w-11 shrink-0 place-items-center rounded-card text-white', open ? (link === 'partial' ? 'bg-[var(--pg-wait)]' : 'bg-[var(--pg-ok)]') : link === 'blocked' ? 'pg-ly-shake bg-[var(--pg-err)]' : 'bg-[var(--pg-off)]')}>
          {link === 'blocked' ? <ShieldX className="h-[22px] w-[22px]" /> : <ShieldCheck className="h-[22px] w-[22px]" />}
        </span>
        <div>
          <div className="text-sm font-semibold">{o('creds.scene_network')}</div>
          <div className={cn('text-xs', link === 'open' ? 'text-[var(--pg-ly-ok-ink)]' : link === 'partial' ? 'text-warning' : link === 'blocked' ? 'text-destructive' : 'text-muted-foreground')} data-testid={`${testId}-sase`}>{o(`creds.scene_sase_${link}`, count)}</div>
        </div>
      </div>
      <Wire live={open} />
      <div className="flex flex-col gap-[7px]">
        {props.rows.map((row) => (
          <div key={row.key} className="flex min-w-[214px] items-center gap-2.5 rounded-control border border-solid border-border py-[5px] pl-1.5 pr-2 max-md:min-w-[170px]" data-testid={`${testId}-${row.key}`}>
            <Tile icon={row.icon} tone={row.tone} size="sm" className="bg-card" />
            <span className="flex-1 text-sm font-semibold">{row.name}</span>
            <StatusPill tone={row.state.tone} live={row.state.live}>{row.state.word}</StatusPill>
          </div>
        ))}
      </div>
    </div>
  )
}
