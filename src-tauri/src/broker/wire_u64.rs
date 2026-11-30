//! Serializes `Option<u64>` as a decimal *string* on the wire instead of a
//! bare JSON number.
//!
//! Eight fields cross the Tauri IPC boundary as `u64` values that can
//! legitimately reach into the tens of quintillions on a long-lived,
//! high-traffic topic (`msg_in_counter`, `msg_out_counter`, `storage_size`,
//! `backlog_size` in `broker::stats`; `entries_added_counter`,
//! `messages_consumed_counter` in `broker::internal_stats`; and the
//! requested/reported schema versions in `broker::commands::topic_detail`).
//! JavaScript's `Number` is an IEEE-754 double:
//! integers above 2^53 - 1 (9,007,199,254,740,991) round silently on
//! `JSON.parse` in the webview. `serde_json` itself round-trips a `u64`
//! exactly (Rust's `u64 <-> u64` deserialize/serialize never touches a
//! float), so a Rust-only round-trip test cannot see this failure — it is
//! purely a JavaScript-side defect, which is why the fix is to never hand
//! JavaScript a bare number for these fields at all. Spec §14.1 asks for
//! exactly this: 64-bit counters as decimal strings, parsed as a raw integer
//! on the trusted (Rust) side, never round-tripped through a JS `Number`.
//!
//! `None` still serialises as JSON `null` (via `serialize_none`), not as the
//! string `"null"` or any digit string — absence must stay distinguishable
//! from a value on the wire exactly as it already is in Rust.
//!
//! Used via `#[serde(serialize_with = "crate::broker::wire_u64::serialize")]`
//! on each of the fields above. Deserialization is untouched (and not
//! provided here): every field this module serializes is only ever
//! constructed in-process by `parse_topic_stats`/`parse_internal_stats`,
//! which read the *raw* Pulsar JSON number straight into a plain `u64` —
//! nothing on the Rust side ever deserializes one of these wire strings back.
//!
//! Mirrored in TypeScript as `string | null` (never `number | null`) on the
//! corresponding fields in `packages/broker-contracts/src/topic-detail.ts`;
//! the UI renders the string as is, never via `Number(...)` or `parseInt`.

use serde::Serializer;

/// Serializes `Some(n)` as the quoted decimal string `"n"`; `None` as JSON
/// `null`. See the module doc for why this exists and what it must never do.
pub(super) fn serialize<S>(value: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match value {
        Some(v) => serializer.serialize_some(&v.to_string()),
        None => serializer.serialize_none(),
    }
}

/// The same for a counter Pulsar keeps as a signed Java `long` that is negative in normal use: a cursor's
/// `messagesConsumedCounter` starts at minus its backlog when the cursor is recovered (a broker restart, a topic
/// loaded again), so that `entriesAddedCounter - messagesConsumedCounter` is the backlog. `Some(n)` is the quoted
/// decimal string (`"-83"`), `None` is JSON `null`.
pub(super) fn serialize_i64<S>(value: &Option<i64>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match value {
        Some(v) => serializer.serialize_some(&v.to_string()),
        None => serializer.serialize_none(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Serialize;

    #[derive(Serialize)]
    struct Wrapper {
        #[serde(serialize_with = "serialize")]
        value: Option<u64>,
    }

    #[test]
    fn some_serialises_as_a_quoted_decimal_string() {
        let json = serde_json::to_string(&Wrapper {
            value: Some(u64::MAX),
        })
        .unwrap();
        assert_eq!(json, r#"{"value":"18446744073709551615"}"#);
    }

    #[derive(Serialize)]
    struct Signed {
        #[serde(serialize_with = "serialize_i64")]
        value: Option<i64>,
    }

    #[test]
    fn a_negative_counter_serialises_as_a_quoted_decimal_string() {
        assert_eq!(serde_json::to_string(&Signed { value: Some(-83) }).unwrap(), r#"{"value":"-83"}"#);
        assert_eq!(serde_json::to_string(&Signed { value: Some(i64::MAX) }).unwrap(), r#"{"value":"9223372036854775807"}"#);
        assert_eq!(serde_json::to_string(&Signed { value: None }).unwrap(), r#"{"value":null}"#);
    }

    #[test]
    fn none_serialises_as_null_not_a_string() {
        let json = serde_json::to_string(&Wrapper { value: None }).unwrap();
        assert_eq!(json, r#"{"value":null}"#);
    }

    #[test]
    fn zero_serialises_as_the_string_zero_not_a_bare_number() {
        // A real, measured zero must still be a string — the point of this
        // module is "never a bare JSON number for this field", not "only
        // large numbers get quoted".
        let json = serde_json::to_string(&Wrapper { value: Some(0) }).unwrap();
        assert_eq!(json, r#"{"value":"0"}"#);
    }
}
