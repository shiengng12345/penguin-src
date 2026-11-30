//! Parses Pulsar's topic `internalStats` payload — where each
//! subscription's cursor actually sits in the ledger, as opposed to `stats`
//! (throughput and backlog counts). This is what separates "consuming
//! slowly" from "not consuming at all": a subscription can report a
//! reasonable backlog in `stats` while its cursor in `internalStats` has
//! not moved in days.
//!
//! Read-only: this module never touches the cache, the store, or the
//! database. It only turns a `serde_json::Value` into typed structs.
//!
//! Split out from `broker::stats` deliberately (not added to it): this is a
//! different payload from a different endpoint, and `stats.rs` was just
//! split three ways to get under the 400-line module cap — growing it back
//! would undo that.
//!
//! ## Positions are structured, not passed-through strings
//!
//! Pulsar encodes a cursor or ledger position as `"ledgerId:entryId"`
//! (e.g. `"251:-1"`). Keeping that as an opaque `String` would hand every
//! caller a wire format to re-parse and force each one to separately learn
//! that `-1` is Pulsar's "nothing here yet" sentinel — an in-band value
//! embedded *inside* a string, where wrapping the whole field in `Option`
//! cannot help. [`Position`] parses both components into `i64` once, here,
//! at the one place that knows the wire convention.
//!
//! ## `entry_id: -1` is kept, not normalized away
//!
//! `stats.rs` normalizes several Pulsar sentinels (`-1` backlog age,
//! `"None"` sub type, `0` timestamps) to `None` because in those cases the
//! sentinel value looks like a real answer but isn't one — passing it
//! through would misinform an operator.
//!
//! `entry_id: -1` is different: on the live `fpms_topup` topic, a cursor at
//! `251:-1` means "this subscription has acknowledged nothing in ledger
//! 251" — a real, actionable fact (this is *exactly* the "not consuming at
//! all" signal this module exists to expose), not an absence of data. There
//! is nothing to strip: `-1` is not standing in for "we don't know," it is
//! the answer. Normalizing it to `None` would delete the one detail that
//! makes `internalStats` useful. So `Position.entry_id` is a plain `i64`
//! and `-1` is preserved verbatim, both for cursor positions and for the
//! topic-level `lastConfirmedEntry`.
//!
//! What *is* still an error: a position string that does not match
//! `ledgerId:entryId` at all (missing colon, non-integer component). That
//! is not a sentinel, it is a payload we cannot read, and is reported as
//! [`BrokerErrorCode::MalformedResponse`] rather than coerced to a zeroed
//! position.
//!
//! ## Sentinel sweep of the other mapped fields
//!
//! `entriesAddedCounter` and `numberOfEntries` are plain non-negative
//! counters, observed as `0` on the live topic (which had no traffic then).
//! They were swept for the negative-sentinel convention `stats.rs` checked
//! for its own counters and none is documented for these — a real `0` here
//! is a real zero, so they are `Option<u64>` only to tolerate a future
//! Pulsar version dropping or renaming the key, not to hide a magic value.
//!
//! Each cursor's `messagesConsumedCounter` is NOT one of those: Pulsar keeps
//! it as a signed Java `long` and starts it at **minus the cursor's backlog**
//! whenever the cursor is recovered (a broker restart, a topic loaded
//! again), so that `entriesAddedCounter - messagesConsumedCounter` is the
//! backlog. A negative value is therefore normal (measured on Pulsar 4.2.4,
//! 2026-11-27: `-83` on a subscription with 83 messages waiting) and is kept
//! as it is, as an `Option<i64>`. Reading it as `u64` failed the whole
//! parse — every cursor of the topic — on any topic loaded with a backlog.
//! No `"None"`-style string sentinel or 0-epoch timestamp sentinel exists
//! among the fields this module maps (no subscription-type or timestamp
//! field is mapped here at all).
//!
//! ## Unknown fields never fail the parse
//!
//! The real payload carries 15 top-level keys; this module maps 5
//! (`entriesAddedCounter`, `numberOfEntries`, `lastConfirmedEntry`,
//! `cursors`, and `ledgers` off the wire). There is deliberately no `#[serde(deny_unknown_fields)]`
//! anywhere below, at the top level or inside each cursor object.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

/// A parsed Pulsar `"ledgerId:entryId"` position. See the module doc for why
/// `entry_id: -1` is preserved rather than normalized to `None`.
///
/// `Serialize` is derived plainly (a `{"ledgerId": ..., "entryId": ...}`
/// object), NOT the reverse of the custom `Deserialize` below — Task 8 is
/// the first caller to put this on the wire (`TopicDetailDto.internal` in
/// `broker::commands::topic_detail`) and there is no existing wire
/// convention to match: re-encoding back to Pulsar's `"ledgerId:entryId"`
/// string would just hand the frontend the same parsing job this module
/// exists to do once, here. Mirrors `Position` in
/// `packages/broker-contracts/src/topic-detail.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub ledger_id: i64,
    pub entry_id: i64,
}

impl Position {
    fn parse(raw: &str) -> Result<Self, String> {
        let (ledger, entry) = raw
            .split_once(':')
            .ok_or_else(|| format!("expected `ledgerId:entryId`, got `{raw}`"))?;
        let ledger_id = ledger
            .parse::<i64>()
            .map_err(|_| format!("non-integer ledgerId in `{raw}`"))?;
        let entry_id = entry
            .parse::<i64>()
            .map_err(|_| format!("non-integer entryId in `{raw}`"))?;
        Ok(Position {
            ledger_id,
            entry_id,
        })
    }
}

impl<'de> Deserialize<'de> for Position {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Position::parse(&raw).map_err(serde::de::Error::custom)
    }
}

/// The parsed subset of a Pulsar topic's `internalStats` payload. `Serialize`
/// (Task 8) mirrors `InternalStats` in
/// `packages/broker-contracts/src/topic-detail.ts` field-for-field,
/// camelCase on the wire.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalStats {
    /// A cumulative `u64` counter on a long-lived, high-traffic topic — the
    /// realistic candidate to exceed JS's 2^53 - 1 safe-integer ceiling.
    /// Serialised as a decimal string, never a bare JSON number. See
    /// `broker::wire_u64`'s module doc.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub entries_added_counter: Option<u64>,
    pub number_of_entries: Option<u64>,
    pub last_confirmed_entry: Option<Position>,
    pub cursors: Vec<CursorPosition>,
    /// The topic's ledgers (`ledgers[]`), oldest first; `None` when the key was absent. Off the wire: the topic
    /// workspace's key set is pinned, and only the queue view uses it (to check a message id belongs here).
    #[serde(skip_serializing)]
    pub ledgers: Option<Vec<LedgerSpan>>,
}

/// One entry of `ledgers[]`. `entries` is the closed ledger's entry count; the open ledger reports 0 (its last
/// entry is `lastConfirmedEntry`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSpan {
    pub ledger_id: i64,
    #[serde(default)]
    pub entries: Option<u64>,
}

/// The parsed subset of one entry in the `cursors` map of an
/// `internalStats` payload. `subscription` is not a field of the wire
/// object itself — it is the map key the object was found under.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPosition {
    pub subscription: String,
    pub mark_delete_position: Position,
    pub read_position: Position,
    /// A signed Java `long`, negative in normal use (see the module doc).
    /// On the wire a decimal string like `entries_added_counter`, for the
    /// same reason (`broker::wire_u64`).
    #[serde(serialize_with = "crate::broker::wire_u64::serialize_i64")]
    pub messages_consumed_counter: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawInternalStats {
    #[serde(default)]
    entries_added_counter: Option<u64>,
    #[serde(default)]
    number_of_entries: Option<u64>,
    #[serde(default)]
    last_confirmed_entry: Option<Position>,
    #[serde(default)]
    cursors: BTreeMap<String, RawCursor>,
    #[serde(default)]
    ledgers: Option<Vec<LedgerSpan>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCursor {
    mark_delete_position: Position,
    read_position: Position,
    #[serde(default)]
    messages_consumed_counter: Option<i64>,
}

/// Parses the subset of a Pulsar topic `internalStats` response this module
/// maps. A field missing entirely is not an error (see the module doc). A
/// field present but the wrong JSON type — including a position string that
/// does not match `ledgerId:entryId` — is a
/// [`BrokerErrorCode::MalformedResponse`], with the JSON path of the
/// offending field named via `serde_path_to_error`, exactly as
/// `parse_topic_stats` does for `stats`.
pub fn parse_internal_stats(raw: &serde_json::Value) -> Result<InternalStats, BrokerError> {
    let parsed: RawInternalStats =
        serde_path_to_error::deserialize(raw).map_err(|e| BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: format!(
                "failed to parse internal stats at `{}`: {}",
                e.path(),
                e.inner()
            ),
            retryable: false,
        })?;

    let mut cursors: Vec<CursorPosition> = parsed
        .cursors
        .into_iter()
        .map(|(subscription, cursor)| CursorPosition {
            subscription,
            mark_delete_position: cursor.mark_delete_position,
            read_position: cursor.read_position,
            messages_consumed_counter: cursor.messages_consumed_counter,
        })
        .collect();
    // BTreeMap iterates in key order already, so this is sorted by
    // construction — but CursorPosition identity does not depend on that
    // being a BTreeMap implementation detail, so sort explicitly.
    cursors.sort_by(|a, b| a.subscription.cmp(&b.subscription));

    Ok(InternalStats {
        entries_added_counter: parsed.entries_added_counter,
        number_of_entries: parsed.number_of_entries,
        last_confirmed_entry: parsed.last_confirmed_entry,
        cursors,
        ledgers: parsed.ledgers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn real_fixture() -> serde_json::Value {
        let raw = include_str!("../../tests/fixtures/broker/topic-internal-stats.json");
        serde_json::from_str(raw).expect("fixture is valid JSON")
    }

    #[test]
    fn parses_real_internal_stats_with_both_cursors() {
        let internal = parse_internal_stats(&real_fixture()).expect("parses");
        let subs: Vec<_> = internal
            .cursors
            .iter()
            .map(|c| c.subscription.as_str())
            .collect();
        assert!(
            subs.contains(&"rg_deposit_accumulate_LOCAL"),
            "got {subs:?}"
        );
        assert!(
            subs.contains(&"anti_addiction_deposit_limit_fpmsnt"),
            "got {subs:?}"
        );
    }

    #[test]
    fn cursors_are_sorted_by_subscription_name() {
        let internal = parse_internal_stats(&real_fixture()).expect("parses");
        let subs: Vec<_> = internal
            .cursors
            .iter()
            .map(|c| c.subscription.clone())
            .collect();
        let mut sorted = subs.clone();
        sorted.sort();
        assert_eq!(subs, sorted);
    }

    #[test]
    fn cursor_positions_are_parsed_into_structured_ledger_and_entry_ids() {
        // The live fixture carries "251:-1" / "251:0" — a passed-through
        // String would leave the -1 sentinel embedded and unreadable by
        // callers without re-parsing.
        let internal = parse_internal_stats(&real_fixture()).expect("parses");
        let cursor = internal
            .cursors
            .iter()
            .find(|c| c.subscription == "rg_deposit_accumulate_LOCAL")
            .expect("cursor present");
        assert_eq!(cursor.mark_delete_position.ledger_id, 251);
        assert_eq!(cursor.mark_delete_position.entry_id, -1);
        assert_eq!(cursor.read_position.ledger_id, 251);
        assert_eq!(cursor.read_position.entry_id, 0);
    }

    #[test]
    fn entry_id_negative_one_is_preserved_not_normalized_away() {
        // This is the deliberate divergence from stats.rs's sentinel
        // normalization: -1 here is a real fact ("acknowledged nothing in
        // this ledger"), not a stand-in for missing data, so it must survive
        // parsing unchanged rather than becoming None or 0.
        let internal = parse_internal_stats(&real_fixture()).expect("parses");
        assert_eq!(
            internal.last_confirmed_entry,
            Some(Position {
                ledger_id: 251,
                entry_id: -1
            })
        );
    }

    #[test]
    fn internal_stats_tolerate_an_unknown_top_level_field() {
        let mut raw = real_fixture();
        raw["futureField"] = serde_json::json!(true);
        assert!(parse_internal_stats(&raw).is_ok());
    }

    #[test]
    fn internal_stats_tolerate_an_unknown_nested_cursor_field() {
        // Proves tolerance at the nested cursor level too, not only the top.
        let mut raw = real_fixture();
        raw["cursors"]["rg_deposit_accumulate_LOCAL"]["futureCursorField"] =
            serde_json::json!({"nested": [1, 2, 3]});
        assert!(parse_internal_stats(&raw).is_ok());
    }

    #[test]
    fn a_malformed_position_string_is_an_error_not_a_silent_zero() {
        let mut raw = real_fixture();
        raw["cursors"]["rg_deposit_accumulate_LOCAL"]["markDeletePosition"] =
            serde_json::json!("not-a-position");
        let err = parse_internal_stats(&raw).expect_err("must not coerce to a default position");
        assert_eq!(err.code, BrokerErrorCode::MalformedResponse);
        assert!(
            err.message
                .contains("cursors.rg_deposit_accumulate_LOCAL.markDeletePosition"),
            "message did not name the offending path: {}",
            err.message
        );
    }

    /// The no-colon case is covered above. This is the sneakier half: the
    /// string has the right *shape*, so a parser that splits first and
    /// converts carelessly can still end up with one real component and one
    /// invented zero. A cursor reported at `5:0` reads as "at the start of
    /// ledger 5", which is a specific operational claim, and a wrong one.
    #[test]
    fn a_position_with_one_bad_component_is_an_error_not_a_half_invented_one() {
        for bad in ["5:abc", "abc:5"] {
            let mut raw = real_fixture();
            raw["cursors"]["rg_deposit_accumulate_LOCAL"]["readPosition"] = serde_json::json!(bad);
            let err = parse_internal_stats(&raw)
                .expect_err("a half-parsable position must not yield a half-invented one");
            assert_eq!(err.code, BrokerErrorCode::MalformedResponse, "for {bad}");
            assert!(
                err.message
                    .contains("cursors.rg_deposit_accumulate_LOCAL.readPosition"),
                "message did not name the offending path for {bad}: {}",
                err.message
            );
        }
    }

    #[test]
    fn a_missing_optional_counter_yields_none_not_zero() {
        let mut raw = real_fixture();
        raw.as_object_mut().unwrap().remove("entriesAddedCounter");
        let internal = parse_internal_stats(&raw).expect("still parses");
        assert_eq!(internal.entries_added_counter, None);
    }

    #[test]
    fn a_wrong_typed_counter_is_an_error_not_a_silent_zero() {
        let mut raw = real_fixture();
        raw["numberOfEntries"] = serde_json::json!("not a number");
        let err = parse_internal_stats(&raw).expect_err("must not coerce to zero");
        assert_eq!(err.code, BrokerErrorCode::MalformedResponse);
        assert!(
            err.message.contains("numberOfEntries"),
            "message did not name the offending path: {}",
            err.message
        );
    }

    /// Pulsar starts a recovered cursor's `messagesConsumedCounter` at minus its backlog, so a negative value is
    /// normal. Measured on Pulsar 4.2.4 (2026-11-27): `-83` for a subscription with 83 messages waiting. Read as
    /// `u64` it failed the whole parse, and with it every cursor of the topic (the queue view could then never
    /// say a message was read).
    #[test]
    fn a_negative_messages_consumed_counter_is_normal_and_parses() {
        let mut raw = real_fixture();
        raw["cursors"]["rg_deposit_accumulate_LOCAL"]["messagesConsumedCounter"] = serde_json::json!(-83);
        let internal = parse_internal_stats(&raw).expect("a negative cursor counter is not malformed");
        let cursor = internal.cursors.iter().find(|c| c.subscription == "rg_deposit_accumulate_LOCAL").expect("cursor present");
        assert_eq!(cursor.messages_consumed_counter, Some(-83));
        // The other cursor of the same topic is read too: one cursor's counter no longer costs the rest.
        assert!(internal.cursors.iter().any(|c| c.subscription == "anti_addiction_deposit_limit_fpmsnt"));
        let json = serde_json::to_string(&internal).expect("serializes");
        assert!(json.contains("\"messagesConsumedCounter\":\"-83\""), "kept as it is, as a decimal string: {json}");
    }

    /// The queue view checks a message id against the partition's own ledgers; the topic workspace's wire keys stay
    /// as they are (its golden pins them).
    #[test]
    fn the_ledger_list_is_read_but_kept_off_the_wire() {
        let internal = parse_internal_stats(&real_fixture()).expect("parses");
        assert_eq!(internal.ledgers, Some(vec![LedgerSpan { ledger_id: 251, entries: Some(0) }]));
        let json = serde_json::to_value(&internal).expect("serializes");
        assert!(json.get("ledgers").is_none(), "{json}");
        let mut raw = real_fixture();
        raw.as_object_mut().unwrap().remove("ledgers");
        assert_eq!(parse_internal_stats(&raw).expect("still parses").ledgers, None, "absent stays unknown, never empty");
    }

    /// Task 3: `entriesAddedCounter` and `messagesConsumedCounter` are `u64`
    /// counters on a long-lived, high-traffic topic — the realistic
    /// candidates to cross JS's 2^53 - 1 safe-integer ceiling. A bare JSON
    /// number round-trips exactly inside Rust (serde_json's `u64 <-> u64` is
    /// lossless), so a Rust-only round-trip assertion cannot catch the real
    /// failure, which happens in the webview's `JSON.parse`. This test
    /// inspects the serialised JSON text itself. Must be red before the
    /// `serialize_with` change lands.
    #[test]
    fn counters_above_2_pow_53_survive_the_wire_as_quoted_decimal_strings() {
        let mut raw = real_fixture();
        raw["entriesAddedCounter"] = serde_json::json!(u64::MAX);
        // A cursor's counter is a signed Java long: its ceiling is i64::MAX (still far above 2^53).
        raw["cursors"]["rg_deposit_accumulate_LOCAL"]["messagesConsumedCounter"] =
            serde_json::json!(i64::MAX);
        let internal = parse_internal_stats(&raw).expect("parses");

        // Sanity check only — not the property under test (see doc comment).
        assert_eq!(internal.entries_added_counter, Some(u64::MAX));
        let cursor = internal
            .cursors
            .iter()
            .find(|c| c.subscription == "rg_deposit_accumulate_LOCAL")
            .expect("cursor present");
        assert_eq!(cursor.messages_consumed_counter, Some(i64::MAX));

        let json = serde_json::to_string(&internal).expect("serializes");
        assert!(
            json.contains("\"entriesAddedCounter\":\"18446744073709551615\""),
            "entriesAddedCounter must serialise as a quoted decimal string, got: {json}"
        );
        assert!(
            json.contains("\"messagesConsumedCounter\":\"9223372036854775807\""),
            "messagesConsumedCounter must serialise as a quoted decimal string, got: {json}"
        );
        // Never as a bare number under the same key — the specific failure
        // this test exists to catch.
        assert!(!json.contains("\"entriesAddedCounter\":18446744073709551615"));
        assert!(!json.contains("\"messagesConsumedCounter\":9223372036854775807"));
    }

    /// A withheld counter must stay distinguishable from a present one:
    /// `None` serialises as JSON `null`, never a quoted string and never a
    /// bare `0`.
    #[test]
    fn a_missing_counter_serialises_as_null_not_a_string_or_zero() {
        let mut raw = real_fixture();
        raw.as_object_mut().unwrap().remove("entriesAddedCounter");
        let internal = parse_internal_stats(&raw).expect("still parses");
        assert_eq!(internal.entries_added_counter, None);

        let json = serde_json::to_string(&internal).expect("serializes");
        assert!(json.contains("\"entriesAddedCounter\":null"), "got: {json}");
    }
}
