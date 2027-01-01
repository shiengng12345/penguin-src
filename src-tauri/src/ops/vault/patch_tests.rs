//! `vault_patch` without a server: the path parser, the span editor, each op on a native object and on JSON held as
//! text, the "nothing removed" checks, and the sources.
use serde_json::{json, Value};

use super::*;

fn args(sources: Value, ops: Value) -> PatchArgs {
    serde_json::from_value(json!({ "site": "CP", "env": "UAT", "mount": "secret", "sources": sources, "targets": [ { "path": "app/uat", "ops": ops } ] })).unwrap()
}

/// `ops` merged into `snapshot`; each named source holds the given value (generated when `true`).
fn run_with(snapshot: &str, ops: Value, sources: &[(&str, Value, bool)]) -> Result<Merged, BridgeError> {
    let specs: Vec<Value> = sources.iter().map(|(id, _, _)| json!({ "id": id, "generate": {} })).collect();
    let checked = check_args(&args(json!(specs), ops))?;
    let materials: Vec<Material> = sources
        .iter()
        .map(|(id, v, generated)| Material { id: (*id).into(), value: v.clone(), origin: if *generated { format!("generated:{id}") } else { format!("copied:{id}@v3") }, generated: *generated })
        .collect();
    merge(snapshot, &checked.targets[0].ops, &materials)
}

fn run(snapshot: &str, ops: Value) -> Result<Merged, BridgeError> {
    run_with(snapshot, ops, &[])
}

fn code(result: Result<Merged, BridgeError>) -> String {
    result.map(|_| "ok".to_owned()).unwrap_or_else(|e| e.code)
}

fn steps(path: &str) -> Vec<Step> {
    parse_path(path).unwrap()
}

/// serde's pretty text with `unit` indent and `newline`, as a person's editor would have saved it.
fn pretty_with(v: &Value, unit: &str, newline: &str) -> String {
    let mut out = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(unit.as_bytes()));
    serde::Serialize::serialize(v, &mut ser).unwrap();
    String::from_utf8(out).unwrap().replace('\n', newline)
}

// --- paths ------------------------------------------------------------------------------------------

#[test]
fn paths_take_dots_indexes_and_quoted_keys_and_read_back() {
    assert_eq!(steps("A.b-c.d[0]"), vec![Step::Name("A".into()), Step::Name("b-c".into()), Step::Name("d".into()), Step::Index(0)]);
    assert_eq!(steps(r#"A["x.y"].z[10][2]"#), vec![Step::Name("A".into()), Step::Name("x.y".into()), Step::Name("z".into()), Step::Index(10), Step::Index(2)]);
    assert_eq!(steps(r#"["a.b"].c"#), vec![Step::Name("a.b".into()), Step::Name("c".into())]);
    assert_eq!(steps(r#"A["q\"[]"]"#), vec![Step::Name("A".into()), Step::Name("q\"[]".into())]);
    for path in ["A.b.c[0]", r#"A["x.y"].z[1]"#, r#"["a.b"]"#, r#"A["]"]"#, "a\"b.c"] {
        assert_eq!(show(&steps(path)), path, "{path}");
    }
    assert_eq!(steps(&vec!["k"; 32].join(".")).len(), 32);
    // 512 bytes exactly, every key within 256.
    assert_eq!(steps(&format!("{}.{}", "k".repeat(256), "k".repeat(255))).len(), 2);
}

#[test]
fn bad_paths_are_refused() {
    let long_key = "k".repeat(257);
    let too_many = vec!["k"; 33].join(".");
    let too_long = format!("{}.x", "k".repeat(511));
    // Every key within 256 bytes and 3 steps, but 602 bytes in all.
    let long_path = vec!["k".repeat(200); 3].join(".");
    for bad in [
        "", ".", "a.", ".a", "a..b", "[0]", "a[-1]", "a[01]", "a[]", "a[x]", "a[0", "a]", "a[0]b", "a.[0]", r#"a.["b"]"#, r#"a[""]"#, r#"a["b"#,
        "a\u{0}b", "a\nb", "a\u{200B}b", "a\u{202E}b", "a\u{00AD}b", "a[\"\\u200b\"]", r#"a["\u0001"]"#, "a[99999999999999999999999]",
        &long_key, &too_many, &too_long, &long_path,
    ] {
        assert_eq!(parse_path(bad).unwrap_err().code, "INVALID_ARGS", "{bad:?}");
    }
}

// --- the span editor ---------------------------------------------------------------------------------

#[test]
fn the_dialog_shows_numbers_as_stored() {
    let doc = r#"{"n":1.50,"e":1e3,"big":12345678901234567890123,"s":"a\u00e9","o":{"k":[1,{}],"x":[]},"t":"{\"p\":2.50}"}"#;
    assert_eq!(
        text::pretty(doc).unwrap(),
        "{\n  \"n\": 1.50,\n  \"e\": 1e3,\n  \"big\": 12345678901234567890123,\n  \"s\": \"a\\u00e9\",\n  \"o\": {\n    \"k\": [\n      1,\n      {}\n    ],\n    \"x\": []\n  },\n  \"t\": \"{\\\"p\\\":2.50}\"\n}"
    );
    assert!(text::pretty(r#"{"a":1,"a":2}"#).is_none());
}

#[test]
fn compact_text_gets_compact_inserts_and_keeps_every_other_byte() {
    let doc = r#"{"n":1.50,"e":1e3,"big":1234567890123456789012345,"s":"café <","u":"\u00e9\n\/","B":{"x":[1,2]},"E":{},"L":[]}"#;
    let out = run(doc, json!([{ "op": "add", "path": "B.y", "value": "v" }, { "op": "append", "path": "B.x", "value": 3 }, { "op": "add", "path": "E.k", "value": true }, { "op": "append", "path": "L", "value": { "a": [1] } }, { "op": "add", "path": "z", "value": { "p": 1 } }])).unwrap();
    assert_eq!(
        out.proposed.as_str(),
        r#"{"n":1.50,"e":1e3,"big":1234567890123456789012345,"s":"café <","u":"\u00e9\n\/","B":{"x":[1,2,3],"y":"v"},"E":{"k":true},"L":[{"a":[1]}],"z":{"p":1}}"#
    );
}

#[test]
fn one_line_text_with_spaces_keeps_its_spacing() {
    let out = run(r#"{ "a": { "k": 1 }, "l": [ 1 ] }"#, json!([{ "op": "add", "path": "a.j", "value": 2 }, { "op": "append", "path": "l", "value": 2 }])).unwrap();
    assert_eq!(out.proposed.as_str(), r#"{ "a": { "k": 1, "j": 2 }, "l": [ 1, 2 ] }"#);
}

#[test]
fn pretty_text_in_any_indent_or_newline_stays_as_its_editor_would_write_it() {
    let before = json!({ "a": { "keys": ["k1"], "n": 1 }, "only": { "k": 1 } });
    let after = json!({ "a": { "keys": ["k1", "k2"], "n": 1, "zz": { "deep": ["x", "y"] } }, "only": { "k": 1, "zz": [1] }, "zz": "end" });
    for (unit, newline) in [("  ", "\n"), ("    ", "\n"), ("\t", "\n"), ("  ", "\r\n"), ("\t", "\r\n")] {
        for trailing in ["", newline] {
            let doc = pretty_with(&before, unit, newline) + trailing;
            let out = run(
                &doc,
                json!([
                    { "op": "append", "path": "a.keys", "value": "k2" },
                    { "op": "add", "path": "a.zz", "value": { "deep": ["x", "y"] } },
                    { "op": "append", "path": "only.zz", "value": 1, "createParents": true },
                    { "op": "add", "path": "zz", "value": "end" }
                ]),
            )
            .unwrap();
            assert_eq!(out.proposed.as_str(), pretty_with(&after, unit, newline) + trailing, "unit {unit:?} newline {newline:?}");
        }
    }
}

#[test]
fn a_set_replaces_one_value_span_only() {
    let doc = "{\n  \"A\": \"old\",\n  \"N\": 1.50,\n  \"T\": true\n}\n";
    let out = run(doc, json!([{ "op": "set", "path": "A", "value": "new" }, { "op": "set", "path": "T", "value": false }, { "op": "set", "path": "N", "value": 2 }])).unwrap();
    assert_eq!(out.proposed.as_str(), "{\n  \"A\": \"new\",\n  \"N\": 2,\n  \"T\": false\n}\n");
}

#[test]
fn the_scanner_is_strict() {
    for bad in [r#"{"a":1,"a":2}"#, r#"{"a":1} x"#, r#"{"a":1,}"#, "[1,]", r#"{"a":01}"#, r#"{"a":"\x"}"#, "{\"a\":\"\u{1}\"}", "", "nul", "[1 2]"] {
        assert!(text::scan(bad).is_none(), "{bad:?}");
    }
    let deep = format!("{}{}", "[".repeat(66), "]".repeat(66));
    assert!(text::scan(&deep).is_none());
    for good in [r#" {"a":[1,-2.5e+3,true,false,null,"é\n"]} "#, "0", r#""x""#, "{}"] {
        assert!(text::scan(good).is_some(), "{good:?}");
    }
}

// --- each op, on a native object and on JSON held as text ----------------------------------------------

/// The same tree as a native object under `S`, and as JSON text in the string `S`.
fn both_shapes(inner: &Value) -> [(String, bool); 2] {
    let native = json!({ "S": inner, "other": "x" }).to_string();
    let text = json!({ "S": serde_json::to_string_pretty(inner).unwrap(), "other": "x" }).to_string();
    [(native, false), (text, true)]
}

/// `S` of a proposed secret, opened when it is text.
fn s_of(out: &Merged) -> Value {
    let v: Value = serde_json::from_str(&out.proposed).unwrap();
    match &v["S"] {
        Value::String(t) => serde_json::from_str(t).unwrap(),
        other => other.clone(),
    }
}

#[test]
fn add_creates_a_new_key_never_overwrites_and_creates_parents_on_request() {
    let inner = json!({ "verify": { "requesters": { "fpms": { "keys": ["f1"] } } }, "n": 1 });
    for (doc, as_text) in both_shapes(&inner) {
        let out = run(&doc, json!([{ "op": "add", "path": "S.verify.mode", "value": "strict" }])).unwrap();
        assert_eq!(s_of(&out)["verify"]["mode"], "strict");
        assert_eq!(out.stored_as_text.contains("S"), as_text);
        assert_eq!(code(run(&doc, json!([{ "op": "add", "path": "S.verify.requesters.fpms", "value": {} }]))), "FIELD_EXISTS");
        assert_eq!(code(run(&doc, json!([{ "op": "add", "path": "S.nope.x", "value": 1 }]))), "FIELD_NOT_FOUND");
        assert_eq!(code(run(&doc, json!([{ "op": "add", "path": "S.n.x", "value": 1 }]))), "TYPE_MISMATCH");
        let created = run(&doc, json!([{ "op": "add", "path": "S.verify.requesters.ccms.keys", "value": ["c1"], "createParents": true }])).unwrap();
        let s = s_of(&created);
        assert_eq!(s["verify"]["requesters"]["ccms"], json!({ "keys": ["c1"] }));
        assert_eq!(s["verify"]["requesters"]["fpms"], json!({ "keys": ["f1"] }));
        let ops: Vec<(&str, &str, &str)> = created.changes.iter().map(|c| (c.op, c.path.as_str(), c.from.as_str())).collect();
        assert_eq!(ops, vec![("add", "S.verify.requesters.ccms", "parent"), ("add", "S.verify.requesters.ccms.keys", "literal")]);
    }
}

#[test]
fn set_changes_one_scalar_of_the_same_type_only() {
    let inner = json!({ "host": "a", "port": 1, "on": true, "obj": { "k": 1 }, "list": ["x"], "nil": null });
    for (doc, _) in both_shapes(&inner) {
        let out = run(&doc, json!([{ "op": "set", "path": "S.host", "value": "b" }, { "op": "set", "path": "S.port", "value": 2 }, { "op": "set", "path": "S.on", "value": false }])).unwrap();
        let s = s_of(&out);
        assert_eq!((s["host"].clone(), s["port"].clone(), s["on"].clone()), (json!("b"), json!(2), json!(false)));
        // The dialog reads the old value from the snapshot (the cards); the change keeps the new one.
        assert_eq!(out.changes[0].after, Some(json!("b")));
        assert_eq!(s["list"], json!(["x"]));
        for (path, value) in [("S.host", json!(1)), ("S.port", json!("2")), ("S.on", json!(1)), ("S.obj", json!({})), ("S.list", json!([])), ("S.nil", json!("x")), ("S.obj", json!(1))] {
            assert_eq!(code(run(&doc, json!([{ "op": "set", "path": path, "value": value }]))), "TYPE_MISMATCH", "{path}");
        }
        assert_eq!(code(run(&doc, json!([{ "op": "set", "path": "S.missing", "value": "x" }]))), "FIELD_NOT_FOUND");
        // A list item is never replaced: that would remove the old item.
        assert_eq!(code(run(&doc, json!([{ "op": "set", "path": "S.list[0]", "value": "y" }]))), "INVALID_ARGS");
    }
}

#[test]
fn set_on_a_field_holding_json_text_is_refused_and_the_other_entries_survive() {
    let signing = json!({ "verify": { "requesters": { "fpms": { "keys": ["f1"] } } } });
    let as_text = json!({ "REQUEST_SIGNING": signing.to_string(), "PLAIN": "{not json" }).to_string();
    let error = run(&as_text, json!([{ "op": "set", "path": "REQUEST_SIGNING", "value": "{}" }])).err().expect("an error");
    assert_eq!(error.code, "TYPE_MISMATCH");
    assert!(error.message_zh.contains("JSON 文本"));
    // Text that does not parse as an object or list is ordinary text.
    assert!(run(&as_text, json!([{ "op": "set", "path": "PLAIN", "value": "y" }])).is_ok());
    assert_eq!(code(run(&as_text, json!([{ "op": "test", "path": "PLAIN.x" }]))), "TYPE_MISMATCH");
    // JSON text Penguin cannot edit inside (a repeated key, as Vault and serde accept) is still JSON text: never
    // replaced whole, and `kept` refuses losing it.
    let repeated = r#"{"verify":{"k":1},"sign":{"a":1},"sign":{"b":2}}"#;
    let doc = json!({ "REQUEST_SIGNING": repeated }).to_string();
    assert_eq!(code(run(&doc, json!([{ "op": "set", "path": "REQUEST_SIGNING", "value": "x" }]))), "TYPE_MISMATCH");
    assert_eq!(code(run(&doc, json!([{ "op": "add", "path": "REQUEST_SIGNING.new", "value": "x" }]))), "TYPE_MISMATCH");
    let set = [steps("REQUEST_SIGNING")];
    let sets: Vec<&[Step]> = set.iter().map(Vec::as_slice).collect();
    assert!(!kept(&json!({ "R": repeated }), &json!({ "R": "x" }), &mut Vec::new(), &[]));
    assert!(!kept(&json!({ "REQUEST_SIGNING": repeated }), &json!({ "REQUEST_SIGNING": "x" }), &mut Vec::new(), &sets));
    assert!(run(&doc, json!([{ "op": "add", "path": "OTHER", "value": "x" }])).is_ok(), "a sibling is still added");
    let native = json!({ "REQUEST_SIGNING": signing }).to_string();
    assert_eq!(code(run(&native, json!([{ "op": "set", "path": "REQUEST_SIGNING", "value": "{}" }]))), "TYPE_MISMATCH");
    for doc in [&as_text, &native] {
        let out = run(doc, json!([{ "op": "append", "path": "REQUEST_SIGNING.verify.requesters.ccms.keys", "value": "c1", "createParents": true }])).unwrap();
        let v: Value = serde_json::from_str(&out.proposed).unwrap();
        let rs = v["REQUEST_SIGNING"].as_str().map(|t| serde_json::from_str::<Value>(t).unwrap()).unwrap_or_else(|| v["REQUEST_SIGNING"].clone());
        assert_eq!(rs["verify"]["requesters"]["fpms"]["keys"], json!(["f1"]));
    }
}

#[test]
fn append_adds_at_the_end_creates_a_list_and_skips_a_source_value_already_there() {
    let inner = json!({ "keys": ["k1", "k2"], "obj": {} });
    for (doc, _) in both_shapes(&inner) {
        let out = run(&doc, json!([{ "op": "append", "path": "S.keys", "value": "k3" }])).unwrap();
        assert_eq!(s_of(&out)["keys"], json!(["k1", "k2", "k3"]));
        assert_eq!(out.changes[0].path, "S.keys[2]");
        assert_eq!(code(run(&doc, json!([{ "op": "append", "path": "S.obj", "value": 1 }]))), "TYPE_MISMATCH");
        assert_eq!(code(run(&doc, json!([{ "op": "append", "path": "S.none", "value": 1 }]))), "FIELD_NOT_FOUND");
        let created = run(&doc, json!([{ "op": "append", "path": "S.none", "value": 1, "createParents": true }])).unwrap();
        assert_eq!(s_of(&created)["none"], json!([1]));
        // A literal equal to an item is added again (no equality probe); a source value is not (a repair is safe to repeat).
        let literal = run(&doc, json!([{ "op": "append", "path": "S.keys", "value": "k1" }])).unwrap();
        assert_eq!(s_of(&literal)["keys"], json!(["k1", "k2", "k1"]));
        assert!(literal.writes);
        let same = run_with(&doc, json!([{ "op": "append", "path": "S.keys", "source": "key" }]), &[("key", json!("k2"), true)]).unwrap();
        assert!(!same.writes && same.changes[0].skipped);
        assert_eq!(same.changes[0].path, "S.keys[1]");
        assert_eq!(same.proposed.as_str(), doc);
    }
}

#[test]
fn test_requires_the_path_and_its_type_and_changes_nothing() {
    let inner = json!({ "requesters": {}, "list": [1] });
    for (doc, _) in both_shapes(&inner) {
        let out = run(&doc, json!([{ "op": "test", "path": "S.requesters", "type": "object" }, { "op": "test", "path": "S.list[0]" }])).unwrap();
        assert!(!out.writes && out.changes.is_empty());
        assert_eq!(out.proposed.as_str(), doc);
        assert_eq!(code(run(&doc, json!([{ "op": "test", "path": "S.requesters", "type": "array" }]))), "TYPE_MISMATCH");
        let missing = run(&doc, json!([{ "op": "test", "path": "S.requesters.ccms.keys" }])).err().expect("an error");
        assert_eq!(missing.code, "FIELD_NOT_FOUND");
        assert_eq!(missing.details.as_deref().unwrap()["reached"], "S.requesters");
        assert_eq!(code(run(&doc, json!([{ "op": "test", "path": "S.list[1]" }]))), "FIELD_NOT_FOUND");
    }
}

#[test]
fn a_second_text_layer_and_broken_text_are_refused() {
    let nested = json!({ "S": json!({ "T": json!({ "a": 1 }).to_string() }).to_string() }).to_string();
    assert_eq!(code(run(&nested, json!([{ "op": "add", "path": "S.T.b", "value": 1 }]))), "TYPE_MISMATCH");
    let dup = json!({ "S": r#"{"a":1,"a":2}"# }).to_string();
    assert_eq!(code(run(&dup, json!([{ "op": "add", "path": "S.b", "value": 1 }]))), "TYPE_MISMATCH");
    let broken = json!({ "S": "{\"a\": 1" }).to_string();
    let error = run(&broken, json!([{ "op": "add", "path": "S.b", "value": 1 }])).err().expect("an error");
    assert_eq!(error.code, "TYPE_MISMATCH");
    assert!(!format!("{error:?}").contains("\\\"a\\\""), "{error:?}");
}

#[test]
fn json_text_keeps_its_layout_byte_for_byte_outside_the_insert() {
    let inner = "{\n    \"verify\": {\n        \"requesters\": {\n            \"fpms\": { \"keys\": [\"f1\"] }\n        }\n    },\n    \"n\": 1.50\n}\n";
    let doc = json!({ "REQUEST_SIGNING": inner, "A": "1" }).to_string();
    let out = run(&doc, json!([{ "op": "add", "path": "REQUEST_SIGNING.verify.requesters.ccms", "value": { "keys": ["c1"] } }])).unwrap();
    let v: Value = serde_json::from_str(&out.proposed).unwrap();
    let expected = "{\n    \"verify\": {\n        \"requesters\": {\n            \"fpms\": { \"keys\": [\"f1\"] },\n            \"ccms\": {\n                \"keys\": [\n                    \"c1\"\n                ]\n            }\n        }\n    },\n    \"n\": 1.50\n}\n";
    assert_eq!(v["REQUEST_SIGNING"].as_str().unwrap(), expected);
    assert_eq!(out.stored_as_text.iter().collect::<Vec<_>>(), vec!["REQUEST_SIGNING"]);
}

// --- argument rules ----------------------------------------------------------------------------------

#[test]
fn argument_rules_are_checked_before_anything_is_read() {
    let check = |sources: Value, ops: Value| check_args(&args(sources, ops)).map(|_| ()).unwrap_err().code;
    let gen = json!([{ "id": "k", "generate": {} }]);
    for (sources, ops) in [
        (json!([]), json!([])),
        (json!([]), json!([{ "op": "add", "path": "a" }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": null }])),
        (gen.clone(), json!([{ "op": "add", "path": "a", "value": 1, "source": "k" }])),
        (json!([]), json!([{ "op": "test", "path": "a", "value": 1 }])),
        (json!([]), json!([{ "op": "set", "path": "a", "value": 1, "createParents": true }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": 1, "type": "string" }])),
        (json!([]), json!([{ "op": "add", "path": "a", "source": "nope" }])),
        (gen.clone(), json!([{ "op": "add", "path": "a", "value": 1 }])),
        (json!([{ "id": "k", "generate": {}, "copyFrom": { "path": "a/b", "field": "x" } }]), json!([{ "op": "add", "path": "a", "source": "k" }])),
        (json!([{ "id": "k", "generate": { "bytes": 8 } }]), json!([{ "op": "add", "path": "a", "source": "k" }])),
        (json!([{ "id": "Bad-Id", "generate": {} }]), json!([{ "op": "add", "path": "a", "source": "Bad-Id" }])),
        (json!([{ "id": "k", "generate": {} }, { "id": "k", "generate": {} }]), json!([{ "op": "add", "path": "a", "source": "k" }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": 1 }, { "op": "add", "path": "a", "value": 2 }])),
        (json!([]), json!([{ "op": "set", "path": "a", "value": 1 }, { "op": "add", "path": "a.b", "value": 2 }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": "x\u{200B}y" }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": "x".repeat(17 * 1024) }])),
        (json!([]), json!([{ "op": "add", "path": "a", "value": (0..17).fold(json!(1), |v, _| json!([v])) }])),
    ] {
        assert_eq!(check(sources.clone(), ops.clone()), "INVALID_ARGS", "{sources} {ops}");
    }
    // Several appends to one list, and an op under an object an earlier add created, are fine.
    assert!(check_args(&args(json!([]), json!([{ "op": "append", "path": "l", "value": 1 }, { "op": "append", "path": "l", "value": 2 }, { "op": "add", "path": "o", "value": {} }, { "op": "add", "path": "o.k", "value": 1 }]))).is_ok());
    let two_same: PatchArgs = serde_json::from_value(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [
        { "path": "a/b", "ops": [{ "op": "test", "path": "x" }] }, { "path": "/a/b/", "mount": "secret", "ops": [{ "op": "test", "path": "x" }] } ] })).unwrap();
    assert_eq!(check_args(&two_same).map(|_| ()).unwrap_err().code, "INVALID_ARGS");
    let no_place = serde_json::from_value::<PatchArgs>(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [], "extra": 1 }));
    assert!(no_place.is_err(), "unknown fields are refused");
    let many_ops: Vec<Value> = (0..33).map(|i| json!({ "op": "test", "path": format!("k{i}") })).collect();
    assert_eq!(check(json!([]), json!(many_ops)), "INVALID_ARGS");
}

// --- the checks on the result ----------------------------------------------------------------------------

#[test]
fn kept_catches_every_removal_or_shrink_including_through_json_text() {
    let before = json!({ "A": "1", "L": [1, 2], "O": { "k": 1 }, "T": json!({ "keys": ["k1"], "x": { "y": 1 } }).to_string() });
    let ok = |after: Value, sets: &[&str]| {
        let sets: Vec<Vec<Step>> = sets.iter().map(|s| steps(s)).collect();
        let sets: Vec<&[Step]> = sets.iter().map(Vec::as_slice).collect();
        kept(&before, &after, &mut Vec::new(), &sets)
    };
    let mut grown = before.clone();
    grown["L"] = json!([1, 2, 3]);
    grown["N"] = json!("new");
    grown["T"] = json!(json!({ "keys": ["k1", "k2"], "x": { "y": 1 }, "z": 1 }).to_string());
    assert!(ok(grown, &[]));
    for (name, after) in [
        ("key removed", json!({ "L": [1, 2], "O": { "k": 1 }, "T": before["T"] })),
        ("list shrunk", json!({ "A": "1", "L": [1], "O": { "k": 1 }, "T": before["T"] })),
        ("list item changed", json!({ "A": "1", "L": [9, 2], "O": { "k": 1 }, "T": before["T"] })),
        ("object emptied", json!({ "A": "1", "L": [1, 2], "O": {}, "T": before["T"] })),
        ("text emptied", json!({ "A": "1", "L": [1, 2], "O": { "k": 1 }, "T": "{}" })),
        ("text key gone", json!({ "A": "1", "L": [1, 2], "O": { "k": 1 }, "T": json!({ "keys": ["k1"] }).to_string() })),
        ("text list shrunk", json!({ "A": "1", "L": [1, 2], "O": { "k": 1 }, "T": json!({ "keys": [], "x": { "y": 1 } }).to_string() })),
        ("text turned native", json!({ "A": "1", "L": [1, 2], "O": { "k": 1 }, "T": { "keys": ["k1"], "x": { "y": 1 } } })),
        ("leaf changed", json!({ "A": "2", "L": [1, 2], "O": { "k": 1 }, "T": before["T"] })),
    ] {
        assert!(!ok(after, &[]), "{name}");
    }
    let mut set = before.clone();
    set["A"] = json!("2");
    assert!(ok(set.clone(), &["A"]));
    // A `set` leaf keeps its type, and a JSON-text field is never an exempt leaf.
    set["A"] = json!(2);
    assert!(!ok(set, &["A"]));
    let mut wiped = before.clone();
    wiped["T"] = json!("{}");
    assert!(!ok(wiped, &["T"]));
}

#[test]
fn a_broken_editor_or_an_injected_wipe_is_caught_before_any_write() {
    let doc = json!({ "S": json!({ "keys": ["k1"] }).to_string(), "A": "1" }).to_string();
    let good = run(&doc, json!([{ "op": "append", "path": "S.keys", "value": "k2" }])).unwrap();
    verify(&doc, &good.proposed, &good.changes).unwrap();
    let wrong_place = good.proposed.replace("k2", "k3");
    let dropped = json!({ "S": json!({ "keys": ["k1", "k2"] }).to_string() }).to_string();
    let wiped = json!({ "S": "{}", "A": "1" }).to_string();
    let extra = json!({ "S": json!({ "keys": ["k1", "k2"] }).to_string(), "A": "1", "B": "sneaked" }).to_string();
    for bad in [wrong_place.as_str(), &dropped, &wiped, &extra, "not json"] {
        assert_eq!(verify(&doc, bad, &good.changes).unwrap_err().code, "INTERNAL", "{bad}");
    }
    assert_eq!(verify(&doc, &wiped, &[]).unwrap_err().code, "INTERNAL");
}

// --- values ---------------------------------------------------------------------------------------------

#[test]
fn generated_values_have_the_asked_length_and_encoding() {
    let hex = generate(32, Encoding::Hex).unwrap();
    assert!(crate::client_signing::valid_signing_key(&hex), "{}", hex.len());
    assert_ne!(*hex, *generate(32, Encoding::Hex).unwrap());
    assert_eq!(generate(16, Encoding::Hex).unwrap().len(), 32);
    let b64 = generate(32, Encoding::Base64).unwrap();
    assert_eq!((b64.len(), b64.ends_with('=')), (44, true));
    let url = generate(32, Encoding::Base64url).unwrap();
    assert_eq!(url.len(), 43);
    assert!(url.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_eq!(generate(64, Encoding::Base64url).unwrap().len(), 86);
}

#[test]
fn one_source_value_goes_everywhere_it_is_named_and_results_carry_no_value() {
    let doc = json!({ "a": { "keys": [] }, "b": { "keys": ["old"] } }).to_string();
    let key = "c".repeat(64);
    let out = run_with(&doc, json!([{ "op": "append", "path": "a.keys", "source": "key" }, { "op": "append", "path": "b.keys", "source": "key" }]), &[("key", json!(key), true)]).unwrap();
    let v: Value = serde_json::from_str(&out.proposed).unwrap();
    assert_eq!((v["a"]["keys"][0].as_str(), v["b"]["keys"][1].as_str()), (Some(key.as_str()), Some(key.as_str())));
    let shape = &out.changes[0].shape;
    assert_eq!(*shape, json!({ "type": "string", "length": 64 }));
    // A copied value gives its type only (no length), so a copy is no length probe.
    let copied = run_with(&doc, json!([{ "op": "append", "path": "a.keys", "source": "key" }]), &[("key", json!(key), false)]).unwrap();
    assert_eq!(copied.changes[0].shape, json!({ "type": "string" }));
    assert_eq!(copied.changes[0].from, "copied:key@v3");
}

#[test]
fn literal_set_equal_or_not_gives_the_same_changes() {
    let doc = json!({ "A": "same" }).to_string();
    let equal = run(&doc, json!([{ "op": "set", "path": "A", "value": "same" }])).unwrap();
    let other = run(&doc, json!([{ "op": "set", "path": "A", "value": "diff" }])).unwrap();
    assert!(equal.writes && other.writes);
    let seen = |m: &Merged| m.changes.iter().map(|c| (c.op, c.path.clone(), c.shape.clone(), c.from.clone(), c.skipped)).collect::<Vec<_>>();
    assert_eq!(seen(&equal), seen(&other));
}

/// Canary: every refusal on a secret full of values names paths and types only, never a stored or source value.
#[test]
fn no_error_or_change_record_carries_a_value() {
    let canary = "CANARY-9f3b2c";
    let inner = json!({ "keys": [format!("{canary}-k")], "host": format!("{canary}-h"), "o": { "x": format!("{canary}-x") } });
    let mut seen = Vec::new();
    for (doc, _) in both_shapes(&inner) {
        let broken = json!({ "S": format!("{{\"{canary}\": 1"), "P": format!("{canary}-plain") }).to_string();
        for (d, ops) in [
            (&doc, json!([{ "op": "add", "path": "S.host", "value": 1 }])),
            (&doc, json!([{ "op": "set", "path": "S.host", "value": 1 }])),
            (&doc, json!([{ "op": "set", "path": "S.o", "value": "v" }])),
            (&doc, json!([{ "op": "append", "path": "S.host", "value": 1 }])),
            (&doc, json!([{ "op": "test", "path": "S.o.missing.deeper" }])),
            (&doc, json!([{ "op": "test", "path": "S.host.x" }])),
            (&doc, json!([{ "op": "test", "path": "S.keys[5]" }])),
            (&doc, json!([{ "op": "test", "path": "S.o", "type": "array" }])),
            (&broken, json!([{ "op": "add", "path": "S.b", "value": 1 }])),
            (&broken, json!([{ "op": "add", "path": "P.b", "value": 1 }])),
        ] {
            let error = run(d, ops.clone()).err().unwrap_or_else(|| panic!("{ops} should fail"));
            seen.push(serde_json::to_string(&error).unwrap() + &format!("{error:?}"));
        }
        let ok = run_with(&doc, json!([{ "op": "set", "path": "S.host", "source": "k" }, { "op": "append", "path": "S.keys", "source": "k" }]), &[("k", json!(format!("{canary}-src")), false)]).unwrap();
        seen.extend(ok.changes.iter().map(|c| format!("{} {} {} {}", c.op, c.path, c.shape, c.from)));
    }
    let hits = seen.iter().filter(|s| s.contains(canary)).count();
    assert_eq!(hits, 0, "{:?}", seen.iter().find(|s| s.contains(canary)));
}

#[test]
fn values_the_dialog_could_not_show_exactly_are_refused() {
    assert!(shows_exactly(&json!("line one\nline two\ttab")));
    assert!(shows_exactly(&json!({ "k": "v\u{1}" })), "an object shows escaped controls as written");
    for bad in [json!("a\u{200B}b"), json!("a\u{202E}b"), json!("a\u{FEFF}"), json!("a\u{1}b"), json!({ "k\u{200B}": 1 }), json!("x".repeat(POPUP_CHARS + 1))] {
        assert!(!shows_exactly(&bad), "{}", bad.to_string().chars().take(40).collect::<String>());
    }
    assert!(shows_exactly(&json!("x".repeat(POPUP_CHARS))));
}

/// Phase 1 timing gate: plan + merge of a 1 MiB / 2000-field secret, and a span edit of 256 KiB JSON text.
#[test]
fn a_full_size_secret_merges_within_budget() {
    let mut inner = serde_json::Map::new();
    for i in 0..2000 {
        inner.insert(format!("svc{i:04}"), json!({ "keys": ["k".repeat(64)], "n": 1.5 }));
    }
    let text = serde_json::to_string_pretty(&json!({ "requesters": inner })).unwrap();
    // 1998 plain fields filled so the whole secret is just under 1 MiB, the JSON-text field, and one added: 2000 fields.
    let filler = (1_040_000 - Value::from(text.as_str()).to_string().len()) / 1998 - "\"FIELD_0000\":\"\",".len();
    let mut map = serde_json::Map::new();
    for i in 0..1998 {
        map.insert(format!("FIELD_{i:04}"), json!("v".repeat(filler)));
    }
    map.insert("REQUEST_SIGNING".into(), json!(text));
    let doc = serde_json::to_string(&map).unwrap();
    assert!(doc.len() > 1_000_000 && doc.len() < 1024 * 1024, "{}", doc.len());
    let ops = json!([
        { "op": "test", "path": "REQUEST_SIGNING.requesters", "type": "object" },
        { "op": "append", "path": "REQUEST_SIGNING.requesters.svc1999.keys", "source": "key" },
        { "op": "append", "path": "REQUEST_SIGNING.requesters.ccms.keys", "source": "key", "createParents": true },
        { "op": "add", "path": "NEW_FIELD", "value": "x" }
    ]);
    // Best of 3: other tests run in parallel and would otherwise time this test's scheduling, not the merge.
    let best = |f: &dyn Fn()| {
        (0..3)
            .map(|_| {
                let started = std::time::Instant::now();
                f();
                started.elapsed()
            })
            .min()
            .unwrap()
    };
    let merged = best(&|| {
        let out = run_with(&doc, ops.clone(), &[("key", json!("c".repeat(64)), true)]).unwrap();
        let proposed: serde_json::Map<String, Value> = serde_json::from_str(&out.proposed).unwrap();
        check_data(&proposed).unwrap();
    });

    let big_text = text[..].to_owned();
    assert!(big_text.len() >= 256 * 1024, "{}", big_text.len());
    let span = best(&|| {
        let root = text::scan(&big_text).unwrap();
        let edited = text::insert_member(&big_text, &root, "zz", &json!({ "keys": ["x"] }));
        assert!(edited.starts_with(&big_text[..big_text.len() - 2]));
    });
    eprintln!("TIMING merge_1MiB_2000_fields={:.2}ms span_edit_{}KiB={:.2}ms (debug={})", merged.as_secs_f64() * 1e3, big_text.len() / 1024, span.as_secs_f64() * 1e3, cfg!(debug_assertions));
    // The gate (50 ms / 10 ms) is for release (`cargo test --release --lib a_full_size_secret`); a debug build only
    // reports, as its speed depends on the machine and on what runs beside it.
    if !cfg!(debug_assertions) {
        assert!(merged.as_millis() <= 50, "merge took {merged:?}");
        assert!(span.as_millis() <= 10, "span edit took {span:?}");
    }
}

// --- the confirm popup's cards (owner 12-27, look A 左右对比) ------------------------------------------------

/// A plan without a server: `args` checked, each target merged into its snapshot (base versions 2, 3, …).
fn plan_of(args: Value, snapshots: &[&str], sources: Vec<Material>) -> Plan {
    let a: PatchArgs = serde_json::from_value(args).unwrap();
    let checked = check_args(&a).unwrap();
    let targets = checked
        .targets
        .iter()
        .zip(snapshots)
        .enumerate()
        .map(|(i, (c, snap))| TargetPlan {
            mount: c.mount.clone(),
            path: c.path.clone(),
            base_version: i as u64 + 2,
            scheduled_deletion: false,
            snapshot: Zeroizing::new((*snap).to_owned()),
            merged: merge(snap, &c.ops, &sources).unwrap(),
        })
        .collect();
    Plan { args: a, sources, targets }
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| matches!(c, '\u{3000}'..='\u{303f}' | '\u{3400}'..='\u{9fff}' | '\u{ff00}'..='\u{ffef}'))
}

/// The popup reads keys in Vault's order only because serde_json sorts them (no `preserve_order`): turning that feature
/// on would silently show Penguin's insertion order instead (JSON-MOCK.md).
#[test]
fn serde_json_keeps_no_order_so_the_cards_show_vaults_order() {
    let v: Value = serde_json::from_str(r#"{"b":1,"_x":2,"FIELD_10":3,"FIELD_1":4,"a":{"z":1,"Z":2},"FIELD_02":5}"#).unwrap();
    assert_eq!(v.as_object().unwrap().keys().collect::<Vec<_>>(), ["FIELD_02", "FIELD_1", "FIELD_10", "_x", "a", "b"]);
    assert_eq!(serde_json::to_string(&v["a"]).unwrap(), r#"{"Z":2,"z":1}"#);
}

#[test]
fn cards_count_values_not_the_parents_made_on_the_way() {
    let ops = json!([
        { "op": "append", "path": "A.B.LIST", "value": "x", "createParents": true },
        { "op": "add", "path": "A.B.NAME", "value": "n" },
        { "op": "add", "path": "C.D.E", "value": 1, "createParents": true }
    ]);
    let p = plan_of(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [ { "path": "app/uat", "ops": ops } ] }), &[r#"{"Z":"z"}"#], Vec::new());
    // Five parents (A, A.B, A.B.LIST, C, C.D) are changes for the check, not values for the owner.
    assert_eq!(p.targets[0].merged.changes.iter().filter(|c| c.from == "parent").count(), 5);
    let r = readable(&p);
    assert_eq!((r.headline.zh.as_str(), r.headline.en.as_str()), ("在 CP UAT 改 1 个 Vault secret：新增 3 个值，不删除任何内容", "Change 1 Vault secret on CP UAT: add 3 values, remove nothing"));
    assert_eq!(r.note.as_ref().unwrap().zh, "这 3 个值都是 AI 给的，请核对。键的顺序就是写入后 Vault 里的顺序（Vault 按字母排，大写在前）");
    assert_eq!(r.cards[0].after, json!({ "A": { "B": { "LIST": ["x"], "NAME": "n" } }, "C": { "D": { "E": 1 } }, "Z": "z" }));
    assert_eq!((r.cards[0].base, r.cards[0].writes), (2, true));
    assert!(r.sections.is_empty() && r.warnings.is_empty(), "{:#?}", r);
}

#[test]
fn cards_open_json_held_as_text_say_so_and_note_a_value_already_there() {
    let inner = serde_json::to_string_pretty(&json!({ "keys": ["k1"] })).unwrap();
    let snap = json!({ "SIGN": inner, "ID": "abc" }).to_string();
    let ops = json!([{ "op": "append", "path": "SIGN.keys", "source": "k" }, { "op": "set", "path": "ID", "source": "same" }]);
    let a = json!({ "site": "CP", "env": "UAT", "mount": "secret", "sources": [ { "id": "k", "generate": {} }, { "id": "same", "generate": {} } ], "targets": [ { "path": "app/uat", "ops": ops } ] });
    let sources = vec![
        Material { id: "k".into(), value: json!("k2"), origin: "generated:k".into(), generated: true },
        Material { id: "same".into(), value: json!("abc"), origin: "copied:same@v4".into(), generated: false },
    ];
    let p = plan_of(a, &[&snap], sources);
    let r = readable(&p);
    let card = &r.cards[0];
    // The text as Vault keeps it in both columns, opened by the UI in its own order.
    assert_eq!(card.before["SIGN"], json!(inner));
    assert_eq!(serde_json::from_str::<Value>(card.after["SIGN"].as_str().unwrap()).unwrap(), json!({ "keys": ["k1", "k2"] }));
    assert_eq!(card.opened, [json!(["SIGN"])]);
    let notes: Vec<(&str, &str)> = card.notes.iter().map(|n| (n.zh.as_str(), n.en.as_str())).collect();
    assert_eq!(notes, [
        ("ID 已经有这个值，不重复写入", "ID already has this value: not written again"),
        ("SIGN 存的是一段 JSON 文本，这里按它自己的顺序展开来看；Penguin 只在里面插入或修改，其余不变", "SIGN holds JSON as text, opened here in its own order to read; Penguin only inserts or changes inside it and leaves the rest as it is"),
    ]);
    // The skipped set is no change: one value added, nothing changed.
    assert_eq!(r.headline.en, "Change 1 Vault secret on CP UAT: add 1 value, remove nothing");
}

#[test]
fn every_card_text_is_in_both_languages_and_english_has_no_chinese() {
    let snap_a = json!({ "N": 1, "T": serde_json::to_string(&json!({ "big": 1 })).unwrap() }).to_string();
    let snap_b = json!({ "M": "old" }).to_string();
    let a = json!({
        "site": "CP", "env": "UAT", "mount": "secret",
        "sources": [ { "id": "g", "generate": { "bytes": 16, "encoding": "base64" } }, { "id": "c", "copyFrom": { "path": "src/x", "field": "F" } } ],
        "targets": [
            { "path": "a/uat", "ops": [ { "op": "add", "path": "BIG", "value": 9_007_199_254_740_993_u64 }, { "op": "add", "path": "T.k", "source": "g" }, { "op": "add", "path": "C", "source": "c" } ] },
            { "path": "b/uat", "ops": [ { "op": "set", "path": "M", "value": "new" } ] }
        ]
    });
    let sources = vec![
        Material { id: "g".into(), value: json!("AAAAAAAAAAAAAAAAAAAAAA=="), origin: "generated:g".into(), generated: true },
        Material { id: "c".into(), value: json!("copied-value"), origin: "copied:c@v7".into(), generated: false },
    ];
    let r = readable(&plan_of(a, &[&snap_a, &snap_b], sources));
    let mut texts = vec![r.headline.clone(), r.badge.clone().unwrap(), r.note.clone().unwrap()];
    texts.extend(r.warnings.iter().map(|w| w.text.clone()));
    texts.extend(r.cards.iter().flat_map(|c| c.notes.clone()));
    for s in &r.sections {
        texts.push(s.title.clone());
        texts.extend(s.note.clone());
        texts.extend(s.rows.iter().map(|row| row.label.clone()));
    }
    assert!(texts.len() >= 12, "{texts:#?}");
    for one in &texts {
        assert!(!has_cjk(&one.en), "Chinese in English: {one:?}");
        assert!(!one.zh.is_empty() && !one.en.is_empty(), "{one:?}");
    }
    let warns: Vec<&str> = r.warnings.iter().map(|w| w.text.en.as_str()).collect();
    assert_eq!(warns, [
        "The two secrets are written one after the other: if the second fails, the first stays written",
        "1 existing value is changed; the old one stays in the previous version",
        "BIG: the number 9007199254740993 is too big for Vault, which keeps it as 9007199254740992",
    ]);
    // 2 of the 4 values are the AI's (BIG and M); the generated and the copied ones are not.
    // T is JSON text opened in its own order: the line says so (vp RECHECK nit 1).
    assert_eq!(r.note.as_ref().unwrap().en, "2 of the 4 values come from the AI: check them. Keys are in the order Vault keeps them after the write (sorted A to Z, capitals first; JSON text opened here keeps its own order)");
    assert_eq!(r.sections[1].note.as_ref().unwrap().zh, "从第 7 版复制，写入 1 处，AI 看不到");
    // Inside JSON held as text a number is text to Vault: not warned about (T.big stays 1 anyway).
    assert_eq!(r.cards[0].after["T"], json!(r#"{"big":1,"k":"AAAAAAAAAAAAAAAAAAAAAA=="}"#));
    // A value Penguin made or copied is Penguin's, not the AI's (REVIEW-correctness F9).
    use crate::ai_bridge::readable::Source;
    assert!(r.sections.iter().flat_map(|s| &s.rows).all(|row| row.source == Source::Penguin), "{:#?}", r.sections);
}

fn readable_of(snap: &str, ops: Value) -> crate::ai_bridge::readable::Readable {
    readable(&plan_of(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [ { "path": "app/uat", "ops": ops } ] }), &[snap], Vec::new()))
}

/// Vault keeps JSON held as text byte for byte, so the card shows it in the text's own order (the new key last), and
/// keeps it shut when the UI's JSON.parse would show it otherwise (REVIEW-correctness F1 F2, owner-ui 1, security F2).
#[test]
fn cards_open_json_text_in_its_own_order_and_keep_it_shut_when_it_would_read_otherwise() {
    let snap = json!({
        "SIGN": r#"{"z":1}"#,
        "ODD": r#"{"id":9007199254740993}"#,
        "DEC": r#"{"r":1.50}"#,
        "IDX": r#"{"10":"a","2":"b"}"#,
        "HID": r#"{"h":"x\u200by"}"#,
    })
    .to_string();
    let ops = json!(["SIGN", "ODD", "DEC", "IDX", "HID"].map(|f| json!({ "op": "add", "path": format!("{f}.a"), "value": 2 })));
    let card = readable_of(&snap, ops).cards.remove(0);
    assert_eq!(card.opened, [json!(["SIGN"])]);
    let sign = card.after["SIGN"].as_str().unwrap();
    assert!(sign.find("\"z\"").unwrap() < sign.find("\"a\"").unwrap(), "Vault keeps the text: z first, the new a last: {sign}");
    // Shut: shown as the text, every spelling as Vault keeps it.
    assert!(card.after["ODD"].as_str().unwrap().contains("9007199254740993"));
    assert!(card.after["DEC"].as_str().unwrap().contains("1.50"));
    let notes: Vec<&str> = card.notes.iter().map(|n| n.zh.as_str()).collect();
    assert_eq!(notes, ["SIGN 存的是一段 JSON 文本，这里按它自己的顺序展开来看；Penguin 只在里面插入或修改，其余不变", "DEC、HID、IDX、ODD 存的是一段 JSON 文本，展开后有的内容会看起来不一样，所以这里照原文显示"]);
    for (raw, opens) in [(r#"{"a":[1,-2,0.5,1e3]}"#, false), (r#"{"a":[1,-2,0.5]}"#, true), (r#"{"a":-0}"#, false), (r#"{"a":0.0000001}"#, false), (r#"[true,null,"x"]"#, true), (r#""x""#, false)] {
        assert_eq!(opens_exactly(raw), opens, "{raw}");
    }
}

/// A `set` is written even when it reads the same as now: the card says so and keeps that line marked (REVIEW-correctness
/// F3, security F3).
#[test]
fn cards_name_a_set_that_writes_what_is_already_there() {
    let r = readable_of(r#"{"DB_HOST":"pg.example.net","N":1,"M":"old"}"#, json!([
        { "op": "set", "path": "DB_HOST", "value": "pg.example.net" },
        { "op": "set", "path": "N", "value": 1.0 },
        { "op": "set", "path": "M", "value": "new" }
    ]));
    assert_eq!(r.headline.en, "Change 1 Vault secret on CP UAT: change 3 values, remove nothing");
    let card = &r.cards[0];
    assert_eq!(card.sets, [json!(["DB_HOST"]), json!(["N"]), json!(["M"])]);
    let notes: Vec<(&str, &str)> = card.notes.iter().map(|n| (n.zh.as_str(), n.en.as_str())).collect();
    assert_eq!(notes, [
        ("DB_HOST 写入的值和现在一样，Vault 仍会多出一版", "DB_HOST: the value written is the same as now; Vault still makes a new version"),
        ("N 写入的值和现在一样，Vault 仍会多出一版", "N: the value written is the same as now; Vault still makes a new version"),
    ]);
}

/// A character that does not show is written out in the card, so two keys never fall into one and every value written
/// shows (REVIEW-correctness F4, security F1).
#[test]
fn cards_write_out_characters_that_do_not_show() {
    let r = readable_of("{\"a\u{200B}\":\"old\",\"b\":\"x\u{00AD}y\",\"c\":\"tab\\there\"}", json!([{ "op": "add", "path": "a", "value": "new" }]));
    let shown = r.cleaned();
    assert_eq!(shown.cards[0].after, json!({ "a": "new", "a<U+200B>": "old", "b": "x<U+00AD>y", "c": "tab\there" }));
    assert_eq!(shown.cards[0].before, json!({ "a<U+200B>": "old", "b": "x<U+00AD>y", "c": "tab\there" }));
    let warns: Vec<&str> = r.warnings.iter().map(|w| w.text.zh.as_str()).collect();
    assert_eq!(warns, ["有看不见的字符（比如零宽空格），弹窗里写成 <U+200B> 这样；Vault 里存的是字符本身"]);
}

/// Recheck R6: a value that already holds the text `<U+` and no hidden character is not said to hold one; it gets its
/// own line saying why the popup shows `<U+003C>U+`.
#[test]
fn a_literal_u_plus_is_not_called_a_hidden_character() {
    let r = readable_of(r#"{"DOC":"write <U+200B> for a zero-width space"}"#, json!([{ "op": "add", "path": "K", "value": "v" }]));
    assert_eq!(r.cleaned().cards[0].before, json!({ "DOC": "write <U+003C>U+200B> for a zero-width space" }));
    let warns: Vec<&str> = r.warnings.iter().map(|w| w.text.zh.as_str()).collect();
    assert_eq!(warns, ["值里本来就写着 <U+，弹窗里写成 <U+003C>U+，免得和看不见的字符搞混；Vault 里存的还是 <U+"]);
}

/// JS puts index-like keys first (REVIEW-correctness F6), so a card holding one sends Vault's order with it (C10), and
/// the order line stays.
#[test]
fn a_key_that_looks_like_a_number_comes_with_vaults_order() {
    let r = readable_of(r#"{"2":"b","10":"a"}"#, json!([{ "op": "add", "path": "K", "value": "v" }]));
    let note = r.note.as_ref().unwrap();
    assert_eq!(note.zh, "这个值是 AI 给的，请核对。键的顺序就是写入后 Vault 里的顺序（Vault 按字母排，大写在前）");
    let cleaned = r.cleaned();
    let card = &cleaned.cards[0];
    assert_eq!(card.before_order, [json!({ "at": [], "keys": ["10", "2"] })]);
    assert_eq!(card.after_order, [json!({ "at": [], "keys": ["10", "2", "K"] })]);
    assert!(index_like("0") && index_like("4294967294") && !index_like("4294967295") && !index_like("01") && !index_like("") && !index_like("1a"));
}

/// C8: a target that only checks (`test`) stays a card, but the headline, the 哪些 secret cell and the two-writes
/// warning count only the secret written.
#[test]
fn a_target_that_only_checks_is_not_counted_as_written() {
    let a = json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [
        { "path": "a/uat", "ops": [ { "op": "test", "path": "A" } ] },
        { "path": "b/uat", "ops": [ { "op": "add", "path": "N", "value": "new" } ] }
    ] });
    let r = readable(&plan_of(a, &[r#"{"A":"a"}"#, r#"{"M":"m"}"#], Vec::new()));
    assert_eq!(r.cards.iter().map(|c| c.writes).collect::<Vec<_>>(), [false, true], "the check stays a card");
    assert_eq!((r.headline.zh.as_str(), r.headline.en.as_str()), ("在 CP UAT 改 1 个 Vault secret：新增 1 个值，不删除任何内容", "Change 1 Vault secret on CP UAT: add 1 value, remove nothing"));
    assert!(r.warnings.iter().all(|w| !w.text.en.starts_with("The two secrets")), "{:#?}", r.warnings);
    let summary = crate::ai_bridge::ConfirmSummary { readable: Some(r), ..Default::default() };
    let first = crate::ai_bridge::readable::facts("vault_patch", Some("CP"), Some("UAT"), &summary.cleaned());
    assert_eq!((first.object.value.zh.as_str(), first.object.value.en.as_str()), ("secret 下 1 个", "1 in secret"));
}

/// A whole number the AI gave that already came in as a float past 2^53 has lost digits: said, not hidden (F8).
#[test]
fn a_number_whose_digits_are_already_lost_is_warned_about() {
    let r = readable_of(r#"{"A":"1"}"#, json!([{ "op": "add", "path": "F", "value": 1e20 }]));
    let warns: Vec<&str> = r.warnings.iter().map(|w| w.text.en.as_str()).collect();
    assert_eq!(warns, ["F: the number 100000000000000000000 is too big to keep every digit; the AI's digits may already be lost: check it"]);
}

#[test]
fn the_raw_after_view_is_in_vaults_order_too() {
    let p = plan_of(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [ { "path": "app/uat", "ops": [ { "op": "add", "path": "A", "value": "new" } ] } ] }), &[r#"{"B":"1.50","Z":1.50}"#], Vec::new());
    let mut summary = crate::ai_bridge::ConfirmSummary::default();
    describe(&p, &mut summary);
    let (before, after) = summary.diff.unwrap();
    // Now as stored (1.50 kept); after as Vault will keep it: A first, 1.50 read back as 1.5.
    assert!(before.contains("\"Z\": 1.50"), "{before}");
    assert!(after.find("\"A\"").unwrap() < after.find("\"B\"").unwrap() && after.contains("\"Z\": 1.5\n"), "{after}");
    // Numbers as Vault gives them back, as the cards show them (REVIEW-correctness F7).
    let p = plan_of(json!({ "site": "CP", "env": "UAT", "mount": "secret", "targets": [ { "path": "app/uat", "ops": [ { "op": "add", "path": "N", "value": 2.0 }, { "op": "add", "path": "BIG", "value": 9_007_199_254_740_993_u64 } ] } ] }), &[r#"{"A":"1"}"#], Vec::new());
    let mut summary = crate::ai_bridge::ConfirmSummary::default();
    describe(&p, &mut summary);
    let after = summary.diff.unwrap().1;
    assert!(after.contains("\"BIG\": 9007199254740992,") && after.contains("\"N\": 2\n"), "{after}");
}
