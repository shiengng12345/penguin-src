#![no_main]

use libfuzzer_sys::fuzz_target;
use penguin_lib::broker::stats::parse_topic_stats;

fuzz_target!(|data: &[u8]| {
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(data) {
        let _ = parse_topic_stats(&value);
    }
});
