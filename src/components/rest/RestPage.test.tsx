import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Args = Record<string, unknown>;
const ipc = vi.hoisted(() => ({ snapshot: {} as Record<string, unknown[]>, emit: null as null | (() => void), calls: [] as Array<[string, Args]>, aiCalls: {} as Record<string, unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args]);
    if (cmd === "rest_store_load") return ipc.snapshot;
    if (cmd === "ai_call_get") return ipc.aiCalls[String(args.id)] ?? null;
    if (cmd === "rest_store_apply") return null;
    if (cmd === "rest_send_request") return { status: 201, headers: [{ key: "set-cookie", value: "s=1; Path=/", enabled: true }], body: "{\"ok\":true}", bodyEncoding: "utf8", bodyBytes: 11, elapsedMs: 42, truncated: false };
    if (cmd === "db_list_app_values") return {};
    // The app store reads its saved requests and history at start: none here.
    if (cmd.startsWith("db_list_")) return [];
    if (cmd.startsWith("db_count_")) return 0;
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: () => void) => {
    ipc.emit = handler;
    return () => undefined;
  }),
}));

import { setLanguage } from "@/workbench/lib/i18n";
import { useAppStore } from "@/lib/store";
import { expectPinnedIn, pinLook } from "@/test/pinned";
import { followRestStore, hydrateRestStore, resetRestStoreForTests } from "./rest-store";
import { RestPage } from "./RestPage";
import { openLink, resetOpenTargets } from "@/workbench/openLink";
import { dismissNotice, noticesNow } from "@/workbench/components/page/noticeStore";

beforeEach(async () => {
  resetRestStoreForTests();
  ipc.calls.length = 0;
  ipc.snapshot = { projects: [{ id: "p1", name: "Payment API", createdAt: 1 }] };
  useAppStore.getState().setRestWorkspace({ selectedProjectId: "p1", selectedEnvId: null, activeTabId: null });
  await hydrateRestStore();
});

afterEach(() => setLanguage("en", { remember: false }));

describe("the REST page on the shared store", () => {
  it("shows what Rust holds, in Chinese by default, and what the AI adds without a reload", async () => {
    setLanguage("zh", { remember: false });
    followRestStore();
    render(<RestPage onClose={() => undefined} />);
    expect(screen.getByText("Payment API")).toBeInTheDocument();
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
    // Nothing sent or saved yet: the first-look page, in Chinese, with the ways to start right there.
    expect(screen.getByText("发第一个 HTTP 请求")).toBeInTheDocument();
    expect(within(screen.getByTestId("rest-start")).getByTestId("empty-steps").querySelectorAll("li")).toHaveLength(3);
    expect(screen.getByTestId("rest-start-new").textContent).toContain("新建请求");
    fireEvent.click(screen.getByTestId("rest-start-new"));
    expect(await screen.findByRole("dialog", { name: /新建请求/ })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByTestId("rest-project-menu"));
    ipc.snapshot = { projects: [{ id: "p1", name: "Payment API", createdAt: 1 }, { id: "p2", name: "Orders (by AI)", createdAt: 2 }] };
    act(() => ipc.emit!());
    expect(await screen.findByText("Orders (by AI)")).toBeInTheDocument();
  });
});

describe("a REST send the AI made, opened from a link", () => {
  const SEND = ["rest_send_request", "http_proxy", "node_sidecar_run"];
  beforeEach(() => {
    resetOpenTargets();
    dismissNotice();
    ipc.snapshot = { projects: [{ id: "p1", name: "Payment API", createdAt: 1 }], collections: [{ id: "c1", projectId: "p1", envId: null, name: "Orders", createdAt: 1 }] };
    ipc.aiCalls = {
      "rest-1": {
        id: "rest-1", at: 1, kind: "rest", client: "ai",
        record: {
          request: { method: "POST", url: "https://api.example/orders?x=1", headers: [{ key: "Authorization", value: "Bearer sent-in-full", enabled: true }], queryParams: [], body: { mode: "json", content: "{\"sku\":\"A-1\"}" }, followRedirects: true },
          secretRefs: [], collectionId: "c1",
          response: { status: 201, headers: [{ key: "content-type", value: "application/json", enabled: true }], body: "{\"orderId\":\"o-77\"}", bodyEncoding: "utf8", bodyBytes: 18, elapsedMs: 42, truncated: false },
        },
      },
    };
  });

  it("opens a new request with what was sent and the stored answer, and sends nothing", async () => {
    await hydrateRestStore();
    render(<RestPage onClose={() => undefined} />);
    act(() => { openLink("penguin://open/rest?call=rest-1"); });
    expect(await screen.findByDisplayValue("https://api.example/orders?x=1")).toBeInTheDocument();
    expect(screen.getAllByText(/AI call · POST api\.example/).length).toBeGreaterThan(0);
    expect(await screen.findByText(/o-77/)).toBeInTheDocument();
    expect(screen.getAllByText(/201/).length).toBeGreaterThan(0);
    expect(ipc.calls.map(([cmd]) => cmd).filter((cmd) => SEND.includes(cmd))).toEqual([]);
  });

  it("an unknown call is said in a toast and opens nothing", async () => {
    await hydrateRestStore();
    render(<RestPage onClose={() => undefined} />);
    act(() => { openLink("penguin://open/rest?call=nope-1"); });
    await vi.waitFor(() => expect(noticesNow().some((n) => n.tone === "error" && n.text.includes("no longer kept"))).toBe(true));
    expect(screen.queryByText(/AI call ·/)).toBeNull();
  });
});

// Made-up data only: two environments, a collection per environment, unnamed and twin requests, and past sends.
const P = { id: "p1", name: "Demo 订单", createdAt: 1 };
const RICH = () => ({
  projects: [P],
  environments: [{ id: "e1", projectId: "p1", name: "QAT" }, { id: "e2", projectId: "p1", name: "UAT" }],
  collections: [{ id: "c1", projectId: "p1", envId: "e1", parentId: null, name: "订单", createdAt: 1, updatedAt: 1 }, { id: "c2", projectId: "p1", envId: "e2", parentId: null, name: "会员", createdAt: 2, updatedAt: 2 }],
  requests: [
    { id: "r1", collectionId: "c1", name: "创建订单", method: "POST", url: "{{BASE_URL}}/v1/orders", headers: [], queryParams: [], followRedirects: true, createdAt: 1, updatedAt: 1 },
    { id: "r2", collectionId: "c1", name: "New Request", method: "POST", url: "{{BASE_URL}}/v1/orders/search", headers: [], queryParams: [], followRedirects: true, createdAt: 2, updatedAt: 2 },
    { id: "r3", collectionId: "c1", name: "", method: "GET", url: "{{BASE_URL}}/health", headers: [], queryParams: [], followRedirects: true, createdAt: 3, updatedAt: 3 },
    { id: "r4", collectionId: "c1", name: "", method: "GET", url: "{{BASE_URL}}/health", headers: [], queryParams: [], followRedirects: true, createdAt: 4, updatedAt: 4 },
    { id: "r5", collectionId: "c2", name: "会员资料", method: "GET", url: "{{BASE_URL}}/v1/members/1", headers: [], queryParams: [], followRedirects: true, favorite: true, createdAt: 5, updatedAt: 5 },
  ],
  variables: [
    { id: "v1", scope: "env", scopeId: "e1", key: "BASE_URL", value: "https://orders.qat.example.invalid", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v2", scope: "env", scopeId: "e2", key: "BASE_URL", value: "https://orders.uat.example.invalid", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v3", scope: "env", scopeId: "e1", key: "ORDER_ID", value: "10024", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v4", scope: "env", scopeId: "e2", key: "ORDER_ID", value: "10024", isSecret: false, secretHandleId: null, updatedAt: 1 },
  ],
  history: [
    { id: "h2", timestamp: Date.now() - 60_000, status: 201, elapsedMs: 142, bodyBytes: 312, requestName: "创建订单", collectionId: "c1", requestId: "r1", envId: "e1", envName: "QAT",
      snapshot: { method: "POST", url: "{{BASE_URL}}/v1/orders", headers: [], queryParams: [], followRedirects: true } },
    { id: "h1", timestamp: Date.now() - 120_000, status: 500, elapsedMs: 88, bodyBytes: 20, requestName: "创建订单", collectionId: "c1", requestId: "r1", envId: "e1", envName: "QAT",
      snapshot: { method: "POST", url: "{{BASE_URL}}/v1/orders", headers: [], queryParams: [], followRedirects: true } },
  ],
});
const applied = () => ipc.calls.filter(([cmd]) => cmd === "rest_store_apply").flatMap(([, a]) => (a.changes as Array<{ kind: string; upserts: Array<Record<string, unknown>> }>));

describe("the redesigned REST page (2026-11-29)", () => {
  beforeEach(async () => {
    setLanguage("zh", { remember: false });
    resetRestStoreForTests();
    ipc.calls.length = 0;
    ipc.snapshot = RICH();
    useAppStore.getState().setRestWorkspace({ selectedProjectId: "p1", selectedEnvId: "e1", activeTabId: null });
    for (const id of ["r1", "r2", "r3", "r4", "r5"]) useAppStore.getState().clearRestResponse(id);
    await hydrateRestStore();
  });

  it("home: what was sent lately, with time, name, collection and path, environment, status and ms", () => {
    render(<RestPage onClose={() => undefined} />);
    const rows = screen.getAllByTestId("rest-recent-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("创建订单");
    expect(rows[0].textContent).toContain("订单 · /v1/orders");
    expect(rows[0].textContent!.split("/v1/orders"), "the path is said once").toHaveLength(2);
    expect(rows[0].textContent).toContain("QAT");
    expect(rows[0].textContent).toContain("201");
    expect(rows[0].textContent).toContain("142 ms");
    expect(screen.getByText("开始")).toBeInTheDocument();
    expect(within(screen.getByTestId("rest-home")).getByText("会员资料")).toBeInTheDocument();
  });

  it("「再发一次」 opens the request and sends it through the normal send, which is written to history with its environment", async () => {
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(screen.getAllByTestId("rest-resend")[0]);
    expect(await screen.findByTestId("rest-open-request")).toBeInTheDocument();
    await vi.waitFor(() => expect(ipc.calls.filter(([cmd]) => cmd === "rest_send_request")).toHaveLength(1));
    const sent = ipc.calls.find(([cmd]) => cmd === "rest_send_request")![1] as { payload: { req: { url: string } } };
    expect(sent.payload.req.url).toBe("https://orders.qat.example.invalid/v1/orders");
    await vi.waitFor(() => expect(applied().some((c) => c.kind === "history" && c.upserts[0]?.requestId === "r1" && c.upserts[0]?.envName === "QAT")).toBe(true));
    expect(await screen.findByTestId("rest-runs")).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(ipc.calls.filter(([cmd]) => cmd === "rest_send_request"), "one send, not two").toHaveLength(1);
    // Home and back: nothing is sent again.
    fireEvent.click(screen.getByTestId("rest-home-button"));
    fireEvent.click(within(screen.getByTestId("rest-request-list")).getByText("创建订单"));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(ipc.calls.filter(([cmd]) => cmd === "rest_send_request")).toHaveLength(1);
  });

  it("「再发一次」 sends in the environment its row shows, even when another one is picked now", async () => {
    useAppStore.getState().setRestWorkspace({ selectedEnvId: "e2" });
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(screen.getAllByTestId("rest-resend")[0]);
    await vi.waitFor(() => expect(ipc.calls.filter(([cmd]) => cmd === "rest_send_request")).toHaveLength(1));
    const sent = ipc.calls.find(([cmd]) => cmd === "rest_send_request")![1] as { payload: { req: { url: string } } };
    expect(sent.payload.req.url).toBe("https://orders.qat.example.invalid/v1/orders");
    expect(screen.getByTestId("rest-env-strip").getAttribute("data-env")).toBe("QAT");
  });

  it("「再发一次」 of a request deleted since opens it unsaved in the row's environment too", async () => {
    ipc.snapshot = { ...RICH(), requests: RICH().requests.filter((r) => r.id !== "r1") };
    await hydrateRestStore();
    useAppStore.getState().setRestWorkspace({ selectedEnvId: "e2" });
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(screen.getAllByTestId("rest-resend")[0]);
    await vi.waitFor(() => expect(ipc.calls.filter(([cmd]) => cmd === "rest_send_request")).toHaveLength(1));
    const sent = ipc.calls.find(([cmd]) => cmd === "rest_send_request")![1] as { payload: { req: { url: string } } };
    expect(sent.payload.req.url).toBe("https://orders.qat.example.invalid/v1/orders");
  });

  it("unsaved requests outlive a module switch, sit side by side in tabs, and go with their deleted collection", async () => {
    const view = render(<RestPage onClose={() => undefined} />);
    const paste = async (url: string) => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
      const input = await screen.findByTestId("rest-find-input");
      fireEvent.change(input, { target: { value: url } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    await paste("https://pay.example.invalid/v1/one");
    expect(await screen.findByTestId("rest-open-request")).toBeInTheDocument();
    view.unmount();
    render(<RestPage onClose={() => undefined} />);
    expect(screen.getByTestId("rest-url")).toHaveValue("https://pay.example.invalid/v1/one");
    await paste("https://pay.example.invalid/v1/two");
    expect(screen.queryByTestId("rest-confirm"), "nothing is replaced: a new tab").toBeNull();
    expect(screen.getByTestId("rest-url")).toHaveValue("https://pay.example.invalid/v1/two");
    expect(screen.getAllByTestId("rest-tab-unsaved")).toHaveLength(2);
    fireEvent.click(within(screen.getByTestId("rest-tabs")).getByText("/v1/one"));
    expect(screen.getByTestId("rest-url")).toHaveValue("https://pay.example.invalid/v1/one");
    fireEvent.click(within(screen.getByTestId("rest-request-list")).getByRole("button", { name: "删除「订单」" }));
    fireEvent.click(screen.getByTestId("rest-confirm"));
    expect(screen.queryByTestId("rest-open-request")).toBeNull();
    expect(within(screen.getByTestId("rest-request-list")).queryByText("未保存")).toBeNull();
    expect(screen.queryAllByTestId("rest-tab")).toHaveLength(0);
  });

  it("an open request shows this request's last sends, the one before among them", () => {
    useAppStore.getState().setRestWorkspace({ activeTabId: "r1" });
    render(<RestPage onClose={() => undefined} />);
    expect(screen.getByTestId("rest-runs").textContent).toContain("500");
    expect(screen.getByTestId("rest-runs").textContent).toContain("201");
  });

  it("unnamed requests show their path, in full; twins get 第 1 个 / 第 2 个; 「用路径命名」 asks, then renames", async () => {
    render(<RestPage onClose={() => undefined} />);
    const list = screen.getByTestId("rest-request-list");
    expect(within(list).getByText("/v1/orders/search")).toBeInTheDocument();
    expect(within(list).queryByText("未命名"), "a tag would cut the path short; the line above counts them").toBeNull();
    expect(within(list).getByText("· 第 1 个")).toBeInTheDocument();
    expect(within(list).getByText("· 第 2 个")).toBeInTheDocument();
    expect(screen.getByTestId("rest-unnamed-note").textContent).toContain("3 个没起名");
    fireEvent.click(within(screen.getByTestId("rest-unnamed-note")).getByText("用路径命名"));
    expect(screen.getByTestId("rest-rename-plan").textContent).toContain("/v1/orders/search");
    expect(applied().filter((c) => c.kind === "requests")).toEqual([]);
    fireEvent.click(screen.getByTestId("rest-confirm"));
    await vi.waitFor(() => {
      const names = applied().filter((c) => c.kind === "requests").flatMap((c) => c.upserts.map((u) => `${u.id}=${u.name}`));
      expect(names).toEqual(expect.arrayContaining(["r2=/v1/orders/search", "r3=/health", "r4=/health"]));
    });
  });

  it("⌘K finds by name and URL, says how many, a method narrows it; a pasted URL opens unsaved until 保存", async () => {
    pinLook();
    render(<RestPage onClose={() => undefined} />);
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    const input = await screen.findByTestId("rest-find-input");
    // The box and the method chips stay at the top of the popup's body while the list scrolls (owner 2026-12-06).
    const bar = screen.getByTestId("rest-find-bar");
    expectPinnedIn(bar, bar.parentElement);
    fireEvent.change(input, { target: { value: "orders" } });
    expect(screen.getByTestId("rest-find-count").textContent).toBe("找到 2 个 · 共 5 个");
    fireEvent.click(within(screen.getByTestId("rest-find")).getByRole("radio", { name: "GET" }));
    expect(screen.getByTestId("rest-find-count").textContent).toBe("找到 0 个 · 共 5 个");
    fireEvent.change(input, { target: { value: "https://pay.example.invalid/v1/refunds?x=1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByTestId("rest-open-request")).toBeInTheDocument();
    expect(screen.getAllByText("未保存").length).toBeGreaterThan(0);
    expect(applied().filter((c) => c.kind === "requests")).toEqual([]);
    fireEvent.click(screen.getByTestId("rest-save"));
    await vi.waitFor(() => expect(applied().some((c) => c.kind === "requests" && c.upserts.some((u) => u.url === "https://pay.example.invalid/v1/refunds?x=1" && u.name === "/v1/refunds" && u.collectionId === "c1"))).toBe(true));
  });

  it("environments are dots always on top; one click switches; the popup lists every environment's variables with differences marked", () => {
    render(<RestPage onClose={() => undefined} />);
    const dots = screen.getByTestId("rest-env-dots");
    expect(within(dots).getAllByRole("radio").map((b) => b.textContent)).toEqual(["不分环境", "QAT", "UAT"]);
    // The colour a name has on every other page, not its place in the list.
    expect(within(dots).getAllByRole("radio").map((b) => b.querySelector("span")!.style.backgroundColor)).toEqual(["", "var(--pg-env-qat)", "var(--pg-env-uat)"]);
    expect(screen.getByTestId("rest-env-strip").getAttribute("data-env")).toBe("QAT");
    fireEvent.click(within(dots).getByRole("radio", { name: "UAT" }));
    expect(screen.getByTestId("rest-env-strip").getAttribute("data-env")).toBe("UAT");
    expect(within(screen.getByTestId("rest-request-list")).getAllByText("会员资料").length).toBe(2);
    fireEvent.click(screen.getByTestId("rest-env-open"));
    const popup = screen.getByTestId("rest-env-popup");
    expect(within(popup).getByText("https://orders.qat.example.invalid").hasAttribute("data-diff")).toBe(true);
    expect(within(popup).getByText("10024").hasAttribute("data-diff")).toBe(false);
  });

  it("a star puts a request under 收藏", async () => {
    useAppStore.getState().setRestWorkspace({ activeTabId: "r1" });
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(screen.getByTestId("rest-favorite"));
    await vi.waitFor(() => expect(applied().some((c) => c.kind === "requests" && c.upserts.some((u) => u.id === "r1" && u.favorite === true))).toBe(true));
  });
});

describe("an unsaved request is kept as a draft (gap 2026-11-29)", () => {
  const URL_ONE = "https://pay.example.invalid/v1/kept";
  const paste = async (url: string) => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    const input = await screen.findByTestId("rest-find-input");
    fireEvent.change(input, { target: { value: url } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  const drafts = () => applied().filter((c) => c.kind === "drafts");
  const discarded = () => ipc.calls.filter(([cmd]) => cmd === "rest_draft_discard").map(([, a]) => a.id);
  beforeEach(async () => {
    setLanguage("zh", { remember: false });
    resetRestStoreForTests();
    ipc.calls.length = 0;
    ipc.snapshot = RICH();
    useAppStore.getState().setRestWorkspace({ selectedProjectId: "p1", selectedEnvId: "e1", activeTabId: null });
    await hydrateRestStore();
  });

  it("is written to the store, comes back after a restart marked 未保存, and 放弃 (asked first) discards it in Rust", async () => {
    const view = render(<RestPage onClose={() => undefined} />);
    await paste(URL_ONE);
    await vi.waitFor(() => expect(drafts().some((c) => c.upserts.some((u) => u.url === URL_ONE))).toBe(true));
    const kept = drafts().flatMap((c) => c.upserts).find((u) => u.url === URL_ONE)!;
    view.unmount();
    // A restart: nothing in memory, the store holds the draft.
    resetRestStoreForTests();
    ipc.calls.length = 0;
    ipc.snapshot = { ...RICH(), drafts: [kept] };
    useAppStore.getState().setRestWorkspace({ activeTabId: null });
    await hydrateRestStore();
    render(<RestPage onClose={() => undefined} />);
    const list = screen.getByTestId("rest-request-list");
    expect(within(list).getAllByText("未保存").length).toBeGreaterThan(0);
    fireEvent.click(within(list).getByText("/v1/kept"));
    expect(screen.getByTestId("rest-url")).toHaveValue(URL_ONE);
    fireEvent.click(screen.getByTestId("rest-discard"));
    expect(discarded()).toEqual([]);
    fireEvent.click(screen.getByTestId("rest-confirm"));
    await vi.waitFor(() => expect(discarded()).toEqual([kept.id]));
    expect(screen.queryByTestId("rest-open-request")).toBeNull();
    expect(within(screen.getByTestId("rest-request-list")).queryByText("未保存")).toBeNull();
  });

  it("closing an unsaved tab asks: 放弃 discards it in Rust; 保存并关闭 moves it to the requests and leaves the drafts", async () => {
    render(<RestPage onClose={() => undefined} />);
    await paste(URL_ONE);
    await vi.waitFor(() => expect(drafts().length).toBeGreaterThan(0));
    const first = drafts().flatMap((c) => c.upserts)[0];
    await paste("https://pay.example.invalid/v1/two");
    const closeOf = (name: string) => within(screen.getByTestId("rest-tabs")).getByRole("button", { name: `关闭「${name}」` });
    fireEvent.click(closeOf("/v1/kept"));
    expect(discarded(), "asked first").toEqual([]);
    fireEvent.click(screen.getByTestId("rest-confirm-alt"));
    await vi.waitFor(() => expect(discarded()).toEqual([first.id]));
    expect(screen.getByTestId("rest-url")).toHaveValue("https://pay.example.invalid/v1/two");
    fireEvent.click(closeOf("/v1/two"));
    fireEvent.click(screen.getByTestId("rest-confirm"));
    await vi.waitFor(() => expect(applied().some((c) => c.kind === "requests" && c.upserts.some((u) => u.url === "https://pay.example.invalid/v1/two"))).toBe(true));
    await vi.waitFor(() => expect(ipc.calls.some(([cmd, a]) => cmd === "rest_store_apply" && (a.changes as Array<{ kind: string; deletes: string[] }>).some((c) => c.kind === "drafts" && c.deletes.length === 1))).toBe(true));
    expect(discarded()).toEqual([first.id]);
    expect(screen.queryAllByTestId("rest-tab")).toHaveLength(0);
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
  });
});

describe("several requests open at once, as tabs (2026-11-29)", () => {
  const tabsIn = () => within(screen.getByTestId("rest-tabs"));
  const tabNames = () => screen.queryAllByTestId("rest-tab").map((t) => within(t).getAllByRole("tab")[0].getAttribute("title"));
  const listRow = (name: string) => within(screen.getByTestId("rest-request-list")).getByText(name);
  const storedTabs = () => applied().filter((c) => c.kind === "tabs");
  beforeEach(async () => {
    setLanguage("zh", { remember: false });
    resetRestStoreForTests();
    ipc.calls.length = 0;
    ipc.snapshot = RICH();
    useAppStore.getState().setRestWorkspace({ selectedProjectId: "p1", selectedEnvId: "e1", activeTabId: null });
    await hydrateRestStore();
  });

  it("a click opens or shows a request's tab; ⌘-click and a middle click open one and stay; 首页 is the first tab", () => {
    render(<RestPage onClose={() => undefined} />);
    expect(tabsIn().getAllByRole("tab")[0].textContent).toBe("首页");
    fireEvent.click(listRow("创建订单"));
    fireEvent.click(listRow("/v1/orders/search"));
    expect(tabNames()).toEqual(["创建订单", "/v1/orders/search"]);
    expect(screen.getByTestId("rest-url")).toHaveValue("{{BASE_URL}}/v1/orders/search");
    fireEvent.click(listRow("创建订单"));
    expect(tabNames(), "shown again, not opened twice").toHaveLength(2);
    expect(screen.getByTestId("rest-url")).toHaveValue("{{BASE_URL}}/v1/orders");
    fireEvent.click(within(screen.getByTestId("rest-request-list")).getAllByText("/health")[0], { metaKey: true });
    fireEvent(within(screen.getByTestId("rest-request-list")).getAllByText("/health")[1], new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(tabNames()).toHaveLength(4);
    expect(screen.getByTestId("rest-url"), "the one shown stays").toHaveValue("{{BASE_URL}}/v1/orders");
    fireEvent.click(tabsIn().getByText("首页"));
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
  });

  it("each tab keeps its own edits and answer", async () => {
    useAppStore.getState().setRestResponseResult("r1", 0, { status: 201, headers: [], body: "{\"id\":\"one\"}", bodyEncoding: "utf8", bodyBytes: 10, elapsedMs: 5, truncated: false } as never, null);
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(listRow("创建订单"));
    fireEvent.change(screen.getByTestId("rest-url"), { target: { value: "{{BASE_URL}}/v1/orders?edited=1" } });
    fireEvent.click(listRow("/v1/orders/search"));
    expect(screen.queryByText(/"one"/)).toBeNull();
    fireEvent.click(tabsIn().getByText("创建订单"));
    expect(screen.getByTestId("rest-url")).toHaveValue("{{BASE_URL}}/v1/orders?edited=1");
    expect(screen.getByTestId("rest-response").textContent).toContain("one");
    useAppStore.getState().clearRestResponse("r1");
  });

  it("× closes a tab and shows its neighbour; ⌘W closes the one shown; a pinned tab has no × and ⌘W leaves it open", () => {
    render(<RestPage onClose={() => undefined} />);
    fireEvent.click(listRow("创建订单"));
    fireEvent.click(listRow("/v1/orders/search"));
    fireEvent.click(tabsIn().getByText("创建订单"));
    fireEvent.click(tabsIn().getByRole("button", { name: "关闭「创建订单」" }));
    expect(tabNames()).toEqual(["/v1/orders/search"]);
    expect(screen.getByTestId("rest-url")).toHaveValue("{{BASE_URL}}/v1/orders/search");
    act(() => { document.dispatchEvent(new Event("penguin:rest-close-tab")); });
    expect(tabNames()).toEqual([]);
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
    fireEvent.click(listRow("创建订单"));
    fireEvent.contextMenu(screen.getByTestId("rest-tab"));
    fireEvent.click(screen.getByTestId("rest-tab-pin"));
    expect(screen.getByTestId("rest-tab").getAttribute("data-pinned")).toBe("true");
    expect(screen.queryByTestId("rest-tab-close")).toBeNull();
    act(() => { document.dispatchEvent(new Event("penguin:rest-close-tab")); });
    expect(tabNames()).toEqual(["创建订单"]);
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
  });

  it("drag reorders; the tabs are kept in the REST store and come back after a restart, unsaved drafts with them", async () => {
    const view = render(<RestPage onClose={() => undefined} />);
    for (const name of ["创建订单", "/v1/orders/search"]) fireEvent.click(listRow(name));
    fireEvent.click(within(screen.getByTestId("rest-request-list")).getAllByText("/health")[0]);
    const cells = screen.getAllByTestId("rest-tab");
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(cells[2], { dataTransfer });
    fireEvent.drop(cells[0], { dataTransfer });
    expect(tabNames()).toEqual(["/health", "创建订单", "/v1/orders/search"]);
    fireEvent.contextMenu(screen.getAllByTestId("rest-tab")[2]);
    fireEvent.click(screen.getByTestId("rest-tab-pin"));
    expect(tabNames()).toEqual(["/v1/orders/search", "/health", "创建订单"]);
    // What the page last wrote is the order shown (pinned first).
    await vi.waitFor(() => expect(storedTabs().filter((c) => c.upserts.length > 0).at(-1)?.upserts.map((u) => u.id)).toEqual(["r2", "r3", "r1"]));
    view.unmount();
    // A restart: the store holds the tabs, and a draft that never had one.
    resetRestStoreForTests();
    ipc.calls.length = 0;
    ipc.snapshot = { ...RICH(), tabs: [{ id: "r2", pinned: true }, { id: "r3" }, { id: "r1" }, { id: "gone" }],
      drafts: [{ id: "req_d1", collectionId: "c1", name: "/v1/kept", method: "PUT", url: "https://pay.example.invalid/v1/kept", headers: [], queryParams: [], followRedirects: true, createdAt: 9, updatedAt: 9 }] };
    useAppStore.getState().setRestWorkspace({ activeTabId: null });
    await hydrateRestStore();
    render(<RestPage onClose={() => undefined} />);
    expect(tabNames()).toEqual(["/v1/orders/search", "/health", "创建订单", "/v1/kept"]);
    expect(screen.getAllByTestId("rest-tab-unsaved")).toHaveLength(1);
    expect(screen.getByTestId("rest-home")).toBeInTheDocument();
  });
});
