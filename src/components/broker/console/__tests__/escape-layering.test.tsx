import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useCallback, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { OPEN_CONFIRM } from "@/test/console-fixtures";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";

// A modal dialog (⌘K palette, Create topic, Switch connection, Export) is the
// topmost layer while it is open: Escape closes it alone, never the
// non-modal drawer or open confirm behind it (I2, Ruling H1).

const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/idle", tenant: "public", namespace: "p1", shortName: "idle", persistent: true };
const pending = { key: brokerTargetKey(target), target, tab: "overview", scrollTop: 0, status: { state: "confirm", result: OPEN_CONFIRM } } as ConsoleTabView;

function Modal({ onClose }: { onClose(): void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-label="Command palette"><DialogTitle>Command palette</DialogTitle><input aria-label="Search" /></DialogContent>
    </Dialog>
  );
}

function Layers({ confirm = false, drawer = false, onCancel = vi.fn() }: { confirm?: boolean; drawer?: boolean; onCancel?: (key: string) => void }) {
  const [drawerOpen, setDrawerOpen] = useState(drawer);
  const [modal, setModal] = useState(false);
  // A stable onClose keeps the drawer's Escape listener registered before the
  // dialog's, the order in which a real owner (useCallback) leaves them.
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  return (
    <div className="broker-console">
      <button type="button" onClick={() => setModal(true)}>Palette</button>
      {confirm && <OpenConfirmDialog pending={pending} onConfirm={vi.fn()} onCancel={onCancel} />}
      <ConsoleDrawer open={drawerOpen} title="Send to orders" expanded={false} onExpandedChange={vi.fn()} onClose={closeDrawer}>Body</ConsoleDrawer>
      {modal && <Modal onClose={() => setModal(false)} />}
    </div>
  );
}

describe("Escape yields to a modal dialog (I2)", () => {
  it("closes only the modal dialog over an open drawer, then the drawer", async () => {
    const user = userEvent.setup();
    render(<Layers drawer />);
    await user.click(screen.getByRole("button", { name: "Palette" }));
    expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("closes only the modal dialog over a pending open confirm, which stays pending", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<Layers confirm drawer onCancel={onCancel} />);
    await user.click(screen.getByRole("button", { name: "Palette" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Open idle?" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
    // With the modal gone, the confirm owns Escape again, before the drawer.
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledWith(pending.key);
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
  });
});
