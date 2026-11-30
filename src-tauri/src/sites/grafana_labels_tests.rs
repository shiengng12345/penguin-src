use super::grafana_labels::*;
use super::*;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    conn
}

fn place(conn: &mut Connection, site: &str, env: &str) {
    let _ = upsert_site(conn, site, None);
    upsert_site_env(conn, &SiteEnvInput { site: site.into(), env: env.into(), previous_env: None, vault_url: None, argo_url: None }).unwrap();
}

fn l(name: &str, value: &str) -> GrafanaLabel {
    GrafanaLabel { name: name.into(), value: value.into() }
}

fn listed(conn: &Connection, site: &str, env: &str) -> Vec<GrafanaLabel> {
    list_sites(conn).into_iter().find(|s| s.key == site).and_then(|s| s.environments.into_iter().find(|e| e.env == env)).map(|e| e.grafana_labels).unwrap_or_default()
}

#[test]
fn an_environment_keeps_its_grafana_labels_and_nothing_is_preset() {
    let mut conn = db();
    place(&mut conn, "CP", "PROD");
    place(&mut conn, "CP", "QAT");
    assert!(listed(&conn, "CP", "PROD").is_empty(), "nothing is preset");
    // The owner's whole list, in any case of the place, trimmed, in order.
    set_grafana_labels(&mut conn, "cp", "prod", &[l(" Env ", " PROD "), l("Project", "ORDERS")]).unwrap();
    assert_eq!(listed(&conn, "CP", "PROD"), [l("Env", "PROD"), l("Project", "ORDERS")]);
    assert_eq!(grafana_labels(&conn, "CP", "PROD").unwrap().len(), 2);
    assert!(listed(&conn, "CP", "QAT").is_empty(), "another environment's list is its own");
    // The AI adds: a new name goes last, the same pair again is nothing, another value for a name there is refused.
    assert_eq!(add_grafana_labels(&mut conn, "CP", "PROD", &[l("Env", "PROD"), l("cluster", "sg-1")]).unwrap(), 1);
    assert_eq!(listed(&conn, "CP", "PROD").last(), Some(&l("cluster", "sg-1")));
    assert!(add_grafana_labels(&mut conn, "CP", "PROD", &[l("Env", "UAT")]).unwrap_err().contains("Env"));
    assert!(add_grafana_labels(&mut conn, "CP", "PROD", &[]).is_err(), "nothing to add");
    // Refused, nothing changes: a name Prometheus would not take, an empty value, a name twice, an unknown place.
    for bad in [vec![l("1env", "x")], vec![l("Env", "  ")], vec![l("Env", "a"), l("Env", "b")], vec![l("Env", "a\nb")]] {
        assert!(set_grafana_labels(&mut conn, "CP", "PROD", &bad).is_err(), "{bad:?}");
    }
    assert!(set_grafana_labels(&mut conn, "ZP", "PROD", &[l("Env", "PROD")]).unwrap_err().contains("ZP"));
    let many: Vec<GrafanaLabel> = (0..=MAX_GRAFANA_LABELS).map(|i| l(&format!("l{i}"), "v")).collect();
    assert!(set_grafana_labels(&mut conn, "CP", "PROD", &many).is_err());
    assert_eq!(listed(&conn, "CP", "PROD").len(), 3);
    // The page may empty it.
    set_grafana_labels(&mut conn, "CP", "PROD", &[]).unwrap();
    assert!(listed(&conn, "CP", "PROD").is_empty());
}

#[test]
fn grafana_labels_follow_a_rename_and_go_with_a_removal() {
    let mut conn = db();
    place(&mut conn, "CP", "PROD");
    set_grafana_labels(&mut conn, "CP", "PROD", &[l("Env", "PROD")]).unwrap();
    upsert_site_env(&mut conn, &SiteEnvInput { site: "CP".into(), env: "LIVE".into(), previous_env: Some("PROD".into()), vault_url: None, argo_url: None }).unwrap();
    assert_eq!(listed(&conn, "CP", "LIVE"), [l("Env", "PROD")]);
    upsert_site(&mut conn, "CX", Some("CP")).unwrap();
    assert_eq!(listed(&conn, "CX", "LIVE"), [l("Env", "PROD")]);
    delete_site_env(&mut conn, "CX", "LIVE").unwrap();
    place(&mut conn, "CX", "LIVE");
    assert!(listed(&conn, "CX", "LIVE").is_empty(), "a removed environment's labels went with it");
}

#[test]
fn jenkins_time_zone_is_utc_plus_8_until_the_owner_sets_another() {
    let conn = db();
    assert_eq!(jenkins_tag_offset(&conn), 480);
    assert_eq!(set_jenkins_tag_offset(&conn, Some(-330)).unwrap(), -330, "UTC-5:30 is whole quarters");
    assert_eq!(jenkins_tag_offset(&conn), -330);
    assert!(set_jenkins_tag_offset(&conn, Some(7)).is_err());
    assert!(set_jenkins_tag_offset(&conn, Some(900)).is_err());
    assert_eq!(set_jenkins_tag_offset(&conn, None).unwrap(), 480);
}

#[test]
fn the_ai_tool_adds_grafana_labels_and_never_removes() {
    let mut conn = db();
    place(&mut conn, "CP", "PROD");
    let out = super::tools::call(&mut conn, "site_env_grafana_add", serde_json::json!({ "site": "CP", "env": "PROD", "labels": [{ "name": "Env", "value": "PROD" }] })).unwrap();
    assert_eq!(out[0]["environments"][0]["grafanaLabels"], serde_json::json!([{ "name": "Env", "value": "PROD" }]));
    assert!(super::tools::call(&mut conn, "site_env_grafana_add", serde_json::json!({ "site": "CP", "env": "PROD", "labels": [] })).is_err());
    assert!(super::tools::TOOLS.iter().any(|t| t.name == "site_env_grafana_add" && t.op == "edit"));
}
