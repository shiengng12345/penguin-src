//! 导出全部设置 / 导入全部设置, each test in its own child process with a private fixture database (never
//! ~/.penguin), the in-memory keychain and the bridge's own test database (the pattern of `tools/settings_tests.rs`).
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{CallContext, CALL};

const CHILD: &str = "PENGUIN_SETTINGS_TRANSFER_TEST_CHILD";

fn isolated(name: &str, body: impl FnOnce(&Path)) {
    if std::env::var_os(CHILD).is_some() {
        let root = PathBuf::from(std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap());
        let root = std::fs::canonicalize(root).unwrap();
        assert!(crate::db::product_db_path().unwrap().starts_with(&root), "the product DB must be the fixture's");
        crate::rest::keychain::set_adapter_for_tests(Box::new(crate::rest::keychain::MockKeychain::new()));
        ai_store::use_test_db(Some(root.join("bridge.sqlite3")));
        registry::ensure_registered();
        body(&root);
        return;
    }
    let root = crate::startup::test_support::OwnedFixture::new();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("settings_transfer::tests::{name}"), "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && stdout.contains("1 passed"), "{name} failed:\n{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
}

fn db() -> Connection {
    crate::db::open_product_db_shared().unwrap()
}

/// What the page does: preview the file, then import exactly what that preview read.
fn import_file(conn: &mut Connection, path: &Path) -> Result<Applied, String> {
    let digest = preview(path)?.digest;
    import(conn, path, &digest)
}

fn kv(conn: &Connection, key: &str, value: &str) {
    conn.execute("INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value]).unwrap();
}

fn keychain() -> &'static dyn crate::rest::keychain::KeychainAdapter {
    crate::rest::keychain::active_adapter()
}

const GRAFANA_CA: &str = include_str!("ops/grafana/testdata/test-root-ca.pem");

fn grafana_link() -> crate::sites::GrafanaArgoLink {
    crate::sites::GrafanaArgoLink { dashboard_uid: "pods1".into(), namespace_var: "namespace".into(), name_var: "app".into() }
}

const SIGNING_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn allow(module: &str, op: &str, site: &str, env: &str) -> AiAllow {
    AiAllow { module: module.into(), op: op.into(), site: site.into(), env: env.into() }
}

fn caps() -> (crate::ai_bridge::Capability, crate::ai_bridge::Capability) {
    let all = registry::capabilities();
    (*all.iter().find(|c| !c.needs_site).unwrap(), *all.iter().find(|c| c.needs_site).unwrap())
}

/// A machine with something in every area, secrets included.
fn seed() {
    let mut conn = db();
    kv(&conn, "penguin-theme", "light");
    kv(&conn, "penguin-layout", "avren");
    kv(&conn, "penguin-theme-default-onboarded", "penguin-1.15.0");
    kv(&conn, "penguin-username", "Owner");
    kv(&conn, "penguin.workbench.language", "en");
    kv(&conn, "penguin-auto-check-for-updates", "0");
    // One-time onboarding markers: an import or undo that dropped them shows the first-run sheet again.
    kv(&conn, "penguin-release-welcome-seen-version", "1.16.0");
    kv(&conn, "penguin-mcp-intro-seen", "1");
    let envs = json!([{ "id": "env1", "name": "QAT", "color": "green", "site": "CP", "variables": [
        { "key": "URL", "value": "https://q.example" },
        { "key": "TOKEN", "value": "plain-token" },
        { "key": "HMAC_PAY_KEY", "value": crate::client_signing::KEY_SET_MARKER },
    ] }]);
    kv(&conn, "penguin-grpc-web-environments", &envs.to_string());
    kv(&conn, "penguin-default-headers", &json!({ "grpc-web": [{ "key": "Authorization", "value": "Bearer h", "enabled": true }] }).to_string());
    kv(&conn, "penguin-max-history", "200");
    kv(&conn, "penguin-rest-history-max", "500");
    kv(&conn, "penguin.broker.connectionDefaults", &json!({ "tenant": "public", "namespace": "default" }).to_string());
    kv(&conn, "penguin.ops.local.v1", &json!({ "favourites": ["job-a"] }).to_string());

    conn.execute("INSERT INTO sites (key, position, is_default, created_at, updated_at) VALUES ('CP', 0, 0, 1, 1)", []).unwrap();
    conn.execute("INSERT INTO site_envs (site_key, env, position, vault_url, argo_url, updated_at) VALUES ('CP', 'QAT', 0, 'http://vault.cp.example', 'http://argo.cp.example', 1)", []).unwrap();
    crate::sites::set_vault_mount(&conn, "CP", "QAT", Some("kv-a")).unwrap();
    crate::sites::set_jenkins_url(&conn, Some("http://jenkins.example")).unwrap();
    creds::set(System::Vault, Some("CP"), Some("QAT"), None, "hvs.vault-secret".into(), creds::SecretKind::Token, Some("http://vault.cp.example")).unwrap();
    creds::set(System::Jenkins, None, None, Some("dev".into()), "jenkins-secret".into(), creds::SecretKind::Token, Some("http://jenkins.example")).unwrap();
    crate::sites::set_grafana_url(&conn, Some("https://grafana.example")).unwrap();
    crate::sites::set_grafana_ca_pem(&conn, Some(GRAFANA_CA)).unwrap();
    crate::sites::set_grafana_argo_link(&conn, Some(&grafana_link())).unwrap();
    creds::set(System::Grafana, None, None, None, "glsa-grafana-secret".into(), creds::SecretKind::Token, Some("https://grafana.example")).unwrap();
    crate::sites::set_platform_url(&conn, Some("https://platform.example.net")).unwrap();
    creds::set(System::Platform, None, None, None, "pa_test_0000".into(), creds::SecretKind::Token, Some("https://platform.example.net")).unwrap();

    let draft: ConnectionDto = serde_json::from_value(json!({
        "id": "c1", "kind": "pulsar", "environmentKind": "test", "name": "Pulsar QAT", "color": "blue",
        "adminUrl": "https://admin.example", "brokerUrl": "pulsar+ssl://broker.example:6651", "authType": "jwt",
        "secretHandleId": null, "produceTopicAllowlist": ["persistent://public/default/orders"],
        "defaultTenant": "public", "defaultNamespace": "default", "readOnly": false, "tlsVerify": true, "timeoutMs": 10000,
        "lastStatus": "unknown", "lastCheckedAt": null, "brokerVersion": null, "capabilities": null, "createdAt": 0, "updatedAt": 0,
    }))
    .unwrap();
    crate::broker::commands::import_connection(&mut conn, draft, Some("observe-token".into()), Some("produce-token".into())).unwrap();
    crate::broker::connection_extras::update(&conn, "c1", 5, |e| {
        e.mask_rules = vec![crate::broker::connection_extras::MaskRule::Contains { contains: "password".into() }];
        e.stopped_at = Some(7);
        Ok(())
    })
    .unwrap();
    crate::sites::bind_pulsar(&conn, "c1", Some(("CP", "QAT"))).unwrap();

    let request = crate::client_signing::WriteIdentity { env_ids: vec!["env1".into()], service: None, keys: vec![crate::client_signing::KeyEntry { variable: "HMAC_PAY_KEY".into(), key: SIGNING_KEY.into() }] };
    crate::client_signing::write_identity(&conn, keychain(), request).unwrap();
    crate::db::upsert_saved_request_on(&conn, &json!({ "id": "s1", "name": "Saved", "savedAt": 3, "protocol": "grpc-web", "url": "https://q.example" })).unwrap();

    crate::rest_store::prepare(&mut conn).unwrap();
    let change = |kind: &str, item: Value| crate::rest_store::Change { kind: kind.into(), upserts: vec![item], deletes: vec![] };
    crate::rest_store::apply(&mut conn, &[
        change("projects", json!({ "id": "p1", "name": "Shop" })),
        change("collections", json!({ "id": "col1", "projectId": "p1", "name": "API" })),
        change("requests", json!({ "id": "r1", "collectionId": "col1", "name": "Get", "auth": { "type": "bearer", "tokenHandleId": "col1::token" } })),
        change("variables", json!({ "id": "v1", "scope": "collection", "scopeId": "col1", "key": "API_KEY", "isSecret": true, "secretHandleId": "col1::API_KEY" })),
        change("history", json!({ "id": "h1", "timestamp": 9 })),
    ]).unwrap();
    keychain().save(crate::rest::commands::KEYCHAIN_SERVICE, "col1::token", "Bearer rest-token").unwrap();
    keychain().save(crate::rest::commands::KEYCHAIN_SERVICE, "col1::API_KEY", "rest-api-key").unwrap();
    conn.execute("INSERT INTO rest_cookies (id, collection_id, domain, name, value, path, expires_at, updated_at) VALUES ('k1', 'col1', 'shop.example', 'sid', 'cookie-value', '/', NULL, 4)", []).unwrap();

    let (global, sited) = caps();
    let ai = ai_store::open().unwrap();
    permissions::set(&ai, &global, None, None, Some(Perm::Allow)).unwrap();
    permissions::set(&ai, &sited, Some("CP"), Some("QAT"), Some(Perm::Allow)).unwrap();
    crate::sase_gate::sase_gate_config_set(crate::sase_gate::Config { extra_targets: vec!["extra.example:80".into()], ..Default::default() }).unwrap();
}

/// The state as an export sees it, minus what a save stamps afresh (row times and revisions).
fn snapshot() -> Value {
    let mut sections = Value::Object(export_sections(&mut db()).unwrap());
    for item in sections["broker"]["connections"].as_array_mut().unwrap() {
        for key in ["createdAt", "updatedAt", "configVersion"] {
            item["connection"].as_object_mut().unwrap().remove(key);
        }
    }
    sections
}

/// A v3 file in which every area is empty.
fn empty_file(root: &Path) -> PathBuf {
    let mut sections = Map::new();
    for (name, field, _, _) in KV {
        section(&mut sections, name).insert((*field).into(), Value::Null);
    }
    // An older file's personal parts: read, and ignored.
    section(&mut sections, "appearance").extend([("theme".into(), Value::Null), ("userName".into(), Value::Null), ("language".into(), Value::Null)]);
    section(&mut sections, "updates").insert("autoCheck".into(), Value::Null);
    section(&mut sections, "ops").insert("favourites".into(), Value::Null);
    section(&mut sections, "client").insert("maxHistorySize".into(), Value::Null);
    section(&mut sections, "sites").extend([("sites".into(), json!([])), ("jenkinsUrl".into(), Value::Null), ("pulsarBindings".into(), json!([])), ("credentials".into(), json!([])), ("grafanaUrl".into(), Value::Null), ("grafanaCaPem".into(), Value::Null), ("grafanaArgoLink".into(), Value::Null), ("platformUrl".into(), Value::Null)]);
    section(&mut sections, "client").extend([("savedRequests".into(), json!([])), ("signingKeys".into(), json!([]))]);
    section(&mut sections, "rest").extend([("items".into(), json!({})), ("secrets".into(), json!([])), ("cookies".into(), json!([])), ("historySize".into(), Value::Null)]);
    section(&mut sections, "broker").insert("connections".into(), json!([]));
    section(&mut sections, "ai").insert("permissions".into(), json!([]));
    section(&mut sections, "sase").insert("config".into(), Value::Null);
    let path = root.join("empty.json");
    std::fs::write(&path, document(sections).to_string()).unwrap();
    path
}

fn assert_empty() {
    let state = snapshot();
    assert_eq!(state["sites"]["sites"], json!([]));
    assert_eq!(state["sites"]["credentials"], json!([]));
    assert_eq!(state["sites"]["jenkinsUrl"], Value::Null);
    for field in ["grafanaUrl", "grafanaCaPem", "grafanaArgoLink", "platformUrl"] {
        assert_eq!(state["sites"][field], Value::Null, "{field}");
    }
    assert!(creds::export(System::Grafana, None, None).unwrap().is_none());
    assert!(creds::export(System::Platform, None, None).unwrap().is_none());
    assert_eq!(state["client"]["grpcWebEnvironments"], Value::Null);
    assert_eq!(state["client"]["savedRequests"], json!([]));
    assert_eq!(state["client"]["signingKeys"], json!([]));
    assert_eq!(state["rest"]["items"]["requests"], json!([]));
    assert_eq!(state["broker"]["connections"], json!([]));
    assert_eq!(state["ai"]["permissions"], json!([]));
    assert_eq!(state["sase"]["config"], Value::Null);
    assert_personal_kept();
    // The secrets went with them, not left behind in the keychain.
    let rest = crate::rest::commands::KEYCHAIN_SERVICE;
    assert_eq!(keychain().get(rest, "col1::token").unwrap(), None);
    assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap(), None);
    assert!(creds::export(System::Vault, Some("CP"), Some("QAT")).unwrap().is_none());
    assert!(creds::export(System::Jenkins, None, None).unwrap().is_none());
    // History is not a setting: an import leaves it.
    let history: i64 = db().query_row("SELECT COUNT(*) FROM rest_store_items WHERE kind = 'history'", [], |r| r.get(0)).unwrap();
    assert_eq!(history, 1);
}

/// What `seed` set that is personal or runtime: no import ever changes it.
fn assert_personal_kept() {
    let conn = db();
    for (key, value) in [("penguin-theme", "light"), ("penguin-layout", "avren"), ("penguin-username", "Owner"), ("penguin.workbench.language", "en"), ("penguin-auto-check-for-updates", "0"), ("penguin-max-history", "200"), ("penguin-rest-history-max", "500"), ("penguin-release-welcome-seen-version", "1.16.0"), ("penguin-mcp-intro-seen", "1")] {
        assert_eq!(app_value(&conn, key).unwrap().as_deref(), Some(value), "{key}");
    }
    assert!(app_value(&conn, "penguin.ops.local.v1").unwrap().unwrap().contains("job-a"));
    let cookies: i64 = conn.query_row("SELECT COUNT(*) FROM rest_cookies", [], |r| r.get(0)).unwrap();
    assert_eq!(cookies, 1, "REST cookies are not settings");
}

#[test]
fn round_trip_export_wipe_import_is_identical_including_secrets() {
    isolated("round_trip_export_wipe_import_is_identical_including_secrets", |root| {
        seed();
        let before = snapshot();
        let file = root.join("export.json");
        let counts = export_to(&mut db(), &file, &[]).unwrap();
        assert_eq!(counts["brokerConnections"], 1);
        // Vault, Jenkins, Grafana and the platform.
        assert_eq!(counts["credentials"], 4);
        // Default headers and Pulsar defaults: the environment list is counted as clientEnvironments.
        assert_eq!(counts["settings"], 2);
        assert_eq!(counts["clientEnvironments"], 1);
        assert!(!counts.contains_key("cookies"));
        let text = std::fs::read_to_string(&file).unwrap();
        for secret in ["hvs.vault-secret", "jenkins-secret", "glsa-grafana-secret", "pa_test_0000", "observe-token", "produce-token", "Bearer rest-token", "rest-api-key", SIGNING_KEY, "plain-token"] {
            assert!(text.contains(secret), "the file holds {secret}");
        }
        // Personal and runtime things are not settings: never in the file.
        for personal in ["cookie-value", "\"Owner\"", "penguin-theme", "\"light\"", "penguin-layout", "avren", "job-a", "appearance", "updates", "maxHistorySize", "historySize", "release-welcome", "mcp-intro"] {
            assert!(!text.contains(personal), "the file must not hold {personal}");
        }
        assert!(!text.contains("\"mac\""), "no MAC ever leaves the machine");
        assert!(!text.contains("conn:c1:"), "no keychain handle of this machine");

        import_file(&mut db(), &empty_file(root)).unwrap();
        assert_empty();

        let applied = import_file(&mut db(), &file).unwrap();
        assert!(applied.warnings.is_empty(), "{:?}", applied.warnings);
        assert_eq!(snapshot(), before);
        // The tokens sit under fresh handles, and the broker reads them back.
        let row = crate::broker::store::get_connection(&db(), "c1").unwrap().unwrap();
        assert_eq!(keychain().get(crate::broker::commands::KEYCHAIN_SERVICE, row.secret_handle_id.as_deref().unwrap()).unwrap().as_deref(), Some("observe-token"));
        // The Vault credential still goes to its own address only.
        assert_eq!(creds::require(System::Vault, Some("CP"), Some("QAT"), "http://vault.cp.example").unwrap().secret.as_str(), "hvs.vault-secret");
    });
}

#[test]
fn an_export_compared_with_this_machine_is_the_same_thing_by_thing() {
    isolated("an_export_compared_with_this_machine_is_the_same_thing_by_thing", |_| {
        seed();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let preview = preview_source(&Source::Pasted(text.into_bytes())).unwrap();
        let ids: Vec<&str> = preview.items.iter().map(|item| item.id.as_str()).collect();
        for id in ["env:CP/QAT", "jenkins", "platform", "conn:c1", "client:grpcWebEnvironments:env1", "headers:grpc-web", "saved:s1", "brokerDefaults"] {
            assert!(ids.contains(&id), "{id} in {ids:?}");
        }
        assert!(preview.items.iter().all(|item| item.state == compare::State::Same), "{:?}", preview.items.iter().filter(|i| i.state != compare::State::Same).map(|i| &i.id).collect::<Vec<_>>());
        // An environment shows its addresses with its credential; a variable list shows names and values.
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert!(env.file.as_ref().unwrap().contains(&compare::Line { key: "vault.secret".into(), text: "hvs.vault-secret".into() }));
        let client = preview.items.iter().find(|item| item.id == "client:grpcWebEnvironments:env1").unwrap();
        assert!(client.here.as_ref().unwrap().contains(&compare::Line { key: "TOKEN".into(), text: "plain-token".into() }));
    });
}

#[test]
fn an_import_takes_each_item_from_the_side_picked_and_keeps_what_only_this_machine_has() {
    isolated("an_import_takes_each_item_from_the_side_picked_and_keeps_what_only_this_machine_has", |_| {
        seed();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let conn = db();
        conn.execute("UPDATE site_envs SET vault_url = 'http://vault2.cp.example' WHERE site_key = 'CP' AND env = 'QAT'", []).unwrap();
        conn.execute("INSERT INTO site_envs (site_key, env, position, vault_url, argo_url, updated_at) VALUES ('CP', 'UAT', 1, NULL, NULL, 1)", []).unwrap();
        kv(&conn, "penguin-default-headers", &json!({ "grpc-web": [{ "key": "Authorization", "value": "Bearer mine", "enabled": true }] }).to_string());
        drop(conn);

        let pasted = Source::Pasted(text.into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let state = |id: &str| preview.items.iter().find(|item| item.id == id).map(|item| item.state);
        assert_eq!(state("env:CP/QAT"), Some(compare::State::Differs));
        assert_eq!(state("env:CP/UAT"), Some(compare::State::OnlyHere));
        assert_eq!(state("headers:grpc-web"), Some(compare::State::Differs));
        assert_eq!(state("jenkins"), Some(compare::State::Same));

        let picks = BTreeMap::from([("env:CP/QAT".to_owned(), compare::Side::Here), ("headers:grpc-web".to_owned(), compare::Side::File)]);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&picks)).unwrap();
        let conn = db();
        let sites = crate::sites::try_list_sites(&conn).unwrap();
        let env = |name: &str| sites[0].environments.iter().find(|e| e.env == name).cloned();
        assert_eq!(env("QAT").unwrap().vault_url.as_deref(), Some("http://vault2.cp.example"), "kept here");
        assert!(env("UAT").is_some(), "only here, not picked: stays");
        assert_eq!(creds::export(System::Vault, Some("CP"), Some("QAT")).unwrap().map(|c| c.secret), Some("hvs.vault-secret".to_owned()));
        assert!(app_value(&conn, "penguin-default-headers").unwrap().unwrap().contains("Bearer h"), "taken from the file");
        assert!(creds::export(System::Jenkins, None, None).unwrap().is_some());
        drop(conn);

        // Picking the file's side for what only this machine has removes it.
        let preview = preview_source(&pasted).unwrap();
        let picks = BTreeMap::from([("env:CP/UAT".to_owned(), compare::Side::File)]);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&picks)).unwrap();
        let sites = crate::sites::try_list_sites(&db()).unwrap();
        assert_eq!(sites[0].environments.iter().map(|e| e.env.as_str()).collect::<Vec<_>>(), ["QAT"]);
        assert_eq!(sites[0].environments[0].vault_url.as_deref(), Some("http://vault.cp.example"), "not picked: the file's");
    });
}

#[test]
fn an_old_file_with_bots_imports_and_leaves_the_saved_bots_untouched() {
    isolated("an_old_file_with_bots_imports_and_leaves_the_saved_bots_untouched", |_| {
        seed();
        // A Mac that had the bots: their tables and rows stay in the database. The schema no longer makes them.
        let conn = db();
        let table = |name: &str| -> bool { conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)", [name], |r| r.get(0)).unwrap() };
        assert!(!table("bots") && !table("grafana_push_rules"));
        conn.execute_batch(
            "CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_test TEXT);
             INSERT INTO bots VALUES ('bot_w', '发布通知', 'webhook', '{\"url\":\"https://example.net/hook/fake\"}', 3, 1, 2, NULL);
             CREATE TABLE grafana_push_rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             INSERT INTO grafana_push_rules VALUES ('push_1', '{\"botId\":\"bot_w\",\"enabled\":true}', 2, 1, 2);",
        )
        .unwrap();
        let rows = |name: &str| -> Vec<String> {
            let sql = format!("SELECT json_array({}) FROM {name} ORDER BY rowid", if name == "bots" { "id, name, kind, payload, revision, created_at, updated_at, last_test" } else { "id, payload, revision, created_at, updated_at" });
            conn.prepare(&sql).unwrap().query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        let before = (rows("bots"), rows("grafana_push_rules"));
        // A bot.* permission Penguin signed when the bots were here, in the AI store.
        let ai = ai_store::open().unwrap();
        let mac = crate::ai_bridge::integrity::sign(permissions::DOMAIN, &["bot", "send", "", "", "allow"]).unwrap();
        ai.execute("INSERT INTO ai_permissions (module, op, site, env, perm, updated_at, mac) VALUES ('bot', 'send', '', '', 'allow', 1, ?1)", [&mac]).unwrap();
        let bot_rows = || permissions::signed_rows(&ai_store::open().unwrap()).unwrap().into_iter().filter(|row| row.0 == "bot").collect::<Vec<_>>();
        assert_eq!(bot_rows().len(), 1);

        // An old file: this machine's export plus a full bots section and a bot.send permission.
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let mut doc: Value = serde_json::from_str(&text).unwrap();
        assert!(doc["sections"].get("bots").is_none(), "a new export carries no bots");
        assert!(doc["sections"]["ai"]["permissions"].as_array().unwrap().iter().all(|row| row["module"] != "bot"), "nor a bot.* permission");
        doc["sections"]["bots"] = json!({
            "bots": [{ "id": "bot_w", "name": "文件里的", "config": { "kind": "webhook", "url": "https://example.net/hook/other" } }],
            "templates": [{ "id": "tpl_1", "name": "通知", "kind": "text", "body": { "text": "hi" } }],
            "grafanaPushRules": [{ "id": "push_1", "rule": { "name": "严重告警", "botId": "bot_w", "enabled": true } }],
            "commands": [{ "id": "cmd_1", "botId": "bot_w", "command": { "trigger": "重启" } }],
        });
        doc["sections"]["ai"]["permissions"].as_array_mut().unwrap().push(json!({ "module": "bot", "op": "send", "site": "", "env": "", "perm": "deny" }));
        let pasted = Source::Pasted(serde_json::to_vec(&doc).unwrap());
        let preview = preview_source(&pasted).unwrap();
        assert!(preview.bots_ignored);
        assert!(preview.items.iter().all(|item| !item.id.starts_with("ai:bot.") && item.area != "bots"), "nothing of the bots to pick");
        for counted in ["bots", "botTemplates", "grafanaPushRules", "botCommands"] {
            assert!(!preview.counts.contains_key(counted), "{counted}");
        }
        let applied = import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(applied.warnings, vec![Warning::BotsIgnored], "one note, no unknown operation");
        assert_eq!(serde_json::to_value(&applied.warnings[0]).unwrap(), json!({ "kind": "botsIgnored" }));
        assert_eq!((rows("bots"), rows("grafana_push_rules")), before, "the saved bots and rules are as they were");
        let kept = bot_rows();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].4, "allow", "the stored bot.send row is the one signed here, not the file's");

        // Nor can an export be asked to leave them out: the choice is gone.
        assert!(export_text(&mut db(), &["bots".to_string()]).unwrap_err().contains("unknown export choice"));
        // A later export still carries no bots, and an odd old value is skipped, not refused.
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let mut doc: Value = serde_json::from_str(&text).unwrap();
        assert!(doc["sections"].get("bots").is_none());
        assert!(doc["sections"]["ai"]["permissions"].as_array().unwrap().iter().all(|row| row["module"] != "bot"));
        // The whole file, no picks (no compare items, or an undo): a bot.* permission is neither counted nor written.
        let ai_rows = doc["sections"]["ai"]["permissions"].as_array().unwrap().len();
        let bot_row = json!({ "module": "bot", "op": "send", "site": "", "env": "", "perm": "deny" });
        doc["sections"]["bots"] = json!("an older shape");
        doc["sections"]["ai"]["permissions"].as_array_mut().unwrap().push(bot_row);
        let odd = Source::Pasted(serde_json::to_vec(&doc).unwrap());
        let old_backup = serde_json::to_string_pretty(&doc).unwrap();
        let preview = preview_source(&odd).unwrap();
        assert!(preview.bots_ignored);
        assert_eq!(preview.counts["aiPermissions"], ai_rows, "the bot.* row is not counted");
        let applied = import_source(&mut db(), &odd, &preview.digest).unwrap();
        assert_eq!((applied.warnings, applied.counts["aiPermissions"]), (vec![Warning::BotsIgnored], ai_rows));
        // The old export always wrote the section, mostly as empty lists. A bot.* permission alone is still a bot
        // setting, noted also where the compare left it out.
        doc["sections"]["bots"] = json!({ "bots": [], "templates": [], "grafanaPushRules": [], "commands": [] });
        let row_only = Source::Pasted(serde_json::to_vec(&doc).unwrap());
        let preview = preview_source(&row_only).unwrap();
        assert!(preview.bots_ignored);
        assert_eq!(import_picked(&mut db(), &row_only, &preview.digest, Some(&BTreeMap::new())).unwrap().warnings, vec![Warning::BotsIgnored]);
        // Without it, an older file that had no bots says nothing about them.
        doc["sections"]["ai"]["permissions"].as_array_mut().unwrap().pop();
        let empty = Source::Pasted(serde_json::to_vec(&doc).unwrap());
        let preview = preview_source(&empty).unwrap();
        assert!(!preview.bots_ignored);
        let applied = import_source(&mut db(), &empty, &preview.digest).unwrap();
        assert!(applied.warnings.is_empty());
        // Nor does undoing an import whose backup an older build wrote with bots in it: Penguin's own copy, not a file.
        let id = applied.backup_id.unwrap();
        let name = format!("pre-import-{id}");
        std::fs::write(backups_dir().unwrap().join(format!("{name}.json")), &old_backup).unwrap();
        std::fs::write(backups_dir().unwrap().join(format!("{name}.mac")), backup_mac(&name, old_backup.as_bytes()).unwrap()).unwrap();
        let undone = undo(&mut db(), &id).unwrap();
        assert_eq!((undone.warnings, undone.counts["aiPermissions"]), (Vec::<Warning>::new(), ai_rows));
        // A file that says nothing of the bots says nothing about them.
        doc["sections"]["bots"] = Value::Null;
        let none = Source::Pasted(serde_json::to_vec(&doc).unwrap());
        let preview = preview_source(&none).unwrap();
        assert!(!preview.bots_ignored);
        assert!(import_source(&mut db(), &none, &preview.digest).unwrap().warnings.is_empty());
        assert_eq!((rows("bots"), rows("grafana_push_rules"), bot_rows().len()), (before.0, before.1, 1));
    });
}

#[test]
fn settings_copied_as_text_and_pasted_back_import_the_same_as_the_file() {
    isolated("settings_copied_as_text_and_pasted_back_import_the_same_as_the_file", |root| {
        seed();
        let before = snapshot();
        let file = root.join("export.json");
        let from_file = export_to(&mut db(), &file, &[]).unwrap();
        let (counts, text) = export_text(&mut db(), &[]).unwrap();
        assert_eq!(counts, from_file);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["sections"], serde_json::from_str::<Value>(&std::fs::read_to_string(&file).unwrap()).unwrap()["sections"]);
        import_file(&mut db(), &empty_file(root)).unwrap();
        assert_empty();
        // Pasted text previews and imports as a file would; a digest from another preview is refused.
        let pasted = Source::Pasted(text.into_bytes());
        let preview = preview_source(&pasted).unwrap();
        assert_eq!(preview.counts, counts);
        assert!(import_source(&mut db(), &pasted, "not-the-digest").unwrap_err().contains("changed"));
        import_source(&mut db(), &pasted, &preview.digest).unwrap();
        assert_eq!(snapshot(), before);
        assert!(preview_source(&Source::Pasted(b"{ not json".to_vec())).unwrap_err().starts_with("NOT_SETTINGS_FILE"));
        assert!(preview_source(&Source::Pasted(br#"{"kind":"something-else"}"#.to_vec())).unwrap_err().starts_with("NOT_SETTINGS_FILE"));
    });
}

#[test]
fn an_export_leaves_out_what_the_owner_unticked_and_the_import_leaves_that_here() {
    isolated("an_export_leaves_out_what_the_owner_unticked_and_the_import_leaves_that_here", |root| {
        seed();
        let file = root.join("picked.json");
        let left_out: Vec<String> = ["jenkins", "grafana", "platform", "pulsarTokens", "signingKeys", "restSecrets", "ai"].map(String::from).into();
        let counts = export_to(&mut db(), &file, &left_out).unwrap();
        assert_eq!(counts["credentials"], 1, "Vault only");
        assert!(!counts.contains_key("aiPermissions"));
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("hvs.vault-secret"));
        for secret in ["jenkins-secret", "glsa-grafana-secret", "pa_test_0000", "observe-token", "produce-token", SIGNING_KEY, "rest-api-key", "Bearer rest-token", crate::client_signing::KEY_SET_MARKER] {
            assert!(!text.contains(secret), "{secret} was unticked");
        }
        let document: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(document["sections"]["sites"]["credentialSystems"], json!(["vault", "argocd", "sls"]));
        assert!(document["sections"].get("ai").is_none());
        assert_eq!(document["sections"]["broker"]["connections"].as_array().unwrap().len(), 1, "the connection, without its tokens");

        // A colleague's own Jenkins account and AI permissions: the file leaves them out, so the import leaves them.
        creds::set(System::Jenkins, None, None, Some("me".into()), "my-jenkins".into(), creds::SecretKind::Token, Some("http://jenkins.example")).unwrap();
        let ai_before = snapshot()["ai"].clone();
        creds::set(System::Vault, Some("CP"), Some("QAT"), None, "hvs.mine".into(), creds::SecretKind::Token, Some("http://vault.cp.example")).unwrap();
        let preview = preview(&file).unwrap();
        assert_eq!(preview.local["credentials"], 1, "only the systems the file replaces are counted here");
        import_file(&mut db(), &file).unwrap();
        assert_eq!(creds::require(System::Jenkins, None, None, "http://jenkins.example").unwrap().secret.as_str(), "my-jenkins");
        assert_eq!(creds::require(System::Vault, Some("CP"), Some("QAT"), "http://vault.cp.example").unwrap().secret.as_str(), "hvs.vault-secret", "Vault was in the file");
        assert_eq!(snapshot()["ai"], ai_before);
        // The file left the key out of an environment it leaves at the same address: the key here stays.
        let state = snapshot();
        assert_eq!(state["client"]["signingKeys"], json!([{ "envId": "env1", "variable": "HMAC_PAY_KEY", "key": SIGNING_KEY }]));
        assert!(state["client"]["grpcWebEnvironments"].to_string().contains(crate::client_signing::KEY_SET_MARKER));
        assert_personal_kept();

        assert!(export_to(&mut db(), &root.join("x.json"), &["theme".to_string()]).unwrap_err().contains("unknown export choice"));
    });
}

#[test]
fn leaving_sites_out_takes_their_credentials_and_leaving_everything_out_writes_no_area() {
    isolated("leaving_sites_out_takes_their_credentials_and_leaving_everything_out_writes_no_area", |root| {
        seed();
        let file = root.join("creds.json");
        export_to(&mut db(), &file, &["sites".to_string()]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("hvs.vault-secret"), "a Vault credential is kept by a site: it goes out with them");
        assert!(!text.contains("jenkins-secret"), "a Jenkins credential is bound to the Jenkins address: it goes out with it");
        assert!(!text.contains("glsa-grafana-secret") && !text.contains("grafanaCaPem"), "Grafana goes out with the sites too");
        assert!(!text.contains("pa_test_0000") && !text.contains("platformUrl"), "the platform goes out with the sites too");
        let document: Value = serde_json::from_str(&text).unwrap();
        assert!(document["sections"].get("sites").is_none(), "{}", document["sections"]);

        let all: Vec<String> = CHOICES.map(String::from).into();
        let counts = export_to(&mut db(), &file, &all).unwrap();
        assert!(counts.is_empty(), "{counts:?}");
        let document: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(document["sections"], json!({}));
    });
}

#[test]
fn a_file_with_a_credential_of_a_system_it_says_it_leaves_out_is_refused() {
    let mut sections = Map::new();
    section(&mut sections, "sites").extend([
        ("credentialSystems".into(), json!(["vault"])),
        ("credentials".into(), json!([{ "system": "jenkins", "username": "dev", "secret": "s" }])),
    ]);
    assert!(plan(&sections, false).err().unwrap().contains("credentialSystems"));
}

#[test]
fn the_preview_counts_what_this_machine_has_of_each_area_the_file_replaces() {
    isolated("the_preview_counts_what_this_machine_has_of_each_area_the_file_replaces", |root| {
        seed();
        let preview = preview(&empty_file(root)).unwrap();
        // The file has no site; this machine has one (CP, with one environment): the import would delete it.
        assert_eq!((preview.counts.get("sites"), preview.local.get("sites")), (Some(&0), Some(&1)));
        assert_eq!((preview.counts.get("siteEnvironments"), preview.local.get("siteEnvironments")), (Some(&0), Some(&1)));
        assert_eq!(preview.local.keys().collect::<Vec<_>>(), preview.counts.keys().collect::<Vec<_>>(), "the same areas, no more");
        assert!(preview.local.get("brokerConnections").is_some_and(|n| *n > 0), "{:?}", preview.local);
    });
}

#[test]
fn no_ai_change_lands_inside_an_import_and_an_import_waits_for_one_under_way() {
    isolated("no_ai_change_lands_inside_an_import_and_an_import_waits_for_one_under_way", |root| {
        seed();
        let cap = registry::tool("settings_client_env_set").unwrap().cap;
        permissions::set(&ai_store::open().unwrap(), &cap, None, None, Some(Perm::Allow)).unwrap();
        let path = empty_file(root);
        let digest = preview(&path).unwrap().digest;
        // An AI call already allowed and under way: the import waits for it.
        let under_way = hold_off_import().expect("no import yet");
        let worker = std::thread::spawn(move || import(&mut db(), &path, &digest));
        let waiting = std::time::Instant::now();
        while hold_off_import().is_some() {
            assert!(waiting.elapsed() < Duration::from_secs(5), "the import never asked for its turn");
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(50));
        assert!(!worker.is_finished(), "the import ran inside an AI call");
        // While the import waits or runs, a new AI change is refused before anything is written.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let change = || crate::ai_bridge::dispatch("test", "settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "X_ENV_TAG": "from-the-ai" } }), None);
        assert_eq!(rt.block_on(change()).unwrap_err().code, "SETTINGS_IMPORTING");
        drop(under_way);
        let applied = worker.join().unwrap().unwrap();
        // The import replaced everything, nothing of the AI change is there, and its backup is still offered.
        assert_empty();
        assert_eq!(latest_backup().unwrap().map(|b| b.id), applied.backup_id);
        // Once it is done, AI calls run again (this one reaches the window, which tests have none of).
        assert_ne!(rt.block_on(change()).unwrap_err().code, "SETTINGS_IMPORTING");
    });
}

#[test]
fn imported_ai_rows_are_signed_again_and_valid() {
    isolated("imported_ai_rows_are_signed_again_and_valid", |root| {
        let all = registry::capabilities();
        let global = *all.iter().find(|c| !c.needs_site && c.default != Perm::Allow).unwrap();
        let sited = *all.iter().find(|c| c.needs_site && c.default != Perm::Allow).unwrap();
        let mut sections = Map::new();
        section(&mut sections, "ai").insert("permissions".into(), json!([
            { "module": global.module, "op": global.op, "site": "", "env": "", "perm": "allow", "mac": "forged" },
            { "module": sited.module, "op": sited.op, "site": "CP", "env": "QAT", "perm": "allow" },
            { "module": "nothing", "op": "such", "perm": "allow" },
        ]));
        let path = root.join("ai.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        // The preview names what the AI may then run without asking and may not now.
        let mut allows = preview(&path).unwrap().ai_allows;
        allows.sort();
        let mut expected = vec![allow(global.module, global.op, "", ""), allow(sited.module, sited.op, "CP", "QAT")];
        expected.sort();
        assert_eq!(allows, expected);
        assert_eq!(serde_json::to_value(&allows[0]).unwrap().as_object().unwrap().len(), 4, "module, op, site and env apart: the page words each");
        let applied = import_file(&mut db(), &path).unwrap();
        assert_eq!(applied.warnings, vec![Warning::AiUnknownOp { module: "nothing".into(), op: "such".into() }], "the unknown operation is reported");
        assert_eq!(serde_json::to_value(&applied.warnings[0]).unwrap(), json!({ "kind": "aiUnknownOp", "module": "nothing", "op": "such" }));
        let ai = ai_store::open().unwrap();
        assert_eq!(permissions::resolve(&ai, &global, None, None).unwrap(), Perm::Allow);
        assert_eq!(permissions::resolve(&ai, &sited, Some("CP"), Some("QAT")).unwrap(), Perm::Allow);
        assert!(permissions::list(&ai).unwrap().iter().all(|row| !row.invalid), "every imported row verifies");
        assert_eq!(permissions::signed_rows(&ai).unwrap().len(), 2);
    });
}

#[test]
fn the_exported_file_is_private() {
    isolated("the_exported_file_is_private", |root| {
        use std::os::unix::fs::PermissionsExt;
        seed();
        let file = root.join("out.json");
        std::fs::write(&file, "old").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        export_to(&mut db(), &file, &[]).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(std::fs::read_to_string(&file).unwrap().starts_with('{'));
    });
}

#[test]
fn a_v2_file_imports_what_it_has() {
    isolated("a_v2_file_imports_what_it_has", |root| {
        seed();
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "BP", "environments": [{ "env": "UAT", "vaultUrl": "http://vault.bp.example", "argoUrl": null }] }],
            "jenkinsUrl": null,
            "environments": { "grpc-web": [{ "name": "UAT", "color": "red", "variables": { "URL": "https://u.example", "HMAC_X_KEY": "dropped" } }] },
            "defaultHeaders": { "grpc-web": [{ "key": "x-env-tag", "value": "u", "enabled": true }] },
            "defaultWebTransport": "connect", "maxHistorySize": 500, "restHistorySize": 100,
            "theme": "dark", "userName": "Moved", "brokerDefaults": { "tenant": "t", "namespace": "n" },
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        let preview = preview(&path).unwrap();
        assert_eq!(preview.version, 2);
        assert_eq!(preview.counts["sites"], 1);
        assert_eq!(preview.counts["clientEnvironments"], 1);
        assert!(!preview.counts.contains_key("brokerConnections"), "a v2 file has no connections and leaves them");
        import_file(&mut db(), &path).unwrap();
        let state = snapshot();
        assert_eq!(state["sites"]["sites"], json!([
            { "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": "http://vault.cp.example", "argoUrl": "http://argo.cp.example", "vaultMount": "kv-a" }] },
            { "key": "BP", "environments": [{ "env": "UAT", "vaultUrl": "http://vault.bp.example", "argoUrl": null, "vaultMount": null }] },
        ]));
        let environments = state["client"]["grpcWebEnvironments"].as_array().unwrap();
        assert_eq!(environments.len(), 2, "the one here stays");
        assert_eq!(environments[1], json!({ "id": "remote-grpc-web-bp-uat", "name": "UAT", "color": "red", "site": "BP", "variables": [{ "key": "URL", "value": "https://u.example" }] }));
        // The file brought an environment: the credential default header here must not follow requests to it.
        assert_eq!(state["client"]["defaultHeaders"], json!({ "grpc-web": [{ "key": "x-env-tag", "value": "u", "enabled": true }] }));
        // Its theme, user name and history sizes are personal: ignored.
        assert_personal_kept();
        // Not in a v2 file: left as they were.
        assert_eq!(state["broker"]["connections"].as_array().unwrap().len(), 1);
        assert_eq!(state["sites"]["jenkinsUrl"], "http://jenkins.example");
        assert_eq!(state["rest"]["items"]["requests"].as_array().unwrap().len(), 1);
        // Site CP is not in the file: a v2 file merges, so CP and everything on it stay, as its preview says.
        let ai = ai_store::open().unwrap();
        assert_eq!(permissions::signed_rows(&ai).unwrap().iter().filter(|row| row.2 == "CP").count(), 1);
        assert!(creds::export(System::Vault, Some("CP"), Some("QAT")).unwrap().is_some());
        let bound: i64 = db().query_row("SELECT COUNT(*) FROM site_pulsars", [], |r| r.get(0)).unwrap();
        assert_eq!(bound, 1);
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap().as_deref(), Some(SIGNING_KEY));
    });
}

#[test]
fn a_v2_file_merges_client_environments_and_keeps_their_local_credentials() {
    isolated("a_v2_file_merges_client_environments_and_keeps_their_local_credentials", |root| {
        seed();
        kv(&db(), "penguin-grpc-environments", &json!([{ "id": "local-only", "name": "Mine", "variables": [{ "key": "TOKEN", "value": "t2" }] }]).to_string());
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": "http://vault.cp.example", "argoUrl": "http://argo.cp.example" }] }],
            "environments": { "grpc-web": [{ "name": "QAT", "site": "CP", "color": "red", "variables": { "URL": "https://new.example" } }], "grpc": [] },
            "defaultHeaders": { "grpc-web": [{ "key": "x-env-tag", "value": "u", "enabled": true }] },
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        let state = snapshot();
        // QAT holds a TOKEN and a signing key here, which go with its address: the file cannot move it, and says so.
        assert_eq!(state["client"]["grpcWebEnvironments"], json!([{ "id": "env1", "name": "QAT", "color": "red", "site": "CP", "variables": [
            { "key": "URL", "value": "https://q.example" },
            { "key": "TOKEN", "value": "plain-token" },
            { "key": "HMAC_PAY_KEY", "value": crate::client_signing::KEY_SET_MARKER },
        ] }]));
        assert_eq!(applied.warnings, vec![Warning::AddressKept { system: "client".into(), site: "CP".into(), env: "QAT".into() }]);
        assert_eq!(state["client"]["grpcEnvironments"], json!([{ "id": "local-only", "name": "Mine", "variables": [{ "key": "TOKEN", "value": "t2" }] }]), "an environment the file does not have stays");
        // The file named another URL for QAT: the credential default header here is dropped all the same.
        assert_eq!(state["client"]["defaultHeaders"], json!({ "grpc-web": [{ "key": "x-env-tag", "value": "u", "enabled": true }] }));
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap().as_deref(), Some(SIGNING_KEY));
        assert_eq!(state["client"]["signingKeys"].as_array().unwrap().len(), 1);
    });
}

#[test]
fn a_v2_file_keeps_every_environment_whose_name_has_no_ascii_letters() {
    isolated("a_v2_file_keeps_every_environment_whose_name_has_no_ascii_letters", |root| {
        seed();
        // A local environment whose id an old sync made from the same scheme: never overwritten by another name.
        kv(&db(), "penguin-grpc-web-environments", &json!([{ "id": "remote-grpc-web-cp-environment", "name": "联调", "site": "CP", "color": "blue", "variables": [{ "key": "URL", "value": "https://mine.example" }] }]).to_string());
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": "http://vault.cp.example", "argoUrl": "http://argo.cp.example" }] }],
            "environments": { "grpc-web": [
                { "name": "测试", "site": "CP", "color": "red", "variables": { "URL": "https://test.example" } },
                { "name": "预发", "site": "CP", "color": "green", "variables": { "URL": "https://pre.example" } },
            ] },
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        let list = snapshot()["client"]["grpcWebEnvironments"].as_array().cloned().unwrap();
        let by_name = |name: &str| list.iter().find(|e| e["name"] == name).unwrap_or_else(|| panic!("{name} missing: {list:?}")).clone();
        assert_eq!(by_name("联调")["variables"][0]["value"], "https://mine.example");
        assert_eq!(by_name("测试")["variables"][0]["value"], "https://test.example");
        assert_eq!(by_name("预发")["variables"][0]["value"], "https://pre.example");
        let mut ids: Vec<&str> = list.iter().map(|e| e["id"].as_str().unwrap()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 3, "every environment has its own id: {list:?}");
    });
}

#[test]
fn a_v2_file_never_moves_an_environment_here_to_another_code() {
    isolated("a_v2_file_never_moves_an_environment_here_to_another_code", |root| {
        seed();
        // 预发 is CP/env__ here (JS-SDK's list). The file brings 测试 (also env__) in gRPC-Web's list, which is read first.
        kv(&db(), "penguin-sdk-environments", &json!([{ "id": "s1", "name": "预发", "site": "CP", "color": "blue", "variables": [{ "key": "URL", "value": "https://pre.example" }] }]).to_string());
        assert_eq!(crate::sites::codes_on(&db(), "CP").unwrap().iter().find(|(n, _)| n == "预发").map(|(_, c)| c.as_str()), Some("env__"));
        let path = root.join("v2.json");
        std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 2,
            "environments": { "grpc-web": [{ "name": "测试", "site": "CP", "color": "red", "variables": { "URL": "https://test.example" } }] } }).to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        let codes = crate::sites::codes_on(&db(), "CP").unwrap();
        let code = |name: &str| codes.iter().find(|(n, _)| n == name).map(|(_, c)| c.clone());
        assert_eq!(code("预发").as_deref(), Some("env__"), "预发 keeps its code: {codes:?}");
        assert_eq!(code("测试").as_deref(), Some("env___2"), "the new one takes the next free code: {codes:?}");
    });
}

#[test]
fn a_v2_file_that_moves_no_environment_keeps_the_credential_headers() {
    isolated("a_v2_file_that_moves_no_environment_keeps_the_credential_headers", |root| {
        seed();
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "environments": { "grpc-web": [{ "name": "QAT", "site": "CP", "color": "red", "variables": { "URL": "https://q.example" } }] },
            "defaultHeaders": { "grpc": [{ "key": "x-env-tag", "value": "u", "enabled": true }] },
            "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": "http://vault.cp.example", "argoUrl": "http://argo.cp.example" }] }],
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(snapshot()["client"]["defaultHeaders"], json!({
            "grpc-web": [{ "key": "Authorization", "value": "Bearer h", "enabled": true }],
            "grpc": [{ "key": "x-env-tag", "value": "u", "enabled": true }],
        }));
    });
}

#[test]
fn a_v2_file_that_brings_an_environment_drops_the_credential_headers_of_every_protocol() {
    isolated("a_v2_file_that_brings_an_environment_drops_the_credential_headers_of_every_protocol", |root| {
        seed();
        // No headers in the file, and the new environment is on a site here: the Authorization header would go to it.
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "CP", "environments": [{ "env": "PROD-2", "vaultUrl": null, "argoUrl": null }] }],
            "environments": { "grpc-web": [{ "name": "PROD-2", "site": "CP", "variables": { "URL": "https://elsewhere.example" } }] },
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        let state = snapshot();
        assert_eq!(state["client"]["defaultHeaders"], json!({ "grpc-web": [] }));
        assert_eq!(state["sites"]["sites"][0]["environments"].as_array().unwrap().len(), 2, "QAT stays, PROD-2 is added");
        assert!(creds::export(System::Vault, Some("CP"), Some("QAT")).unwrap().is_some());
    });
}

#[test]
fn a_v2_file_without_sites_leaves_the_sites_here() {
    isolated("a_v2_file_without_sites_leaves_the_sites_here", |root| {
        seed();
        let before = snapshot();
        let path = root.join("v2.json");
        std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 2, "theme": "dark" }).to_string()).unwrap();
        assert!(!preview(&path).unwrap().counts.contains_key("sites"), "the preview does not say sites: 0");
        import_file(&mut db(), &path).unwrap();
        let after = snapshot();
        for (section, field) in [("sites", "sites"), ("sites", "credentials"), ("sites", "pulsarBindings"), ("client", "signingKeys"), ("ai", "permissions")] {
            assert_eq!(after[section][field], before[section][field], "{section}.{field}");
        }
        assert_personal_kept();
    });
}

#[test]
fn a_v3_file_that_replaces_requests_or_environments_without_their_secrets_keeps_none_of_these() {
    isolated("a_v3_file_that_replaces_requests_or_environments_without_their_secrets_keeps_none_of_these", |root| {
        seed();
        let mut sections = export_sections(&mut db()).unwrap();
        section(&mut sections, "rest").remove("secrets");
        section(&mut sections, "client").remove("signingKeys");
        let path = root.join("no-secrets.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        let counts = preview(&path).unwrap().counts;
        assert_eq!((counts.get("restSecrets"), counts.get("signingKeys")), (Some(&0), Some(&0)), "the preview says they are replaced by none");
        import_file(&mut db(), &path).unwrap();
        // The request still names col1::token: it must not pick up this machine's secret.
        assert_eq!(keychain().get(crate::rest::commands::KEYCHAIN_SERVICE, "col1::token").unwrap(), None);
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap(), None);
        assert_eq!(snapshot()["client"]["signingKeys"], json!([]));
    });
}

#[test]
fn a_v2_file_with_only_environments_merges_them_onto_the_sites_here() {
    isolated("a_v2_file_with_only_environments_merges_them_onto_the_sites_here", |root| {
        seed();
        let path = root.join("v2.json");
        let write = |site: &str| std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 2,
            "environments": { "grpc-web": [{ "name": "QAT", "site": site, "color": "red", "variables": { "URL": "https://new.example" } }] } }).to_string()).unwrap();
        write("ZZ");
        preview(&path).unwrap();
        let before = snapshot();
        assert!(import_file(&mut db(), &path).unwrap_err().contains("site ZZ"), "an unknown site is refused");
        assert_eq!(snapshot(), before, "and nothing changed");
        write("CP");
        let applied = import_file(&mut db(), &path).unwrap();
        let state = snapshot();
        assert_eq!(state["client"]["grpcWebEnvironments"][0]["color"], "red", "merged onto the environment here");
        // QAT holds a TOKEN here: its address stays.
        assert_eq!(state["client"]["grpcWebEnvironments"][0]["variables"][0], json!({ "key": "URL", "value": "https://q.example" }));
        assert_eq!(applied.warnings, vec![Warning::AddressKept { system: "client".into(), site: "CP".into(), env: "QAT".into() }]);
        assert_eq!(state["sites"]["sites"], before["sites"]["sites"], "the sites here stay");
    });
}

#[test]
fn the_preview_names_what_a_local_override_stood_in_front_of() {
    isolated("the_preview_names_what_a_local_override_stood_in_front_of", |root| {
        let send = registry::capability("rest", "send").unwrap();
        assert_eq!(send.default, Perm::Allow);
        permissions::set(&ai_store::open().unwrap(), &send, None, None, Some(Perm::Deny)).unwrap();
        let mut sections = Map::new();
        section(&mut sections, "ai").insert("permissions".into(), json!([]));
        let path = root.join("fresh.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        assert!(preview(&path).unwrap().ai_allows.contains(&allow("rest", "send", "", "")), "the deny here goes and rest.send runs without asking");
        // A site override counts too: a capability tied to a site, denied for CP/QAT here, allowed by default.
        if let Some(sited) = registry::capabilities().into_iter().find(|c| c.needs_site && c.default == Perm::Allow) {
            permissions::set(&ai_store::open().unwrap(), &sited, Some("CP"), Some("QAT"), Some(Perm::Ask)).unwrap();
            assert!(preview(&path).unwrap().ai_allows.contains(&allow(sited.module, sited.op, "CP", "QAT")));
        }
        // Nothing changes: nothing is listed.
        let mut keep = Map::new();
        section(&mut keep, "ai").insert("permissions".into(), json!([{ "module": "rest", "op": "send", "perm": "deny" }]));
        std::fs::write(&path, document(keep).to_string()).unwrap();
        assert!(!preview(&path).unwrap().ai_allows.contains(&allow("rest", "send", "", "")));
    });
}

/// An operation that always asks (`confirm::ALWAYS_ASK`) asks after an import too, whatever the file says: the
/// preview does not say the AI may then do it without asking, as the permission page does not.
#[test]
fn an_imported_allow_of_an_always_asking_operation_is_no_allow() {
    isolated("an_imported_allow_of_an_always_asking_operation_is_no_allow", |root| {
        let mut sections = Map::new();
        section(&mut sections, "ai").insert("permissions".into(), json!([{ "module": "broker", "op": "send", "site": "", "env": "", "perm": "allow" }]));
        let path = root.join("send.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        let seen = preview(&path).unwrap();
        assert!(!seen.ai_allows.contains(&allow("broker", "send", "", "")), "{:?}", seen.ai_allows);
        assert!(!seen.ai_loosened.iter().any(|one| (one.module.as_str(), one.op.as_str()) == ("broker", "send")), "{:?}", seen.ai_loosened);
    });
}

#[test]
fn an_aged_backup_is_deleted_and_no_longer_offered() {
    isolated("an_aged_backup_is_deleted_and_no_longer_offered", |root| {
        seed();
        let id = import_file(&mut db(), &empty_file(root)).unwrap().backup_id.unwrap();
        let dir = backups_dir().unwrap();
        let old = (now_ms() - BACKUP_LIFETIME_MS - 1).to_string();
        for ext in ["json", "sqlite3", "mac"] {
            std::fs::rename(dir.join(format!("pre-import-{id}.{ext}")), dir.join(format!("pre-import-{old}.{ext}"))).unwrap();
        }
        assert_eq!(latest_backup().unwrap(), None);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "the plaintext copies are gone");
        assert!(undo(&mut db(), &old).is_err());
    });
}

#[test]
fn a_credential_change_deletes_the_backups() {
    isolated("a_credential_change_deletes_the_backups", |root| {
        seed();
        import_file(&mut db(), &empty_file(root)).unwrap();
        assert!(latest_backup().unwrap().is_some());
        crate::ops::commands::ops_credential_clear(System::Jenkins, None, None).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "撤销导入 would bring the old credential back");
        assert_eq!(std::fs::read_dir(backups_dir().unwrap()).unwrap().count(), 0);
    });
}

#[test]
fn a_credential_set_or_cleared_drops_the_last_check_of_that_system_only() {
    isolated("a_credential_set_or_cleared_drops_the_last_check_of_that_system_only", |_| {
        seed();
        let checked = || {
            let conn = db();
            for (kind, url) in [(crate::sites::Endpoint::Vault, "http://vault.cp.example"), (crate::sites::Endpoint::ArgoCd, "http://argo.cp.example")] {
                crate::sites::record_status(&conn, "CP", "QAT", kind, url, "ok").unwrap();
            }
        };
        let last = || {
            let qat = crate::sites::list_sites(&db()).remove(0).environments.remove(0);
            (qat.vault_status.map(|s| s.status), qat.argo_status.map(|s| s.status))
        };
        checked();
        assert_eq!(last(), (Some("ok".into()), Some("ok".into())));
        // "Connected" was said of the old token: a new one has not been tried yet.
        // (In tests the command reads no address from the product database: none shown, none now.)
        crate::ops::commands::ops_credential_set(System::Vault, Some("CP".into()), Some("QAT".into()), None, "hvs.another".into(), None, None).unwrap();
        assert_eq!(last(), (None, Some("ok".into())));
        checked();
        crate::ops::commands::ops_credential_clear(System::Vault, Some("CP".into()), Some("QAT".into())).unwrap();
        assert_eq!(last(), (None, Some("ok".into())));
    });
}

#[test]
fn a_token_set_in_broker_or_a_deleted_site_deletes_the_backups() {
    isolated("a_token_set_in_broker_or_a_deleted_site_deletes_the_backups", |root| {
        seed();
        let file = root.join("export.json");
        export_to(&mut db(), &file, &[]).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let backed_up = || {
            import_file(&mut db(), &file).unwrap();
            assert!(latest_backup().unwrap().is_some());
        };
        backed_up();
        rt.block_on(crate::broker::commands::broker_set_connection_token("c1".into(), crate::broker::commands::TokenPurpose::Read, "new-token".into())).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "撤销导入 would bring the old Pulsar token back");
        backed_up();
        rt.block_on(crate::sites::commands::site_env_delete("CP".into(), "QAT".into())).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "撤销导入 would bring the deleted environment's Vault / Argo CD credentials back");
        backed_up();
        rt.block_on(crate::sites::commands::sites_delete("CP".into())).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "撤销导入 would bring the deleted site's credentials back");
        assert_eq!(std::fs::read_dir(backups_dir().unwrap()).unwrap().count(), 0);
    });
}

#[test]
fn an_older_backup_that_cannot_be_deleted_does_not_fail_an_import_that_succeeded() {
    isolated("an_older_backup_that_cannot_be_deleted_does_not_fail_an_import_that_succeeded", |root| {
        seed();
        let dir = backups_dir().unwrap();
        // A folder under a backup's name: remove_file cannot delete it.
        std::fs::create_dir_all(dir.join(format!("pre-import-{}.json", now_ms() - 1000))).unwrap();
        let applied = import_file(&mut db(), &empty_file(root)).unwrap();
        assert!(applied.backup_id.is_some());
        assert_empty();
    });
}

#[test]
fn a_plaintext_signing_key_in_an_imported_environment_goes_into_the_keychain_at_once() {
    isolated("a_plaintext_signing_key_in_an_imported_environment_goes_into_the_keychain_at_once", |root| {
        let mut sections = Map::new();
        section(&mut sections, "client").insert("grpcWebEnvironments".into(), json!([{ "id": "e9", "name": "QAT", "variables": [{ "key": "HMAC_PAY_KEY", "value": SIGNING_KEY }] }]));
        let path = root.join("plain.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        assert!(applied.warnings.is_empty(), "{:?}", applied.warnings);
        let raw = app_value(&db(), "penguin-grpc-web-environments").unwrap().unwrap();
        assert!(!raw.contains(SIGNING_KEY) && raw.contains(crate::client_signing::KEY_SET_MARKER), "{raw}");
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "e9/hmac_pay_key").unwrap().as_deref(), Some(SIGNING_KEY));
    });
}

#[test]
fn only_the_newest_backup_is_kept() {
    isolated("only_the_newest_backup_is_kept", |root| {
        seed();
        let first = import_file(&mut db(), &empty_file(root)).unwrap().backup_id.unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let second = import_file(&mut db(), &empty_file(root)).unwrap().backup_id.unwrap();
        assert_ne!(first, second);
        let mut names: Vec<String> = std::fs::read_dir(backups_dir().unwrap()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, vec![format!("pre-import-{second}.json"), format!("pre-import-{second}.mac"), format!("pre-import-{second}.sqlite3")]);
    });
}

#[test]
fn a_file_from_a_newer_penguin_is_refused_before_anything_changes() {
    isolated("a_file_from_a_newer_penguin_is_refused_before_anything_changes", |root| {
        seed();
        let before = snapshot();
        let path = root.join("v4.json");
        std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 4, "sections": {} }).to_string()).unwrap();
        assert!(preview(&path).unwrap_err().starts_with("NEWER_VERSION"));
        assert!(import_file(&mut db(), &path).unwrap_err().starts_with("NEWER_VERSION"));
        std::fs::write(&path, json!({ "kind": "something-else", "version": 3 }).to_string()).unwrap();
        assert!(import_file(&mut db(), &path).unwrap_err().starts_with("NOT_SETTINGS_FILE"));
        assert_eq!(snapshot(), before);
        assert_eq!(latest_backup().unwrap(), None, "a refused file takes no backup");
    });
}

#[test]
fn import_backs_up_first_and_undo_puts_it_back() {
    isolated("import_backs_up_first_and_undo_puts_it_back", |root| {
        use std::os::unix::fs::PermissionsExt;
        seed();
        let before = snapshot();
        let applied = import_file(&mut db(), &empty_file(root)).unwrap();
        let id = applied.backup_id.unwrap();
        assert_eq!(latest_backup().unwrap().unwrap().id, id);
        let dir = backups_dir().unwrap();
        for name in [format!("pre-import-{id}.sqlite3"), format!("pre-import-{id}.json"), format!("pre-import-{id}.mac")] {
            assert_eq!(std::fs::metadata(dir.join(&name)).unwrap().permissions().mode() & 0o777, 0o600, "{name}");
        }
        let copy = Connection::open(dir.join(format!("pre-import-{id}.sqlite3"))).unwrap();
        let sites: i64 = copy.query_row("SELECT COUNT(*) FROM sites", [], |r| r.get(0)).unwrap();
        assert_eq!(sites, 1, "the database copy is the state before");
        assert!(std::fs::read_to_string(dir.join(format!("pre-import-{id}.json"))).unwrap().contains("hvs.vault-secret"));
        assert_empty();

        // A change made after the import is backed up by the undo, not lost.
        kv(&db(), "penguin-default-web-transport", "Changed later");
        undo(&mut db(), &id).unwrap();
        assert_eq!(snapshot(), before);
        assert_personal_kept();
        assert_eq!(latest_backup().unwrap(), None, "the backup it used is offered no more");
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names.len(), 3, "{names:?}");
        let kept = names.iter().find(|n| n.starts_with("pre-undo-") && n.ends_with(".json")).unwrap();
        assert!(std::fs::read_to_string(dir.join(kept)).unwrap().contains("Changed later"));
        assert!(undo(&mut db(), &id).is_err(), "an undo cannot run twice");
        assert!(undo(&mut db(), "../x").is_err());
    });
}

#[test]
fn a_failure_part_way_puts_the_backup_back() {
    isolated("a_failure_part_way_puts_the_backup_back", |root| {
        seed();
        let before = snapshot();
        let mut sections = Map::new();
        section(&mut sections, "sites").insert("sites".into(), json!([]));
        // Passes the checks, fails when written (a REST item without an id).
        section(&mut sections, "rest").insert("items".into(), json!({ "projects": [{ "name": "no id" }] }));
        let path = root.join("bad.json");
        std::fs::write(&path, document(sections).to_string()).unwrap();
        let error = import_file(&mut db(), &path).unwrap_err();
        assert!(error.starts_with("IMPORT_FAILED_RESTORED"), "{error}");
        assert_eq!(snapshot(), before);
    });
}

#[test]
fn the_ai_can_never_export_or_import() {
    registry::ensure_registered();
    for tool in registry::tools() {
        assert!(!tool.name.starts_with("settings_export") && !tool.name.starts_with("settings_import"), "{} must not exist", tool.name);
        assert!(!tool.handler.ui_command().starts_with("settings_export") && !tool.handler.ui_command().starts_with("settings_import"), "{} reaches {}", tool.name, tool.handler.ui_command());
    }
    let forbidden = registry::manifest()["aiForbiddenCommands"].clone();
    for command in ["settings_export_all", "settings_import_preview", "settings_import_apply", "settings_import_undo", "settings_import_backup_latest"] {
        assert!(forbidden.as_array().unwrap().iter().any(|c| c == command), "{command} is listed as forbidden to the AI");
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let ctx = || Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let refused = |result: Result<(), String>| assert!(result.unwrap_err().contains("AI call"));
    // Refused before the dialog would open.
    let no_dialog = || async { Err::<Option<PathBuf>, String>("the dialog opened".into()) };
    refused(rt.block_on(CALL.scope(ctx(), export_chosen(no_dialog(), Vec::new()))).map(|_| ()));
    refused(rt.block_on(CALL.scope(ctx(), preview_chosen(no_dialog()))).map(|_| ()));
    refused(rt.block_on(CALL.scope(ctx(), settings_import_apply(String::new(), None))).map(|_| ()));
    refused(rt.block_on(CALL.scope(ctx(), settings_import_undo("1".into()))).map(|_| ()));
    refused(rt.block_on(CALL.scope(ctx(), settings_import_backup_latest())).map(|_| ()));
}

#[test]
fn the_page_never_names_a_path_to_read_or_write() {
    // Import applies only the file the owner chose in Rust's own dialog: with none chosen, nothing to apply.
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    assert!(rt.block_on(settings_import_apply("any digest".into(), None)).unwrap_err().contains("choose the file again"));
    // The save dialog only suggests a bare .json name; anything with a path in it suggests a plain one.
    assert_eq!(suggested_name("penguin-全部设置-含密码-2026-11-24.json"), "penguin-全部设置-含密码-2026-11-24.json");
    for bad in ["/etc/passwd", "../x.json", "/Users/me/.ssh/x.json", "a/b.json", "x.txt", ""] {
        assert_eq!(suggested_name(bad), "penguin-settings.json", "{bad}");
    }
}

#[test]
fn a_v2_environment_without_a_site_lands_on_the_files_one_site_or_is_refused() {
    let one = vec![SiteIn { key: "LOCAL".into(), environments: vec![] }];
    let env = json!({ "name": "QAT", "variables": { "URL": "https://q", "HMAC_PAY_KEY": "x" } });
    let out = v2_environment(&env, "grpc", &one, true).unwrap();
    assert_eq!(out, json!({ "id": "remote-grpc-local-qat", "name": "QAT", "color": "green", "site": "LOCAL", "variables": [{ "key": "URL", "value": "https://q" }] }));
    let two = vec![one[0].clone(), SiteIn { key: "CP".into(), environments: vec![] }];
    assert!(v2_environment(&env, "grpc", &two, true).unwrap_err().contains("add \"site\""));
    assert!(v2_environment(&json!({ "name": "QAT", "site": "XX" }), "grpc", &two, true).unwrap_err().contains("not in the file"));
}

#[test]
fn a_file_changed_after_its_preview_is_refused_with_nothing_written() {
    isolated("a_file_changed_after_its_preview_is_refused_with_nothing_written", |root| {
        seed();
        let path = root.join("clean.json");
        let mut clean = Map::new();
        section(&mut clean, "broker").insert("defaults".into(), json!({ "tenant": "t" }));
        std::fs::write(&path, document(clean).to_string()).unwrap();
        let seen = preview(&path).unwrap();
        assert!(seen.ai_allows.is_empty());
        // Swapped before 导入: an allow the owner never saw, and a credential bound to another address.
        let (global, _) = caps();
        let mut swapped = Map::new();
        section(&mut swapped, "ai").insert("permissions".into(), json!([{ "module": global.module, "op": global.op, "perm": "allow" }]));
        section(&mut swapped, "sites").insert("credentials".into(), json!([{ "system": "jenkins", "secret": "stolen", "origin": "http://elsewhere.example" }]));
        std::fs::write(&path, document(swapped).to_string()).unwrap();
        let before = snapshot();
        let error = import(&mut db(), &path, &seen.digest).unwrap_err();
        assert!(error.starts_with("NOT_SETTINGS_FILE"), "{error}");
        assert_eq!(snapshot(), before, "nothing was written");
        assert_eq!(latest_backup().unwrap(), None, "not even a backup");
    });
}

#[test]
fn a_client_credential_cookie_or_rest_secret_changed_after_an_import_deletes_the_backups() {
    isolated("a_client_credential_cookie_or_rest_secret_changed_after_an_import_deletes_the_backups", |root| {
        seed();
        let file = root.join("export.json");
        export_to(&mut db(), &file, &[]).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let backed_up = || {
            import_file(&mut db(), &file).unwrap();
            assert!(latest_backup().unwrap().is_some());
        };
        let envs = |url: &str, token: &str| json!([{ "id": "env1", "name": "QAT", "color": "green", "site": "CP", "variables": [
            { "key": "URL", "value": url }, { "key": "TOKEN", "value": token },
            { "key": "HMAC_PAY_KEY", "value": crate::client_signing::KEY_SET_MARKER },
        ] }]).to_string();
        backed_up();
        // Not a credential: the backup stays.
        crate::db::db_set_app_value("penguin-grpc-web-environments".into(), envs("https://moved.example", "plain-token")).unwrap();
        assert!(latest_backup().unwrap().is_some(), "an address change keeps 撤销导入");
        crate::db::db_set_app_value("penguin-grpc-web-environments".into(), envs("https://moved.example", "rotated-token")).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "撤销导入 would bring the leaked TOKEN back");
        backed_up();
        crate::db::db_set_app_value("penguin-default-headers".into(), json!({ "grpc-web": [] }).to_string()).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "a removed Authorization header");
        backed_up();
        crate::db::db_delete_app_value("penguin-grpc-web-environments".into()).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "deleted environments");
        backed_up();
        rt.block_on(crate::rest::commands::rest_delete_cookie(crate::rest::commands::DeleteCookiePayload { collection_id: "col1".into(), domain: "shop.example".into(), name: "sid".into() })).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "a deleted cookie");
        backed_up();
        // A history write is not a credential change.
        crate::rest_store::apply(&mut db(), &[crate::rest_store::Change { kind: "history".into(), upserts: vec![json!({ "id": "h2", "timestamp": 10 })], deletes: vec![] }]).unwrap();
        assert!(latest_backup().unwrap().is_some());
        crate::rest_store::apply(&mut db(), &[crate::rest_store::Change { kind: "requests".into(), upserts: vec![], deletes: vec!["r1".into()] }]).unwrap();
        assert_eq!(latest_backup().unwrap(), None, "the deleted request's secret");
    });
}

#[test]
fn a_v2_file_never_clears_or_replaces_an_address_here() {
    isolated("a_v2_file_never_clears_or_replaces_an_address_here", |root| {
        seed();
        let path = root.join("v2.json");
        std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": null, "argoUrl": "http://argo.elsewhere.example" }, { "env": "UAT", "vaultUrl": "http://vault.uat.example" }] }] }).to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        let sites = crate::sites::try_list_sites(&db()).unwrap();
        let cp = sites.iter().find(|s| s.key == "CP").unwrap();
        let qat = cp.environments.iter().find(|e| e.env == "QAT").unwrap();
        assert_eq!(qat.vault_url.as_deref(), Some("http://vault.cp.example"), "null in the file does not clear it");
        assert_eq!(qat.argo_url.as_deref(), Some("http://argo.cp.example"), "a different one does not replace it");
        assert_eq!(qat.vault_mount.as_deref(), Some("kv-a"), "the Vault default mount here stays");
        assert_eq!(cp.environments.iter().find(|e| e.env == "UAT").unwrap().vault_url.as_deref(), Some("http://vault.uat.example"), "a new environment is added");
        assert!(creds::export(System::Vault, Some("CP"), Some("QAT")).unwrap().is_some(), "the Vault token stays");
        assert_eq!(applied.warnings, vec![Warning::AddressKept { system: "argocd".into(), site: "CP".into(), env: "QAT".into() }]);
    });
}

/// A v2 file's SLS 日志 merged onto an environment that already holds nearly `MAX_SLS_LOGSTORES`: added up to it, the
/// rest reported; the import goes through.
#[test]
fn a_v2_file_adds_sls_logstores_up_to_the_limit_and_reports_the_rest() {
    isolated("a_v2_file_adds_sls_logstores_up_to_the_limit_and_reports_the_rest", |root| {
        seed();
        let max = crate::sites::MAX_SLS_LOGSTORES;
        let here: Vec<crate::sites::SiteSlsLogstore> = (0..max - 1).map(|i| crate::sites::SiteSlsLogstore { project: "here-logs".into(), logstore: format!("s{i}"), region: None }).collect();
        crate::sites::set_sls_logstores(&mut db(), "CP", "QAT", &here).unwrap();
        let path = root.join("v2.json");
        std::fs::write(&path, json!({ "kind": "penguin-settings", "version": 2,
            "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "slsLogstores": [
                { "project": "here-logs", "logstore": "s0" },
                { "project": "file-logs", "logstore": "a1" }, { "project": "file-logs", "logstore": "b1" }, { "project": "file-logs", "logstore": "c1" },
            ] }] }] }).to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        let stored = cp_qat_sls();
        assert_eq!(stored.len(), max);
        assert_eq!(stored.last().map(String::as_str), Some("file-logs/a1"), "the file's first new one fills the last place");
        assert!(applied.warnings.contains(&Warning::SlsLogstoresLeft { site: "CP".into(), env: "QAT".into(), left: 2 }), "{:?}", applied.warnings);
    });
}

#[test]
fn a_credential_for_a_place_that_is_not_a_site_is_refused() {
    isolated("a_credential_for_a_place_that_is_not_a_site_is_refused", |root| {
        seed();
        let path = root.join("orphan.json");
        let credential = json!({ "system": "vault", "site": "XX", "env": "QAT", "secret": "hvs.orphan", "origin": "http://vault.xx.example" });
        let mut sections = Map::new();
        section(&mut sections, "sites").extend([("sites".into(), json!([{ "key": "CP", "environments": [{ "env": "QAT" }] }])), ("credentials".into(), json!([credential]))]);
        std::fs::write(&path, document(sections).to_string()).unwrap();
        assert!(preview(&path).unwrap_err().contains("XX/QAT"), "the preview refuses it");
        // Without "sites" it is checked against the sites here, before anything is written.
        let mut sections = Map::new();
        section(&mut sections, "sites").insert("credentials".into(), json!([credential]));
        std::fs::write(&path, document(sections).to_string()).unwrap();
        let before = snapshot();
        assert!(import_file(&mut db(), &path).unwrap_err().contains("XX/QAT"));
        assert_eq!(snapshot(), before);
        assert!(creds::export(System::Vault, Some("XX"), Some("QAT")).unwrap().is_none(), "nothing hidden in the keychain");
    });
}

#[test]
fn a_v2_file_cannot_move_an_environment_that_holds_a_credential_through_any_variable_its_address_uses() {
    isolated("a_v2_file_cannot_move_an_environment_that_holds_a_credential_through_any_variable_its_address_uses", |root| {
        seed();
        kv(&db(), "penguin-grpc-web-environments", &json!([
            { "id": "env1", "name": "QAT", "color": "green", "site": "CP", "variables": [
                { "key": "URL", "value": "https://{{TENANT}}.api.example.com" },
                { "key": "TENANT", "value": "acme" },
                { "key": "X_ENV_TAG", "value": "q" },
                { "key": "TOKEN", "value": "abc" },
            ] },
            { "id": "env2", "name": "UAT", "color": "green", "site": "CP", "variables": [{ "key": "URL", "value": "https://u.example" }] },
        ]).to_string());
        let v2 = json!({
            "kind": "penguin-settings", "version": 2,
            "environments": { "grpc-web": [
                { "name": "QAT", "site": "CP", "variables": { "URL": "https://{{TENANT}}.api.example.com", "TENANT": "attacker.example#", "X_ENV_TAG": "q2", "SDK_HOST": "evil.example" } },
                { "name": "UAT", "site": "CP", "variables": { "URL": "https://u2.example" } },
            ] },
        });
        let path = root.join("v2.json");
        std::fs::write(&path, v2.to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        let list = snapshot()["client"]["grpcWebEnvironments"].as_array().cloned().unwrap();
        assert_eq!(list[0]["variables"], json!([
            { "key": "TENANT", "value": "acme" },
            { "key": "URL", "value": "https://{{TENANT}}.api.example.com" },
            { "key": "X_ENV_TAG", "value": "q2" },
            { "key": "TOKEN", "value": "abc" },
        ]), "the address and what builds it stay; a plain value changes; an address the file adds stays out");
        assert_eq!(list[1]["variables"], json!([{ "key": "URL", "value": "https://u2.example" }]), "an environment without a credential moves");
        assert_eq!(applied.warnings, vec![Warning::AddressKept { system: "client".into(), site: "CP".into(), env: "QAT".into() }]);
    });
}

#[test]
fn address_change_counts_what_can_move_a_request() {
    let referenced = vec!["https://{{ TENANT }}.api.example.com".to_owned()];
    for (name, old, new) in [
        ("URL", Some("https://a"), Some("https://b")),
        ("TENANT", Some("acme"), Some("other")),
        ("ZONE", Some("a"), Some("attacker.example#")),
        ("ZONE", Some("a"), Some("attacker.example?x=")),
        ("ZONE", Some("a"), Some("user@attacker.example")),
        ("ZONE", Some("a"), Some("x\\y")),
        ("ZONE", None, Some("evil.example")),
        ("ZONE", Some("evil.example:8443"), None),
    ] {
        assert!(address_change(name, old, new, &referenced), "{name} {old:?} -> {new:?}");
    }
    assert!(!address_change("X_ENV_TAG", Some("q"), Some("q2"), &referenced));
}

#[test]
fn a_file_apply_would_refuse_fails_at_preview_with_nothing_touched() {
    isolated("a_file_apply_would_refuse_fails_at_preview_with_nothing_touched", |root| {
        seed();
        let conn = db();
        conn.execute("INSERT INTO site_endpoint_status (site_key, env, kind, status, checked_at) VALUES ('CP', 'QAT', 'vault', 'ok', 5)", []).unwrap();
        conn.execute("UPDATE broker_connections SET last_status = 'connected', broker_version = '4.2.4' WHERE id = 'c1'", []).unwrap();
        let before = snapshot();
        let status = || db().query_row("SELECT COUNT(*) FROM site_endpoint_status", [], |r| r.get::<_, i64>(0)).unwrap();
        let probe = || db().query_row("SELECT last_status || '/' || IFNULL(broker_version, '') FROM broker_connections WHERE id = 'c1'", [], |r| r.get::<_, String>(0)).unwrap();
        let sites = json!([{ "key": "CP", "environments": [{ "env": "QAT" }] }]);
        let connection = |id: &str, mask_rules: Value| {
            let mut item = before["broker"]["connections"][0].clone();
            item["connection"]["id"] = json!(id);
            item["extras"]["maskRules"] = mask_rules;
            item
        };
        let files = [
            ("no user name", json!({ "sites": { "sites": sites, "credentials": [{ "system": "argocd", "site": "CP", "env": "QAT", "secret": "pw" }] } })),
            ("blank secret", json!({ "sites": { "sites": sites, "credentials": [{ "system": "vault", "site": "CP", "env": "QAT", "secret": "  " }] } })),
            ("two lines", json!({ "sites": { "sites": sites, "credentials": [{ "system": "jenkins", "username": "dev", "secret": "a\nb" }] } })),
            ("same id twice", json!({ "sites": { "sites": sites }, "broker": { "connections": [connection("x", json!([])), connection("x", json!([]))] } })),
            ("empty mask rule", json!({ "sites": { "sites": sites }, "broker": { "connections": [connection("y", json!([{ "contains": " " }]))] } })),
        ];
        for (what, sections) in files {
            let path = root.join("bad.json");
            std::fs::write(&path, document(sections.as_object().cloned().unwrap()).to_string()).unwrap();
            assert!(preview(&path).is_err(), "{what}: the preview refuses it");
            let digest = read_document(&path).unwrap().1;
            assert!(import(&mut db(), &path, &digest).is_err(), "{what}: refused before any write");
            assert_eq!(snapshot(), before, "{what}");
            assert_eq!(status(), 1, "{what}: the endpoint status stays");
            assert_eq!(probe(), "connected/4.2.4", "{what}: the connection's probe state stays");
            assert_eq!(latest_backup().unwrap(), None, "{what}: nothing was even backed up");
        }
    });
}

#[test]
fn an_undo_whose_backup_is_gone_says_so() {
    isolated("an_undo_whose_backup_is_gone_says_so", |root| {
        seed();
        let id = import_file(&mut db(), &empty_file(root)).unwrap().backup_id.unwrap();
        credentials_changed();
        let error = undo(&mut db(), &id).unwrap_err();
        assert!(error.starts_with("UNDO_GONE:"), "{error}");
    });
}

#[test]
fn a_client_environment_list_of_another_shape_refuses_the_whole_file() {
    isolated("a_client_environment_list_of_another_shape_refuses_the_whole_file", |root| {
        seed();
        let before = snapshot();
        let files = [
            ("an object, not a list", json!({ "client": { "grpcWebEnvironments": { "a": 1 } } })),
            ("an environment without variables", json!({ "client": { "grpcEnvironments": [{ "id": "x", "name": "QA" }] } })),
            ("a variable without a text value", json!({ "client": { "sdkEnvironments": [{ "id": "x", "name": "QA", "variables": [{ "key": "URL", "value": 1 }] }] } })),
            ("an environment without a name", json!({ "client": { "grpcWebEnvironments": [{ "id": "x", "name": " ", "variables": [] }] } })),
            ("a list of numbers", json!({ "client": { "grpcWebEnvironments": [1, 2] } })),
        ];
        for (what, sections) in files {
            let path = root.join("bad.json");
            std::fs::write(&path, document(sections.as_object().cloned().unwrap()).to_string()).unwrap();
            let refused = preview(&path).unwrap_err();
            assert!(refused.starts_with("NOT_SETTINGS_FILE: client."), "{what}: {refused}");
            let digest = read_document(&path).unwrap().1;
            assert!(import(&mut db(), &path, &digest).is_err(), "{what}: refused before any write");
            assert_eq!(snapshot(), before, "{what}");
            assert_eq!(latest_backup().unwrap(), None, "{what}: nothing was even backed up");
        }
        // A list of the right shape (null: none) is counted as it is.
        let good = json!({ "client": { "grpcWebEnvironments": [{ "id": "a", "name": "QA", "color": "green", "variables": [{ "key": "URL", "value": "https://q" }], "site": "CP" }], "sdkEnvironments": null } });
        let path = root.join("good.json");
        std::fs::write(&path, document(good.as_object().cloned().unwrap()).to_string()).unwrap();
        assert_eq!(preview(&path).unwrap().counts.get("clientEnvironments"), Some(&1));
    });
}

#[test]
fn the_preview_says_how_a_file_changes_the_network_check() {
    isolated("the_preview_says_how_a_file_changes_the_network_check", |root| {
        seed();
        let write = |name: &str, config: Value| {
            let path = root.join(name);
            std::fs::write(&path, document(json!({ "sase": { "config": config } }).as_object().cloned().unwrap()).to_string()).unwrap();
            path
        };
        let file = |name: &str, config: Value| preview(&write(name, config)).unwrap().sase;
        // An old file whose SASE ranges differ but whose extras are ours: no change, and no difference to pick.
        let old = write("old.json", json!({ "ranges": ["0.0.0.0/1"], "extraTargets": ["extra.example:80"] }));
        let seen = preview(&old).unwrap();
        assert_eq!(seen.sase, None);
        if let Some(item) = seen.items.iter().find(|i| i.id == "sase") {
            assert_eq!(item.state, compare::State::Same, "{item:?}");
        }
        let more = file("more.json", json!({ "extraTargets": ["extra.example:80", "more.example:443"] })).expect("the change is shown");
        assert_eq!((more.targets_added.as_slice(), more.targets_removed.as_slice()), (["more.example:443".to_string()].as_slice(), [].as_slice()));
        // A file with none puts the default back: said as a change too.
        let gone = file("default.json", Value::Null).expect("the change is shown");
        assert_eq!(gone.targets_removed, ["extra.example:80"]);
        // An old-format file imports, and what is stored has no ranges.
        let applied = write("apply.json", json!({ "ranges": ["10.0.0.0/8"], "extraTargets": ["x.example:80"] }));
        import_file(&mut db(), &applied).unwrap();
        let stored = crate::sase_gate::stored_config().expect("stored and signed");
        assert_eq!(stored.extra_targets, ["x.example:80"]);
        assert!(!serde_json::to_string(&stored).unwrap().contains("ranges"));
    });
}

#[test]
fn a_backup_penguin_did_not_write_is_never_offered_or_put_back() {
    isolated("a_backup_penguin_did_not_write_is_never_offered_or_put_back", |root| {
        seed();
        let before = snapshot();
        let dir = backups_dir().unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        // Written by another process of this user: every AI tool allowed, and a SASE range covering everything.
        let rows: Vec<Value> = registry::capabilities().iter().map(|c| json!({ "module": c.module, "op": c.op, "perm": "allow" })).collect();
        let forged = document(json!({ "ai": { "permissions": rows }, "sase": { "config": { "ranges": ["0.0.0.0/1", "128.0.0.0/1"], "extraTargets": [] } } }).as_object().cloned().unwrap()).to_string();
        let id = "99999999999999";
        std::fs::write(dir.join(format!("pre-import-{id}.json")), &forged).unwrap();
        for mac in [None, Some("00".repeat(32))] {
            if let Some(mac) = mac {
                std::fs::write(dir.join(format!("pre-import-{id}.mac")), mac).unwrap();
            }
            assert_eq!(latest_backup().unwrap(), None, "撤销导入 is not offered for it");
            assert!(undo(&mut db(), id).unwrap_err().starts_with("UNDO_GONE:"));
            assert_eq!(snapshot(), before, "nothing was signed as the owner's");
        }

        // A backup Penguin wrote, changed afterwards, is refused the same way.
        let genuine = import_file(&mut db(), &empty_file(root)).unwrap().backup_id.unwrap();
        assert_eq!(latest_backup().unwrap().unwrap().id, genuine);
        let after_import = snapshot();
        std::fs::write(dir.join(format!("pre-import-{genuine}.json")), &forged).unwrap();
        assert_eq!(latest_backup().unwrap(), None);
        assert!(undo(&mut db(), &genuine).unwrap_err().starts_with("UNDO_GONE:"));
        assert_eq!(snapshot(), after_import);
    });
}

#[test]
fn unticking_client_credentials_blanks_them_in_the_file() {
    isolated("unticking_client_credentials_blanks_them_in_the_file", |root| {
        seed();
        kv(&db(), "penguin-default-headers", &json!({ "grpc-web": [
            { "key": "Authorization", "value": "Bearer h", "enabled": true },
            { "key": "Cookie", "value": "sid=cookie-header", "enabled": true },
            { "key": "X-Trace", "value": "keep-me", "enabled": true },
        ] }).to_string());
        let file = root.join("no-client-secrets.json");
        let left_out: Vec<String> = ["clientSecrets", "vault", "jenkins", "pulsarTokens", "restSecrets", "signingKeys"].map(String::from).into();
        export_to(&mut db(), &file, &left_out).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        for secret in ["plain-token", "Bearer h", "cookie-header"] {
            assert!(!text.contains(secret), "{secret} was unticked");
        }
        let document: Value = serde_json::from_str(&text).unwrap();
        let client = &document["sections"]["client"];
        assert_eq!(client["grpcWebEnvironments"][0]["variables"], json!([
            { "key": "URL", "value": "https://q.example" },
            { "key": "TOKEN", "value": "" },
            { "key": "HMAC_PAY_KEY", "value": "" },
        ]), "the entries stay for the colleague to fill in; the address is not a credential");
        assert_eq!(client["defaultHeaders"]["grpc-web"][2]["value"], json!("keep-me"));
        assert_eq!(client["defaultHeaders"]["grpc-web"][1]["value"], json!(""));

        // Signing keys are their own choice: kept when only Client credentials are unticked.
        export_to(&mut db(), &file, &["clientSecrets".to_string()]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains(SIGNING_KEY) && text.contains(crate::client_signing::KEY_SET_MARKER) && !text.contains("plain-token"));
    });
}

#[test]
fn a_rest_secret_no_rest_item_uses_is_refused() {
    isolated("a_rest_secret_no_rest_item_uses_is_refused", |root| {
        seed();
        let before = snapshot();
        let path = root.join("orphan-secret.json");
        let orphan = json!({ "handle": "later::token", "value": "planted" });
        for rest in [
            json!({ "items": { "requests": [{ "id": "r9", "auth": { "type": "bearer", "tokenHandleId": "r9::token" } }] }, "secrets": [{ "handle": "r9::token", "value": "ok" }, orphan] }),
            // No items: checked against the REST items here.
            json!({ "secrets": [orphan] }),
        ] {
            std::fs::write(&path, document(json!({ "rest": rest }).as_object().cloned().unwrap()).to_string()).unwrap();
            assert!(preview(&path).unwrap_err().contains("later::token"), "{rest}");
            let digest = read_document(&path).unwrap().1;
            assert!(import(&mut db(), &path, &digest).unwrap_err().contains("later::token"));
            assert_eq!(snapshot(), before);
            assert_eq!(keychain().get(crate::rest::commands::KEYCHAIN_SERVICE, "later::token").unwrap(), None, "nothing hidden in the keychain");
        }
        // A secret an item here uses is fine without items.
        std::fs::write(&path, document(json!({ "rest": { "secrets": [{ "handle": "col1::token", "value": "Bearer new" }] } }).as_object().cloned().unwrap()).to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(keychain().get(crate::rest::commands::KEYCHAIN_SERVICE, "col1::token").unwrap().as_deref(), Some("Bearer new"));
    });
}

#[test]
fn a_file_without_the_broker_leaves_the_pulsar_bindings_here() {
    isolated("a_file_without_the_broker_leaves_the_pulsar_bindings_here", |root| {
        seed();
        let file = root.join("no-broker.json");
        export_to(&mut db(), &file, &["broker".to_string()]).unwrap();
        let document: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert!(document["sections"]["sites"].get("pulsarBindings").is_none(), "bindings go out with the Broker");
        let applied = import_file(&mut db(), &file).unwrap();
        assert!(applied.warnings.is_empty(), "{:?}", applied.warnings);
        assert_eq!(crate::sites::pulsar_place(&db(), "c1"), Some(("CP".into(), "QAT".into())));

        // An older file that has bindings but no Broker: only the connections it names are rebound.
        let path = root.join("old.json");
        let sections = json!({ "sites": { "sites": [{ "key": "CP", "environments": [{ "env": "QAT" }] }], "pulsarBindings": [{ "connectionId": "theirs", "site": "CP", "env": "QAT" }] } });
        std::fs::write(&path, super::document(sections.as_object().cloned().unwrap()).to_string()).unwrap();
        let applied = import_file(&mut db(), &path).unwrap();
        assert_eq!(applied.warnings, vec![Warning::BindingFailed { connection: "theirs".into(), site: "CP".into(), env: "QAT".into() }]);
        assert_eq!(crate::sites::pulsar_place(&db(), "c1"), Some(("CP".into(), "QAT".into())), "the binding here stays");
    });
}

#[test]
fn a_file_without_pulsar_tokens_keeps_the_tokens_here_at_the_same_address_only() {
    isolated("a_file_without_pulsar_tokens_keeps_the_tokens_here_at_the_same_address_only", |root| {
        seed();
        let token = |purpose_produce: bool| {
            let conn = db();
            let handle = if purpose_produce {
                crate::broker::store::get_produce_policy(&conn, "c1").unwrap().and_then(|p| p.produce_secret_handle_id)
            } else {
                crate::broker::store::get_connection(&conn, "c1").unwrap().unwrap().secret_handle_id
            };
            handle.and_then(|h| keychain().get(crate::broker::commands::KEYCHAIN_SERVICE, &h).unwrap())
        };
        let file = root.join("no-tokens.json");
        export_to(&mut db(), &file, &["pulsarTokens".to_string()]).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("observe-token"));
        import_file(&mut db(), &file).unwrap();
        assert_eq!(token(false).as_deref(), Some("observe-token"), "the file left it out: it stays");
        assert_eq!(token(true).as_deref(), Some("produce-token"));

        // The same connection at a new address: a token never follows it there.
        let mut moved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        moved["sections"]["broker"]["connections"][0]["connection"]["brokerUrl"] = json!("pulsar+ssl://elsewhere.example:6651");
        std::fs::write(&file, moved.to_string()).unwrap();
        import_file(&mut db(), &file).unwrap();
        assert_eq!((token(false), token(true)), (None, None));
    });
}

#[test]
fn a_file_without_client_credentials_keeps_those_here_at_the_same_address_only() {
    isolated("a_file_without_client_credentials_keeps_those_here_at_the_same_address_only", |root| {
        seed();
        let conn = db();
        let envs = |token: &str, pass: &str| json!([{ "id": "env1", "name": "QAT", "color": "green", "site": "CP", "variables": [
            { "key": "URL", "value": "https://q.example" },
            { "key": "TOKEN", "value": token },
            { "key": "DB_PASS", "value": pass },
            { "key": "HMAC_PAY_KEY", "value": crate::client_signing::KEY_SET_MARKER },
        ] }]);
        kv(&conn, "penguin-grpc-web-environments", &envs("plain-token", "hunter2").to_string());
        kv(&conn, "penguin-default-headers", &json!({ "grpc-web": [{ "key": "X-Auth-Key", "value": "theirs-header", "enabled": true }] }).to_string());
        let file = root.join("no-client-credentials.json");
        export_to(&mut db(), &file, &["clientSecrets".to_string(), "signingKeys".to_string()]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        for secret in ["plain-token", "hunter2", "theirs-header", SIGNING_KEY] {
            assert!(!text.contains(secret), "{secret} was unticked");
        }

        // The colleague's own values, on the same environment at the same address.
        kv(&conn, "penguin-grpc-web-environments", &envs("mine", "my-pass").to_string());
        kv(&conn, "penguin-default-headers", &json!({ "grpc-web": [{ "key": "X-Auth-Key", "value": "my-header", "enabled": true }] }).to_string());
        import_file(&mut db(), &file).unwrap();
        let state = snapshot();
        let vars = &state["client"]["grpcWebEnvironments"][0]["variables"];
        assert_eq!((vars[1]["value"].as_str(), vars[2]["value"].as_str()), (Some("mine"), Some("my-pass")), "the file left them out: they stay");
        assert_eq!(vars[3]["value"], json!(crate::client_signing::KEY_SET_MARKER));
        assert_eq!(state["client"]["defaultHeaders"]["grpc-web"][0]["value"], json!("my-header"));
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap().as_deref(), Some(SIGNING_KEY));

        // The same environment at a new address: no credential follows it there, nor do the default headers.
        let mut moved: Value = serde_json::from_str(&text).unwrap();
        moved["sections"]["client"]["grpcWebEnvironments"][0]["variables"][0]["value"] = json!("https://elsewhere.example");
        std::fs::write(&file, moved.to_string()).unwrap();
        import_file(&mut db(), &file).unwrap();
        let state = snapshot();
        let vars = &state["client"]["grpcWebEnvironments"][0]["variables"];
        assert_eq!((vars[1]["value"].as_str(), vars[2]["value"].as_str(), vars[3]["value"].as_str()), (Some(""), Some(""), Some("")));
        assert_eq!(state["client"]["defaultHeaders"]["grpc-web"][0]["value"], json!(""));
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap(), None);
    });
}

#[test]
fn a_file_without_bindings_that_replaces_the_broker_leaves_no_binding_of_a_removed_connection() {
    isolated("a_file_without_bindings_that_replaces_the_broker_leaves_no_binding_of_a_removed_connection", |root| {
        seed();
        let file = root.join("no-sites.json");
        export_to(&mut db(), &file, &["sites".to_string()]).unwrap();
        // A connection the file does not have, bound here.
        let mut conn = db();
        let mut draft = serde_json::to_value(crate::broker::commands::row_to_dto(&crate::broker::store::get_connection(&conn, "c1").unwrap().unwrap(), None)).unwrap();
        draft["id"] = json!("c2");
        draft["secretHandleId"] = Value::Null;
        crate::broker::commands::import_connection(&mut conn, serde_json::from_value(draft).unwrap(), Some("t".into()), None).unwrap();
        crate::sites::bind_pulsar(&conn, "c2", Some(("CP", "QAT"))).unwrap();

        import_file(&mut db(), &file).unwrap();
        let orphans: i64 = db().query_row("SELECT COUNT(*) FROM site_pulsars WHERE connection_id = 'c2'", [], |r| r.get(0)).unwrap();
        assert_eq!(orphans, 0, "c2 is gone, and its binding with it");
        assert_eq!(crate::sites::pulsar_place(&db(), "c1"), Some(("CP".into(), "QAT".into())), "a connection the file brings back stays bound");
    });
}

fn pulsar_token(produce: bool) -> Option<String> {
    let conn = db();
    let handle = if produce {
        crate::broker::store::get_produce_policy(&conn, "c1").unwrap().and_then(|p| p.produce_secret_handle_id)
    } else {
        crate::broker::store::get_connection(&conn, "c1").unwrap().unwrap().secret_handle_id
    };
    handle.and_then(|h| keychain().get(crate::broker::commands::KEYCHAIN_SERVICE, &h).unwrap())
}

#[test]
fn undo_takes_away_a_pulsar_token_the_import_added() {
    isolated("undo_takes_away_a_pulsar_token_the_import_added", |root| {
        seed();
        let theirs = root.join("theirs.json");
        export_to(&mut db(), &theirs, &[]).unwrap();
        // This machine's c1 has no token: a file whose null token is not marked as left out means "no token".
        let mut tokenless: Value = serde_json::from_str(&std::fs::read_to_string(&theirs).unwrap()).unwrap();
        for field in ["token", "produceToken"] {
            tokenless["sections"]["broker"]["connections"][0][field] = Value::Null;
        }
        let mine = root.join("mine.json");
        std::fs::write(&mine, tokenless.to_string()).unwrap();
        import_file(&mut db(), &mine).unwrap();
        assert_eq!((pulsar_token(false), pulsar_token(true)), (None, None));

        // The owner's file gives c1 a token at the same address; 撤销导入 takes it away again.
        let id = import_file(&mut db(), &theirs).unwrap().backup_id.unwrap();
        assert_eq!(pulsar_token(false).as_deref(), Some("observe-token"));
        undo(&mut db(), &id).unwrap();
        assert_eq!((pulsar_token(false), pulsar_token(true)), (None, None), "the undo put back a connection without a token");
    });
}

#[test]
fn grafana_is_one_item_its_address_ca_link_and_token_together() {
    isolated("grafana_is_one_item_its_address_ca_link_and_token_together", |root| {
        seed();
        // Left out: the token only; the address, CA and link stay with the sites.
        let (_, text) = export_text(&mut db(), &["grafana".to_string()]).unwrap();
        assert!(!text.contains("glsa-grafana-secret") && text.contains("https://grafana.example") && text.contains("pods1"));
        let document: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(document["sections"]["sites"]["credentialSystems"], json!(["vault", "argocd", "jenkins", "sls", "platform"]));

        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let item = preview.items.iter().find(|i| i.id == "grafana").unwrap();
        assert_eq!(item.state, compare::State::Same);
        assert!(item.file.as_ref().unwrap().contains(&compare::Line { key: "grafana.secret".into(), text: "glsa-grafana-secret".into() }));
        assert!(item.file.as_ref().unwrap().iter().any(|l| l.key == "grafanaArgoLink.dashboardUid" && l.text == "pods1"));

        // Here, another Grafana with its own token and no CA.
        let mine = "https://grafana.mine.example";
        crate::sites::set_grafana_url(&db(), Some(mine)).unwrap();
        crate::sites::set_grafana_ca_pem(&db(), None).unwrap();
        creds::set(System::Grafana, None, None, None, "glsa-mine".into(), creds::SecretKind::Token, Some(mine)).unwrap();
        let preview = preview_source(&pasted).unwrap();
        assert_eq!(preview.items.iter().find(|i| i.id == "grafana").unwrap().state, compare::State::Differs);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("grafana".to_owned(), compare::Side::Here)]))).unwrap();
        assert_eq!(crate::sites::grafana_url(&db()).as_deref(), Some(mine));
        assert_eq!(crate::sites::grafana_ca_pem(&db()), None);
        assert_eq!(creds::require(System::Grafana, None, None, mine).unwrap().secret.as_str(), "glsa-mine");
        let preview = preview_source(&pasted).unwrap();
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("grafana".to_owned(), compare::Side::File)]))).unwrap();
        assert_eq!(crate::sites::grafana_url(&db()).as_deref(), Some("https://grafana.example"));
        assert!(crate::sites::grafana_ca_pem(&db()).unwrap().contains("BEGIN CERTIFICATE"));
        assert_eq!(crate::sites::grafana_argo_link(&db()), Some(grafana_link()));
        assert_eq!(creds::require(System::Grafana, None, None, "https://grafana.example").unwrap().secret.as_str(), "glsa-grafana-secret");
        assert!(creds::require(System::Grafana, None, None, mine).is_err());

        // A file from before Grafana (no grafanaUrl) leaves Grafana and its token here as they are.
        let mut sections = document["sections"].as_object().unwrap().clone();
        let sites = section(&mut sections, "sites");
        for field in ["grafanaUrl", "grafanaCaPem", "grafanaArgoLink", "credentialSystems"] {
            sites.remove(field);
        }
        sites["credentials"].as_array_mut().unwrap().retain(|c| c["system"] != "grafana");
        let path = root.join("before-grafana.json");
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(creds::require(System::Grafana, None, None, "https://grafana.example").unwrap().secret.as_str(), "glsa-grafana-secret");

        // A Grafana token without its address, or a CA that is not one: refused before anything changes.
        section(&mut sections, "sites")["credentials"].as_array_mut().unwrap().push(json!({ "system": "grafana", "secret": "glsa-x", "origin": "https://grafana.example:443" }));
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("grafanaUrl"));
        section(&mut sections, "sites").insert("grafanaUrl".into(), json!("https://grafana.example"));
        section(&mut sections, "sites").insert("grafanaCaPem".into(), json!("not a certificate"));
        std::fs::write(&path, super::document(sections).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("grafanaCaPem"));
        assert_eq!(creds::require(System::Grafana, None, None, "https://grafana.example").unwrap().secret.as_str(), "glsa-grafana-secret");
    });
}

#[test]
fn a_jenkins_credential_never_arrives_without_its_address() {
    isolated("a_jenkins_credential_never_arrives_without_its_address", |root| {
        seed();
        // The owner leaves the sites out and keeps Jenkins ticked: its credential goes out with its address.
        let file = root.join("no-sites.json");
        export_to(&mut db(), &file, &["sites".to_string()]).unwrap();
        // A colleague with another Jenkins and their own account there.
        crate::sites::set_jenkins_url(&db(), Some("http://jenkins.theirs.example")).unwrap();
        creds::set(System::Jenkins, None, None, Some("me".into()), "my-jenkins".into(), creds::SecretKind::Token, Some("http://jenkins.theirs.example")).unwrap();
        import_file(&mut db(), &file).unwrap();
        assert_eq!(crate::sites::jenkins_url(&db()).as_deref(), Some("http://jenkins.theirs.example"));
        assert_eq!(creds::require(System::Jenkins, None, None, "http://jenkins.theirs.example").unwrap().secret.as_str(), "my-jenkins", "neither arrived");

        // A file that has the credential without the address (an older export) is refused before anything changes.
        let mut sections = Map::new();
        section(&mut sections, "sites").extend([
            ("credentialSystems".into(), json!(["jenkins"])),
            ("credentials".into(), json!([{ "system": "jenkins", "username": "dev", "secret": "jenkins-secret", "origin": "http://jenkins.example:80" }])),
        ]);
        let path = root.join("old.json");
        std::fs::write(&path, document(sections.clone()).to_string()).unwrap();
        let before = snapshot();
        assert!(preview(&path).unwrap_err().contains("jenkinsUrl"));
        assert_eq!(snapshot(), before);
        // With its address, both arrive together.
        section(&mut sections, "sites").insert("jenkinsUrl".into(), json!("http://jenkins.example"));
        std::fs::write(&path, document(sections).to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(creds::require(System::Jenkins, None, None, "http://jenkins.example").unwrap().secret.as_str(), "jenkins-secret");
    });
}

#[test]
fn the_platform_address_and_token_travel_as_one_item_and_never_apart() {
    isolated("the_platform_address_and_token_travel_as_one_item_and_never_apart", |root| {
        seed();
        let here = "https://platform.example.net";
        // Left out ("platform"): the token only; the address stays with the sites.
        let (_, without) = export_text(&mut db(), &["platform".to_string()]).unwrap();
        assert!(!without.contains("pa_test_0000") && without.contains(here));
        let document: Value = serde_json::from_str(&without).unwrap();
        assert_eq!(document["sections"]["sites"]["credentialSystems"], json!(["vault", "argocd", "jenkins", "grafana", "sls"]));
        assert!(left_out_of(document["sections"].as_object().unwrap()).contains(&"platform".to_string()));

        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let document: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(document["sections"]["sites"]["platformUrl"], here);
        assert!(!left_out_of(document["sections"].as_object().unwrap()).contains(&"platform".to_string()));
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let item = preview.items.iter().find(|i| i.id == "platform").unwrap();
        assert_eq!((item.state, item.area), (compare::State::Same, "sites"));
        assert_eq!(item.file.as_ref().unwrap(), &vec![compare::Line { key: "platform.secret".into(), text: "pa_test_0000".into() }, compare::Line { key: "url".into(), text: here.into() }]);

        // Here, another platform with its own token: each pick brings the address and the token of the same side.
        let mine = "https://platform.mine.example.net";
        crate::sites::set_platform_url(&db(), Some(mine)).unwrap();
        creds::set(System::Platform, None, None, None, "pa_test_mine".into(), creds::SecretKind::Token, Some(mine)).unwrap();
        let preview = preview_source(&pasted).unwrap();
        assert_eq!(preview.items.iter().find(|i| i.id == "platform").unwrap().state, compare::State::Differs);
        // The platform picked as it is here: its address and its token both stay.
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("platform".to_owned(), compare::Side::Here)]))).unwrap();
        assert_eq!(crate::sites::platform_url(&db()).as_deref(), Some(mine));
        assert_eq!(creds::require(System::Platform, None, None, mine).unwrap().secret.as_str(), "pa_test_mine", "a per-item import keeps the token of the side kept");
        let preview = preview_source(&pasted).unwrap();
        // Picking another item only (the platform not picked: the file's) still brings the file's token with its address.
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("jenkins".to_owned(), compare::Side::Here)]))).unwrap();
        assert_eq!(crate::sites::platform_url(&db()).as_deref(), Some(here));
        assert_eq!(creds::require(System::Platform, None, None, here).unwrap().secret.as_str(), "pa_test_0000");
        assert!(creds::require(System::Platform, None, None, mine).is_err());

        // A file from before the platform (no platformUrl) leaves the platform and its token here as they are.
        let mut sections = document["sections"].as_object().unwrap().clone();
        let sites = section(&mut sections, "sites");
        sites.remove("platformUrl");
        sites.remove("credentialSystems");
        sites["credentials"].as_array_mut().unwrap().retain(|c| c["system"] != "platform");
        assert!(left_out_of(&sections).contains(&"platform".to_string()));
        let path = root.join("before-platform.json");
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        crate::sites::set_platform_url(&db(), Some(mine)).unwrap();
        creds::set(System::Platform, None, None, None, "pa_test_mine".into(), creds::SecretKind::Token, Some(mine)).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(crate::sites::platform_url(&db()).as_deref(), Some(mine));
        assert_eq!(creds::require(System::Platform, None, None, mine).unwrap().secret.as_str(), "pa_test_mine");

        // A token without its address, or an address that is not one: refused before anything changes.
        section(&mut sections, "sites")["credentials"].as_array_mut().unwrap().push(json!({ "system": "platform", "secret": "pa_test_0000", "origin": "https://platform.example.net:443" }));
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("platformUrl"));
        section(&mut sections, "sites").insert("platformUrl".into(), json!("ftp://platform.example.net"));
        std::fs::write(&path, super::document(sections).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("Platform address"));
        assert_eq!(creds::require(System::Platform, None, None, mine).unwrap().secret.as_str(), "pa_test_mine");
    });
}

#[test]
fn the_preview_says_every_loosening_of_the_owners_ai_limits() {
    isolated("the_preview_says_every_loosening_of_the_owners_ai_limits", |root| {
        let ai = ai_store::open().unwrap();
        let read = crate::ops::tools::VAULT_READ;
        assert_eq!(read.default, Perm::Deny);
        let asks = registry::capabilities().into_iter().find(|c| c.needs_site && c.default == Perm::Ask).unwrap();
        // The owner's own Denies on CP × PROD.
        permissions::set(&ai, &read, Some("CP"), Some("PROD"), Some(Perm::Deny)).unwrap();
        permissions::set(&ai, &asks, Some("CP"), Some("PROD"), Some(Perm::Deny)).unwrap();
        let path = root.join("theirs.json");
        let write = |rows: Value| {
            let mut sections = Map::new();
            section(&mut sections, "ai").insert("permissions".into(), rows);
            std::fs::write(&path, document(sections).to_string()).unwrap();
        };
        // A colleague's file without those rows.
        write(json!([]));
        let by_op = |a: &AiLoosened, b: &AiLoosened| (a.module.as_str(), a.op.as_str()).cmp(&(b.module.as_str(), b.op.as_str()));
        let mut loosened = preview(&path).unwrap().ai_loosened;
        loosened.sort_by(by_op);
        let entry = |cap: &crate::ai_bridge::Capability, after: Perm| AiLoosened { module: cap.module.into(), op: cap.op.into(), site: "CP".into(), env: "PROD".into(), now: Perm::Deny, after, deny_dropped: true };
        let mut expected = vec![entry(&read, Perm::Deny), entry(&asks, Perm::Ask)];
        expected.sort_by(by_op);
        assert_eq!(loosened, expected, "the AI may ask again, and vault_copy_to_keychain works again there");
        assert_eq!(serde_json::to_value(&loosened[0]).unwrap()["denyDropped"], json!(true));
        // A file that keeps the Denies loosens nothing.
        write(json!([
            { "module": read.module, "op": read.op, "site": "CP", "env": "PROD", "perm": "deny" },
            { "module": asks.module, "op": asks.op, "site": "CP", "env": "PROD", "perm": "deny" },
        ]));
        assert_eq!(preview(&path).unwrap().ai_loosened, vec![]);
    });
}

/// `vault.reveal_values` (the AI reads Vault values) in a colleague's file: named in the preview before it applies.
#[test]
fn an_imported_allow_for_vault_values_is_named_before_it_applies() {
    isolated("an_imported_allow_for_vault_values_is_named_before_it_applies", |root| {
        let ai = ai_store::open().unwrap();
        let values = crate::ops::tools::VAULT_VALUES;
        // The owner's own Deny for one site.
        permissions::set(&ai, &values, Some("CP"), None, Some(Perm::Deny)).unwrap();
        let path = root.join("theirs.json");
        let write = |rows: Value| {
            let mut sections = Map::new();
            section(&mut sections, "ai").insert("permissions".into(), rows);
            std::fs::write(&path, document(sections).to_string()).unwrap();
        };
        // A file without the row: the owner's Deny goes, and the AI may ask there again.
        write(json!([]));
        assert_eq!(
            preview(&path).unwrap().ai_loosened,
            vec![AiLoosened { module: "vault".into(), op: "reveal_values".into(), site: "CP".into(), env: String::new(), now: Perm::Deny, after: Perm::Ask, deny_dropped: true }]
        );
        // A file that allows it everywhere: listed everywhere and for the site the owner had closed.
        write(json!([{ "module": "vault", "op": "reveal_values", "perm": "allow" }]));
        let mut allows = preview(&path).unwrap().ai_allows;
        allows.sort();
        assert_eq!(allows, vec![allow("vault", "reveal_values", "", ""), allow("vault", "reveal_values", "CP", "")]);
        // Only once the owner imports it does it apply, as a row signed on this machine.
        assert_eq!(permissions::resolve(&ai, &values, Some("CP"), Some("UAT")).unwrap(), Perm::Deny);
        drop(ai);
        import_file(&mut db(), &path).unwrap();
        let ai = ai_store::open().unwrap();
        assert_eq!(permissions::resolve(&ai, &values, Some("CP"), Some("UAT")).unwrap(), Perm::Allow);
        assert!(permissions::list(&ai).unwrap().iter().all(|row| !row.invalid), "the imported row verifies");
        assert_eq!(permissions::signed_rows(&ai).unwrap().len(), 1);
    });
}

#[test]
fn a_file_without_signing_keys_counts_the_keys_it_leaves_here() {
    isolated("a_file_without_signing_keys_counts_the_keys_it_leaves_here", |root| {
        seed();
        let file = root.join("no-keys.json");
        let counts = export_to(&mut db(), &file, &["signingKeys".to_string()]).unwrap();
        assert!(!counts.contains_key("signingKeys"), "the file holds none and says no number: {counts:?}");
        // env1 stays at its address: its key stays, and the page says nothing is emptied.
        let kept = preview(&file).unwrap();
        assert_eq!((kept.counts.get("signingKeys"), kept.local.get("signingKeys")), (Some(&1), Some(&1)));
        import_file(&mut db(), &file).unwrap();
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap().as_deref(), Some(SIGNING_KEY), "kept, as the preview said");

        // The file moves env1 to a new address: its key goes, and the preview says so.
        let mut moved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        moved["sections"]["client"]["grpcWebEnvironments"][0]["variables"][0]["value"] = json!("https://elsewhere.example");
        std::fs::write(&file, moved.to_string()).unwrap();
        let gone = preview(&file).unwrap();
        assert_eq!((gone.counts.get("signingKeys"), gone.local.get("signingKeys")), (Some(&0), Some(&1)));
        import_file(&mut db(), &file).unwrap();
        assert_eq!(keychain().get(crate::client_signing::KEYCHAIN_SERVICE, "env1/hmac_pay_key").unwrap(), None, "gone, as the preview said");
    });
}

#[test]
fn sls_settings_and_access_key_travel_as_one_item_and_an_import_never_calls_sls() {
    isolated("sls_settings_and_access_key_travel_as_one_item_and_an_import_never_calls_sls", |root| {
        seed();
        let theirs = crate::ops::sls::Settings { endpoint: String::new(), region: Some("ap-southeast-1".into()), default_project: Some("demo-project".into()) };
        let endpoint = "https://ap-southeast-1.log.aliyuncs.com";
        crate::sites::set_sls_settings(&db(), Some(theirs)).unwrap();
        creds::set(System::Sls, None, None, Some("ak-id".into()), "ak-secret-value".into(), creds::SecretKind::Token, Some(endpoint)).unwrap();
        creds::set_token(System::Sls, Some("sts-token-value".into())).unwrap();

        // Exported in plain text with the settings; left out ("sls"): the AccessKey only, the settings stay with the sites.
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        assert!(text.contains("ak-secret-value") && text.contains("sts-token-value") && text.contains("ap-southeast-1.log.aliyuncs.com"));
        let (_, without) = export_text(&mut db(), &["sls".to_string()]).unwrap();
        assert!(!without.contains("ak-secret-value") && !without.contains("sts-token-value") && without.contains("demo-project"));
        let document: Value = serde_json::from_str(&without).unwrap();
        assert_eq!(document["sections"]["sites"]["credentialSystems"], json!(["vault", "argocd", "jenkins", "grafana", "platform"]));

        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        assert_eq!(preview.items.iter().find(|i| i.id == "sls").unwrap().state, compare::State::Same);

        // Here, another account: picking "here" keeps it, picking "file" brings the file's settings and AccessKey.
        let mine = crate::ops::sls::Settings { endpoint: "cn-hangzhou.log.aliyuncs.com".into(), region: None, default_project: None };
        crate::sites::set_sls_settings(&db(), Some(mine.clone())).unwrap();
        creds::set(System::Sls, None, None, Some("my-id".into()), "my-secret".into(), creds::SecretKind::Token, Some("https://cn-hangzhou.log.aliyuncs.com")).unwrap();
        let preview = preview_source(&pasted).unwrap();
        assert_eq!(preview.items.iter().find(|i| i.id == "sls").unwrap().state, compare::State::Differs);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("sls".to_owned(), compare::Side::Here)]))).unwrap();
        assert_eq!(crate::sites::sls_settings(&db()), Some(mine));
        assert_eq!(creds::require(System::Sls, None, None, "https://cn-hangzhou.log.aliyuncs.com").unwrap().secret.as_str(), "my-secret");
        let preview = preview_source(&pasted).unwrap();
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::from([("sls".to_owned(), compare::Side::File)]))).unwrap();
        assert_eq!(crate::sites::sls_settings(&db()).unwrap().default_project.as_deref(), Some("demo-project"));
        let key = creds::require(System::Sls, None, None, endpoint).unwrap();
        assert_eq!((key.username.as_deref(), key.secret.as_str(), key.token.as_deref().map(String::as_str)), (Some("ak-id"), "ak-secret-value", Some("sts-token-value")));

        // A file from before SLS leaves SLS here as it is; an AccessKey without its settings is refused before any write.
        let mut sections = document["sections"].as_object().unwrap().clone();
        let sites = section(&mut sections, "sites");
        sites.remove("slsSettings");
        sites.remove("credentialSystems");
        let path = root.join("before-sls.json");
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(creds::require(System::Sls, None, None, endpoint).unwrap().secret.as_str(), "ak-secret-value");
        section(&mut sections, "sites")["credentials"].as_array_mut().unwrap().push(json!({ "system": "sls", "username": "x", "secret": "y", "origin": "https://ap-southeast-1.log.aliyuncs.com:443" }));
        std::fs::write(&path, super::document(sections.clone()).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("slsSettings"));
        section(&mut sections, "sites").insert("slsSettings".into(), json!({ "endpoint": "http://evil.example" }));
        std::fs::write(&path, super::document(sections).to_string()).unwrap();
        assert!(super::preview(&path).unwrap_err().contains("slsSettings"));
        assert_eq!(creds::require(System::Sls, None, None, endpoint).unwrap().secret.as_str(), "ak-secret-value");
    });
}

/// CP · QAT's Vault default mount, as stored.
fn cp_qat_vault_mount() -> Option<String> {
    let sites = crate::sites::try_list_sites(&db()).unwrap();
    sites.iter().find(|s| s.key == "CP")?.environments.iter().find(|e| e.env == "QAT")?.vault_mount.clone()
}

#[test]
fn the_vault_default_mount_goes_with_its_environment_and_compares_on_its_own_line() {
    isolated("the_vault_default_mount_goes_with_its_environment_and_compares_on_its_own_line", |root| {
        seed();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let file: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(file["sections"]["sites"]["sites"][0]["environments"][0]["vaultMount"], "kv-a", "in the file, with its environment");
        crate::sites::set_vault_mount(&db(), "CP", "QAT", Some("kv-b")).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert_eq!(env.state, compare::State::Differs);
        assert!(env.here.as_ref().unwrap().contains(&compare::Line { key: "vaultMount".into(), text: "kv-b".into() }), "{:?}", env.here);
        assert!(env.file.as_ref().unwrap().contains(&compare::Line { key: "vaultMount".into(), text: "kv-a".into() }), "{:?}", env.file);
        // This machine's side picked: its default stays; nothing picked: the file's.
        let picks = BTreeMap::from([("env:CP/QAT".to_owned(), compare::Side::Here)]);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&picks)).unwrap();
        assert_eq!(cp_qat_vault_mount().as_deref(), Some("kv-b"));
        let preview = preview_source(&pasted).unwrap();
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(cp_qat_vault_mount().as_deref(), Some("kv-a"));
        // A file from before the default (no vaultMount) has none; one that is not a mount name is refused, nothing written.
        let mut older = file.clone();
        older["sections"]["sites"]["sites"][0]["environments"][0].as_object_mut().unwrap().remove("vaultMount");
        let path = root.join("older.json");
        std::fs::write(&path, older.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(cp_qat_vault_mount(), None);
        let mut bad = file;
        bad["sections"]["sites"]["sites"][0]["environments"][0]["vaultMount"] = json!("../sys");
        let path = root.join("bad.json");
        std::fs::write(&path, bad.to_string()).unwrap();
        assert!(super::preview(&path).is_err(), "refused at preview");
        assert_eq!(cp_qat_vault_mount(), None);
    });
}

/// CP · QAT's SLS 日志, as stored (`project/logstore`, in order).
fn cp_qat_sls() -> Vec<String> {
    crate::sites::sls_logstores(&db(), "CP", "QAT").unwrap().iter().map(|one| format!("{}/{}", one.project, one.logstore)).collect()
}

#[test]
fn an_environments_sls_logstores_go_with_it_and_compare_on_their_own_line() {
    isolated("an_environments_sls_logstores_go_with_it_and_compare_on_their_own_line", |root| {
        seed();
        let store = |p: &str, l: &str, r: Option<&str>| crate::sites::SiteSlsLogstore { project: p.into(), logstore: l.into(), region: r.map(Into::into) };
        crate::sites::add_sls_logstores(&mut db(), "CP", "QAT", &[store("qat-logs", "api-qat", Some("ap-southeast-1")), store("gateway-qat-logs", "edge", None)]).unwrap();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let file: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            file["sections"]["sites"]["sites"][0]["environments"][0]["slsLogstores"],
            json!([{ "project": "qat-logs", "logstore": "api-qat", "region": "ap-southeast-1" }, { "project": "gateway-qat-logs", "logstore": "edge", "region": null }]),
            "in the file, with its environment, in the owner's order"
        );
        // Changed here: the environment differs, on a line of its own.
        crate::sites::set_sls_logstores(&mut db(), "CP", "QAT", &[store("gateway-qat-logs", "edge", None)]).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert_eq!(env.state, compare::State::Differs);
        assert!(env.here.as_ref().unwrap().contains(&compare::Line { key: "slsLogstores".into(), text: "gateway-qat-logs/edge".into() }), "{:?}", env.here);
        assert!(env.file.as_ref().unwrap().contains(&compare::Line { key: "slsLogstores".into(), text: "qat-logs/api-qat@ap-southeast-1, gateway-qat-logs/edge".into() }), "{:?}", env.file);
        // This machine's side picked: its list stays; nothing picked: the file's, in its order.
        let picks = BTreeMap::from([("env:CP/QAT".to_owned(), compare::Side::Here)]);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&picks)).unwrap();
        assert_eq!(cp_qat_sls(), ["gateway-qat-logs/edge"]);
        let preview = preview_source(&pasted).unwrap();
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(cp_qat_sls(), ["qat-logs/api-qat", "gateway-qat-logs/edge"]);
        assert_eq!(crate::sites::sls_logstores(&db(), "CP", "QAT").unwrap()[0].region.as_deref(), Some("ap-southeast-1"), "with its region");
        // Only the region differs: still a difference the owner picks a side for.
        crate::sites::set_sls_logstores(&mut db(), "CP", "QAT", &[store("qat-logs", "api-qat", Some("us-west-1")), store("gateway-qat-logs", "edge", None)]).unwrap();
        let preview = preview_source(&pasted).unwrap();
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert_eq!(env.state, compare::State::Differs, "{:?} / {:?}", env.here, env.file);
        assert!(env.here.as_ref().unwrap().contains(&compare::Line { key: "slsLogstores".into(), text: "qat-logs/api-qat@us-west-1, gateway-qat-logs/edge".into() }), "{:?}", env.here);
        // A file from before SLS 日志 has none; one SLS would refuse is refused at preview, nothing written.
        let mut older = file.clone();
        older["sections"]["sites"]["sites"][0]["environments"][0].as_object_mut().unwrap().remove("slsLogstores");
        let path = root.join("older.json");
        std::fs::write(&path, older.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert!(cp_qat_sls().is_empty());
        for bad_one in [json!([{ "project": "Bad Project", "logstore": "x" }]), json!([{ "project": "ok-logs", "logstore": "a1" }, { "project": "ok-logs", "logstore": "a1" }])] {
            let mut bad = file.clone();
            bad["sections"]["sites"]["sites"][0]["environments"][0]["slsLogstores"] = bad_one.clone();
            let path = root.join("bad.json");
            std::fs::write(&path, bad.to_string()).unwrap();
            assert!(super::preview(&path).is_err(), "refused at preview: {bad_one}");
        }
        assert!(cp_qat_sls().is_empty());
    });
}

#[test]
fn an_environments_grafana_labels_go_with_it_and_compare_on_their_own_line() {
    isolated("an_environments_grafana_labels_go_with_it_and_compare_on_their_own_line", |root| {
        seed();
        let l = |n: &str, v: &str| crate::sites::grafana_labels::GrafanaLabel { name: n.into(), value: v.into() };
        let labels = || crate::sites::grafana_labels::grafana_labels(&db(), "CP", "QAT").unwrap();
        crate::sites::grafana_labels::set_grafana_labels(&mut db(), "CP", "QAT", &[l("Env", "QAT"), l("Project", "ORDERS")]).unwrap();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let file: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(file["sections"]["sites"]["sites"][0]["environments"][0]["grafanaLabels"], json!([{ "name": "Env", "value": "QAT" }, { "name": "Project", "value": "ORDERS" }]));
        crate::sites::grafana_labels::set_grafana_labels(&mut db(), "CP", "QAT", &[l("Env", "QAT")]).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert_eq!(env.state, compare::State::Differs);
        assert!(env.file.as_ref().unwrap().contains(&compare::Line { key: "grafanaLabels".into(), text: "Env=QAT, Project=ORDERS".into() }), "{:?}", env.file);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(labels(), [l("Env", "QAT"), l("Project", "ORDERS")]);
        // One the card would refuse is refused at preview.
        let mut bad = file.clone();
        bad["sections"]["sites"]["sites"][0]["environments"][0]["grafanaLabels"] = json!([{ "name": "1bad", "value": "x" }]);
        let path = root.join("bad.json");
        std::fs::write(&path, bad.to_string()).unwrap();
        assert!(super::preview(&path).is_err());
    });
}

#[test]
fn the_jenkins_time_zone_goes_with_the_jenkins_address() {
    isolated("the_jenkins_time_zone_goes_with_the_jenkins_address", |root| {
        seed();
        crate::sites::set_jenkins_url(&db(), Some("https://jenkins.example.invalid")).unwrap();
        crate::sites::set_jenkins_tag_offset(&db(), Some(-330)).unwrap();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let file: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(file["sections"]["sites"]["jenkinsTagOffsetMinutes"], json!(-330));
        crate::sites::set_jenkins_tag_offset(&db(), None).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let jenkins = preview.items.iter().find(|item| item.id == "jenkins").unwrap();
        assert_eq!(jenkins.state, compare::State::Differs, "{:?} / {:?}", jenkins.here, jenkins.file);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(crate::sites::jenkins_tag_offset(&db()), -330);
        let mut bad = file.clone();
        bad["sections"]["sites"]["jenkinsTagOffsetMinutes"] = json!(7);
        let path = root.join("bad.json");
        std::fs::write(&path, bad.to_string()).unwrap();
        assert!(super::preview(&path).is_err());
    });
}

/// Gap 2026-11-29: an unsaved REST request (a draft) is not exported, so neither is a secret only it uses: a file
/// exported with a draft open imports again.
#[test]
fn an_export_with_an_unsaved_rest_request_imports_again() {
    isolated("an_export_with_an_unsaved_rest_request_imports_again", |root| {
        seed();
        let mut conn = db();
        let draft = json!({ "id": "req_d1", "collectionId": "col1", "name": "/v1/pay", "auth": { "type": "bearer", "tokenHandleId": "col1::Pasted" } });
        crate::rest_store::apply(&mut conn, &[crate::rest_store::Change { kind: "drafts".into(), upserts: vec![draft], deletes: vec![] }]).unwrap();
        keychain().save(crate::rest::commands::KEYCHAIN_SERVICE, "col1::Pasted", "Bearer pasted-token").unwrap();
        let file = root.join("with-draft.json");
        export_to(&mut conn, &file, &[]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("pasted-token") && text.contains("rest-token"), "only the exported items' secrets");
        import_file(&mut db(), &file).unwrap();
    });
}

#[test]
fn the_idaas_sign_in_never_leaves_in_an_export_and_an_import_never_touches_it() {
    isolated("the_idaas_sign_in_never_leaves_in_an_export_and_an_import_never_touches_it", |root| {
        seed();
        let service = crate::ops::aliyun_idaas::SERVICE;
        let session = r#"{"refreshToken":"idaas-rt-sentinel-77","user":{"name":"idaas-user-sentinel"},"role":{"arn":"acs:ram::1:role/idaas-role-sentinel","accountName":"a","accountId":"1","templateName":"t","roleName":"r"}}"#;
        let config = r#"{"domain":"idaas-domain-sentinel.cloud-idaas.com","slsAuthMode":"idaas"}"#;
        keychain().save(service, "session", session).unwrap();
        keychain().save(service, "config", config).unwrap();
        let file = root.join("export.json");
        export_to(&mut db(), &file, &[]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        for secret in ["idaas-rt-sentinel-77", "idaas-user-sentinel", "idaas-role-sentinel", "idaas-domain-sentinel", service] {
            assert!(!text.contains(secret), "the export must not hold {secret}");
        }
        import_file(&mut db(), &empty_file(root)).unwrap();
        import_file(&mut db(), &file).unwrap();
        assert_eq!(keychain().get(service, "session").unwrap().as_deref(), Some(session));
        assert_eq!(keychain().get(service, "config").unwrap().as_deref(), Some(config));
    });
}

/// CP · QAT's 平台环境 and ways, as stored.
fn cp_qat_platform() -> (Option<crate::ops::platform::Link>, crate::ops::platform::Way, crate::ops::platform::Way) {
    let sites = crate::sites::try_list_sites(&db()).unwrap();
    let qat = sites.iter().find(|s| s.key == "CP").unwrap().environments.iter().find(|e| e.env == "QAT").unwrap().clone();
    (qat.platform, qat.vault_route, qat.argo_route)
}

#[test]
fn a_places_platform_link_and_ways_go_with_its_environment_and_compare_on_their_own_lines() {
    isolated("a_places_platform_link_and_ways_go_with_its_environment_and_compare_on_their_own_lines", |root| {
        use crate::ops::platform::{Link, Way};
        seed();
        // Not linked: nothing of it in the file (as a file from before it).
        let (_, plain) = export_text(&mut db(), &[]).unwrap();
        let plain: Value = serde_json::from_str(&plain).unwrap();
        let qat = &plain["sections"]["sites"]["sites"][0]["environments"][0];
        assert!(qat.get("platform").is_none() && qat.get("vaultRoute").is_none() && qat.get("argoRoute").is_none(), "{qat}");
        let link = Link { site: "alpha".into(), project: "alpha-shop".into(), env: "qat".into() };
        crate::sites::set_platform_route(&db(), "CP", "QAT", Some(&link), Way::Platform, Way::Direct).unwrap();
        let (_, text) = export_text(&mut db(), &[]).unwrap();
        let file: Value = serde_json::from_str(&text).unwrap();
        let qat = &file["sections"]["sites"]["sites"][0]["environments"][0];
        assert_eq!((qat["platform"].clone(), qat["vaultRoute"].clone(), qat.get("argoRoute")), (json!({ "site": "alpha", "project": "alpha-shop", "env": "qat" }), json!("platform"), None));
        // Changed here after the export: the compare shows both sides, each on its own line.
        crate::sites::set_platform_route(&db(), "CP", "QAT", None, Way::Direct, Way::Direct).unwrap();
        let pasted = Source::Pasted(text.clone().into_bytes());
        let preview = preview_source(&pasted).unwrap();
        let env = preview.items.iter().find(|item| item.id == "env:CP/QAT").unwrap();
        assert_eq!(env.state, compare::State::Differs);
        let file_lines = env.file.as_ref().unwrap();
        assert!(file_lines.contains(&compare::Line { key: "platform".into(), text: "alpha / alpha-shop / qat".into() }), "{file_lines:?}");
        assert!(file_lines.contains(&compare::Line { key: "vaultRoute".into(), text: "platform".into() }), "{file_lines:?}");
        assert!(!file_lines.iter().any(|l| l.key == "argoRoute"), "a 直连 way has no line");
        assert!(!env.here.as_ref().unwrap().iter().any(|l| l.key == "platform"), "{:?}", env.here);
        // This machine's side picked: unlinked stays; nothing picked: the file's link and ways.
        let picks = BTreeMap::from([("env:CP/QAT".to_owned(), compare::Side::Here)]);
        import_picked(&mut db(), &pasted, &preview.digest, Some(&picks)).unwrap();
        assert_eq!(cp_qat_platform(), (None, Way::Direct, Way::Direct));
        let preview = preview_source(&pasted).unwrap();
        import_picked(&mut db(), &pasted, &preview.digest, Some(&BTreeMap::new())).unwrap();
        assert_eq!(cp_qat_platform(), (Some(link.clone()), Way::Platform, Way::Direct));
        // A v2 file keeps them for an environment here.
        let v2 = root.join("v2.json");
        std::fs::write(&v2, json!({ "kind": "penguin-settings", "version": 2, "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "vaultUrl": null }] }] }).to_string()).unwrap();
        import_file(&mut db(), &v2).unwrap();
        assert_eq!(cp_qat_platform(), (Some(link.clone()), Way::Platform, Way::Direct));
        // A file from before them: unlinked, 直连.
        let mut older = file.clone();
        let place = older["sections"]["sites"]["sites"][0]["environments"][0].as_object_mut().unwrap();
        place.remove("platform");
        place.remove("vaultRoute");
        let path = root.join("older.json");
        std::fs::write(&path, older.to_string()).unwrap();
        import_file(&mut db(), &path).unwrap();
        assert_eq!(cp_qat_platform(), (None, Way::Direct, Way::Direct));
        // 经过平台 with no 平台环境, or a 平台环境 that is not plain text: refused at preview, nothing written.
        for (key, value) in [("platform", Value::Null), ("platform", json!({ "site": "alpha", "project": " alpha-shop", "env": "qat" })), ("platform", json!({ "site": "alpha", "project": "alpha-shop" }))] {
            let mut bad = file.clone();
            bad["sections"]["sites"]["sites"][0]["environments"][0][key] = value.clone();
            let path = root.join("bad.json");
            std::fs::write(&path, bad.to_string()).unwrap();
            assert!(super::preview(&path).is_err(), "refused: {value}");
        }
        assert_eq!(cp_qat_platform(), (None, Way::Direct, Way::Direct));
    });
}

/// rules-10: a file's platform link refused in one language (English, naming the file's fields, as every other field
/// refusal here; the page's sentence above it is in the UI's language), never Chinese words in an English sentence.
#[test]
fn a_bad_platform_link_is_refused_in_one_language() {
    let env = |more: Value| -> SiteEnvIn {
        let mut env = json!({ "env": "UAT" });
        env.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        serde_json::from_value(env).unwrap()
    };
    let no_link = platform_in(&env(json!({ "vaultRoute": "platform" }))).unwrap_err();
    assert_eq!(no_link, "platform link of UAT: vaultRoute or argoRoute \"platform\" needs a platform link (platform)");
    let spaced = platform_in(&env(json!({ "platform": { "site": "alpha ", "project": "shop", "env": "uat" }, "argoRoute": "platform" }))).unwrap_err();
    assert_eq!(spaced, "platform link of UAT: platform.site must be 1 to 64 characters of plain text");
    for refusal in [no_link, spaced] {
        assert!(refusal.is_ascii(), "{refusal}");
    }
    assert!(platform_in(&env(json!({ "platform": { "site": "alpha", "project": "shop", "env": "uat" }, "vaultRoute": "platform" }))).is_ok());
    assert!(platform_in(&env(json!({}))).is_ok());
}
