import { act, fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrokerSplitView } from "../workspace/BrokerSplitView";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const rectangle = (width: number): DOMRect => ({ width, height: 600, left: 0, top: 0, right: width, bottom: 600, x: 0, y: 0, toJSON() {} });
it("uses independent editor geometry without applying sidebar limits", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rectangle(1000));
  const changed = vi.fn();
  render(<BrokerSplitView width={null} defaultRatio={0.58} minWidth={300} maxWidth={1600} secondaryMinWidth={280}
    ariaLabel="Resize message editor and results" onWidthChange={changed} primary="Editor" secondary="Results" />);
  const handle = screen.getByRole("separator", { name: "Resize message editor and results" });
  expect(handle).toHaveAttribute("aria-valuenow", "577");
  expect(handle).toHaveAttribute("aria-valuemax", "714");
  fireEvent.keyDown(handle, { key: "End" }); expect(changed).toHaveBeenLastCalledWith(714);
  fireEvent.keyDown(handle, { key: "Home" }); expect(changed).toHaveBeenLastCalledWith(300);
});
it("clamps a restored wide preference to narrow geometry without rewriting the preference", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rectangle(600));
  const changed = vi.fn();
  const { container } = render(<BrokerSplitView width={480} onWidthChange={changed} primary="Tree" secondary="Inspector" />);
  const handle = screen.getByRole("separator");
  expect(handle).toHaveAttribute("aria-valuenow", "274"); expect(handle).toHaveAttribute("aria-valuemax", "274");
  expect(container.querySelector<HTMLElement>(".broker-split-view")!.style.gridTemplateColumns).toBe("274px 6px minmax(0, 1fr)");
  expect(changed).not.toHaveBeenCalled();
  fireEvent.keyDown(handle, { key: "ArrowLeft" }); expect(changed).toHaveBeenLastCalledWith(264);
  fireEvent.keyDown(handle, { key: "End" }); expect(changed).toHaveBeenLastCalledWith(274);
  pointer(handle, "pointerdown", 200); pointer(window, "pointermove", 190);
  expect(changed).toHaveBeenLastCalledWith(264); pointer(window, "pointercancel", 190);
});
it("observes container narrowing and restores the desired width on widening", () => {
  let available = 1000; let notifyResize!: ResizeObserverCallback;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => rectangle(available));
  const disconnect = vi.fn(), observe = vi.fn();
  vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { notifyResize = callback; } observe = observe; disconnect = disconnect; });
  const { unmount } = render(<BrokerSplitView width={480} onWidthChange={vi.fn()} primary="Tree" secondary="Inspector" />);
  const handle = screen.getByRole("separator");
  expect(handle).toHaveAttribute("aria-valuenow", "480"); expect(observe).toHaveBeenCalledOnce();
  available = 600; act(() => notifyResize([], {} as ResizeObserver));
  expect(handle).toHaveAttribute("aria-valuenow", "274"); expect(handle).toHaveAttribute("aria-valuemax", "274");
  available = 1000; fireEvent(window, new Event("resize"));
  expect(handle).toHaveAttribute("aria-valuenow", "480"); expect(handle).toHaveAttribute("aria-valuemax", "480");
  unmount(); expect(disconnect).toHaveBeenCalledOnce();
});
const pointer = (target: Window | Element, type: string, x: number, id = 3) => {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x });
  Object.defineProperty(event, "pointerId", { value: id });
  fireEvent(target, event);
};
it("resizes by the owned pointer only and restores existing body styles after cancel", () => {
  document.body.style.userSelect = "text";
  const changed = vi.fn();
  render(<BrokerSplitView width={280} onWidthChange={changed} primary="Tree" secondary="Inspector" />);
  pointer(screen.getByRole("separator"), "pointerdown", 200);
  pointer(window, "pointermove", 230, 4); expect(changed).not.toHaveBeenCalled();
  pointer(window, "pointermove", 230); expect(changed).toHaveBeenLastCalledWith(310);
  pointer(window, "pointermove", 1000); expect(changed).toHaveBeenLastCalledWith(480);
  pointer(window, "pointercancel", 1000);
  expect(document.body.style.userSelect).toBe("text");
  pointer(window, "pointermove", 500); expect(changed).toHaveBeenCalledTimes(2);
  document.body.style.userSelect = "";
});
it("exposes a keyboard separator and clamps both extremes", () => {
  const changed = vi.fn();
  const { rerender } = render(<BrokerSplitView width={280} onWidthChange={changed} primary={<p>Tree</p>} secondary={<p>Inspector</p>} />);
  const handle = screen.getByRole("separator", { name: "Resize resource tree" });
  expect(handle).toHaveAttribute("aria-valuenow", "280");
  fireEvent.keyDown(handle, { key: "Home" }); expect(changed).toHaveBeenLastCalledWith(200);
  fireEvent.keyDown(handle, { key: "End" }); expect(changed).toHaveBeenLastCalledWith(480);
  rerender(<BrokerSplitView width={480} onWidthChange={changed} primary="Tree" secondary="Inspector" />);
  fireEvent.keyDown(handle, { key: "ArrowRight" }); expect(changed).toHaveBeenLastCalledWith(480);
});
it("removes pointer handlers and drag styling on cancel and unmount", () => {
  const changed = vi.fn(); const remove = vi.spyOn(window, "removeEventListener");
  const { unmount } = render(<BrokerSplitView width={280} onWidthChange={changed} primary="Tree" secondary="Inspector" />);
  const handle = screen.getByRole("separator");
  fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 200 });
  fireEvent.pointerCancel(window, { pointerId: 3 });
  const before = changed.mock.calls.length;
  fireEvent.pointerMove(window, { pointerId: 3, clientX: 400 });
  expect(changed).toHaveBeenCalledTimes(before);
  fireEvent.pointerDown(handle, { button: 0, pointerId: 4, clientX: 200 });
  unmount();
  expect(remove).toHaveBeenCalledWith("pointermove", expect.any(Function));
  expect(document.body.style.userSelect).toBe("");
});

it("cleans drag styles when pointer capture is rejected before cancellation", () => {
 const changed=vi.fn();const {unmount}=render(<BrokerSplitView width={280} onWidthChange={changed} primary="Tree" secondary="Inspector"/>);
 const handle=screen.getByRole("separator");handle.setPointerCapture=()=>{throw new DOMException("inactive pointer","NotFoundError");};
 pointer(handle,"pointerdown",200);expect(document.body.style.cursor).toBe("col-resize");pointer(window,"pointercancel",200);expect(document.body.style.cursor).toBe("");
 pointer(handle,"pointerdown",200);unmount();expect(document.body.style.userSelect).toBe("");pointer(window,"pointermove",300);expect(changed).not.toHaveBeenCalled();
});
