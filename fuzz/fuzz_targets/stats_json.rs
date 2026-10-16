#![no_main]

use libfuzzer_sys::fuzz_target;
use penguin_lib::broker::stats::parse_topic_stats;

fuzz_target!(|data: &[u8]| {
    // JSON parsing is kept in the harness so arbitrary bytes exercise both
    // the JSON decoder and the broker-specific typed parser without ever
    // panicking on invalid UTF-8 or malformed JSON.
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(data) {
        let _ = parse_topic_stats(&value);
    }
});
