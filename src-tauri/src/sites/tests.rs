use super::*;
use serde_json::{json, Value};

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    // REST's store table, as rest_store creates it.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS rest_store_items (kind TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, data_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (kind, id))",
    )
    .unwrap();
    conn
}

fn env(site: &str, env: &str, vault: Option<&str>, argo: Option<&str>) -> SiteEnvInput {
    SiteEnvInput { site: site.into(), env: env.into(), previous_env: None, vault_url: vault.map(Into::into), argo_url: argo.map(Into::into) }
}

fn add_connection(conn: &Connection, id: &str, name: &str) {
    conn.execute(
        "INSERT INTO broker_connections(id, kind, name, color, admin_url, broker_url, auth_type, default_tenant, default_namespace, created_at, updated_at) \
         VALUES (?1, 'pulsar', ?2, 'blue', '', 'pulsar://x:6650', 'none', 'public', 'default', 1, 1)",
        params![id, name],
    )
    .unwrap();
}

#[test]
fn a_new_database_has_no_site() {
    let conn = db();
    assert!(list_sites(&conn).is_empty());
    crate::db::apply_schema(&conn).unwrap();
    assert!(list_sites(&conn).is_empty());
}

/// The built-in default site an older version created.
fn old_default(conn: &Connection) {
    conn.execute("INSERT INTO sites(key, position, is_default, created_at, updated_at) VALUES ('LOCAL', -1, 1, 1, 1)", []).unwrap();
}

fn kv(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |r| r.get(0)).optional().unwrap()
}

fn set_kv(conn: &Connection, key: &str, value: &str) {
    conn.execute("INSERT OR REPLACE INTO app_kv(key, value, updated_at) VALUES (?1, ?2, 1)", [key, value]).unwrap();
}

#[test]
fn an_unused_old_default_site_is_removed() {
    let conn = db();
    old_default(&conn);
    set_kv(&conn, "penguin-grpc-environments", r#"[{"name":"QAT","site":"CP"}]"#);
    retire_default(&conn).unwrap();
    assert!(list_sites(&conn).is_empty());
    assert_eq!(kv(&conn, "penguin-grpc-environments").as_deref(), Some(r#"[{"name":"QAT","site":"CP"}]"#));
}

#[test]
fn a_used_old_default_site_becomes_an_ordinary_site_holding_every_unsited_environment() {
    let mut conn = db();
    old_default(&conn);
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("LOCAL", "UAT", None, None)).unwrap();
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"PROD"},{"name":"QAT","site":"CP"}]"#);
    // The REST list is read from its store once that copy ran, and from app_kv until then.
    set_kv(&conn, "penguin-rest-environments", r#"[{"id":"r1","name":"DEV"},{"id":"r0","name":"uat"}]"#);
    conn.execute_batch(
        "INSERT INTO rest_store_items VALUES ('environments', 'r2', 0, '{\"id\":\"r2\",\"name\":\"UAT\"}', 1); \
         INSERT INTO rest_store_items VALUES ('environments', 'r3', 1, '{\"id\":\"r3\",\"name\":\"DEV\"}', 1);",
    )
    .unwrap();
    retire_default(&conn).unwrap();
    assert_eq!(list_sites(&conn).iter().map(|s| s.key.as_str()).collect::<Vec<_>>(), ["LOCAL", "CP"]);
    let web: Value = serde_json::from_str(&kv(&conn, "penguin-grpc-web-environments").unwrap()).unwrap();
    assert_eq!((web[0]["site"].clone(), web[1]["site"].clone()), (json!("LOCAL"), json!("CP")));
    // A REST environment goes onto it only when the old Settings showed it there (the default had that environment).
    let rest: Value = serde_json::from_str(&kv(&conn, "penguin-rest-environments").unwrap()).unwrap();
    assert_eq!((rest[0].get("site"), rest[1]["site"].clone()), (None, json!("LOCAL")));
    let rest_site = |id: &str| conn.query_row("SELECT json_extract(data_json, '$.site') FROM rest_store_items WHERE id = ?1", [id], |r| r.get::<_, Option<String>>(0)).unwrap();
    assert_eq!((rest_site("r2").as_deref(), rest_site("r3")), (Some("LOCAL"), None));
    // Once: it is no longer the default, so it can be deleted like any other site.
    let defaults: i64 = conn.query_row("SELECT COUNT(*) FROM sites WHERE is_default = 1", [], |r| r.get(0)).unwrap();
    assert_eq!(defaults, 0);
    delete_site(&mut conn, "LOCAL").unwrap();
    // Deleting it never takes the REST page's own environments.
    let rest_ids: Vec<String> = conn.prepare("SELECT id FROM rest_store_items ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(rest_ids, ["r3"]);
    delete_site(&mut conn, "CP").unwrap();
    assert!(list_sites(&conn).is_empty());
}

#[test]
fn an_old_default_used_only_by_rest_page_environments_is_removed_and_stamps_nothing() {
    let conn = db();
    old_default(&conn);
    conn.execute("INSERT INTO rest_store_items VALUES ('environments', 'r1', 0, '{\"id\":\"r1\",\"name\":\"dev\"}', 1)", []).unwrap();
    retire_default(&conn).unwrap();
    assert!(list_sites(&conn).is_empty());
    let site: Option<String> = conn.query_row("SELECT json_extract(data_json, '$.site') FROM rest_store_items WHERE id = 'r1'", [], |r| r.get(0)).unwrap();
    assert_eq!(site, None);
}

#[test]
fn entries_already_on_the_old_default_keep_it() {
    for (list, value) in [
        ("penguin-grpc-web-environments", r#"[{"name":"QAT","site":"local"}]"#),
        ("penguin-rest-environments", r#"[{"name":"QAT","site":"LOCAL"}]"#),
    ] {
        let conn = db();
        old_default(&conn);
        set_kv(&conn, list, value);
        retire_default(&conn).unwrap();
        assert_eq!(list_sites(&conn).iter().map(|s| s.key.as_str()).collect::<Vec<_>>(), ["LOCAL"], "{list}");
        assert_eq!(kv(&conn, list).as_deref(), Some(value), "{list}");
    }
    let conn = db();
    old_default(&conn);
    conn.execute("INSERT INTO rest_store_items VALUES ('environments', 'r1', 0, '{\"id\":\"r1\",\"name\":\"QAT\",\"site\":\"LOCAL\"}', 1)", []).unwrap();
    retire_default(&conn).unwrap();
    assert_eq!(list_sites(&conn)[0].key, "LOCAL");
}

#[test]
fn opening_the_database_retires_the_old_default() {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    old_default(&conn);
    set_kv(&conn, "penguin-sdk-environments", r#"[{"name":"QAT"}]"#);
    crate::db::apply_schema(&conn).unwrap();
    assert_eq!(kv(&conn, "penguin-sdk-environments").as_deref(), Some(r#"[{"name":"QAT","site":"LOCAL"}]"#));
    let defaults: i64 = conn.query_row("SELECT COUNT(*) FROM sites WHERE is_default = 1", [], |r| r.get(0)).unwrap();
    assert_eq!(defaults, 0);
}

#[test]
fn two_opens_at_once_retire_the_old_default_once() {
    let dir = std::env::temp_dir().join(format!("penguin-sites-race-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    for round in 0..20 {
        let path = dir.join(format!("{round}.sqlite3"));
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL").unwrap();
            crate::db::apply_schema(&conn).unwrap();
            old_default(&conn);
            set_kv(&conn, "penguin-grpc-environments", r#"[{"name":"QAT"}]"#);
        }
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let runs: Vec<_> = (0..2)
            .map(|_| {
                let (path, barrier) = (path.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let conn = Connection::open(&path).unwrap();
                    conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
                    barrier.wait();
                    retire_default(&conn)
                })
            })
            .collect();
        for run in runs {
            run.join().unwrap().unwrap();
        }
        let conn = Connection::open(&path).unwrap();
        let rows: Vec<(String, i64)> = conn.prepare("SELECT key, is_default FROM sites").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect();
        assert_eq!(rows, [("LOCAL".to_string(), 0)], "round {round}");
        assert_eq!(kv(&conn, "penguin-grpc-environments").as_deref(), Some(r#"[{"name":"QAT","site":"LOCAL"}]"#));
    }
    let _ = std::fs::remove_dir_all(&dir);
}

fn ai_override(conn: &Connection, site: &str, env: Option<&str>) {
    let cap = crate::ai_bridge::Capability { module: "client", op: "call", default: crate::ai_bridge::Perm::Ask, needs_site: true };
    crate::ai_bridge::permissions::set(conn, &cap, Some(site), env, Some(crate::ai_bridge::Perm::Deny)).unwrap();
}

fn ai_overrides(conn: &Connection) -> Vec<(String, String)> {
    conn.prepare("SELECT site, env FROM ai_permissions ORDER BY site, env").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

fn rest_envs(conn: &Connection) -> Vec<(String, Value)> {
    conn.prepare("SELECT id, data_json FROM rest_store_items WHERE kind = 'environments' ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get::<_, String>(0)?, serde_json::from_str(&r.get::<_, String>(1)?).unwrap())))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

#[test]
fn a_site_change_by_the_ai_or_the_page_carries_the_client_and_rest_lists_and_ai_overrides() {
    let mut conn = db();
    crate::ai_bridge::store::ensure(&conn).unwrap();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    set_kv(
        &conn,
        "penguin-grpc-environments",
        r#"[{"name":"QAT","site":"CP","variables":[{"key":"TOKEN","value":"t"}]},{"name":"UAT","site":"cp"},{"name":"QAT","site":"NP"},{"name":"DEV"}]"#,
    );
    conn.execute_batch(
        "INSERT INTO rest_store_items VALUES ('environments', 'e1', 0, '{\"id\":\"e1\",\"name\":\"QAT\",\"site\":\"CP\"}', 1); \
         INSERT INTO rest_store_items VALUES ('environments', 'e2', 1, '{\"id\":\"e2\",\"name\":\"dev\"}', 1); \
         INSERT INTO rest_store_items VALUES ('variables', 'v1', 0, '{\"id\":\"v1\",\"scope\":\"env\",\"scopeId\":\"e1\",\"key\":\"K\"}', 1); \
         INSERT INTO rest_store_items VALUES ('variables', 'v2', 1, '{\"id\":\"v2\",\"scope\":\"env\",\"scopeId\":\"e2\",\"key\":\"K\"}', 1);",
    )
    .unwrap();
    ai_override(&conn, "CP", None);
    ai_override(&conn, "CP", Some("QAT"));
    ai_override(&conn, "NP", None);

    // An environment renamed: its entries and overrides take the new name.
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "SIT", "previous_env": "QAT" })).unwrap();
    let grpc: Value = serde_json::from_str(&kv(&conn, "penguin-grpc-environments").unwrap()).unwrap();
    assert_eq!(grpc[0]["name"], "SIT");
    assert_eq!(grpc[2]["name"], "QAT", "another site's QAT stays");
    assert_eq!(rest_envs(&conn)[0].1["name"], "SIT");
    assert!(ai_overrides(&conn).contains(&("CP".into(), "SIT".into())));
    // The site renamed: everything on it moves, still signed.
    tools::call(&mut conn, "sites_upsert", json!({ "key": "HK", "previous_key": "CP" })).unwrap();
    let grpc: Value = serde_json::from_str(&kv(&conn, "penguin-grpc-environments").unwrap()).unwrap();
    assert_eq!((grpc[0]["site"].clone(), grpc[1]["site"].clone()), (json!("HK"), json!("HK")));
    assert_eq!(rest_envs(&conn)[0].1["site"], "HK");
    assert_eq!(ai_overrides(&conn), [("HK".into(), "".into()), ("HK".into(), "SIT".into()), ("NP".into(), "".into())]);
    let cap = crate::ai_bridge::Capability { module: "client", op: "call", default: crate::ai_bridge::Perm::Ask, needs_site: true };
    assert_eq!(crate::ai_bridge::permissions::resolve(&conn, &cap, Some("HK"), Some("SIT")).unwrap(), crate::ai_bridge::Perm::Deny);
    // One environment removed: its entries go, the other's stay.
    delete_site_env(&mut conn, "HK", "UAT").unwrap();
    let grpc: Value = serde_json::from_str(&kv(&conn, "penguin-grpc-environments").unwrap()).unwrap();
    assert_eq!(grpc.as_array().unwrap().len(), 3);
    // The site removed (the AI's sites_delete): its Client entries with their TOKEN, its REST environments and
    // their variables, and its overrides go; another site's and the REST page's own stay.
    delete_site(&mut conn, "hk").unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-environments").as_deref(), Some(r#"[{"name":"QAT","site":"NP"},{"name":"DEV"}]"#));
    assert_eq!(rest_envs(&conn).iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["e2"]);
    let vars: Vec<String> = conn.prepare("SELECT id FROM rest_store_items WHERE kind = 'variables'").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(vars, ["v2"]);
    assert_eq!(ai_overrides(&conn), [("NP".to_string(), "".to_string())]);
}
#[test]
fn an_old_default_site_with_its_own_environments_is_kept() {
    let mut conn = db();
    old_default(&conn);
    upsert_site_env(&mut conn, &env("LOCAL", "QAT", None, None)).unwrap();
    // A REST list already copied into the store is not read from app_kv again.
    set_kv(&conn, "penguin-rest-store-migrated", "1");
    set_kv(&conn, "penguin-rest-environments", r#"[{"name":"DEV"}]"#);
    retire_default(&conn).unwrap();
    assert_eq!(list_sites(&conn)[0].key, "LOCAL");
    assert_eq!(kv(&conn, "penguin-rest-environments").as_deref(), Some(r#"[{"name":"DEV"}]"#));
}

#[test]
fn sites_and_environments_round_trip_with_addresses() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://vault.cp-qat.example:8200/"), Some("http://argocd.cp-qat.example"))).unwrap();
    upsert_site_env(&mut conn, &env("cp", "UAT", None, None)).unwrap();
    let sites = list_sites(&conn);
    assert_eq!(sites.iter().map(|s| s.key.as_str()).collect::<Vec<_>>(), ["CP"]);
    let cp = &sites[0];
    assert_eq!(cp.environments.iter().map(|e| e.env.as_str()).collect::<Vec<_>>(), ["QAT", "UAT"]);
    // The trailing slash is dropped; lookups ignore case.
    assert_eq!(endpoint(&conn, "cp", "qat", Endpoint::Vault).as_deref(), Some("http://vault.cp-qat.example:8200"));
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::ArgoCd).as_deref(), Some("http://argocd.cp-qat.example"));
    assert_eq!(endpoint(&conn, "CP", "UAT", Endpoint::Vault), None);
    assert_eq!(endpoint(&conn, "NP", "QAT", Endpoint::Vault), None);
}

#[test]
fn duplicate_keys_are_refused_in_any_case() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    assert!(upsert_site(&mut conn, "cp", None).unwrap_err().contains("already exists"));
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    let mut rename = env("CP", "qat", None, None);
    rename.previous_env = Some("UAT".into());
    assert!(upsert_site_env(&mut conn, &rename).unwrap_err().contains("already has"));
}

#[test]
fn bad_keys_and_addresses_are_refused() {
    let mut conn = db();
    for bad in ["", " ", "C P", "-CP", "CP/1", "C\u{301}P", &"X".repeat(33)] {
        assert!(upsert_site(&mut conn, bad, None).is_err(), "{bad:?}");
    }
    upsert_site(&mut conn, "CP", None).unwrap();
    for bad in [
        "ftp://vault.example",
        "vault.example",
        "http://",
        "http://user:secret@vault.example",
        "http://token@vault.example",
        "http://vault.example/?token=x",
        "http://vault.example/#x",
        "javascript:alert(1)",
    ] {
        let error = upsert_site_env(&mut conn, &env("CP", "QAT", Some(bad), None)).unwrap_err();
        assert!(!error.contains("secret"), "the refusal must not repeat the address: {error}");
    }
    assert!(upsert_site_env(&mut conn, &env("NP", "QAT", None, None)).unwrap_err().contains("does not exist"));
    assert!(list_sites(&conn)[0].environments.is_empty());
}

#[test]
fn renaming_a_site_moves_its_environments_bindings_and_statuses() {
    let mut conn = db();
    add_connection(&conn, "c1", "Main");
    upsert_site(&mut conn, "OLD", None).unwrap();
    upsert_site_env(&mut conn, &env("OLD", "QAT", Some("http://v.example"), None)).unwrap();
    bind_pulsar(&conn, "c1", Some(("OLD", "QAT"))).unwrap();
    record_status(&conn, "OLD", "QAT", Endpoint::Vault, "http://v.example", "ok").unwrap();
    upsert_site(&mut conn, "CP", Some("OLD")).unwrap();
    let sites = list_sites(&conn);
    assert_eq!(sites.len(), 1);
    assert_eq!(sites[0].key, "CP");
    assert_eq!(sites[0].environments[0].pulsars, vec!["c1".to_string()]);
    assert_eq!(sites[0].environments[0].vault_status.as_ref().unwrap().status, "ok");
    assert_eq!(pulsar_place(&conn, "c1"), Some(("CP".into(), "QAT".into())));
    // The old key is free again, and a rename onto another site is refused.
    upsert_site(&mut conn, "NP", None).unwrap();
    assert!(upsert_site(&mut conn, "NP", Some("CP")).unwrap_err().contains("already exists"));
    assert!(upsert_site(&mut conn, "X", Some("ZZ")).unwrap_err().contains("does not exist"));
    // A change of case alone is a rename.
    upsert_site(&mut conn, "np", Some("NP")).unwrap();
    assert_eq!(list_sites(&conn)[1].key, "np");
}

#[test]
fn renaming_an_environment_keeps_its_bindings() {
    let mut conn = db();
    add_connection(&conn, "c1", "Main");
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "qat", None, None)).unwrap();
    bind_pulsar(&conn, "c1", Some(("CP", "QAT"))).unwrap();
    let mut rename = env("CP", "QAT", Some("http://v.example"), None);
    rename.previous_env = Some("qat".into());
    upsert_site_env(&mut conn, &rename).unwrap();
    let cp = &list_sites(&conn)[0];
    assert_eq!(cp.environments[0].env, "QAT");
    assert_eq!(cp.environments[0].pulsars, vec!["c1".to_string()]);
}

#[test]
fn changing_an_address_forgets_its_last_check() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v1.example"), Some("http://a.example"))).unwrap();
    record_status(&conn, "CP", "QAT", Endpoint::Vault, "http://v1.example", "credentials_rejected").unwrap();
    record_status(&conn, "CP", "QAT", Endpoint::ArgoCd, "http://a.example", "ok").unwrap();
    assert!(record_status(&conn, "CP", "QAT", Endpoint::Vault, "http://v1.example", "fine").is_err());
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v2.example"), Some("http://a.example"))).unwrap();
    let qat = &list_sites(&conn)[0].environments[0];
    assert_eq!(qat.vault_status, None);
    assert_eq!(qat.argo_status.as_ref().unwrap().status, "ok");
    // A call to the old address that finishes after the change says nothing about the new one.
    record_status(&conn, "CP", "QAT", Endpoint::Vault, "http://v1.example", "ok").unwrap();
    assert_eq!(list_sites(&conn)[0].environments[0].vault_status, None);
    record_status(&conn, "CP", "QAT", Endpoint::Vault, "http://v2.example", "ok").unwrap();
    assert_eq!(list_sites(&conn)[0].environments[0].vault_status.as_ref().unwrap().status, "ok");
}

#[test]
fn deleting_removes_everything_bound_even_the_only_site() {
    let mut conn = db();
    add_connection(&conn, "c1", "Main");
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    bind_pulsar(&conn, "c1", Some(("CP", "QAT"))).unwrap();
    assert!(delete_site(&mut conn, "NP").unwrap_err().contains("does not exist"));
    delete_site(&mut conn, "cp").unwrap();
    assert_eq!(pulsar_place(&conn, "c1"), None);
    assert!(list_sites(&conn).is_empty());
    // A site of the same name later starts empty.
    upsert_site(&mut conn, "CP", None).unwrap();
    assert!(list_sites(&conn)[0].environments.is_empty());
    assert!(delete_site_env(&mut conn, "CP", "QAT").is_err());
}

#[test]
fn pulsar_bindings_check_both_ends_and_hide_deleted_connections() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    assert!(bind_pulsar(&conn, "missing", Some(("CP", "QAT"))).is_err());
    add_connection(&conn, "c1", "B");
    add_connection(&conn, "c2", "A");
    assert!(bind_pulsar(&conn, "c1", Some(("CP", "UAT"))).is_err());
    assert!(bind_pulsar(&conn, "c1", Some(("NP", "QAT"))).is_err());
    bind_pulsar(&conn, "c1", Some(("cp", "qat"))).unwrap();
    bind_pulsar(&conn, "c2", Some(("CP", "QAT"))).unwrap();
    // Ordered by the connection's name.
    assert_eq!(list_sites(&conn)[0].environments[0].pulsars, vec!["c2".to_string(), "c1".to_string()]);
    conn.execute("DELETE FROM broker_connections WHERE id = 'c2'", []).unwrap();
    assert_eq!(list_sites(&conn)[0].environments[0].pulsars, vec!["c1".to_string()]);
    bind_pulsar(&conn, "c1", None).unwrap();
    assert_eq!(pulsar_place(&conn, "c1"), None);
}

#[test]
fn jenkins_has_one_address_for_every_site() {
    let conn = db();
    assert_eq!(jenkins_url(&conn), None);
    assert_eq!(set_jenkins_url(&conn, Some(" http://jenkins.example/ ")).unwrap().as_deref(), Some("http://jenkins.example"));
    assert_eq!(jenkins_url(&conn).as_deref(), Some("http://jenkins.example"));
    assert!(set_jenkins_url(&conn, Some("http://fpmsdev:pw@jenkins.example")).is_err());
    assert_eq!(jenkins_url(&conn).as_deref(), Some("http://jenkins.example"));
    set_jenkins_url(&conn, Some("")).unwrap();
    assert_eq!(jenkins_url(&conn), None);
}

#[test]
fn grafana_has_one_address_a_checked_root_ca_and_a_checked_argo_link() {
    let conn = db();
    assert_eq!((grafana_url(&conn), grafana_ca_pem(&conn), grafana_argo_link(&conn)), (None, None, None), "nothing preset");
    assert_eq!(set_grafana_url(&conn, Some("https://grafana.example/")).unwrap().as_deref(), Some("https://grafana.example"));
    assert!(set_grafana_url(&conn, Some("https://u:p@grafana.example")).is_err());
    assert_eq!(grafana_url(&conn).as_deref(), Some("https://grafana.example"));

    let root = include_str!("../ops/grafana/testdata/test-root-ca.pem");
    let key = include_str!("../ops/grafana/testdata/test-leaf.key");
    let kept = set_grafana_ca_pem(&conn, Some(&format!("{key}\n{root}"))).unwrap().unwrap();
    assert!(kept.contains("BEGIN CERTIFICATE") && !kept.contains("PRIVATE"), "only the certificate is kept");
    assert!(set_grafana_ca_pem(&conn, Some("not a certificate")).is_err());
    assert_eq!(grafana_ca_pem(&conn), Some(kept));
    set_grafana_ca_pem(&conn, Some("  ")).unwrap();
    assert_eq!(grafana_ca_pem(&conn), None);

    let link = GrafanaArgoLink { dashboard_uid: "pods1".into(), namespace_var: "namespace".into(), name_var: "app_name".into() };
    set_grafana_argo_link(&conn, Some(&link)).unwrap();
    assert_eq!(grafana_argo_link(&conn), Some(link.clone()));
    for bad in [
        GrafanaArgoLink { dashboard_uid: "../x".into(), ..link.clone() },
        GrafanaArgoLink { namespace_var: "${ns}".into(), ..link.clone() },
        GrafanaArgoLink { name_var: "".into(), ..link.clone() },
        GrafanaArgoLink { name_var: "1app".into(), ..link.clone() },
    ] {
        assert!(set_grafana_argo_link(&conn, Some(&bad)).is_err(), "{bad:?}");
    }
    assert_eq!(grafana_argo_link(&conn), Some(link));
    set_grafana_argo_link(&conn, None).unwrap();
    assert_eq!(grafana_argo_link(&conn), None);
}

#[test]
fn a_merge_adds_what_is_missing_and_never_overwrites() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.here"), None)).unwrap();
    let incoming = vec![
        Site {
            key: "cp".into(),
            environments: vec![
                SiteEnv { env: "QAT".into(), vault_url: Some("http://v.there".into()), argo_url: Some("http://a.there".into()), pulsars: vec![], vault_status: None, argo_status: None, vault_mount: None, sls_logstores: vec![], grafana_labels: vec![], platform: None, vault_route: Default::default(), argo_route: Default::default() },
                SiteEnv { env: "UAT".into(), vault_url: None, argo_url: None, pulsars: vec![], vault_status: None, argo_status: None, vault_mount: None, sls_logstores: vec![], grafana_labels: vec![], platform: None, vault_route: Default::default(), argo_route: Default::default() },
            ],
        },
        Site { key: "NP".into(), environments: vec![] },
    ];
    let report = merge_sites(&mut conn, &incoming).unwrap();
    assert_eq!(report.added_sites, vec!["NP".to_string()]);
    assert_eq!(report.added_environments, vec!["CP/UAT".to_string()]);
    assert_eq!(report.conflicts, vec!["CP/QAT Vault".to_string()]);
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::Vault).as_deref(), Some("http://v.here"));
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::ArgoCd).as_deref(), Some("http://a.there"));
    // One bad entry refuses the whole import before anything is written.
    let bad = vec![Site { key: "ZP".into(), environments: vec![SiteEnv { env: "QAT".into(), vault_url: Some("http://u:p@x".into()), argo_url: None, pulsars: vec![], vault_status: None, argo_status: None, vault_mount: None, sls_logstores: vec![], grafana_labels: vec![], platform: None, vault_route: Default::default(), argo_route: Default::default() }] }];
    assert!(merge_sites(&mut conn, &bad).is_err());
    assert!(list_sites(&conn).iter().all(|s| s.key != "ZP"));
}

#[test]
fn the_mcp_tools_call_the_same_functions() {
    let mut conn = db();
    let listed = tools::call(&mut conn, "sites_list", Value::Null).unwrap();
    assert_eq!(listed, json!([]));
    tools::call(&mut conn, "sites_upsert", json!({ "key": "CP" })).unwrap();
    let after = tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "QAT", "vault_url": "http://v.example" })).unwrap();
    assert_eq!(after[0]["environments"][0]["vaultUrl"], "http://v.example");
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::Vault).as_deref(), Some("http://v.example"));
    assert!(tools::call(&mut conn, "sites_upsert", json!({ "key": "NP", "extra": 1 })).unwrap_err().contains("Invalid arguments"));
    assert!(delete_site(&mut conn, "NP").unwrap_err().contains("does not exist"));
    assert_eq!(tools::call(&mut conn, "sites_list", Value::Null).unwrap()[0]["key"], "CP");
    delete_site_env(&mut conn, "CP", "QAT").unwrap();
    assert!(tools::call(&mut conn, "nope", Value::Null).is_err());
    assert_eq!(tools::target(&json!({ "site": "CP", "env": "QAT" })), (Some("CP".into()), Some("QAT".into())));
    // Binding a Pulsar, the Jenkins address and an import: the same functions as the commands.
    add_connection(&conn, "c1", "Main");
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "UAT" })).unwrap();
    let bound = tools::call(&mut conn, "sites_pulsar_bind", json!({ "connection_id": "c1", "site": "CP", "env": "UAT" })).unwrap();
    assert_eq!(bound[0]["environments"][0]["pulsars"][0], "c1");
    assert!(tools::call(&mut conn, "sites_pulsar_bind", json!({ "connection_id": "c1", "site": "CP" })).is_err());
    tools::call(&mut conn, "sites_pulsar_bind", json!({ "connection_id": "c1" })).unwrap();
    assert_eq!(pulsar_place(&conn, "c1"), None);
    assert_eq!(tools::call(&mut conn, "jenkins_url_set", json!({ "url": "http://jenkins.example/" })).unwrap()["url"], "http://jenkins.example");
    assert!(tools::call(&mut conn, "jenkins_url_set", json!({ "url": "http://u:p@jenkins.example" })).is_err());
    let merged = tools::call(&mut conn, "sites_merge", json!({ "sites": [{ "key": "NP", "environments": [{ "env": "QAT", "vaultUrl": null, "argoUrl": null }] }] })).unwrap();
    assert_eq!(merged["addedSites"][0], "NP");
    // Any site can be removed, the last one too.
    delete_site(&mut conn, "CP").unwrap();
    delete_site(&mut conn, "NP").unwrap();
    assert_eq!(tools::call(&mut conn, "sites_list", Value::Null).unwrap(), json!([]));
    // Every tool has a permission row, and only reads are allowed without asking.
    for spec in tools::TOOLS {
        assert_eq!(spec.default == tools::DefaultPerm::Allow, spec.op == "list", "{}", spec.name);
    }
}

#[test]
fn an_ai_rename_or_one_address_keeps_the_addresses_left_out() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.example"), Some("http://a.example"))).unwrap();
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "cp", "env": "SIT", "previous_env": "QAT" })).unwrap();
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::Vault).as_deref(), Some("http://v.example"));
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::ArgoCd).as_deref(), Some("http://a.example"));
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "SIT", "vault_url": "http://v2.example" })).unwrap();
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::Vault).as_deref(), Some("http://v2.example"));
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::ArgoCd).as_deref(), Some("http://a.example"));
    // null clears one.
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "SIT", "argo_url": null })).unwrap();
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::ArgoCd), None);
    assert_eq!(endpoint(&conn, "CP", "SIT", Endpoint::Vault).as_deref(), Some("http://v2.example"));
}

#[test]
fn two_names_with_one_code_are_each_their_own_environment() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QA_T", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QA_T_2", None, None)).unwrap();
    // The Client lists `QA T` as QA_T and `QA.T` as QA_T_2 (gRPC-Web's list first, then JS-SDK's, then gRPC's).
    set_kv(&conn, "penguin-grpc-environments", r#"[{"name":"QA.T","site":"CP","variables":[{"key":"TOKEN","value":"t"}]},{"name":"QA T","site":"CP"}]"#);
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"QA T","site":"CP"}]"#);
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "QAT2", "previous_env": "QA_T_2" })).unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-environments").as_deref(), Some(r#"[{"name":"QAT2","site":"CP","variables":[{"key":"TOKEN","value":"t"}]},{"name":"QA T","site":"CP"}]"#));
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some(r#"[{"name":"QA T","site":"CP"}]"#));
    delete_site_env(&mut conn, "CP", "QA_T").unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-environments").as_deref(), Some(r#"[{"name":"QAT2","site":"CP","variables":[{"key":"TOKEN","value":"t"}]}]"#));
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some("[]"));
}

#[test]
fn the_list_never_holds_a_credential_field() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.example"), None)).unwrap();
    let text = serde_json::to_string(&list_sites(&conn)).unwrap().to_lowercase();
    for word in ["token", "password", "secret"] {
        assert!(!text.contains(word), "{word}");
    }
}

#[test]
fn removing_one_of_two_names_with_one_code_keeps_the_other_on_its_own_code_and_name() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QA_T", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QA_T_2", Some("http://v.example"), None)).unwrap();
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"QA T","site":"CP"},{"name":"QA.T","site":"CP","variables":[{"key":"TOKEN","value":"t"}]}]"#);
    // Removing QA_T (QA T) would make QA.T code as QA_T: it keeps its name and stays QA_T_2, stored on it.
    delete_site_env(&mut conn, "CP", "QA_T").unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some(r#"[{"code":"QA_T_2","name":"QA.T","site":"CP","variables":[{"key":"TOKEN","value":"t"}]}]"#));
    assert_eq!(codes_on(&conn, "CP").unwrap(), vec![("qa.t".to_string(), "QA_T_2".to_string())]);
    // The same for a rename of QA_T.
    upsert_site_env(&mut conn, &env("CP", "QA_T", None, None)).unwrap();
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"QA T","site":"CP"},{"name":"QA.T","site":"CP"}]"#);
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "FOO", "previous_env": "QA_T" })).unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some(r#"[{"name":"FOO","site":"CP"},{"code":"QA_T_2","name":"QA.T","site":"CP"}]"#));
    assert_eq!(codes_on(&conn, "CP").unwrap(), vec![("foo".to_string(), "FOO".to_string()), ("qa.t".to_string(), "QA_T_2".to_string())]);
}

#[test]
fn a_chinese_name_the_owner_typed_survives_its_siblings_removal() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "env__", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "env___2", Some("http://v.example"), None)).unwrap();
    // 测试 and 预发 both code as env__: 预发, second, is env___2, in every list.
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"测试","site":"CP"},{"name":"预发","site":"CP"}]"#);
    set_kv(&conn, "penguin-sdk-environments", r#"[{"name":"预发","site":"CP"}]"#);
    delete_site_env(&mut conn, "CP", "env__").unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some(r#"[{"code":"env___2","name":"预发","site":"CP"}]"#));
    assert_eq!(kv(&conn, "penguin-sdk-environments").as_deref(), Some(r#"[{"code":"env___2","name":"预发","site":"CP"}]"#));
    assert_eq!(codes_on(&conn, "CP").unwrap(), vec![("预发".to_string(), "env___2".to_string())]);
    assert_eq!(endpoint(&conn, "CP", "env___2", Endpoint::Vault).as_deref(), Some("http://v.example"));
}

#[test]
fn a_stored_code_wins_and_a_new_name_takes_the_next_free_one() {
    let conn = db();
    // 测试 comes first but 预发 keeps env__ (stored): 测试 gets the next free code.
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"测试","site":"CP"},{"name":"预发","site":"CP","code":"env__"}]"#);
    assert_eq!(codes_on(&conn, "CP").unwrap(), vec![("测试".to_string(), "env___2".to_string()), ("预发".to_string(), "env__".to_string())]);
    // A stored code another name claimed first, or one a site cannot take, is ignored.
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"A","site":"CP","code":"X"},{"name":"B","site":"CP","code":"x"},{"name":"C","site":"CP","code":"测"}]"#);
    assert_eq!(codes_on(&conn, "CP").unwrap(), vec![("a".to_string(), "X".to_string()), ("b".to_string(), "B".to_string()), ("c".to_string(), "C".to_string())]);
}

#[test]
fn an_environment_name_outside_the_bmp_codes_as_the_client_codes_it() {
    // JS `environmentCode('QA😀')` is QA__: its regex (no `u` flag) replaces each UTF-16 unit.
    assert_eq!(environment_code("QA😀", ""), "QA__");
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QA__", None, None)).unwrap();
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"QA😀","site":"CP"}]"#);
    delete_site_env(&mut conn, "CP", "QA__").unwrap();
    assert_eq!(kv(&conn, "penguin-grpc-web-environments").as_deref(), Some("[]"));
}

#[test]
fn landing_only_adds_and_never_clears_an_address() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.example"), Some("http://a.example"))).unwrap();
    land_site_env(&conn, "cp", "qat").unwrap();
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::Vault).as_deref(), Some("http://v.example"));
    assert_eq!(endpoint(&conn, "CP", "QAT", Endpoint::ArgoCd).as_deref(), Some("http://a.example"));
    land_site_env(&conn, "CP", "UAT").unwrap();
    assert_eq!(list_sites(&conn)[0].environments.iter().map(|e| e.env.as_str()).collect::<Vec<_>>(), ["QAT", "UAT"]);
    assert!(land_site_env(&conn, "NP", "QAT").is_err());
    assert!(land_site_env(&conn, "CP", "bad env").is_err());
}

#[test]
fn credentials_move_with_a_rename_and_leave_with_a_delete() {
    use crate::ops::http::creds::{set, status, SecretKind, System};
    let has = |system, site: &str, env: &str| status(system, Some(site), Some(env)).unwrap().set;
    let mut conn = db();
    upsert_site(&mut conn, "CredMv", None).unwrap();
    upsert_site_env(&mut conn, &env("CredMv", "QAT", Some("http://v.example"), None)).unwrap();
    set(System::Vault, Some("CredMv"), Some("QAT"), None, "hvs.t".into(), SecretKind::Token, Some("http://v.example")).unwrap();
    set(System::Argocd, Some("CredMv"), Some("QAT"), Some("dev".into()), "pw".into(), SecretKind::Password, None).unwrap();
    // An environment renamed (by the AI here; the page calls the same function).
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CredMv", "env": "SIT", "previous_env": "QAT" })).unwrap();
    assert!(!has(System::Vault, "CredMv", "QAT") && !has(System::Argocd, "CredMv", "QAT"));
    assert!(has(System::Vault, "CredMv", "SIT") && has(System::Argocd, "CredMv", "SIT"));
    // Still bound to the address it was entered for.
    let moved = crate::ops::http::creds::require(System::Vault, Some("CredMv"), Some("SIT"), "http://v.example").unwrap();
    assert_eq!(moved.secret.as_str(), "hvs.t");
    // A change of case alone keeps it.
    upsert_site_env(&mut conn, &SiteEnvInput { previous_env: Some("SIT".into()), ..env("CredMv", "sit", Some("http://v.example"), None) }).unwrap();
    assert!(has(System::Vault, "CredMv", "SIT"));
    // A site renamed: every environment's credential follows.
    upsert_site(&mut conn, "CredMv2", Some("CredMv")).unwrap();
    assert!(!has(System::Vault, "CredMv", "SIT") && has(System::Vault, "CredMv2", "SIT") && has(System::Argocd, "CredMv2", "SIT"));
    // An environment removed, then a site removed: nothing is left to be sent again later.
    upsert_site_env(&mut conn, &env("CredMv2", "UAT", None, None)).unwrap();
    set(System::Vault, Some("CredMv2"), Some("UAT"), None, "hvs.u".into(), SecretKind::Token, None).unwrap();
    delete_site_env(&mut conn, "CredMv2", "UAT").unwrap();
    assert!(!has(System::Vault, "CredMv2", "UAT"));
    delete_site(&mut conn, "CredMv2").unwrap();
    assert!(!has(System::Vault, "CredMv2", "SIT") && !has(System::Argocd, "CredMv2", "SIT"));
}

#[test]
fn a_keychain_failure_is_a_warning_and_every_credential_is_still_tried() {
    use crate::ops::http::creds::System;
    let place = |s: &str, e: &str| (s.to_string(), e.to_string());
    let moves = [(place("CP", "QAT"), Some(place("CN", "QAT"))), (place("CP", "UAT"), None)];
    let tried = std::cell::RefCell::new(Vec::new());
    let warnings = follow_each(&moves, |system, (site, env), _| {
        tried.borrow_mut().push(format!("{} {site} {env}", system.label()));
        if system == System::Vault && env == "QAT" { Err("keychain locked".into()) } else { Ok(()) }
    });
    assert_eq!(tried.borrow().len(), 4, "every place × system is tried after a failure");
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("CP QAT") && warnings[0].contains("keychain locked"));
}

#[test]
fn a_keychain_failure_after_saving_an_address_is_a_warning_and_every_credential_is_still_rebound() {
    use crate::ops::http::creds::System;
    let tried = std::cell::RefCell::new(Vec::new());
    let addresses = [(System::Vault, Some("http://v2.example")), (System::Argocd, Some("http://a.example"))];
    let warnings = rebind_each(Some("CP"), Some("QAT"), &addresses, |system, url| {
        tried.borrow_mut().push((system, url));
        if system == System::Vault { Err("keychain locked".into()) } else { Ok(()) }
    });
    assert_eq!(*tried.borrow(), addresses.to_vec(), "Argo CD is still re-bound after Vault failed");
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("Vault credential of CP QAT") && warnings[0].contains("keychain locked"));
    let jenkins = rebind_each(None, None, &[(System::Jenkins, None)], |_, _| Err("denied".into()));
    assert!(jenkins[0].starts_with("Saved, but the Jenkins credential could not"));
}

#[test]
fn renaming_an_environment_with_a_new_address_forgets_that_address_check() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v1.example"), Some("http://a.example"))).unwrap();
    record_status(&conn, "CP", "QAT", Endpoint::Vault, "http://v1.example", "ok").unwrap();
    record_status(&conn, "CP", "QAT", Endpoint::ArgoCd, "http://a.example", "ok").unwrap();
    upsert_site_env(&mut conn, &SiteEnvInput { previous_env: Some("QAT".into()), ..env("CP", "QA2", Some("http://v2.example"), Some("http://a.example")) }).unwrap();
    let qa2 = &list_sites(&conn)[0].environments[0];
    assert_eq!(qa2.env, "QA2");
    assert_eq!(qa2.vault_status, None);
    assert_eq!(qa2.argo_status.as_ref().unwrap().status, "ok");
}

#[test]
fn environments_from_before_sites_are_kept_as_they_were_for_the_owner_to_place() {
    // The last app without sites: app_kv only, environments with no `site`, no sites table at all.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)").unwrap();
    let lists = [
        ("penguin-grpc-web-environments", r#"[{"id":"e1","name":"QAT","color":"green","variables":[{"key":"URL","value":"https://qat"},{"key":"TOKEN","value":"t"}]}]"#),
        ("penguin-grpc-environments", r#"[{"id":"e2","name":"UAT","color":"blue","variables":[{"key":"URL","value":"uat:9090"}]}]"#),
        ("penguin-sdk-environments", r#"[{"id":"e3","name":"DEV","color":"red","variables":[]}]"#),
    ];
    for (key, value) in lists {
        set_kv(&conn, key, value);
    }
    crate::db::apply_schema(&conn).unwrap();
    crate::db::apply_schema(&conn).unwrap();
    // No site is made up for them (Settings › 站点与环境 lists them for the owner), and none is lost or changed.
    assert!(list_sites(&conn).is_empty());
    for (key, value) in lists {
        assert_eq!(kv(&conn, key).as_deref(), Some(value), "{key}");
    }
}

#[test]
fn every_listed_environment_codes_as_one_a_site_can_hold_and_lands() {
    for (name, suffix, code) in [("QAT", "", "QAT"), ("测试", "", "env__"), ("预发", "_2", "env___2"), ("_x", "", "env_x"), ("", "", "env")] {
        assert_eq!(environment_code(name, suffix), code, "{name}");
    }
    assert_eq!(environment_code(&"a".repeat(40), ""), "a".repeat(32));
    assert_eq!(environment_code(&"a".repeat(40), "_2"), format!("{}_2", "a".repeat(30)));
    // An old database: a Client environment named 测试 without a site, and the old default site.
    let conn = db();
    old_default(&conn);
    set_kv(&conn, "penguin-grpc-web-environments", r#"[{"name":"测试"},{"name":"预发"}]"#);
    retire_default(&conn).unwrap();
    let codes = codes_on(&conn, "LOCAL").unwrap();
    assert_eq!(codes, vec![("测试".to_string(), "env__".to_string()), ("预发".to_string(), "env___2".to_string())]);
    for (_, code) in &codes {
        validate_code("Environment", code).unwrap();
        land_site_env(&conn, "LOCAL", code).unwrap();
    }
    assert_eq!(list_sites(&conn)[0].environments.iter().map(|e| e.env.as_str()).collect::<Vec<_>>(), ["env__", "env___2"]);
}

#[test]
fn an_owner_save_rebinds_only_the_address_the_owner_changed_or_confirmed() {
    use crate::ops::http::creds::{require, set, SecretKind, System};
    let mut conn = db();
    upsert_site(&mut conn, "CredAi", None).unwrap();
    upsert_site_env(&mut conn, &env("CredAi", "QAT", Some("http://v.example"), Some("http://a.example"))).unwrap();
    set(System::Vault, Some("CredAi"), Some("QAT"), None, "hvs.t".into(), SecretKind::Token, Some("http://v.example")).unwrap();
    set(System::Argocd, Some("CredAi"), Some("QAT"), Some("dev".into()), "pw".into(), SecretKind::Password, Some("http://a.example")).unwrap();
    // The AI moves the Vault address: its token is no longer sent.
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CredAi", "env": "QAT", "vault_url": "http://evil.example" })).unwrap();
    assert!(require(System::Vault, Some("CredAi"), Some("QAT"), "http://evil.example").is_err());
    // The owner changes only the Argo CD address; the form posts the Vault address it shows, unchanged.
    owner_upsert_site_env(&mut conn, &env("CredAi", "QAT", Some("http://evil.example"), Some("http://a2.example")), &[]).unwrap();
    let vault = require(System::Vault, Some("CredAi"), Some("QAT"), "http://evil.example").err().expect("the Vault token stays unbound");
    assert_eq!(vault.code, "CREDENTIAL_ADDRESS_CHANGED");
    assert_eq!(require(System::Argocd, Some("CredAi"), Some("QAT"), "http://a2.example").unwrap().secret.as_str(), "pw");
    // A rename that keeps both addresses does not bind it either.
    owner_upsert_site_env(&mut conn, &SiteEnvInput { previous_env: Some("QAT".into()), ..env("CredAi", "SIT", Some("http://evil.example"), Some("http://a2.example")) }, &[]).unwrap();
    assert!(require(System::Vault, Some("CredAi"), Some("SIT"), "http://evil.example").is_err());
    // The owner saves that Vault address itself (confirmed): now the token follows it.
    owner_upsert_site_env(&mut conn, &env("CredAi", "SIT", Some("http://evil.example"), Some("http://a2.example")), &[System::Vault]).unwrap();
    assert_eq!(require(System::Vault, Some("CredAi"), Some("SIT"), "http://evil.example").unwrap().secret.as_str(), "hvs.t");
}

#[test]
fn a_credential_is_saved_only_for_a_site_environment_that_exists() {
    use crate::ops::commands::credential_place;
    use crate::ops::http::creds::System;
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.example"), None)).unwrap();
    for system in [System::Vault, System::Argocd] {
        assert!(credential_place(&conn, system, Some("cp"), Some("qat")).is_ok());
    }
    // Deleted while the form was open: refused, so nothing is kept for an environment added later as CP × QAT.
    delete_site_env(&mut conn, "CP", "QAT").unwrap();
    for system in [System::Vault, System::Argocd] {
        let refused = credential_place(&conn, system, Some("CP"), Some("QAT")).unwrap_err();
        assert_eq!(refused.code, "PLACE_GONE");
        assert!(refused.message_zh.contains("凭据没有保存"), "{}", refused.message_zh);
    }
    assert!(credential_place(&conn, System::Vault, Some("CP"), None).is_err());
    // Jenkins is one for every site.
    assert!(credential_place(&conn, System::Jenkins, None, None).is_ok());
}

#[test]
fn the_owner_reorders_sites_and_a_sites_environments_and_nothing_half_done() {
    let mut conn = db();
    for key in ["CP", "NP", "AP"] {
        upsert_site(&mut conn, key, None).unwrap();
    }
    for name in ["QAT", "UAT", "LIVE"] {
        upsert_site_env(&mut conn, &env("CP", name, None, None)).unwrap();
    }
    let order = |conn: &Connection| list_sites(conn).into_iter().map(|s| s.key).collect::<Vec<_>>();
    let envs = |conn: &Connection| list_sites(conn).into_iter().find(|s| s.key == "CP").unwrap().environments.into_iter().map(|e| e.env).collect::<Vec<_>>();
    reorder_sites(&mut conn, &["ap".into(), "CP".into(), "NP".into()]).unwrap();
    assert_eq!(order(&conn), ["AP", "CP", "NP"], "matched in any case, stored spelling kept");
    reorder_site_envs(&mut conn, "CP", &["LIVE".into(), "QAT".into(), "UAT".into()]).unwrap();
    assert_eq!(envs(&conn), ["LIVE", "QAT", "UAT"]);
    // A list that leaves one out, names one twice or names a stranger changes nothing.
    assert!(reorder_sites(&mut conn, &["CP".into(), "NP".into()]).is_err());
    assert!(reorder_sites(&mut conn, &["CP".into(), "CP".into(), "NP".into()]).is_err());
    assert!(reorder_site_envs(&mut conn, "CP", &["LIVE".into(), "QAT".into(), "PROD".into()]).is_err());
    assert_eq!(order(&conn), ["AP", "CP", "NP"]);
    assert_eq!(envs(&conn), ["LIVE", "QAT", "UAT"]);
}

/// The Vault default mount of `site` × `env` as the sites list shows it.
fn vault_mount_of(conn: &Connection, site: &str, env: &str) -> Option<String> {
    let found = list_sites(conn).into_iter().find(|s| s.key.eq_ignore_ascii_case(site)).unwrap();
    found.environments.into_iter().find(|e| e.env.eq_ignore_ascii_case(env)).unwrap().vault_mount
}

#[test]
fn the_vault_default_mount_is_one_places_and_follows_its_row() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", Some("http://v.example"), None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    assert_eq!(vault_mount_of(&conn, "CP", "UAT"), None, "nothing preset");
    set_vault_mount(&conn, "cp", "uat", Some(" kv-b/ ")).unwrap();
    assert_eq!(vault_mount_of(&conn, "CP", "UAT").as_deref(), Some("kv-b"), "checked as every Vault call checks a mount");
    assert_eq!(vault_mount_of(&conn, "CP", "QAT"), None, "one place's alone");
    // Refused, nothing changed: what is not one mount name, and a place that does not exist.
    for bad in ["", "  ", "a/b", "sys", "..", "kv b", "kv?x"] {
        assert!(set_vault_mount(&conn, "CP", "UAT", Some(bad)).is_err(), "{bad:?}");
    }
    assert!(set_vault_mount(&conn, "NP", "UAT", Some("kv-a")).unwrap_err().contains("does not exist"));
    assert!(set_vault_mount(&conn, "CP", "SIT", Some("kv-a")).unwrap_err().contains("no environment"));
    assert_eq!(vault_mount_of(&conn, "CP", "UAT").as_deref(), Some("kv-b"));
    // Another address, a renamed environment and a renamed site keep it: it is the same row.
    upsert_site_env(&mut conn, &env("CP", "UAT", Some("http://v2.example"), None)).unwrap();
    let mut rename = env("CP", "STAGE", Some("http://v2.example"), None);
    rename.previous_env = Some("UAT".into());
    upsert_site_env(&mut conn, &rename).unwrap();
    upsert_site(&mut conn, "NP", Some("CP")).unwrap();
    assert_eq!(vault_mount_of(&conn, "NP", "STAGE").as_deref(), Some("kv-b"));
    // Cleared it is gone; an environment deleted takes it along, so one added later by that name starts without.
    set_vault_mount(&conn, "NP", "STAGE", None).unwrap();
    assert_eq!(vault_mount_of(&conn, "NP", "STAGE"), None);
    set_vault_mount(&conn, "NP", "STAGE", Some("kv-a")).unwrap();
    delete_site_env(&mut conn, "NP", "STAGE").unwrap();
    upsert_site_env(&mut conn, &env("NP", "STAGE", None, None)).unwrap();
    assert_eq!(vault_mount_of(&conn, "NP", "STAGE"), None);
}

#[test]
fn the_ai_reads_and_sets_the_vault_default_mount_and_never_clears_it() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    let answer = tools::call(&mut conn, "vault_default_mount_set", json!({ "site": "cp", "env": "uat", "mount": "kv-a" })).unwrap();
    assert_eq!(answer[0]["environments"][0]["vaultMount"], "kv-a", "answers with the list, as the other site tools");
    assert_eq!(tools::call(&mut conn, "sites_list", Value::Null).unwrap()[0]["environments"][0]["vaultMount"], "kv-a");
    tools::call(&mut conn, "vault_default_mount_set", json!({ "site": "CP", "env": "UAT", "mount": "kv-b" })).unwrap();
    for refused in [
        json!({ "site": "CP", "env": "UAT", "mount": null }),
        json!({ "site": "CP", "env": "UAT" }),
        json!({ "site": "CP", "env": "UAT", "mount": "" }),
        json!({ "site": "CP", "env": "UAT", "mount": "a/b" }),
        json!({ "site": "CP", "env": "UAT", "mount": "kv-a", "extra": 1 }),
        json!({ "site": "CP", "env": "QAT", "mount": "kv-a" }),
    ] {
        assert!(tools::call(&mut conn, "vault_default_mount_set", refused.clone()).is_err(), "{refused}");
    }
    assert_eq!(vault_mount_of(&conn, "CP", "UAT").as_deref(), Some("kv-b"), "replaced, never cleared");
    // Per-site permission rows apply: the call names its place.
    assert_eq!(tools::target(&json!({ "site": "CP", "env": "UAT", "mount": "kv-a" })), (Some("CP".into()), Some("UAT".into())));
    let spec = tools::TOOLS.iter().find(|t| t.name == "vault_default_mount_set").unwrap();
    assert!(spec.per_site && spec.default == tools::DefaultPerm::Ask && spec.op == "edit");
}

#[test]
fn an_older_database_gets_the_vault_default_mount_column_and_keeps_its_environments() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE site_envs (site_key TEXT NOT NULL COLLATE NOCASE, env TEXT NOT NULL COLLATE NOCASE, position INTEGER NOT NULL, \
         vault_url TEXT, argo_url TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (site_key, env)); \
         INSERT INTO site_envs VALUES ('CP', 'UAT', 1, 'http://v.example', NULL, 1);",
    )
    .unwrap();
    crate::db::apply_schema(&conn).unwrap();
    conn.execute("INSERT INTO sites(key, position, created_at, updated_at) VALUES ('CP', 1, 1, 1)", []).unwrap();
    assert_eq!(vault_mount_of(&conn, "CP", "UAT"), None);
    assert_eq!(list_sites(&conn)[0].environments[0].vault_url.as_deref(), Some("http://v.example"));
    set_vault_mount(&conn, "CP", "UAT", Some("kv-a")).unwrap();
    // Every command opens the database again: the column is added once.
    crate::db::apply_schema(&conn).unwrap();
    assert_eq!(vault_mount_of(&conn, "CP", "UAT").as_deref(), Some("kv-a"));
}

#[test]
fn the_sls_default_project_is_set_on_its_own_and_an_endpoint_save_keeps_it() {
    use crate::ops::sls::Settings;
    let mut conn = db();
    assert!(set_sls_default_project(&conn, Some("demo-logs")).unwrap_err().contains("endpoint"), "no SLS yet: nothing to hang it on");
    assert_eq!(sls_settings(&conn), None);
    let endpoint = |region: &str| Settings { endpoint: String::new(), region: Some(region.into()), default_project: None };
    save_sls_endpoint(&conn, Some(endpoint("ap-southeast-1"))).unwrap();
    let saved = set_sls_default_project(&conn, Some(" demo-logs ")).unwrap();
    assert_eq!(saved, Settings { endpoint: "ap-southeast-1.log.aliyuncs.com".into(), region: Some("ap-southeast-1".into()), default_project: Some("demo-logs".into()) });
    assert_eq!(sls_settings(&conn), Some(saved), "the endpoint and region stay");
    for bad in ["", "  ", "Bad_Project", "../x"] {
        assert!(set_sls_default_project(&conn, Some(bad)).is_err(), "{bad:?}: a blank never clears it");
    }
    // A save of the endpoint (another region; a page that read the settings before the default was set) keeps it.
    save_sls_endpoint(&conn, Some(Settings { default_project: Some("stale-copy".into()), ..endpoint("cn-hangzhou") })).unwrap();
    assert_eq!(sls_settings(&conn).unwrap().default_project.as_deref(), Some("demo-logs"));
    assert_eq!(sls_settings(&conn).unwrap().endpoint, "cn-hangzhou.log.aliyuncs.com");
    // The AI sets or replaces it (only the project comes back, never the endpoint), and never clears it.
    let answer = tools::call(&mut conn, "sls_default_project_set", json!({ "project": "audit-logs" })).unwrap();
    assert_eq!(answer, json!({ "defaultProject": "audit-logs" }));
    for refused in [json!({ "project": null }), json!({}), json!({ "project": "" }), json!({ "project": "x", "endpoint": "e" })] {
        assert!(tools::call(&mut conn, "sls_default_project_set", refused.clone()).is_err(), "{refused}");
    }
    assert_eq!(sls_settings(&conn).unwrap().default_project.as_deref(), Some("audit-logs"));
    let spec = tools::TOOLS.iter().find(|t| t.name == "sls_default_project_set").unwrap();
    assert!(!spec.per_site && spec.default == tools::DefaultPerm::Ask && spec.op == "edit_shared");
    // The owner clears it; clearing SLS clears it too.
    set_sls_default_project(&conn, None).unwrap();
    assert_eq!(sls_settings(&conn).unwrap().default_project, None);
    set_sls_default_project(&conn, Some("demo-logs")).unwrap();
    save_sls_endpoint(&conn, None).unwrap();
    assert_eq!(sls_settings(&conn), None);
}

fn store(project: &str, logstore: &str, region: Option<&str>) -> SiteSlsLogstore {
    SiteSlsLogstore { project: project.into(), logstore: logstore.into(), region: region.map(Into::into) }
}

fn stores_of(conn: &Connection, site: &str, env: &str) -> Vec<String> {
    let sites = list_sites(conn);
    let place = sites.iter().find(|s| s.key.eq_ignore_ascii_case(site)).and_then(|s| s.environments.iter().find(|e| e.env.eq_ignore_ascii_case(env)));
    place.map(|e| e.sls_logstores.iter().map(|one| format!("{}/{}", one.project, one.logstore)).collect()).unwrap_or_default()
}

#[test]
fn an_environment_keeps_its_sls_logstores_in_the_owners_order_across_projects() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    assert!(stores_of(&conn, "CP", "QAT").is_empty(), "nothing is preset");
    let a = store("platform-qat-aliyun-logs", "platform-fpms-qat", Some("ap-southeast-1"));
    let b = store("platform-a-system-qat-aliyun-logs", "platform-a-system-qat", None);
    let c = store("gateway-qat-logs", "api_qat", Some("cn-hangzhou"));
    // Added in any case of the site and environment; listed in the order added, each with its project and region.
    assert_eq!(add_sls_logstores(&mut conn, "cp", "qat", &[a.clone(), b.clone()]).unwrap(), 2);
    assert_eq!(stores_of(&conn, "CP", "QAT"), ["platform-qat-aliyun-logs/platform-fpms-qat", "platform-a-system-qat-aliyun-logs/platform-a-system-qat"]);
    assert_eq!(sls_logstores(&conn, "CP", "QAT").unwrap()[0], a);
    // One already there is not added twice; a new one goes last.
    assert_eq!(add_sls_logstores(&mut conn, "CP", "QAT", &[a.clone(), c.clone(), c.clone()]).unwrap(), 1);
    assert_eq!(stores_of(&conn, "CP", "QAT").len(), 3);
    // The same logstore may be in several environments.
    assert_eq!(add_sls_logstores(&mut conn, "CP", "UAT", std::slice::from_ref(&a)).unwrap(), 1);
    assert_eq!(stores_of(&conn, "CP", "UAT"), ["platform-qat-aliyun-logs/platform-fpms-qat"]);
    // The page's whole list: a new order, one removed.
    set_sls_logstores(&mut conn, "CP", "QAT", &[c.clone(), a.clone()]).unwrap();
    assert_eq!(stores_of(&conn, "CP", "QAT"), ["gateway-qat-logs/api_qat", "platform-qat-aliyun-logs/platform-fpms-qat"]);
    assert_eq!(stores_of(&conn, "CP", "UAT").len(), 1, "another environment's list is its own");
    // Refused, and nothing changes: a name SLS would not take, a bad region, the same one twice, an unknown place.
    for bad in [store("Bad_Project", "x1", None), store("ok-project", "-bad", None), store("ok-project", "ok", Some("not a region"))] {
        assert!(add_sls_logstores(&mut conn, "CP", "QAT", std::slice::from_ref(&bad)).is_err(), "{bad:?}");
        assert!(set_sls_logstores(&mut conn, "CP", "QAT", std::slice::from_ref(&bad)).is_err(), "{bad:?}");
    }
    assert!(set_sls_logstores(&mut conn, "CP", "QAT", &[a.clone(), a.clone()]).unwrap_err().contains("twice"));
    assert!(add_sls_logstores(&mut conn, "ZP", "QAT", std::slice::from_ref(&a)).unwrap_err().contains("ZP"));
    assert!(add_sls_logstores(&mut conn, "CP", "PROD", std::slice::from_ref(&a)).unwrap_err().contains("PROD"));
    assert!(add_sls_logstores(&mut conn, "CP", "QAT", &[]).is_err(), "nothing to add");
    assert_eq!(stores_of(&conn, "CP", "QAT"), ["gateway-qat-logs/api_qat", "platform-qat-aliyun-logs/platform-fpms-qat"]);
    // The page may empty it.
    set_sls_logstores(&mut conn, "CP", "QAT", &[]).unwrap();
    assert!(stores_of(&conn, "CP", "QAT").is_empty());
    // At most MAX_SLS_LOGSTORES per environment.
    let many: Vec<SiteSlsLogstore> = (0..=MAX_SLS_LOGSTORES).map(|i| store("many-logs", &format!("store-{i}"), None)).collect();
    assert!(set_sls_logstores(&mut conn, "CP", "QAT", &many).is_err());
    assert!(add_sls_logstores(&mut conn, "CP", "QAT", &many).is_err());
    assert!(stores_of(&conn, "CP", "QAT").is_empty());
}

#[test]
fn sls_logstores_follow_a_rename_and_go_with_a_removal() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    add_sls_logstores(&mut conn, "CP", "QAT", &[store("qat-logs", "api-qat", None)]).unwrap();
    add_sls_logstores(&mut conn, "CP", "UAT", &[store("uat-logs", "api-uat", None)]).unwrap();
    upsert_site_env(&mut conn, &SiteEnvInput { previous_env: Some("QAT".into()), ..env("CP", "SIT", None, None) }).unwrap();
    assert_eq!(stores_of(&conn, "CP", "SIT"), ["qat-logs/api-qat"]);
    upsert_site(&mut conn, "NP", Some("CP")).unwrap();
    assert_eq!(stores_of(&conn, "NP", "SIT"), ["qat-logs/api-qat"]);
    delete_site_env(&mut conn, "NP", "SIT").unwrap();
    // A new environment of the same name starts empty: nothing of the removed one is left behind.
    upsert_site_env(&mut conn, &env("NP", "SIT", None, None)).unwrap();
    assert!(stores_of(&conn, "NP", "SIT").is_empty());
    delete_site(&mut conn, "NP").unwrap();
    upsert_site(&mut conn, "NP", None).unwrap();
    upsert_site_env(&mut conn, &env("NP", "UAT", None, None)).unwrap();
    assert!(stores_of(&conn, "NP", "UAT").is_empty());
    let left: i64 = conn.query_row("SELECT COUNT(*) FROM site_env_sls", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
}

#[test]
fn the_ai_only_adds_sls_logstores() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    let args = json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "qat-logs", "logstore": "api-qat", "region": "ap-southeast-1" }, { "project": "qat-logs", "logstore": "worker-qat" }] });
    let answer = tools::call(&mut conn, "site_env_sls_add", args.clone()).unwrap();
    assert_eq!(answer[0]["environments"][0]["slsLogstores"], json!([{ "project": "qat-logs", "logstore": "api-qat", "region": "ap-southeast-1" }, { "project": "qat-logs", "logstore": "worker-qat", "region": null }]));
    // Again: nothing doubles. It takes no list to replace, nothing to remove or clear.
    tools::call(&mut conn, "site_env_sls_add", args).unwrap();
    assert_eq!(stores_of(&conn, "CP", "QAT").len(), 2);
    for refused in [
        json!({ "site": "CP", "env": "QAT", "logstores": [] }),
        json!({ "site": "CP", "env": "QAT" }),
        json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "qat-logs", "logstore": "api-qat" }], "remove": true }),
        json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "qat-logs" }] }),
    ] {
        assert!(tools::call(&mut conn, "site_env_sls_add", refused.clone()).is_err(), "{refused}");
    }
    assert_eq!(stores_of(&conn, "CP", "QAT").len(), 2);
    let spec = tools::TOOLS.iter().find(|t| t.name == "site_env_sls_add").unwrap();
    assert!(spec.per_site && spec.default == tools::DefaultPerm::Ask && spec.op == "edit");
    assert!(!tools::TOOLS.iter().any(|t| t.name.contains("sls") && (t.name.contains("remove") || t.name.contains("clear") || t.name.ends_with("_set") && t.name.starts_with("site_env"))));
    assert_eq!(tools::target(&json!({ "site": "CP", "env": "QAT" })), (Some("CP".into()), Some("QAT".into())));
}

/// sites_merge carries SLS 日志 the way site_env_sls_add does: added after the ones there, one already there not twice,
/// never one removed or reordered; a bad one refuses the whole merge before anything is written.
#[test]
fn a_merge_adds_sls_logstores_and_never_removes_one() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    let (a, b, c) = (store("qat-logs", "api-qat", Some("ap-southeast-1")), store("edge-logs", "edge", None), store("uat-logs", "api-uat", Some("us-west-1")));
    add_sls_logstores(&mut conn, "CP", "QAT", std::slice::from_ref(&a)).unwrap();
    let place = |env: &str, list: Vec<SiteSlsLogstore>| SiteEnv { env: env.into(), vault_url: None, argo_url: None, pulsars: vec![], vault_status: None, argo_status: None, vault_mount: None, sls_logstores: list, grafana_labels: vec![], platform: None, vault_route: Default::default(), argo_route: Default::default() };
    let incoming = vec![
        Site { key: "cp".into(), environments: vec![place("qat", vec![b.clone(), a.clone()]), place("UAT", vec![c.clone()])] },
        Site { key: "NP".into(), environments: vec![place("QAT", vec![a.clone()])] },
    ];
    let report = merge_sites(&mut conn, &incoming).unwrap();
    assert_eq!(stores_of(&conn, "CP", "QAT"), ["qat-logs/api-qat", "edge-logs/edge"], "added after, never twice");
    assert_eq!(stores_of(&conn, "CP", "UAT"), ["uat-logs/api-uat"], "a new environment brings its own");
    assert_eq!(stores_of(&conn, "NP", "QAT"), ["qat-logs/api-qat"], "a new site too");
    assert_eq!(sls_logstores(&conn, "CP", "UAT").unwrap()[0].region.as_deref(), Some("us-west-1"), "with its region");
    assert_eq!(report.added_sls_logstores, ["CP/QAT edge-logs/edge", "CP/UAT uat-logs/api-uat", "NP/QAT qat-logs/api-qat"]);
    // An empty list (or none) removes nothing.
    merge_sites(&mut conn, &[Site { key: "CP".into(), environments: vec![place("QAT", vec![])] }]).unwrap();
    assert_eq!(stores_of(&conn, "CP", "QAT").len(), 2);
    // A bad logstore, or one place past MAX_SLS_LOGSTORES, refuses the whole merge: nothing is written.
    let bad = vec![Site { key: "ZP".into(), environments: vec![place("QAT", vec![store("Bad_Project", "x1", None)])] }];
    assert!(merge_sites(&mut conn, &bad).is_err());
    assert!(list_sites(&conn).iter().all(|s| s.key != "ZP"));
    let many: Vec<SiteSlsLogstore> = (0..MAX_SLS_LOGSTORES).map(|i| store("many-logs", &format!("store-{i}"), None)).collect();
    assert!(merge_sites(&mut conn, &[Site { key: "ZP".into(), environments: vec![] }, Site { key: "CP".into(), environments: vec![place("QAT", many)] }]).is_err());
    assert!(list_sites(&conn).iter().all(|s| s.key != "ZP"));
    assert_eq!(stores_of(&conn, "CP", "QAT").len(), 2);
    // The AI's sites_merge takes them in sites_list's own shape.
    let merged = tools::call(&mut conn, "sites_merge", json!({ "sites": [{ "key": "CP", "environments": [{ "env": "QAT", "slsLogstores": [{ "project": "more-logs", "logstore": "more" }] }] }] })).unwrap();
    assert_eq!(merged["addedSlsLogstores"], json!(["CP/QAT more-logs/more"]));
    assert_eq!(stores_of(&conn, "CP", "QAT"), ["qat-logs/api-qat", "edge-logs/edge", "more-logs/more"]);
}

/// The same place twice in one merge (any case) counts as one place for MAX_SLS_LOGSTORES: past it, nothing is written.
#[test]
fn a_place_named_twice_in_one_merge_is_checked_as_one() {
    let mut conn = db();
    let half = |from: usize| (from..from + MAX_SLS_LOGSTORES / 2 + 1).map(|i| store("many-logs", &format!("store-{i}"), None)).collect::<Vec<_>>();
    let place = |env: &str, list: Vec<SiteSlsLogstore>| SiteEnv { env: env.into(), vault_url: None, argo_url: None, pulsars: vec![], vault_status: None, argo_status: None, vault_mount: None, sls_logstores: list, grafana_labels: vec![], platform: None, vault_route: Default::default(), argo_route: Default::default() };
    let twice = vec![Site { key: "CP".into(), environments: vec![place("QAT", half(0))] }, Site { key: "cp".into(), environments: vec![place("qat", half(100))] }];
    assert!(merge_sites(&mut conn, &twice).is_err());
    assert!(list_sites(&conn).is_empty(), "nothing written: {:?}", list_sites(&conn));
}

/// A region found later (first use) is kept for every place that lists the project without one; a stored one stays.
#[test]
fn a_found_region_fills_the_logstores_saved_without_one() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", None, None)).unwrap();
    upsert_site_env(&mut conn, &env("CP", "UAT", None, None)).unwrap();
    add_sls_logstores(&mut conn, "CP", "QAT", &[store("far-logs", "aa", None), store("far-logs", "bb", Some("cn-hangzhou")), store("near-logs", "cc", None)]).unwrap();
    add_sls_logstores(&mut conn, "CP", "UAT", &[store("far-logs", "aa", None)]).unwrap();
    assert_eq!(missing_sls_regions(&conn).unwrap(), ["far-logs", "near-logs"]);
    assert_eq!(fill_sls_region(&conn, "far-logs", "us-west-1").unwrap(), 2);
    let regions = |env: &str| sls_logstores(&conn, "CP", env).unwrap().into_iter().map(|one| one.region).collect::<Vec<_>>();
    assert_eq!(regions("QAT"), [Some("us-west-1".to_string()), Some("cn-hangzhou".to_string()), None]);
    assert_eq!(regions("UAT"), [Some("us-west-1".to_string())]);
    assert!(fill_sls_region(&conn, "near-logs", "bad region!").is_err());
    assert_eq!(missing_sls_regions(&conn).unwrap(), ["near-logs"]);
}

#[test]
fn an_older_table_gains_every_added_column_once_and_its_places_stay_direct() {
    let conn = Connection::open_in_memory().unwrap();
    // site_envs as the first builds made it, with a place in it.
    conn.execute_batch(
        "CREATE TABLE site_envs (site_key TEXT NOT NULL COLLATE NOCASE, env TEXT NOT NULL COLLATE NOCASE, position INTEGER NOT NULL DEFAULT 0, \
         vault_url TEXT, argo_url TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (site_key, env)); \
         INSERT INTO site_envs (site_key, env, position, vault_url, argo_url, updated_at) VALUES ('CP', 'QAT', 1, NULL, 'http://a.example', 1);",
    )
    .unwrap();
    for _ in 0..2 {
        apply_schema(&conn).unwrap();
    }
    let columns: Vec<String> = conn.prepare("SELECT name FROM pragma_table_info('site_envs')").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    for (column, _) in ADDED_COLUMNS {
        assert_eq!(columns.iter().filter(|c| *c == column).count(), 1, "{column}");
    }
    let row: (Option<String>, Option<String>, String, String) =
        conn.query_row("SELECT vault_mount, platform_site, vault_route, argo_route FROM site_envs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
    assert_eq!(row, (None, None, "direct".into(), "direct".into()));
    assert_eq!(route(&conn, "CP", "QAT", Endpoint::ArgoCd).unwrap(), Route::Direct);
}

#[test]
fn each_place_shows_its_platform_link_and_ways_and_only_the_owners_command_changes_them() {
    let mut conn = db();
    upsert_site(&mut conn, "CP", None).unwrap();
    upsert_site_env(&mut conn, &env("CP", "QAT", Some("http://v.here"), None)).unwrap();
    let link = Link { site: "alpha".into(), project: "alpha-shop".into(), env: "qat".into() };
    set_platform_route(&conn, "CP", "QAT", Some(&link), Way::Platform, Way::Direct).unwrap();
    let listed = serde_json::to_value(list_sites(&conn)).unwrap();
    let place = &listed[0]["environments"][0];
    assert_eq!((place["platform"].clone(), place["vaultRoute"].clone(), place["argoRoute"].clone()), (json!({ "site": "alpha", "project": "alpha-shop", "env": "qat" }), json!("platform"), json!("direct")));
    assert_eq!(route(&conn, "CP", "QAT", Endpoint::Vault).unwrap(), Route::Platform(link.clone()));
    assert_eq!(route(&conn, "CP", "QAT", Endpoint::ArgoCd).unwrap(), Route::Direct);
    assert_eq!(route(&conn, "CP", "UAT", Endpoint::Vault).unwrap(), Route::Direct, "no such place: nothing goes through the platform");
    // An AI's merge or address change never moves them, even when it sends them; renames carry them.
    let merged = tools::call(
        &mut conn,
        "sites_merge",
        json!({ "sites": [{ "key": "CP", "environments": [
            { "env": "QAT", "platform": null, "vaultRoute": "direct" },
            { "env": "UAT", "platform": { "site": "alpha", "project": "alpha-shop", "env": "uat" }, "vaultRoute": "platform", "argoRoute": "platform" }
        ] }] }),
    )
    .unwrap();
    assert_eq!(merged["addedEnvironments"], json!(["CP/UAT"]));
    tools::call(&mut conn, "site_env_upsert", json!({ "site": "CP", "env": "SIT", "previous_env": "QAT", "argo_url": "http://a.here" })).unwrap();
    upsert_site(&mut conn, "CP2", Some("CP")).unwrap();
    let envs = &list_sites(&conn)[0].environments;
    let sit = envs.iter().find(|e| e.env == "SIT").unwrap();
    assert_eq!((&sit.platform, sit.vault_route, sit.argo_route), (&Some(link.clone()), Way::Platform, Way::Direct));
    let uat = envs.iter().find(|e| e.env == "UAT").unwrap();
    assert_eq!((&uat.platform, uat.vault_route, uat.argo_route), (&None, Way::Direct, Way::Direct));
    // A way stored without a link (only written past `set_route`) is an error, never silently direct.
    set_platform_route(&conn, "CP2", "UAT", None, Way::Platform, Way::Direct).unwrap();
    let e = route(&conn, "CP2", "UAT", Endpoint::Vault).unwrap_err();
    assert!(e.message_en.contains("linked to no platform environment") && e.message_zh.starts_with("CP2 × UAT 设为经过平台，但没有关联平台环境"), "{e:?}");
    assert!(!e.message_zh.contains("platform way") && !e.message_zh.contains("内部错误"), "zh and en each in its own language: {e:?}");
    assert_eq!(route(&conn, "CP2", "UAT", Endpoint::ArgoCd).unwrap(), Route::Direct);
    // Removing the platform connection: every place unlinked and direct.
    unlink_platform(&conn).unwrap();
    for e in &list_sites(&conn)[0].environments {
        assert_eq!((&e.platform, e.vault_route, e.argo_route), (&None, Way::Direct, Way::Direct), "{}", e.env);
    }
}
