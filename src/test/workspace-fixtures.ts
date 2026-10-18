import { parseTopicWorkspace, type ConsumerStats, type ObservedTopicWorkspace, type SubscriptionStats } from "@penguin/broker-contracts";
import { WorkspaceRuntime, type WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import workspaceGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import { OBSERVED_WORKSPACE, V6B_POLICY } from "./console-fixtures";

export function consumer(blocked: boolean | null, name = "c-1"): ConsumerStats {
  return { consumerName: name, address: "/10.0.0.5:5555", clientVersion: "Pulsar-Java-v4.2.4", availablePermits: 1000, unackedMessages: 2,
    lastAckedTimestamp: { state: "never" }, lastConsumedTimestamp: { state: "never" }, msgRateOut: 0, blockedOnUnackedMsgs: blocked };
}

export function observedWith(subscriptions: SubscriptionStats[], ages: ObservedTopicWorkspace["subscriptionAges"], patch: Partial<ObservedTopicWorkspace> = {}): ObservedTopicWorkspace {
  const base = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace);
  base.stats.subscriptions = subscriptions;
  base.subscriptionAges = ages;
  base.anomalies = [];
  base.indeterminate = [];
  return { ...base, ...patch };
}

export function runtimeEntry(data: ObservedTopicWorkspace, extra: Partial<WorkspaceRuntimeEntry> = {}): WorkspaceRuntimeEntry {
  const entry = new WorkspaceRuntime().ensure("k");
  Object.assign(entry, { data, observedAtMs: 100_000, policy: V6B_POLICY, ...extra });
  return entry;
}

// The Rust golden's two backlogged subscriptions with a known age state — `billing` (no
// consumers, 2 min old) and `audit` (one unblocked consumer, clock skew) — with the checks the
// backend derived for them and no producer connected: never a state the backend cannot produce
// (Plan 1b final review I3).
const golden = OBSERVED_WORKSPACE as ObservedTopicWorkspace;
const busyNames = new Set(["billing", "audit"]);
const busyOnly = <T,>(items: T[], name: (item: T) => string | null) => structuredClone(items.filter((item) => busyNames.has(name(item) ?? "")));
export const BUSY: ObservedTopicWorkspace = observedWith(
  busyOnly(golden.stats.subscriptions, (sub) => sub.name),
  busyOnly(golden.subscriptionAges, (age) => age.subscription),
  { anomalies: busyOnly(golden.anomalies, (check) => check.subscription), indeterminate: busyOnly(golden.indeterminate, (check) => check.subscription) },
);
BUSY.stats.publishers = [];

/** The golden partitioned refresh that lists 2 of the topic's 3 partitions (lower bounds). */
export const LOWER_BOUNDS = parseTopicWorkspace(structuredClone(workspaceGolden.observedLowerBounds)) as ObservedTopicWorkspace;
