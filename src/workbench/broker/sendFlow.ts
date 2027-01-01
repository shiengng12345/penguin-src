// One send, from the press to the server's last word, without a page. The page and the
// animation both read this state, so they cannot disagree; it moves only on what the
// server or the network said, so an arrival on screen is always a real ACK.
import type {
  BrokerSendAnswer, BrokerSendInput, BrokerSendRow, BrokerSendRowAnswer, BrokerViolation,
} from './brokerApi'

/** `ALREADY_SENDING`: an earlier press under this key is still going, so this one sent nothing, and the message may
 *  yet arrive: never a refusal. */
export type SendStatus =
  | 'idle' | 'sending' | 'ACKED' | 'REPLAYED' | 'UNKNOWN' | 'NOT_SENT' | 'REFUSED' | 'NO_ANSWER' | 'POSSIBLE_DUPLICATE'
  | 'ALREADY_SENDING'

export interface SendFlow {
  idempotencyKey: string
  /** What is running for this target. One thing at a time: a press, a close or a repeat waits for it. */
  busy: 'sending' | 'resolving' | null
  answer: BrokerSendAnswer | null
  /** What that answer was about, as sent: going on after a warning repeats this, not a later edit. */
  request: BrokerSendInput | null
  /** A person's decision on an UNKNOWN, by ledger row. */
  decided: Readonly<Record<string, BrokerSendRow>>
  /** No answer it can use: we do not know what happened. */
  failure: string | null
  /** A refusal that leaves the open UNKNOWN panel where it is. */
  note: Refusal | null
  /** Why the last decision did not go through, and on which row. */
  decisionProblem: { ledgerId: string; refusal: Refusal } | null
  /** How many of this target's sends and decisions have settled: what is read of the topic may be out of date. */
  settled: number
  /** The finding of Penguin's check a person last clicked: its field takes the caret (`n` counts the clicks). */
  picked?: CheckPick | null
}

export interface CheckPick { where: NonNullable<BrokerViolation['where']>; path: string; found?: string; n: number }

/** Why not, as an answer says it; `admin_detail` is what it names about an address, for an Admin only. */
export type Refusal = Pick<BrokerSendAnswer, 'reason' | 'code' | 'admin_detail'>

export type SendEvent =
  /** `key`: the one this press goes under; a go-on past a check resends its refused request's own key. */
  | { type: 'send_started'; key?: string }
  | { type: 'answered'; answer: BrokerSendAnswer; request: BrokerSendInput | null; nextKey: string }
  | { type: 'no_answer'; message: string }
  /** The server was too busy to check it, so nothing left. Pressing again is safe under the same key. */
  | { type: 'validation_busy'; message: string }
  | { type: 'resolve_started'; ledgerId: string }
  | { type: 'decision_failed'; ledgerId: string; refusal: Refusal }
  | { type: 'decided'; row: BrokerSendRow; nextKey: string }
  | { type: 'new_key'; nextKey: string }
  /** A row of the check's findings was clicked: nothing is sent, the field takes the caret. */
  | { type: 'check_picked'; where: CheckPick['where']; path: string; found?: string }

export const refusalOf = ({ admin_detail, code, reason }: Refusal): Refusal =>
  ({ reason, code, ...(admin_detail ? { admin_detail } : {}) })

export const startSendFlow = (idempotencyKey: string): SendFlow => ({
  idempotencyKey,
  busy: null,
  answer: null,
  request: null,
  decided: {},
  failure: null,
  note: null,
  decisionProblem: null,
  settled: 0,
})

// Not Penguin's check refusals (SEND_CHECK_*): they sent nothing and claimed no key, so a corrected message takes a new one.
const KEPT_KEY_CODES = new Set([
  'OUTCOME_UNKNOWN',
  'OUTCOME_CHANGED',
  'ALREADY_SENDING',
  'KEY_CONTENT_CONFLICT',
  'POSSIBLE_DUPLICATE',
  'TOPIC_MISSING',
  'TOPIC_NOT_CHECKED',
])

/**
 * After a definite answer the next message takes a new key. An UNKNOWN keeps its
 * key, as a lost answer does: pressing Send again then cannot send a second copy,
 * the server answers with the first one's state, and that answer keeps it too.
 * The key kept is the one the press went under (`send_started`): a go-on past a check
 * resends its refused request's own key while the target has already moved on to a new one.
 */
export const keepsKey = (answer: Pick<BrokerSendAnswer, 'outcome' | 'code'>): boolean =>
  answer.outcome === 'UNKNOWN' || (answer.code !== null && KEPT_KEY_CODES.has(answer.code))

/** A schema that cannot say which field answers with this instead of a path; its `reason` says so in words. */
export const namedViolations = (violations: BrokerViolation[]): BrokerViolation[] =>
  violations.filter(({ keyword }) => keyword !== 'not_listed')

/** The rows of an answer: each version's, or the one row a send to one version is. */
export const sentRows = (answer: BrokerSendAnswer): BrokerSendRowAnswer[] => answer.rows.length > 0 ? answer.rows : [{
  event_version: '',
  topic: answer.topic ?? '',
  outcome: answer.outcome,
  ledger_id: answer.ledger_id,
  receipt: answer.receipt,
  code: answer.code,
  reason: answer.reason,
  ...(answer.admin_detail ? { admin_detail: answer.admin_detail } : {}),
}]

export const sendRows = (flow: SendFlow): BrokerSendRowAnswer[] => flow.answer === null ? [] : sentRows(flow.answer)

type Decided = SendFlow['decided']

const isOpen = (row: BrokerSendRowAnswer, decided: Decided): boolean =>
  row.outcome === 'UNKNOWN' && (row.ledger_id === null || decided[row.ledger_id] === undefined)

export const isUndecided = (flow: SendFlow): boolean =>
  flow.answer !== null && sentRows(flow.answer).some((row) => isOpen(row, flow.decided))

/** Best first, as the server orders a send's rows. An UNKNOWN nobody has decided goes before one decided. */
const OUTCOME_ORDER: Array<BrokerSendAnswer['outcome']> = ['ACKED', 'REPLAYED', 'NOT_SENT', 'REFUSED', 'UNKNOWN']

function worstRow(rows: BrokerSendRowAnswer[], decided: Decided): BrokerSendRowAnswer {
  const weight = (row: BrokerSendRowAnswer): number =>
    OUTCOME_ORDER.indexOf(row.outcome) + (isOpen(row, decided) ? 1 : 0)
  return rows.reduce((worst, row) => weight(row) > weight(worst) ? row : worst)
}

/** The answer with its top saying what its worst row says now. */
function speakingForWorst(answer: BrokerSendAnswer, rows: BrokerSendRowAnswer[], decided: Decided): BrokerSendAnswer {
  const { admin_detail: _gone, ...rest } = answer
  const { admin_detail: detail, code, ledger_id: ledgerId, outcome, reason, receipt, topic } = worstRow(rows, decided)
  return {
    ...rest,
    rows,
    outcome,
    ledger_id: ledgerId,
    receipt,
    code,
    reason,
    topic,
    ...(detail ? { admin_detail: detail } : {}),
  }
}

const withDecided = (answer: BrokerSendAnswer | null, decided: Decided): BrokerSendAnswer | null =>
  answer === null || answer.rows.length === 0 ? answer : speakingForWorst(answer, answer.rows, decided)

/**
 * Asks first only for what is on screen now. The server refuses the same bytes under a
 * new key wherever they came from (POSSIBLE_DUPLICATE), so a lost answer needs nothing here.
 */
export const asksBeforeNewKey = (flow: SendFlow): boolean =>
  isUndecided(flow) || flow.answer?.code === 'ALREADY_SENDING' || flow.answer?.code === 'OUTCOME_UNKNOWN'

/**
 * The message on screen is still the one this answer refused (body, key and properties). A go-on past Penguin's check
 * resends the refused request, never a later edit, so it is offered only then. `null`: nothing that would send.
 */
export const stillRefused = (flow: SendFlow, onScreen: BrokerSendInput | null): boolean =>
  flow.request !== null && onScreen !== null && onScreen.body === flow.request.body && onScreen.key === flow.request.key
  && JSON.stringify(onScreen.properties) === JSON.stringify(flow.request.properties)

/** Penguin's check findings while the message on screen is still the one it refused: an edit takes them off. */
export const findingsOnScreen = (flow: SendFlow, onScreen: BrokerSendInput | null): BrokerViolation[] =>
  flow.answer !== null && stillRefused(flow, onScreen) ? namedViolations(flow.answer.violations).filter((one) => one.level !== undefined) : []

/** The server would not send to a topic it cannot find until a person has said so. */
export const asksAboutTopic = (flow: SendFlow): boolean =>
  flow.answer?.code === 'TOPIC_MISSING' || flow.answer?.code === 'TOPIC_NOT_CHECKED'

export function sendFlowReducer(flow: SendFlow, event: SendEvent): SendFlow {
  switch (event.type) {
    // While it is under way the target's key is the one in flight: what keeps a key after it keeps that one.
    case 'send_started': return { ...flow, busy: 'sending', note: null, idempotencyKey: event.key ?? flow.idempotencyKey }
    case 'answered':
      // Pressed again on an UNKNOWN: its panel and its decision stay on screen.
      if (isUndecided(flow) && event.answer.code === 'OUTCOME_UNKNOWN') {
        return { ...flow, busy: null, note: refusalOf(event.answer) }
      }
      return {
        ...flow, busy: null, answer: event.answer, request: event.request, decided: {}, failure: null,
        idempotencyKey: keepsKey(event.answer) ? flow.idempotencyKey : event.nextKey,
      }
    // No answer means we do not know: the key stays, so sending again cannot send twice.
    case 'no_answer': return { ...flow, busy: null, answer: null, request: null, decided: {}, failure: event.message }
    // This press sent nothing, so whatever an earlier one was told, a receipt above all, stays on screen.
    case 'validation_busy': return { ...flow, busy: null, note: { reason: event.message, code: 'VALIDATION_BUSY' } }
    case 'resolve_started': return { ...flow, busy: 'resolving', decisionProblem: null }
    case 'decision_failed': return {
      ...flow,
      busy: null,
      decisionProblem: { ledgerId: event.ledgerId, refusal: event.refusal },
    }
    case 'decided': {
      const decided = { ...flow.decided, [event.row.id]: event.row }
      const answer = withDecided(flow.answer, decided)
      const settled = answer === null || !isUndecided({ ...flow, answer, decided })
      return { ...flow, busy: null, answer, decided, idempotencyKey: settled ? event.nextKey : flow.idempotencyKey }
    }
    case 'new_key': return { ...flow, idempotencyKey: event.nextKey }
    case 'check_picked': return {
      ...flow,
      picked: { where: event.where, path: event.path, ...(event.found === undefined ? {} : { found: event.found }), n: (flow.picked?.n ?? 0) + 1 },
    }
  }
}

export function sendStatus(flow: SendFlow): SendStatus {
  if (flow.busy === 'sending') return 'sending'
  if (flow.failure !== null) return 'NO_ANSWER'
  if (flow.answer === null) return 'idle'
  return flow.answer.code === 'POSSIBLE_DUPLICATE' ? 'POSSIBLE_DUPLICATE' : answerStatus(flow.answer)
}

/** What one answer says happened. A press under a key whose earlier send is unknown or still going sent nothing, but
 *  that send may be in the topic: unknown, or already sending, never refused. */
export function answerStatus(answer: Pick<BrokerSendAnswer, 'outcome' | 'code'>): Exclude<SendStatus, 'idle' | 'sending' | 'NO_ANSWER' | 'POSSIBLE_DUPLICATE'> {
  if (answer.code === 'OUTCOME_UNKNOWN') return 'UNKNOWN'
  return answer.code === 'ALREADY_SENDING' ? 'ALREADY_SENDING' : answer.outcome
}

export interface SendFlight {
  /** Where the dot rests. The middle is not progress: it only says the answer has not come. */
  place: 'start' | 'middle' | 'end'
  ending: 'none' | 'arrived' | 'unknown' | 'no_answer' | 'not_sent' | 'refused' | 'already_sending'
}

const FLIGHTS: Record<SendStatus, SendFlight> = {
  idle: { place: 'start', ending: 'none' },
  sending: { place: 'middle', ending: 'none' },
  ACKED: { place: 'end', ending: 'arrived' },
  REPLAYED: { place: 'end', ending: 'arrived' },
  UNKNOWN: { place: 'middle', ending: 'unknown' },
  NO_ANSWER: { place: 'middle', ending: 'no_answer' },
  NOT_SENT: { place: 'start', ending: 'not_sent' },
  REFUSED: { place: 'start', ending: 'refused' },
  POSSIBLE_DUPLICATE: { place: 'start', ending: 'refused' },
  ALREADY_SENDING: { place: 'middle', ending: 'already_sending' },
}

/** What the animation shows for a status. Only an ACK, new or replayed, ever reaches the end. */
export const sendFlight = (status: SendStatus): SendFlight => FLIGHTS[status]
