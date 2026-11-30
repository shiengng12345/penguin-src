//! Request signing: the SPEC's 15 vectors (an independent signer and verifier,
//! here only), the signer-side rules, the keychain store on a test backend
//! (never the login keychain), the send-time refusals, and the migration of
//! plaintext keys (read-back before delete, idempotence, interruption).
use super::*;
use std::collections::HashMap;

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

// --- an independent signer and SPEC §6 verifier ---------------------------------------

type HmacSha256 = Hmac<Sha256>;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn canonical(requester: &str, timestamp: &str, method: &str, body_hash: &str) -> String {
    [requester, timestamp, method, body_hash].map(|v| format!("{}:{v}", v.len())).join("\n")
}

fn mac(secret: &str, canonical: &str) -> HmacSha256 {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(canonical.as_bytes());
    mac
}

/// The secret is its UTF-8 text, never hex-decoded.
fn sign_bytes(secret: &str, requester: &str, timestamp: &str, method: &str, body: &[u8]) -> (String, String, String) {
    let body_hash = hex(&Sha256::digest(body));
    let canonical = canonical(requester, timestamp, method, &body_hash);
    let signature = format!("v1:{}", hex(&mac(secret, &canonical).finalize().into_bytes()));
    (body_hash, canonical, signature)
}

struct Verify<'a> {
    requester: Option<&'a str>,
    timestamp: Option<&'a str>,
    signature: Option<&'a str>,
    method: &'a str,
    body: &'a [u8],
    now: u64,
    max_age: Option<u64>,
}

fn verify(input: &Verify<'_>, keys: &[&str]) -> Result<String, &'static str> {
    let present = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_owned);
    let (Some(requester), Some(timestamp), Some(signature)) = (present(input.requester), present(input.timestamp), present(input.signature)) else {
        return Err("MISSING_HEADER");
    };
    let Some(given) = signature.strip_prefix("v1:").filter(|h| valid_signing_key(h)) else {
        return Err("BAD_FORMAT");
    };
    if !timestamp.bytes().all(|b| b.is_ascii_digit()) {
        return Err("BAD_FORMAT");
    }
    if keys.is_empty() {
        return Err("UNKNOWN_REQUESTER");
    }
    if let Some(max_age) = input.max_age {
        if timestamp.parse::<u64>().map_or(true, |ts| input.now.abs_diff(ts) > max_age) {
            return Err("TIMESTAMP_EXPIRED");
        }
    }
    let given: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&given[i * 2..i * 2 + 2], 16).unwrap()).collect();
    let canonical = canonical(&requester, &timestamp, input.method, &hex(&Sha256::digest(input.body)));
    for key in keys {
        // verify_slice compares in constant time (subtle::ConstantTimeEq).
        if mac(key, &canonical).verify_slice(&given).is_ok() {
            return Ok(requester);
        }
    }
    Err("SIGNATURE_MISMATCH")
}

fn vectors() -> serde_json::Value {
    serde_json::from_str(include_str!("../../tests/request-signing/vectors.json")).unwrap()
}

fn s<'a>(v: &'a serde_json::Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[test]
fn all_fifteen_spec_vectors() {
    let v = vectors();
    let sign = v["sign"].as_array().unwrap();
    let checks = v["verify"].as_array().unwrap();
    assert_eq!((sign.len(), checks.len()), (4, 11), "the SPEC's count: 4 sign and 11 verify");
    let mut passed = 0;
    for t in sign {
        let (body_hash, canonical, signature) = sign_bytes(s(t, "secret"), s(t, "requesterId"), s(t, "timestamp"), s(t, "method"), s(t, "bodyText").as_bytes());
        assert_eq!(body_hash, s(t, "bodyHash"), "{}", s(t, "name"));
        assert_eq!(canonical, s(t, "canonical"), "{}", s(t, "name"));
        assert_eq!(signature, s(t, "signature"), "{}", s(t, "name"));
        passed += 1;
    }
    for t in checks {
        let base = sign.iter().find(|b| b["name"] == t["use"]).unwrap();
        let signed = sign_bytes(s(base, "secret"), s(base, "requesterId"), s(base, "timestamp"), s(base, "method"), s(base, "bodyText").as_bytes()).2;
        let signature = t["overrideSignatureHeader"].as_str().map(str::to_owned).unwrap_or(signed);
        let secrets: Vec<&str> = t["secrets"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
        let out = verify(
            &Verify {
                requester: Some(s(base, "requesterId")),
                timestamp: if t["dropTimestamp"].as_bool() == Some(true) { None } else { Some(s(base, "timestamp")) },
                signature: Some(&signature),
                method: t["tamperMethod"].as_str().unwrap_or(s(base, "method")),
                body: t["tamperBody"].as_str().unwrap_or(s(base, "bodyText")).as_bytes(),
                now: t["now"].as_u64().unwrap(),
                max_age: t["maxAgeMs"].as_u64(),
            },
            &secrets,
        );
        let e = &t["expect"];
        if e["ok"].as_bool().unwrap() {
            assert_eq!(out, Ok(s(e, "requesterId").to_owned()), "{}", s(t, "name"));
        } else {
            assert_eq!(out, Err(s(e, "reason")), "{}", s(t, "name"));
        }
        passed += 1;
    }
    assert_eq!(passed, 15);
}

const T: u64 = 1_753_305_600_000;

fn run(sig: Option<&str>, ts: Option<&str>, rid: Option<&str>, now: u64, max: Option<u64>, keys: &[&str]) -> Result<String, &'static str> {
    verify(&Verify { requester: rid, timestamp: ts, signature: sig, method: "credit", body: b"x", now, max_age: max }, keys)
}

#[test]
fn window_is_plus_minus_60s_inclusive_and_every_reason_in_order() {
    let sig = sign_bytes("test-secret-01", "offlineCasino", "1753305600000", "credit", b"x").2;
    let (ts, r, w, key) = ("1753305600000", "offlineCasino", Some(60_000), "test-secret-01");
    for now in [T, T + 60_000, T - 60_000] {
        assert!(run(Some(&sig), Some(ts), Some(r), now, w, &[key]).is_ok(), "{now}");
    }
    for now in [T + 60_001, T - 60_001] {
        assert_eq!(run(Some(&sig), Some(ts), Some(r), now, w, &[key]), Err("TIMESTAMP_EXPIRED"));
    }
    assert!(run(Some(&sig), Some(ts), Some(r), 0, None, &[key]).is_ok());
    assert_eq!(run(Some(&sig), Some(&"9".repeat(30)), Some(r), T, w, &[key]), Err("TIMESTAMP_EXPIRED"));
    assert_eq!(run(None, Some(ts), Some(r), T, w, &[key]), Err("MISSING_HEADER"));
    assert_eq!(run(Some(&sig), Some(""), Some(r), T, w, &[key]), Err("MISSING_HEADER"));
    assert_eq!(run(Some(&sig.to_uppercase().replacen("V1:", "v1:", 1)), Some(ts), Some(r), T, w, &[key]), Err("BAD_FORMAT"));
    assert_eq!(run(Some(&sig), Some("17533e5"), Some(r), T, w, &[key]), Err("BAD_FORMAT"));
    assert_eq!(run(Some(&sig), Some(ts), Some(r), T, w, &[]), Err("UNKNOWN_REQUESTER"));
    assert_eq!(run(Some(&sig), Some(ts), Some(r), T, w, &["nope"]), Err("SIGNATURE_MISMATCH"));
    assert_eq!(run(Some("v9:x"), Some(ts), Some(r), T, w, &[]), Err("BAD_FORMAT"));
    assert_eq!(run(Some(&sig), Some(ts), Some(r), T + 999_999, w, &[]), Err("UNKNOWN_REQUESTER"));
    assert_eq!(run(Some(&sig), Some(ts), Some(r), T + 999_999, w, &["nope"]), Err("TIMESTAMP_EXPIRED"));
    assert!(run(Some(&sig), Some(ts), Some(r), T, w, &["new", "older", key]).is_ok(), "rotation: any listed key passes");
}

#[test]
fn signer_side_rules_and_the_hex_text_is_the_key() {
    assert!(valid_signing_key(&"a".repeat(64)));
    for bad in ["A".repeat(64), "a".repeat(63), "a".repeat(65), format!("{}g", "a".repeat(63)), String::new()] {
        assert!(!valid_signing_key(&bad), "{bad}");
    }
    assert!(valid_signing_name("offlineCasino") && valid_signing_name(&"x".repeat(128)));
    for bad in ["", "has space", " lead", "调用方", "tab\t"] {
        assert!(!valid_signing_name(bad), "{bad:?}");
    }
    assert!(!valid_signing_name(&"x".repeat(129)));
    // The form's service rule on top: no placeholder, something to make an alias of.
    assert!(valid_service("payment") && valid_service("pay-ment.v2"));
    for bad in ["{{ HMAC_X_SERVICE }}", "---", "", "a b"] {
        assert!(!valid_service(bad), "{bad:?}");
    }
    // The Go client's golden: the 64-character text is the HMAC key itself.
    let k = "0123456789abcdef".repeat(4);
    assert_eq!(
        sign_bytes(&k, "admin", "1753305600000", "Credit", &[0x0a, 0x03, 0x6e, 0x65, 0x6f]).2,
        "v1:309759b4ce2349d798101fa203592dd1078634e81caa0201147ca1235f832b2a"
    );
}

#[test]
fn key_variables_and_accounts() {
    for name in ["HMAC_PAYMENT_KEY", "hmac_payment_key", "HMAC_A_B_KEY", "PAYMENT_HMAC_KEY"] {
        assert!(is_key_variable(name), "{name}");
    }
    for name in ["HMAC_PAYMENT_SERVICE", "HMAC__KEY", "_HMAC_KEY", "HMAC_KEY", "TOKEN", "HMAC_X_KEY ", "HMAC-X-KEY", ""] {
        assert!(!is_key_variable(name), "{name:?}");
    }
    assert_eq!(account("env_1_abc", "HMAC_Payment_KEY").unwrap(), "env_1_abc/hmac_payment_key");
    assert!(account("a/b", "HMAC_X_KEY").is_err(), "an id with the separator is refused");
    assert!(account("", "HMAC_X_KEY").is_err());
    assert!(account("env 1", "HMAC_X_KEY").is_err());
    assert!(account("env", "TOKEN").is_err());
}

#[test]
fn the_marker_is_the_webviews_and_never_a_key() {
    let source = include_str!("../../src/workbench/client/requestSigning.ts");
    assert!(source.contains(&format!("export const SIGNING_KEY_SET = {}", serde_json::to_string(KEY_SET_MARKER).unwrap())), "requestSigning.ts must use the same marker");
    assert!(!valid_signing_key(KEY_SET_MARKER));
    let persistence = include_str!("../../src/lib/persistence-keys.ts");
    for list in ENVIRONMENT_LISTS {
        assert!(persistence.contains(&format!("\"{list}\"")), "{list} is one of Penguin's environment lists");
    }
}

// --- a test keychain backend ------------------------------------------------------------

/// The account whose save runs the hook, and the hook.
type OnSave = (&'static str, Box<dyn FnOnce() + Send>);

#[derive(Default)]
struct TestKeychain {
    items: Mutex<HashMap<String, String>>,
    fail_save: bool,
    /// Saves of this account fail (one failing write among several).
    fail_save_at: Option<&'static str>,
    fail_get: bool,
    corrupt_read_back: bool,
    gets: Mutex<usize>,
    /// Runs once, at the save of this account (a concurrent writer).
    on_save: Mutex<Option<OnSave>>,
}

impl TestKeychain {
    fn with(entries: &[(&str, &str)]) -> Self {
        let keychain = Self::default();
        for (account, value) in entries {
            keychain.items.lock().unwrap().insert(format!("{KEYCHAIN_SERVICE}::{account}"), value.to_string());
        }
        keychain
    }
    fn value(&self, account: &str) -> Option<String> {
        self.items.lock().unwrap().get(&format!("{KEYCHAIN_SERVICE}::{account}")).cloned()
    }
    fn len(&self) -> usize {
        self.items.lock().unwrap().len()
    }
}

impl KeychainAdapter for TestKeychain {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
        if self.fail_save || self.fail_save_at == Some(account) {
            return Err("secure store unavailable (injected)".into());
        }
        let due = self.on_save.lock().unwrap().take_if(|(at, _)| *at == account);
        if let Some((_, writer)) = due {
            writer();
        }
        self.items.lock().unwrap().insert(format!("{service}::{account}"), plaintext.into());
        Ok(())
    }
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        *self.gets.lock().unwrap() += 1;
        if self.fail_get {
            return Err("keychain is locked (injected)".into());
        }
        let value = self.items.lock().unwrap().get(&format!("{service}::{account}")).cloned();
        Ok(if self.corrupt_read_back { value.map(|v| format!("{v}x")) } else { value })
    }
    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        self.items.lock().unwrap().remove(&format!("{service}::{account}"));
        Ok(())
    }
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

struct Db {
    dir: std::path::PathBuf,
    conn: Connection,
}

impl Drop for Db {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn db() -> Db {
    let dir = std::env::temp_dir().join(format!("penguin-client-signing-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let conn = crate::db::open_owned_test_db(&dir).unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
    Db { dir, conn }
}

fn put(conn: &Connection, key: &str, value: &serde_json::Value) {
    conn.execute(
        "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value.to_string()],
    )
    .unwrap();
}

fn get(conn: &Connection, key: &str) -> Option<String> {
    read_list(conn, key).unwrap()
}

fn index(conn: &Connection) -> Vec<String> {
    read_index(conn).unwrap().into_iter().collect()
}

fn write(env_ids: &[&str], variable: &str, service: Option<&str>, key: &str) -> WriteIdentity {
    WriteIdentity { env_ids: env_ids.iter().map(|id| id.to_string()).collect(), service: service.map(str::to_owned), keys: vec![KeyEntry { variable: variable.into(), key: key.into() }] }
}

#[test]
fn keychain_round_trip_status_and_delete() {
    let db = db();
    let keychain = TestKeychain::default();
    write_identity(&db.conn, &keychain, write(&["w1", "g1"], "HMAC_PAYMENT_KEY", Some("payment"), KEY)).unwrap();
    assert_eq!(keychain.value("w1/hmac_payment_key").as_deref(), Some(KEY));
    assert_eq!(keychain.value("g1/hmac_payment_key").as_deref(), Some(KEY));
    assert!(key_status(&keychain, "g1", "hmac_payment_key").unwrap(), "the account is case-insensitive in the variable");
    assert!(!key_status(&keychain, "s1", "HMAC_PAYMENT_KEY").unwrap());
    assert_eq!(index(&db.conn), vec!["g1/hmac_payment_key", "w1/hmac_payment_key"]);
    // Replacing a key overwrites it in place.
    write_identity(&db.conn, &keychain, write(&["g1"], "HMAC_PAYMENT_KEY", None, OTHER)).unwrap();
    assert_eq!(keychain.value("g1/hmac_payment_key").as_deref(), Some(OTHER));
    delete_key(&db.conn, &keychain, "g1", "HMAC_PAYMENT_KEY").unwrap();
    assert!(!key_status(&keychain, "g1", "HMAC_PAYMENT_KEY").unwrap());
    assert_eq!(index(&db.conn), vec!["w1/hmac_payment_key"]);
    // Deleting what is not there is not an error.
    delete_key(&db.conn, &keychain, "g1", "HMAC_PAYMENT_KEY").unwrap();
}

#[test]
fn invalid_writes_store_nothing() {
    let db = db();
    let keychain = TestKeychain::default();
    let refused = |request: WriteIdentity| write_identity(&db.conn, &keychain, request).unwrap_err();
    assert_eq!(refused(write(&["g1"], "HMAC_X_KEY", None, &KEY.to_uppercase())), "the signing key must be 64 lowercase hex characters");
    assert_eq!(refused(write(&["g1"], "HMAC_X_KEY", None, &KEY[1..])), "the signing key must be 64 lowercase hex characters");
    assert!(refused(write(&["g1"], "HMAC_X_KEY", Some("has space"), KEY)).starts_with("the service name must be"));
    assert!(refused(write(&["g1"], "HMAC_X_KEY", Some("{{ HMAC_X_SERVICE }}"), KEY)).starts_with("the service name must be"));
    assert!(refused(write(&["g1"], "TOKEN", None, KEY)).contains("not a signing key variable"));
    assert!(refused(write(&["a/b"], "HMAC_X_KEY", None, KEY)).contains("environment id"));
    assert!(refused(write(&[], "HMAC_X_KEY", None, KEY)).contains("no environment"));
    assert!(refused(WriteIdentity { env_ids: vec!["g1".into()], service: None, keys: vec![] }).contains("no key"));
    assert_eq!(keychain.len(), 0);
    assert!(index(&db.conn).is_empty());
    // A store that does not return what was written: refused, said, nothing indexed.
    let corrupt = TestKeychain { corrupt_read_back: true, ..Default::default() };
    assert!(write_identity(&db.conn, &corrupt, write(&["g1"], "HMAC_X_KEY", None, KEY)).unwrap_err().contains("did not return the key"));
    let failing = TestKeychain { fail_save: true, ..Default::default() };
    assert!(write_identity(&db.conn, &failing, write(&["g1"], "HMAC_X_KEY", None, KEY)).unwrap_err().contains("unavailable"));
    assert!(index(&db.conn).is_empty());
}

#[test]
fn a_write_that_fails_part_way_leaves_every_key_as_it_was() {
    let db = db();
    // g1 already holds a key (being replaced); w1 and the second variable are new.
    let keychain = TestKeychain { fail_save_at: Some("g1/hmac_b_key"), ..TestKeychain::with(&[("g1/hmac_a_key", OTHER)]) };
    change_index(&db.conn, &["g1/hmac_a_key".into()], &[]).unwrap();
    let request = WriteIdentity {
        env_ids: vec!["w1".into(), "g1".into()],
        service: None,
        keys: vec![KeyEntry { variable: "HMAC_A_KEY".into(), key: KEY.into() }, KeyEntry { variable: "HMAC_B_KEY".into(), key: KEY.into() }],
    };
    assert!(write_identity(&db.conn, &keychain, request).unwrap_err().contains("unavailable"));
    assert_eq!(keychain.value("g1/hmac_a_key").as_deref(), Some(OTHER), "the replaced key is put back");
    assert_eq!(keychain.value("w1/hmac_a_key"), None, "a new key is removed again");
    assert_eq!(keychain.value("w1/hmac_b_key"), None);
    assert_eq!(keychain.len(), 1);
    assert_eq!(index(&db.conn), vec!["g1/hmac_a_key"], "only what was there before stays indexed");
    // A keychain that cannot be read refuses before anything is written or indexed.
    let locked = TestKeychain { fail_get: true, ..Default::default() };
    assert!(write_identity(&db.conn, &locked, write(&["s1"], "HMAC_A_KEY", None, KEY)).is_err());
    assert_eq!(locked.len(), 0);
    assert_eq!(index(&db.conn), vec!["g1/hmac_a_key"]);
}

#[test]
fn a_successful_write_is_indexed_and_keeps_every_key() {
    let db = db();
    let keychain = TestKeychain::default();
    let request = WriteIdentity {
        env_ids: vec!["w1".into(), "g1".into()],
        service: Some("payment".into()),
        keys: vec![KeyEntry { variable: "HMAC_A_KEY".into(), key: KEY.into() }, KeyEntry { variable: "HMAC_B_KEY".into(), key: OTHER.into() }],
    };
    write_identity(&db.conn, &keychain, request).unwrap();
    assert_eq!(keychain.value("g1/hmac_b_key").as_deref(), Some(OTHER));
    assert_eq!(keychain.value("w1/hmac_a_key").as_deref(), Some(KEY));
    assert_eq!(index(&db.conn), vec!["g1/hmac_a_key", "g1/hmac_b_key", "w1/hmac_a_key", "w1/hmac_b_key"]);
}

#[test]
fn the_write_request_never_prints_its_key() {
    let request: WriteIdentity = serde_json::from_value(serde_json::json!({ "envIds": ["g1"], "service": "x", "keys": [{ "variable": "HMAC_X_KEY", "key": KEY }] })).unwrap();
    let printed = format!("{request:?}");
    assert!(!printed.contains(KEY) && printed.contains("[REDACTED]"), "{printed}");
    // Unknown fields are refused: the IPC shape is exactly this.
    assert!(serde_json::from_value::<WriteIdentity>(serde_json::json!({ "envIds": [], "keys": [], "extra": 1 })).is_err());
    assert!(serde_json::from_value::<WriteIdentity>(serde_json::json!({ "envIds": [], "keys": [{ "variable": "v", "key": "k", "extra": 1 }] })).is_err());
}

// --- signing at send --------------------------------------------------------------------

fn reference(service: &str, env_id: Option<&str>, variable: Option<&str>) -> SigningRef {
    SigningRef { service: service.into(), env_id: env_id.map(str::to_owned), variable: variable.map(str::to_owned) }
}

const INPUT: &str = r#"{"url":"http://127.0.0.1:1","typeName":"demo.Demo","methodName":"Go","body":"{}","metadata":{},"packagesDir":"/p"}"#;

#[test]
fn a_signed_call_gets_the_key_from_the_keychain_on_its_input_only() {
    let keychain = TestKeychain::with(&[("g1/hmac_payment_key", KEY)]);
    let signed = sidecar_input(SidecarKind::GrpcNative, INPUT.into(), Some(&reference("payment", Some("g1"), Some("HMAC_PAYMENT_KEY"))), &keychain).unwrap();
    let value: serde_json::Value = serde_json::from_str(&signed).unwrap();
    assert_eq!(value["signing"], serde_json::json!({ "requesterId": "payment", "key": KEY }));
    let mut rest = value.clone();
    rest.as_object_mut().unwrap().remove("signing");
    assert_eq!(rest, serde_json::from_str::<serde_json::Value>(INPUT).unwrap(), "everything else is as sent");
    // An empty object and leading whitespace splice too.
    let empty = sidecar_input(SidecarKind::GrpcNative, " { } ".into(), Some(&reference("payment", Some("g1"), Some("HMAC_PAYMENT_KEY"))), &keychain).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&empty).unwrap(), serde_json::json!({ "signing": { "requesterId": "payment", "key": KEY } }));
    // A requester id is JSON-quoted: a quote (visible ASCII) cannot break out of it.
    let quoted = sidecar_input(SidecarKind::GrpcNative, INPUT.into(), Some(&reference("a\"b\\", Some("g1"), Some("HMAC_PAYMENT_KEY"))), &keychain).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&quoted).unwrap()["signing"]["requesterId"], "a\"b\\");
    // Unsigned: the input is untouched and the keychain is never read.
    let plain = TestKeychain::default();
    assert_eq!(sidecar_input(SidecarKind::Sdk, INPUT.into(), None, &plain).unwrap(), INPUT);
    assert_eq!(*plain.gets.lock().unwrap(), 0);
}

#[test]
fn every_send_time_refusal_says_why_and_that_nothing_was_sent() {
    let keychain = TestKeychain::with(&[("g1/hmac_payment_key", KEY), ("g1/hmac_bad_key", "not-hex")]);
    let refuse = |kind, input: &str, signing: SigningRef| sidecar_input(kind, input.into(), Some(&signing), &keychain).unwrap_err();
    let ok = || reference("payment", Some("g1"), Some("HMAC_PAYMENT_KEY"));
    assert_eq!(refuse(SidecarKind::Sdk, INPUT, ok()), "request signing works with native gRPC only: turn HMAC off or change the protocol; nothing was sent");
    assert_eq!(refuse(SidecarKind::GrpcNative, INPUT, reference(" ", Some("g1"), Some("HMAC_PAYMENT_KEY"))), "HMAC is on: enter the service name; nothing was sent");
    assert_eq!(refuse(SidecarKind::GrpcNative, INPUT, reference("{{HMAC_X_SERVICE}}", Some("g1"), Some("HMAC_PAYMENT_KEY"))), "HMAC is on but this environment does not define the service name's variable; nothing was sent");
    assert!(refuse(SidecarKind::GrpcNative, INPUT, reference("调用方", Some("g1"), Some("HMAC_PAYMENT_KEY"))).starts_with("the service name must be the name in the receiver's Vault"));
    assert_eq!(refuse(SidecarKind::GrpcNative, INPUT, reference("payment", Some("g1"), None)), "HMAC is on: choose the signing key's variable; nothing was sent");
    assert_eq!(refuse(SidecarKind::GrpcNative, INPUT, reference("payment", None, Some("HMAC_PAYMENT_KEY"))), "HMAC is on but this environment does not define the signing key's variable; nothing was sent");
    assert!(refuse(SidecarKind::GrpcNative, INPUT, reference("payment", Some("g2"), Some("HMAC_PAYMENT_KEY"))).starts_with("HMAC is on but this machine's keychain holds no signing key"));
    assert_eq!(refuse(SidecarKind::GrpcNative, INPUT, reference("payment", Some("g1"), Some("HMAC_BAD_KEY"))), "the signing key must be 64 lowercase hex characters; nothing was sent");
    let leaked = format!(r#"{{"url":"http://h:1","body":"{{\"note\":\"{KEY}\"}}","metadata":{{}}}}"#);
    assert_eq!(refuse(SidecarKind::GrpcNative, &leaked, ok()), "the signing key's value is also in this request's address, headers or body: take it out; nothing was sent");
    let in_header = format!(r#"{{"url":"http://h:1","metadata":{{"x-note":"{KEY}"}}}}"#);
    assert!(refuse(SidecarKind::GrpcNative, &in_header, ok()).starts_with("the signing key's value is also"));
    // The WebView can never hand over a key of its own, signed or not.
    let smuggled = r#"{"url":"http://h:1","signing":{"requesterId":"x","key":"k"}}"#;
    assert!(refuse(SidecarKind::GrpcNative, smuggled, ok()).starts_with("a signing key cannot be sent with the request"));
    assert!(sidecar_input(SidecarKind::GrpcNative, smuggled.into(), None, &keychain).unwrap_err().starts_with("a signing key cannot be sent"));
    assert!(refuse(SidecarKind::GrpcNative, "[1]", ok()).contains("not a JSON object"));
    assert!(refuse(SidecarKind::GrpcNative, "nope", ok()).contains("not JSON"));
    let locked = TestKeychain { fail_get: true, ..Default::default() };
    let error = sidecar_input(SidecarKind::GrpcNative, INPUT.into(), Some(&ok()), &locked).unwrap_err();
    assert!(error.starts_with("the signing key could not be read from this machine's keychain (keychain is locked (injected))"), "{error}");
    // The IPC shape is exactly this.
    assert!(serde_json::from_value::<SigningRef>(serde_json::json!({ "service": "x", "envId": "g", "variable": "v", "key": KEY })).is_err());
}

// --- migration --------------------------------------------------------------------------

fn lists_with_plaintext() -> [(&'static str, serde_json::Value); 3] {
    [
        ("penguin-grpc-web-environments", serde_json::json!([
            { "id": "w1", "name": "QAT", "color": "blue", "variables": [
                { "key": "URL", "value": "https://qat" },
                { "key": "HMAC_PAYMENT_SERVICE", "value": "payment" },
                { "key": "HMAC_PAYMENT_KEY", "value": KEY } ] },
            { "id": "w2", "name": "UAT", "color": "red", "variables": [ { "key": "HMAC_PAYMENT_KEY", "value": "" } ] },
        ])),
        ("penguin-grpc-environments", serde_json::json!([
            { "id": "g1", "name": "QAT", "color": "blue", "variables": [
                { "key": "URL", "value": "qat:50051" },
                { "key": "payment_hmac_key", "value": OTHER },
                { "key": "TOKEN", "value": "not-a-signing-key" } ] },
        ])),
        ("penguin-sdk-environments", serde_json::json!([
            { "id": "s1", "name": "QAT", "color": "blue", "variables": [ { "key": "HMAC_X_KEY", "value": "short-but-secret" } ] },
        ])),
    ]
}

fn seed(conn: &Connection) {
    for (key, value) in lists_with_plaintext() {
        put(conn, key, &value);
    }
}

/// Every app_kv row, in key order: the logical state of the database.
fn dump(conn: &Connection) -> Vec<(String, String)> {
    let mut stmt = conn.prepare("SELECT key, value FROM app_kv ORDER BY key").unwrap();
    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().map(Result::unwrap).collect()
}

fn values(conn: &Connection, list: &str) -> Vec<(String, String)> {
    let raw: serde_json::Value = serde_json::from_str(&get(conn, list).unwrap()).unwrap();
    raw.as_array().unwrap().iter().flat_map(|env| {
        let id = env["id"].as_str().unwrap().to_owned();
        env["variables"].as_array().unwrap().iter().map(move |v| (format!("{id}/{}", v["key"].as_str().unwrap()), v["value"].as_str().unwrap().to_owned())).collect::<Vec<_>>()
    }).collect()
}

/// The three environment lists as stored.
fn lists(conn: &Connection) -> Vec<Option<String>> {
    ENVIRONMENT_LISTS.iter().map(|list| get(conn, list)).collect()
}

/// The database's bytes on disk, the WAL included.
fn disk(db: &Db) -> Vec<u8> {
    let mut bytes = std::fs::read(db.dir.join("penguin.sqlite3")).unwrap();
    bytes.extend(std::fs::read(db.dir.join("penguin.sqlite3-wal")).unwrap_or_default());
    bytes
}

fn on_disk(db: &Db, text: &str) -> bool {
    disk(db).windows(text.len()).any(|window| window == text.as_bytes())
}

#[test]
fn migration_moves_every_plaintext_key_then_scrubs_it_from_disk() {
    let db = db();
    seed(&db.conn);
    // Earlier edits leave old text in freed pages: plain deletion would not remove it.
    for _ in 0..3 {
        seed(&db.conn);
    }
    assert!(on_disk(&db, KEY) && on_disk(&db, OTHER), "control: the plaintext is on disk before");
    let keychain = TestKeychain::default();
    let report = migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    assert_eq!(report, MigrationReport { moved: 3, swept: 0, vacuumed: true });
    assert_eq!(keychain.value("w1/hmac_payment_key").as_deref(), Some(KEY));
    assert_eq!(keychain.value("g1/payment_hmac_key").as_deref(), Some(OTHER));
    assert_eq!(keychain.value("s1/hmac_x_key").as_deref(), Some("short-but-secret"), "an ill-formed key is still a secret: it moves too");
    assert_eq!(values(&db.conn, "penguin-grpc-web-environments"), vec![
        ("w1/URL".into(), "https://qat".into()),
        ("w1/HMAC_PAYMENT_SERVICE".into(), "payment".into()),
        ("w1/HMAC_PAYMENT_KEY".into(), KEY_SET_MARKER.into()),
        ("w2/HMAC_PAYMENT_KEY".into(), "".into()),
    ]);
    assert_eq!(values(&db.conn, "penguin-grpc-environments")[2], ("g1/TOKEN".into(), "not-a-signing-key".into()), "other values stay");
    assert_eq!(index(&db.conn), vec!["g1/payment_hmac_key", "s1/hmac_x_key", "w1/hmac_payment_key"]);
    assert!(get(&db.conn, VACUUM_PENDING).is_none());
    for secret in [KEY, OTHER, "short-but-secret"] {
        assert!(!on_disk(&db, secret), "{secret} is still in the database file");
    }
}

#[test]
fn migration_is_idempotent() {
    let db = db();
    seed(&db.conn);
    let keychain = TestKeychain::default();
    migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    let (first, first_keys) = (dump(&db.conn), keychain.items.lock().unwrap().clone());
    let again = migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    assert_eq!(again, MigrationReport::default(), "nothing left to move, sweep or vacuum");
    assert_eq!(dump(&db.conn), first);
    assert_eq!(*keychain.items.lock().unwrap(), first_keys);
}

#[test]
fn plaintext_is_kept_unless_the_keychain_returned_it() {
    for keychain in [
        TestKeychain { fail_save: true, ..Default::default() },
        TestKeychain { corrupt_read_back: true, ..Default::default() },
        TestKeychain { fail_get: true, ..Default::default() },
    ] {
        let db = db();
        seed(&db.conn);
        let before = lists(&db.conn);
        let error = migrate_plaintext_keys(&db.conn, &keychain).unwrap_err();
        assert!(error.contains("plaintext kept"), "{error}");
        assert_eq!(lists(&db.conn), before, "no list changed");
        assert!(index(&db.conn).is_empty(), "keys written before the failure were indexed, then swept: nothing refers to them");
        // The fault cleared, a rerun finishes the job.
        let clean = TestKeychain::default();
        assert_eq!(migrate_plaintext_keys(&db.conn, &clean).unwrap().moved, 3);
        assert_eq!(clean.value("w1/hmac_payment_key").as_deref(), Some(KEY));
    }
}

fn clean_run() -> (Vec<(String, String)>, HashMap<String, String>) {
    let db = db();
    seed(&db.conn);
    let keychain = TestKeychain::default();
    migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    let keys = keychain.items.lock().unwrap().clone();
    (dump(&db.conn), keys)
}

#[test]
fn an_interrupted_migration_resumes_to_the_same_end_state() {
    let clean = clean_run();

    // Interrupted after the keychain writes, before the scrub committed.
    let db1 = db();
    seed(&db1.conn);
    let keychain = TestKeychain::default();
    for list in ENVIRONMENT_LISTS {
        move_list(&db1.conn, &keychain, list, &mut Vec::new()).unwrap();
    }
    assert!(get(&db1.conn, "penguin-grpc-environments").unwrap().contains(OTHER), "plaintext still there");
    migrate_plaintext_keys(&db1.conn, &keychain).unwrap();
    assert_eq!((dump(&db1.conn), keychain.items.lock().unwrap().clone()), clean);

    // Interrupted inside the scrub transaction: it rolls back whole.
    let db2 = db();
    seed(&db2.conn);
    let before = lists(&db2.conn);
    // The scrub's last write, inside its transaction, after the lists were rewritten.
    db2.conn.execute_batch(&format!(
        "CREATE TRIGGER crash BEFORE INSERT ON app_kv WHEN NEW.key = '{VACUUM_PENDING}' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;"
    )).unwrap();
    let keychain = TestKeychain::default();
    assert!(migrate_plaintext_keys(&db2.conn, &keychain).unwrap_err().contains("interrupted"));
    assert_eq!(lists(&db2.conn), before, "the lists' plaintext is intact: the scrub never half-applies");
    db2.conn.execute_batch("DROP TRIGGER crash;").unwrap();
    migrate_plaintext_keys(&db2.conn, &keychain).unwrap();
    assert_eq!((dump(&db2.conn), keychain.items.lock().unwrap().clone()), clean);

    // Interrupted after the commit, before VACUUM: the next start vacuums.
    let db3 = db();
    seed(&db3.conn);
    let keychain = TestKeychain::default();
    migrate_plaintext_keys(&db3.conn, &keychain).unwrap();
    put(&db3.conn, VACUUM_PENDING, &serde_json::json!(1));
    let report = migrate_plaintext_keys(&db3.conn, &keychain).unwrap();
    assert!(report.vacuumed && report.moved == 0);
    assert_eq!((dump(&db3.conn), keychain.items.lock().unwrap().clone()), clean);
}

#[test]
fn a_list_changed_during_the_move_is_left_for_the_next_run() {
    let db = db();
    seed(&db.conn);
    // Another writer changes the gRPC list while its keys are being written.
    let path = db.dir.join("penguin.sqlite3");
    let keychain = TestKeychain::default();
    *keychain.on_save.lock().unwrap() = Some(("g1/payment_hmac_key", Box::new(move || {
        let other = Connection::open(&path).unwrap();
        let mut changed = lists_with_plaintext()[1].1.clone();
        changed[0]["name"] = "QAT2".into();
        put(&other, "penguin-grpc-environments", &changed);
    })));
    let report = migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    assert_eq!(report.moved, 2, "the list that changed was not rewritten");
    let grpc = get(&db.conn, "penguin-grpc-environments").unwrap();
    assert!(grpc.contains("QAT2"), "the newer write is kept");
    assert!(grpc.contains(OTHER), "and its plaintext is still there for the next run");
    assert_eq!(migrate_plaintext_keys(&db.conn, &keychain).unwrap().moved, 1);
    assert!(!get(&db.conn, "penguin-grpc-environments").unwrap().contains(OTHER));
}

#[test]
fn a_key_no_environment_refers_to_is_removed_from_the_keychain() {
    let db = db();
    seed(&db.conn);
    let keychain = TestKeychain::default();
    migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    // The gRPC environment is deleted in Penguin's own environment manager.
    put(&db.conn, "penguin-grpc-environments", &serde_json::json!([]));
    // A key written for an environment that was never saved with its marker.
    write_identity(&db.conn, &keychain, write(&["never"], "HMAC_X_KEY", None, KEY)).unwrap();
    let report = migrate_plaintext_keys(&db.conn, &keychain).unwrap();
    assert_eq!(report.swept, 2);
    assert_eq!(keychain.value("g1/payment_hmac_key"), None);
    assert_eq!(keychain.value("never/hmac_x_key"), None);
    assert_eq!(keychain.value("w1/hmac_payment_key").as_deref(), Some(KEY), "a referenced key stays");
    assert_eq!(index(&db.conn), vec!["s1/hmac_x_key", "w1/hmac_payment_key"]);
    // An unreadable list could hold markers: nothing is swept then.
    put(&db.conn, "penguin-grpc-web-environments", &serde_json::json!("x"));
    db.conn.execute("UPDATE app_kv SET value = '{' WHERE key = 'penguin-sdk-environments'", []).unwrap();
    assert_eq!(migrate_plaintext_keys(&db.conn, &keychain).unwrap().swept, 0);
    assert_eq!(keychain.len(), 2);
}

#[test]
fn one_list_that_cannot_move_does_not_stop_the_others() {
    let db = db();
    seed(&db.conn);
    // The SDK list's environment id cannot name a keychain account; its plaintext must stay.
    put(&db.conn, "penguin-sdk-environments", &serde_json::json!([{ "id": "s/1", "name": "QAT", "color": "b", "variables": [{ "key": "HMAC_X_KEY", "value": "short-but-secret" }] }]));
    for _ in 0..2 {
        seed(&db.conn);
        put(&db.conn, "penguin-sdk-environments", &serde_json::json!([{ "id": "s/1", "name": "QAT", "color": "b", "variables": [{ "key": "HMAC_X_KEY", "value": "short-but-secret" }] }]));
    }
    // A key no environment refers to any more, from an earlier run.
    let keychain = TestKeychain::with(&[("gone/hmac_x_key", KEY)]);
    change_index(&db.conn, &["gone/hmac_x_key".into()], &[]).unwrap();
    let error = migrate_plaintext_keys(&db.conn, &keychain).unwrap_err();
    assert!(error.contains("penguin-sdk-environments") && error.contains("plaintext kept"), "{error}");
    assert!(!error.contains("short-but-secret"), "a problem names no value");
    // The other two lists were still moved and scrubbed, the sweep and the VACUUM still ran.
    assert_eq!(values(&db.conn, "penguin-grpc-web-environments")[2].1, KEY_SET_MARKER);
    assert_eq!(values(&db.conn, "penguin-grpc-environments")[1].1, KEY_SET_MARKER);
    assert_eq!(keychain.value("gone/hmac_x_key"), None, "swept");
    assert!(get(&db.conn, VACUUM_PENDING).is_none(), "vacuumed");
    assert!(!on_disk(&db, OTHER), "the scrubbed list's key is gone from disk");
    assert!(get(&db.conn, "penguin-sdk-environments").unwrap().contains("short-but-secret"), "the list that failed keeps its plaintext");
    assert_eq!(index(&db.conn), vec!["g1/payment_hmac_key", "w1/hmac_payment_key"]);
}

#[test]
fn an_environment_with_no_id_keeps_its_key_and_is_reported() {
    let db = db();
    seed(&db.conn);
    put(&db.conn, "penguin-sdk-environments", &serde_json::json!([{ "name": "QAT", "color": "b", "variables": [{ "key": "HMAC_X_KEY", "value": "short-but-secret" }] }]));
    let keychain = TestKeychain::default();
    let error = migrate_plaintext_keys(&db.conn, &keychain).unwrap_err();
    assert!(error.contains("penguin-sdk-environments") && error.contains("no id") && error.contains("HMAC_X_KEY"), "{error}");
    assert!(!error.contains("short-but-secret"));
    assert!(get(&db.conn, "penguin-sdk-environments").unwrap().contains("short-but-secret"));
    assert_eq!(values(&db.conn, "penguin-grpc-environments")[1].1, KEY_SET_MARKER, "the other lists still move");
}

#[test]
fn nothing_to_do_touches_no_keychain() {
    let db = db();
    put(&db.conn, "penguin-grpc-environments", &serde_json::json!([{ "id": "g", "name": "Q", "color": "b", "variables": [{ "key": "URL", "value": "u" }] }]));
    let keychain = TestKeychain { fail_save: true, fail_get: true, ..Default::default() };
    assert_eq!(migrate_plaintext_keys(&db.conn, &keychain).unwrap(), MigrationReport::default());
    assert_eq!(*keychain.gets.lock().unwrap(), 0);
}
