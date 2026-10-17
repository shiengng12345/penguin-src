import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MoreHorizontal, Send } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { inactiveBadge } from "@/lib/broker-console/inactive-policy-copy";
import { formatDuration, observationAge } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { StateBadge } from "../primitives/StateBadge";

const COPIED_MS = 2500;
const SKEW_REASON = "The observation is dated after this device's clock, so its age cannot be told.";

/** The problem badge never reads as a complete count when coverage is partial
 *  (Invariant 6): "≥ N problems" with unassessed subscriptions or lower-bound
 *  metrics, and "N not assessed" when nothing was judged a problem. */
function problemBadge(summary: { problems: number; unknown: number }, lowerBounds: boolean): { text: string; tone: "amber" | "grey" } | null {
  const { problems, unknown } = summary;
  const partial = unknown > 0 || lowerBounds;
  if (problems > 0) return { text: `${partial ? "≥ " : ""}${problems} ${problems === 1 && !partial ? "problem" : "problems"}`, tone: "amber" };
  if (unknown > 0) return { text: `${unknown} not assessed`, tone: "grey" };
  return lowerBounds ? { text: "Partial data", tone: "grey" } : null;
}

/** The partition badge text. Unknown ("—") before the first read; "≥ N" when the
 *  refresh covers only part of the topic (Rulings E10, Invariant 6). */
function partitionLabel(partitioned: boolean, listedAtOpen: number, entry: WorkspaceRuntimeEntry | null): string | null {
  if (!partitioned) return null;
  const data = entry?.data;
  if (!data) return "— partitions";
  if (data.partitionCount != null) return `${data.partitionCount} partitions`;
  const listed = data.partitionsListed ?? listedAtOpen;
  return `${data.metricsAreLowerBounds ? "≥ " : ""}${listed} partitions`;
}

/** The workspace header (spec §4.2). `nowMs` and `statsIntervalMs` enable the
 *  "as of N s ago" age of the observed data, marked stale beyond one stats
 *  interval (Ruling E16). */
export function WorkspaceHeader({ tab, entry, favorite, paused, problems, metricsAreLowerBounds = false, nowMs, statsIntervalMs, onSend, onToggleFavorite, onRefresh, onTogglePause, onOpenEvidence }: {
  tab: ConsoleTabView; entry: WorkspaceRuntimeEntry | null; favorite: boolean; paused: boolean; problems: { problems: number; unknown: number }; metricsAreLowerBounds?: boolean;
  nowMs?: number; statsIntervalMs?: number;
  onSend?(): void; onToggleFavorite(): void; onRefresh(): void; onTogglePause(): void; onOpenEvidence(): void;
}) {
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const close = (restoreFocus: boolean) => { setMenu(false); if (restoreFocus) trigger.current?.focus(); };
  useEffect(() => {
    if (!menu) return;
    popup.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    // Capture: an open menu is the topmost layer and takes Escape before the drawer (E15).
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onPointer = (event: PointerEvent) => { if (!anchor.current?.contains(event.target as Node)) setMenu(false); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menu]);
  useEffect(() => {
    if (copied === null) return;
    const timer = window.setTimeout(() => setCopied(null), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const onMenuKey = (event: KeyboardEvent) => {
    if (event.key === "Tab") { setMenu(false); return; }
    const items = Array.from(popup.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at - 1 + items.length) % items.length
      : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };
  const opened = tab.status.state === "opened" ? tab.status.result : null;
  const partitions = partitionLabel(!!opened?.partitioned, opened?.partitionsListed ?? 0, entry);
  const badge = entry?.policy && entry.data ? inactiveBadge(entry.policy, entry.data.stats.subscriptions.length, !!opened?.partitioned) : null;
  const observed = entry?.observedAtMs != null && nowMs !== undefined ? observationAge(entry.observedAtMs, nowMs, statsIntervalMs) : null;
  const problemChip = problemBadge(problems, metricsAreLowerBounds);
  const act = (run: () => void) => () => { close(true); run(); };
  const copy = async () => {
    close(true);
    try { await navigator.clipboard.writeText(tab.target.fullName); setCopied("copied"); } catch { setCopied("failed"); }
  };
  return (
    <header className="bc-ws-header">
      <div className="bc-ws-title">
        <h1 className="bc-mono" title={tab.target.fullName}>{tab.target.shortName}</h1>
        {partitions !== null && <StateBadge tone="grey">{partitions}</StateBadge>}
        {problemChip && <StateBadge tone={problemChip.tone}>{problemChip.text}</StateBadge>}
        {badge && <StateBadge tone="amber" info={badge.detail} infoLabel={badge.label}>{badge.label}</StateBadge>}
        {paused && <StateBadge tone="grey">paused</StateBadge>}
        {observed && !observed.skewed && <span className="bc-caption" data-stale={observed.stale}>as of {formatDuration(observed.ms)} ago{observed.stale ? " (stale)" : ""}</span>}
        {observed?.skewed && <span className="bc-caption" data-stale="true">as of — (clock skew)<InfoTip label="Clock skew">{SKEW_REASON}</InfoTip></span>}
      </div>
      <div className="bc-ws-actions">
        {copied && <span role="status" className="bc-caption">{copied === "copied" ? "Copied" : "Copy failed."}</span>}
        {onSend && <button type="button" className="bc-button" data-variant="primary" onClick={onSend}><Send size={14} aria-hidden="true" />Send message</button>}
        <div className="bc-menu-anchor" ref={anchor}>
          <button type="button" className="bc-button" ref={trigger} aria-label="Topic actions" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><MoreHorizontal size={15} aria-hidden="true" /></button>
          {menu && (
            <div role="menu" aria-label="Topic actions" className="bc-popover bc-menu" ref={popup} onKeyDown={onMenuKey}>
              <button type="button" role="menuitem" onClick={() => void copy()}>Copy URI</button>
              <button type="button" role="menuitem" onClick={act(onToggleFavorite)}>{favorite ? "Remove favorite" : "Add favorite"}</button>
              <button type="button" role="menuitem" onClick={act(onRefresh)}>Refresh</button>
              <button type="button" role="menuitem" onClick={act(onTogglePause)}>{paused ? "Resume auto-refresh" : "Pause auto-refresh"}</button>
              <button type="button" role="menuitem" onClick={act(onOpenEvidence)}>Open evidence</button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
