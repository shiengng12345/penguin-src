import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { loadSavedRequestsFromDatabase, setAppValueInDatabase } from "./penguin-db";

describe("penguin-db", () => {
  beforeEach(() => invoke.mockReset());

  // Fresh start: store.ts reads saved requests before the Lark sign-in, which Rust refuses. That refusal used to latch
  // "database unavailable" for the session, so the onboarding's seen markers never reached the database and the
  // first-run sheet came back after the settings import's reload.
  it("a refused call does not stop later app-value writes", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "db_list_saved_requests") throw { code: "LOGIN_REQUIRED" };
      return undefined;
    });
    expect(await loadSavedRequestsFromDatabase()).toEqual([]);
    expect(await setAppValueInDatabase("penguin-mcp-intro-seen", "1")).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith("db_set_app_value", { key: "penguin-mcp-intro-seen", value: "1" });
  });
});
