import { describe, expect, it } from "vitest";

import { afterClose, moveTab, openTab, shownTabs, togglePin } from "./rest-tabs";

const ids = (tabs: Array<{ id: string }>) => tabs.map((t) => t.id);

describe("REST request tabs", () => {
  it("open adds a tab once, at the end", () => {
    expect(ids(openTab([{ id: "a" }], "b"))).toEqual(["a", "b"]);
    expect(openTab([{ id: "a" }, { id: "b" }], "a")).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("shows pinned first, drops tabs whose request is gone, and adds unsaved drafts that have no tab", () => {
    const tabs = [{ id: "a" }, { id: "gone" }, { id: "b", pinned: true }];
    expect(shownTabs(tabs, (id) => id !== "gone", ["d1", "a"])).toEqual([{ id: "b", pinned: true }, { id: "a" }, { id: "d1" }]);
  });

  it("closing the tab shown goes to the one on its right, else its left, else home", () => {
    const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(afterClose(tabs, "b", "b")).toBe("c");
    expect(afterClose(tabs, "c", "c")).toBe("b");
    expect(afterClose([{ id: "a" }], "a", "a")).toBeNull();
    expect(afterClose(tabs, "a", "c"), "another tab closed: the one shown stays").toBe("c");
  });

  it("pin moves a tab among the pinned; unpinned, it stays where it is, first of the free ones", () => {
    const pinned = togglePin([{ id: "a" }, { id: "b" }], "b");
    expect(pinned).toEqual([{ id: "b", pinned: true }, { id: "a" }]);
    expect(togglePin(pinned, "b")).toEqual([{ id: "b" }, { id: "a" }]);
  });

  it("drag puts a tab before another (or last); a free tab cannot go in front of a pinned one", () => {
    const tabs = [{ id: "p", pinned: true }, { id: "a" }, { id: "b" }, { id: "c" }];
    expect(ids(moveTab(tabs, "c", "a"))).toEqual(["p", "c", "a", "b"]);
    expect(ids(moveTab(tabs, "a", null))).toEqual(["p", "b", "c", "a"]);
    expect(ids(moveTab(tabs, "b", "p"))).toEqual(["p", "b", "a", "c"]);
    expect(moveTab(tabs, "a", "a")).toEqual(tabs);
  });
});
