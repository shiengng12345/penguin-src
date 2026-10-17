import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

/** Raw evidence and reasons live behind ⓘ (spec §3.2), never inline. The
 *  reason is the trigger's accessible description even while closed, and
 *  clicks/keys on the tip never reach a clickable row around it. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    // Capture phase: an open tip is the topmost layer, so it takes Escape
    // before a select list or the drawer (which skip defaultPrevented keys).
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  const isolateClick = (event: MouseEvent) => { event.stopPropagation(); };
  const isolateKey = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  };
  return (
    <span className="bc-infotip" ref={root} onClick={isolateClick} onKeyDown={isolateKey}>
      <button type="button" className="bc-infotip-trigger" aria-label={`${label}: details`} aria-expanded={open}
        aria-controls={id} aria-describedby={id} onClick={() => setOpen((value) => !value)}>ⓘ</button>
      <span role="note" id={id} className="bc-infotip-panel" hidden={!open}>{children}</span>
    </span>
  );
}
