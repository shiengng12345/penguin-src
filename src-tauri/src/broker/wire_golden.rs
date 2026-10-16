//! Golden-file check for the Phase 1 console wire shapes (test-only). Each
//! golden under `tests/fixtures/broker/console-p1/*.wire.json` is the exact
//! JSON a Rust DTO serializes to; `tests/broker-console-contracts.test.mjs`
//! parses the same files with `@penguin/broker-contracts`, so a field renamed
//! on either side fails a test instead of drifting silently across the IPC
//! boundary. Regenerate with `PENGUIN_UPDATE_GOLDEN=1`, then review the diff.

pub(crate) fn assert_golden(name: &str, actual: &serde_json::Value) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/broker/console-p1")
        .join(name);
    if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
        std::fs::write(&path, serde_json::to_string_pretty(actual).unwrap() + "\n").unwrap();
    }
    let expected: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|_| {
            panic!("missing golden {name}; run once with PENGUIN_UPDATE_GOLDEN=1")
        }))
        .unwrap();
    assert_eq!(
        actual, &expected,
        "golden {name} changed; review, then regenerate with PENGUIN_UPDATE_GOLDEN=1"
    );
}
