import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  isTauri: vi.fn(),
  invoke: vi.fn(),
  pluginWrite: vi.fn(),
  browserWrite: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: bridge.isTauri, invoke: bridge.invoke }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: bridge.pluginWrite }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  bridge.isTauri.mockReturnValue(true);
  bridge.invoke.mockResolvedValue(undefined);
  bridge.pluginWrite.mockResolvedValue(undefined);
  bridge.browserWrite.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: bridge.browserWrite },
  });
});

describe("clipboard context routing", () => {
  it.each(["", "合成复制内容 🐧\nCafé\tline 2"])("sends desktop text unchanged through the managed command: %j", async (text) => {
    const { writeClipboard } = await import("./clipboard");
    await writeClipboard(text);
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("copy_text_to_clipboard", { text });
    expect(bridge.pluginWrite).not.toHaveBeenCalled();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("rejects desktop validation failure without global plugin/browser fallback", async () => {
    bridge.invoke.mockRejectedValue("invalid owned clipboard home");
    const { writeClipboard } = await import("./clipboard");
    await expect(writeClipboard("synthetic private text")).rejects.toThrow("invalid owned clipboard home");
    expect(bridge.pluginWrite).not.toHaveBeenCalled();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("keeps the desktop context captured at module initialization", async () => {
    const { writeClipboard } = await import("./clipboard");
    bridge.isTauri.mockReturnValue(false);
    bridge.invoke.mockRejectedValue(new Error("synthetic bridge outage"));
    await expect(writeClipboard("synthetic private text")).rejects.toThrow("synthetic bridge outage");
    expect(bridge.invoke).toHaveBeenCalledOnce();
    expect(bridge.pluginWrite).not.toHaveBeenCalled();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("preserves a desktop Error object without fallback", async () => {
    const error = new Error("synthetic native denial");
    bridge.invoke.mockRejectedValue(error);
    const { writeClipboard } = await import("./clipboard");
    await expect(writeClipboard("synthetic text")).rejects.toBe(error);
    expect(bridge.pluginWrite).not.toHaveBeenCalled();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("preserves successful web-only plugin behavior", async () => {
    bridge.isTauri.mockReturnValue(false);
    const { writeClipboard } = await import("./clipboard");
    await writeClipboard("synthetic web text");
    expect(bridge.pluginWrite).toHaveBeenCalledExactlyOnceWith("synthetic web text");
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("retains the browser fallback in the web-only context", async () => {
    bridge.isTauri.mockReturnValue(false);
    bridge.pluginWrite.mockRejectedValue(new Error("synthetic plugin unavailable"));
    const { writeClipboard } = await import("./clipboard");
    await writeClipboard("synthetic web text");
    expect(bridge.browserWrite).toHaveBeenCalledExactlyOnceWith("synthetic web text");
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("preserves the original plugin failure when the web fallback also fails", async () => {
    bridge.isTauri.mockReturnValue(false);
    const error = new Error("synthetic plugin unavailable");
    bridge.pluginWrite.mockRejectedValue(error);
    bridge.browserWrite.mockRejectedValue(new Error("synthetic browser denial"));
    const { writeClipboard } = await import("./clipboard");
    await expect(writeClipboard("synthetic web text")).rejects.toBe(error);
  });

  it("handles a web-only context without navigator clipboard", async () => {
    bridge.isTauri.mockReturnValue(false);
    bridge.pluginWrite.mockRejectedValue("synthetic plugin unavailable");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const { writeClipboard } = await import("./clipboard");
    await expect(writeClipboard("synthetic web text")).rejects.toThrow("synthetic plugin unavailable");
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
});
