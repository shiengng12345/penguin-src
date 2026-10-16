import type { BrokerErrorCode } from "@penguin/broker-contracts";

/** Product §15.2's per-connection Admin concurrency ceiling. The webview
 * cannot see the Rust adapter's individual HTTP calls, so the shared slot is
 * held for each IPC read; this still prevents the three React polling surfaces
 * from issuing more than four concurrent broker commands. */
export const MAX_BROKER_POLLING_SLOTS = 4;

export const BROKER_POLLING_ACTIVITY_NOTICE =
  "Auto-refresh paused because the app is hidden or offline.";
export const BROKER_POLLING_AUTH_STOP_NOTICE =
  "Automatic broker refresh stopped after an authentication or authorization failure; refresh manually after fixing credentials.";

type PollingTask<T> = () => Promise<T>;

let activeSlots = 0;
let pollingGeneration = 0;
const waiting: Array<{
  run: () => void;
  reject: (reason: Error) => void;
}> = [];

function releaseSlot(generation: number): void {
  if (generation !== pollingGeneration) return;
  activeSlots = Math.max(0, activeSlots - 1);
  const next = waiting.shift();
  if (next) {
    activeSlots += 1;
    next.run();
  }
}

/** FIFO shared budget across Topic Detail, topology and topic-list reads. */
export function withBrokerPollingSlot<T>(task: PollingTask<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const generation = pollingGeneration;
    const start = () => {
      // Resolve a synchronous throw through the promise chain as well; a
      // malformed test seam or future adapter wrapper must not leak a global
      // polling slot forever.
      let result: Promise<T>;
      try {
        result = task();
      } catch (error) {
        reject(error);
        releaseSlot(generation);
        return;
      }
      void Promise.resolve(result).then(resolve, reject).finally(() => releaseSlot(generation));
    };
    if (activeSlots < MAX_BROKER_POLLING_SLOTS) {
      activeSlots += 1;
      start();
    } else {
      waiting.push({ run: start, reject });
    }
  });
}

export type PollingDirective = "continue" | "backoff" | "stop";

export function pollingDirective(code: BrokerErrorCode | undefined): PollingDirective {
  if (code === "AUTHENTICATION_FAILED" || code === "FORBIDDEN") return "stop";
  if (code === "RATE_LIMITED" || code === "SOURCE_UNAVAILABLE" || code === "TIMEOUT") return "backoff";
  return "continue";
}

/** Bounded exponential backoff with a small deterministic jitter input seam
 * for tests. Callers pass Math.random in production. */
export function pollingDelayMs(
  baseMs: number,
  attempt: number,
  random: () => number = Math.random,
): number {
  // The normal cadence is stable. Jitter is only needed once a retry has
  // entered exponential backoff; otherwise fake-clock tests and operators
  // get a predictable refresh interval.
  if (attempt <= 0) return baseMs;
  const exponent = Math.min(Math.max(attempt, 0), 5);
  const exponential = Math.min(baseMs * (2 ** exponent), 5 * 60_000);
  const jitter = Math.floor(exponential * 0.2 * Math.max(0, Math.min(1, random())));
  return Math.min(exponential + jitter, 5 * 60_000);
}

/**
 * Test-only cleanup for isolated jsdom suites; production never calls it.
 * Reset deliberately retires the generation without waiting for old in-flight
 * promises, so their late releases cannot affect the new test budget. This is
 * test isolation, not a runtime cancellation or a cross-generation capacity
 * guarantee; callers must never use it as a production resource reset.
 */
export function resetBrokerPollingBudgetForTests(): void {
  pollingGeneration += 1;
  const resetError = new Error("broker polling budget reset");
  for (const queued of waiting) queued.reject(resetError);
  activeSlots = 0;
  waiting.length = 0;
}
