import { StrictMode, useLayoutEffect, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent } from "../dialog";

describe("Dialog keyboard lifecycle", () => {
  it("honors focused Escape at the layout commit before passive effects", () => {
    const closed = vi.fn();
    function Host() {
      const [open, setOpen] = useState(true);
      // A control is already mounted/focusable at this boundary. Deliver the
      // key before passive effects to exercise the earliest interactive state.
      useLayoutEffect(() => {
        const input = document.getElementById("early-dialog-input")!;
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      }, []);
      return <Dialog open={open} onOpenChange={value => { closed(value); setOpen(value); }}>
        <DialogContent aria-label="Early interactive dialog"><input id="early-dialog-input" aria-label="Early input"/></DialogContent>
      </Dialog>;
    }
    render(<Host/>);
    expect(closed).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.queryByRole("dialog", { name: "Early interactive dialog" })).not.toBeInTheDocument();
  });
  it("keeps one Escape owner through StrictMode and releases it on unmount", () => {
    const close = vi.fn();
    const view = render(<StrictMode><Dialog open onOpenChange={close}><DialogContent aria-label="Mounted dialog"><input aria-label="Focused input"/></DialogContent></Dialog></StrictMode>);
    const capture: boolean[] = [];
    const record = (event: KeyboardEvent) => { if (event.key === "Escape") capture.push(event.defaultPrevented); };
    document.addEventListener("keydown", record, true);
    const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    fireEvent(screen.getByLabelText("Focused input"), first);
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
    expect(capture).toEqual([false]); expect(first.defaultPrevented).toBe(true);
    const nextClose = vi.fn();
    view.rerender(<StrictMode><Dialog open onOpenChange={nextClose}><DialogContent aria-label="Mounted dialog"><input aria-label="Focused input"/></DialogContent></Dialog></StrictMode>);
    fireEvent.keyDown(screen.getByLabelText("Focused input"), { key: "Escape" });
    expect(nextClose).toHaveBeenCalledExactlyOnceWith(false); expect(close).toHaveBeenCalledOnce();
    view.rerender(<StrictMode><Dialog open={false} onOpenChange={nextClose}><DialogContent aria-label="Mounted dialog"/></Dialog></StrictMode>);
    const afterClose = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    fireEvent(document.body, afterClose); expect(afterClose.defaultPrevented).toBe(false);
    expect(nextClose).toHaveBeenCalledOnce(); // Programmatic close keeps its owner.
    view.unmount();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(nextClose).toHaveBeenCalledOnce();
    document.removeEventListener("keydown", record, true);
  });
});
