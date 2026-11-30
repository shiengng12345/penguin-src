// The path a request takes: this computer, the SASE gate, and what is on the other side of it. A leg flows while it
// is live. Settings › 连接与凭据 draws Jenkins, Vault and Argo CD at its end; the Broker draws its Pulsars.
import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { ShieldCheck, ShieldX } from 'lucide-react'

import { mascotSrc } from '@/components/common/ThemedMascotImg'
import { StatusPill, Tile, Wire, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { onSaseLink, saseLink, type SaseLink } from './opsApi'
import { o } from './ops.strings'

/** The SASE gate as it stands, followed while the page is open. */
export function useSaseLink(): SaseLink {
  const [link, setLink] = useState<SaseLink>('checking')
  useEffect(() => {
    let live = true
    let stop = (): void => {}
    saseLink().then((now) => { if (live) setLink(now) }).catch(() => undefined)
    void onSaseLink((now) => { if (live) setLink(now) }).then((unlisten) => { if (live) stop = unlisten; else unlisten() })
    return () => { live = false; stop() }
  }, [])
  return link
}

/** One thing at the far end: its mark, its name and, in a few words, how it stands. */
export interface SceneRow { key: string; icon: ReactNode; tone: LayerTone; name: string; state: { tone: LayerTone; word: string; live: boolean } }

export function RouteScene(props: { link: SaseLink; rows: readonly SceneRow[]; testId: string }): ReactElement {
  const { link, testId } = props
  const open = link === 'open'
  return (
    <div className="pg-ly-sheet mb-4 grid grid-cols-[auto_minmax(24px,1fr)_auto_minmax(24px,1fr)_auto] items-center px-[18px] py-4 max-md:px-3" data-testid={testId} data-link={link}>
      <div className="flex items-center gap-2.5">
        <img src={mascotSrc(link === 'blocked' ? 'umbrella' : link === 'checking' ? 'ski' : 'wave')} alt="" draggable={false} className="h-12 w-12 shrink-0 object-contain max-md:h-9 max-md:w-9" />
        <div><div className="text-sm font-semibold">{o('creds.scene_computer')}</div><div className="text-xs text-muted-foreground">{o('creds.scene_local')}</div></div>
      </div>
      <Wire live={open} />
      <div className="flex items-center gap-2.5">
        <span aria-hidden="true" className={cn('grid h-11 w-11 shrink-0 place-items-center rounded-card text-white', open ? 'bg-success shadow-[0_6px_14px_-6px_var(--color-success)]' : link === 'blocked' ? 'pg-ly-shake bg-destructive shadow-[0_6px_14px_-6px_var(--color-destructive)]' : 'bg-muted-foreground/50')}>
          {link === 'blocked' ? <ShieldX className="h-[22px] w-[22px]" /> : <ShieldCheck className="h-[22px] w-[22px]" />}
        </span>
        <div>
          <div className="text-sm font-semibold">SASE</div>{/* i18n-ignore: product name */}
          <div className={cn('text-xs', open ? 'text-[var(--pg-ly-ok-ink)]' : link === 'blocked' ? 'text-destructive' : 'text-muted-foreground')} data-testid={`${testId}-sase`}>{o(`creds.scene_sase_${link}`)}</div>
        </div>
      </div>
      <Wire live={open} />
      <div className="flex flex-col gap-[7px]">
        {props.rows.map((row) => (
          <div key={row.key} className="flex min-w-[214px] items-center gap-2.5 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] py-[5px] pl-1.5 pr-2 max-md:min-w-[170px]" data-testid={`${testId}-${row.key}`}>
            <Tile icon={row.icon} tone={row.tone} size="sm" className="bg-card" />
            <span className="flex-1 text-sm font-semibold">{row.name}</span>
            <StatusPill tone={row.state.tone} live={row.state.live}>{row.state.word}</StatusPill>
          </div>
        ))}
      </div>
    </div>
  )
}
