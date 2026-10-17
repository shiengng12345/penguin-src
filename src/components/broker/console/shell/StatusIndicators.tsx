import { useEffect, useRef, useState } from "react";
import type { ConnectionIndicators, ProduceIndicator, TransportIndicator } from "@/lib/broker-console/status-indicators";
import { formatDuration } from "@/lib/broker-console/values";
import { StateBadge } from "../primitives/StateBadge";

type Name = "Admin" | "Binary" | "Produce";
type Indicator = TransportIndicator | ProduceIndicator;
const LABEL: Record<string, string> = { ok: "Reachable", failed: "Failed", unknown: "Not measured", allowed: "Allowed", locked: "Locked" };
// Accessible state word and a non-colour glyph per state (stale overrides the state).
const WORD: Record<string, string> = { ok: "ok", failed: "failed", unknown: "not measured", allowed: "allowed", locked: "locked", stale: "stale" };
const GLYPH: Record<string, string> = { ok: "✓", allowed: "✓", failed: "✕", unknown: "?", locked: "⊘", stale: "◔" };
const isStale = (indicator: Indicator) => Boolean(indicator.stale);
// Staleness never hides a failure: a stale failed probe keeps its failed state.
const staleFailed = (indicator: Indicator) => indicator.state === "failed" && isStale(indicator);
const stateKey = (indicator: Indicator) => (isStale(indicator) && indicator.state !== "failed" ? "stale" : indicator.state);

/** One popover at a time. While open it is the topmost layer: Escape is
 *  claimed in the capture phase (preventDefault + stopPropagation) so the
 *  drawer and any other Escape listener only see the key on the next press. */
export function StatusIndicators({ indicators, nowMs, onRetry, onDiagnostics }: { indicators: ConnectionIndicators; nowMs: number; onRetry(): void; onDiagnostics(): void }) {
  const [open, setOpen] = useState<Name | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const triggers = useRef<Partial<Record<Name, HTMLButtonElement | null>>>({});
  const close = (focusTrigger: boolean) => {
    const name = open;
    setOpen(null);
    if (focusTrigger && name) triggers.current[name]?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(null); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  const items: Array<[Name, Indicator]> = [["Admin", indicators.admin], ["Binary", indicators.binary], ["Produce", indicators.produce]];
  const shown = items.find(([name]) => name === open);
  return (
    <div className="bc-status" ref={root}>
      {items.map(([name, indicator]) => (
        <button key={name} type="button" className="bc-status-item" ref={(node) => { triggers.current[name] = node; }}
          data-state={stateKey(indicator)} data-stale={isStale(indicator) || undefined}
          aria-label={`${name}: ${WORD[stateKey(indicator)]}${staleFailed(indicator) ? " (stale)" : ""}`}
          aria-haspopup="dialog" aria-expanded={open === name} onClick={() => setOpen(open === name ? null : name)}>
          <span className="bc-status-dot" aria-hidden="true">{GLYPH[stateKey(indicator)]}{staleFailed(indicator) && <span className="bc-status-stale-mark">{GLYPH.stale}</span>}</span>{name}
        </button>
      ))}
      {shown && <StatusPopover name={shown[0]} indicator={shown[1]} nowMs={nowMs}
        onRetry={() => { close(true); onRetry(); }} onDiagnostics={() => { close(true); onDiagnostics(); }} />}
    </div>
  );
}

function StatusPopover({ name, indicator, nowMs, onRetry, onDiagnostics }: { name: Name; indicator: Indicator; nowMs: number; onRetry(): void; onDiagnostics(): void }) {
  const transport = "latencyMs" in indicator ? indicator : null;
  const evidence = indicator.evidence;
  return (
    <div className="bc-popover" role="dialog" aria-label={`${name} status`}>
      <strong>{name}: {LABEL[stateKey(indicator)] ?? "Stale"}{staleFailed(indicator) && " (stale)"}</strong>
      {transport?.latencyMs != null && <div className="bc-num">{transport.latencyMs} ms</div>}
      {transport?.checkedAt != null && (
        <div>Checked {formatDuration(Math.max(0, nowMs - transport.checkedAt))} ago {isStale(indicator) && <StateBadge tone="amber">Stale</StateBadge>}</div>
      )}
      {indicator.reason && <p>{indicator.reason}</p>}
      {evidence && <details><summary>Evidence</summary><p>{evidence}</p></details>}
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button type="button" className="bc-button" onClick={onRetry}>Retry</button>
        <button type="button" className="bc-button" data-variant="ghost" onClick={onDiagnostics}>Diagnostics</button>
      </div>
    </div>
  );
}
