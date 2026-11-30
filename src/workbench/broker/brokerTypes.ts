// The Broker's wire shapes: what the pages read and what Penguin's Broker commands
// (src-tauri/src/broker) answer, as the adapter (brokerApi.ts) hands them over.
// Field names stay as the pages read them (snake_case).

export type BrokerAdminDetail = {
  list: 'brokers' | 'origins' | null
  host: Release0NullableString
  words: string
}

/** The id a send carries, as it actually went out, and who filled it. */
export type BrokerIdentity = {
  'x-penguin-id': string
  source: {
    'x-penguin-id': 'user' | 'auto'
  }
}

export type BrokerJsonObject = { [key: string]: Release0JsonValue }

export type BrokerKeyValue = {
  key: string
  value: string
}

export type BrokerLiveClosing = {
  reason: 'DURATION_REACHED' | 'CONNECTION_CHANGED' | 'SERVER_CLOSING' | 'READER_ENDED' | 'SLOW_CLIENT'
  class: string | null
  message: string | null
  admin_detail: BrokerAdminDetail | null
}

export type BrokerLiveGap = {
  reason: 'QUEUE_FULL' | 'RECONNECTED'
  topic: string | null
  dropped: number
  class: string | null
}

export type BrokerLiveMessage = {
  topic: string
  ledger_id: number
  entry_id: number
  batch_index: number | null
  publish_time_ms: number
  producer_name: string | null
  key: string | null
  properties: Array<{
    key: string
    value: string
  }>
  size: number
  body: {
    kind: 'json' | 'text' | 'opaque' | 'withheld' | 'too_large'
    value?: Release0JsonValue
    text?: string
  }
  limit: BrokerJsonObject | null
}

export type BrokerLiveOpened = {
  request_id: Release0Uuid
  operation_id: 'broker.topic.live'
  bodies: boolean
  ends_at_ms: number
  messages_per_second: number
}

export type BrokerLiveSkipped = {
  topic: string
  reason: 'DECOMPRESSED_TOO_LARGE' | 'BATCH_TOO_LARGE' | 'CORRUPT' | 'UNKNOWN_CODEC' | 'DECODER_FAILED'
  limit: number | null
}

export type BrokerLiveStats = {
  received: number
  sent: number
  dropped: number
  skipped: number
  gaps: number
  bytes_sent: number
  queued: number
  received_per_second: number
  sent_per_second: number
}

export type BrokerMaskRule = {
  exact: string
} | {
  contains: string
}

export type BrokerPosition = {
  ledger_id: number
  entry_id: number | null
}

export type BrokerResolveRequest = {
  resolution: 'CONFIRMED_SENT' | 'ABANDONED'
}

export type BrokerSearchEnd = {
  reason: 'SEARCH_COMPLETED' | 'MATCHES_CAPPED' | 'BYTES_CAPPED' | 'DURATION_REACHED' | 'CONNECTION_CHANGED' | 'SERVER_CLOSING' | 'READER_ENDED' | 'CLIENT_CLOSED' | 'SLOW_CLIENT'
  from_ms: number
  to_ms: number
  found: number
  read: number
  not_scanned: number
  bytes_read: number
  finding: BrokerSearchFinding
  partitions: BrokerSearchScan[]
  not_found_words: string | null
}

export type BrokerSearchEvidence = {
  topic: string
  ledger_id: number
  entry_id: number
  batch_index: number | null
  basis: 'PROPERTY_EXACT' | 'KEY_EXACT' | 'BODY_CONTAINS' | 'JSON_LEAF_EXACT' | 'SAME_TRACE'
  property: string | null
  size: number
}

export type BrokerSearchFinding = 'NOT_PROVEN' | 'READ_PARTIAL' | 'READ_ALL_SCANNED'

export type BrokerSearchFound = {
  evidence: BrokerSearchEvidence[]
  message: BrokerLiveMessage
}

export type BrokerSearchKind = 'BUSINESS_ID' | 'REQUEST_ID' | 'TRACEPARENT'

export type BrokerSearchProgress = {
  read: number
  not_scanned: number
  bytes_read: number
  partitions: BrokerSearchProgressPartition[]
}

export type BrokerSearchProgressPartition = {
  topic: string
  read: number
  last_read: BrokerPosition | null
}

export type BrokerSearchRequest = {
  connection_id: Release0Uuid
  topics: string[]
  from_ms: number
  to_ms: number
  kind: BrokerSearchKind
  value: string
}

export type BrokerSearchScan = {
  topic: string
  start: BrokerPosition | null
  end: BrokerPosition | null
  first_read: BrokerPosition | null
  last_read: BrokerPosition | null
  first_publish_ms: number | null
  last_publish_ms: number | null
  read: number
  not_scanned: number
  outside_window: number
  stop: BrokerSearchStop
  read_proven: boolean
}

export type BrokerSearchStop = 'REACHED_END' | 'NOTHING_IN_WINDOW' | 'POSITION_UNKNOWN' | 'NOT_OPENED' | 'GAP' | 'STOPPED'

export type BrokerSendAnswer = {
  outcome: 'ACKED' | 'REPLAYED' | 'NOT_SENT' | 'UNKNOWN' | 'REFUSED'
  ledger_id: Release0NullableUuid
  receipt: BrokerJsonObject | null
  code: Release0NullableString
  reason: Release0NullableString
  admin_detail?: BrokerAdminDetail
  topic: Release0NullableString
  identity: BrokerIdentity | null
  event_id: Release0NullableUuid
  traceparent: Release0NullableString
  violations: BrokerViolation[]
  rows: BrokerSendRowAnswer[]
  /** What Penguin's check found, on a refusal it made: its `ackDigest` is what the owner's go-on names. */
  check?: SendCheckWire | null
}

/** Where a finding is (send_check.rs `Location`): a body pointer (RFC 6901), the message key, or a property. */
export type SendCheckLocation = { in: 'body'; pointer: string } | { in: 'key' } | { in: 'property'; name: string }

/** One thing Penguin's check found before a send (send_check.rs `Finding`): `found` is never a masked value. */
export type SendCheckFinding = {
  rule: string
  at: SendCheckLocation
  found?: string
  foundClass?: string
  expected?: string
  evidence?: { samples: number; agreeing: number; partitions: number[]; from: string; to: string }
}

/** Penguin's check of the bytes a send would carry (send_check.rs `SendCheck`, spec §1.7). */
export type SendCheckWire = {
  blocking?: SendCheckFinding[]
  warnings?: SendCheckFinding[]
  notes?: string[]
  contract?: { bindingDigest: string; pointer: string; connectionId?: string }
  learned?: { samples: number; learnedAt: number }
  ackDigest?: string
  more?: number
}

export type BrokerSendList = {
  items: BrokerSendRow[]
  next_after: Release0NullableUuid
}

export type BrokerSendRequest = {
  connection_id: Release0Uuid
  idempotency_key: string
  topic?: string
  content_type?: 'json' | 'text'
  body?: string
  event_name?: string
  event_version?: string
  payload?: BrokerJsonObject
  source_service?: string
  key?: Release0NullableString
  declared_schema?: {
    kind: 'JSON' | 'AVRO' | 'STRING'
    definition: string
  }
  allow_duplicate?: boolean
  allow_new_topic?: boolean
  /** The owner's go-on past Penguin's check: the `ackDigest` of the check this exact message was refused with. */
  owner_ack?: string
  properties?: Array<{
    key: string
    value: string
  }>
}

export type BrokerSendRow = {
  id: Release0Uuid
  idempotency_key: string
  state: 'NOT_SENT' | 'VOIDED' | 'SENDING' | 'UNKNOWN' | 'ACKED'
  fence_epoch: number
  void_token: Release0NullableInt64
  content_digest_hex: Release0NullableString
  connection_id: Release0NullableUuid
  connection_version: Release0NullableInt64
  token_purpose: Release0NullableString
  token_version: Release0NullableInt64
  topic: Release0NullableString
  size_bytes: Release0NullableInt64
  has_pending_bytes: boolean
  receipt: BrokerJsonObject | null
  safe_error: Release0NullableString
  admin_detail?: BrokerAdminDetail
  duplicate_digest_hex: Release0NullableString
  identity: BrokerIdentity | null
  event_name: Release0NullableString
  event_version: Release0NullableString
  event_id: Release0NullableUuid
  traceparent: Release0NullableString
  compat_group: Release0NullableUuid
  resolution: 'CONFIRMED_SENT' | 'ABANDONED' | null
  created_at_ms: number
  updated_at_ms: number
  /** False on a row from before Penguin kept a one-partition topic's partition: its null partition is "not recorded". */
  partition_recorded?: boolean
}

/** 讯息去向 (src-tauri/src/broker/journey.rs `Journey`), the same answer the MCP tool `broker_send_journey` gives. */
export type JourneyState = 'verified' | 'unconfirmed' | 'notApplicable'
export type JourneyStep = {
  step: 'check' | 'brokerAck' | 'subscriptions' | 'deadLetter'
  state: JourneyState
  reason: string
  source: string
  at?: number
  atText?: string
  facts?: Record<string, unknown>
  parts?: Array<{ name: string; state: JourneyState; reason: string; aheadEstimate?: number }>
}
export type SendJourney = {
  requestId: string
  connectionId: string
  topic: string
  state: string
  resolution: string | null
  messageId: string | null
  partition: number | null
  partitionRecorded: boolean
  steps: JourneyStep[]
  deadLetterTopics: string[]
  actions: Array<'verify' | 'findInDeadLetter' | 'openDeadLetter'>
  readAt: number
  readAtText: string | null
  elapsedMs: number
  note: string
}

export type BrokerSendRowAnswer = {
  event_version: string
  topic: string
  outcome: 'ACKED' | 'REPLAYED' | 'NOT_SENT' | 'UNKNOWN' | 'REFUSED'
  ledger_id: Release0NullableUuid
  receipt: BrokerJsonObject | null
  code: Release0NullableString
  reason: Release0NullableString
  admin_detail?: BrokerAdminDetail
}

export type BrokerSupport = {
  support: 'supported' | 'unsupported'
  value?: Release0JsonValue
}

export type BrokerTokenPurpose = 'send' | 'read'

export type BrokerTopicState = {
  protocol: 'pulsar' | 'kafka'
  observed_at_unix_ms: number
  partitions: string[]
  partitions_total: number
  summary: {
    messages_in_total: BrokerSupport
    backlog_messages: BrokerSupport
    producers: BrokerSupport
    subscriptions: BrokerSupport
    consumer_group_lag: BrokerSupport
  }
  native: { [key: string]: Release0JsonValue }
}

export type BrokerViewAnswer = {
  limited: true
  notice: string
  result: 'ENTRY' | 'EXPAND_BY_PARTITION' | 'NO_SUCH_SUBSCRIPTION' | 'NOT_FOUND' | 'UNSUPPORTED'
  entry: {
    entry_id: Release0NullableString
    publish_time: Release0NullableString
    producer_name: Release0NullableString
    properties: BrokerKeyValue[]
    limits: BrokerJsonObject[]
    messages: Array<{
      index: number
      key: Release0NullableString
      properties: BrokerKeyValue[]
      size: number
      sha256: string
      body: {
        kind: 'json' | 'opaque' | 'absent'
        value?: Release0JsonValue
        text?: string
        size?: number
        hex?: Release0NullableString
        withheld?: boolean
      }
    }>
  } | null
  partitions: string[]
  partitions_total: Release0NullableInt64
  subscription: Release0NullableString
  reason: Release0NullableString
}

export type BrokerViewRequest = {
  connection_id: Release0Uuid
  topic: string
  read: {
    kind: 'examine'
    from: 'earliest' | 'latest'
    position: number
  } | {
    kind: 'ledger_entry'
    ledger_id: number
    entry_id: number
  } | {
    kind: 'peek'
    subscription: string
    position: number
  }
  reveal_opaque?: boolean
}

export type BrokerViolation = {
  event_version?: string
  /** A pointer into the body; for a check finding `where` names the key (empty path) or a property (its name). */
  path: string
  keyword: string
  /** Penguin's check: a block or a warning, where it is, the text it found and what a contract expects. */
  level?: 'block' | 'warn'
  where?: SendCheckLocation['in']
  found?: string
  expected?: string
}

export type Release0JsonValue = string | number | boolean | null | Release0JsonValue[] | { [key: string]: Release0JsonValue }

export type Release0NullableInt64 = number | null

export type Release0NullableString = string | null

export type Release0NullableUuid = string | null

export type Release0Uuid = string
