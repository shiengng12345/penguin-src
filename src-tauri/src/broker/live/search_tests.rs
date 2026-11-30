//! The search judgement's tests, as the console has them; only the sender-identity property
//! case went (this app sends no such property).

use super::*;
use crate::broker::live::queue::Opaque;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed};

const LONG: &str = "CANARY-order-0123456789";
const SHORT: &str = "ord-42";
const TRACE_ID: &str = "0af7651916cd43dd8448eb211c80319c";

fn view() -> SearchView {
    SearchView {
        text_registered: false,
        rules: vec![MaskRule::Exact {
            exact: "password".to_owned(),
        }],
        max_message_bytes: 1024 * 1024,
    }
}

fn message(body: &[u8]) -> LiveMessage {
    LiveMessage {
        topic: "persistent://t/ns/orders-partition-1".to_owned(),
        ledger_id: 7,
        entry_id: 8,
        batch_index: Some(2),
        batch_size: 3,
        publish_time_ms: 0,
        producer_name: "p".to_owned(),
        key: None,
        properties: Vec::new(),
        bytes: body.to_vec(),
        opaque: None,
    }
}

fn search(value: &str) -> SearchValue {
    SearchValue::new(SearchKind::BusinessId, value.to_owned()).unwrap()
}

fn bases(message: &LiveMessage, value: &str, view: &SearchView) -> Vec<SearchBasis> {
    search_classify(message, &search(value), view)
        .matches
        .iter()
        .map(|m| m.basis)
        .collect()
}

fn scan(read_proven: bool, not_scanned: u64) -> PartitionScan {
    PartitionScan {
        topic: "persistent://t/ns/orders".to_owned(),
        start: Some(Position::new(7, 1)),
        end: Some(Position::new(7, 9)),
        first_read: Some(Position::new(7, 1)),
        last_read: Some(Position::new(7, 9)),
        first_publish_ms: Some(1),
        last_publish_ms: Some(2),
        read: 9,
        not_scanned,
        outside_window: 0,
        stop: ScanStop::ReachedEnd,
        read_proven,
    }
}

fn at(ledger: u64, entry: u64) -> LiveMessage {
    LiveMessage {
        ledger_id: ledger,
        entry_id: entry,
        batch_index: None,
        batch_size: 1,
        ..message(b"")
    }
}

fn track(start: (u64, u64), end: ScanEnd) -> ScanTrack {
    ScanTrack::new(
        "persistent://t/ns/orders".to_owned(),
        ScanPlan::Read {
            start: Position::new(start.0, start.1),
            end,
        },
    )
}

#[test]
fn a_scan_is_planned_from_what_s0_measured() {
    let (p, empty) = (Position::new, |l| Position {
        ledger_id: l,
        entry_id: None,
    });
    // Empty: 26:-1 and 26:0 never compare equal, and nothing opens.
    assert_eq!(plan_scan(empty(26), p(26, 0), p(26, 0)), ScanPlan::Nothing);
    // A start one past the end would re-read everything: never handed to a Reader.
    assert_eq!(plan_scan(p(15, 4), p(15, 5), p(15, 5)), ScanPlan::Nothing);
    assert_eq!(plan_scan(p(15, 4), p(16, 0), p(16, 0)), ScanPlan::Nothing);
    // A window with one message in it is read, start and end on that message.
    assert_eq!(
        plan_scan(p(15, 4), p(15, 4), p(15, 5)),
        ScanPlan::Read {
            start: p(15, 4),
            end: ScanEnd::Through(p(15, 4)),
        }
    );
    assert_eq!(
        plan_scan(p(15, 4), p(11, 0), p(12, 0)),
        ScanPlan::Read {
            start: p(11, 0),
            end: ScanEnd::Before(p(12, 0)),
        }
    );
    // Between two messages: the same place for both ends.
    assert_eq!(plan_scan(p(15, 4), p(12, 0), p(12, 0)), ScanPlan::Nothing);
}

#[test]
fn read_to_the_end_from_the_start_is_proven() {
    let mut scan_of = track((7, 1), ScanEnd::Through(Position::new(7, 2)));
    assert_eq!(
        scan_of.read(&at(7, 1)),
        ScanRead {
            in_range: true,
            finished: false
        }
    );
    assert!(scan_of.read(&at(7, 2)).finished);
    assert!(scan_of.scan(false).read_proven);
    assert_eq!(scan_of.scan(false).read, 2);
}

#[test]
fn a_first_read_past_the_start_is_a_silent_trim_and_is_not_proven() {
    let mut scan_of = track((7, 1), ScanEnd::Through(Position::new(7, 3)));
    scan_of.read(&at(7, 3));
    let result = scan_of.scan(false);
    assert_eq!(result.stop, ScanStop::ReachedEnd);
    assert!(!result.read_proven);
    assert_eq!(result.first_read, Some(Position::new(7, 3)));
}

#[test]
fn a_hole_or_a_new_ledger_inside_the_range_is_not_proven() {
    let mut hole = track((7, 1), ScanEnd::Through(Position::new(7, 3)));
    hole.read(&at(7, 1));
    hole.read(&at(7, 3));
    assert!(!hole.scan(false).read_proven);
    let mut ledger = track((7, 1), ScanEnd::Through(Position::new(9, 0)));
    ledger.read(&at(7, 1));
    ledger.read(&at(9, 0));
    assert!(!ledger.scan(false).read_proven);
}

#[test]
fn a_message_at_the_end_marker_is_not_counted_and_finishes_it() {
    let mut scan_of = track((7, 1), ScanEnd::Before(Position::new(7, 2)));
    scan_of.read(&at(7, 1));
    assert_eq!(
        scan_of.read(&at(7, 2)),
        ScanRead {
            in_range: false,
            finished: true
        }
    );
    let result = scan_of.scan(false);
    assert_eq!((result.read, result.read_proven), (1, true));
    assert_eq!(result.last_read, Some(Position::new(7, 1)));
}

#[test]
fn a_batch_finishes_on_its_last_item_and_only_a_whole_entry_counts() {
    let member = |index, size| LiveMessage {
        batch_index: Some(index),
        batch_size: size,
        ..at(7, 1)
    };
    let mut scan_of = track((7, 1), ScanEnd::Through(Position::new(7, 1)));
    assert!(!scan_of.read(&member(0, 2)).finished);
    assert!(scan_of.read(&member(1, 2)).finished);
    assert!(scan_of.scan(false).read_proven);
}

#[test]
fn a_gap_a_skipped_entry_a_stop_or_a_disturbance_is_never_proven() {
    let whole = || {
        let mut t = track((7, 1), ScanEnd::Through(Position::new(7, 1)));
        t.read(&at(7, 1));
        t
    };
    assert!(whole().scan(false).read_proven);
    assert!(!whole().scan(true).read_proven);
    let mut gap = track((7, 1), ScanEnd::Through(Position::new(7, 2)));
    gap.read(&at(7, 1));
    gap.gap();
    assert_eq!(gap.scan(false).stop, ScanStop::Gap);
    assert!(!gap.scan(false).read_proven);
    let mut skipped = whole();
    skipped.skipped();
    assert!(!skipped.scan(false).read_proven);
    let stopped = track((7, 1), ScanEnd::Through(Position::new(7, 2)));
    assert_eq!(stopped.scan(false).stop, ScanStop::Stopped);
    assert!(!stopped.scan(false).read_proven);
    assert!(
        !ScanTrack::not_read("t".into(), ScanStop::PositionUnknown)
            .scan(false)
            .read_proven
    );
}

#[test]
fn a_hit_a_miss_and_a_guess_at_a_masked_field_cost_the_same_mask() {
    let body = format!(r#"{{"password":"{LONG}","note":"something shown"}}"#);
    let masked_only = message(body.as_bytes());
    let visible = message(format!(r#"{{"note":"{LONG}"}}"#).as_bytes());
    let cost = |read: &LiveMessage, value: &str| {
        MASKINGS.with(|count| count.set(0));
        let classified = search_classify(read, &search(value), &view());
        (
            MASKINGS.with(std::cell::Cell::get),
            classified.matches.len(),
        )
    };
    assert_eq!(
        cost(&masked_only, LONG),
        (1, 0),
        "a right guess at a masked field"
    );
    assert_eq!(
        cost(&masked_only, "nothing-anywhere-in-here"),
        (1, 0),
        "a wrong one"
    );
    assert_eq!(cost(&visible, LONG), (1, 1), "a hit it may see");
    assert_eq!(
        cost(&visible, "zz***zzzzzzzzzzzzzzzzz"),
        (1, 0),
        "the mask's own mark"
    );
}

#[test]
fn each_kind_of_evidence_is_named_with_its_place() {
    let mut read = message(format!(r#"{{"id":"{LONG}"}}"#).as_bytes());
    read.key = Some(LONG.to_owned());
    read.properties = vec![("orderId".to_owned(), LONG.to_owned())];
    let classified = search_classify(&read, &search(LONG), &view());
    let got: Vec<_> = classified.matches.iter().map(|m| m.basis).collect();
    assert_eq!(
        got,
        [
            SearchBasis::PropertyExact,
            SearchBasis::KeyExact,
            SearchBasis::BodyContains
        ]
    );
    assert!(!classified.body_not_scanned);
    let property = &classified.matches[0];
    assert_eq!(property.property.as_deref(), Some("orderId"));
    assert_eq!(
        (property.ledger_id, property.entry_id, property.batch_index),
        (7, 8, Some(2))
    );
}

#[test]
fn a_short_value_matches_only_whole_things() {
    let leaf = message(format!(r#"{{"id":"{SHORT}","n":[{{"m":1}}]}}"#).as_bytes());
    assert_eq!(bases(&leaf, SHORT, &view()), [SearchBasis::JsonLeafExact]);
    let number = message(br#"{"n":[{"m":123456}]}"#);
    assert_eq!(
        bases(&number, "123456", &view()),
        [SearchBasis::JsonLeafExact]
    );
    let inside = message(format!(r#"{{"id":"x{SHORT}x"}}"#).as_bytes());
    assert!(bases(&inside, SHORT, &view()).is_empty());
    let key_name = message(format!(r#"{{"{SHORT}":1}}"#).as_bytes());
    assert!(bases(&key_name, SHORT, &view()).is_empty());
    let mut key = message(b"");
    key.key = Some(SHORT.to_owned());
    assert_eq!(bases(&key, SHORT, &view()), [SearchBasis::KeyExact]);
}

#[test]
fn a_masked_property_never_hits() {
    let mut read = message(b"");
    read.properties = vec![("PassWord".to_owned(), LONG.to_owned())];
    assert!(bases(&read, LONG, &view()).is_empty());
}

#[test]
fn a_guess_across_the_edge_of_a_masked_field_does_not_hit() {
    let read = message(br#"{"password":"hunter2","note":"aaaaaaaaaaaaaaaaaaaa"}"#);
    let guess = r#"2","note":"aaaaaaaaaaaaaaaa"#;
    assert!(bases(&read, guess, &view()).is_empty());
}

#[test]
fn the_mask_itself_cannot_answer_a_guess() {
    // The field really ends in `***`; after masking its text looks the same as the guess.
    let body = br#"{"password":"zz***","note":"aaaaaaaaaaaaaaaaaaaa"}"#;
    let guess = r#"***","note":"aaaaaaaaaaaaaaaa"#;
    assert!(bases(&message(body), guess, &view()).is_empty());
    assert!(bases(&message(br#"{"password":"a****"}"#), "****", &view()).is_empty());
}

#[test]
fn a_long_value_is_compared_as_written_and_a_short_one_as_a_whole_value() {
    let body = format!(r#"{{"id":"ord{}u002d42"}}"#, '\\');
    let parsed: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        parsed["id"], SHORT,
        "the same value, written with an escape"
    );
    assert_eq!(
        bases(&message(body.as_bytes()), SHORT, &view()),
        [SearchBasis::JsonLeafExact]
    );
    let long = format!(r#"{{"id":"CANARY{}u002dorder-0123456789"}}"#, '\\');
    assert!(bases(&message(long.as_bytes()), LONG, &view()).is_empty());
}

#[test]
fn text_counts_only_when_the_view_shows_it() {
    let registered = SearchView {
        text_registered: true,
        ..view()
    };
    let text = format!("order {LONG} shipped");
    let read = message(text.as_bytes());
    assert_eq!(bases(&read, LONG, &registered), [SearchBasis::BodyContains]);
    assert!(bases(&read, SHORT, &registered).is_empty());
    for hidden in [
        search_classify(&read, &search(LONG), &view()),
        search_classify(
            &message(format!("password={LONG}").as_bytes()),
            &search(LONG),
            &registered,
        ),
    ] {
        assert!(hidden.matches.is_empty());
        assert!(hidden.body_not_scanned);
    }
}

#[test]
fn opaque_and_large_bodies_are_not_scanned_but_key_and_property_still_count() {
    let mut encrypted = message(LONG.as_bytes());
    encrypted.opaque = Some(Opaque::Encrypted);
    encrypted.key = Some(LONG.to_owned());
    let classified = search_classify(&encrypted, &search(LONG), &view());
    assert!(classified.body_not_scanned);
    assert_eq!(classified.matches[0].basis, SearchBasis::KeyExact);
    assert_eq!(classified.matches.len(), 1);

    let at_limit = format!(
        r#"{{"id":"{LONG}","pad":"{}"}}"#,
        "x".repeat(MAX_SCANNED_BODY_BYTES - LONG.len() - 18)
    );
    assert_eq!(at_limit.len(), MAX_SCANNED_BODY_BYTES);
    let scanned = message(at_limit.as_bytes());
    assert_eq!(bases(&scanned, LONG, &view()), [SearchBasis::BodyContains]);
    let over = format!("{at_limit} ");
    let classified = search_classify(&message(over.as_bytes()), &search(LONG), &view());
    assert!(classified.matches.is_empty() && classified.body_not_scanned);
}

#[test]
fn an_empty_body_is_not_counted_as_unscanned() {
    assert!(!search_classify(&message(b""), &search(LONG), &view()).body_not_scanned);
}

#[test]
fn a_traceparent_matches_another_span_of_its_trace_only_in_the_trace_property() {
    let value = format!("00-{TRACE_ID}-b7ad6b7169203331-01");
    let other_span = format!("00-{TRACE_ID}-00f067aa0ba902b7-00");
    let other_trace = "00-11111111111111111111111111111111-00f067aa0ba902b7-01";
    let of = |name: &str, property: &str| {
        let mut read = message(b"");
        read.properties = vec![(name.to_owned(), property.to_owned())];
        let search = SearchValue::new(SearchKind::Traceparent, value.clone()).unwrap();
        let classified = search_classify(&read, &search, &view());
        classified
            .matches
            .iter()
            .map(|m| m.basis)
            .collect::<Vec<_>>()
    };
    assert_eq!(of("TraceParent", &other_span), [SearchBasis::SameTrace]);
    assert_eq!(of("traceparent", &value), [SearchBasis::SameTrace]);
    assert!(of("traceparent", other_trace).is_empty());
    assert!(of("note", &other_span).is_empty());
    assert_eq!(of("note", &value), [SearchBasis::PropertyExact]);

    let masked = SearchView {
        rules: vec![MaskRule::Exact {
            exact: "traceparent".to_owned(),
        }],
        ..view()
    };
    let mut read = message(b"");
    read.properties = vec![("traceparent".to_owned(), other_span)];
    let search = SearchValue::new(SearchKind::Traceparent, value).unwrap();
    assert!(search_classify(&read, &search, &masked).matches.is_empty());
}

#[test]
fn a_value_that_cannot_be_searched_is_refused() {
    assert!(SearchValue::new(SearchKind::BusinessId, String::new()).is_none());
    assert!(SearchValue::new(SearchKind::Traceparent, "not-a-trace".to_owned()).is_none());
}

#[test]
fn no_partitions_prove_nothing() {
    let none = NotFound::new(Vec::new());
    assert_eq!(none.finding, NotFoundFinding::NotProven);
    assert!(none.words().starts_with("Not proven"));
}

#[test]
fn the_words_say_the_real_range() {
    let found = NotFound::new(vec![scan(true, 2)]);
    assert_eq!(found.finding, NotFoundFinding::ReadPartial);
    assert_eq!(
        found.words(),
        "persistent://t/ns/orders: read 7:1 to 7:9, 9 messages, 2 bodies not scanned. \
         None seen; outside this range is not known."
    );
    assert_eq!(
        NotFound::new(vec![scan(true, 0)]).finding,
        NotFoundFinding::ReadAllScanned
    );
}

mod properties {
    use super::*;

    fn long_value() -> impl Strategy<Value = String> {
        "[A-Za-z0-9-]{16,48}"
    }

    fn short_value() -> impl Strategy<Value = String> {
        "[A-Za-z0-9-]{1,15}"
    }

    fn any_scan() -> impl Strategy<Value = PartitionScan> {
        (any::<bool>(), 0..1000_u64, 0..1000_u64, any::<bool>()).prop_map(
            |(proven, read, not_scanned, empty)| PartitionScan {
                read,
                not_scanned,
                first_read: (!empty).then_some(Position::new(1, 2)),
                ..scan(proven, not_scanned)
            },
        )
    }

    proptest! {
        #![proptest_config(Config {
            failure_persistence: None,
            rng_seed: RngSeed::Fixed(0x5eed_3a5c_0003),
            ..Config::default()
        })]

        /// Same answer with the guess in a masked field as with something else there: no
        /// hit, and no count that moves.
        #[test]
        fn a_masked_value_does_not_hit_or_move_a_count(value in long_value()) {
            let body = format!(r#"{{"password":"{value}","note":"x"}}"#);
            let got = search_classify(&message(body.as_bytes()), &search(&value), &view());
            let control = search_classify(
                &message(br#"{"password":"other","note":"x"}"#),
                &search(&value),
                &view(),
            );
            prop_assert_eq!(got, control);
        }

        #[test]
        fn a_short_masked_value_does_not_hit(value in short_value()) {
            let body = format!(r#"{{"Password":{{"deep":["{value}"]}},"note":"!"}}"#);
            prop_assert!(bases(&message(body.as_bytes()), &value, &view()).is_empty());
        }

        /// Hidden text answers the same whether it holds the guess or not.
        #[test]
        fn hidden_text_does_not_move_a_count(value in long_value()) {
            let body = format!("plain {value}");
            let got = search_classify(&message(body.as_bytes()), &search(&value), &view());
            let control = search_classify(&message(b"plain ."), &search(&value), &view());
            prop_assert_eq!(got, control);
        }

        #[test]
        fn a_short_value_never_hits_inside_a_body(value in short_value()) {
            let leaf = format!(r#"{{"id":"!{value}!"}}"#);
            prop_assert!(bases(&message(leaf.as_bytes()), &value, &view()).is_empty());
            let registered = SearchView { text_registered: true, ..view() };
            let text = format!("! {value} !");
            prop_assert!(bases(&message(text.as_bytes()), &value, &registered).is_empty());
        }

        /// Above the display limit nothing counts, not even a key or a property, at any size.
        #[test]
        fn an_over_limit_message_never_hits(value in long_value(), over in 1_usize..64) {
            let mut read = message(format!(r#"{{"id":"{value}"}}"#).as_bytes());
            read.key = Some(value.clone());
            read.properties = vec![("id".to_owned(), value.clone())];
            let small = SearchView { max_message_bytes: read.held_bytes() - over, ..view() };
            let classified = search_classify(&read, &search(&value), &small);
            prop_assert!(classified.matches.is_empty());
            prop_assert!(classified.body_not_scanned);
            let fits = SearchView { max_message_bytes: read.held_bytes(), ..view() };
            prop_assert_eq!(bases(&read, &value, &fits).len(), 3);
        }

        #[test]
        fn not_found_never_says_it_does_not_exist(
            scans in prop::collection::vec(any_scan(), 0..4),
        ) {
            let words = NotFound::new(scans).words().to_lowercase();
            for banned in ["not exist", "doesn't exist", "no such", "不存在"] {
                prop_assert!(!words.contains(banned), "{}", words);
            }
            prop_assert!(words.ends_with("outside this range is not known."));
        }

        /// One unproven partition decides it, whatever the others and the counts say.
        #[test]
        fn not_proven_comes_first(
            scans in prop::collection::vec(any_scan(), 0..4),
            at in any::<prop::sample::Index>(),
        ) {
            let mut scans = scans;
            scans.push(scan(true, 0));
            let at = at.index(scans.len());
            scans[at].read_proven = false;
            let found = NotFound::new(scans);
            prop_assert_eq!(found.finding, NotFoundFinding::NotProven);
            prop_assert!(found.words().starts_with("Not proven read in full. "));
        }

        /// The value reaches no Debug output and no end frame, though it matched everywhere.
        #[test]
        fn the_value_never_leaves(value in long_value().prop_map(|v| format!("CANARY{v}"))) {
            let mut read = message(format!(r#"{{"id":"{value}"}}"#).as_bytes());
            read.key = Some(value.clone());
            read.properties = vec![("id".to_owned(), value.clone())];
            let search = search(&value);
            let classified = search_classify(&read, &search, &view());
            prop_assert_eq!(classified.matches.len(), 3);
            let found = NotFound::new(vec![scan(false, 1)]);
            let frame = serde_json::to_string(&found).unwrap();
            let matches = serde_json::to_string(&classified.matches).unwrap();
            for text in [
                format!("{search:?}"),
                format!("{read:?}"),
                format!("{classified:?}"),
                format!("{found:?}"),
                frame,
                matches,
                found.words(),
            ] {
                prop_assert!(!text.contains(&value), "{}", text);
            }
        }
    }
}
