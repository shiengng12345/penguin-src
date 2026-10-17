import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import {
  CONSOLE_WORKSPACE_KEY, DEFAULT_AGE_THRESHOLD_MS, DEFAULT_TOPICS_FILTERS, MAX_CONSOLE_TABS, ageThresholdFor,
  createWorkspaceWriter, emptyConsoleWorkspace, parseConsoleWorkspace, reconcileConsoleWorkspace, scopeFor, serializeConsoleWorkspace,
  topicIdentityKey, withScope,
} from "../workspace-state";

const ref = (shortName: string, connectionId = "c1"): BrokerTopicRef => ({
  connectionId, configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`,
  tenant: "public", namespace: "p1", shortName, persistent: true,
});

describe("console workspace metadata v2", () => {
  it("uses the registered persistence key", () => {
    expect(CONSOLE_WORKSPACE_KEY).toBe("broker.console.v2");
    expect(APP_VALUE_KEYS.brokerConsoleWorkspace).toBe("broker.console.v2");
  });

  it("keeps whitelisted fields and drops unknown ones", () => {
    const metadata = { ...emptyConsoleWorkspace(), destination: "subscriptions" as const, density: "comfortable" as const, tabs: [{ target: ref("orders"), tab: "config" as const, scrollTop: 40 }], extra: "dropped" };
    const parsed = parseConsoleWorkspace(JSON.stringify(metadata));
    expect(parsed.destination).toBe("subscriptions");
    expect(parsed.density).toBe("comfortable");
    expect(parsed.tabs).toEqual([{ target: ref("orders"), tab: "config", scrollTop: 40 }]);
    expect(JSON.parse(serializeConsoleWorkspace(parsed))).not.toHaveProperty("extra");
  });

  it("caps tabs at 12 and rejects malformed rows", () => {
    const tabs = Array.from({ length: 20 }, (_, i) => ({ target: ref(`t${i}`), tab: "overview", scrollTop: 0 }));
    tabs.push({ target: { ...ref("bad"), fullName: "persistent://other/x/bad" }, tab: "overview", scrollTop: 0 });
    const parsed = parseConsoleWorkspace(JSON.stringify({ ...emptyConsoleWorkspace(), tabs }));
    expect(MAX_CONSOLE_TABS).toBe(12);
    expect(parsed.tabs).toHaveLength(12);
    expect(parsed.tabs.map((tab) => tab.target.shortName)).toEqual(Array.from({ length: 12 }, (_, i) => `t${i}`));
  });

  it("falls back to an empty v2 workspace for bad json, wrong version, arrays and oversize input", () => {
    for (const bad of ["{not json", JSON.stringify({ version: 1 }), "[]", "null", JSON.stringify({ version: 2 }).padEnd(2_000_001, " ")]) {
      const parsed = parseConsoleWorkspace(bad);
      expect(parsed.version).toBe(2);
      expect(parsed.tabs).toEqual([]);
      expect(parsed.destination).toBe("topics");
    }
  });

  it("clamps scroll, drops an unknown tab/destination/density and a dangling activeTabKey", () => {
    const parsed = parseConsoleWorkspace(JSON.stringify({
      ...emptyConsoleWorkspace(), destination: "dashboard", density: "huge", activeTabKey: "nope",
      tabs: [{ target: ref("a"), tab: "metrics", scrollTop: 10 ** 12 }, { target: ref("b"), tab: "overview", scrollTop: -5 }],
    }));
    expect(parsed.destination).toBe("topics");
    expect(parsed.density).toBe("compact");
    expect(parsed.activeTabKey).toBeNull();
    expect(parsed.tabs.map((tab) => [tab.tab, tab.scrollTop])).toEqual([["overview", 10_000_000], ["overview", 0]]);
  });

  it("v1_metadata_migrates_tabs_as_restored_name_only_tabs", () => {
    const v1 = JSON.stringify({ version: 1, destination: "explorer", tabs: [{ target: ref("orders"), section: "consumers", scrollTop: 10 }, { target: ref("audit"), section: "configuration", scrollTop: 0 }], activeTabKey: null, favorites: [ref("orders")], recents: [{ target: ref("audit"), lastOpenedAt: 5 }], explorerWidth: 236, playgroundTarget: null, explorers: [] });
    const migrated = parseConsoleWorkspace(null, v1);
    expect(migrated.destination).toBe("topics");
    expect(migrated.tabs.map((tab) => [tab.target.shortName, tab.tab])).toEqual([["orders", "subscriptions"], ["audit", "config"]]);
    expect(migrated.favorites).toEqual([ref("orders")]);
    expect(migrated.recents).toEqual([{ target: ref("audit"), lastOpenedAt: 5 }]);
    // Name-only: a restored tab carries identity + tab + scroll and nothing observed.
    for (const tab of migrated.tabs) expect(Object.keys(tab).sort()).toEqual(["scrollTop", "tab", "target"]);
    // Restored tabs carry no opened/session/observation state until activated.
    expect(serializeConsoleWorkspace(migrated)).not.toMatch(/session|observation|payload|status|"opened"/i);
  });

  it("prefers stored v2 over legacy v1 and ignores an unusable v1", () => {
    const v1 = JSON.stringify({ version: 1, tabs: [{ target: ref("old"), section: "overview", scrollTop: 0 }] });
    expect(parseConsoleWorkspace(serializeConsoleWorkspace({ ...emptyConsoleWorkspace(), destination: "connections" }), v1).destination).toBe("connections");
    expect(parseConsoleWorkspace(null, "garbage").tabs).toEqual([]);
    expect(parseConsoleWorkspace(null, v1).tabs).toHaveLength(1);
  });

  it("falls back to legacy v1 when the v2 value is corrupt, oversize or the wrong version", () => {
    const v1 = JSON.stringify({ version: 1, tabs: [{ target: ref("kept"), section: "overview", scrollTop: 0 }] });
    for (const bad of ["{not json", JSON.stringify({ version: 3 }), JSON.stringify({ version: 2 }).padEnd(2_000_001, " ")]) {
      expect(parseConsoleWorkspace(bad, v1).tabs.map((tab) => tab.target.shortName)).toEqual(["kept"]);
    }
  });

  it("carries the v1 active tab over", () => {
    const v1 = JSON.stringify({ version: 1, tabs: [{ target: ref("a"), section: "overview", scrollTop: 0 }, { target: ref("b"), section: "overview", scrollTop: 0 }] });
    expect(parseConsoleWorkspace(null, v1).activeTabKey).toBe(brokerTargetKey(ref("a")));
  });

  it("ignores inherited object members as age thresholds", () => {
    const parsed = parseConsoleWorkspace(JSON.stringify(emptyConsoleWorkspace()));
    expect(ageThresholdFor(parsed, "constructor")).toBe(DEFAULT_AGE_THRESHOLD_MS);
    expect(ageThresholdFor(parsed, "__proto__")).toBe(DEFAULT_AGE_THRESHOLD_MS);
  });

  it("evicts the least-recently-saved scope beyond 32, never the one being saved", () => {
    let metadata = emptyConsoleWorkspace();
    for (let i = 0; i < 40; i += 1) metadata = withScope(metadata, { connectionId: `c${i}`, tenant: "t", namespace: "n", filters: { ...DEFAULT_TOPICS_FILTERS }, subscriptionsProblemsOnly: true });
    const ids = parseConsoleWorkspace(serializeConsoleWorkspace(metadata)).scopes.map((scope) => scope.connectionId);
    expect(ids).toHaveLength(32);
    expect(ids).toContain("c39");
    expect(ids).not.toContain("c0");
    expect(ids).not.toContain("c7");
    expect(ids).toContain("c8");
  });

  it("trims scopes then oldest tabs instead of writing an empty workspace when oversize", () => {
    const tabs = Array.from({ length: 12 }, (_, i) => ({ target: ref(`t${i}`), tab: "overview" as const, scrollTop: 0 }));
    const scopes = Array.from({ length: 5 }, (_, i) => ({ connectionId: `c${i}`, tenant: "t", namespace: "n", filters: { ...DEFAULT_TOPICS_FILTERS }, subscriptionsProblemsOnly: true }));
    const full = { ...emptyConsoleWorkspace(), tabs, scopes, activeTabKey: brokerTargetKey(ref("t11")) };
    const fullLength = serializeConsoleWorkspace(full).length;
    const noScopes = serializeConsoleWorkspace({ ...full, scopes: [] }).length;
    const scopeLength = (fullLength - noScopes) / 5;
    const scopeTrimmed = parseConsoleWorkspace(serializeConsoleWorkspace(full, noScopes + Math.floor(scopeLength * 2.5)));
    expect(fullLength).toBeGreaterThan(noScopes + scopeLength * 2.5);
    expect(scopeTrimmed.tabs).toHaveLength(12);
    expect(scopeTrimmed.scopes.length).toBeGreaterThan(0);
    expect(scopeTrimmed.scopes.length).toBe(2);
    expect(scopeTrimmed.scopes.at(-1)?.connectionId).toBe("c4");
    const tabTrimmed = parseConsoleWorkspace(serializeConsoleWorkspace(full, noScopes - 400));
    expect(tabTrimmed.scopes).toEqual([]);
    expect(tabTrimmed.tabs.length).toBeGreaterThan(0);
    expect(tabTrimmed.tabs.length).toBeLessThan(12);
    expect(tabTrimmed.tabs.at(-1)?.target.shortName).toBe("t11");
  });

  it("keeps one scope per connection with its filters", () => {
    const connection = { id: "c1", defaultTenant: "public", defaultNamespace: "p1" };
    const empty = emptyConsoleWorkspace();
    expect(scopeFor(empty, connection)).toEqual({ connectionId: "c1", tenant: "public", namespace: "p1", filters: DEFAULT_TOPICS_FILTERS, subscriptionsProblemsOnly: true });
    const changed = withScope(empty, { ...scopeFor(empty, connection), namespace: "default", filters: { ...DEFAULT_TOPICS_FILTERS, problemsOnly: true } });
    const reparsed = parseConsoleWorkspace(serializeConsoleWorkspace(changed));
    expect(scopeFor(reparsed, connection)).toMatchObject({ namespace: "default", filters: { problemsOnly: true } });
    expect(scopeFor(reparsed, { id: "c2", defaultTenant: "t", defaultNamespace: "n" })).toMatchObject({ connectionId: "c2", namespace: "n" });
  });

  it("bounds the per-connection backlog-age threshold", () => {
    const parsed = parseConsoleWorkspace(JSON.stringify({ ...emptyConsoleWorkspace(), ageThresholdMs: { c1: 120_000, c2: 5, c3: 10 ** 12 } }));
    expect(ageThresholdFor(parsed, "c1")).toBe(120_000);
    expect(ageThresholdFor(parsed, "c2")).toBe(DEFAULT_AGE_THRESHOLD_MS);
    expect(ageThresholdFor(parsed, "c3")).toBe(DEFAULT_AGE_THRESHOLD_MS);
    expect(ageThresholdFor(parsed, "missing")).toBe(DEFAULT_AGE_THRESHOLD_MS);
  });
});

describe("debounced workspace writer", () => {
  const write = vi.fn();
  beforeEach(() => { write.mockReset(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const withDensity = (density: "compact" | "comfortable") => ({ ...emptyConsoleWorkspace(), density });

  it("coalesces rapid changes into one write of the latest state", () => {
    const writer = createWorkspaceWriter(write);
    writer.save(withDensity("compact"));
    writer.save(withDensity("comfortable"));
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe("broker.console.v2");
    expect(JSON.parse(write.mock.calls[0][1]).density).toBe("comfortable");
  });

  it("writes scroll position only after it settles", () => {
    const writer = createWorkspaceWriter(write);
    const scrolled = (scrollTop: number) => ({ ...emptyConsoleWorkspace(), tabs: [{ target: ref("a"), tab: "overview" as const, scrollTop }] });
    for (const top of [10, 20, 30]) { writer.saveScroll(scrolled(top)); vi.advanceTimersByTime(200); }
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0][1]).tabs[0].scrollTop).toBe(30);
  });

  it("flush writes pending state immediately and cancel drops it", () => {
    const writer = createWorkspaceWriter(write);
    writer.save(withDensity("comfortable"));
    writer.flush();
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(write).toHaveBeenCalledTimes(1);
    writer.save(withDensity("compact"));
    writer.cancel();
    vi.advanceTimersByTime(5000);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("does not let continuous scrolling postpone a pending save past the max wait", () => {
    const writer = createWorkspaceWriter(write);
    writer.save(withDensity("comfortable"));
    for (let i = 0; i < 40; i += 1) { writer.saveScroll(withDensity("comfortable")); vi.advanceTimersByTime(500); }
    expect(write).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });

  it("keeps pending state when the write throws or rejects, and retries on the next flush", async () => {
    const writer = createWorkspaceWriter(write);
    write.mockImplementationOnce(() => { throw new Error("disk"); });
    writer.save(withDensity("comfortable"));
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    writer.flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(JSON.parse(write.mock.calls[1][1]).density).toBe("comfortable");
    write.mockImplementationOnce(() => Promise.reject(new Error("async disk")));
    writer.save(withDensity("compact"));
    vi.advanceTimersByTime(500);
    await vi.advanceTimersByTimeAsync(0);
    writer.flush();
    expect(write).toHaveBeenCalledTimes(4);
    writer.flush();
    expect(write).toHaveBeenCalledTimes(4);
  });
});

describe("reconcile keeps favorites and recents across connection edits (I1, Ruling H1)", () => {
  const at = (shortName: string, configVersion: number, environmentFingerprint = "fp-1", connectionId = "c1"): BrokerTopicRef =>
    ({ ...ref(shortName, connectionId), configVersion, environmentFingerprint });
  const live = [{ id: "c1", configVersion: 3, environmentFingerprint: "fp-1" }];

  it("re-stamps favorites and recents to the live revision when the environment is unchanged", () => {
    const metadata = { ...emptyConsoleWorkspace(), favorites: [at("orders", 1)], recents: [{ target: at("orders", 2), lastOpenedAt: 5 }] };
    const next = reconcileConsoleWorkspace(metadata, live);
    expect(next.favorites).toEqual([at("orders", 3)]);
    expect(next.recents).toEqual([{ target: at("orders", 3), lastOpenedAt: 5 }]);
  });

  it("merges entries that become the same topic after re-stamping, keeping the first", () => {
    const metadata = {
      ...emptyConsoleWorkspace(),
      favorites: [at("orders", 1), at("orders", 3), at("idle", 2)],
      recents: [{ target: at("orders", 3), lastOpenedAt: 9 }, { target: at("orders", 1), lastOpenedAt: 4 }],
    };
    const next = reconcileConsoleWorkspace(metadata, live);
    expect(next.favorites).toEqual([at("orders", 3), at("idle", 3)]);
    expect(next.recents).toEqual([{ target: at("orders", 3), lastOpenedAt: 9 }]);
  });

  it("leaves a changed environment's refs as they are and drops a deleted connection's", () => {
    const otherEnvironment = at("orders", 1, "fp-9");
    const metadata = { ...emptyConsoleWorkspace(), favorites: [otherEnvironment, at("gone", 1, "fp-1", "c9")], recents: [] };
    expect(reconcileConsoleWorkspace(metadata, live).favorites).toEqual([otherEnvironment]);
  });

  it("returns the same object when every ref is already current", () => {
    const metadata = { ...emptyConsoleWorkspace(), favorites: [at("orders", 3)], recents: [{ target: at("orders", 3), lastOpenedAt: 1 }] };
    expect(reconcileConsoleWorkspace(metadata, live)).toBe(metadata);
  });

  it("identifies a topic by connection, environment and full name, not by revision", () => {
    expect(topicIdentityKey(at("orders", 1))).toBe(topicIdentityKey(at("orders", 7)));
    expect(topicIdentityKey(at("orders", 1))).not.toBe(topicIdentityKey(at("orders", 1, "fp-2")));
    expect(topicIdentityKey(at("orders", 1))).not.toBe(topicIdentityKey(at("orders", 1, "fp-1", "c2")));
    expect(topicIdentityKey(at("orders", 1))).not.toBe(topicIdentityKey(at("idle", 1)));
  });
});
