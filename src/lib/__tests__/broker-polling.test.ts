import { describe, expect, it, afterEach } from "vitest";
import {
  MAX_BROKER_POLLING_SLOTS,
  pollingDelayMs,
  pollingDirective,
  resetBrokerPollingBudgetForTests,
  withBrokerPollingSlot,
} from "../broker-polling";

afterEach(() => {
  resetBrokerPollingBudgetForTests();
});

describe("broker polling budget", () => {
  it("queues the fifth concurrent read behind the four-slot budget", async () => {
    const releases: Array<() => void> = [];
    const started: number[] = [];
    const reads = Array.from({ length: MAX_BROKER_POLLING_SLOTS + 1 }, (_, index) =>
      withBrokerPollingSlot(
        () => new Promise<number>((resolve) => {
          started.push(index);
          releases.push(() => resolve(index));
        }),
      ));

    expect(started).toEqual([0, 1, 2, 3]);
    releases[0]();
    await reads[0];
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2, 3, 4]);

    for (const release of releases.slice(1)) release();
    await expect(Promise.all(reads)).resolves.toEqual([0, 1, 2, 3, 4]);
  });

  it("ignores releases from reads that were in flight before a test reset", async () => {
    const staleReleases: Array<() => void> = [];
    const staleReads = Array.from({ length: MAX_BROKER_POLLING_SLOTS }, (_, index) =>
      withBrokerPollingSlot(
        () => new Promise<number>((resolve) => {
          staleReleases.push(() => resolve(index));
        }),
      ),
    );
    const staleQueued = withBrokerPollingSlot(() => Promise.resolve(99));

    resetBrokerPollingBudgetForTests();
    await expect(staleQueued).rejects.toThrow(/reset/i);

    const freshReleases: Array<() => void> = [];
    const freshStarted: number[] = [];
    const freshReads = Array.from({ length: MAX_BROKER_POLLING_SLOTS + 1 }, (_, index) =>
      withBrokerPollingSlot(
        () => new Promise<number>((resolve) => {
          freshStarted.push(index);
          freshReleases.push(() => resolve(index));
        }),
      ),
    );
    expect(freshStarted).toEqual([0, 1, 2, 3]);

    staleReleases.forEach((release) => release());
    // Late releases from the retired generation must not create capacity in
    // the fresh generation; the fifth read remains queued until a fresh read
    // itself releases a slot.
    expect(freshStarted).toEqual([0, 1, 2, 3]);
    freshReleases.slice(0, MAX_BROKER_POLLING_SLOTS).forEach((release) => release());
    await Promise.all(freshReads.slice(0, MAX_BROKER_POLLING_SLOTS));
    expect(freshStarted).toEqual([0, 1, 2, 3, 4]);
    freshReleases.slice(MAX_BROKER_POLLING_SLOTS).forEach((release) => release());
    await Promise.all(staleReads);
    await Promise.all(freshReads);

    const afterResetStarted: number[] = [];
    const afterResetReleases: Array<() => void> = [];
    const afterResetReads = Array.from({ length: MAX_BROKER_POLLING_SLOTS + 1 }, (_, index) =>
      withBrokerPollingSlot(
        () => new Promise<number>((resolve) => {
          afterResetStarted.push(index);
          afterResetReleases.push(() => resolve(index));
        }),
      ),
    );
    expect(afterResetStarted).toEqual([0, 1, 2, 3]);
    afterResetReleases.slice(0, MAX_BROKER_POLLING_SLOTS).forEach((release) => release());
    await Promise.all(afterResetReads.slice(0, MAX_BROKER_POLLING_SLOTS));
    afterResetReleases.slice(MAX_BROKER_POLLING_SLOTS).forEach((release) => release());
    await expect(Promise.all(afterResetReads)).resolves.toEqual([0, 1, 2, 3, 4]);
  });

  it("stops auth failures and backs off retryable source failures", () => {
    expect(pollingDirective("AUTHENTICATION_FAILED")).toBe("stop");
    expect(pollingDirective("FORBIDDEN")).toBe("stop");
    expect(pollingDirective("RATE_LIMITED")).toBe("backoff");
    expect(pollingDirective("SOURCE_UNAVAILABLE")).toBe("backoff");
    expect(pollingDirective("MALFORMED_RESPONSE")).toBe("continue");
    expect(pollingDelayMs(10_000, 0, () => 0)).toBe(10_000);
    expect(pollingDelayMs(10_000, 1, () => 0)).toBe(20_000);
    expect(pollingDelayMs(10_000, 1, () => 1)).toBe(24_000);
    expect(pollingDelayMs(60_000, 5, () => 1)).toBe(5 * 60_000);
  });
});
