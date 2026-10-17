import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import * as consoleClient from "@/lib/broker-console-client";
import {
  CONSOLE_WORKSPACE_KEY, DEFAULT_AGE_THRESHOLD_MS, DEFAULT_TOPICS_FILTERS, MAX_CONSOLE_TABS, ageThresholdFor,
  createWorkspaceWriter, emptyConsoleWorkspace, parseConsoleWorkspace, scopeFor, serializeConsoleWorkspace, withScope,
} from "../workspace-state";

vi.mock("@/lib/broker-console-client");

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
    // Parsing/migrating performs no topic IPC; reads wait for activation.
    expect(Object.values(vi.mocked(consoleClient)).filter((fn) => vi.isMockFunction(fn)).every((fn) => (fn as ReturnType<typeof vi.fn>).mock.calls.length === 0)).toBe(true);
  });

  it("prefers stored v2 over legacy v1 and ignores an unusable v1", () => {
    const v1 = JSON.stringify({ version: 1, tabs: [{ target: ref("old"), section: "overview", scrollTop: 0 }] });
    expect(parseConsoleWorkspace(serializeConsoleWorkspace({ ...emptyConsoleWorkspace(), destination: "connections" }), v1).destination).toBe("connections");
    expect(parseConsoleWorkspace(null, "garbage").tabs).toEqual([]);
    expect(parseConsoleWorkspace(null, v1).tabs).toHaveLength(1);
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
});
