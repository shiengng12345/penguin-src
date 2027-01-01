// 「按字段修改」: add or change one field of a live secret (and the same value in a second place) without touching the
// rest. Left, a numbered form; right, what the secret looks like after saving, worked out by Penguin itself
// (vault_patch's own plan, read and merged in Rust, nothing written). 预览 shows each place now and after; 保存 writes
// that exact plan once. A failed second place offers 补写第二处, a fresh preview that copies the value from the first.
// Values are shown in full (the owner's page). Saving is never retried by itself.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type ReactElement, type ReactNode } from 'react'
import { ArrowRight, Check, Copy, KeyRound, Pencil, Type, X } from 'lucide-react'

import { ICON_BUTTON, INPUT, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { tn, tx } from '../lib/i18n'
import { errorCode, errorText, isOpsError, vaultPatchApply, vaultPatchPreview, type PatchApplied, type PatchPreview, type PatchTarget, type Place, type VaultSecret } from './opsApi'
import { o } from './ops.strings'
import { ArrivingProblem, Quiet } from './parts'
import { VaultLocPicker } from './VaultLocPicker'
import { copiedVersion, excerpt, fieldWords, lineDiff, patchArgs, steps, suggestedOp, valueAt, type PatchForm, type PatchOp, type Shown, type Spot, type ValueFrom } from './patchForm'

/** The right side waits this long after the last keystroke before Penguin works the change out. */
export const LIVE_DELAY_MS = 400
/** Lines kept on each side of a change. */
const AROUND = 3

type Live = { key: string; state: 'loading' | 'ok' | 'error'; plan?: PatchPreview; error?: unknown }
/** The first place written, the second not (`PARTIAL_APPLY`) or not surely (`OUTCOME_UNKNOWN`), and the ready repair call. */
interface PartialWrite { written: Array<{ path: string; version: number }>; failed: { path: string; code: string; baseVersion: number }; retry: Record<string, unknown> }
type Stage = { kind: 'form' } | { kind: 'check'; plan: PatchPreview } | { kind: 'partial'; partial: PartialWrite }

const MONO = 'font-mono text-[12px] break-all'
/** Answers that mean "not there (yet)": a path or field still being typed, shown quietly on the right. */
const NOT_YET = new Set(['NOT_FOUND', 'FIELD_NOT_FOUND'])
const CODE = 'rounded-control bg-[var(--pg-ly-code)] py-2 font-mono text-[12px] leading-[1.7] text-[var(--pg-ly-code-ink)]'
/** The last two parts of a path (`auth/example`): what tells two places apart. */
const short = (path: string): string => path.split('/').slice(-2).join('/')
/** The bar under each step: a long note wraps beside the buttons instead of pushing them onto a line of their own. */
const FOOT = 'sticky bottom-[-24px] z-[1] -mx-7 -mb-6 mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--pg-ly-line-soft)] bg-card px-7 py-3 max-md:-mx-4 max-md:px-4'
const FOOT_NOTE = 'min-w-48 flex-1 text-[12.5px] text-muted-foreground'
const STEP_NO = 'inline-grid h-5 w-5 shrink-0 place-items-center rounded-round bg-[var(--pg-ly-well)] text-[11.5px] font-semibold'

export interface PatchProps {
  place: Place
  mount: string
  secret: VaultSecret
  /** The field picked on the page (the row clicked last), or ''. */
  field: string
  onClose(): void
  /** Both places written (or nothing needed writing). */
  onSaved(applied: PatchApplied): void
  /** Something was written and the popup stays (the first place of a pair): the page reads the secret again. */
  onWritten(): void
  /** What Escape and a click outside do, set per stage. */
  dismiss: MutableRefObject<() => void>
}

export function VaultPatch(props: PatchProps): ReactElement {
  const { place, mount, secret } = props
  const [field, setField] = useState(props.field)
  const [editingField, setEditingField] = useState(props.field === '')
  const at = steps(field)
  const now = useMemo(() => (at ? valueAt(secret.data ?? {}, at) : { found: false }), [secret.data, field]) // eslint-disable-line react-hooks/exhaustive-deps
  const [form, setForm] = useState<PatchForm>(() => ({ op: suggestedOp(now), from: 'type', typed: '', copy: null, second: null }))
  // Until the owner picks how, it follows the field: a list takes an item at its end, a value is changed, a new one added.
  const opPicked = useRef(false)
  useEffect(() => { if (!opPicked.current) setForm((was) => ({ ...was, op: suggestedOp(now) })) }, [now])
  const [picking, setPicking] = useState<'copy' | 'second' | null>(null)
  const [stage, setStage] = useState<Stage>({ kind: 'form' })
  const here: Spot = { mount, path: secret.path, field }
  const args = useMemo(() => patchArgs(place, here, form, now.value), [place, mount, secret.path, field, form, now]) // eslint-disable-line react-hooks/exhaustive-deps
  const key = args === null ? '' : JSON.stringify(args)

  // The right side: Penguin's own plan for what the form says, worked out again after each pause in typing.
  const [live, setLive] = useState<Live | null>(null)
  const [tab, setTab] = useState(0)
  useEffect(() => {
    if (args === null || stage.kind !== 'form') return
    let current = true
    const timer = setTimeout(() => {
      setLive((last) => ({ ...last, key, state: 'loading' }))
      vaultPatchPreview(args).then((plan) => { if (current) setLive({ key, state: 'ok', plan }) }, (error: unknown) => { if (current) setLive({ key, state: 'error', error }) })
    }, LIVE_DELAY_MS)
    return () => { current = false; clearTimeout(timer) }
  }, [key, stage.kind]) // eslint-disable-line react-hooks/exhaustive-deps
  const ready = live !== null && live.key === key && live.state === 'ok' && live.plan !== undefined && !live.plan.unchanged ? live.plan : null

  // While a save runs nothing closes the popup (X, Escape, a click outside): its answer must be shown.
  const [busy, setBusy] = useState(false)
  // Back to the form, the plan just shown is used up: 预览 waits for a fresh one.
  const back = (): void => { setLive((last) => last && { ...last, state: 'loading' }); setStage({ kind: 'form' }) }
  props.dismiss.current = busy ? () => undefined : stage.kind === 'form' ? props.onClose : stage.kind === 'check' ? back : () => undefined
  const set = (next: Partial<PatchForm>): void => setForm((was) => ({ ...was, ...next }))

  // The title, where, and the sentence stay on top while the rest scrolls; the right side stays in view just under them.
  const head = useRef<HTMLDivElement>(null)
  const [headHeight, setHeadHeight] = useState(0)
  useLayoutEffect(() => {
    const box = head.current
    if (!box) return
    const measure = (): void => setHeadHeight(box.offsetHeight)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(box)
    return () => watch.disconnect()
  }, [stage.kind])
  const header = (title: string, where: string, say?: ReactNode): ReactElement => (
    <div ref={head} className="sticky top-[-24px] z-[2] -mx-7 -mt-6 bg-card px-7 pt-6 max-md:-mx-4 max-md:px-4" data-testid="vault-patch-head">
      <header className="flex items-start gap-3 pb-3">
        <div className="min-w-0 flex-1">
          <h2 className="pg-ly-display text-[18px] font-bold leading-6">{title}</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">{where}</p>
        </div>
        <button type="button" className={ICON_BUTTON} aria-label={o('vpatch.close')} data-pg-close="" disabled={busy} onClick={props.onClose}><X className="h-4 w-4" aria-hidden="true" /></button>
      </header>
      {say && <p className="mb-1 rounded-card bg-[var(--pg-ly-accent-soft)] px-3.5 py-2.5 text-[13.5px] leading-relaxed" data-testid="vault-patch-say">{say}</p>}
    </div>
  )
  const sentence = <Sentence here={here} form={form} />

  if (stage.kind === 'check') {
    return <CheckStep place={place} plan={stage.plan} sentence={sentence} header={header} onBack={back} busy={busy} onBusy={setBusy}
      onSaved={props.onSaved} onWritten={props.onWritten} onPartial={(partial) => { props.onWritten(); setStage({ kind: 'partial', partial }) }} />
  }
  if (stage.kind === 'partial') {
    return <Repair place={place} partial={stage.partial} header={header} busy={busy} onBusy={setBusy} onClose={props.onClose} onSaved={props.onSaved} />
  }

  const ops: Array<{ value: PatchOp; hint: string; label: string }> = [
    { value: 'add', label: o('vpatch.op_add'), hint: o('vpatch.op_add_hint') },
    { value: 'set', label: o('vpatch.op_set'), hint: o('vpatch.op_set_hint') },
    { value: 'append', label: o('vpatch.op_append'), hint: o('vpatch.op_append_hint') },
  ]
  const froms: Array<{ value: ValueFrom; label: string; icon: ReactNode }> = [
    { value: 'type', label: o('vpatch.from_type'), icon: <Type aria-hidden="true" /> },
    { value: 'generate', label: o('vpatch.from_generate'), icon: <KeyRound aria-hidden="true" /> },
    { value: 'copy', label: o('vpatch.from_copy'), icon: <Copy aria-hidden="true" /> },
  ]
  const targets = live?.plan?.targets ?? []
  // The version the copied value is read at, once Penguin has read it for this form.
  const copyAt = form.from === 'copy' && live?.key === key ? copiedVersion(live.plan?.sources[0]?.origin) : null
  return (
    <section className="flex min-h-full flex-1 flex-col" data-testid="vault-patch">
      {header(o('vpatch.title'), o('vpatch.where', { site: place.site, env: place.env, path: `${mount}/${secret.path}`, n: secret.version }), sentence)}
      <div className="grid grid-cols-2 gap-[18px] max-md:grid-cols-1" data-testid="vault-patch-cols">
        <div className="min-w-0">
          <Block n={1} title={o('vpatch.step_field')}>
            {editingField
              ? <input className={cn(INPUT, 'rounded-control font-mono')} aria-label={o('vpatch.field_label')} aria-invalid={field !== '' && at === null} value={field} spellCheck={false} autoComplete="off" autoFocus
                onChange={(event) => setField(event.target.value)} onBlur={() => { if (at) setEditingField(false) }} onKeyDown={(event) => { if (event.key === 'Enter' && at) setEditingField(false) }} data-testid="vault-patch-field" />
              : <div className="flex items-start gap-1">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" data-testid="vault-patch-crumbs">
                {(at ?? []).map((step, i) => (
                  <span key={i} className="contents">
                    {i > 0 && <span className="text-muted-foreground" aria-hidden="true">›</span>}
                    <span className={cn('rounded-tip px-2 py-0.5 font-mono text-[12px]', i === at!.length - 1 ? 'bg-[var(--pg-ly-accent-soft)] font-semibold text-[var(--pg-ly-accent-ink)]' : 'bg-[var(--pg-ly-well)]')}>{typeof step === 'number' ? `[${step}]` : step}</span>
                  </span>
                ))}
                </div>
                <button type="button" className={cn(TEXT_BUTTON, 'h-7 shrink-0 px-2 text-xs')} onClick={() => setEditingField(true)} data-testid="vault-patch-field-edit"><Pencil aria-hidden="true" />{o('vpatch.edit_field')}</button>
              </div>}
            {at && <p className="text-[12px] text-muted-foreground" data-testid="vault-patch-now">{props.field !== '' && field === props.field ? o('vpatch.from_click') : ''}<NowIs now={now} /></p>}
          </Block>
          <Block n={2} title={o('vpatch.step_how')}>
            <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={o('vpatch.step_how')}>
              {ops.map((one) => (
                <Choice key={one.value} on={form.op === one.value} onPick={() => { opPicked.current = true; set({ op: one.value }) }} testId={`vault-patch-op-${one.value}`}>
                  <span className={cn('mt-px h-4 w-4 shrink-0 rounded-round border-2', form.op === one.value ? 'border-[5px] border-primary' : 'border-[var(--pg-ly-line)]')} aria-hidden="true" />
                  <span className="min-w-0"><strong className="block">{one.label}</strong><small className="block text-[12px] text-muted-foreground">{one.hint}</small></span>
                </Choice>
              ))}
            </div>
          </Block>
          <Block n={3} title={o('vpatch.step_value')}>
            <div className="grid grid-cols-3 gap-1.5 max-md:grid-cols-1" role="radiogroup" aria-label={o('vpatch.step_value')}>
              {froms.map((one) => (
                <Choice key={one.value} on={form.from === one.value} onPick={() => set({ from: one.value })} testId={`vault-patch-from-${one.value}`}>
                  <strong className="flex items-center gap-1.5 [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0">{one.icon}{one.label}</strong>
                </Choice>
              ))}
            </div>
            {form.from === 'type' && (
              <textarea className={cn(INPUT, 'pg-swap-in h-auto min-h-[64px] resize-y rounded-control py-2 font-mono text-[12.5px]')} aria-label={o('vpatch.typed_label')} value={form.typed} spellCheck={false}
                onChange={(event) => set({ typed: event.target.value })} data-testid="vault-patch-typed" />
            )}
            {form.from === 'generate' && <p className="pg-swap-in text-[12px] text-muted-foreground">{o('vpatch.generate_note')}</p>}
            {form.from === 'copy' && (
              <div className="pg-swap-in grid grid-cols-[56px_minmax(0,1fr)] items-center gap-2" data-testid="vault-patch-copy">
                <span className="text-[12px] text-muted-foreground">{o('vpatch.copy_from')}</span>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className={cn(MONO, 'min-w-0 flex-1')} data-testid="vault-patch-copy-place">{form.copy?.path ? <>{`${form.copy.mount}/${form.copy.path}`}{copyAt !== null && <span className="font-sans"> · {o('vpatch.version_n', { n: copyAt })}</span>}</> : <span className="font-sans text-muted-foreground">{o('vpatch.copy_none')}</span>}</span>
                  <button type="button" className={cn(TEXT_BUTTON, 'h-7 px-2 text-xs')} onClick={() => setPicking('copy')} data-testid="vault-patch-copy-pick">{form.copy?.path ? o('vpatch.pick_again') : o('vpatch.pick_place')}</button>
                </div>
                <span className="text-[12px] text-muted-foreground">{o('vpatch.field')}</span>
                <input className={cn(INPUT, 'rounded-control font-mono')} aria-label={o('vpatch.copy_field')} value={form.copy?.field ?? ''} spellCheck={false} autoComplete="off"
                  onChange={(event) => set({ copy: { mount: form.copy?.mount ?? mount, path: form.copy?.path ?? '', field: event.target.value } })} data-testid="vault-patch-copy-field" />
              </div>
            )}
          </Block>
          <Block n={4} title={o('vpatch.step_second')} last>
            <button type="button" role="checkbox" aria-checked={form.second !== null} className="flex items-start gap-2.5 text-left" data-testid="vault-patch-second"
              onClick={() => set({ second: form.second ? null : { mount, path: '', field } })}>
              <span className={cn('mt-px grid h-4 w-4 shrink-0 place-items-center rounded-tiny border-2', form.second ? 'border-primary bg-primary text-primary-foreground' : 'border-[var(--pg-ly-line)]')} aria-hidden="true">{form.second && <Check className="h-3 w-3" strokeWidth={3} />}</span>
              <span>{o('vpatch.second_on')}</span>
            </button>
            {form.second && (
              <div className="pg-swap-in grid grid-cols-[56px_minmax(0,1fr)] items-center gap-2" data-testid="vault-patch-second-form">
                <span className="text-[12px] text-muted-foreground">{o('vpatch.place')}</span>
                <div className="flex min-w-0 gap-1.5">
                  <input className={cn(INPUT, 'min-w-0 rounded-control font-mono')} aria-label={o('vpatch.second_path')} value={form.second.path} spellCheck={false} autoComplete="off"
                    onChange={(event) => set({ second: { ...form.second!, path: event.target.value } })} data-testid="vault-patch-second-path" />
                  <button type="button" className={TEXT_BUTTON} onClick={() => setPicking('second')} data-testid="vault-patch-second-pick">{o('vpatch.pick_place')}</button>
                </div>
                <span className="text-[12px] text-muted-foreground">{o('vpatch.field')}</span>
                <input className={cn(INPUT, 'rounded-control font-mono')} aria-label={o('vpatch.second_field')} value={form.second.field} spellCheck={false} autoComplete="off"
                  onChange={(event) => set({ second: { ...form.second!, field: event.target.value } })} data-testid="vault-patch-second-field" />
              </div>
            )}
          </Block>
        </div>
        {/* The sheet pads 24px above the header, which sticks over that padding. */}
        <div className="flex min-w-0 flex-col gap-2 self-start py-3 md:sticky max-md:border-t max-md:border-[var(--pg-ly-line-soft)]" style={{ top: headHeight - 24 }} data-testid="vault-patch-live">
          <div className="flex flex-wrap items-center gap-2 font-semibold">{o('vpatch.live_title')}
            {targets.length > 1 && <LiveTabs targets={targets} tab={tab} onTab={setTab} />}
          </div>
          {args === null ? <Quiet>{o('vpatch.live_waiting')}</Quiet>
            : live?.state === 'error' && live.key === key ? (NOT_YET.has(errorCode(live.error) ?? '') ? <Quiet testId="vault-patch-live-missing">{errorText(live.error)}</Quiet> : <ArrivingProblem error={live.error} place={place} testId="vault-patch-live-problem" />)
              : live?.plan ? <LiveView plan={live.plan} tab={tab} stale={live.key !== key || live.state === 'loading'} />
                : <div className="pg-ops-wait"><Quiet>{o('vpatch.live_loading')}</Quiet></div>}
        </div>
      </div>
      <footer className={FOOT}>
        <span className={FOOT_NOTE}>{o('vpatch.footer_note')}</span>
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('vpatch.cancel')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={ready === null} onClick={() => ready && setStage({ kind: 'check', plan: ready })} data-testid="vault-patch-preview">{o('vpatch.preview')}</button>
      </footer>
      {picking && (
        <VaultLocPicker side="R" places={[place]} title={o(picking === 'copy' ? 'vpatch.copy_pick_title' : 'vpatch.pick_title')} otherSecret="" otherText="" pickLabel={o('vpatch.use_place')}
          start={{ ...place, mount: (picking === 'copy' ? form.copy?.mount : form.second?.mount) || mount, path: (picking === 'copy' ? form.copy?.path : form.second?.path) ?? '' }}
          onClose={() => setPicking(null)}
          onPick={(loc) => {
            if (picking === 'copy') set({ copy: { mount: loc.mount, path: loc.path, field: form.copy?.field ?? '' } })
            else set({ second: { mount: loc.mount, path: loc.path, field: form.second?.field ?? field } })
            setPicking(null)
          }} />
      )}
    </section>
  )
}

function LiveTabs(props: { targets: PatchTarget[]; tab: number; onTab(tab: number): void }): ReactElement {
  return (
    <div className="ml-auto inline-flex gap-0.5 rounded-control bg-[var(--pg-ly-well)] p-0.5 text-[12px]" role="group" aria-label={o('vpatch.which_place')}>
      {props.targets.map((one, i) => (
        <button key={i} type="button" aria-pressed={props.tab === i} className={cn('rounded-control px-2.5 py-0.5', props.tab === i ? 'bg-card font-semibold text-foreground' : 'text-muted-foreground')}
          onClick={() => props.onTab(i)} data-testid="vault-patch-tab">{i === 0 ? '①' : '②'} {short(one.path)}</button>
      ))}
    </div>
  )
}

function LiveView(props: { plan: PatchPreview; tab: number; stale: boolean }): ReactElement {
  const target = props.plan.targets[Math.min(props.tab, props.plan.targets.length - 1)]
  if (!target) return <></>
  return (
    <div className={cn('flex flex-col gap-2 transition-opacity', props.stale && 'opacity-60')} aria-busy={props.stale || undefined} data-testid="vault-patch-live-view">
      {target.blocks.map((block) => {
        const diff = lineDiff(block.before, block.after)
        return <Code key={block.field} label={block.asText ? o('vpatch.as_text', { field: block.field }) : block.field} lines={excerpt(diff.after, diff.near.after, AROUND + 2)} />
      })}
      <p className="text-[12px] text-muted-foreground">{props.plan.unchanged ? o('vpatch.unchanged') : tn('ops.vpatch.live_note', target.rest)}</p>
    </div>
  )
}

function Code(props: { label?: string; lines: Shown[]; testId?: string; className?: string }): ReactElement {
  return (
    <div className={cn(CODE, props.className)} data-testid={props.testId ?? 'vault-patch-code'}>
      {props.label && <div className="px-3 pl-7 opacity-50">{props.label}</div>}
      {props.lines.map((line, i) => ('gap' in line
        ? <div key={i} className="px-3 pl-7 opacity-50">{o('vpatch.lines_hidden', { n: line.gap })}</div>
        : <div key={i} data-mark={line.mark} className={cn('relative whitespace-pre-wrap break-all px-3 pl-7',
          line.mark === 'add' && 'pg-line-flash bg-[color-mix(in_oklab,var(--color-success)_22%,transparent)] before:absolute before:left-[11px] before:font-bold before:text-[color-mix(in_oklab,var(--color-success)_85%,#fff)] before:content-["+"]',
          line.mark === 'old' && 'bg-[color-mix(in_oklab,var(--color-warning)_20%,transparent)]')}>{line.text || ' '}</div>))}
    </div>
  )
}

function NowIs(props: { now: { found: boolean; value?: unknown } }): ReactElement {
  const v = props.now.value
  const text = !props.now.found ? o('vpatch.now_missing')
    : Array.isArray(v) ? tn('ops.vpatch.now_list', v.length)
      : v !== null && typeof v === 'object' ? tn('ops.vpatch.now_object', Object.keys(v).length)
        : o('vpatch.now_value', { value: typeof v === 'string' ? v : JSON.stringify(v) })
  return <span className="break-all">{text}</span>
}

function Block(props: { n: number; title: string; last?: boolean; children: ReactNode }): ReactElement {
  return (
    <div className={cn('flex flex-col gap-2 py-3', !props.last && 'border-b border-[var(--pg-ly-line-soft)]')}>
      <div className="flex items-center gap-2 font-semibold"><b className={STEP_NO}>{props.n}</b>{props.title}</div>
      {props.children}
    </div>
  )
}

function Choice(props: { on: boolean; onPick(): void; children: ReactNode; testId: string }): ReactElement {
  return (
    <button type="button" role="radio" aria-checked={props.on} onClick={props.onPick} data-testid={props.testId}
      className={cn('flex items-start gap-2.5 rounded-control border px-2.5 py-2 text-left transition-colors', props.on ? 'border-primary bg-[var(--pg-ly-accent-soft)]' : 'border-[var(--pg-ly-line)] bg-background hover:bg-accent')}>
      {props.children}
    </button>
  )
}

function Sentence(props: { here: Spot; form: PatchForm }): ReactElement {
  const { here, form } = props
  const code = (text: string): ReactElement => <span className="rounded-tip bg-[color-mix(in_oklab,var(--color-card)_70%,transparent)] px-1.5 font-mono text-[12.5px] [overflow-wrap:anywhere]">{text}</span>
  const value = <b className="text-[var(--pg-ly-accent-ink)]">{form.from === 'generate' ? o('vpatch.value_generate') : form.from === 'copy' ? o('vpatch.value_copy', { from: form.copy?.path || '…' }) : o('vpatch.value_type')}</b>
  const words = (one: string): ReactElement => <span title={one}>{code(one ? fieldWords(one, (parent, name) => o('vpatch.field_of', { parent, name })) : '…')}</span>
  const field = words(here.field)
  const path = code(here.path)
  const first = form.op === 'add' ? tx('ops.vpatch.say_add', { path, field, value }) : form.op === 'set' ? tx('ops.vpatch.say_set', { path, field, value }) : tx('ops.vpatch.say_append', { path, field, value })
  return <>{first}{form.second && tx('ops.vpatch.say_second', { path: code(form.second.path || '…'), field: words(form.second.field) })}{o('vpatch.say_end')}</>
}

/** One place of a plan: its version step, and the touched fields now and after side by side. */
function PlaceCard(props: { n: number; of: number; target: PatchTarget; title?: string; chip?: string; note?: string; nowLabel?: string; index: number }): ReactElement {
  const { target } = props
  const where = `${target.mount}/${target.path}`
  const title = props.title ?? (props.of === 1 ? o('vpatch.only', { path: where }) : props.n === 1 ? o('vpatch.first', { path: where }) : o('vpatch.then', { path: where }))
  return (
    <div className="pg-rise-item mt-3 rounded-card border border-[var(--pg-ly-line)] p-3" style={{ '--pg-i': props.index } as CSSProperties} data-testid="vault-patch-place">
      <h3 className="mb-2.5 flex flex-wrap items-center gap-2 text-[13.5px] font-semibold">
        <span className="inline-grid h-5 w-5 place-items-center rounded-round bg-primary text-[12px] font-bold text-primary-foreground">{props.n}</span>
        <span className="min-w-0 break-all">{title}</span>
        <span className="inline-flex items-center gap-1.5 rounded-round bg-[var(--pg-ly-well)] px-2 py-0.5 text-[12px] font-medium" data-testid="vault-patch-version">
          {target.writes ? <>{o('vpatch.version_n', { n: target.baseVersion })}<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />{o('vpatch.version_n', { n: target.baseVersion + 1 })}</> : o('vpatch.version_same', { n: target.baseVersion })}
        </span>
        {props.chip && <span className="rounded-round bg-[var(--pg-ly-accent-soft)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--pg-ly-accent-ink)]">{props.chip}</span>}
      </h3>
      {target.blocks.map((block) => {
        const diff = lineDiff(block.before, block.after)
        const label = block.asText ? o('vpatch.as_text', { field: block.field }) : block.field
        return (
          <div key={block.field} className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
            <div className="flex min-w-0 flex-col"><div className="mb-1 text-[12px] font-semibold text-muted-foreground">{props.nowLabel ?? o('vpatch.now')}</div>
              <Code label={label} lines={excerpt(diff.before, diff.near.before, AROUND)} testId="vault-patch-before" className="flex-1" /></div>
            <div className="flex min-w-0 flex-col"><div className="mb-1 text-[12px] font-semibold text-muted-foreground">{o('vpatch.after')}</div>
              <Code label={label} lines={excerpt(diff.after, diff.near.after, AROUND)} testId="vault-patch-after" className="flex-1" /></div>
          </div>
        )
      })}
      <p className="mt-2 text-[12px] text-muted-foreground">{props.note ?? tn('ops.vpatch.rest', target.rest)}</p>
    </div>
  )
}

function SourceNote(props: { plan: PatchPreview }): ReactElement | null {
  const source = props.plan.sources[0]
  if (!source) return null
  const value = typeof source.value === 'string' ? source.value : JSON.stringify(source.value)
  return (
    <div className="pg-rise-item mt-2 flex items-start gap-2.5 rounded-card bg-[var(--pg-ly-well)] px-3 py-2.5 text-[12.5px]" data-testid="vault-patch-source">
      {source.generated ? <KeyRound className="mt-px h-4 w-4 shrink-0" aria-hidden="true" /> : <Copy className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1"><b>{source.generated ? o('vpatch.new_key') : o('vpatch.copied_value')}</b>
        <div className="mt-1.5 whitespace-pre-wrap break-all rounded-control bg-[var(--pg-ly-code)] px-3 py-2 font-mono text-[12.5px] text-[var(--pg-ly-code-ink)]" data-testid="vault-patch-source-value">{value}</div>
      </div>
    </div>
  )
}

/** The notes under the places, in this page's own words (the AI dialog's `readable` speaks to someone who cannot see
 *  the values; this page shows them all). */
function Warnings(props: { plan: PatchPreview }): ReactElement {
  const { targets } = props.plan
  const sets = targets.flatMap((one) => one.changes).filter((c) => c.op === 'set' && !c.skipped).length
  const notes = [
    ...(targets.length > 1 ? [o('vpatch.pair_note')] : []),
    ...(sets > 0 ? [o('vpatch.sets_note', { n: sets })] : []),
    ...targets.filter((one) => one.scheduledDeletion).map((one) => o('vpatch.scheduled_note', { path: short(one.path) })),
  ]
  return <>{notes.map((text, i) => (
    <div key={i} className="pg-rise-item mt-3 rounded-card bg-[var(--pg-ly-warn-soft)] px-3 py-2.5 text-[12.5px] text-[var(--pg-ly-warn-ink)]" style={{ '--pg-i': 3 } as CSSProperties} data-testid="vault-patch-warning">{text}</div>
  ))}</>
}

/** A save that wrote the first place and not (or not surely) the second, with its ready repair call; else null. */
function halfWritten(failure: unknown): PartialWrite | null {
  if (!isOpsError(failure)) return null
  const d = (failure as { details?: { written?: PartialWrite['written']; failed?: PartialWrite['failed']; target?: { path: string; baseVersion: number }; retry?: Record<string, unknown> } }).details
  if (!d?.retry || !d.written?.length) return null
  if (failure.code === 'PARTIAL_APPLY' && d.failed) return { written: d.written, failed: d.failed, retry: d.retry }
  if (failure.code === 'OUTCOME_UNKNOWN' && d.target) return { written: d.written, failed: { path: d.target.path, baseVersion: d.target.baseVersion, code: failure.code }, retry: d.retry }
  return null
}

/** Step 2: each place now and after, then one press writes that plan (never again by itself). */
function CheckStep(props: { place: Place; plan: PatchPreview; sentence: ReactNode; header(title: string, where: string, say?: ReactNode): ReactElement; onBack(): void
  busy: boolean; onBusy(busy: boolean): void; onSaved(applied: PatchApplied): void; onWritten(): void; onPartial(partial: PartialWrite): void }): ReactElement {
  const { plan, busy: saving } = props
  const [error, setError] = useState<unknown>(null)
  // A plan is written once: after any answer the button stays off (返回修改 works it out again).
  const used = useRef(false)
  const changes = plan.targets.flatMap((one) => one.changes.filter((c) => !c.skipped && c.from !== 'parent'))
  const sets = changes.filter((c) => c.op === 'set').length
  const save = (): void => {
    if (used.current) return
    used.current = true
    props.onBusy(true)
    vaultPatchApply(plan.planId).then(props.onSaved, (failure: unknown) => {
      props.onBusy(false)
      const half = halfWritten(failure)
      if (half) props.onPartial(half)
      else {
        // No clear answer: the first place may hold the new value, so the page behind reads it again.
        if (errorCode(failure) === 'OUTCOME_UNKNOWN') props.onWritten()
        setError(failure)
      }
    })
  }
  return (
    <section className="flex min-h-full flex-1 flex-col" data-testid="vault-patch-check">
      {props.header(o('vpatch.check_title'), o('vpatch.check_where', { site: props.place.site, env: props.place.env, places: plan.targets.length, added: changes.filter((c) => c.op !== 'set').length, changed: sets ? o('vpatch.changed_part', { n: sets }) : '' }), props.sentence)}
      <SourceNote plan={plan} />
      {plan.targets.map((target, i) => <PlaceCard key={target.path} n={i + 1} of={plan.targets.length} target={target} index={i + 1} />)}
      <Warnings plan={plan} />
      {error !== null && <div className="mt-3"><ArrivingProblem error={error} place={props.place} testId="vault-patch-problem" /></div>}
      <footer className={FOOT}>
        <span className={FOOT_NOTE}>{o('vpatch.no_delete')}</span>
        <button type="button" className={TEXT_BUTTON} onClick={props.onBack} disabled={saving} data-testid="vault-patch-back">{o('vpatch.back')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={saving || used.current} onClick={save} data-testid="vault-patch-save">{plan.targets.length > 1 ? o('vpatch.save_two') : o('vpatch.save_one')}</button>
      </footer>
    </section>
  )
}

/** The second place failed after the first was written: what happened, and the repair (a fresh preview) right under it. */
function Repair(props: { place: Place; partial: PartialWrite; header(title: string, where: string): ReactElement; busy: boolean; onBusy(busy: boolean): void; onClose(): void; onSaved(applied: PatchApplied): void }): ReactElement {
  const { partial, busy: saving } = props
  const [repair, setRepair] = useState<{ state: 'loading' } | { state: 'ok'; plan: PatchPreview } | { state: 'error'; error: unknown }>({ state: 'loading' })
  const [error, setError] = useState<unknown>(null)
  const used = useRef(false)
  const read = (): Promise<boolean> => {
    setRepair({ state: 'loading' })
    return vaultPatchPreview(partial.retry).then((plan) => { setRepair({ state: 'ok', plan }); return true }, (failure: unknown) => { setRepair({ state: 'error', error: failure }); return false })
  }
  useEffect(() => { void read() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const written = partial.written[0]
  const unsure = partial.failed.code === 'OUTCOME_UNKNOWN'
  const save = (): void => {
    if (repair.state !== 'ok' || used.current) return
    used.current = true
    props.onBusy(true)
    vaultPatchApply(repair.plan.planId).then(props.onSaved, (failure: unknown) => { props.onBusy(false); setError(failure) })
  }
  // After a failed 补写 (expired, someone wrote ② meanwhile, …) the owner asks for a fresh repair preview: a read that
  // works ② out again from what it holds now, never the save sent again.
  const again = (): void => { setError(null); used.current = false; void read() }
  const target = repair.state === 'ok' ? repair.plan.targets[0] : undefined
  const failedWhy = partial.failed.code === 'CONFLICT' ? (target ? o('vpatch.failed_conflict_n', { n: target.baseVersion }) : o('vpatch.failed_conflict'))
    : unsure ? o('vpatch.failed_unknown') : o('vpatch.failed_other')
  return (
    <section className="flex min-h-full flex-1 flex-col" data-testid="vault-patch-partial">
      {props.header(o('vpatch.partial_title'), [props.place.site, props.place.env].join(o('vault.where_sep')))}
      <div className="pg-rise-item grid grid-cols-[auto_minmax(24px,1fr)_auto] items-center gap-2.5 rounded-card bg-[var(--pg-ly-well)] px-4 py-3.5 max-md:grid-cols-1" data-testid="vault-patch-track">
        <div className="flex items-center gap-2">
          <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-round bg-success text-primary-foreground"><Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" /></span>
          <div><b className="block">① {o('vpatch.written', { path: short(written?.path ?? '') })}</b><small className="block text-muted-foreground">{o('vpatch.written_sub', { n: written?.version ?? 0 })}</small></div>
        </div>
        <div className="h-0.5 bg-[repeating-linear-gradient(90deg,var(--pg-ly-line)_0_6px,transparent_6px_11px)] max-md:ml-3 max-md:h-3.5 max-md:w-0.5 max-md:bg-[repeating-linear-gradient(180deg,var(--pg-ly-line)_0_4px,transparent_4px_8px)]" aria-hidden="true" />
        <div className="flex items-center gap-2">
          <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-round bg-destructive text-white"><X className="h-4 w-4" strokeWidth={3} aria-hidden="true" /></span>
          <div><b className="block">② {o(unsure ? 'vpatch.unsure' : 'vpatch.failed', { path: short(partial.failed.path) })}</b><small className="block text-muted-foreground">{failedWhy}</small></div>
        </div>
      </div>
      {repair.state === 'loading' && <div className="pg-ops-wait mt-3"><Quiet>{o('vpatch.live_loading')}</Quiet></div>}
      {repair.state === 'error' && <div className="mt-3"><ArrivingProblem error={repair.error} place={props.place} onRetry={read} testId="vault-patch-repair-problem" /></div>}
      {target && (
        <PlaceCard n={2} of={2} target={target} index={1} title={o('vpatch.repair_place', { path: `${target.mount}/${target.path}` })} nowLabel={o('vpatch.now_version', { n: target.baseVersion })}
          chip={o('vpatch.repair_from', { n: written?.version ?? 0 })} note={o(unsure ? 'vpatch.repair_note_unsure' : 'vpatch.repair_note', { n: target.baseVersion })} />
      )}
      {error !== null && <div className="mt-3"><ArrivingProblem error={error} place={props.place} testId="vault-patch-problem" /></div>}
      <footer className={FOOT}>
        <span className={FOOT_NOTE} data-testid="vault-patch-partial-footer">{o(unsure ? 'vpatch.partial_footer_unsure' : 'vpatch.partial_footer', { n: written?.version ?? 0 })}</span>
        <button type="button" className={TEXT_BUTTON} disabled={saving} onClick={props.onClose}>{o('vpatch.close_for_now')}</button>
        {error !== null
          ? <button type="button" className={PRIMARY_BUTTON} onClick={again} data-testid="vault-patch-repair-again">{o('vpatch.repair_again')}</button>
          : <button type="button" className={PRIMARY_BUTTON} disabled={repair.state !== 'ok' || repair.plan.unchanged || saving || used.current} onClick={save} data-testid="vault-patch-repair">{o('vpatch.repair')}</button>}
      </footer>
    </section>
  )
}
