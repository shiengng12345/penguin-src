import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PackageInstaller } from "./PackageInstaller";

const bridge = vi.hoisted(() => ({ copy: vi.fn(), browserWrite: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ writeClipboard: bridge.copy }));
vi.mock("@/hooks/useDeveloperMode", () => ({ useDeveloperMode: () => ({ enabled: false, hasValidToken: false }) }));
vi.mock("@/hooks/useRegistryPoll", () => ({ useRegistryPoll: () => {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@/lib/store", () => {
  const state = { installLog: [], clearInstallLog: () => {}, installerAutoRefresh: false,
    setInstallerAutoRefresh: () => {}, installerPrefill: "", setInstallerPrefill: () => {} };
  const useAppStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state, subscribe: () => () => {},
  });
  return { useAppStore };
});
vi.mock("@/lib/registry-search", () => ({
  loadCachedRegistryPackages: async () => null,
  fetchRegistryPackages: async () => [{ name: "@snsoft/js-sdk", latest_version: "1.0.0", newest_version: "1.0.0",
    description: "Synthetic copy fixture", tags: ["latest"], versions: ["1.0.0"] }],
}));

beforeEach(() => {
  vi.clearAllMocks();
  bridge.copy.mockResolvedValue(undefined);
  bridge.browserWrite.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: bridge.browserWrite } });
});

async function copyButton() {
  render(<PackageInstaller onInstall={async () => true} onClose={() => {}} packages={[]} />);
  return screen.findByTitle("复制 @snsoft/js-sdk@1.0.0");
}

describe("package installation specification copy", () => {
  it("uses the managed clipboard and shows success after it resolves", async () => {
    fireEvent.click(await copyButton());
    expect(await screen.findByText("已复制")).toBeInTheDocument();
    expect(bridge.copy).toHaveBeenCalledExactlyOnceWith("@snsoft/js-sdk@1.0.0");
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });

  it("does not show a success toast or use the browser after managed copy fails", async () => {
    bridge.copy.mockRejectedValue(new Error("synthetic clipboard denial"));
    const button = await copyButton();
    await act(async () => { fireEvent.click(button); });
    expect(bridge.copy).toHaveBeenCalledExactlyOnceWith("@snsoft/js-sdk@1.0.0");
    expect(bridge.browserWrite).not.toHaveBeenCalled();
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
  });

  it("waits for the real copy outcome before showing success", async () => {
    let resolve!: () => void;
    bridge.copy.mockImplementation(() => new Promise<void>((done) => { resolve = done; }));
    fireEvent.click(await copyButton());
    await waitFor(() => expect(bridge.copy).toHaveBeenCalledOnce());
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
    await act(async () => { resolve(); });
    expect(screen.getByText("已复制")).toBeInTheDocument();
    expect(bridge.browserWrite).not.toHaveBeenCalled();
  });
});
