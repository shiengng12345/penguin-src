//! The send guard's check (safe-sending spec §1.3, §1.5, §1.7) against the values the spec pins: the
//! incident's unfilled placeholders must block, soft template markers only warn, and markup, chat-card
//! tags and ordinary text pass silently, wherever the value sits (body, key or property).
//! Test data may use incident-like names; the guard's own source may not (last test).

use super::connection_extras::MaskRule;
use super::send::{
    validate_prepare_request, KeyEncoding, PayloadEncoding, SendPrepareRequest, SendProperty,
    SendTopic,
};
use super::send_check::*;
use base64::Engine;
use serde_json::{json, Value};
use std::time::Instant;

/// (value, rule, found) — spec §1.3 "Must block".
const MUST_BLOCK: &[(&str, &str, &str)] = &[
    ("<新 UUID>", "placeholder.wholeAngle", "<新 UUID>"),
    (
        "<当前 UTC 时间，ISO 8601>",
        "placeholder.wholeAngle",
        "<当前 UTC 时间，ISO 8601>",
    ),
    ("<YOUR_TOKEN>", "placeholder.wholeAngle", "<YOUR_TOKEN>"),
    ("<UUID>", "placeholder.wholeAngle", "<UUID>"),
    (" <新 UUID> ", "placeholder.wholeAngle", "<新 UUID>"),
    (
        "qat-penguin-lark-test-<当前毫秒时间戳>",
        "placeholder.angleInside",
        "<当前毫秒时间戳>",
    ),
    // A real sentence can look like this; the owner may send it as it is (§1.5).
    (
        "请于<截止日期>前处理",
        "placeholder.angleInside",
        "<截止日期>",
    ),
    ("REPLACE_ME", "placeholder.sentinel", "REPLACE_ME"),
    ("change_me", "placeholder.sentinel", "change_me"),
    ("PLACEHOLDER", "placeholder.sentinel", "PLACEHOLDER"),
    ("待填写", "placeholder.sentinel", "待填写"),
    ("***", "placeholder.sentinel", "***"),
];

/// (value, rule, found) — spec §1.3 "Must warn" (the property and binary cases are their own).
const MUST_WARN: &[(&str, &str, &str)] = &[
    ("Hi ${user_name}", "placeholder.templateVar", "${user_name}"),
    ("Hello {{name}}", "placeholder.templateVar", "{{name}}"),
    ("TODO", "placeholder.todo", "TODO"),
    ("tbd", "placeholder.todo", "tbd"),
    ("<uuid>", "placeholder.angleWord", "<uuid>"),
    ("<eventId>", "placeholder.angleWord", "<eventId>"),
    ("prefix-<timestamp>", "placeholder.angleWord", "<timestamp>"),
    ("List<String>", "placeholder.angleWord", "<String>"),
    ("<HH:mm>", "placeholder.angleWord", "<HH:mm>"),
    (
        "<YYYY-MM-DDTHH:mm:ssZ>",
        "placeholder.angleWord",
        "<YYYY-MM-DDTHH:mm:ssZ>",
    ),
    ("<ts>-<seq>", "placeholder.angleWord", "<ts>"),
    ("{新 UUID}", "placeholder.bracketed", "{新 UUID}"),
    ("[新 UUID]", "placeholder.bracketed", "[新 UUID]"),
    ("【当前时间】", "placeholder.bracketed", "【当前时间】"),
    ("＜新 UUID＞", "placeholder.bracketed", "＜新 UUID＞"),
];

/// Spec §1.3 "Must pass silently", plus tags with an attribute standing alone (`<at id=all>`, plan
/// §1.6: tags with attributes never count), which only the `=` `/` quote exclusion keeps out.
const MUST_PASS: &[&str] = &[
    "<font color=red>重要</font>",
    "<at id=all></at>",
    "<at user_id=\"ou_x\"></at>",
    "<b>粗体</b>",
    "<p>hi</p>",
    "<tag>x</tag>",
    "<br>",
    "<BR>",
    "<https://example.com/x>",
    "a<b and c>d",
    "John <john@example.com>",
    "x < y",
    "<>",
    "***1234",
    "TODO list",
    "REPLACE_ME later",
    "$100",
    "{name}",
    "[1, 2, 3]",
    "{\"a\": 1}",
    "<at id=all>",
    "<font color=红色>",
    "<a href=\"https://例子.com\">点我</a>",
];

fn property(name: &str, value: &str) -> SendProperty {
    SendProperty {
        key: name.into(),
        value: value.into(),
    }
}

fn hit(rule: &str, at: Location, found: Option<&str>) -> Finding {
    Finding {
        rule: rule.into(),
        at,
        found: found.map(str::to_string),
        found_class: None,
        expected: None,
        evidence: None,
    }
}

fn body(pointer: &str) -> Location {
    Location::Body {
        pointer: pointer.into(),
    }
}

fn named(name: &str) -> Location {
    Location::Property { name: name.into() }
}

fn scan_body(body: &Value) -> Scan {
    scan(body.to_string().as_bytes(), None, &[], &[])
}

/// The value as a body string at `/v`, as the message key, and as the property `note`.
fn each_place(value: &str) -> Vec<(Location, Scan)> {
    let note = [property("note", value)];
    vec![
        (body("/v"), scan_body(&json!({ "v": value }))),
        (Location::Key, scan(b"{}", Some(value.as_bytes()), &[], &[])),
        (named("note"), scan(b"{}", None, &note, &[])),
    ]
}

fn sorted(findings: &[Finding]) -> Vec<Finding> {
    let mut findings = findings.to_vec();
    findings.sort_by_key(|finding| serde_json::to_string(&finding.at).unwrap());
    findings
}

fn input<'a>(
    payload: &'a [u8],
    key: Option<&'a [u8]>,
    properties: &'a [SendProperty],
) -> CheckInput<'a> {
    CheckInput {
        connection_id: "conn-1",
        topic: "persistent://public/default/orders",
        payload,
        key,
        properties,
        masks: &[],
        contract: None,
        learned: None,
    }
}

const INCIDENT: &str = r#"{"id":"<新 UUID>","time":"<当前 UTC 时间，ISO 8601>","ref":"qat-penguin-lark-test-<当前毫秒时间戳>","amount":12,"note":"ok"}"#;

#[test]
fn the_incident_values_are_blocked_at_their_pointers() {
    let check = check(&input(INCIDENT.as_bytes(), None, &[]));
    assert_eq!(
        sorted(&check.blocking),
        vec![
            hit("placeholder.wholeAngle", body("/id"), Some("<新 UUID>")),
            hit(
                "placeholder.angleInside",
                body("/ref"),
                Some("<当前毫秒时间戳>")
            ),
            hit(
                "placeholder.wholeAngle",
                body("/time"),
                Some("<当前 UTC 时间，ISO 8601>")
            ),
        ]
    );
    assert!(check.warnings.is_empty(), "{:?}", check.warnings);
    assert_eq!(check.notes, vec![Note::NoContract]);
    assert!(
        check.ack_digest.is_some(),
        "a blocked message names its go-on digest"
    );
    // The AI's answer (spec §1.7) is this check without the digest.
    let mut wire = serde_json::to_value(&check).unwrap();
    wire.as_object_mut().unwrap().remove("ackDigest");
    assert_eq!(
        wire,
        json!({
            "blocking": [
                { "rule": "placeholder.wholeAngle", "at": { "in": "body", "pointer": "/id" }, "found": "<新 UUID>" },
                { "rule": "placeholder.angleInside", "at": { "in": "body", "pointer": "/ref" }, "found": "<当前毫秒时间戳>" },
                { "rule": "placeholder.wholeAngle", "at": { "in": "body", "pointer": "/time" }, "found": "<当前 UTC 时间，ISO 8601>" }
            ],
            "notes": ["noContract"]
        })
    );

    for &(value, rule, found) in MUST_BLOCK {
        for (at, scan) in each_place(value) {
            assert_eq!(
                scan.blocking,
                vec![hit(rule, at.clone(), Some(found))],
                "{value:?} at {at:?}"
            );
            assert!(
                scan.warnings.is_empty(),
                "{value:?} at {at:?}: {:?}",
                scan.warnings
            );
        }
    }
}

#[test]
fn markup_and_card_tags_are_not_placeholders() {
    for value in MUST_PASS {
        for (at, scan) in each_place(value) {
            assert!(
                scan.blocking.is_empty() && scan.warnings.is_empty(),
                "{value:?} at {at:?}: {:?} {:?}",
                scan.blocking,
                scan.warnings
            );
        }
    }
    let keyed = scan_body(&json!({ "<新 UUID>": 1 }));
    assert!(keyed.blocking.is_empty() && keyed.warnings.is_empty());
    let clean = check(&input(
        br#"{"id":"0192f3a0-7c1e-7d3a-9f00-123456789abc"}"#,
        None,
        &[],
    ));
    assert_eq!(
        clean.ack_digest, None,
        "nothing to go on past, nothing to name"
    );
    assert_eq!(clean.notes, vec![Note::NoContract]);
}

#[test]
fn soft_markers_only_warn() {
    for &(value, rule, found) in MUST_WARN {
        for (at, scan) in each_place(value) {
            assert!(
                scan.blocking.is_empty(),
                "{value:?} at {at:?}: {:?}",
                scan.blocking
            );
            assert_eq!(
                scan.warnings,
                vec![hit(rule, at.clone(), Some(found))],
                "{value:?} at {at:?}"
            );
        }
    }
    // A malformed trace context, under any spelling of its name; a valid one passes.
    let traceparent = [property("TraceParent", "00-abc")];
    let scan_ = scan(b"{}", None, &traceparent, &[]);
    assert_eq!(
        scan_.warnings,
        vec![hit(
            "property.traceparent",
            named("TraceParent"),
            Some("00-abc")
        )]
    );
    assert!(scan_.blocking.is_empty());
    let valid = [property(
        "traceparent",
        "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    )];
    let scan_ = scan(b"{}", None, &valid, &[]);
    assert!(scan_.blocking.is_empty() && scan_.warnings.is_empty());
    // Bytes that are not UTF-8 are not scanned, only noted.
    let binary = scan(&[0xff, 0xfe, 0x00, 0x80], None, &[], &[]);
    assert_eq!(binary.warnings, vec![hit("payload.binary", body(""), None)]);
    assert!(binary.blocking.is_empty());
    assert_eq!(binary.json, None);
}

#[test]
fn sentinels_match_whole_values_only() {
    for value in [
        "REPLACE_ME",
        "replace_me",
        "Replace_Me",
        "REPLACEME",
        "replaceme",
        "CHANGE_ME",
        "Change_Me",
        "CHANGEME",
        "changeme",
        "PLACEHOLDER",
        "placeholder",
        "待填写",
        "***",
        "  REPLACE_ME\t",
        "\u{3000}待填写\n",
    ] {
        let scan = scan_body(&json!({ "v": value }));
        assert_eq!(
            scan.blocking,
            vec![hit("placeholder.sentinel", body("/v"), Some(value.trim()))],
            "{value:?}"
        );
    }
    for value in [
        "REPLACE_ME later",
        "please REPLACE_ME",
        "x-PLACEHOLDER",
        "PLACEHOLDERS",
        "***1234",
        "****",
        "**",
        "待填写一下",
        "请填写",
        "REPLACE ME",
        "",
        "   ",
    ] {
        let scan = scan_body(&json!({ "v": value }));
        assert!(
            scan.blocking.is_empty() && scan.warnings.is_empty(),
            "{value:?}: {:?} {:?}",
            scan.blocking,
            scan.warnings
        );
    }
    for value in ["TODO", "tbd", "FixMe", " TODO "] {
        let scan = scan_body(&json!({ "v": value }));
        assert_eq!(scan.warnings.len(), 1, "{value:?}");
        assert_eq!(scan.warnings[0].rule, "placeholder.todo");
    }
    for value in ["TODO: later", "todos", "TBD soon"] {
        let scan = scan_body(&json!({ "v": value }));
        assert!(scan.warnings.is_empty(), "{value:?}: {:?}", scan.warnings);
    }
}

#[test]
fn keys_and_property_values_are_scanned() {
    let properties = [
        property("note", "REPLACE_ME"),
        property("<新 UUID>", "a property name is never checked"),
        property("x-penguin-id", "<新 UUID>"),
        property("greeting", "Hi ${user_name}"),
    ];
    let scan = scan(
        br#"{"id":"<UUID>"}"#,
        Some("<新 UUID>".as_bytes()),
        &properties,
        &[],
    );
    assert_eq!(
        sorted(&scan.blocking),
        sorted(&[
            hit("placeholder.wholeAngle", body("/id"), Some("<UUID>")),
            hit("placeholder.wholeAngle", Location::Key, Some("<新 UUID>")),
            hit("placeholder.sentinel", named("note"), Some("REPLACE_ME")),
            // A user-filled identity is sent as written, so it is checked like any value.
            hit(
                "placeholder.wholeAngle",
                named("x-penguin-id"),
                Some("<新 UUID>")
            ),
        ])
    );
    assert_eq!(
        scan.warnings,
        vec![hit(
            "placeholder.templateVar",
            named("greeting"),
            Some("${user_name}")
        )]
    );
    // The wire shape of each place.
    assert_eq!(
        serde_json::to_value(Location::Key).unwrap(),
        json!({ "in": "key" })
    );
    assert_eq!(
        serde_json::to_value(named("note")).unwrap(),
        json!({ "in": "property", "name": "note" })
    );
    // A key that is not UTF-8 is not scanned (and nothing breaks).
    let binary_key = scan_body_with_key(&[0xff, 0x00]);
    assert!(binary_key.blocking.is_empty() && binary_key.warnings.is_empty());
    let warned_key = scan_body_with_key(b"order-${id}");
    assert_eq!(
        warned_key.warnings,
        vec![hit("placeholder.templateVar", Location::Key, Some("${id}"))]
    );
}

fn scan_body_with_key(key: &[u8]) -> Scan {
    scan(b"{}", Some(key), &[], &[])
}

fn prepared(
    payload: String,
    encoding: PayloadEncoding,
    key: Option<(String, KeyEncoding)>,
) -> (Vec<u8>, Option<Vec<u8>>) {
    let (key, key_encoding) = match key {
        Some((key, encoding)) => (Some(key), encoding),
        None => (None, KeyEncoding::Utf8),
    };
    let request = SendPrepareRequest {
        connection_id: "conn-1".into(),
        topic: SendTopic {
            tenant: "public".into(),
            namespace: "default".into(),
            topic: "orders".into(),
            persistent: true,
        },
        payload,
        payload_encoding: encoding,
        key,
        key_encoding,
        properties: vec![],
        event_time_ms: None,
    };
    let prepared = validate_prepare_request(&request).expect("a valid request");
    (prepared.payload_bytes, prepared.key_bytes)
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[test]
fn every_encoding_is_checked_as_decoded_bytes() {
    let findings = |(payload, key): (Vec<u8>, Option<Vec<u8>>)| {
        let scan = scan(&payload, key.as_deref(), &[], &[]);
        (sorted(&scan.blocking), sorted(&scan.warnings))
    };
    let key = "<新 UUID>".to_string();
    let as_json = findings(prepared(
        INCIDENT.into(),
        PayloadEncoding::Json,
        Some((key.clone(), KeyEncoding::Utf8)),
    ));
    let as_text = findings(prepared(
        INCIDENT.into(),
        PayloadEncoding::Utf8,
        Some((key.clone(), KeyEncoding::Utf8)),
    ));
    let as_base64 = findings(prepared(
        b64(INCIDENT.as_bytes()),
        PayloadEncoding::Base64,
        Some((b64(key.as_bytes()), KeyEncoding::Base64)),
    ));
    assert_eq!(
        as_json.0.len(),
        4,
        "three body fields and the key: {:?}",
        as_json.0
    );
    assert_eq!(as_text, as_json);
    assert_eq!(as_base64, as_json);

    // Text that is not JSON is one value at pointer "", whichever way it was sent.
    let text = "请于<截止日期>前处理，然后 REPLACE_ME";
    for sent in [
        prepared(text.into(), PayloadEncoding::Utf8, None),
        prepared(b64(text.as_bytes()), PayloadEncoding::Base64, None),
    ] {
        let (blocking, warnings) = findings(sent);
        assert_eq!(
            blocking,
            vec![hit("placeholder.angleInside", body(""), Some("<截止日期>"))]
        );
        assert!(warnings.is_empty());
    }
    let whole = findings(prepared("REPLACE_ME".into(), PayloadEncoding::Utf8, None));
    assert_eq!(
        whole.0,
        vec![hit("placeholder.sentinel", body(""), Some("REPLACE_ME"))]
    );

    // Bytes that are not UTF-8 (only base64 can carry them): noted, not scanned.
    let (blocking, warnings) = findings(prepared(
        b64(&[0xc3, 0x28, 0xff]),
        PayloadEncoding::Base64,
        None,
    ));
    assert!(blocking.is_empty());
    assert_eq!(warnings, vec![hit("payload.binary", body(""), None)]);
}

#[test]
fn pointers_escape_tilde_and_slash() {
    let value = json!({ "a/b": { "m~n": ["ok", "<新 UUID>"] }, "": "<UUID>", "~1": "待填写" });
    let scan = scan_body(&value);
    let pointers: Vec<String> = sorted(&scan.blocking)
        .into_iter()
        .map(|finding| match finding.at {
            Location::Body { pointer } => pointer,
            other => panic!("not in the body: {other:?}"),
        })
        .collect();
    assert_eq!(pointers, vec!["/", "/a~1b/m~0n/1", "/~01"]);
    // RFC 6901: each pointer leads back to the value it flagged.
    for finding in &scan.blocking {
        let Location::Body { pointer } = &finding.at else {
            unreachable!()
        };
        let flagged = value.pointer(pointer).and_then(Value::as_str).unwrap();
        assert_eq!(Some(flagged.trim()), finding.found.as_deref(), "{pointer}");
    }
    assert_eq!(
        scan.json,
        Some(value),
        "the parsed body is kept for the contract check"
    );
}

#[test]
fn object_keys_never_decide_a_finding() {
    let keys_only = scan_body(&json!({
        "<新 UUID>": 1,
        "REPLACE_ME": "fine",
        "${x}": "ok",
        "TODO": { "待填写": true, "<YOUR_TOKEN>": [1, 2] }
    }));
    assert!(keys_only.blocking.is_empty() && keys_only.warnings.is_empty());
    let plain_key = scan_body(&json!({ "a": "<新 UUID>" }));
    let placeholder_key = scan_body(&json!({ "<UUID>": "<新 UUID>" }));
    assert_eq!(plain_key.blocking.len(), 1);
    assert_eq!(placeholder_key.blocking.len(), 1);
    assert_eq!(plain_key.blocking[0].rule, placeholder_key.blocking[0].rule);
    assert_eq!(placeholder_key.blocking[0].at, body("/<UUID>"));
}

#[test]
fn findings_are_capped_and_counted() {
    // `/m` blocks and warns: with the blocks full, its warning is still kept.
    let value = json!({ "b": vec!["<新 UUID>"; 60], "m": "<新 UUID> ${x}", "w": vec!["TODO"; 70] });
    let check = check(&input(value.to_string().as_bytes(), None, &[]));
    assert_eq!(check.blocking.len(), MAX_FINDINGS);
    assert_eq!(check.warnings.len(), MAX_FINDINGS);
    assert_eq!(check.more, 10 + 1 + 21);
    // The first ones in document order are kept.
    assert_eq!(check.blocking[49].at, body("/b/49"));
    assert_eq!(
        check.warnings[0],
        hit("placeholder.templateVar", body("/m"), Some("${x}"))
    );
    assert_eq!(check.warnings[1].at, body("/w/0"));

    // `found` is cut to 80 characters; a segment over 200 characters inside is not one.
    let long = format!("<{}>", "很长的占位".repeat(30));
    let scan = scan_body(&json!({ "v": long }));
    let found = scan.blocking[0].found.as_deref().unwrap();
    assert_eq!(found.chars().count(), MAX_FOUND_CHARS);
    assert!(long.starts_with(found));
    let too_long = format!("<{}>", "占".repeat(201));
    assert!(scan_body(&json!({ "v": too_long })).blocking.is_empty());
    let longest = format!("<{}>", "占".repeat(200));
    assert_eq!(scan_body(&json!({ "v": longest })).blocking.len(), 1);
}

#[test]
fn found_is_left_out_under_a_mask_rule() {
    let masks = [
        MaskRule::Exact {
            exact: "secret".into(),
        },
        MaskRule::Contains {
            contains: "token".into(),
        },
    ];
    let value = json!({
        "Secret": "<新 UUID>",
        "apiToken": "<YOUR_TOKEN>",
        "vault": { "secret": { "value": "REPLACE_ME" } },
        "list": { "secret": ["<UUID>"] },
        "id": "<新 UUID>"
    });
    let properties = [
        property("Auth-Token", "REPLACE_ME"),
        property("note", "REPLACE_ME"),
    ];
    let result = scan(
        value.to_string().as_bytes(),
        Some("<新 UUID>".as_bytes()),
        &properties,
        &masks,
    );
    let shown: Vec<(String, bool)> = sorted(&result.blocking)
        .into_iter()
        .map(|finding| {
            (
                serde_json::to_string(&finding.at).unwrap(),
                finding.found.is_some(),
            )
        })
        .collect();
    assert_eq!(
        shown,
        vec![
            (r#"{"in":"body","pointer":"/Secret"}"#.to_string(), false),
            (r#"{"in":"body","pointer":"/apiToken"}"#.to_string(), false),
            (r#"{"in":"body","pointer":"/id"}"#.to_string(), true),
            // The viewer masks a matched key's whole value, so nothing under it is echoed either.
            (
                r#"{"in":"body","pointer":"/list/secret/0"}"#.to_string(),
                false
            ),
            (
                r#"{"in":"body","pointer":"/vault/secret/value"}"#.to_string(),
                false
            ),
            (r#"{"in":"key"}"#.to_string(), true),
            (
                r#"{"in":"property","name":"Auth-Token"}"#.to_string(),
                false
            ),
            (r#"{"in":"property","name":"note"}"#.to_string(), true),
        ]
    );
    // Masking hides the text, never the finding.
    assert!(result
        .blocking
        .iter()
        .all(|finding| finding.rule.starts_with("placeholder.")));
    assert!(result.warnings.is_empty());
    let traceparent = [property("traceparent", "00-secret-token")];
    let token_masks = [MaskRule::Exact {
        exact: "traceparent".into(),
    }];
    let masked = scan(b"{}", None, &traceparent, &token_masks);
    assert_eq!(
        masked.warnings,
        vec![hit("property.traceparent", named("traceparent"), None)]
    );
}

/// Only the body's size bounds a key. Under one long key every finding keeps the start of its pointer, so the answer,
/// the frozen send and the AI's card stay small; a mask rule still reads the whole pointer.
#[test]
fn a_long_key_never_makes_a_long_finding() {
    let long = "k".repeat(1024 * 1024);
    let slots: serde_json::Map<String, Value> = (0..60)
        .map(|n| (format!("v{n:02}"), json!("<新 UUID>")))
        .collect();
    let mut body = serde_json::Map::new();
    body.insert(long.clone(), Value::Object(slots));
    let check = check(&input(
        Value::Object(body).to_string().as_bytes(),
        None,
        &[],
    ));
    assert_eq!((check.blocking.len(), check.more), (MAX_FINDINGS, 10));
    let Location::Body { pointer } = &check.blocking[0].at else {
        panic!("{:?}", check.blocking[0].at)
    };
    assert_eq!(pointer.chars().count(), MAX_POINTER_CHARS + 1);
    assert!(pointer.starts_with("/kkk") && pointer.ends_with('…'));
    let size = serde_json::to_string(&check).unwrap().len();
    assert!(size < 64 * 1024, "{size} bytes");

    let mut masked = serde_json::Map::new();
    masked.insert(long, json!({ "password": "<新 UUID>" }));
    let masks = [MaskRule::Contains {
        contains: "password".into(),
    }];
    let result = scan(
        Value::Object(masked).to_string().as_bytes(),
        None,
        &[],
        &masks,
    );
    assert_eq!(result.blocking.len(), 1);
    assert_eq!(
        result.blocking[0].found, None,
        "the mask rule reads past the cut"
    );
}

#[test]
fn the_ack_digest_binds_body_key_properties_findings_not_the_identity_or_evidence() {
    let payload = INCIDENT.as_bytes().to_vec();
    let key = b"order-1".to_vec();
    let properties = vec![
        property("note", "Hi ${user_name}"),
        property("x-penguin-id", "penguin-1"),
    ];
    let base = input(&payload, Some(&key), &properties);
    let check_ = check(&base);
    let digest = check_.ack_digest.clone().expect("findings name a digest");
    assert_eq!(digest.len(), 64);
    assert_eq!(
        digest,
        ack_digest(&base, &check_.blocking, &check_.warnings)
    );
    let digest_of = |input: &CheckInput<'_>| check(input).ack_digest.unwrap();
    assert_eq!(
        digest_of(&input(&payload, Some(&key), &properties)),
        digest,
        "the next press"
    );

    // Not the identity a fresh prepare stamps again, under any spelling of its name.
    let restamped = vec![
        property("note", "Hi ${user_name}"),
        property("X-Penguin-Id", "penguin-2"),
    ];
    assert_eq!(digest_of(&input(&payload, Some(&key), &restamped)), digest);

    // The body, the key, every other property, the connection and the topic.
    let other_body = INCIDENT
        .replace(r#""amount":12"#, r#""amount":13"#)
        .into_bytes();
    assert_ne!(
        digest_of(&input(&other_body, Some(&key), &properties)),
        digest
    );
    assert_ne!(
        digest_of(&input(&payload, Some(b"order-2"), &properties)),
        digest
    );
    assert_ne!(digest_of(&input(&payload, None, &properties)), digest);
    assert_ne!(
        digest_of(&input(&payload, Some(b""), &properties)),
        digest_of(&input(&payload, None, &properties)),
        "an empty key is not no key"
    );
    let other_value = vec![
        property("note", "Hi ${user}"),
        property("x-penguin-id", "penguin-1"),
    ];
    assert_ne!(
        digest_of(&input(&payload, Some(&key), &other_value)),
        digest
    );
    let renamed = vec![
        property("memo", "Hi ${user_name}"),
        property("x-penguin-id", "penguin-1"),
    ];
    assert_ne!(digest_of(&input(&payload, Some(&key), &renamed)), digest);
    let added = vec![
        property("note", "Hi ${user_name}"),
        property("x-penguin-id", "penguin-1"),
        property("trace", "1"),
    ];
    assert_ne!(digest_of(&input(&payload, Some(&key), &added)), digest);
    // Names are quoted, so one cannot pose as two: `a`=x, `b`=y never reads as a name `a=<hash of x>\nb`.
    let pair = vec![property("a", "x"), property("b", "y")];
    let forged = vec![property(
        &format!("a={}\nb", super::send::hex_digest(b"x")),
        "y",
    )];
    assert_ne!(
        digest_of(&input(&payload, Some(&key), &pair)),
        digest_of(&input(&payload, Some(&key), &forged))
    );
    let elsewhere = CheckInput {
        connection_id: "conn-2",
        ..input(&payload, Some(&key), &properties)
    };
    assert_ne!(digest_of(&elsewhere), digest);
    let other_topic = CheckInput {
        topic: "persistent://public/default/refunds",
        ..input(&payload, Some(&key), &properties)
    };
    assert_ne!(digest_of(&other_topic), digest);
    let bound = CheckInput {
        contract: Some(ContractRef {
            binding_digest: "b".repeat(64),
            pointer: String::new(),
            connection_id: None,
        }),
        ..input(&payload, Some(&key), &properties)
    };
    assert_ne!(
        digest_of(&bound),
        digest,
        "the contract it was checked against"
    );

    // The findings by level, rule and place, but not their found text, class, expectation or evidence.
    let (blocking, warnings) = (check_.blocking.clone(), check_.warnings.clone());
    let mut retold = warnings.clone();
    retold[0].found = Some("something else".into());
    retold[0].found_class = Some("string".into());
    retold[0].expected = Some("uuid-v7".into());
    retold[0].evidence = Some(Evidence {
        samples: 50,
        agreeing: 48,
        partitions: vec![0, 1, 2],
        from: "2026-11-28T00:00:00Z".into(),
        to: "2026-11-28T00:10:00Z".into(),
    });
    assert_eq!(ack_digest(&base, &blocking, &retold), digest);
    let mut other_rule = warnings.clone();
    other_rule[0].rule = "learned.format".into();
    assert_ne!(ack_digest(&base, &blocking, &other_rule), digest);
    let mut moved = warnings.clone();
    moved[0].at = named("memo");
    assert_ne!(ack_digest(&base, &blocking, &moved), digest);
    assert_ne!(ack_digest(&base, &blocking, &[]), digest);
    let mut promoted = blocking.clone();
    promoted.extend(warnings.clone());
    assert_ne!(
        ack_digest(&base, &promoted, &[]),
        digest,
        "a warning is not a block"
    );
}

#[test]
fn the_check_types_round_trip_through_serde() {
    let full = SendCheck {
        blocking: vec![hit(
            "placeholder.wholeAngle",
            body("/id"),
            Some("<新 UUID>"),
        )],
        warnings: vec![
            Finding {
                rule: "learned.format".into(),
                at: body("/time"),
                found: Some("abc".into()),
                found_class: Some("string".into()),
                expected: Some("uuid-v7".into()),
                evidence: Some(Evidence {
                    samples: 50,
                    agreeing: 48,
                    partitions: vec![0, 1, 2],
                    from: "2026-11-28T00:00:00Z".into(),
                    to: "2026-11-28T00:10:00Z".into(),
                }),
            },
            hit("placeholder.templateVar", Location::Key, Some("${id}")),
            hit("property.traceparent", named("traceparent"), None),
            hit("placeholder.angleWord", body("/time"), Some("<HH:mm>")),
        ],
        notes: vec![
            Note::NoContract,
            Note::FormatsNotLearned,
            Note::ContractFileChanged,
            Note::ContractFileMissing,
            Note::ContractFileUnchecked,
            Note::ContractFirstErrorOnly,
            Note::ContractOnOtherConnection,
        ],
        contract: Some(ContractRef {
            binding_digest: "b".repeat(64),
            pointer: "/payload".into(),
            connection_id: Some("conn-2".into()),
        }),
        learned: Some(LearnedRef {
            samples: 50,
            learned_at: 1_764_288_000_000,
        }),
        ack_digest: Some("a".repeat(64)),
        more: 3,
    };
    let wire = serde_json::to_value(&full).unwrap();
    assert_eq!(
        wire,
        json!({
            "blocking": [{ "rule": "placeholder.wholeAngle", "at": { "in": "body", "pointer": "/id" }, "found": "<新 UUID>" }],
            "warnings": [
                {
                    "rule": "learned.format",
                    "at": { "in": "body", "pointer": "/time" },
                    "found": "abc",
                    "foundClass": "string",
                    "expected": "uuid-v7",
                    "evidence": { "samples": 50, "agreeing": 48, "partitions": [0, 1, 2], "from": "2026-11-28T00:00:00Z", "to": "2026-11-28T00:10:00Z" }
                },
                { "rule": "placeholder.templateVar", "at": { "in": "key" }, "found": "${id}" },
                { "rule": "property.traceparent", "at": { "in": "property", "name": "traceparent" } },
                { "rule": "placeholder.angleWord", "at": { "in": "body", "pointer": "/time" }, "found": "<HH:mm>" }
            ],
            "notes": [
                "noContract", "formatsNotLearned", "contractFileChanged", "contractFileMissing",
                "contractFileUnchecked", "contractFirstErrorOnly", "contractOnOtherConnection"
            ],
            "contract": { "bindingDigest": "b".repeat(64), "pointer": "/payload", "connectionId": "conn-2" },
            "learned": { "samples": 50, "learnedAt": 1_764_288_000_000_i64 },
            "ackDigest": "a".repeat(64),
            "more": 3
        })
    );
    assert_eq!(serde_json::from_value::<SendCheck>(wire).unwrap(), full);
    // An empty check is an empty object, and reads back.
    assert_eq!(
        serde_json::to_value(SendCheck::default()).unwrap(),
        json!({})
    );
    assert_eq!(
        serde_json::from_value::<SendCheck>(json!({})).unwrap(),
        SendCheck::default()
    );

    // The ledger's record: a count per rule and place kind, never a pointer, a name or a value.
    let record = CheckRecord::of(&full);
    let record_wire = serde_json::to_value(&record).unwrap();
    assert_eq!(
        record_wire,
        json!({
            "rules": [
                { "rule": "learned.format", "kind": "body", "count": 1 },
                { "rule": "placeholder.angleWord", "kind": "body", "count": 1 },
                { "rule": "placeholder.templateVar", "kind": "key", "count": 1 },
                { "rule": "placeholder.wholeAngle", "kind": "body", "count": 1 },
                { "rule": "property.traceparent", "kind": "property", "count": 1 }
            ],
            "asIs": false,
            "warningsAcked": false,
            "bindingDigest": "b".repeat(64)
        })
    );
    let text = record_wire.to_string();
    for leak in [
        "/id",
        "/time",
        "新",
        "abc",
        "${id}",
        "\"traceparent\"",
        "<HH:mm>",
    ] {
        assert!(!text.contains(leak), "the record keeps {leak:?}: {text}");
    }
    assert_eq!(
        serde_json::from_value::<CheckRecord>(record_wire).unwrap(),
        record
    );
    let counted = CheckRecord::of(&check(&input(
        br#"{"a":"<UUID>","b":"<UUID>","c":"TODO"}"#,
        None,
        &[],
    )));
    assert_eq!(
        counted.rules,
        vec![
            RuleCount {
                rule: "placeholder.todo".into(),
                kind: "body".into(),
                count: 1
            },
            RuleCount {
                rule: "placeholder.wholeAngle".into(),
                kind: "body".into(),
                count: 2
            },
        ]
    );
    assert_eq!(counted.binding_digest, None);
}

/// A body of `target` bytes or a little less: many small records of markup, text, numbers and ids,
/// with one placeholder at the very end.
fn big_body(target: usize) -> String {
    let mut text = String::with_capacity(target);
    text.push_str("{\"items\":[");
    let mut index = 0_usize;
    while text.len() < target - 400 {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&format!(
            r#"{{"id":"item-{index:08}","name":"名字 {index}","html":"<p>hi</p><b>粗体</b>","note":"a<b and c>d","price":{index}.5,"ok":true,"tags":["x","{{name}}","[1, 2]"]}}"#
        ));
        index += 1;
    }
    text.push_str(r#"],"last":"<新 UUID>"}"#);
    text
}

#[test]
fn a_sixteen_mib_body_is_checked_quickly() {
    let text = big_body(16 * 1024 * 1024);
    assert!(text.len() <= 16 * 1024 * 1024);
    let started = Instant::now();
    let check = check(&input(text.as_bytes(), None, &[]));
    let elapsed = started.elapsed();
    let build = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    println!(
        "send_check gate: a {:.1} MiB JSON body checked in {} ms ({build} build)",
        text.len() as f64 / (1024.0 * 1024.0),
        elapsed.as_millis()
    );
    assert_eq!(
        check.blocking,
        vec![hit(
            "placeholder.wholeAngle",
            body("/last"),
            Some("<新 UUID>")
        )]
    );
    assert!(check.warnings.is_empty(), "{:?}", check.warnings);
    // The gate (spec §4) is for a release build; a debug build only has to stay linear.
    let limit_ms = if cfg!(debug_assertions) { 15_000 } else { 400 };
    assert!(elapsed.as_millis() < limit_ms, "{} ms", elapsed.as_millis());
}

/// Words and patterns of one company that product code must never carry (spec §0.1 R1).
const COMPANY_TOKENS: &[&str] = &[
    "event_id",
    "event_name",
    "event_version",
    "businessid",
    "occurred_at",
    ".dlq",
    "qat.",
    "lark",
    "notification",
    "catalog.json",
    "schemas/",
    "[a-za-z0-9_-]{1,200}",
];

/// The guard's product sources; each later task adds the files it creates (spec T1). The bridge's broker tools carry
/// the prepare tool's description and its `next` hints (T2).
const GUARD_SOURCES: &[(&str, &str)] = &[
    ("send_check.rs", include_str!("send_check.rs")),
    // 讯息去向 (linkage item 3): Pulsar's own conventions only.
    ("journey.rs", include_str!("journey.rs")),
    (
        "ai_bridge/tools/broker.rs",
        include_str!("../ai_bridge/tools/broker.rs"),
    ),
];

#[test]
fn the_guard_code_names_no_company_data() {
    for (file, source) in GUARD_SOURCES {
        let source = source.to_lowercase();
        for token in COMPANY_TOKENS {
            assert!(
                !source.contains(token),
                "{file} names `{token}`: the guard holds generic rules only"
            );
        }
    }
}
