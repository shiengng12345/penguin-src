import { describe, expect, it } from "vitest";
import type { EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";
import { createConsequence, formatDurationRange, gcWindow, goneSentence, inactiveBadge, openConfirmSentence, sendConsequence } from "../inactive-policy-copy";

const base: EffectiveInactivePolicy = {
  deletes: true, mode: "delete_when_no_subscriptions", maxInactiveSeconds: 60, checkFrequencySeconds: 60,
  source: "broker", partitionedMetadataDeleted: false, topicPolicyMayDiffer: true,
};
const known = (overrides: Partial<EffectiveInactivePolicy> = {}): ObserveValue<EffectiveInactivePolicy> =>
  ({ status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z", value: { ...base, ...overrides } });
const unknown: ObserveValue<EffectiveInactivePolicy> = { status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" };

describe("durations", () => {
  it("formats the GC window from max-inactive to max-inactive plus one check", () => {
    expect(formatDurationRange(60, 120)).toBe("about 1–2 min");
    expect(formatDurationRange(300, 360)).toBe("about 5–6 min");
    expect(formatDurationRange(30, 60)).toBe("about 30–60 s");
    expect(formatDurationRange(3600, 7200)).toBe("about 1–2 h");
    expect(gcWindow(base)).toBe("about 1–2 min");
  });
});

describe("open confirm (spec §4.2)", () => {
  it("reproduces the Phase 0 V6c sentence for the local default policy", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known(), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 1–2 min).",
    );
  });

  it("words the condition from the mode and the time from a non-default max-inactive", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known({ mode: "delete_when_subscriptions_caught_up", maxInactiveSeconds: 300 }), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions or all its subscriptions are caught up, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 5–6 min).",
    );
  });

  it("starts with 'may be idle' for an unknown load state and says 'may delete' for an unknown policy", () => {
    expect(openConfirmSentence({ loadState: "unknown", policy: known(), partitioned: false })).toMatch(/^This topic may be idle on the broker\. /);
    expect(openConfirmSentence({ loadState: "idle", policy: unknown, partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; the broker may then delete it, with any messages it holds, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
  });

  it("says the topic's own policy may differ when only the namespace/broker policy is known not to delete (Ruling F5)", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known({ deletes: false, source: "namespace" }), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; the namespace and broker policies do not delete it, but the topic's own policy may differ.",
    );
    expect(openConfirmSentence({ loadState: "unknown", policy: known({ deletes: false }), partitioned: true })).toBe(
      "This topic may be idle on the broker. Opening it loads it; the namespace and broker policies do not delete its partitions, but the topic's own policy may differ.",
    );
  });

  it("speaks about partitions and the kept name for a partitioned topic", () => {
    expect(openConfirmSentence({ loadState: "partial", policy: known(), partitioned: true })).toBe(
      "Some partitions of this topic are idle or missing on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes its partitions, with any messages they hold, at its next check (about 1–2 min); the name stays taken.",
    );
  });
});

describe("create dialog (spec §4.6)", () => {
  it("states the deletion consequence in one sentence", () => {
    expect(createConsequence(known(), 0)).toEqual({ sentence: "The broker deletes this topic about 1–2 min after it has no subscriptions and no producers.", tone: "amber" });
    expect(createConsequence(known(), 4)).toEqual({ sentence: "The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers; the name stays taken.", tone: "amber" });
    expect(createConsequence(known({ deletes: false }), 0)).toBeNull();
    expect(createConsequence(null, 0)).toBeNull();
  });

  it("says 'Inactive-topic policy unknown' with the reason behind the ⓘ", () => {
    expect(createConsequence(unknown, 0)).toEqual({ sentence: "Inactive-topic policy unknown", tone: "grey", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" });
  });
});

describe("Send drawer (spec §4.3)", () => {
  it("warns for an idle or unknown target and stays silent for a loaded one", () => {
    expect(sendConsequence({ loadState: "idle", policy: known(), partitioned: false })).toBe(
      "The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers.",
    );
    expect(sendConsequence({ loadState: null, policy: known(), partitioned: false })).not.toBeNull();
    expect(sendConsequence({ loadState: "loaded", policy: known(), partitioned: false })).toBeNull();
    expect(sendConsequence({ loadState: "idle", policy: known({ deletes: false, topicPolicyMayDiffer: false }), partitioned: false })).toBeNull();
    expect(sendConsequence({ loadState: "partitionsDeleted", policy: known(), partitioned: true })).toBe(
      "The broker deletes this topic's partitions, and the message you send, about 1–2 min after they have no subscriptions and no producers.",
    );
    expect(sendConsequence({ loadState: "unknown", policy: unknown, partitioned: false })).toBe(
      "The broker may delete this topic, and the message you send, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
  });
});

describe("topicPolicyMayDiffer (Ruling C3/F8)", () => {
  const noDelete = known({ deletes: false, source: "mixed", topicPolicyMayDiffer: true });
  it("the Send sentence says the topic's own policy may differ when the wider policy does not delete", () => {
    expect(sendConsequence({ loadState: "idle", policy: noDelete, partitioned: false })).toBe(
      "The namespace and broker policies do not delete this topic, but the topic's own policy may differ.",
    );
    expect(sendConsequence({ loadState: "idle", policy: noDelete, partitioned: true })).toBe(
      "The namespace and broker policies do not delete this topic's partitions, but the topic's own policy may differ.",
    );
    expect(sendConsequence({ loadState: "loaded", policy: noDelete, partitioned: false })).toBeNull();
  });
  it("the open confirm drops the 'may differ' caveat once the policy is applied (topicPolicyMayDiffer=false)", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known({ deletes: false, topicPolicyMayDiffer: false }), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; the broker's inactive-topic policy does not delete it.",
    );
  });
  it("a deleting policy keeps the one-sentence consequence with no caveat", () => {
    expect(sendConsequence({ loadState: "idle", policy: known({ topicPolicyMayDiffer: true }), partitioned: false })).not.toMatch(/may differ/);
  });
});

describe("unknown_policy_and_missing_timing_never_invent_a_time_range", () => {
  it("drops the time range when either timing input is unknown", () => {
    const noTiming = known({ maxInactiveSeconds: null });
    expect(gcWindow(noTiming.status === "known" ? noTiming.value : base)).toBeNull();
    expect(openConfirmSentence({ loadState: "idle", policy: noTiming, partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check.",
    );
    expect(createConsequence(known({ checkFrequencySeconds: null }), 0)?.sentence).toBe("The broker deletes this topic after it has no subscriptions and no producers.");
    for (const text of [openConfirmSentence({ loadState: "idle", policy: unknown, partitioned: false }), sendConsequence({ loadState: "idle", policy: unknown, partitioned: false })]) {
      expect(text).not.toMatch(/\d/);
    }
  });
});

describe("badge and gone pages (spec §4.2)", () => {
  it("shows 'Deleted when inactive' only for a deleting policy with no subscriptions", () => {
    expect(inactiveBadge(known(), 0, false)).toEqual({ label: "Deleted when inactive", detail: "The broker deletes this topic about 1–2 min after it has no subscriptions and no producers." });
    expect(inactiveBadge(known(), 2, false)).toBeNull();
    expect(inactiveBadge(known(), null, false)).toBeNull();
    expect(inactiveBadge(unknown, 0, false)).toBeNull();
  });

  it("attributes a disappearance to the policy only when the policy deletes", () => {
    expect(goneSentence("gone", true)).toBe("Deleted by the broker's inactive-topic policy.");
    expect(goneSentence("gone", null)).toBe("This topic no longer exists on the broker.");
    expect(goneSentence("partitionsDeleted", true)).toBe("Partitions deleted by the broker's inactive-topic policy; the name stays taken.");
    expect(goneSentence("partitionsDeleted", false)).toBe("This topic's partitions no longer exist; only its partitioned metadata remains.");
  });
});

describe("fix round 1 (Ruling C12)", () => {
  it("never shifts the displayed window later or narrower than the real one", () => {
    expect(formatDurationRange(90, 150)).toBe("about 1–3 min");
    expect(formatDurationRange(100, 200)).toBe("about 1–4 min");
    expect(formatDurationRange(30, 150)).toBe("about 30–150 s");
    expect(formatDurationRange(60, 7200)).toBe("about 1–120 min");
    expect(formatDurationRange(60, 120)).toBe("about 1–2 min");
    expect(formatDurationRange(7200, 7200)).toBe("about 2 h");
  });

  it("names no deletion condition for an unknown mode", () => {
    const nullMode = known({ mode: null });
    expect(createConsequence(nullMode, 0)?.sentence).toBe("The broker deletes this topic about 1–2 min after it is inactive.");
    expect(createConsequence(nullMode, 2)?.sentence).toBe("The broker deletes this topic's partitions about 1–2 min after they are inactive; the name stays taken.");
    expect(sendConsequence({ loadState: "idle", policy: nullMode, partitioned: false })).toBe(
      "The broker deletes this topic, and the message you send, about 1–2 min after it is inactive.",
    );
    expect(inactiveBadge(nullMode, 0, false)?.detail).toBe("The broker deletes this topic about 1–2 min after it is inactive.");
  });

  it("claims the name stays taken only when partitionedMetadataDeleted is false", () => {
    const withMeta = (v: boolean | null) => createConsequence(known({ partitionedMetadataDeleted: v }), 2)?.sentence;
    expect(withMeta(false)).toMatch(/; the name stays taken\.$/);
    expect(withMeta(true)).toMatch(/; the name is released\.$/);
    expect(withMeta(null)).toBe("The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers.");
    expect(openConfirmSentence({ loadState: "idle", policy: known({ partitionedMetadataDeleted: true }), partitioned: true })).not.toMatch(/name stays taken/);
    expect(openConfirmSentence({ loadState: "idle", policy: known({ partitionedMetadataDeleted: null }), partitioned: true })).not.toMatch(/name stays taken/);
    expect(openConfirmSentence({ loadState: "idle", policy: known({ partitionedMetadataDeleted: false }), partitioned: true })).toMatch(/; the name stays taken\.$/);
  });

  it("words an unknown or non-deleting policy for a partitioned topic", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: unknown, partitioned: true })).toBe(
      "This topic is idle on the broker. Opening it loads it; the broker may then delete its partitions, with any messages they hold, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
    expect(sendConsequence({ loadState: "idle", policy: unknown, partitioned: true })).toBe(
      "The broker may delete this topic's partitions, and the message you send, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
    expect(openConfirmSentence({ loadState: "idle", policy: known({ deletes: false, topicPolicyMayDiffer: false }), partitioned: true })).toBe(
      "This topic is idle on the broker. Opening it loads it; the broker's inactive-topic policy does not delete its partitions.",
    );
  });
});
