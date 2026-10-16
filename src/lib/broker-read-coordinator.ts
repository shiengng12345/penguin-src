import { withBrokerPollingSlot } from "./broker-polling";

export interface BrokerReadLease { eligible(): boolean; }
export class BrokerReadSupersededError extends Error {
  constructor() { super("Broker read owner is no longer eligible"); this.name = "BrokerReadSupersededError"; }
}
export interface BrokerReadIdentity {
  connectionId: string;
  configVersion?: number;
  environmentFingerprint?: string | null;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
/** Command + exact identity + complete DTO + explicit force/refresh semantics. */
export function brokerReadKey(command: string, identity: BrokerReadIdentity, request: unknown = {}): string {
  return JSON.stringify([command, identity.connectionId, identity.configVersion ?? null, identity.environmentFingerprint ?? null, canonical(request)]);
}

interface PendingRead { owners: Set<BrokerReadLease>; promise: Promise<unknown>; }
const pending = new Map<string, PendingRead>();
const alwaysEligible: BrokerReadLease = { eligible: () => true };

/** Only concurrent reads share a scheduler slot. Every owner checks its own
 * eligibility before scheduling, when the slot is granted and after IPC.
 * Logical supersession does not abort a native request already in flight. */
export function withBrokerRead<T>(key: string, read: () => Promise<T>, lease: BrokerReadLease = alwaysEligible): Promise<T> {
  if (!lease.eligible()) return Promise.reject(new BrokerReadSupersededError());
  // Each invocation has a distinct registration, even when a caller reuses a lease.
  const owner: BrokerReadLease = { eligible: () => lease.eligible() };
  let entry = pending.get(key);
  // An orphaned in-flight native read is not a fresh owner's observation.
  // It still releases its own scheduler slot when it settles; only retire
  // its dedup registration so an explicit new owner can read afresh.
  if (entry && ![...entry.owners].some((item) => item.eligible())) {
    pending.delete(key); entry = undefined;
  }
  if (!entry) {
    const owners = new Set<BrokerReadLease>([owner]);
    const fresh: PendingRead = { owners, promise: Promise.resolve() };
    pending.set(key, fresh);
    fresh.promise = withBrokerPollingSlot(() => {
      if (![...owners].some((item) => item.eligible())) throw new BrokerReadSupersededError();
      return read();
    }).finally(() => { if (pending.get(key) === fresh) pending.delete(key); });
    entry = fresh;
  } else {
    entry.owners.add(owner);
  }
  const owned = entry;
  return owned.promise.then(
    (value) => { if (!owner.eligible()) throw new BrokerReadSupersededError(); return value as T; },
    (error: unknown) => { if (!owner.eligible()) throw new BrokerReadSupersededError(); throw error; },
  ).finally(() => owned.owners.delete(owner));
}
