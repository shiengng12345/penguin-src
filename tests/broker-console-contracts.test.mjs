import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBrokerRuntimeSettings } from "@penguin/broker-contracts";

// Independent literal: the camelCase wire shape Rust emits for the Phase 0
// V6b broker policy.
const wire = {
  statsUpdateFrequencySecs: 60,
  deleteInactiveTopicsEnabled: true,
  deleteInactiveTopicsMode: "delete_when_no_subscriptions",
  deleteInactiveTopicsFrequencySecs: 60,
  deleteInactiveTopicsMaxInactiveDurationSecs: 60,
  deleteInactivePartitionedTopicMetadataEnabled: false,
};

test("runtime settings parse the Rust wire shape field by field", () => {
  const parsed = parseBrokerRuntimeSettings({ ...wire });
  assert.equal(parsed.statsUpdateFrequencySecs, 60);
  assert.equal(parsed.deleteInactiveTopicsEnabled, true);
  assert.equal(parsed.deleteInactiveTopicsMode, "delete_when_no_subscriptions");
  assert.equal(parsed.deleteInactiveTopicsFrequencySecs, 60);
  assert.equal(parsed.deleteInactiveTopicsMaxInactiveDurationSecs, 60);
  assert.equal(parsed.deleteInactivePartitionedTopicMetadataEnabled, false);
});

test("runtime settings accept null for every unreadable value", () => {
  const unknown = Object.fromEntries(Object.keys(wire).map((key) => [key, null]));
  assert.equal(parseBrokerRuntimeSettings(unknown).statsUpdateFrequencySecs, null);
});

test("runtime settings reject malformed input", () => {
  assert.throws(() => parseBrokerRuntimeSettings({ ...wire, tokenSecretKey: "x" }), /unknown field: tokenSecretKey/);
  assert.throws(() => parseBrokerRuntimeSettings({ ...wire, deleteInactiveTopicsMode: "sometimes" }), /deleteInactiveTopicsMode/);
  assert.throws(() => parseBrokerRuntimeSettings({ ...wire, statsUpdateFrequencySecs: -1 }), /statsUpdateFrequencySecs/);
  assert.throws(() => parseBrokerRuntimeSettings({ ...wire, deleteInactiveTopicsEnabled: "true" }), /deleteInactiveTopicsEnabled/);
  const { statsUpdateFrequencySecs: _omitted, ...missing } = wire;
  assert.throws(() => parseBrokerRuntimeSettings(missing), /missing statsUpdateFrequencySecs/);
  assert.throws(() => parseBrokerRuntimeSettings([]), /must be an object/);
});
