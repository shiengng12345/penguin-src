import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { clampBrokerExplorerWidth } from "@/lib/broker-workspace";

export interface BrokerSplitViewProps {
  width: number | null; onWidthChange(width: number): void; primary: ReactNode; secondary: ReactNode; resizeKey?: string;
  minWidth?: number; maxWidth?: number; secondaryMinWidth?: number; defaultRatio?: number; ariaLabel?: string; className?: string;
}

const HANDLE_WIDTH = 6;
const SECONDARY_MIN_WIDTH = 320;
function splitBounds(available: number | null, minWidth = 200, maxWidth = 480, secondaryMinWidth = SECONDARY_MIN_WIDTH) {
  const max = available === null ? maxWidth : Math.max(0, Math.min(maxWidth, available - secondaryMinWidth - HANDLE_WIDTH));
  // At widths where both declared minima cannot fit, reduce the tree's
  // effective minimum first. Compact CSS stacks both reachable panes.
  return { min: Math.min(minWidth, max), max };
}
function clampSplitWidth(value: number, bounds: ReturnType<typeof splitBounds>): number {
  return Math.max(bounds.min, Math.min(bounds.max, value));
}
export function BrokerSplitView({ width, onWidthChange, primary, secondary, resizeKey, minWidth, maxWidth, secondaryMinWidth, defaultRatio, ariaLabel = "Resize resource tree", className = "" }: BrokerSplitViewProps) {
  const cleanup = useRef<(() => void) | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<number | null>(null);
  const measure = () => {
    const measured = host.current?.getBoundingClientRect().width ?? 0;
    return measured > 0 && Number.isFinite(measured) ? measured : null;
  };
  useLayoutEffect(() => {
    const update = () => setAvailable(measure());
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (host.current) observer?.observe(host.current);
    window.addEventListener("resize", update);
    return () => { observer?.disconnect(); window.removeEventListener("resize", update); };
  }, []);
  const bounds = splitBounds(available, minWidth, maxWidth, secondaryMinWidth);
  // width remains the caller's desired persisted preference. Geometry only
  // clamps its rendered value; narrowing does not overwrite that preference.
  const sidebar = minWidth === undefined && maxWidth === undefined && secondaryMinWidth === undefined && defaultRatio === undefined;
  const preferred = width ?? Math.round(((available ?? 1000) - HANDLE_WIDTH) * (defaultRatio ?? 0.58));
  const effectiveWidth = clampSplitWidth(sidebar ? clampBrokerExplorerWidth(preferred) : preferred, bounds);
  useEffect(() => () => cleanup.current?.(), [resizeKey]);
  const resize = (value: number) => {
    const measured = measure();
    setAvailable(measured);
    onWidthChange(clampSplitWidth(value, splitBounds(measured, minWidth, maxWidth, secondaryMinWidth)));
  };
  return <div ref={host} className={`broker-split-view ${className}`} style={{ gridTemplateColumns: `${effectiveWidth}px ${HANDLE_WIDTH}px minmax(0, 1fr)` }}>
    <div className="broker-split-primary">{primary}</div>
    <div role="separator" aria-label={ariaLabel} aria-orientation="vertical" aria-valuemin={bounds.min} aria-valuemax={bounds.max} aria-valuenow={effectiveWidth} tabIndex={0}
      className="broker-split-handle"
      onKeyDown={(event) => {
        const step = event.shiftKey ? 40 : 10;
        const next = event.key === "ArrowLeft" ? effectiveWidth - step : event.key === "ArrowRight" ? effectiveWidth + step : event.key === "Home" ? bounds.min : event.key === "End" ? bounds.max : null;
        if (next !== null) { event.preventDefault(); resize(next); }
      }}
      onPointerDown={(event) => {
        if (event.button !== undefined && event.button !== 0) return;
        event.preventDefault(); cleanup.current?.();
        const pointerId = event.pointerId; const startX = event.clientX;
        const element = event.currentTarget;
        const previousSelect = document.body.style.userSelect; const previousCursor = document.body.style.cursor;
        document.body.style.userSelect = "none"; document.body.style.cursor = "col-resize";
        // A browser can reject capture if the pointer was cancelled before
        // React dispatch (or a synthetic accessibility event). Window-owned
        // listeners below must still be installed so styles always recover.
        try { element.setPointerCapture?.(pointerId); } catch { /* window fallback */ }
        const startWidth = effectiveWidth;
        const move = (next: PointerEvent) => { if (next.pointerId === pointerId) resize(startWidth + next.clientX - startX); };
        const finish = (next?: PointerEvent) => {
          if (next && next.pointerId !== pointerId) return;
          window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", finish); window.removeEventListener("pointercancel", finish); element.removeEventListener("lostpointercapture", finish);
          if (element.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
          document.body.style.userSelect = previousSelect; document.body.style.cursor = previousCursor;
          cleanup.current = null;
        };
        cleanup.current = finish;
        window.addEventListener("pointermove", move); window.addEventListener("pointerup", finish); window.addEventListener("pointercancel", finish); element.addEventListener("lostpointercapture", finish);
      }} />
    <div className="broker-split-secondary">{secondary}</div>
  </div>;
}
