// A system that is not usable here yet (no address, no credential, or one it refuses), with the way to make it usable
// in the very place it is needed: its connection panel, open on its form. The owner asked for this (2026-11-24):
// setting a system up must not mean leaving for Settings. The same panel as Settings › 连接与凭据, so what is saved
// here is what shows there. Said once, for the whole pane.
import { useEffect, useRef, type ReactElement } from 'react'

import { mascotSrc } from '@/components/common/ThemedMascotImg'
import { Sheet } from '../components/page'
import { cn } from '../features/workbench/cn'
import { saveSiteEnv } from '../sites/siteCascade'
import { findEnv, findSite, setJenkinsUrl, useSites } from '../sites/sitesApi'
import { GrafanaCa } from './grafana/GrafanaCa'
import { ConnectionPanel, SYSTEM_NAME, type Held } from './ConnectionPanel'
import { useEntrance } from './motion'
import { errorCode, errorText, setGrafanaUrl, type OpsSystem, type Place, type SlsSettings } from './opsApi'
import { o } from './ops.strings'
import { SlsConnection, slsAddress } from './sls/SlsConnection'

export type ConnectReason = 'address' | 'credential' | 'rejected' | 'certificate' | 'change'

/** Why a system cannot be used here, from what is stored for it; null when it can be tried. */
export function connectReason(url: string | null | undefined, held: Held): Exclude<ConnectReason, 'rejected' | 'certificate' | 'change'> | null {
  if (url == null || url === '') return 'address'
  return held !== undefined && held !== 'unknown' && !held.set ? 'credential' : null
}

/** The problems a changed address or credential can fix: the pane then offers to change it here. */
export const fixableHere = (error: unknown): boolean => ['NOT_CONFIGURED', 'NO_CREDENTIALS', 'CREDENTIALS_REJECTED', 'FORBIDDEN'].includes(errorCode(error) ?? '')

/** Why a pane asked for its connection: a certificate Penguin does not trust yet, a refused credential, or neither. */
export function reasonFor(error: unknown): ConnectReason {
  if (error === undefined) return 'change'
  const code = errorCode(error)
  return code === 'CERTIFICATE_UNTRUSTED' ? 'certificate' : code === null || fixableHere(error) ? 'rejected' : 'change'
}

export function ConnectHere(props: {
  /** The platform is one for every environment and is set up in Settings alone. */
  system: Exclude<OpsSystem, 'platform'>
  /** null: Jenkins or Grafana, the one for every site. */
  place: Place | null
  reason: ConnectReason
  /** Jenkins' and Grafana's addresses as they are read (the others are their environment's). */
  jenkinsUrl: string | null
  grafanaUrl?: string | null
  slsSettings?: SlsSettings | null
  held: Held
  /** What the system answered, when it refused (said under the title). */
  error?: unknown
  /** Saved, cleared or tested: read what is stored again. */
  onChanged(): void
  onJenkinsUrl(url: string | null): void
  onGrafanaUrl?(url: string | null): void
  onSlsSettings?(settings: SlsSettings | null): void
  /** Opened by the owner over a working pane: the way back to it. */
  onBack?(): void
}): ReactElement {
  const { sites } = useSites()
  const { system, place } = props
  const env = place ? findEnv(findSite(sites, place.site), place.env) : undefined
  const url = system === 'jenkins' ? props.jenkinsUrl : system === 'grafana' ? props.grafanaUrl ?? null : system === 'sls' ? slsAddress(props.slsSettings) : system === 'vault' ? env?.vaultUrl ?? null : env?.argoUrl ?? null
  const name = SYSTEM_NAME[system]
  const where = place ? `${place.site} / ${place.env}` : null
  const saveAddress = async (next: string | null): Promise<void> => {
    if (system === 'jenkins') { props.onJenkinsUrl(await setJenkinsUrl(next)); return }
    if (system === 'grafana') { props.onGrafanaUrl?.(await setGrafanaUrl(next)); return }
    // SLS saves its own settings (SlsConnection).
    if (!place || !env || system === 'sls') return
    // Only this system's credential follows: the other address is posted as it is, never confirmed by this save.
    await saveSiteEnv({ site: place.site, env: place.env, vaultUrl: system === 'vault' ? next : env.vaultUrl, argoUrl: system === 'argocd' ? next : env.argoUrl, confirmed: [system] })
  }
  // The scene is announced once when it replaces the pane.
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => { title.current?.focus() }, [system, place?.site, place?.env])
  // It swaps in for the pane, and again for another system or place (inside the scroll box, not the box itself): a fade
  // for all of it, since it holds the panel's position:fixed confirmation, and a small rise for its head, which holds none.
  const arrived = useEntrance(`${system}:${place?.site ?? ''}/${place?.env ?? ''}`, true) // i18n-ignore: an identity, not words
  return (
    <main className="flex min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="ops-connect" data-reason={props.reason}>
      <div className={cn('m-auto w-full px-6 py-8 max-md:px-4', system === 'sls' ? 'max-w-[780px]' : 'max-w-[600px]', arrived && 'pg-swap-fade')}>
        {system === 'sls' ? (
          // SLS's page is its own scene (the owner's mock): the head, the ways and the address are all in it.
          <>
            {props.error !== undefined && <p className="mb-2 text-[12.5px] text-destructive" data-testid="ops-connect-error">{errorText(props.error)}</p>}
            <SlsConnection settings={props.slsSettings ?? null} held={props.held} startEditing={props.reason !== 'change'} onSettings={(next) => props.onSlsSettings?.(next)} onChanged={props.onChanged} onGoLogs={props.onBack} testId="ops-connect-panel" />
          </>
        ) : (
          <>
            <div className={cn('mb-4 flex items-center gap-4', arrived && 'pg-swap-in')} data-testid="ops-connect-head">
              {/* The penguin only while setting up (nothing here yet, an empty page); not on a refusal or a change. */}
              {(props.reason === 'address' || props.reason === 'credential') && <img src={mascotSrc('backpack')} alt="" draggable={false} className="h-[72px] w-[72px] shrink-0 object-contain" />}
              <div className="min-w-0">
                <h2 ref={title} tabIndex={-1} className="text-[19px] font-[650] leading-tight outline-none" data-testid="ops-connect-title">{o(`connect.${props.reason}_title`, { system: name })}</h2>
                <p className="mt-1 text-[13px] leading-[1.5] text-muted-foreground">{o(`connect.${props.reason}_lead`, { system: name })}{where && <> {o('connect.for_place', { place: where })}</>}</p>
                {props.error !== undefined && <p className="mt-1 text-[12.5px] text-destructive" data-testid="ops-connect-error">{errorText(props.error)}</p>}
              </div>
            </div>
            <Sheet label={name}>
              {/* Keyed by what it is for: a form for one environment never carries its text into another's. */}
              <ConnectionPanel key={`${system}:${place?.site ?? ''}/${place?.env ?? ''}`} bare system={system} place={place} url={url} held={props.held} startEditing={props.reason !== 'change' && props.reason !== 'certificate'}
                status={system === 'vault' ? env?.vaultStatus ?? null : system === 'argocd' ? env?.argoStatus ?? null : null}
                sub={system === 'jenkins' ? o('creds.jenkins_sub') : system === 'grafana' ? o('creds.grafana_sub') : where ?? undefined} onSaveAddress={saveAddress} onChanged={props.onChanged} testId="ops-connect-panel" />
            </Sheet>
          </>
        )}
        {/* Grafana behind a certificate the company signed itself: trusted right here (the owner is led straight to it). */}
        {system === 'grafana' && <Sheet label={o('grafana.ca.title')}><GrafanaCa url={url} focus={props.reason === 'certificate'} /></Sheet>}
        <div className="flex items-center gap-3 px-1 text-xs text-muted-foreground">
          {/* SLS says it under its address. */}
          <span className="min-w-0 flex-1">{system !== 'sls' && o('connect.same_as_settings')}</span>
          {props.onBack && <button type="button" className="font-semibold text-foreground underline-offset-2 hover:underline" onClick={props.onBack} data-testid="ops-connect-back">{o('connect.back', { system: name })}</button>}
        </div>
      </div>
    </main>
  )
}
