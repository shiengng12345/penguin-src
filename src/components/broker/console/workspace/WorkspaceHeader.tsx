import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MoreHorizontal, Send } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { inactiveBadge } from "@/lib/broker-console/inactive-policy-copy";
import { frequencyMsFor } from "@/lib/broker-console/series";
import { formatDuration, snapshotAgeMs, snapshotIsStale } from "@/lib/broker-console/values";
import { StateBadge } from "../primitives/StateBadge";

const COPIED_MS = 2500;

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
export function WorkspaceHeader({ tab, entry, favorite, paused, problems, nowMs, statsIntervalMs, onSend, onToggleFavorite, onRefresh, onTogglePause, onOpenEvidence }: {
  tab: ConsoleTabView; entry: WorkspaceRuntimeEntry | null; favorite: boolean; paused: boolean; problems: number;
  nowMs?: number; statsIntervalMs?: number;
  onSend?(): void; onToggleFavorite(): void; onRefresh(): void; onTogglePause(): void; onOpenEvidence(): void;
}) {
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState(false);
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
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const onMenuKey = (event: KeyboardEvent) => {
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
  let age: { text: string; stale: boolean } | null = null;
  if (entry?.observedAtMs != null && nowMs !== undefined) {
    const snapshot = { state: "available", observedAt: new Date(entry.observedAtMs).toISOString(), scope: "connectionBroker" } as const;
    const frequency = { seconds: frequencyMsFor(statsIntervalMs === undefined ? null : statsIntervalMs / 1000).ms / 1000, assumed: false };
    const ms = snapshotAgeMs(snapshot, nowMs);
    age = { text: ms === null ? "as of just now" : `as of ${formatDuration(ms)} ago`, stale: snapshotIsStale(snapshot, frequency, nowMs) };
  }
  const act = (run: () => void) => () => { close(true); run(); };
  const copy = async () => {
    close(true);
    try { await navigator.clipboard.writeText(tab.target.fullName); setCopied(true); } catch { setCopied(false); }
  };
  return (
    <header className="bc-ws-header">
      <div className="bc-ws-title">
        <h1 className="bc-mono" title={tab.target.fullName}>{tab.target.shortName}</h1>
        {partitions !== null && <StateBadge tone="grey">{partitions}</StateBadge>}
        {problems > 0 && <StateBadge tone="amber">{problems === 1 ? "1 problem" : `${problems} problems`}</StateBadge>}
        {badge && <StateBadge tone="amber" info={badge.detail} infoLabel={badge.label}>{badge.label}</StateBadge>}
        {paused && <StateBadge tone="grey">paused</StateBadge>}
        {age && <span className="bc-caption" data-stale={age.stale}>{age.text}{age.stale ? " (stale)" : ""}</span>}
      </div>
      <div className="bc-ws-actions">
        {copied && <span role="status" className="bc-caption">Copied</span>}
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
