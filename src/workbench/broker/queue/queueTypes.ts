// The queue view's wire shapes: `broker_queue_snapshot` (src-tauri/src/broker/queue.rs), field for field.
// A cumulative counter (`msgInCounter`) rides as decimal text: it can pass 2^53.

export interface QueuePosition { ledgerId: number; entryId: number }

export interface QueueSubscription {
  name: string
  subType: string | null
  msgBacklog: number | null
  msgRateOut: number | null
  consumers: number | null
  /** The newest acknowledgement any attached consumer made (epoch ms; 0 = none of them ever acknowledged); null when
   *  Pulsar did not say. Absent from builds before it was carried. */
  lastAckedAt?: number | null
}

/** A cursor that is nobody's subscription (a Reader's temporary one, or Pulsar's compactor): listed, never judged. */
export interface QueueOther { name: string; kind: 'reader' | 'compaction' }

export interface QueueCursor { subscription: string; markDeletePosition: QueuePosition; readPosition: QueuePosition }

export interface QueuePartition {
  index: number
  name: string
  msgRateIn: number | null
  msgRateOut: number | null
  msgInCounter: string | null
  /** Entries the partition took since the broker opened it, read with the cursors: the unit `msgBacklog` counts (a
   *  producer's batch is one entry; `msgInCounter` counts its messages). Absent from builds before it was carried. */
  entriesAddedCounter?: string | null
  /** The topic's own subscriptions (`msgRateOut` above adds up theirs). */
  subscriptions: QueueSubscription[]
  others?: QueueOther[]
  cursors: QueueCursor[] | null
  lastConfirmedEntry: QueuePosition | null
}

/** read / delivered are proven; passed (the acknowledged cursor is past it, but nothing Penguin's own reads saw shows an
 *  acknowledgement moved it: a skip, a clear, a reset, an expiry, a subscription that began later, or no read of
 *  Penguin's that saw the cursor behind it), waiting and unknown are not. Read and passed are final. */
export type ProgressState = 'read' | 'passed' | 'delivered' | 'waiting' | 'unknown'

export interface SubscriptionProgress { subscription: string; state: ProgressState; proven: boolean; aheadEstimate: number | null }

export interface MessageProgress { messageId: string; partition: number | null; position: QueuePosition | null; subscriptions: SubscriptionProgress[] }

export interface QueueSnapshot {
  fullName: string
  partitioned: boolean
  partitionCount: number | null
  metricsAreLowerBounds: boolean
  partitions: QueuePartition[]
  cursors: 'notRequested' | 'read' | 'failed'
  cursorError: string | null
  progress: MessageProgress[]
  observedAt: string
  statsElapsedMs: number
}

/** A sent message the view follows: the receipt's id and the partition the send answered. Whether it was read is proven
 *  from Penguin's own reads of the cursors (Rust keeps them); nothing the page passes counts. */
export interface FollowedMessage { messageId: string; partition: number | null }
