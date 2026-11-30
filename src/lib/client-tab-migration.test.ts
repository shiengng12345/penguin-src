import { describe, expect, it } from "vitest";

import { legacyPlace, legacyTabs, legacyUrl, restoreClientTabs, type LegacyContext } from "./client-tab-migration";
import { APP_VALUE_KEYS } from "./persistence-keys";
import { loadTabs, tabStorageKey, type TabStorage } from "@/workbench/client/clientTabs";

class MemoryStorage implements TabStorage {
  items = new Map<string, string>();
  get length(): number { return this.items.size; }
  key(index: number): string | null { return [...this.items.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.items.get(key) ?? null; }
  setItem(key: string, value: string): void { this.items.set(key, value); }
  removeItem(key: string): void { this.items.delete(key); }
}

const environment = (id: string, name: string, site?: string) => ({ id, name, color: "green", variables: [{ key: "URL", value: `https://${name}` }], ...(site ? { site } : {}) });

const CONTEXT: LegacyContext = {
  packages: [
    { protocol: "grpc-web", package: { name: "@snsoft/player-grpc-web", version: "8.25.0" } },
    { protocol: "grpc", package: { name: "@snsoft/player-grpc", version: "8.24.0" } },
    { protocol: "sdk", package: { name: "@snsoft/js-sdk", version: "1.0.0" } },
  ],
  lists: { "grpc-web": [environment("w-qat", "QAT", "CP")], sdk: [environment("s-uat", "UAT", "CP")], grpc: [environment("g-qat", "QAT", "CP"), environment("g-dev", "DEV")] },
  activeEnvironmentIds: { "grpc-web": "w-qat", grpc: "g-qat", sdk: null },
};

// The old Client's tabs as it stored them (APP_VALUE_KEYS.tabs), one per protocol, a REST tab, and a broken entry.
const OLD_TABS = [
  {
    id: "web", protocolTab: "grpc-web", transport: "connect", targetUrl: "{{URL}}", pathOverride: null, restMethod: "POST", restBodyMode: "json",
    requestBody: '{"playerId":18446744073709551615}', metadata: [{ key: "Authorization", value: "Bearer s3cret", enabled: true }, { key: "x-env-tag", value: "qat", enabled: true }],
    selectedPackage: "@snsoft/player-grpc-web", selectedService: "player.v1.Player", selectedMethod: { name: "GetProfile", fullName: "player.v1.Player.GetProfile" },
    response: { status: "OK", statusCode: 200, body: '{"id":18446744073709551615}', headers: { "x-penguin-id": "penguin-1" }, duration: 12 }, isLoading: true, origin: null,
  },
  {
    id: "native", protocolTab: "grpc", targetUrl: "{{ URL }}", pathOverride: "/player/player.v1.Player/Custom", restMethod: "POST", restBodyMode: "json",
    requestBody: "{}", metadata: [], selectedPackage: "@snsoft/player-grpc", selectedService: "player.v1.Player", selectedMethod: { name: "GetProfile", fullName: "player.v1.Player.GetProfile" },
    response: null, isLoading: false, origin: "history",
  },
  {
    id: "sdk", protocolTab: "sdk", targetUrl: "https://sdk.example.com", pathOverride: null, restMethod: "POST", restBodyMode: "json",
    requestBody: '{"a":1}', metadata: [], selectedPackage: "@snsoft/js-sdk", selectedService: "Player", selectedMethod: { name: "getProfile", fullName: "Player.getProfile" },
    response: { status: "ERROR", statusCode: 0, body: "", headers: {}, duration: 0, error: "connection refused" }, isLoading: false, origin: null,
  },
  { id: "rest", protocolTab: "rest", targetUrl: "https://api.example.com", requestBody: "{}", metadata: [], restMethod: "GET", restBodyMode: "json" },
  { protocolTab: "grpc-web" },
];

describe("the old Client's tabs carried over", () => {
  const carried = legacyTabs(JSON.stringify(OLD_TABS), "native", CONTEXT)!;

  it("keeps every gRPC-Web, gRPC and JS-SDK tab, in order, with the active one; REST tabs stay REST's", () => {
    expect(carried.tabs.map((tab) => tab.id)).toEqual(["web", "native", "sdk"]);
    expect(carried.activeTabId).toBe("native");
    expect(legacyTabs(JSON.stringify(OLD_TABS), "gone", CONTEXT)!.activeTabId).toBe("web");
  });

  it("carries the request as it was: package at its installed version, method, path, transport, body and headers", () => {
    const [web, native, sdk] = carried.tabs;
    expect(web!.definition).toMatchObject({
      protocol: "grpc-web", transport: "connect", package: { name: "@snsoft/player-grpc-web", version: "8.25.0" }, url: "{{URL}}",
      method_full_name: "player.v1.Player.GetProfile", service_path: "/player.v1.Player/GetProfile", body: '{"playerId":18446744073709551615}',
      metadata: [{ key: "Authorization", value: "Bearer s3cret", enabled: true }, { key: "x-env-tag", value: "qat", enabled: true }],
    });
    // A path typed over the worked-out one stays the person's.
    expect(native!.definition).toMatchObject({ protocol: "grpc", package: { version: "8.24.0" }, service_path: "/player/player.v1.Player/Custom", body: "{\n  \n}" });
    expect(sdk!.definition).toMatchObject({ protocol: "sdk", service_name: "Player", method_name: "getProfile", url: "https://sdk.example.com" });
    expect(sdk!.definition.service_path).toBeUndefined();
  });

  it("a native gRPC tab's {{URL}} becomes {{ GRPC_URL }}: the gRPC list's address in the Client", () => {
    expect(carried.tabs[1]!.definition.url).toBe("{{ GRPC_URL }}");
    expect(legacyUrl("grpc", "{{URL}}/x")).toBe("{{ GRPC_URL }}/x");
    expect(legacyUrl("grpc-web", "{{URL}}")).toBe("{{URL}}");
  });

  it("takes each protocol's active environment as the tab's site and environment", () => {
    expect(carried.tabs.map((tab) => tab.environmentId)).toEqual(["CP/QAT", "CP/QAT", null]);
    expect(legacyPlace(CONTEXT)).toBe("CP/QAT");
    expect(legacyPlace({ ...CONTEXT, activeEnvironmentIds: { sdk: "s-uat" } })).toBe("CP/UAT");
    // An environment without a site is on no site: the tab keeps none.
    expect(legacyPlace({ ...CONTEXT, activeEnvironmentIds: { grpc: "g-dev" } })).toBeNull();
    expect(legacyPlace({ ...CONTEXT, activeEnvironmentIds: {} })).toBeNull();
  });

  it("keeps the last response, long numbers as they were, and no call in flight", () => {
    const [web, native, sdk] = carried.tabs;
    expect(web!.result).toMatchObject({ protocol: "GRPC_WEB", outcome: "COMPLETED", status: "OK", status_code: 200, body: '{"id":18446744073709551615}', headers: { "x-penguin-id": "penguin-1" }, duration_ms: 12, request: { transport: "connect" } });
    expect(native!.result).toBeNull();
    expect(sdk!.result).toMatchObject({ outcome: "FAILED", error: "connection refused" });
    expect(carried.tabs.every((tab) => !tab.calling && tab.callId === null)).toBe(true);
  });

  it("carries nothing from nothing, or from what is not a list", () => {
    expect(legacyTabs(null, null, CONTEXT)).toBeNull();
    expect(legacyTabs("{oops", null, CONTEXT)).toBeNull();
    expect(legacyTabs('{"tabs":[]}', null, CONTEXT)).toBeNull();
    expect(legacyTabs(JSON.stringify([OLD_TABS[3]]), null, CONTEXT)).toBeNull();
  });
});

describe("the first start of the Client", () => {
  const key = tabStorageKey();
  const legacy = (values: Record<string, string>) => (name: string) => values[name] ?? null;

  it("stores the carried tabs under the Client's own key, typed credentials left out, and leaves the old keys as they were", () => {
    const storage = new MemoryStorage();
    const old = { [APP_VALUE_KEYS.tabs]: JSON.stringify(OLD_TABS), [APP_VALUE_KEYS.activeTab]: "sdk" };
    const restored = restoreClientTabs(storage, key, legacy(old), CONTEXT)!;
    expect(restored.tabs).toHaveLength(3);
    expect(restored.activeTabId).toBe("sdk");
    // The page keeps them as they were while it lives; storage never holds the typed token.
    expect(restored.tabs[0]!.definition.metadata[0]!.value).toBe("Bearer s3cret");
    expect(storage.getItem(key)).not.toContain("s3cret");
    expect(loadTabs(storage, key)!.tabs.map((tab) => tab.id)).toEqual(["web", "native", "sdk"]);
    expect(old[APP_VALUE_KEYS.tabs]).toBe(JSON.stringify(OLD_TABS));
  });

  it("runs once: a later start reads the Client's own tabs, even when the old ones changed since", () => {
    const storage = new MemoryStorage();
    restoreClientTabs(storage, key, legacy({ [APP_VALUE_KEYS.tabs]: JSON.stringify(OLD_TABS) }), CONTEXT);
    const first = storage.getItem(key);
    const again = restoreClientTabs(storage, key, legacy({ [APP_VALUE_KEYS.tabs]: JSON.stringify([OLD_TABS[1]]) }), CONTEXT)!;
    expect(again.tabs.map((tab) => tab.id)).toEqual(["web", "native", "sdk"]);
    expect(storage.getItem(key)).toBe(first);
  });

  it("with no old tabs it stores nothing and starts fresh", () => {
    const storage = new MemoryStorage();
    expect(restoreClientTabs(storage, key, legacy({}), CONTEXT)).toBeNull();
    expect(storage.length).toBe(0);
  });
});
