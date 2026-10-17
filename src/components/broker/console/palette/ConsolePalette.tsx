// ⌘K (spec §3): a modal palette that finds topics by name across every
// namespace in scope and opens them through the §4.2 rule. It reads only the
// non-loading topic lists (Invariant 9); a topic is loaded only after the user
// picks it and the workspace's open rule runs. Escape closes it alone: the
// drawer and the open confirm underneath yield Escape to a modal dialog.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { NAME_INDEX_CAPPED_SENTENCE, useNamespaceNameIndex } from "@/hooks/useNamespaceNameIndex";
import { openByFullName } from "@/lib/broker-console/open-topic";
import { INVALID_TOPIC_URI_SENTENCE, NOT_THIS_CONNECTION_SENTENCE, isMalformedTopicUri, verifyTopicUri } from "@/lib/broker-console/topic-uri";
import { parseTopicUri } from "@/lib/broker-console/topics-view";
import { parseBrokerFullTopicName } from "@/lib/broker-workspace";
import { InfoTip } from "../primitives/InfoTip";

interface Entry { id: string; label: string; detail: string; run(): void | Promise<void> }
interface Notice { text: string; info?: string }

const MAX_RESULTS = 50;

/** Lower is better: the short name exact, prefix, substring, fuzzy; then fuzzy over the whole label. */
function rank(label: string, shortName: string, query: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const short = shortName.toLowerCase();
  if (short === needle) return 0;
  if (short.startsWith(needle)) return 1;
  if (short.includes(needle)) return 2;
  if (fuzzy(shortName, needle)) return 3;
  if (label.toLowerCase().includes(needle)) return 4;
  return fuzzy(label, needle) ? 5 : null;
}
const shortNameOf = (fullName: string) => fullName.replace(/^[a-z-]+:\/\/[^/]+\/[^/]+\//, "");
const namespaceOf = (fullName: string) => fullName.replace(/^[a-z-]+:\/\//, "").split("/").slice(0, 2).join("/");

function fuzzy(text: string, query: string): boolean {
  let position = 0;
  const haystack = text.toLowerCase();
  for (const char of query.trim().toLowerCase()) {
    position = haystack.indexOf(char, position);
    if (position < 0) return false;
    position += 1;
  }
  return true;
}

export function ConsolePalette({ workspace, summaries, onClose, onRefresh, onNavigate }: {
  workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; onClose(): void; onRefresh(): void;
  /** Destination changes go through the page's navigation guard (unsaved Connections edits), not workspace.setDestination. */
  onNavigate(destination: ConsoleDestination): void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  // Callers pass inline callbacks and re-render every second; the ranking and the
  // scroll position must not depend on their identity, so the latest are read from a ref.
  const callbacks = useRef({ onClose, onRefresh, onNavigate });
  callbacks.current = { onClose, onRefresh, onNavigate };
  useEffect(() => () => { mounted.current = false; }, []);
  const id = useId();
  const { connection, scope } = workspace;
  const index = useNamespaceNameIndex(connection, true);
  const { openTopic, showTopicList } = workspace;

  // Closes only once the open rule has run, so a rejected open is reported here
  // rather than lost with an unmounted palette.
  // The promise settles with the open, so the busy guard holds for its whole length.
  const openFullName = (fullName: string): Promise<void> => new Promise((resolve) => {
    const started = openByFullName(connection, async (target) => {
      try { await openTopic(target); if (mounted.current) callbacks.current.onClose(); } finally { resolve(); }
    }, fullName, (message) => {
      if (mounted.current) setNotice({ text: `Could not open ${fullName}.`, info: message });
    });
    if (!started) {
      if (mounted.current) setNotice({ text: NOT_THIS_CONNECTION_SENTENCE });
      resolve();
    }
  });

  const uri = parseTopicUri(query);
  const malformed = isMalformedTopicUri(query, uri);
  const { entries, total } = useMemo<{ entries: Entry[]; total: number }>(() => {
    if (uri) {
      const only: Entry[] = [{ id: `uri:${uri.fullName}`, label: `Open ${uri.fullName}`, detail: "Checked against the topic lists", run: async () => {
        if (!connection || !parseBrokerFullTopicName(connection, uri.fullName)) { setNotice({ text: NOT_THIS_CONNECTION_SENTENCE }); return; }
        const verdict = await verifyTopicUri(connection.id, uri);
        if (!mounted.current) return;
        if (verdict.ok) await openFullName(uri.fullName);
        else setNotice({ text: verdict.sentence, info: verdict.info });
      } }];
      return { entries: only, total: 1 };
    }
    if (malformed) return { entries: [], total: 0 };
    const commands: Entry[] = [
      { id: "go:topics", label: "Go to Topics", detail: "Command", run: () => { callbacks.current.onClose(); callbacks.current.onNavigate("topics"); showTopicList(); } },
      { id: "go:subscriptions", label: "Go to Subscriptions", detail: "Command", run: () => { callbacks.current.onClose(); callbacks.current.onNavigate("subscriptions"); } },
      { id: "go:connections", label: "Go to Connections", detail: "Command", run: () => { callbacks.current.onClose(); callbacks.current.onNavigate("connections"); } },
      { id: "refresh", label: "Refresh topics", detail: "Command", run: () => { callbacks.current.onClose(); callbacks.current.onRefresh(); } },
    ];
    const seen = new Set<string>();
    const topic = (fullName: string, detail: string): Entry[] => (seen.has(fullName) ? [] : (seen.add(fullName), [{ id: `topic:${fullName}`, label: fullName, detail, run: () => openFullName(fullName) }]));
    // The live list of the current namespace wins over the cached index.
    const topics = [
      ...workspace.favorites.flatMap((ref) => topic(ref.fullName, "Favorite")),
      ...workspace.recents.flatMap((recent) => topic(recent.target.fullName, "Recent")),
      ...(summaries.data?.rows ?? []).flatMap((row) => topic(row.fullName, `${row.tenant}/${row.namespace}`)),
      ...index.names.flatMap((name) => topic(name.fullName, namespaceOf(name.fullName))),
    ];
    const scored = [...commands, ...topics].flatMap((entry, order) => {
      const score = rank(entry.label, entry.id.startsWith("topic:") ? shortNameOf(entry.label) : entry.label, query);
      return score === null ? [] : [{ entry, score, order }];
    });
    // Best match first; ties by namespace, then full name. With no query the source order (commands, favourites, recents) stands.
    if (query.trim()) scored.sort((a, b) => a.score - b.score || namespaceOf(a.entry.label).localeCompare(namespaceOf(b.entry.label)) || a.entry.label.localeCompare(b.entry.label));
    return { entries: scored.slice(0, MAX_RESULTS).map((row) => row.entry), total: scored.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, connection, workspace.favorites, workspace.recents, summaries.data, index.names, openTopic, showTopicList]);

  const current = Math.min(active, Math.max(0, entries.length - 1));
  // Keyboard navigation keeps the active option visible; keyed on the option itself so a
  // re-render or an index publish that leaves it in place never snaps the list back.
  const activeId = entries[current]?.id;
  useEffect(() => { document.getElementById(`${id}-${current}`)?.scrollIntoView?.({ block: "nearest" }); }, [id, current, activeId]);
  const choose = async (position: number) => {
    if (malformed) { setNotice({ text: INVALID_TOPIC_URI_SENTENCE }); return; }
    const entry = entries[position];
    if (!entry || busy.current) return;
    busy.current = true;
    setNotice(null);
    try { await entry.run(); } finally { busy.current = false; }
  };
  const move = (event: React.KeyboardEvent, step: number) => {
    if (!entries.length) return;
    event.preventDefault();
    setActive((current + step + entries.length) % entries.length);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="bc-palette" aria-labelledby={`${id}-title`} onClose={onClose}>
        <DialogTitle id={`${id}-title`} className="sr-only">Broker command palette</DialogTitle>
        <input role="combobox" aria-label="Search topics and commands" aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
          aria-activedescendant={entries.length ? `${id}-${current}` : undefined} value={query} autoComplete="off" className="bc-input"
          placeholder={scope ? "Find a topic or paste a topic URI" : undefined}
          onChange={(event) => { setQuery(event.target.value); setActive(0); setNotice(null); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown") move(event, 1);
            else if (event.key === "ArrowUp") move(event, -1);
            else if (event.key === "Enter") { event.preventDefault(); void choose(current); }
          }} />
        {notice && <p role="alert" className="bc-sentence" data-tone="red">{notice.text}{notice.info && <InfoTip label="Details">{notice.info}</InfoTip>}</p>}
        <div role="listbox" id={`${id}-list`} aria-label="Results" className="bc-palette-results">
          {entries.map((entry, position) => (
            <div key={entry.id} role="option" id={`${id}-${position}`} aria-selected={position === current} aria-label={`${entry.label} ${entry.detail}`}
              onPointerMove={() => setActive(position)} onClick={() => void choose(position)}>
              <span className="bc-mono">{entry.label}</span><small>{entry.detail}</small>
            </div>
          ))}
        </div>
        {total > entries.length && <p className="bc-sentence" data-tone="grey">{total - entries.length} more — refine the search</p>}
        {index.warming && <p className="bc-sentence" data-tone="grey">Indexing namespaces ({index.namespacesIndexed})…</p>}
        {!index.warming && index.error && <p className="bc-sentence" data-tone="amber">{index.error}{index.detail && <InfoTip label="Index details">{index.detail}</InfoTip>}</p>}
        {!index.warming && index.capped && <p className="bc-sentence" data-tone="grey">{NAME_INDEX_CAPPED_SENTENCE}</p>}
        {summaries.warnings.length > 0 && <p className="bc-sentence" data-tone="grey">Some topics may be missing from these lists.<InfoTip label="List warnings">{summaries.warnings.join(" ")}</InfoTip></p>}
      </DialogContent>
    </Dialog>
  );
}
