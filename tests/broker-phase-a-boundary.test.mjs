import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const binaryAdapter = readFileSync(
  new URL("../src-tauri/src/broker/adapters/pulsar/binary.rs", import.meta.url),
  "utf8",
);
const vendoredProducer = readFileSync(
  new URL("../vendor/pulsar-6.9.0/src/producer.rs", import.meta.url),
  "utf8",
);
const cargoManifest = readFileSync(
  new URL("../src-tauri/Cargo.toml", import.meta.url),
  "utf8",
);
const fuzzManifest = readFileSync(
  new URL("../src-tauri/fuzz/Cargo.toml", import.meta.url),
  "utf8",
);
const fuzzSmoke = readFileSync(
  new URL("../scripts/broker-fuzz-smoke.mjs", import.meta.url),
  "utf8",
);
const producerInput = readFileSync(
  new URL("../src-tauri/src/broker/adapters/pulsar/producer_input.rs", import.meta.url),
  "utf8",
);

function productionSection(source) {
  return source.split(/\n#\[cfg\(test\)\]/, 1)[0];
}

test("the shipped Pulsar adapter cannot construct a Reader or Consumer", () => {
  const production = productionSection(binaryAdapter);
  assert.doesNotMatch(
    production,
    /\.(?:consumer|reader|into_reader)\s*\(/,
    "Reader/Consumer construction belongs only to test fixtures, never the shipped adapter",
  );
});

test("the vendored Pulsar producer patch is the dependency used by the app", () => {
  assert.match(
    cargoManifest,
    /\[patch\.crates-io\][\s\S]*pulsar\s*=\s*\{\s*path\s*=\s*"\.\.\/vendor\/pulsar-6\.9\.0"/,
  );
  const start = vendoredProducer.indexOf("async fn send_message");
  const end = vendoredProducer.indexOf(
    "\nimpl<Exe: Executor> std::ops::Drop for TopicProducer",
    start,
  );
  assert.ok(start >= 0 && end > start, "send_message patch boundary must be present");
  const sendMessage = vendoredProducer.slice(start, end);
  assert.equal(
    (sendMessage.match(/\.sender\(\)\s*\.send\s*\(/g) ?? []).length,
    1,
    "the in-flight producer path must issue exactly one data-plane send",
  );
  assert.doesNotMatch(sendMessage, /retry_create_producer\s*\(/);
  assert.doesNotMatch(sendMessage, /lookup_topic\s*\(/);
});

test("the fuzz smoke covers the production producer-input validator", () => {
  assert.match(fuzzManifest, /name = "producer_input"[\s\S]*path = "fuzz_targets\/producer_input\.rs"/);
  assert.match(fuzzSmoke, /\["stats_json", "batch_frame", "rest_path", "producer_input"\]/);
  assert.match(fuzzSmoke, /PULSAR_FUZZ_LOG_DIR/);
  assert.match(fuzzSmoke, /-print_final_stats=1/);
  assert.match(producerInput, /pub fn validate_message_input/);
  assert.match(producerInput, /MAX_PRODUCE_PAYLOAD_BYTES/);
  assert.match(producerInput, /Phase C Tauri send command/);
});
