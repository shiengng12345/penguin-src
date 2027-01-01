//! `vault_read_values` (the one tool that hands an AI secret values) against the fake KV v2 server: what comes back,
//! what the owner is asked, what is kept, and what every other permission still closes. Synthetic values only.
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{confirm, permissions, Perm};
use crate::ops::tools::{VAULT_LIST, VAULT_READ, VAULT_VALUES, VAULT_WRITE};

const PATH: &str = "app/uat";

fn asking(keys: Value) -> Value {
    json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": PATH, "keys": keys })
}

/// The AI's way in, at a check point that lets everything through unless told otherwise.
async fn ai(args: Value, gate: &DialogGate, places: &dyn crate::ops::Places) -> Result<Value, BridgeError> {
    crate::ops::tools::call_tool("vault_read_values", args, gate, places).await
}

/// The same operation without the check point (`run`, what the window's commands use).
async fn ui(args: Value, places: &dyn crate::ops::Places) -> Result<Value, BridgeError> {
    crate::ops::tools::run("vault_read_values", args, places).await
}

/// The fake Vault at every place, keeping which place's Vault was asked and what was recorded about its address.
struct SeenPlaces {
    url: String,
    asked: Mutex<Vec<(String, String)>>,
    recorded: Mutex<Vec<&'static str>>,
}

impl SeenPlaces {
    fn new(mock: &Mock) -> Self {
        Self { url: mock.url.clone(), asked: Mutex::new(Vec::new()), recorded: Mutex::new(Vec::new()) }
    }
}

impl crate::ops::Places for SeenPlaces {
    fn vault(&self, site: &str, env: &str) -> Result<crate::ops::vault::Target, BridgeError> {
        self.asked.lock().unwrap().push((site.to_owned(), env.to_owned()));
        crate::ops::vault::Target::new(&self.url, zeroize::Zeroizing::new(TOKEN.into()))
    }
    fn argocd(&self, _: &str, _: &str) -> Result<crate::ops::argocd::Target, BridgeError> {
        Err(BridgeError::internal("no Argo CD here"))
    }
    fn jenkins(&self) -> Result<crate::ops::jenkins::Target, BridgeError> {
        Err(BridgeError::internal("no Jenkins here"))
    }
    fn grafana(&self) -> Result<crate::ops::grafana::Target, BridgeError> {
        Err(BridgeError::internal("no Grafana here"))
    }
    fn sls(&self) -> Result<crate::ops::sls::Target, BridgeError> {
        Err(BridgeError::internal("no SLS here"))
    }
    fn address(&self, _: &str, _: &str, _: crate::sites::Endpoint) -> Option<String> {
        Some(self.url.clone())
    }
    fn record(&self, _: &str, _: &str, _: crate::sites::Endpoint, _: &str, status: &'static str) {
        self.recorded.lock().unwrap().push(status);
    }
}

#[tokio::test]
async fn only_the_asked_keys_come_back_as_stored() {
    let (mock, kv) = fake().await;
    put(&kv, PATH, r#"{"A":"alpha-value-0001","B":{"inner":["beta-value-0002",2]},"N":42,"OTHER":"other-value-0003"}"#);
    let places = FakeVaultPlaces(mock.url.clone());
    let gate = DialogGate::default();
    let args = asking(json!(["A", "B", "N", "NOPE"]));
    let answer = ai(args.clone(), &gate, &places).await.unwrap();

    assert_eq!(answer["values"], json!({ "A": "alpha-value-0001", "B": { "inner": ["beta-value-0002", 2] }, "N": 42 }));
    assert_eq!(answer["missing"], json!(["NOPE"]), "every asked key is in values or in missing, once");
    assert_eq!((answer["path"].clone(), answer["version"].clone(), answer["createdTime"].clone()), (json!(PATH), json!(1), json!("2026-11-23T00:00:00Z")));
    assert_eq!((answer["deleted"].clone(), answer["destroyed"].clone()), (json!(false), json!(false)));
    assert!(answer["handling"].as_str().unwrap().starts_with("Real secret values."));
    let whole = answer.to_string();
    assert!(!whole.contains("OTHER") && !whole.contains("other-value-0003"), "a key that was not asked stays in Vault");
    assert_eq!(answer.as_object().unwrap().len(), 8, "nothing else of the secret");

    assert_eq!(gate.asked.lock().unwrap().len(), 1);
    // The un-gated run gives the same answer: the pick is part of the operation, not of the AI's way in.
    assert_eq!(ui(args, &places).await.unwrap(), answer);
    assert_eq!(mock.requests().len(), 2, "one read for each call");
}

#[tokio::test]
async fn a_deleted_destroyed_or_absent_version_gives_no_value() {
    let (mock, kv) = fake().await;
    for value in ["first-value-0001", "second-value-0002", "third-value-0003"] {
        put(&kv, PATH, &json!({ "A": value }).to_string());
    }
    let places = FakeVaultPlaces(mock.url.clone());
    let read = |path: &str, version: Option<u64>| {
        let mut args = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": path, "keys": ["A"] });
        if let Some(version) = version {
            args["version"] = json!(version);
        }
        args
    };
    // An older version by its number, and the latest when none is named.
    let first = ui(read(PATH, Some(1)), &places).await.unwrap();
    assert_eq!((first["version"].clone(), first["values"].clone()), (json!(1), json!({ "A": "first-value-0001" })));
    let latest = ui(read(PATH, None), &places).await.unwrap();
    assert_eq!((latest["version"].clone(), latest["values"].clone()), (json!(3), json!({ "A": "third-value-0003" })));

    // Version 2 deleted, version 3 destroyed.
    {
        let mut kv = kv.lock().unwrap();
        let versions = kv.secrets.get_mut(PATH).unwrap();
        versions[1].1 = true;
        versions[2] = ("null".into(), false, true);
    }
    let deleted = ui(read(PATH, Some(2)), &places).await.unwrap();
    assert_eq!((deleted["values"].clone(), deleted["missing"].clone()), (json!({}), json!(["A"])));
    assert_eq!((deleted["version"].clone(), deleted["deleted"].clone(), deleted["destroyed"].clone()), (json!(2), json!(true), json!(false)));
    let destroyed = ui(read(PATH, None), &places).await.unwrap();
    assert_eq!((destroyed["values"].clone(), destroyed["missing"].clone()), (json!({}), json!(["A"])));
    assert_eq!((destroyed["version"].clone(), destroyed["deleted"].clone(), destroyed["destroyed"].clone()), (json!(3), json!(false), json!(true)));
    assert_no_value(&["second-value-0002", "third-value-0003"], &[deleted.to_string(), destroyed.to_string()]);

    // No such secret, no such version: null, as vault_read answers, for the AI too.
    assert_eq!(ui(read("never/there", None), &places).await.unwrap(), Value::Null);
    assert_eq!(ui(read(PATH, Some(9)), &places).await.unwrap(), Value::Null);
    assert_eq!(ai(read("never/there", None), &DialogGate::default(), &places).await.unwrap(), Value::Null);
}

/// Vault sets a deletion time on a version that is only set to be deleted later, and still returns its data.
#[test]
fn data_decides_not_the_deleted_flag() {
    let keys = ["A".to_owned()];
    let scheduled = json!({ "path": PATH, "version": 2, "createdTime": null, "deleted": true, "destroyed": false, "data": { "A": "still-here-0001" } });
    let answer = crate::ops::tools::picked_values(&scheduled, &keys).unwrap();
    assert_eq!((answer["values"].clone(), answer["missing"].clone(), answer["deleted"].clone()), (json!({ "A": "still-here-0001" }), json!([]), json!(true)));

    let without_data = json!({ "path": PATH, "version": 2, "createdTime": null, "deleted": false, "destroyed": false, "data": null });
    let answer = crate::ops::tools::picked_values(&without_data, &keys).unwrap();
    assert_eq!((answer["values"].clone(), answer["missing"].clone(), answer["deleted"].clone()), (json!({}), json!(["A"]), json!(false)));
}

#[tokio::test]
async fn an_empty_or_hidden_argument_is_refused_before_the_owner_is_asked() {
    let (mock, kv) = fake().await;
    put(&kv, PATH, r#"{"A":"alpha-value-0001"}"#);
    let places = FakeVaultPlaces(mock.url.clone());
    let at = |mount: &str, path: &str, keys: Value| json!({ "site": "CP", "env": "UAT", "mount": mount, "path": path, "keys": keys });
    let with = |path: &str, keys: Value| at(DEFAULT_MOUNT, path, keys);
    let spaced = format!(" {DEFAULT_MOUNT}");
    for args in [
        with(PATH, json!([])),
        // Shown as app/uat-admin in the dialog, read as another path.
        with("app/uat\u{200b}-admin", json!(["A"])),
        with(PATH, json!(["A\u{202e}B"])),
        with(PATH, json!(["A\nB"])),
        // Characters the dialog keeps and shows as nothing: a filler, a line separator, a variation selector, a tag.
        with(PATH, json!(["A\u{3164}"])),
        with(PATH, json!(["A\u{2028}B"])),
        with(PATH, json!(["A\u{fe0f}"])),
        with("app/uat\u{e0041}", json!(["A"])),
        // Two names that differ by an outer space look the same.
        with(PATH, json!([" A"])),
        with(PATH, json!(["A\u{a0}"])),
        // A mount Vault would refuse, or one with a hidden character: refused here, not after the owner's yes.
        at("no such/mount", PATH, json!(["A"])),
        at("sec\u{200b}ret", PATH, json!(["A"])),
        // Read in another form than shown (the read trims outer spaces and slashes).
        at(spaced.as_str(), PATH, json!(["A"])),
        with(" app/uat", json!(["A"])),
        with("/app/uat/", json!(["A"])),
        // A key asked twice (C11): the popup's count, the audit and the answer would not agree.
        with(PATH, json!(["A", "B", "A"])),
    ] {
        let gate = DialogGate::default();
        assert_eq!(ai(args.clone(), &gate, &places).await.unwrap_err().code, "INVALID_ARGS", "{args}");
        assert!(gate.asked.lock().unwrap().is_empty(), "the owner is never asked about {args}");
        assert_eq!(ui(args.clone(), &places).await.unwrap_err().code, "INVALID_ARGS", "{args}");
    }
    assert!(mock.requests().is_empty(), "nothing refused reached Vault");
}

#[tokio::test]
async fn the_dialog_says_what_will_be_read_and_never_a_value() {
    let (mock, kv) = fake().await;
    put(&kv, PATH, r#"{"DB_HOST":"db-host-value-0001"}"#);
    put(&kv, PATH, r#"{"DB_HOST":"db-host-value-0002","DB_PASSWORD":"db-password-value-0003"}"#);
    let places = FakeVaultPlaces(mock.url.clone());
    // How many requests the fake Vault had received while the owner was looking at the dialog.
    let read_at_dialog = Arc::new(Mutex::new(None));
    let (log, seen) = (Arc::clone(&mock.log), Arc::clone(&read_at_dialog));
    let during: Box<dyn FnMut() + Send> = Box::new(move || {
        let read = log.lock().unwrap().len();
        *seen.lock().unwrap() = Some(read);
    });
    let gate = DialogGate { during: Mutex::new(Some(during)), ..Default::default() };
    let mut args = asking(json!(["DB_HOST", "DB_PASSWORD"]));
    args["version"] = json!(2);
    let answer = ai(args, &gate, &places).await.unwrap();
    assert_eq!(answer["values"]["DB_PASSWORD"], "db-password-value-0003");
    assert_eq!(*read_at_dialog.lock().unwrap(), Some(0), "nothing is read before the owner answers");
    assert_eq!(mock.requests().len(), 1);

    {
        let asked = gate.asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        let (cap, summary) = &asked[0];
        assert_eq!(cap, "vault.reveal_values");
        assert_eq!(summary.title, "读取 Vault 的值");
        assert_eq!(summary.target, format!("CP × UAT · Vault · {DEFAULT_MOUNT}/{PATH}"));
        assert_eq!(summary.operation, "read values of 2 key(s) (version 2): DB_HOST, DB_PASSWORD");
        assert!(summary.never_remember, "a yes is for these keys of this version: never remembered for an hour");
        let words = serde_json::to_string(summary.readable.as_ref().expect("vault_read_values is worded")).unwrap();
        // The headline names the secret and how many keys (the popup's sentence over its three cells).
        let zh = format!("在 CP UAT 读取 Vault 里 {DEFAULT_MOUNT}/{PATH} 的 2 个值");
        let en = format!("Read 2 values of Vault {DEFAULT_MOUNT}/{PATH} on CP UAT");
        for part in [
            zh.as_str(),
            en.as_str(),
            DEFAULT_MOUNT,
            PATH,
            r#""text":"2""#,
            "DB_HOST",
            "DB_PASSWORD",
            "你同意后，AI 会看到这些键的值",
            "If you approve, the AI will see the values of these keys",
            // Whose login reads: a site's permission covers whatever mount that login reaches.
            "用 CP UAT 保存的 Vault 登录来读；挂载点和路径是 AI 指定的",
            "Read with the Vault login saved for CP UAT; the mount and path are the AI's choice",
        ] {
            assert!(words.contains(part), "{part} is missing in {words}");
        }
        assert!(words.contains(r#""site":"CP""#) && words.contains(r#""env":"UAT""#), "{words}");
        // A direct place: nothing says the platform, on the first screen or under it.
        assert!(!words.contains("经过平台") && !words.contains("Through the platform"), "{words}");
        let first = crate::ai_bridge::readable::facts("vault_read_values", Some("CP"), Some("UAT"), &summary.cleaned());
        assert_eq!(first.place.sub, None);
        assert_no_value(&["db-host-value-0001", "db-host-value-0002", "db-password-value-0003"], &[serde_json::to_string(summary).unwrap(), format!("{summary:?}")]);
    }

    // The dialog contract fixture (the front end renders this file). Refused at the check point: nothing is read.
    let closed = DialogGate { deny: vec!["vault.reveal_values"], ..Default::default() };
    let shown = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat", "keys": ["DB_HOST", "DB_PASSWORD", "SECRET_TOKEN"], "version": 12 });
    assert_eq!(ai(shown, &closed, &places).await.unwrap_err().code, "PERMISSION_DENIED");
    assert_eq!(mock.requests().len(), 1, "a refused call reads nothing");
    crate::ai_bridge::readable::assert_fixture("vault-read-values", "vault_read_values", &closed.asked.lock().unwrap()[0].1);
}

#[tokio::test]
async fn too_large_is_refused_whole_with_the_keys_that_fit() {
    let (mock, kv) = fake().await;
    let kib = |letter: &str, n: usize| letter.repeat(n * 1024);
    let stored = json!({ "A": "a", "B": kib("b", 7), "C": kib("c", 7), "HUGE": kib("h", 20), "D": kib("d", 7) });
    put(&kv, PATH, &stored.to_string());
    let places = SeenPlaces::new(&mock);
    let gate = DialogGate::default();

    let refused = ai(asking(json!(["A", "B", "C", "HUGE", "D"])), &gate, &places).await.unwrap_err();
    assert_eq!((refused.code.as_str(), refused.retryable), ("TOO_LARGE", false));
    assert!(refused.message_zh.contains("16 KiB") && refused.message_en.contains("16 KiB"), "{}", refused.message_en);
    let details = refused.details.as_deref().expect("what to do next");
    assert_eq!(details["candidates"], json!([{ "set": { "keys": ["A", "B", "C"] } }]), "HUGE never fits, and D no longer fits after C");
    assert_eq!(details["fix"], "Ask again with fewer keys: details.retry asks for the ones that fit together. Too large on its own (only the owner can read it, on Penguin's Vault page): HUGE.");
    assert_no_value(&["bbbbbbbb", "cccccccc", "hhhhhhhh", "dddddddd"], &[wire(&refused)]);
    assert_eq!(*places.recorded.lock().unwrap(), vec!["ok"], "a Vault that answered is not marked as failing");

    // The keys that fit, asked again: every value as stored.
    let answer = ai(asking(json!(["A", "B", "C"])), &gate, &places).await.unwrap();
    assert_eq!(answer["values"], json!({ "A": stored["A"], "B": stored["B"], "C": stored["C"] }));
    assert_eq!(answer["missing"], json!([]));

    // Too many, none too large on its own.
    let many = ai(asking(json!(["B", "C", "D"])), &gate, &places).await.unwrap_err();
    let details = many.details.as_deref().expect("what to do next");
    assert_eq!(details["candidates"], json!([{ "set": { "keys": ["B", "C"] } }]));
    assert_eq!(details["fix"], "Ask again with fewer keys: details.retry asks for the ones that fit together.");

    // One value too large on its own: nothing to ask again with.
    let alone = ai(asking(json!(["HUGE"])), &gate, &places).await.unwrap_err();
    assert_eq!(alone.code, "TOO_LARGE");
    let details = alone.details.as_deref().expect("what to do next");
    assert_eq!(details["candidates"], json!([]));
    assert_eq!(details["fix"], "Each asked value is too large on its own for an AI answer: only the owner can read it, on Penguin's Vault page.");
    assert_no_value(&["hhhhhhhh"], &[wire(&alone)]);
}

#[test]
fn the_tool_is_a_write_with_no_window_command_of_its_own() {
    use crate::ai_bridge::{catalog, registry};
    registry::ensure_registered();
    let tool = registry::tool("vault_read_values").expect("vault_read_values is a bridge tool");
    assert_eq!(tool.cap, VAULT_VALUES);
    assert_eq!((tool.cap.id().as_str(), tool.cap.default, tool.cap.needs_site), ("vault.reveal_values", Perm::Ask, true));
    // A write: an Agent 任务 run never gets it, its stored arguments are shapes only, and it is tier 3.
    assert_eq!((catalog::access(&tool.cap), catalog::tier(tool.name, &tool.cap)), ("write", 3));
    // The window's own read of the same secret; reading it there is the owner's, and no command of the AI's.
    assert_eq!(tool.handler.ui_command(), "vault_read");
    let manifest = registry::manifest();
    assert!(!manifest["aiForbiddenCommands"].as_array().unwrap().contains(&json!("vault_read")));
    // The key-names tool keeps its own row and its own default.
    assert_eq!(registry::tool("vault_read").expect("vault_read is a bridge tool").cap, VAULT_READ);
    assert_eq!(VAULT_READ.default, Perm::Deny);
}

/// What one `vault_read_values` call costs next to one `vault_read` call: the same fake Vault, the same way in.
/// Timing: run by hand, `cargo test --lib -- --ignored a_values_read_costs`.
#[tokio::test]
#[ignore]
async fn a_values_read_costs_what_a_names_read_costs() {
    let (mock, kv) = fake().await;
    put(&kv, PATH, r#"{"A":"alpha-value-0001","B":"beta-value-0002"}"#);
    let places = FakeVaultPlaces(mock.url.clone());
    let gate = DialogGate::default();
    let calls = [("vault_read", json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": PATH })), ("vault_read_values", asking(json!(["A"])))];
    let mut took = [Vec::new(), Vec::new()];
    // The first round warms both up and is not counted.
    for round in 0..22 {
        for (slot, (tool, args)) in calls.iter().enumerate() {
            let started = std::time::Instant::now();
            crate::ops::tools::call_tool(tool, args.clone(), &gate, &places).await.unwrap();
            if round > 0 {
                took[slot].push(started.elapsed());
            }
        }
    }
    took.iter_mut().for_each(|runs| runs.sort());
    let (names, values) = (took[0][10], took[1][10]);
    eprintln!("one call against the fake Vault, median of 21: vault_read {names:?}, vault_read_values {values:?}");
    assert!(values < names + std::time::Duration::from_millis(5), "{values:?} against {names:?}");
}

// --- the real bridge: permission table, dialog, audit row and the MCP answer line -------------------------

/// A bridge test's world: a child process with a fixture database, a short dialog wait, and the places reset after.
fn bridged<F, Fut>(name: &str, body: F)
where
    F: FnOnce(rusqlite::Connection) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    crate::ai_bridge::tools::tests::isolated_at(&format!("ops::vault::tests::patch_fake::values::{name}"), || {
        crate::ai_bridge::tools::tests::setup();
        let conn = crate::ai_bridge::store::open().unwrap();
        confirm::set_timeout_for_tests(std::time::Duration::from_millis(500));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(body(conn));
        crate::ops::set_places_for_tests(None);
    });
}

/// One call as an MCP client makes it: the result, its `meta` extras, and the answer line the MCP server gets.
async fn bridge(tool: &str, args: Value) -> (Result<Value, BridgeError>, crate::ai_bridge::Extra, String) {
    let (result, extra) = crate::ai_bridge::dispatch_traced("bridge-test", tool, args, None, None).await;
    let line = crate::ai_bridge::server::call_result_line("r1", tool, result.clone(), &extra);
    (result, extra, line)
}

fn owner(answer: Option<bool>) -> Arc<Owner> {
    let owner = Arc::new(Owner { answer, shown: Mutex::new(Vec::new()) });
    confirm::set_presenter(Some(owner.clone() as Arc<dyn confirm::Presenter>));
    owner
}

/// The owner saying yes with "don't ask again for 1 hour" ticked; keeps each request with how many requests the
/// fake Vault had received when the dialog showed.
struct Ticking {
    log: Arc<Mutex<Vec<Req>>>,
    shown: Mutex<Vec<(confirm::Request, usize)>>,
}

impl confirm::Presenter for Ticking {
    fn present(&self, request: &confirm::Request) -> bool {
        let read = self.log.lock().unwrap().len();
        self.shown.lock().unwrap().push((request.clone(), read));
        let id = request.id.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(5));
            confirm::respond(&id, true, true);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

#[test]
fn bridge_values_ask_every_time_and_nothing_is_read_before_the_yes() {
    bridged("bridge_values_ask_every_time_and_nothing_is_read_before_the_yes", |_conn| async move {
        let stored = r#"{"DB_PASSWORD":"db-password-value-0001","OTHER":"other-value-0002"}"#;
        // No permission row: the default asks. The owner says yes and ticks "1 hour", twice.
        let (mock, kv) = fake().await;
        put(&kv, PATH, stored);
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let ticking = Arc::new(Ticking { log: Arc::clone(&mock.log), shown: Mutex::new(Vec::new()) });
        confirm::set_presenter(Some(ticking.clone() as Arc<dyn confirm::Presenter>));
        for round in 1..=2usize {
            let (result, extra, line) = bridge("vault_read_values", asking(json!(["DB_PASSWORD"]))).await;
            assert_eq!(result.unwrap()["values"], json!({ "DB_PASSWORD": "db-password-value-0001" }));
            assert!(line.contains("db-password-value-0001") && !line.contains("other-value-0002"), "the asked value and no other");
            let link = extra.open.expect("meta.openInPenguin");
            assert!(link.starts_with(crate::ai_bridge::open_link::PREFIX) && line.contains(&link), "{link}");
            let query: Vec<(String, String)> = url::form_urlencoded::parse(link.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
            for pair in [("site", "CP"), ("env", "UAT"), ("mount", DEFAULT_MOUNT), ("path", PATH)] {
                assert!(query.contains(&(pair.0.to_owned(), pair.1.to_owned())), "{pair:?} in {link}");
            }
            assert!(!link.contains("DB_PASSWORD"), "the link names the secret, not its keys");

            let shown = ticking.shown.lock().unwrap();
            assert_eq!(shown.len(), round, "a yes with the 1-hour tick is not remembered: the owner is asked again");
            let (request, read_before) = &shown[round - 1];
            assert_eq!(*read_before, round - 1, "nothing is read while the owner looks at the dialog");
            assert!(!request.can_remember, "the dialog does not offer the 1-hour tick");
            assert_eq!((request.capability.as_str(), request.site.as_deref(), request.env.as_deref()), ("vault.reveal_values", Some("CP"), Some("UAT")));
        }
        assert_eq!(mock.requests().len(), 2);

        // A no, and no answer at all: nothing is read.
        for (answer, code) in [(Some(false), "CONFIRM_REJECTED"), (None, "CONFIRM_TIMEOUT")] {
            let (mock, kv) = fake().await;
            put(&kv, PATH, stored);
            crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
            let owner = owner(answer);
            let (result, _, line) = bridge("vault_read_values", asking(json!(["DB_PASSWORD"]))).await;
            assert_eq!(result.unwrap_err().code, code);
            assert_eq!(owner.shown.lock().unwrap().len(), 1, "{code}");
            assert!(mock.requests().is_empty(), "{code}: nothing is read without a yes");
            assert_no_value(&["db-password-value-0001", "other-value-0002"], &[line]);
        }
    });
}

#[test]
fn bridge_the_audit_keeps_key_names_and_never_a_value() {
    bridged("bridge_the_audit_keeps_key_names_and_never_a_value", |conn| async move {
        let (mock, kv) = fake().await;
        put(&kv, PATH, r#"{"DB_PASSWORD":"old-password-value-0001"}"#);
        put(&kv, PATH, r#"{"DB_PASSWORD":"db-password-value-0002","SECRET_TOKEN":"secret-token-value-0003","token":"plain-token-value-0004"}"#);
        let values = ["old-password-value-0001", "db-password-value-0002", "secret-token-value-0003", "plain-token-value-0004"];
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let owner = owner(Some(true));
        // Key names that sound secret on purpose: a "name: value" wording would be eaten by the scrubber.
        let mut args = asking(json!(["DB_PASSWORD", "SECRET_TOKEN", "token"]));
        args["version"] = json!(2);
        let (result, _, _) = bridge("vault_read_values", args).await;
        assert_eq!(result.unwrap()["values"].as_object().unwrap().len(), 3);

        // The row as the owner's AI 活动 page gets it.
        let row = crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);
        assert_eq!((row.tool.as_str(), row.capability.as_str(), row.site.as_deref(), row.env.as_deref()), ("vault_read_values", "vault.reveal_values", Some("CP"), Some("UAT")), "{row:?}");
        assert_eq!((row.title.as_str(), row.target.as_str()), ("读取 Vault 的值", format!("CP × UAT · Vault · {DEFAULT_MOUNT}/{PATH}").as_str()));
        assert_eq!(row.operation, "read values of 3 key(s) (version 2): DB_PASSWORD, SECRET_TOKEN, token");
        assert_eq!((row.decision.as_str(), row.outcome.as_deref(), row.error_code.as_deref()), ("approved", Some("ok"), None), "{row:?}");

        // The same row as an AI gets it (ai_audit_read): a write's arguments are shapes, never their text.
        let for_ai = crate::ai_bridge::audit::read_for_ai(&conn, &Default::default()).unwrap();
        let entry = &for_ai["entries"][0];
        assert_eq!((entry["tool"].clone(), entry["capability"].clone()), (json!("vault_read_values"), json!("vault.reveal_values")));
        assert_eq!(entry["args"]["keys"], json!(["<string>", "<string>", "<string>"]));
        assert_eq!((entry["args"]["path"].clone(), entry["args"]["version"].clone()), (json!("<string>"), json!("<number>")));

        // What the owner was shown names the keys.
        let request = serde_json::to_string(&owner.shown.lock().unwrap()[0]).unwrap();
        assert!(request.contains("SECRET_TOKEN") && request.contains("\"canRemember\":false"), "{request}");
        assert_no_value(&values, &[serde_json::to_string(&row).unwrap(), for_ai.to_string(), request]);
    });
}

/// Under 允许 no dialog shows what was asked: the row is the owner's only list of it, so it is never cut.
#[test]
fn bridge_the_audit_names_every_key_however_many_and_long() {
    bridged("bridge_the_audit_names_every_key_however_many_and_long", |conn| async move {
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Allow)).unwrap();
        let (mock, kv) = fake().await;
        put(&kv, PATH, r#"{"DB_HOST":"db-host-value-0001"}"#);
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let owner = owner(Some(true));
        let newest = || crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);

        // The most the tool accepts: 50 names of 512 characters.
        let names: Vec<String> = (0..50).map(|i| format!("KEY_{i:02}_{}FINAL", "LONG_NAME_".repeat(50))).collect();
        assert!(names.iter().all(|name| name.chars().count() == 512));
        // The answer itself is refused (the names alone pass 16 KiB); the row is written before anything is read.
        assert_eq!(bridge("vault_read_values", asking(json!(names))).await.0.unwrap_err().code, "TOO_LARGE");
        let row = newest();
        assert_eq!((row.tool.as_str(), row.decision.as_str()), ("vault_read_values", "allowed"));
        assert_eq!(row.operation, format!("read values of 50 key(s): {}", names.join(", ")), "every name, uncut");

        // A name that reads as a credential is not kept: a value sent as a key name never lands in the record.
        let looks_secret = "0123456789abcdef0123456789abcdef";
        let (result, _, _) = bridge("vault_read_values", asking(json!(["DB_HOST", looks_secret]))).await;
        assert_eq!(result.unwrap()["missing"], json!([looks_secret]));
        assert_eq!(newest().operation, "read values of 2 key(s): DB_HOST, [redacted]");
        assert!(owner.shown.lock().unwrap().is_empty(), "允许 asks nothing");
    });
}

/// Under 允许 the row is the owner's only trace of WHICH secret was read: its mount and path stay whole, however long
/// and whatever digits they hold. Key names keep their own rule, and every other tool's target is scrubbed as before.
#[test]
fn bridge_the_audit_keeps_the_whole_path_of_the_secret() {
    bridged("bridge_the_audit_keeps_the_whole_path_of_the_secret", |conn| async move {
        for cap in [VAULT_VALUES, VAULT_READ] {
            permissions::set(&conn, &cap, None, None, Some(Perm::Allow)).unwrap();
        }
        // 40+ letters, digits and slashes with a digit (the scrubber's base64 run), and one near the 1,024 limit.
        let wordy = "services/payment/gateway/v2/credentials";
        let long = (0..90).map(|i| format!("segment{i:03}")).collect::<Vec<_>>().join("/");
        let long = long.as_str();
        assert!(long.len() > 900 && long.len() <= 1024);
        let (mock, kv) = fake().await;
        for path in [wordy, long] {
            put(&kv, path, r#"{"DB_HOST":"db-host-value-0001"}"#);
        }
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let owner = owner(Some(true));
        let newest = || crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);
        let looks_secret = "0123456789abcdef0123456789abcdef";
        let at = |path: &str| json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": path });

        for path in [wordy, long] {
            let mut args = at(path);
            args["keys"] = json!(["DB_HOST", looks_secret]);
            assert_eq!(bridge("vault_read_values", args).await.0.unwrap()["values"], json!({ "DB_HOST": "db-host-value-0001" }));
            let row = newest();
            assert_eq!(row.target, format!("CP × UAT · Vault · {DEFAULT_MOUNT}/{path}"), "mount and path whole");
            assert_eq!(row.operation, "read values of 2 key(s): DB_HOST, [redacted]", "a value-looking key name is still not kept");
            assert_no_value(&["db-host-value-0001"], &[serde_json::to_string(&row).unwrap()]);
        }

        // Another tool on the same paths: cut at 400 and scrubbed exactly as before, so the path does not survive.
        for path in [wordy, long] {
            assert!(bridge("vault_read", at(path)).await.0.is_ok());
            let target = newest().target;
            let before = crate::ai_bridge::redact::scrub_text(&crate::ai_bridge::clean_text(&format!("CP × UAT · Vault · {DEFAULT_MOUNT}/{path}"), 400, false));
            assert_eq!(target, before);
            assert!(target.ends_with("[redacted]") || target.ends_with("[redacted]…"), "{target}");
        }
        assert!(owner.shown.lock().unwrap().is_empty(), "允许 asks nothing");
    });
}

#[test]
fn bridge_other_permissions_never_open_the_values() {
    bridged("bridge_other_permissions_never_open_the_values", |conn| async move {
        let (mock, kv) = fake().await;
        put(&kv, PATH, r#"{"DB_PASSWORD":"db-password-value-0001"}"#);
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let owner = owner(Some(true));
        // Every other Vault row open, this one closed.
        for cap in [VAULT_READ, VAULT_LIST, VAULT_WRITE] {
            permissions::set(&conn, &cap, None, None, Some(Perm::Allow)).unwrap();
        }
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Deny)).unwrap();
        let (result, _, line) = bridge("vault_read_values", asking(json!(["DB_PASSWORD"]))).await;
        let refused = result.unwrap_err();
        assert_eq!(refused.code, "PERMISSION_DENIED");
        assert!(refused.message_en.contains("vault.reveal_values"), "{}", refused.message_en);
        assert!(mock.requests().is_empty() && owner.shown.lock().unwrap().is_empty(), "refused before the owner or Vault is asked");
        assert_no_value(&["db-password-value-0001"], &[line]);

        // With no row of its own it asks, whatever the other rows say.
        permissions::set(&conn, &VAULT_VALUES, None, None, None).unwrap();
        let (result, _, _) = bridge("vault_read_values", asking(json!(["DB_PASSWORD"]))).await;
        assert_eq!(result.unwrap()["values"]["DB_PASSWORD"], "db-password-value-0001");
        assert_eq!(owner.shown.lock().unwrap().len(), 1, "another row's 允许 is not this row's");

        // And this row's 允许 opens nothing else: vault_read still gives key names only, under its own row.
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Allow)).unwrap();
        let names = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": PATH });
        let (result, _, line) = bridge("vault_read", names.clone()).await;
        assert_eq!(result.unwrap()["keys"], json!(["DB_PASSWORD"]));
        assert_no_value(&["db-password-value-0001"], &[line]);
        permissions::set(&conn, &VAULT_READ, None, None, None).unwrap();
        assert_eq!(bridge("vault_read", names).await.0.unwrap_err().code, "PERMISSION_DENIED", "vault_read's default is still Deny");
    });
}

#[test]
fn bridge_a_site_row_opens_only_its_own_site() {
    bridged("bridge_a_site_row_opens_only_its_own_site", |conn| async move {
        let (mock, kv) = fake().await;
        put(&kv, PATH, r#"{"DB_PASSWORD":"db-password-value-0001"}"#);
        let places = Arc::new(SeenPlaces::new(&mock));
        crate::ops::set_places_for_tests(Some(places.clone() as Arc<dyn crate::ops::Places>));
        let owner = owner(Some(true));
        // Closed everywhere, open for site CP, closed again for CP × QAT.
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Deny)).unwrap();
        permissions::set(&conn, &VAULT_VALUES, Some("CP"), None, Some(Perm::Allow)).unwrap();
        permissions::set(&conn, &VAULT_VALUES, Some("CP"), Some("QAT"), Some(Perm::Deny)).unwrap();
        let at = |site: Value, env: &str| {
            let mut args = json!({ "env": env, "mount": DEFAULT_MOUNT, "path": PATH, "keys": ["DB_PASSWORD"] });
            if !site.is_null() {
                args["site"] = site;
            }
            args
        };

        // The site's row answers whatever the letter case, and the Vault asked is that place's.
        let (result, _, _) = bridge("vault_read_values", at(json!("cp"), "uat")).await;
        assert_eq!(result.unwrap()["values"]["DB_PASSWORD"], "db-password-value-0001");
        assert_eq!(*places.asked.lock().unwrap(), vec![("cp".to_owned(), "uat".to_owned())]);

        for (site, env, code) in [
            (json!("CP"), "QAT", "PERMISSION_DENIED"),
            (json!("NP"), "UAT", "PERMISSION_DENIED"),
            (Value::Null, "UAT", "INVALID_ARGS"),
            (json!("CP "), "UAT", "INVALID_ARGS"),
            (json!("CP/NP"), "UAT", "INVALID_ARGS"),
        ] {
            let (result, _, line) = bridge("vault_read_values", at(site.clone(), env)).await;
            assert_eq!(result.unwrap_err().code, code, "site {site}, env {env}");
            assert_no_value(&["db-password-value-0001"], &[line]);
        }
        assert_eq!(places.asked.lock().unwrap().len(), 1, "a refused call never asks for a Vault");
        assert_eq!(mock.requests().len(), 1);
        assert!(owner.shown.lock().unwrap().is_empty(), "no row here asks the owner");
    });
}

#[test]
fn bridge_keys_must_be_an_array_and_every_call_reads_again() {
    bridged("bridge_keys_must_be_an_array_and_every_call_reads_again", |conn| async move {
        let (mock, kv) = fake().await;
        put(&kv, PATH, r#"{"A":"first-value-0001"}"#);
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
        let owner = owner(Some(true));
        let many: Vec<String> = (0..51).map(|i| format!("K{i}")).collect();
        for (argument, value, words) in [
            // What a client sends when it does not know `keys` is a list.
            ("keys", json!("A"), ["args.keys", "array"]),
            ("keys", json!(many), ["args.keys", "50"]),
            ("version", json!("2"), ["args.version", "integer"]),
        ] {
            let mut args = asking(json!(["A"]));
            args[argument] = value;
            let refused = bridge("vault_read_values", args).await.0.unwrap_err();
            assert_eq!(refused.code, "INVALID_ARGS", "{argument}");
            assert!(words.iter().all(|word| refused.message_en.contains(word)), "{}", refused.message_en);
        }
        assert!(owner.shown.lock().unwrap().is_empty() && mock.requests().is_empty(), "refused before the owner or Vault is asked");

        // 允许: no dialog, and nothing is kept between two calls.
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Allow)).unwrap();
        let first = bridge("vault_read_values", asking(json!(["A"]))).await.0.unwrap();
        put(&kv, PATH, r#"{"A":"second-value-0002"}"#);
        let (second, extra, _) = bridge("vault_read_values", asking(json!(["A"]))).await;
        assert_eq!((first["values"]["A"].clone(), second.unwrap()["values"]["A"].clone()), (json!("first-value-0001"), json!("second-value-0002")));
        assert_eq!(extra.cache, None, "never a cached answer");
        assert_eq!(mock.requests().iter().filter(|r| r.method == "GET").count(), 2, "every call reads Vault again");
        assert!(owner.shown.lock().unwrap().is_empty(), "允许 asks nothing");
    });
}

#[test]
fn bridge_too_large_gives_a_ready_retry_and_an_uncut_value() {
    bridged("bridge_too_large_gives_a_ready_retry_and_an_uncut_value", |conn| async move {
        permissions::set(&conn, &VAULT_VALUES, None, None, Some(Perm::Allow)).unwrap();
        let (mock, kv) = fake().await;
        let stored = json!({ "A": "a".repeat(9 * 1024), "B": "b".repeat(9 * 1024), "WIDE": "w".repeat(15 * 1024) });
        put(&kv, PATH, &stored.to_string());
        crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));

        let mut args = asking(json!(["A", "B"]));
        args["version"] = json!(1);
        let (result, _, line) = bridge("vault_read_values", args.clone()).await;
        let refused = result.unwrap_err();
        assert_eq!(refused.code, "TOO_LARGE");
        let mut retry = args;
        retry["keys"] = json!(["A"]);
        assert_eq!(refused.details.as_deref().expect("what to do next")["retry"], retry, "the call's own arguments, with the keys that fit");
        assert_no_value(&["aaaaaaaa", "bbbbbbbb"], &[line]);
        // The ready retry, sent as it is, answers.
        assert_eq!(bridge("vault_read_values", retry).await.0.unwrap()["values"], json!({ "A": stored["A"] }));

        // 15 KiB in one answer: whole on the line, never cut to fit.
        let (result, _, line) = bridge("vault_read_values", asking(json!(["WIDE"]))).await;
        assert_eq!(result.unwrap()["values"]["WIDE"], stored["WIDE"]);
        let sent: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(sent["meta"]["truncated"], false);
        assert_eq!(sent["data"]["values"]["WIDE"], stored["WIDE"], "the value on the line is the stored one");
    });
}

/// C11: a key asked twice is refused by name before the owner is asked, so the popup's count, the audit and the
/// answer always name the same keys.
#[test]
fn a_key_asked_twice_is_refused_by_name() {
    let e = crate::ops::tools::values_args(asking(json!(["A", "B", "A"]))).unwrap_err();
    assert_eq!((e.code.as_str(), e.message_en.as_str()), ("INVALID_ARGS", "invalid arguments: keys: A is asked twice; name each key once"));
    assert!(crate::ops::tools::values_args(asking(json!(["A", "B", "a"]))).is_ok(), "Vault keys differ by case");
}
