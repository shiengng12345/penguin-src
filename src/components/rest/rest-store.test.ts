import { beforeEach, describe, expect, it, vi } from "vitest";

type Args = Record<string, unknown>;
const ipc = vi.hoisted(() => ({
  calls: [] as Array<[string, Args]>,
  discard: (_args: Args): unknown => null,
  load: (): unknown => ({}),
  apply: (_args: Args): unknown => null,
  emit: null as null | (() => void),
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args]);
    if (cmd === "rest_store_load") return ipc.load();
    if (cmd === "rest_store_apply") return ipc.apply(args);
    if (cmd === "rest_draft_discard") return ipc.discard(args);
    if (cmd === "db_list_app_values") return {};
    if (cmd.startsWith("db_")) return null;
    throw new Error(`no stand-in for ${cmd}`);
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: () => void) => {
    ipc.emit = handler;
    return () => undefined;
  }),
}));

import { followRestStore, hydrateRestStore, onRestStoreChange, onRestStoreSaveError, resetRestStoreForTests, restStoreSettled, storeDiscardDraft, storeList, storeSave } from "./rest-store";
import { createCollection, createProject, createRequest, deleteProject, loadProjects, loadRequests, upsertRequest } from "./rest-storage";
import { appendHistory, clearHistory, loadHistory } from "./rest-history";

const applied = () =>
  ipc.calls.filter(([cmd]) => cmd === "rest_store_apply").flatMap(([, args]) => args.changes as Array<{ kind: string; upserts: Array<{ id: string }>; deletes: string[] }>);

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.load = () => ({});
  ipc.apply = () => null;
  ipc.discard = () => null;
  resetRestStoreForTests();
});

describe("the open tabs (2026-11-29)", () => {
  it("a new order alone is written, all of them again in that order (the store keeps a row's place on update)", async () => {
    storeSave("tabs", [{ id: "a" }, { id: "b" }]);
    await restStoreSettled();
    ipc.calls.length = 0;
    storeSave("tabs", [{ id: "b" }, { id: "a" }]);
    await restStoreSettled();
    expect(applied().filter((c) => c.kind === "tabs").map((c) => [c.upserts.map((u) => u.id), c.deletes])).toEqual([[[], ["a", "b"]], [["b", "a"], []]]);
    ipc.calls.length = 0;
    storeSave("tabs", [{ id: "b" }, { id: "a" }]);
    await restStoreSettled();
    expect(applied(), "nothing changed, nothing written").toEqual([]);
  });
});

describe("a draft's 放弃 (gap 2026-11-29)", () => {
  it("one 放弃'd while two writes of the drafts that still held it wait is written back by neither", async () => {
    storeSave("drafts", [{ id: "d1" }, { id: "d2" }]);
    storeSave("drafts", [{ id: "d1", name: "edited" }, { id: "d2" }]);
    storeDiscardDraft("d1");
    await restStoreSettled();
    expect(applied().filter((c) => c.kind === "drafts").flatMap((c) => c.upserts.map((u) => u.id))).toEqual(["d2"]);
  });

  it("one 放弃'd while a write of the drafts that still held it waits is not written back (two drafts in tabs)", async () => {
    storeSave("drafts", [{ id: "d1" }, { id: "d2" }]);
    storeDiscardDraft("d1");
    await restStoreSettled();
    expect(ipc.calls.filter(([cmd]) => cmd === "rest_draft_discard").map(([, a]) => a.id)).toEqual(["d1"]);
    expect(applied().filter((c) => c.kind === "drafts").flatMap((c) => c.upserts.map((u) => u.id))).toEqual(["d2"]);
    storeSave("drafts", []);
    await restStoreSettled();
    expect(applied().filter((c) => c.kind === "drafts").flatMap((c) => c.deletes)).toEqual(["d2"]);
  });

  it("one that failed is tried again with the next drafts write, never deleted plainly (its secret would stay)", async () => {
    storeSave("drafts", [{ id: "d1" }]);
    await restStoreSettled();
    ipc.discard = () => { throw new Error("store busy"); };
    const failed: string[][] = [];
    onRestStoreSaveError((_kind, ids) => failed.push(ids));
    storeDiscardDraft("d1");
    await restStoreSettled();
    expect(failed).toEqual([["d1"]]);
    ipc.discard = () => null;
    storeSave("drafts", [{ id: "d2" }]);
    await restStoreSettled();
    const discards = ipc.calls.filter(([cmd]) => cmd === "rest_draft_discard").map(([, a]) => a.id);
    expect(discards).toEqual(["d1", "d1"]);
    expect(applied().filter((c) => c.kind === "drafts").flatMap((c) => c.deletes)).toEqual([]);
    expect(storeList("drafts")).toEqual([{ id: "d2" }]);
  });
});

describe("the REST store copy", () => {
  it("reads every kind from Rust and tells the page", async () => {
    ipc.load = () => ({ projects: [{ id: "p1", name: "Pay", createdAt: 1 }], history: [{ id: "h1" }] });
    const heard = vi.fn();
    onRestStoreChange(heard);
    await hydrateRestStore();
    expect(loadProjects()).toEqual([{ id: "p1", name: "Pay", createdAt: 1 }]);
    expect(loadHistory()).toEqual([{ id: "h1" }]);
    expect(storeList("requests")).toEqual([]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("writes only what changed, in order, and the page sees it at once", async () => {
    const project = createProject({ name: " Pay " });
    const collection = createCollection({ projectId: project.id, envId: null, name: "API" });
    const request = createRequest({ collectionId: collection.id, name: "List" });
    upsertRequest({ ...request, url: "https://x.invalid" });
    expect(loadRequests()[0]!.url).toBe("https://x.invalid");
    await restStoreSettled();
    expect(applied().map((c) => [c.kind, c.upserts.map((i) => i.id), c.deletes])).toEqual([
      ["projects", [project.id], []],
      ["collections", [collection.id], []],
      ["requests", [request.id], []],
      ["requests", [request.id], []],
    ]);
    // Unchanged lists send nothing.
    const before = applied().length;
    storeSave("requests", storeList<{ id: string }>("requests"));
    await restStoreSettled();
    expect(applied().length).toBe(before);
  });

  it("a delete sends the ids that went, for every list it touched", async () => {
    const project = createProject({ name: "Pay" });
    const collection = createCollection({ projectId: project.id, envId: null, name: "API" });
    const request = createRequest({ collectionId: collection.id, name: "List" });
    ipc.calls.length = 0;
    deleteProject({ id: project.id });
    await restStoreSettled();
    expect(applied().filter((c) => c.deletes.length > 0).map((c) => [c.kind, c.deletes])).toEqual([
      ["projects", [project.id]],
      ["collections", [collection.id]],
      ["requests", [request.id]],
    ]);
    expect(ipc.calls.some(([cmd]) => cmd === "rest_clear_cookies")).toBe(false);
  });

  it("history is newest first, trimmed, and cleared through the store", async () => {
    const first = appendHistory({ status: 200, elapsedMs: 1, bodyBytes: 2, requestName: "a", collectionId: null, snapshot: { method: "GET", url: "u", headers: [], queryParams: [], followRedirects: true } });
    const second = appendHistory({ status: 0, elapsedMs: 1, bodyBytes: 0, requestName: "b", collectionId: null, snapshot: { method: "GET", url: "u", headers: [], queryParams: [], followRedirects: true } });
    expect(loadHistory().map((e) => e.id)).toEqual([second.id, first.id]);
    clearHistory();
    await restStoreSettled();
    expect(applied().at(-1)).toEqual({ kind: "history", upserts: [], deletes: [second.id, first.id] });
  });

  it("an AI change reads the store again; a page write made meanwhile is not lost", async () => {
    followRestStore();
    let calls = 0;
    ipc.load = () => {
      calls += 1;
      // The page saves while the first read is on its way.
      if (calls === 1) createProject({ name: "typed meanwhile" });
      return { projects: calls === 1 ? [] : [{ id: "ai", name: "From AI" }, ...storeList<{ id: string }>("projects")] };
    };
    ipc.emit!();
    await vi.waitFor(() => expect(calls).toBe(2));
    await restStoreSettled();
    expect(loadProjects().map((p) => p.name)).toEqual(["From AI", "typed meanwhile"]);
  });

  it("a write that failed is sent again with the next save, and the page is told (review F3)", async () => {
    const heard = vi.fn();
    onRestStoreSaveError(heard);
    ipc.apply = () => {
      throw new Error("disk full");
    };
    storeSave("requests", [{ id: "r1", url: "a" }]);
    await restStoreSettled();
    expect(heard).toHaveBeenCalledWith("requests", ["r1"]);
    // The store is back; an unrelated save carries the failed item too.
    ipc.apply = () => null;
    ipc.calls.length = 0;
    storeSave("requests", [{ id: "r1", url: "a" }, { id: "r2", url: "b" }]);
    await restStoreSettled();
    expect(applied().flatMap((c) => c.upserts.map((i) => i.id))).toEqual(["r1", "r2"]);
    // Even a save with nothing new retries what is still unsaved; once saved, nothing more is sent.
    ipc.calls.length = 0;
    storeSave("requests", storeList<{ id: string }>("requests"));
    await restStoreSettled();
    expect(applied()).toEqual([]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("one item the store refuses does not hold back the others (review F3)", async () => {
    const heard = vi.fn();
    onRestStoreSaveError(heard);
    ipc.apply = (args) => {
      const changes = args.changes as Array<{ upserts: Array<{ id: string }> }>;
      if (changes.some((c) => c.upserts.some((i) => i.id === "big"))) throw new Error("REST requests item big is over 10485760 bytes");
      return null;
    };
    storeSave("requests", [{ id: "big" }, { id: "ok1" }]);
    await restStoreSettled();
    expect(heard).toHaveBeenLastCalledWith("requests", ["big"]);
    // ok1 was sent on its own after the batch was refused.
    expect(applied().some((c) => c.upserts.length === 1 && c.upserts[0]!.id === "ok1")).toBe(true);
    // Deleting the big one and adding another: the delete and the new item both land.
    ipc.calls.length = 0;
    storeSave("requests", [{ id: "ok1" }, { id: "ok2" }]);
    await restStoreSettled();
    expect(applied().at(-1)).toEqual({ kind: "requests", upserts: [{ id: "ok2" }], deletes: [] });
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
