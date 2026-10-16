import type {
  JsonValue,
  NamespacePolicyDto,
  ObserveValue,
  PartitionedTopicStats,
  PublisherStats,
  SchemaObservationDto,
  StatsObservation,
  TopicDetail,
  TopicStats,
} from "@penguin/broker-contracts";
import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { formatBigCounter, formatNumber, formatText } from "./broker-value";
import {
  compareSchemaVersions,
  policyEvidenceFromObserve,
  type PolicyAvailability,
} from "@/lib/broker-phase-d";

export interface TopicObserveSectionsProps {
  detail: TopicDetail;
  /** Topic domain is carried from the selected row; it is not inferred from
   * an empty/unknown Observe response. */
  topicPersistent?: boolean;
  snapshotObservedAt?: string;
  snapshotSource?: string;
  partitionsOpen?: boolean;
  onOpenPartitions?: () => void;
}

type KnownObserve<T> = Extract<ObserveValue<T>, { status: "known" }>;

/**
 * Pure, read-only rendering for the B3 Observe sections. This component only
 * consumes the already captured TopicDetail snapshot: it has no callbacks,
 * client imports, effects, timers, or mutation controls.
 */
export function TopicObserveSections({
  detail,
  topicPersistent,
  snapshotObservedAt,
  snapshotSource,
  partitionsOpen = true,
  onOpenPartitions,
}: TopicObserveSectionsProps) {
  const domain = topicPersistent === undefined
    ? "unknown"
    : topicPersistent
      ? "persistent"
      : "non-persistent";
  return (
    <div className="flex flex-col gap-4" data-testid="topic-observe-sections">
      <div data-testid="topic-domain-note" className="text-xs text-muted-foreground">
        Topic domain: {domain}. Non-persistent topic discovery,
        partition metadata, schema, and namespace policy observations are independent; an unavailable field is
        shown with its explicit status and is never inferred from the topic domain.
      </div>
      {(snapshotSource || snapshotObservedAt) && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm" data-testid="topic-snapshot-provenance">
          {snapshotSource && <Metric label="Snapshot source" value={snapshotSource} />}
          {snapshotObservedAt && <Metric label="Snapshot observed at" value={snapshotObservedAt} />}
        </dl>
      )}
      <ProducersSection detail={detail} />
      <PartitionsSection
        detail={detail}
        partitionsOpen={partitionsOpen}
        onOpenPartitions={onOpenPartitions}
      />
      <SchemaSection detail={detail} />
      <PoliciesSection detail={detail} />
    </div>
  );
}

export function ProducersSection({ detail }: { detail: TopicDetail }) {
  const publishers = detail.stats.publishers;

  const sectionId = useId();
  return (
    <section aria-labelledby={sectionId} className="flex flex-col gap-2" role="region">
      <h2 id={sectionId} className="text-sm font-medium">
        Producers
      </h2>

      <h3 className="text-xs font-medium">Domain observation</h3>
      <ObserveValueFrame label="Non-persistent topic observation" value={detail.observe.nonPersistentTopics}>
        {(topics) =>
          topics.length === 0 ? (
            <div data-testid="non-persistent-topics-empty">No non-persistent topics reported</div>
          ) : (
            <ul>
              {topics.map((topic) => (
                <li key={topic}>{topic}</li>
              ))}
            </ul>
          )
        }
      </ObserveValueFrame>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <Metric label="Topic publish rate (msg/s)" value={formatNumber(detail.stats.msgRateIn)} />
      </dl>

      <h3 className="text-xs font-medium">Topic stats publishers</h3>
      <p className="text-xs text-muted-foreground">
        This list belongs to the captured Topic stats snapshot. Partitioned aggregate/per-partition rows are
        rendered independently below and do not reuse or duplicate these publisher entries.
      </p>

      {publishers === null ? (
        <div role="status">Unknown</div>
      ) : publishers.length === 0 ? (
        <div role="status">No producers reported</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="pr-4 font-normal">Producer</th>
                <th className="pr-4 font-normal">Producer ID</th>
                <th className="pr-4 font-normal">Address</th>
                <th className="pr-4 font-normal">Client</th>
                <th className="pr-4 font-normal">Access mode</th>
                <th className="pr-4 font-normal">Publish rate</th>
                <th className="pr-4 font-normal">Throughput</th>
                <th className="pr-4 font-normal">Average size</th>
                <th className="pr-4 font-normal">Metadata</th>
              </tr>
            </thead>
            <tbody>
              {publishers.map((publisher, index) => (
                <PublisherRow key={publisherKey(publisher, index)} publisher={publisher} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PublisherRow({ publisher }: { publisher: PublisherStats }) {
  return (
    <tr>
      <td className="pr-4">{formatText(publisher.producerName)}</td>
      <td className="pr-4">{safeJson(publisher.producerId)}</td>
      <td className="pr-4">{formatText(publisher.address)}</td>
      <td className="pr-4">{formatText(publisher.clientVersion)}</td>
      <td className="pr-4">{formatText(publisher.accessMode)}</td>
      <td className="pr-4">{formatNumber(publisher.msgRateIn)}</td>
      <td className="pr-4">{formatNumber(publisher.msgThroughputIn)}</td>
      <td className="pr-4">{formatNumber(publisher.averageMsgSize)}</td>
      <td className="pr-4">{safeJson(publisher.metadata)}</td>
    </tr>
  );
}

function publisherKey(publisher: PublisherStats, index: number): string {
  return `${publisher.producerName ?? "unknown"}-${publisher.producerId === null ? "null" : safeJson(publisher.producerId)}-${index}`;
}

export function PartitionsSection({
  detail,
  partitionsOpen,
  onOpenPartitions,
}: {
  detail: TopicDetail;
  partitionsOpen: boolean;
  onOpenPartitions?: () => void;
}) {
  const sectionId = useId();
  return (
    <section aria-labelledby={sectionId} className="flex flex-col gap-2" role="region">
      <h2 id={sectionId} className="text-sm font-medium">
        Partitions
      </h2>

      {!partitionsOpen && (
        <div className="flex items-center gap-2 text-sm" data-testid="partitions-on-demand">
          <span>Partition details are not sampled until this view is opened.</span>
          {onOpenPartitions && (
            <Button type="button" size="sm" variant="outline" onClick={onOpenPartitions}>
              Load partition details
            </Button>
          )}
        </div>
      )}

      <ObserveValueFrame label="Partition metadata" value={detail.observe.partitionMetadata}>
        {(metadata) => (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <Metric label="Declared partitions" value={formatOptionalNumber(metadata.partitions)} />
            <Metric label="Deleted" value={formatOptionalBoolean(metadata.deleted)} />
          </dl>
        )}
      </ObserveValueFrame>

      <ObserveValueFrame label="Partitioned stats" value={detail.observe.partitionedStats}>
        {(partitioned) => <PartitionedStatsBody value={partitioned} />}
      </ObserveValueFrame>
    </section>
  );
}

function PartitionedStatsBody({ value }: { value: PartitionedTopicStats }) {
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <Metric label="Mode" value={value.mode === "perPartition" ? "per-partition" : value.mode} />
        <Metric label="Partition count" value={formatOptionalNumber(value.partitionCount)} />
        <Metric label="Returned partition count" value={formatOptionalNumber(value.returnedPartitionCount)} />
      </dl>

      <div className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">aggregate</h3>
        {value.aggregate === null ? <div>Unknown</div> : <StatsSnapshot stats={value.aggregate} />}
      </div>

      <div className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">per-partition</h3>
        {value.perPartition === null ? (
          <div>Unknown</div>
        ) : Object.keys(value.perPartition).length === 0 ? (
          <div>No per-partition rows reported</div>
        ) : (
          Object.entries(value.perPartition).map(([partition, stats]) => (
            <div key={partition} className="border-l pl-2">
              <h4 className="text-xs">{partition}</h4>
              <StatsSnapshot stats={stats} />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function StatsSnapshot({ stats }: { stats: TopicStats }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
      <Metric label="Msg rate in (msg/s)" value={formatNumber(stats.msgRateIn)} />
      <Metric label="Throughput in (B/s)" value={formatNumber(stats.msgThroughputIn)} />
      <Metric label="Msg in counter" value={formatBigCounter(stats.msgInCounter)} />
      <Metric label="Msg out counter" value={formatBigCounter(stats.msgOutCounter)} />
    </dl>
  );
}

export function SchemaSection({ detail }: { detail: TopicDetail }) {
  const sectionId = useId();
  return (
    <section aria-labelledby={sectionId} className="flex flex-col gap-2" role="region">
      <h2 id={sectionId} className="text-sm font-medium">
        Schema
      </h2>
      <SchemaObservation label="Latest schema" value={detail.observe.latestSchema} />
      <SchemaObservation label="Schema version" value={detail.observe.schemaVersion} />
      <SchemaDiffSection latest={detail.observe.latestSchema} version={detail.observe.schemaVersion} />
    </section>
  );
}

function SchemaDiffSection({
  latest,
  version,
}: {
  latest: ObserveValue<SchemaObservationDto>;
  version: ObserveValue<SchemaObservationDto>;
}) {
  if (latest.status !== "known" || version.status !== "known") {
    return (
      <div className="flex flex-col gap-1 text-sm" data-testid="schema-diff">
        <h3 className="text-xs font-medium">Version diff (local comparison)</h3>
        <div className="text-muted-foreground">
          A local diff is unavailable until both schema observations are known; this does not probe another Broker endpoint.
        </div>
      </div>
    );
  }

  const differences = compareSchemaVersions(latest.value, version.value);
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="schema-diff">
      <h3 className="text-xs font-medium">Version diff (local comparison)</h3>
      {differences.length === 0 ? (
        <div className="text-muted-foreground">No differences found in the captured schema observations.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" aria-label="Schema version diff">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="pr-4 font-normal">Path</th>
                <th className="pr-4 font-normal">Change</th>
                <th className="pr-4 font-normal">Before</th>
                <th className="pr-4 font-normal">After</th>
              </tr>
            </thead>
            <tbody>
              {differences.map((difference) => (
                <tr key={`${difference.path}-${difference.kind}`}>
                  <td className="pr-4 font-mono text-xs">{difference.path}</td>
                  <td className="pr-4">{difference.kind}</td>
                  <td className="max-w-sm break-words pr-4 text-xs">{safeJsonOrUnset(difference.before)}</td>
                  <td className="max-w-sm break-words pr-4 text-xs">{safeJsonOrUnset(difference.after)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        This is a deterministic comparison of two captured responses. It is not evidence that the Broker supports arbitrary version enumeration.
      </p>
    </div>
  );
}

function SchemaObservation({
  label,
  value,
}: {
  label: string;
  value: ObserveValue<SchemaObservationDto>;
}) {
  return (
    <ObserveValueFrame label={label} value={value}>
      {(schema) => (
        <div className="flex flex-col gap-1 text-sm">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
            <Metric label="Requested version" value={schema.requestedVersion ?? "Unknown"} />
            <Metric label="Reported version" value={schema.reportedVersion ?? "Unknown"} />
          </dl>
          <JsonBlock label="Raw schema" value={schema.raw} />
        </div>
      )}
    </ObserveValueFrame>
  );
}

export function PoliciesSection({ detail }: { detail: TopicDetail }) {
  const sectionId = useId();
  return (
    <section aria-labelledby={sectionId} className="flex flex-col gap-2" role="region">
      <h2 id={sectionId} className="text-sm font-medium">
        Namespace Policies
      </h2>
      <PolicyObservation label="Retention" value={detail.observe.namespaceRetention} />
      <PolicyObservation label="Message TTL" value={detail.observe.namespaceMessageTtl} />
      <PolicyObservation label="Backlog quota map" value={detail.observe.namespaceBacklogQuotaMap} />
      <PolicyLayerEvidence detail={detail} />
    </section>
  );
}

function PolicyLayerEvidence({ detail }: { detail: TopicDetail }) {
  const namespace = policyEvidenceFromObserve(detail.observe.namespaceRetention);
  const rows: Array<{ layer: string; availability: PolicyAvailability; reason: string }> = [
    {
      layer: "Topic",
      availability: "unknown",
      reason: "No topic-level policy was returned by the Phase B observe contract.",
    },
    {
      layer: "Namespace",
      availability: namespace.availability,
      reason: namespace.reason ?? "Namespace policy observation is available for this kind.",
    },
    {
      layer: "Broker default",
      availability: "unknown",
      reason: "Broker default policy was not requested or returned.",
    },
    {
      layer: "Effective",
      availability: "unknown",
      reason: "Effective value is not inferred from partial layers.",
    },
  ];

  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="policy-layer-evidence">
      <h3 className="text-xs font-medium">Policy layer evidence</h3>
      <p className="text-xs text-muted-foreground">
        Source layer and availability are separate dimensions; an unknown effective value is not a computed default.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm" aria-label="Policy layer evidence">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th className="pr-4 font-normal">Layer</th>
              <th className="pr-4 font-normal">Availability</th>
              <th className="pr-4 font-normal">Reason</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.layer}>
                <td className="pr-4">{row.layer}</td>
                <td className="pr-4">{row.availability}</td>
                <td className="max-w-md break-words pr-4 text-xs text-muted-foreground">{row.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PolicyObservation({
  label,
  value,
}: {
  label: string;
  value: ObserveValue<NamespacePolicyDto>;
}) {
  return (
    <ObserveValueFrame label={label} value={value}>
      {(policy) => (
        <div className="flex flex-col gap-1 text-sm">
          <Metric label="Scope" value={policy.scope} />
          <Metric label="Kind" value={policy.kind} />
          <JsonBlock label="Raw policy" value={policy.raw} />
        </div>
      )}
    </ObserveValueFrame>
  );
}

function ObserveValueFrame<T>({
  label,
  value,
  children,
}: {
  label: string;
  value: ObserveValue<T>;
  children: (value: T) => ReactNode;
}) {
  if (value.status !== "known") {
    return (
      <div className="flex flex-col gap-1 text-sm" data-observe-status={value.status}>
        <h3 className="text-xs font-medium">{label}</h3>
        <dl className="grid grid-cols-2 gap-x-4">
          <Metric label="Status" value={value.status} />
          <Metric label="Reason" value={value.reason} />
        </dl>
      </div>
    );
  }

  const knownValue = value as KnownObserve<T>;
  const nested = statsObservation(knownValue.value);
  const coverage = knownValue.coverage ?? coverageFrom(knownValue.value);

  return (
    <div className="flex flex-col gap-1 text-sm" data-observe-status="known">
      <h3 className="text-xs font-medium">{label}</h3>
      <dl className="broker-observe-evidence-grid grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        <Metric label="Status" value="known" />
        <Metric label="Freshness" value={knownValue.freshness} />
        {nested && <Metric label="Source" value={nested.source} />}
        <Metric label="Observed at" value={knownValue.observedAt} />
        {knownValue.freshness === "stale" && (
          <Metric label="Age" value={`${knownValue.ageMs.toLocaleString()} ms`} />
        )}
        {knownValue.freshness !== "live" && <Metric label="Freshness reason" value={knownValue.reason} />}
        {nested &&
          Object.entries(nested.units).map(([field, unit]) => (
            <Metric key={field} label={`Unit: ${field}`} value={unit} />
          ))}
      </dl>
      {nested && nested.observedAt !== knownValue.observedAt && (
        <Metric label="Broker sample at" value={nested.observedAt} />
      )}
      {nested && Object.keys(nested.units).length > 0 && (
        <Metric
          label="Units"
          value={Object.entries(nested.units).map(([field, unit]) => `${field}=${unit}`).join(", ")}
        />
      )}
      <Coverage value={coverage} />
      {children(knownValue.value)}
    </div>
  );
}

function Coverage({ value }: { value: { covered: number; total: number; failed: string[] } | null | undefined }) {
  if (value === null || value === undefined) return null;
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="observe-coverage">
      <Metric label="Coverage" value={`${value.covered} / ${value.total} covered`} />
      {value.failed.length > 0 && (
        <div>
          <span className="text-xs text-muted-foreground">Failed partitions: </span>
          {value.failed.join(", ")}
        </div>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  const timestamp = (label === "Observed at" || label === "Broker sample at") && Number.isFinite(Date.parse(value));
  return (
    <div className={`flex min-w-0 flex-col${timestamp ? " broker-observe-time" : ""}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>{timestamp ? <time dateTime={value} title={value}>{new Date(value).toLocaleString()}</time> : value}</dd>
    </div>
  );
}

function JsonBlock({ label, value }: { label: string; value: JsonValue }) {
  return (
    <div className="flex flex-col">
      <span className="text-xs text-muted-foreground">{label}</span>
      <pre className="overflow-x-auto whitespace-pre-wrap">{safeJson(value)}</pre>
    </div>
  );
}

function formatOptionalNumber(value: number | null): string {
  return value === null ? "Unknown" : String(value);
}

function formatOptionalBoolean(value: boolean | null): string {
  return value === null ? "Unknown" : value ? "Yes" : "No";
}

function safeJson(value: JsonValue): string {
  try {
    return JSON.stringify(value, null, 2) ?? "Unknown";
  } catch {
    return "Unable to render raw JSON";
  }
}

function safeJsonOrUnset(value: JsonValue | undefined): string {
  return value === undefined ? "unset" : safeJson(value);
}

function statsObservation(value: unknown): StatsObservation | null {
  if (!isRecord(value) || !isRecord(value.observation)) return null;
  const observation = value.observation;
  if (typeof observation.source !== "string" || typeof observation.observedAt !== "string") return null;
  if (!isRecord(observation.units)) return null;
  return {
    source: observation.source,
    observedAt: observation.observedAt,
    units: Object.fromEntries(
      Object.entries(observation.units).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
  };
}

function coverageFrom(value: unknown): { covered: number; total: number; failed: string[] } | null {
  if (!isRecord(value) || !isRecord(value.coverage)) return null;
  const coverage = value.coverage;
  if (
    typeof coverage.covered !== "number" ||
    typeof coverage.total !== "number" ||
    !Array.isArray(coverage.failed) ||
    coverage.failed.some((item) => typeof item !== "string")
  ) {
    return null;
  }
  return {
    covered: coverage.covered,
    total: coverage.total,
    failed: coverage.failed as string[],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
