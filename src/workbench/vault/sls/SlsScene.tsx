// The SLS connection page's pictures, drawn as the owner's mock draws them (docs/upgrade/sls-connection-mock-2026-11-30.html):
// the scene (Penguin → company IDaaS, or the AccessKey → Alibaba Cloud logs) and the two ways' tile art. Connected: the
// lines flow, KEY and LOG chips run along them and the end sparkles with a check. Not: grey lines and a question mark.
import type { CSSProperties, ReactElement } from 'react'

import { mascotSrc } from '@/components/common/ThemedMascotImg'
import { StatusPill } from '../../components/page'
import { o } from '../ops.strings'
import './slsConnection.css'

/** The IDaaS tile's art: a hanging badge and a green shield (they swing and shine while the tile is chosen). */
export function IdaasArt(): ReactElement {
  return (
    <svg className="art" viewBox="0 0 72 72" width="64" height="64" aria-hidden="true">
      <circle className="blue-soft" cx="36" cy="36" r="34" />
      <g className="badge">
        <rect x="17" y="18" width="38" height="44" rx="7" className="white blue-line" strokeWidth="2.5" />
        <rect x="29" y="12" width="14" height="9" rx="3" className="blue" />
        <circle cx="36" cy="34" r="7" className="blue" opacity="0.35" />
        <path d="M25 52c2-7 6-9 11-9s9 2 11 9" className="blue" opacity="0.35" />
      </g>
      <g className="shield">
        <path d="M52 40c4 3 8 3 10 3v7c0 7-5 11-10 13-5-2-10-6-10-13v-7c2 0 6 0 10-3z" className="ok" />
        <path d="M47.5 51l3 3 6-6" className="white-line" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </g>
    </svg>
  )
}

/** The AccessKey tile's art: a key that turns on hover and while chosen. */
export function KeyArt(): ReactElement {
  return (
    <svg className="art" viewBox="0 0 72 72" width="64" height="64" aria-hidden="true">
      <circle className="key-ring" cx="36" cy="36" r="34" />
      <g className="key">
        <circle cx="27" cy="30" r="11" fill="none" className="gold-line" strokeWidth="5" />
        <path d="M35 37l17 17m-6-6l5-5m-1 10l5-5" className="gold-line" strokeWidth="5" strokeLinecap="round" />
      </g>
      <circle cx="27" cy="30" r="3.5" className="key-ring" />
    </svg>
  )
}

export function SlsScene(props: { viaIdaas: boolean; connected: boolean; small: string | null; testId: string }): ReactElement {
  const { connected } = props
  const off = connected ? undefined : ''
  return (
    <section className="pg-slsc-scene" data-testid={`${props.testId}-scene`} data-connected={connected ? 'true' : 'false'}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0">
          <h2 className="pg-ly-display m-0 text-[22px] font-bold tracking-[-0.01em]" data-testid={`${props.testId}-title`}>{o('sls.connect.title')}</h2>
          <p className="mt-[3px] text-[13px] text-muted-foreground">{o('sls.connect.lead')}</p>
        </div>
        <div className="ml-auto text-right">
          {connected
            ? <StatusPill tone="ok" live className="h-8 px-3.5 text-[13px]" testId={`${props.testId}-state`}>{o('sls.connect.ok')}</StatusPill>
            : <StatusPill tone="neutral" dot className="h-8 px-3.5 text-[13px]" testId={`${props.testId}-state`}>{o('sls.connect.off')}</StatusPill>}
          {props.small !== null && <small className="mt-[5px] block text-[11.5px] text-muted-foreground" data-testid={`${props.testId}-state-note`}>{props.small}</small>}
        </div>
      </div>
      <svg className="pg-slsc-flow" viewBox="0 0 800 180" aria-hidden="true">
        <line x1="140" y1="92" x2="380" y2="92" className="pg-slsc-dash blue-line" strokeWidth="3" data-off={off} />
        <line x1="430" y1="92" x2="660" y2="92" className="pg-slsc-dash ok-line" strokeWidth="3" data-off={off} />
        {connected && (
          <>
            <g className="pg-slsc-pkt" style={{ '--d': '250px' } as CSSProperties}><rect x="150" y="84" width="22" height="14" rx="4" className="blue" /><text x="161" y="94" fontSize="8" className="white" textAnchor="middle" fontWeight="700">KEY</text></g>{/* i18n-ignore: chip label */}
            <g className="pg-slsc-pkt" style={{ '--d': '250px', animationDelay: '1.2s' } as CSSProperties}><rect x="430" y="84" width="22" height="14" rx="4" className="ok" /><text x="441" y="94" fontSize="8" className="white" textAnchor="middle" fontWeight="700">LOG</text></g>{/* i18n-ignore: chip label */}
          </>
        )}
        {/* The penguin only while setting up (an empty page); a working connection is a page with data: none. */}
        {!connected && <g className="pg-slsc-bob"><image href={mascotSrc('backpack')} x="30" y="30" width="110" height="110" /></g>}
        <text x="85" y="166" fontSize="13" textAnchor="middle" className="ink" fontWeight="700">Penguin</text>
        <g transform="translate(405 92)">
          <rect x="-42" y="-42" width="84" height="84" rx="22" className="card" />
          {props.viaIdaas ? (
            <>
              <path d="M0 -24c9 6 17 7 22 7v14c0 14-10 22-22 27-12-5-22-13-22-27v-14c5 0 13-1 22-7z" className="blue-soft blue-line" strokeWidth="2.5" />
              <text x="0" y="6" fontSize="13" textAnchor="middle" className="blue" fontWeight="800">ID</text>
            </>
          ) : (
            <g transform="translate(-32 -32)"><KeyArt /></g>
          )}
        </g>
        <text x="405" y="166" fontSize="13" textAnchor="middle" className="ink" fontWeight="700">{props.viaIdaas ? o('sls.connect.scene_idaas') : 'AccessKey'}</text>{/* i18n-ignore: product term */}
        <g transform="translate(720 96)">
          <path d="M-46 14a22 22 0 0 1 4-43 30 30 0 0 1 56-6 24 24 0 0 1 32 26 18 18 0 0 1-8 23z" className="card" strokeWidth="2" />
          <rect x="-24" y="-12" width="44" height="5" rx="2.5" className="bar-bad" />
          <rect x="-24" y="-2" width="34" height="5" rx="2.5" className="bar-warn" />
          <rect x="-24" y="8" width="40" height="5" rx="2.5" className="ok" />
        </g>
        {connected ? (
          <g className="pg-slsc-spark" data-testid={`${props.testId}-scene-ok`}><circle cx="720" cy="40" r="12" className="ok" /><path d="M714 40l4 4 8-8" className="white-line" strokeWidth="2.6" fill="none" strokeLinecap="round" /></g>
        ) : (
          <g data-testid={`${props.testId}-scene-unknown`}><circle cx="720" cy="40" r="12" className="off" /><text x="720" y="45" fontSize="14" textAnchor="middle" className="white" fontWeight="800">?</text></g>
        )}
        <text x="720" y="166" fontSize="13" textAnchor="middle" className="ink" fontWeight="700">{o('sls.connect.scene_sls')}</text>
        {props.viaIdaas && (
          <>
            <text x="270" y="78" fontSize="11.5" textAnchor="middle" className="sub">{o('sls.connect.scene_once')}</text>
            <text x="545" y="78" fontSize="11.5" textAnchor="middle" className="sub">{o('sls.connect.scene_sts')}</text>
          </>
        )}
      </svg>
    </section>
  )
}
