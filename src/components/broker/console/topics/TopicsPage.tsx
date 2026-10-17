import { useEffect, useMemo, useRef, useState } from "react";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { openByFullName } from "@/lib/broker-console/open-topic";
import { INVALID_TOPIC_URI_SENTENCE, NOT_THIS_CONNECTION_SENTENCE, isMalformedTopicUri, verifyTopicUri } from "@/lib/broker-console/topic-uri";
import { namesOnlySentence, refreshFailedSentence, type Sentence } from "@/lib/broker-console/topics-sentences";
import { applyTopicsFilters, buildRowViews, computeKpis } from "@/lib/broker-console/topics-view";
import type { TopicsFilters, TopicsSortColumn } from "@/lib/broker-console/workspace-state";
import { parseBrokerFullTopicName } from "@/lib/broker-workspace";
import { InfoTip } from "../primitives/InfoTip";
import { KpiRow } from "./KpiRow";
import { TopicsFilterBar } from "./TopicsFilterBar";
import { TopicsHeader } from "./TopicsHeader";
import { TopicsTable } from "./TopicsTable";

function SentenceLine({ line, label, role }: { line: Sentence; label: string; role?: "alert" }) {
  return <p className="bc-sentence" data-tone={line.tone} role={role}>{line.text}{line.info && <InfoTip label={label}>{line.info}</InfoTip>}</p>;
}

export function TopicsPage({ workspace, summaries, nowMs, onCreateTopic }: {
  workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number; onCreateTopic(): void;
}) {
  const { connection, scope } = workspace;
  // The outcome of the last open or URI check; cleared when the filter changes.
  const [notice, setNotice] = useState<Sentence | null>(null);
  const [verifying, setVerifying] = useState(false);
  const verifyToken = useRef(0);
  useEffect(() => () => { verifyToken.current += 1; }, []);
  const favorites = useMemo(() => new Set(workspace.favorites.map((ref) => ref.fullName)), [workspace.favorites]);
  const views = useMemo(() => (summaries.data ? buildRowViews(summaries.data, summaries.topicSamples, favorites, nowMs) : []), [summaries.data, summaries.topicSamples, favorites, nowMs]);

  if (!connection || !scope) {
    return (
      <div className="bc-page" aria-label="Topics">
        <p className="bc-sentence" data-tone="grey">Choose a connection to see its topics.</p>
        <button type="button" className="bc-button" onClick={() => workspace.setDestination("connections")}>Open Connections</button>
      </div>
    );
  }

  const query = applyTopicsFilters(views, scope.filters);
  const kpis = computeKpis(views);
  // Anything the user moves on from (filter, tenant, namespace) invalidates an in-flight check or open.
  const resetOutcome = () => {
    verifyToken.current += 1;
    setVerifying(false);
    setNotice(null);
  };
  const open = (fullName: string) => {
    const epoch = verifyToken.current;
    const started = openByFullName(connection, workspace.openTopic, fullName, (message) => {
      if (verifyToken.current === epoch) setNotice({ tone: "red", text: `Could not open ${fullName}.`, info: message });
    });
    if (!started) setNotice({ tone: "red", text: NOT_THIS_CONNECTION_SENTENCE });
  };
  const setFilters = (filters: TopicsFilters) => {
    resetOutcome();
    workspace.setScope({ filters });
  };
  const onSort = (column: TopicsSortColumn) => {
    const current = scope.filters.sort;
    const direction = current.column === column ? (current.direction === "asc" ? "desc" : "asc") : column === "name" ? "asc" : "desc";
    setFilters({ ...scope.filters, sort: { column, direction } });
  };
  async function verifyAndOpen() {
    const uri = query.uri;
    if (!uri || !connection || !parseBrokerFullTopicName(connection, uri.fullName)) return;
    const token = ++verifyToken.current;
    setVerifying(true);
    setNotice(null);
    const verdict = await verifyTopicUri(connection.id, uri);
    if (verifyToken.current !== token) return;
    setVerifying(false);
    if (verdict.ok) open(uri.fullName);
    else setNotice({ tone: "red", text: verdict.sentence, info: verdict.info });
  }

  const data = summaries.data;
  const lines: Sentence[] = [];
  if (!scope.namespace) lines.push({ tone: "grey", text: "Choose a namespace." });
  if (!data && summaries.error) lines.push({ tone: "red", text: "Topics are unavailable.", info: summaries.error });
  if (data && summaries.error) lines.push(refreshFailedSentence(summaries.observedAtMs, nowMs, summaries.error));
  else if (data) {
    const names = namesOnlySentence(data.snapshot, data.statsUpdateFrequency, nowMs);
    if (names) lines.push(names);
  }
  if (summaries.autoRefresh === "stoppedAuth") lines.push({ tone: "red", text: "Auto-refresh stopped: access was denied.", info: summaries.error ?? undefined });
  if (summaries.warnings.length > 0) lines.push({ tone: "grey", text: "Some details are unavailable.", info: summaries.warnings.join(" ") });
  if (data && data.rows.length === 0) lines.push({ tone: "grey", text: `No topics in ${scope.tenant}/${scope.namespace}.` });
  const malformed = isMalformedTopicUri(scope.filters.text, query.uri);

  return (
    <div className="bc-page" aria-label="Topics">
      <TopicsHeader connection={connection} tenant={scope.tenant} namespace={scope.namespace}
        onScope={(tenant, namespace) => { resetOutcome(); workspace.setScope({ tenant, namespace }); }} observedAtMs={summaries.observedAtMs}
        nowMs={nowMs} refreshing={summaries.refreshing} onRefresh={summaries.refresh} onCreateTopic={onCreateTopic} />
      {data && <KpiRow kpis={kpis} frequency={data.statsUpdateFrequency} rateChangedAtMs={summaries.rateChangedAtMs} nowMs={nowMs} />}
      <TopicsFilterBar filters={scope.filters} onChange={setFilters} caption={query.caption} />
      {lines.map((line, index) => <SentenceLine key={index} line={line} label="Details" />)}
      {malformed && <p className="bc-sentence" data-tone="grey">{INVALID_TOPIC_URI_SENTENCE}</p>}
      {query.uri && query.views.length === 0 && (
        <div className="bc-uri-open">
          <button type="button" className="bc-button" disabled={verifying} onClick={() => void verifyAndOpen()}>Open {query.uri.fullName}</button>
        </div>
      )}
      {notice && <SentenceLine line={notice} label="Verification" role="alert" />}
      <TopicsTable views={query.views} sort={scope.filters.sort} onSort={onSort} onOpen={(view) => open(view.row.fullName)}
        onToggleFavorite={(view) => { const target = parseBrokerFullTopicName(connection, view.row.fullName); if (target) workspace.toggleFavorite(target); }}
        rowHeight={workspace.density === "comfortable" ? 44 : 36} />
    </div>
  );
}
