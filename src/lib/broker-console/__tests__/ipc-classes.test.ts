import { describe, expect, it } from "vitest";
// Read as text through Vite (`?raw`) so this typechecks under the browser-only
// tsconfig while seeing the exact registration list the app ships.
import libRs from "../../../../src-tauri/src/lib.rs?raw";
import { BROKER_IPC_LOAD_CLASS, ipcLoadClass } from "../ipc-classes";

const registered = [...libRs.matchAll(/broker::(?:commands|live)::(broker_[a-z_]+)/g)].map((m) => m[1]);

describe("IPC load classes", () => {
  it("classifies every registered broker command", () => {
    expect(registered.length).toBeGreaterThan(20);
    for (const command of registered) expect(ipcLoadClass(command), command).not.toBe("unclassified");
  });

  it("classifies no command the app does not register", () => {
    for (const command of Object.keys(BROKER_IPC_LOAD_CLASS)) expect(registered, command).toContain(command);
  });

  it("answers unclassified for unknown names, including inherited object keys", () => {
    for (const command of ["broker_delete_topic", "db_list_app_values", "", "toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(ipcLoadClass(command), command).toBe("unclassified");
    }
  });

  it("cannot be reclassified at run time", () => {
    expect(Object.isFrozen(BROKER_IPC_LOAD_CLASS)).toBe(true);
    expect(() => { (BROKER_IPC_LOAD_CLASS as Record<string, string>).broker_get_topic_workspace = "nonLoading"; }).toThrow(TypeError);
    expect(ipcLoadClass("broker_get_topic_workspace")).toBe("loading");
  });

  it("allows exactly one write: creating a topic (Invariant 7)", () => {
    expect(registered.filter((command) => ipcLoadClass(command) === "explicitWrite")).toEqual(["broker_create_topic"]);
  });

  it("keeps every background read of the console non-loading (Invariant 9)", () => {
    // The namespace topic lists and `broker-stats/topics` only: the table,
    // summary row, ⌘K and Send target chooser are built from these.
    for (const command of ["broker_get_topic_summaries", "broker_list_topic_names", "broker_find_topic", "broker_list_tenants", "broker_list_namespaces"]) {
      expect(ipcLoadClass(command), command).toBe("nonLoading");
    }
  });

  it("treats every per-topic stats read as loading", () => {
    // Commands that read `/stats`, `partitioned-stats` or `internalStats` for one topic.
    const perTopicReads = registered.filter((command) => /topic_(detail|workspace)|overview/.test(command));
    expect(perTopicReads.length).toBeGreaterThanOrEqual(3);
    for (const command of perTopicReads) expect(ipcLoadClass(command), command).toBe("loading");
  });
});
