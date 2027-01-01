import { useState, type ReactElement, type ReactNode } from 'react'
import { History } from 'lucide-react'

import { Hint, InfoNote, SectionCard, notify, useAction } from '../components/page'
import { Button } from '../features/workbench/ui'
import { brokerApi, OPEN_CONFIRM } from './brokerApi'
import { t } from '../lib/i18n'
import type { DraftAsk } from './addressedDraft'
import type { BrokerConnectionChoice } from './brokerLogic'
import { BrokerMessageEditor } from './BrokerMessageEditor'
import { BrokerMessageOptions, BrokerProperties } from './BrokerMessageOptions'
import { reasonWords } from './BrokerParts'
import { OpenConfirm } from './BrokerReadPanels'
import { BrokerSendPanel } from './BrokerSendPanel'
import { BrokerVariables } from './BrokerVariables'
import { buildSendInput, draftVariables, templateFrom, type DraftEvent, type MessageDraft, type SendTarget } from './messageDraft'
import { findingsOnScreen, type SendEvent, type SendFlow } from './sendFlow'
import { targetAddress } from './targetAddress'

interface ComposerProps {
  connection: BrokerConnectionChoice
  target: SendTarget
  /** The topic's messages can be read here (an admin address), so a real one can start the draft. */
  canReadMessages: boolean
  draft: MessageDraft
  /** The draft as it is now: an answer asked for it says so when it comes back. */
  asked: DraftAsk
  onEdit(event: DraftEvent): void
  onAnswer(asked: DraftAsk, event: DraftEvent): void
  onReadRevoked(): void
  /** The sends made to this target so far, and the next one's key. */
  flow: SendFlow
  onFlow(event: SendEvent): void
  /** Where Send goes, on a page with an address bar. That page shows what comes back too. */
  sendPlace?: HTMLElement | null
}

/** The message being written, and its send. */
export function BrokerComposer(props: ComposerProps): ReactElement {
  const { connection, draft, onEdit, target } = props
  // A topic has no schema here to say what a message looks like, so a real one shows it.
  const { literalKeys, names } = draftVariables(draft)
  const offersLatest = target.topic !== ''
  // Penguin's check refused this message: its fields are marked while it is still the message on screen.
  const refused = (props.flow.answer?.violations.length ?? 0) > 0
  const built = refused ? buildSendInput(draft, target, props.flow.idempotencyKey) : null
  const findings = built === null ? [] : findingsOnScreen(props.flow, 'input' in built ? built.input : null)
  const picked = findings.length > 0 ? props.flow.picked ?? null : null
  return (
    <ComposerFrame inBar={props.sendPlace !== undefined}>
      <>
        {/* A chosen message brings its key and properties: they open with it, its masked values in sight. */}
        <div className={props.sendPlace === undefined ? undefined : 'shrink-0 px-3'}>
          <BrokerMessageOptions
            draft={draft}
            dispatch={onEdit}
            findings={findings}
            picked={picked}
          />
        </div>
        <BrokerProperties draft={draft} dispatch={onEdit} findings={findings} picked={picked} />
        <BrokerMessageEditor
          draft={draft}
          dispatch={onEdit}
          findings={findings}
          picked={picked}
          jsonActions={offersLatest && (
            <LatestMessageButton
              adminReads={props.canReadMessages}
              target={target}
              asked={props.asked}
              onAnswer={props.onAnswer}
              onReadRevoked={props.onReadRevoked}
            />
          )}
        />
        {/* Parsed on its way here. What a number was cannot be told from what it is now, so it always says. */}
        {draft.templateInexact && (
          <div data-testid="broker-template-inexact"><InfoNote>{t('broker.template.inexact')}</InfoNote></div>
        )}
        <BrokerVariables
          names={names}
          literalKeys={literalKeys}
          values={draft.variables}
          dispatch={onEdit}
        />
        <BrokerSendPanel
          connection={connection}
          target={target}
          draft={draft}
          flow={props.flow}
          onFlow={props.onFlow}
          sendPlace={props.sendPlace}
          onProblem={(problem) => onEdit({ type: 'problem', problem })}
        />
      </>
    </ComposerFrame>
  )
}

/** In a workbench the panel is the frame; elsewhere it is a card. */
function ComposerFrame(props: { inBar: boolean; children: ReactNode }): ReactElement {
  if (props.inBar) return <div className="pg-form flex min-h-0 min-w-0 flex-1 flex-col overflow-auto" data-testid="broker-composer">{props.children}</div>
  return <SectionCard title={t('broker.send.title')}><div className="flex flex-col gap-3">{props.children}</div></SectionCard>
}

/** Puts the newest real message in the editor. Masked stays masked, and nothing of it is saved. */
function LatestMessageButton(
  props: Pick<ComposerProps, 'target' | 'asked' | 'onAnswer' | 'onReadRevoked'> & { adminReads: boolean },
): ReactElement {
  const { target } = props
  // The open rule asked first (an idle topic, a deleting policy): nothing was read until the person says so.
  const [askFirst, setAskFirst] = useState(false)
  const load = useAction(
    async (confirmed: boolean) => {
      // Kept from before the request: the answer is for the draft as it was when it was asked.
      const { asked } = props
      const result = await brokerApi.viewMessages({}, {
        connection_id: target.connectionId,
        topic: target.topic,
        read: { kind: 'examine', from: 'latest', position: 1 },
        reveal_opaque: false,
      }, confirmed)
      setAskFirst(!result.ok && result.code === OPEN_CONFIRM)
      if (!result.ok && result.code === OPEN_CONFIRM) return { ok: true as const, data: null }
      if (!result.ok && result.status === 403) props.onReadRevoked()
      return result.ok ? { ok: true as const, data: { asked, answer: result.data } } : result
    },
    {
      onDone: (done) => {
        if (done === null) return
        const { asked, answer } = done
        props.onAnswer(asked, templateFrom(answer, { readFrom: targetAddress(target.connectionId, target.topic) }) ?? { type: 'problem', problem: 'broker.template.none' })
      },
      onError: (message) => notify('error', reasonWords(message)),
    },
  )
  return (
    <span className="flex items-center gap-1.5">
      <Button
        variant="ghost"
        size="sm"
        data-testid="broker-use-latest"
        className="h-8 px-2 text-xs"
        disabled={load.busy || !props.adminReads}
        onClick={() => void load.run(false)}
      >
        <History className="mr-1.5 h-3.5 w-3.5" />{t('broker.template.use')}
      </Button>
      {/* It reads the newest message by position, an admin read. */}
      <Hint>{props.adminReads ? t('broker.template.help') : t('broker.noAdmin.latest')}</Hint>
      {askFirst && <OpenConfirm onConfirm={() => void load.run(true)} />}
    </span>
  )
}
