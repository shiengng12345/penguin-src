import { describe, expect, it } from "vitest";

import type { RestHistoryEntry } from "./rest-history";
import type { RestRequestRecord } from "./rest-types";
import {
  METHOD_TONE,
  envDiff,
  envTone,
  highlight,
  isUnnamed,
  pastedKind,
  pathOf,
  recentRuns,
  renamePlan,
  requestLabels,
  searchHistory,
  searchRequests,
  setCookies,
} from "./rest-home";

let at = 0;
const req = (over: Partial<RestRequestRecord>): RestRequestRecord => ({
  id: `r${++at}`, collectionId: "c1", name: "", method: "GET", url: "", headers: [], queryParams: [],
  followRedirects: true, createdAt: at, updatedAt: at, ...over,
});
const hist = (over: Partial<RestHistoryEntry> & { url?: string; method?: RestRequestRecord["method"] }): RestHistoryEntry => ({
  id: `h${++at}`, timestamp: at, status: 200, elapsedMs: 10, bodyBytes: 1, requestName: "", collectionId: "c1",
  snapshot: { method: over.method ?? "GET", url: over.url ?? "", headers: [], queryParams: [], followRedirects: true }, ...over,
});

describe("a request's path", () => {
  it("drops the {{variable}} or scheme and host, and the query", () => {
    expect(pathOf("{{BASE_URL}}/v1/orders?page=1")).toBe("/v1/orders");
    expect(pathOf("https://orders.example.invalid:8443/v1/orders/{{ORDER_ID}}#x")).toBe("/v1/orders/{{ORDER_ID}}");
    expect(pathOf("https://orders.example.invalid")).toBe("/");
    expect(pathOf("  /health ")).toBe("/health");
    expect(pathOf("")).toBe("");
  });
});

describe("unnamed requests", () => {
  it("an empty name or one of the old default names is unnamed; a real name is not", () => {
    for (const name of ["", "  ", "New Request", "新请求", "未命名", "Untitled"]) expect(isUnnamed(name)).toBe(true);
    expect(isUnnamed("创建订单")).toBe(false);
  });

  it("shows the path, a grey path beside a shared name, and 1st / 2nd for the very same method and URL", () => {
    const a = req({ name: "创建订单", method: "POST", url: "{{BASE_URL}}/v1/orders" });
    const b = req({ name: "创建订单", method: "POST", url: "{{BASE_URL}}/v2/orders" });
    const c = req({ name: "New Request", method: "POST", url: "{{BASE_URL}}/callback/refund" });
    const d = req({ name: "", method: "POST", url: "{{BASE_URL}}/callback/refund" });
    const e = req({ name: "列出订单", url: "{{BASE_URL}}/v1/orders" });
    const labels = requestLabels([a, b, c, d, e]);
    expect(labels.get(a.id)).toEqual({ title: "创建订单", unnamed: false, suffix: "/v1/orders", ordinal: null });
    expect(labels.get(b.id)?.suffix).toBe("/v2/orders");
    expect(labels.get(c.id)).toEqual({ title: "/callback/refund", unnamed: true, suffix: null, ordinal: 1 });
    expect(labels.get(d.id)?.ordinal).toBe(2);
    expect(labels.get(e.id)).toEqual({ title: "列出订单", unnamed: false, suffix: null, ordinal: null });
  });

  it("the one-click rename names each unnamed request with a path after its path, and skips one with no URL", () => {
    const a = req({ name: "New Request", url: "{{BASE_URL}}/v1/orders/search" });
    const b = req({ name: "", url: "" });
    const c = req({ name: "已命名", url: "/x" });
    expect(renamePlan([a, b, c])).toEqual([{ id: a.id, from: "New Request", to: "/v1/orders/search" }]);
  });
});

describe("finding requests", () => {
  const all = [
    req({ name: "列出订单", url: "{{BASE_URL}}/v1/orders" }),
    req({ name: "New Request", method: "POST", url: "{{BASE_URL}}/v1/orders/search" }),
    req({ name: "会员资料", url: "{{BASE_URL}}/v1/members/1" }),
    req({ name: "取消订单", method: "DELETE", url: "{{BASE_URL}}/v1/ORDERS/9" }),
  ];

  it("matches the name and the URL, any case, and a method narrows it", () => {
    expect(searchRequests(all, "order", null).map((r) => r.name)).toEqual(["列出订单", "New Request", "取消订单"]);
    expect(searchRequests(all, "order", "POST").map((r) => r.method)).toEqual(["POST"]);
    expect(searchRequests(all, "", "DELETE")).toHaveLength(1);
    expect(searchRequests(all, "  ", null)).toHaveLength(4);
  });

  it("history matches its request name and URL too", () => {
    const h = [hist({ requestName: "列出订单", url: "{{BASE_URL}}/v1/orders" }), hist({ requestName: "会员", url: "/v1/members", method: "POST" })];
    expect(searchHistory(h, "members", null)).toEqual([h[1]]);
    expect(searchHistory(h, "", "GET")).toEqual([h[0]]);
  });

  it("marks every hit, any case", () => {
    expect(highlight("/v1/Orders/orders", "order")).toEqual([
      { text: "/v1/", hit: false }, { text: "Order", hit: true }, { text: "s/", hit: false }, { text: "order", hit: true }, { text: "s", hit: false },
    ]);
    expect(highlight("abc", "")).toEqual([{ text: "abc", hit: false }]);
  });

  it("a pasted curl or URL opens as a request; a word is a search", () => {
    expect(pastedKind("curl -X POST https://a.example.invalid/x")).toBe("curl");
    expect(pastedKind("  CURL https://a.example.invalid")).toBe("curl");
    expect(pastedKind("https://a.example.invalid/v1/orders?x=1")).toBe("url");
    expect(pastedKind("{{BASE_URL}}/v1/orders")).toBe("url");
    expect(pastedKind("order")).toBeNull();
    expect(pastedKind("https://a b")).toBeNull();
  });
});

describe("colours", () => {
  it("methods: GET green, POST orange, PUT blue, PATCH purple, DELETE red", () => {
    expect([METHOD_TONE.GET, METHOD_TONE.POST, METHOD_TONE.PUT, METHOD_TONE.PATCH, METHOD_TONE.DELETE]).toEqual(["ok", "warn", "info", "violet", "bad"]);
  });

  it("an environment's colour comes from its place in the list, never its name; no environment is grey", () => {
    expect(envTone(null)).toBe("neutral");
    expect([0, 1, 2].map(envTone)).toEqual(["ok", "warn", "violet"]);
    expect(envTone(6)).toBe(envTone(1));
  });
});

describe("environments side by side", () => {
  it("names the variables whose value differs from the current environment, or that only one side has", () => {
    expect([...envDiff({ BASE_URL: "https://q", ORDER_ID: "1", A: "x" }, { BASE_URL: "https://u", ORDER_ID: "1", B: "y" })].sort()).toEqual(["A", "B", "BASE_URL"]);
  });
});

describe("this request's last sends", () => {
  it("by the request's id, and by collection, method and URL for sends from before ids were kept", () => {
    const r = req({ id: "rq", method: "POST", url: "/v1/orders" });
    const mine = hist({ requestId: "rq", url: "/changed-since" });
    const legacy = hist({ method: "POST", url: "/v1/orders" });
    const other = hist({ requestId: "other", method: "POST", url: "/v1/orders" });
    const elsewhere = hist({ collectionId: "c2", method: "POST", url: "/v1/orders" });
    expect(recentRuns([mine, legacy, other, elsewhere], r, 5)).toEqual([mine, legacy]);
    expect(recentRuns([mine, legacy], r, 1)).toEqual([mine]);
  });
});

describe("cookies a response sets", () => {
  it("reads each set-cookie header", () => {
    expect(setCookies([
      { key: "Set-Cookie", value: "session=demo-7f3a; Path=/; HttpOnly", enabled: true },
      { key: "content-type", value: "application/json", enabled: true },
      { key: "set-cookie", value: "lang=zh", enabled: true },
    ])).toEqual([{ name: "session", value: "demo-7f3a", attributes: "Path=/; HttpOnly" }, { name: "lang", value: "zh", attributes: "" }]);
  });
});
