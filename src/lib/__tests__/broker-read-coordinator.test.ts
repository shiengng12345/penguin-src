import { afterEach, describe, expect, it, vi } from "vitest";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "../broker-read-coordinator";
import { resetBrokerPollingBudgetForTests, withBrokerPollingSlot } from "../broker-polling";

afterEach(() => resetBrokerPollingBudgetForTests());
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };

describe("broker read ownership", () => {
  it("a new owner does not inherit an orphaned in-flight observation", async () => {
    const old = deferred<number>(); let eligible = true;
    const a = withBrokerRead("orphan", () => old.promise, { eligible: () => eligible });
    const rejected = expect(a).rejects.toBeInstanceOf(BrokerReadSupersededError);
    eligible = false;
    expect(await withBrokerRead("orphan", async () => 2)).toBe(2);
    old.resolve(1); await rejected;
  });
  it("shares only concurrent reads and releases resolved and rejected entries", async () => {
    const pending = deferred<number>();
    const read = vi.fn(() => pending.promise);
    const a = withBrokerRead("same", read);
    const b = withBrokerRead("same", read);
    pending.resolve(4);
    expect(await Promise.all([a, b])).toEqual([4, 4]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await withBrokerRead("same", async () => 8)).toBe(8);
    await expect(withBrokerRead("bad", async () => { throw new Error("denied"); })).rejects.toThrow("denied");
    expect(await withBrokerRead("bad", async () => 9)).toBe(9);
  });
  it("rejects closed A without discarding B's shared result", async () => {
    const pending = deferred<number>(); let aOpen = true;
    const read = vi.fn(() => pending.promise);
    const a = withBrokerRead("shared", read, { eligible: () => aOpen });
    const rejected = expect(a).rejects.toBeInstanceOf(BrokerReadSupersededError);
    const b = withBrokerRead("shared", read, { eligible: () => true });
    aOpen = false; pending.resolve(7);
    await rejected; expect(await b).toBe(7); expect(read).toHaveBeenCalledTimes(1);
  });
  it("never invokes queued IPC once all registered owners close", async () => {
    const held = Array.from({ length: 4 }, () => deferred<void>());
    const slots = held.map((item) => withBrokerPollingSlot(() => item.promise));
    let open = true; const read = vi.fn(async () => 1);
    const queued = withBrokerRead("queued", read, { eligible: () => open });
    const rejected = expect(queued).rejects.toBeInstanceOf(BrokerReadSupersededError);
    open = false; held.forEach((item) => item.resolve());
    await Promise.all(slots); await rejected; expect(read).not.toHaveBeenCalled();
  });
  it("retains eligible B when A closes before the slot is granted", async () => {
    const held = Array.from({ length: 4 }, () => deferred<void>());
    const slots = held.map((item) => withBrokerPollingSlot(() => item.promise));
    let aOpen = true; const read = vi.fn(async () => 3);
    const a = withBrokerRead("queued-shared", read, { eligible: () => aOpen });
    const rejected = expect(a).rejects.toBeInstanceOf(BrokerReadSupersededError);
    const b = withBrokerRead("queued-shared", read, { eligible: () => true });
    aOpen = false; held.forEach((item) => item.resolve());
    await Promise.all(slots); await rejected; expect(await b).toBe(3); expect(read).toHaveBeenCalledTimes(1);
  });
  it("keys every query and Observe option including force and revision", () => {
    const identity = { connectionId: "c", configVersion: 1, environmentFingerprint: "f" };
    const key = (request: object, revision = 1) => brokerReadKey("observe", { ...identity, configVersion: revision }, request);
    expect(key({ force: false })).not.toBe(key({ force: true }));
    expect(key({ schemaVersion: "1" })).not.toBe(key({ schemaVersion: "2" }));
    expect(key({ persistent: true })).not.toBe(key({ persistent: false }));
    expect(key({ offset: 0 })).not.toBe(key({ offset: 25 }));
    expect(key({})).not.toBe(key({}, 2));
    expect(key({ a: 1, b: 2 })).toBe(key({ b: 2, a: 1 }));
  });
});
