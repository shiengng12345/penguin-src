import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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
import { TopicObserveSections } from "../TopicObserveSections";

const observedAt = "2026-09-18T08:30:00.000Z";

const stats: TopicStats = {
  msgRateIn: 0,
  msgRateOut: 0,
  msgThroughputIn: 0,
  msgThroughputOut: 0,
  averageMsgSize: 0,
  storageSize: "18446744073709551615",
  backlogSize: "0",
  msgInCounter: "9007199254740993",
  msgOutCounter: "18446744073709551615",
  ownerBroker: "broker-1",
  publishers: [],
  oldestBacklogMessageAge: { state: "noBacklog" },
  subscriptions: [],
  statsRequestScope: {
    preciseBacklog: true,
    subscriptionBacklogSize: true,
    earliestTimeInBacklog: true,
    excludePublishers: false,
    excludeConsumers: false,
  },
};

const partitionObservation: StatsObservation = {
  source: "adminRest",
  units: {
    msgRateIn: "msg/s",
    msgThroughputIn: "B/s",
  },
  observedAt,
};

function known<T>(
  value: T,
  extra: Partial<Extract<ObserveValue<T>, { status: "known" }>> = {},
): ObserveValue<T> {
  return {
    status: "known" as const,
    value,
    observedAt,
    freshness: "live" as const,
    ...extra,
  } as ObserveValue<T>;
}

function unavailable<T>(status: Exclude<ObserveValue<T>["status"], "known">, reason: string): ObserveValue<T> {
  return { status, reason } as ObserveValue<T>;
}

function schema(raw: JsonValue): SchemaObservationDto {
  return { requestedVersion: null, reportedVersion: "7", raw };
}

function policy(kind: NamespacePolicyDto["kind"], raw: JsonValue): NamespacePolicyDto {
  return { scope: "namespace", kind, raw };
}

function makeDetail(overrides: Partial<TopicDetail> = {}): TopicDetail {
  const partitioned: PartitionedTopicStats = {
    mode: "perPartition",
    partitionCount: 2,
    returnedPartitionCount: 2,
    aggregate: null,
    perPartition: {
      "persistent://public/default/orders-partition-0": stats,
      "persistent://public/default/orders-partition-1": {
        ...stats,
        msgInCounter: "2",
        msgOutCounter: "3",
      },
    },
    coverage: { covered: 2, total: 3, failed: ["partition-2"] },
    observation: partitionObservation,
  };

  return {
    topic: "persistent://public/default/orders",
    stats,
    internal: {
      entriesAddedCounter: "0",
      numberOfEntries: 0,
      lastConfirmedEntry: null,
      cursors: [],
    },
    anomalies: [],
    indeterminate: [],
    observe: {
      nonPersistentTopics: known([]),
      partitionMetadata: known({ partitions: 2, deleted: false }),
      partitionedStats: known(partitioned),
      latestSchema: known(schema({ type: "JSON", fields: [{ name: "id" }] })),
      schemaVersion: known(schema({ version: 7, fields: [] })),
      namespaceRetention: known(policy("retention", { retentionTimeInMinutes: 60 })),
      namespaceMessageTtl: known(policy("messageTtl", { messageTTLInSeconds: 300 })),
      namespaceBacklogQuotaMap: known(policy("backlogQuotaMap", { destination_storage: { limit: 10 } })),
    },
    ...overrides,
  };
}

describe("TopicObserveSections", () => {
  it("shows envelope provenance without inventing a source for nested observations", () => {
    render(
      <TopicObserveSections
        detail={makeDetail()}
        snapshotSource="pulsar-admin-rest"
        snapshotObservedAt={observedAt}
      />,
    );
    const provenance = screen.getByTestId("topic-snapshot-provenance");
    expect(within(provenance).getByText("pulsar-admin-rest")).toBeInTheDocument();
    expect(within(provenance).getByText(observedAt)).toBeInTheDocument();
  });

  it("does not infer persistent domain when the caller omits the domain", () => {
    render(<TopicObserveSections detail={makeDetail()} />);
    expect(screen.getByTestId("topic-domain-note")).toHaveTextContent("Topic domain: unknown");
  });

  it("renders the four read-only sections and does not expose consumer or write controls", () => {
    const { container } = render(<TopicObserveSections detail={makeDetail()} />);

    expect(screen.getByRole("heading", { name: "Producers" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Partitions" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Schema" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Namespace Policies" })).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/consumer/i)).not.toBeInTheDocument();
    expect(container.querySelectorAll("button, input, textarea, select")).toHaveLength(0);
  });

  it("renders publisher null and empty distinctly without inventing producer rows", () => {
    const { rerender } = render(<TopicObserveSections detail={makeDetail()} />);
    const producers = screen.getByRole("region", { name: "Producers" });
    expect(within(producers).getByText("No producers reported")).toBeInTheDocument();

    rerender(
      <TopicObserveSections
        detail={makeDetail({ stats: { ...stats, publishers: null } })}
      />,
    );
    expect(within(screen.getByRole("region", { name: "Producers" })).getByText("Unknown")).toBeInTheDocument();
  });

  it("renders a publisher row without fabricating null fields", () => {
    const publisher: PublisherStats = {
      producerId: "producer-7",
      producerName: "orders-writer",
      address: null,
      clientVersion: "3.0.0",
      accessMode: "Shared",
      msgRateIn: 0,
      msgThroughputIn: null,
      averageMsgSize: null,
      connectedSince: null,
      metadata: { team: "payments" },
    };
    render(<TopicObserveSections detail={makeDetail({ stats: { ...stats, publishers: [publisher] } })} />);
    const producers = screen.getByRole("region", { name: "Producers" });
    expect(within(producers).getByText("orders-writer")).toBeInTheDocument();
    expect(within(producers).getAllByText("Unknown").length).toBeGreaterThanOrEqual(3);
    expect(within(producers).getByText('"producer-7"')).toBeInTheDocument();
    expect(within(producers).getByText(/payments/)).toBeInTheDocument();
  });

  it("shows known freshness, source, observation time, coverage, failed partitions and units", () => {
    render(<TopicObserveSections detail={makeDetail()} />);
    const partitions = screen.getByRole("region", { name: "Partitions" });
    expect(within(partitions).getAllByText("live").length).toBeGreaterThanOrEqual(1);
    expect(within(partitions).getAllByText("adminRest").length).toBeGreaterThanOrEqual(1);
    expect(within(partitions).getAllByTitle(observedAt).length).toBeGreaterThanOrEqual(1);
    expect(within(partitions).getAllByTitle(observedAt)[0]).toHaveAttribute("datetime", observedAt);
    expect(within(partitions).getByText("2 / 3 covered")).toBeInTheDocument();
    expect(within(partitions).getByText("partition-2")).toBeInTheDocument();
    expect(within(partitions).getByText("msg/s")).toBeInTheDocument();
  });

  it("renders aggregate and per-partition values independently without summing them", () => {
    const aggregate: TopicStats = { ...stats, msgInCounter: "100", msgOutCounter: "200" };
    render(
      <TopicObserveSections
        detail={makeDetail({
          observe: {
            ...makeDetail().observe,
            partitionedStats: known({
              mode: "aggregate",
              partitionCount: 2,
              returnedPartitionCount: 1,
              aggregate,
              perPartition: { "orders-partition-0": { ...stats, msgInCounter: "40", msgOutCounter: "60" } },
              coverage: { covered: 1, total: 2, failed: ["orders-partition-1"] },
              observation: partitionObservation,
            }),
          },
        })}
      />,
    );
    const partitions = screen.getByRole("region", { name: "Partitions" });
    expect(within(partitions).getAllByText("aggregate").length).toBeGreaterThanOrEqual(1);
    expect(within(partitions).getAllByText("per-partition").length).toBeGreaterThanOrEqual(1);
    expect(within(partitions).getByText("100")).toBeInTheDocument();
    expect(within(partitions).getByText("40")).toBeInTheDocument();
    expect(within(partitions).queryByText("140")).not.toBeInTheDocument();
    expect(within(partitions).queryByText("260")).not.toBeInTheDocument();
  });

  it.each([
    ["unknown", "broker omitted observe data"],
    ["notRequested", "caller did not request this capability"],
    ["unsupported", "broker version does not support this endpoint"],
    ["forbidden", "ACL denied the read"],
    ["unauthorized", "credentials were rejected"],
  ] as const)("renders %s with its status and reason", (status, reason) => {
    render(
      <TopicObserveSections
        detail={makeDetail({
          observe: {
            ...makeDetail().observe,
            partitionedStats: unavailable(status, reason),
          },
        })}
      />,
    );
    const partitions = screen.getByRole("region", { name: "Partitions" });
    expect(within(partitions).getByText(status)).toBeInTheDocument();
    expect(within(partitions).getByText(reason)).toBeInTheDocument();
    expect(within(partitions).queryByText("0 / 0 covered")).not.toBeInTheDocument();
  });

  it.each([
    ["live", undefined],
    ["stale", "snapshot is 30 seconds old"],
    ["skewed", "broker clock is ahead"],
  ] as const)("keeps known %s freshness distinct", (freshness, reason) => {
    const value =
      freshness === "stale"
        ? known([], { freshness, ageMs: 30_000, reason })
        : freshness === "skewed"
          ? known([], { freshness, reason })
          : known([]);
    render(
      <TopicObserveSections
        detail={makeDetail({ observe: { ...makeDetail().observe, nonPersistentTopics: value } })}
      />,
    );
    const producers = screen.getByRole("region", { name: "Producers" });
    expect(within(producers).getByText(freshness)).toBeInTheDocument();
    if (reason) expect(within(producers).getByText(reason)).toBeInTheDocument();
  });

  it("renders known null fields and an explicitly empty partition map without treating either as unavailable status", () => {
    render(
      <TopicObserveSections
        detail={makeDetail({
          observe: {
            ...makeDetail().observe,
            partitionMetadata: known({ partitions: null, deleted: null }),
            partitionedStats: known({
              mode: "perPartition",
              partitionCount: null,
              returnedPartitionCount: 0,
              aggregate: null,
              perPartition: {},
              coverage: { covered: 0, total: 0, failed: [] },
              observation: partitionObservation,
            }),
          },
        })}
      />,
    );
    const partitions = screen.getByRole("region", { name: "Partitions" });
    expect(within(partitions).getAllByText("Unknown").length).toBeGreaterThanOrEqual(2);
    expect(within(partitions).getByText("0 / 0 covered")).toBeInTheDocument();
    expect(within(partitions).queryByText("unsupported")).not.toBeInTheDocument();
  });

  it("renders schema and policy raw payloads as safe JSON, including null version fields", () => {
    render(<TopicObserveSections detail={makeDetail()} />);
    const schemaSection = screen.getByRole("region", { name: "Schema" });
    expect(within(schemaSection).getByText(/\"type\": \"JSON\"/)).toBeInTheDocument();
    expect(within(schemaSection).getAllByText("Unknown").length).toBeGreaterThanOrEqual(1);
    expect(within(schemaSection).getAllByText("7").length).toBeGreaterThanOrEqual(1);

    const policies = screen.getByRole("region", { name: "Namespace Policies" });
    expect(within(policies).getByText(/retentionTimeInMinutes/)).toBeInTheDocument();
    expect(within(policies).getByText(/messageTTLInSeconds/)).toBeInTheDocument();
    expect(within(policies).getByText(/destination_storage/)).toBeInTheDocument();
  });

  it("shows a deterministic schema diff without treating a local comparison as a broker capability", () => {
    render(
      <TopicObserveSections
        detail={makeDetail({
          observe: {
            ...makeDetail().observe,
            latestSchema: known(schema({ type: "JSON", fields: [{ name: "id" }] })),
            schemaVersion: known({
              requestedVersion: "2",
              reportedVersion: "2",
              raw: { type: "JSON", fields: [{ name: "id" }, { name: "createdAt" }] },
            }),
          },
        })}
      />,
    );
    const schemaSection = screen.getByRole("region", { name: "Schema" });
    expect(within(schemaSection).getByText("Version diff (local comparison)")).toBeInTheDocument();
    expect(within(schemaSection).getByText("fields[1]")).toBeInTheDocument();
    expect(within(schemaSection).getByText("added")).toBeInTheDocument();
    expect(schemaSection).toHaveTextContent(/local comparison/i);
  });

  it("keeps policy source layers separate from availability and does not infer effective values", () => {
    render(<TopicObserveSections detail={makeDetail()} />);
    const policies = screen.getByRole("region", { name: "Namespace Policies" });
    expect(within(policies).getByText("Policy layer evidence")).toBeInTheDocument();
    expect(within(policies).getByText("Topic")).toBeInTheDocument();
    expect(within(policies).getByText("Namespace")).toBeInTheDocument();
    expect(within(policies).getByText("Broker default")).toBeInTheDocument();
    expect(within(policies).getByText("Effective")).toBeInTheDocument();
    expect(within(policies).getAllByText("unknown")).toHaveLength(3);
    expect(within(policies).getAllByText("known").length).toBeGreaterThan(0);
    expect(within(policies).getByText(/effective value is not inferred/i)).toBeInTheDocument();
  });

  it("renders unavailable schema and policy observations independently", () => {
    render(
      <TopicObserveSections
        detail={makeDetail({
          observe: {
            ...makeDetail().observe,
            latestSchema: unavailable("forbidden", "schema ACL denied"),
            namespaceRetention: unavailable("notRequested", "policy read was not requested"),
          },
        })}
      />,
    );
    const schemaSection = screen.getByRole("region", { name: "Schema" });
    expect(within(schemaSection).getByText("forbidden")).toBeInTheDocument();
    expect(within(schemaSection).getByText("schema ACL denied")).toBeInTheDocument();
    const policies = screen.getByRole("region", { name: "Namespace Policies" });
    expect(within(policies).getAllByText("notRequested").length).toBeGreaterThan(0);
    expect(within(policies).getAllByText("policy read was not requested").length).toBeGreaterThan(0);
  });
});
