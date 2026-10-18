// The collapsed Overview sections (spec §4.2). Ledger and partition detail are
// read only while their section is open (Invariant 9, Ruling E12): opening asks
// the hook through `onOpenChange`, closing or leaving the tab withdraws it.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ObserveValue, ObservedTopicWorkspace, TopicStats } from "@penguin/broker-contracts";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { BACKLOG_INFO, backlogValue, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { ProducersList } from "./ProducersList";

export function Disclosure({ title, onOpenChange, children }: { title: string; onOpenChange?(open: boolean): void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const openRef = useRef(false);
  openRef.current = open;
  // An open section's need is withdrawn whenever this section stops owning it:
  // on unmount (leaving the tab) and when `onOpenChange` appears or disappears
  // (e.g. the topic turns out to be partitioned). Never asks for anything new.
  const owns = onOpenChange !== undefined;
  useEffect(() => {
    if (!onOpenChange) return undefined;
    return () => { if (openRef.current) onOpenChange(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owns]);
  const toggle = () => { setOpen(!open); onOpenChange?.(!open); };
  return (
    <section className="bc-ws-details">
      <h2 className="bc-ws-details-title">
        <button type="button" className="bc-disclosure" aria-expanded={open} aria-controls={id} onClick={toggle}>{title}</button>
      </h2>
      <div id={id} hidden={!open}>{children}</div>
    </section>
  );
}

export function ProducersSection({ data }: { data: ObservedTopicWorkspace }) {
  return <Disclosure title="Producers"><ProducersList publishers={data.stats.publishers} /></Disclosure>;
}

/** The largest backlog of a partition's subscriptions; one unknown makes it unknown, never 0. */
export function partitionBacklog(stats: TopicStats): DisplayValue {
  const backlogs = (stats.subscriptions ?? []).map((sub) => sub.msgBacklog);
  if (backlogs.some((value) => value === null || value === undefined)) return { kind: "unavailable", reason: "A subscription's backlog is unknown." };
  return backlogValue(Math.max(0, ...(backlogs as number[])));
}

function observeSentence<T>(observed: ObserveValue<T> | undefined, pending: string): { value: T } | { node: ReactNode } {
  if (!observed || observed.status === "notRequested") return { node: <p className="bc-sentence" data-tone="grey">{pending}</p> };
  if (observed.status === "known") return { value: observed.value };
  return { node: <p className="bc-sentence" data-tone="red" role="alert">{observed.reason}</p> };
}

export function PartitionsSection({ entry, partitioned, onOpenChange }: { entry: WorkspaceRuntimeEntry; partitioned: boolean; onOpenChange(open: boolean): void }) {
  const read = observeSentence(entry.sections.partitionedStats, "Reading partition detail…");
  const perPartition = "value" in read ? read.value.perPartition : null;
  return (
    <Disclosure title="Partitions" onOpenChange={partitioned ? onOpenChange : undefined}>
      {!partitioned ? <p className="bc-sentence" data-tone="grey">Not partitioned.</p>
        : "node" in read ? read.node
        : perPartition === null ? <p className="bc-sentence" data-tone="grey">Per-partition stats were not returned.</p>
        : (
          <table className="bc-table" aria-label="Partitions">
            <thead><tr><th>Partition</th><th className="bc-num">Backlog<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></th></tr></thead>
            <tbody>{Object.entries(perPartition).map(([name, stats]) => (
              <tr key={name}><td className="bc-mono">{name.split("/").pop()}</td><td className="bc-num"><MetricValue label="Backlog" value={partitionBacklog(stats)} /></td></tr>
            ))}</tbody>
          </table>
        )}
    </Disclosure>
  );
}

export function LedgerSection({ entry, partitioned, onOpenChange }: { entry: WorkspaceRuntimeEntry; partitioned: boolean; onOpenChange(open: boolean): void }) {
  const read = observeSentence(entry.internal ?? undefined, "Reading ledger detail…");
  const ledger = "value" in read ? read.value : null;
  return (
    <Disclosure title="Ledger" onOpenChange={partitioned ? undefined : onOpenChange}>
      {partitioned ? <p className="bc-sentence" data-tone="grey">Ledger detail is not read for a partitioned topic in Phase 1.</p>
        : !ledger ? ("node" in read ? read.node : null)
        : (
          <dl className="bc-dl">
            <dt>Entries added</dt><dd className="bc-num">{ledger.entriesAddedCounter ?? "—"}</dd>
            <dt>Entries</dt><dd className="bc-num">{ledger.numberOfEntries ?? "—"}</dd>
            <dt>Last confirmed</dt><dd className="bc-mono">{ledger.lastConfirmedEntry ? `${ledger.lastConfirmedEntry.ledgerId}:${ledger.lastConfirmedEntry.entryId}` : "—"}</dd>
            <dt>Cursors</dt><dd className="bc-num">{ledger.cursors.length}</dd>
          </dl>
        )}
    </Disclosure>
  );
}
