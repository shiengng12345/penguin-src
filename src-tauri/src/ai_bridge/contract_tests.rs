//! The behaviour contract of EVERY bridged tool, through the real bridge dispatch (`dispatch_traced`, the gate, the
//! permission table, the confirm dialog, the audit row) against mock upstreams that hold fake credentials:
//!
//! (a) its fixture arguments pass its own schema; allowed, it answers or fails with a structured error, never a panic
//!     (and never INTERNAL: a handler that skipped its check point);
//! (b) denied, it refuses with PERMISSION_DENIED before any upstream request (HTTP mock, Pulsar tripwire);
//! (c) nothing it returns (data or error) carries a seeded secret: Vault / Argo CD / Jenkins / Grafana / SLS
//!     credentials, REST stored secret and cookie, Client TOKEN, HMAC key and default header, a saved request's token, the Broker token, a Vault value. Every mock
//!     answer echoes the request's headers back, so a tool that passes an upstream answer through is caught too.
//!     The one exception: `vault_read_values` must carry the Vault value of the key it asked for, and still none of
//!     the others (the same secret's HMAC key and the echoed Vault token were not asked);
//! (d) its answer line carries `meta` (tool, bytes) within the tool's byte budget;
//! (e) its catalog entry is consistent: access matches the capability's op, a write is tier 3, never an entry tool.
//!
//! `CONTRACTS` names every tool: a new tool without a fixture (or a reasoned entry in `ALLOW_SKIPPED`) fails
//! `every_tool_has_a_contract`. The run happens in a child process with a fixture product database and the in-memory
//! keychain (as `tools::tests`), so nothing touches ~/.penguin or the login keychain.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::{catalog, confirm, permissions, registry, schema, store, Capability, Perm};
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::{argocd, grafana, jenkins, sls, vault, Places};
use crate::sites::Endpoint;

// --- the seeded secrets -----------------------------------------------------------------------

const VAULT_TOKEN: &str = "hvs.contractVaultToken0001";
const VAULT_VALUE: &str = "vault-value-secret-0001";
const ARGO_PASSWORD: &str = "argo-password-secret-0001";
const JENKINS_TOKEN: &str = "jenkins-token-secret-0001";
const GRAFANA_TOKEN: &str = "glsa_grafana-token-secret-0001";
/// `sls::Target::at`'s fixed key secret.
const SLS_SECRET: &str = "test-key-secret";
const STS_TOKEN: &str = "sts-token-contract-0001";
const REST_SECRET: &str = "rest-bearer-secret-0001";
const REST_COOKIE: &str = "rest-cookie-secret-0001";
const CLIENT_TOKEN: &str = "client-env-token-secret-0001";
const DEFAULT_HEADER_TOKEN: &str = "default-header-secret-0001";
const SAVED_REQUEST_TOKEN: &str = "saved-request-secret-0001";
const BROKER_TOKEN: &str = "broker-jwt-secret-0001";
const PLATFORM_TOKEN: &str = "pa_contract_secret_0001";
/// A valid signing key (64 lowercase hex), recognisable.
const HMAC_KEY: &str = "5ec2e7beef5ec2e7beef5ec2e7beef5ec2e7beef5ec2e7beef5ec2e7beef5ec2";

const SECRETS: &[&str] = &[
    VAULT_TOKEN, VAULT_VALUE, ARGO_PASSWORD, JENKINS_TOKEN, GRAFANA_TOKEN, SLS_SECRET, STS_TOKEN, REST_SECRET, REST_COOKIE, CLIENT_TOKEN,
    DEFAULT_HEADER_TOKEN, SAVED_REQUEST_TOKEN, BROKER_TOKEN, HMAC_KEY, PLATFORM_TOKEN,
];

// --- the fixtures -----------------------------------------------------------------------------

/// What a tool is called with when allowed: its own example (its fake addresses pointed at the mocks), or arguments
/// built against the seeded world.
enum Fx {
    Example,
    With(fn(&World) -> Value),
}

use Fx::{Example, With};

/// Every tool. A tool added to the registry without a line here (or in `ALLOW_SKIPPED`) fails the contract.
const CONTRACTS: &[(&str, Fx)] = &[
    // ai (ai_audit_read runs last, over every call before it)
    ("penguin_tools", Example),
    ("ai_permissions_read", Example),
    ("ai_audit_read", With(|_| json!({ "limit": 200 }))),
    // app: opening a page (no window in the test: answers opened false, the link queued); recording a call's view
    ("penguin_open", Example),
    ("client_call_record", Example),
    // client
    ("client_call_signed", With(|w| json!({ "input": json!({ "url": w.mock_url, "servicePath": "/a.B/C", "body": "{}", "metadata": {} }).to_string(), "environmentName": "QAT", "site": "CP", "variable": "HMAC_DEMO_KEY", "service": "demo", "timeoutMs": 5000 }))),
    ("client_saved_requests_list", Example),
    ("client_saved_request_save", With(|_| json!({ "entry": { "id": "ai-example", "name": "Example", "protocol": "grpc-web", "metadata": [{ "key": "Authorization", "value": format!("Bearer {SAVED_REQUEST_TOKEN}") }] } }))),
    ("client_saved_request_rename", Example),
    ("client_history_list", Example),
    ("client_history_count", Example),
    ("client_http_call", Example),
    ("client_http_abort", Example),
    ("client_package_versions", Example),
    ("client_packages_search", Example),
    ("list_environments", Example),
    ("resolve_environment", Example),
    ("get_default_headers", Example),
    ("client_call", With(|w| json!({ "protocol": "grpc-web", "environmentName": "QAT", "site": "CP", "request": { "url": format!("{}/pkg/Svc/M", w.mock_url), "method": "POST", "bodyBase64": "AAAAAAA=" } }))),
    // sites
    ("sites_list", Example),
    ("jenkins_url_get", Example),
    ("platform_status", Example),
    // Linked to a 平台环境 the kept /me lists, both ways left 直连: the Vault and Argo CD contracts stay on their mocks.
    ("platform_route_set", With(|_| json!({ "site": "CP", "env": "QAT", "platform_site": "alpha", "platform_project": "alpha-shop", "platform_env": "qat", "vault_route": "direct", "argo_route": "direct" }))),
    ("sites_upsert", Example),
    ("site_env_upsert", Example),
    ("sites_pulsar_bind", Example),
    ("vault_default_mount_set", Example),
    // Adds to the fixture's CP × QAT; nothing is called.
    ("site_env_sls_add", With(|_| json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "demo-project", "logstore": "app-log", "region": "ap-southeast-1" }] }))),
    ("site_env_grafana_add", With(|_| json!({ "site": "CP", "env": "QAT", "labels": [{ "name": "Env", "value": "QAT" }] }))),
    // No SLS settings in the fixture database: it answers that SLS is not set up yet (a structured FAILED).
    ("sls_default_project_set", Example),
    ("jenkins_url_set", Example),
    ("sites_merge", Example),
    // vault (vault_read: key names only, never VAULT_VALUE; vault_read_values: VAULT_VALUE of the asked key, see rule (c))
    ("vault_mounts", Example),
    ("vault_list", Example),
    ("vault_read", Example),
    // At QAT, whose Vault is direct here: UAT's goes through the platform, which this echoing mock answers in no
    // platform shape; the way through the platform is `ops::platform::route_tests::an_ai_reads_values_through_the_platform_and_never_a_masked_one`.
    ("vault_read_values", With(|_| json!({ "site": "CP", "env": "QAT", "mount": "secret", "path": "auth/uat", "keys": ["DB_PASSWORD"] }))),
    ("vault_versions", Example),
    ("vault_write", Example),
    ("vault_patch", Example),
    ("vault_compare_keys", Example),
    ("vault_copy_to_keychain", Example),
    // argocd
    ("argocd_list_apps", Example),
    ("argocd_app", Example),
    ("argocd_diff", Example),
    ("argocd_history", Example),
    ("argocd_logs", Example),
    ("argocd_pod", Example),
    ("argocd_events", Example),
    ("argocd_workload", Example),
    ("argocd_sync", Example),
    ("argocd_sync_resource", Example),
    ("argocd_restart", Example),
    ("argocd_restart_pod", Example),
    ("argocd_rollback", Example),
    // jenkins
    ("jenkins_list_jobs", Example),
    ("jenkins_builds", Example),
    ("jenkins_image_origin", Example),
    ("jenkins_console", Example),
    ("jenkins_queue", Example),
    ("jenkins_trigger", Example),
    ("jenkins_abort", Example),
    // grafana
    ("grafana_health", Example),
    ("grafana_alerts", Example),
    ("grafana_search", Example),
    ("grafana_dashboard", Example),
    ("grafana_datasources", Example),
    ("grafana_label_values", Example),
    ("grafana_pod_termination", Example),
    ("grafana_coverage", Example),
    ("grafana_query", Example),
    ("grafana_dashboard_read", Example),
    ("grafana_compare", Example),
    ("grafana_alert_summary", Example),
    ("grafana_find_panels", Example),
    ("grafana_panels", Example),
    ("grafana_annotations", Example),
    // sls
    ("sls_projects", Example),
    ("sls_regions", Example),
    ("sls_logstores", Example),
    ("sls_index", Example),
    ("sls_validate_query", Example),
    ("sls_error_summary", Example),
    ("sls_pod_logs", Example),
    ("sls_patterns", Example),
    ("sls_compare", Example),
    ("sls_histogram", Example),
    ("sls_logs", Example),
    ("sls_find", Example),
    ("sls_field_values", Example),
    ("sls_context", Example),
    // ops
    ("ops_investigate", Example),
    ("ops_pod_triage", Example),
    ("ops_env_changes", Example),
    // No export at the example's path: a structured BAD_PATH, nothing read.
    ("config_structure_report", Example),
    // agent tasks (read only: list, report)
    ("agent_tasks_list", Example),
    ("agent_task_report", Example),
    // rest
    ("rest_project_create", Example),
    ("rest_project_update", Example),
    ("rest_collection_create", Example),
    ("rest_collection_update", Example),
    ("rest_request_create", Example),
    ("rest_request_update", Example),
    ("rest_import_curl", Example),
    ("rest_send", Example),
    ("rest_send_with_secrets", With(|w| json!({ "request": { "method": "GET", "url": format!("{}/me", w.mock_url), "headers": [{ "key": "Authorization", "value": "", "enabled": true }] }, "secretRefs": [{ "handleId": "rest:secret:example", "path": "headers.Authorization" }], "collectionId": "col_example" }))),
    ("rest_collections_list", Example),
    ("rest_history_list", Example),
    ("rest_secret_status", Example),
    ("rest_cookies_list", Example),
    ("rest_cookie_save", Example),
    // broker (conn-example reads the HTTP mock; its Pulsar address is the tripwire)
    ("broker_list_connections", Example),
    ("broker_test_connection", Example),
    ("broker_find_local", Example),
    ("broker_connection_states", Example),
    ("broker_save_connection", With(|w| json!({ "connection": connection("conn-saved", &w.mock_url, &w.tripwire_url) }))),
    ("broker_archive_connection", With(|w| json!({ "connectionId": "conn-archive", "expectedConfigVersion": w.archive_version }))),
    ("broker_set_masks", Example),
    ("broker_stop_sending", Example),
    ("broker_resume_sending", Example),
    ("broker_list_tenants", Example),
    ("broker_list_namespaces", Example),
    ("broker_list_topics", Example),
    ("broker_list_non_persistent_topics", Example),
    ("broker_topic_summaries", Example),
    ("broker_find_topic", Example),
    ("broker_list_topic_names", Example),
    ("broker_topic_detail", Example),
    ("broker_topic_detail_observe", Example),
    ("broker_overview", Example),
    ("broker_create_topic_policy", Example),
    ("broker_create_topic", Example),
    ("broker_begin_topic_session", Example),
    ("broker_topic_tail", Example),
    ("broker_queue_snapshot", Example),
    ("broker_message_progress", Example),
    ("broker_sessions", Example),
    ("broker_open_topic", With(|w| in_session(w, json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true })))),
    ("broker_open_idle_topic", With(|w| in_session(w, json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true })))),
    ("broker_close_topic", With(|w| in_session(w, json!({ "fullName": "persistent://public/default/orders" })))),
    ("broker_topic_workspace", With(|w| in_session(w, json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true })))),
    ("broker_view_messages", With(|w| json!({ "request": { "connection_id": "conn-example", "session_id": w.session, "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "read": { "kind": "examine", "from": "latest", "position": 1 } } }))),
    ("broker_live_open", With(|w| in_session(w, json!({ "connectionId": "conn-example", "topic": "persistent://public/default/orders" })))),
    ("broker_search_open", With(|w| in_session(w, json!({ "connectionId": "conn-example", "topics": ["persistent://public/default/orders"], "fromMs": 0, "toMs": 1, "kind": "REQUEST_ID", "value": "req-1" })))),
    ("broker_live_close", Example),
    ("broker_send_prepare", Example),
    ("broker_send_execute", Example),
    ("broker_send_cancel", Example),
    ("broker_send_history", Example),
    ("broker_list_sends", Example),
    ("broker_get_send", Example),
    ("broker_send_journey", Example),
    ("broker_resolve_send", Example),
    // settings
    ("settings_appearance_get", Example),
    ("settings_appearance_set", Example),
    ("settings_requests_get", Example),
    ("settings_requests_set", Example),
    ("settings_client_env_set", Example),
    ("settings_signing_list", Example),
    ("settings_signing_set", Example),
    ("settings_broker_defaults_get", Example),
    ("settings_broker_defaults_set", Example),
    ("settings_sls_display_get", Example),
    ("settings_sls_display_set", Example),
    ("settings_structure_report_get", Example),
    ("settings_structure_report_set", Example),
    // No keep-awake manager in the contract process: prevent_sleep_set fails plainly (and never wakes this Mac).
    ("prevent_sleep_get", Example),
    ("prevent_sleep_set", Example),
    ("network_status", Example),
];

/// Tools whose answers say where the owner sees them in Penguin (`meta.openInPenguin`).
const LINKED_TOOLS: &[&str] = &[
    "sls_logs", "sls_find", "sls_histogram", "grafana_dashboard_read", "grafana_panels", "jenkins_builds", "jenkins_console", "jenkins_trigger", "vault_read", "vault_read_values", "vault_list",
    "argocd_app", "argocd_pod", "broker_view_messages", "broker_topic_tail", "broker_queue_snapshot", "broker_message_progress", "rest_send", "rest_send_with_secrets", "client_call",
    "client_call_signed", "argocd_logs", "argocd_events", "argocd_diff", "argocd_history", "ops_investigate",
    // vault_patch: this mock cannot hold a patch (every path answers the same data); its link is checked against the
    // fake Vault in ops::vault::tests::patch_fake::bridge_the_pair_is_approved_rejected_or_timed_out_with_no_value_in_audit_or_answer.
    "vault_patch",
];

/// Tools whose allowed run is not made here, with the reason. Their Deny, schema and catalog checks still run.
const ALLOW_SKIPPED: &[(&str, &str)] = &[("install_package",
    "allowed, it runs `npm install` against the configured npm registry, a company service; refusal under Deny, the schema and the catalog are still checked here, and its argument checks in client_tools tests",
)];

fn in_session(w: &World, mut args: Value) -> Value {
    args["sessionId"] = json!(w.session);
    args
}

fn connection(id: &str, admin: &str, broker: &str) -> Value {
    json!({
        "id": id, "kind": "pulsar", "name": format!("Contract {id}"), "color": "", "adminUrl": admin, "brokerUrl": broker,
        "authType": "none", "secretHandleId": null, "defaultTenant": "public", "defaultNamespace": "default", "readOnly": false,
        "tlsVerify": true, "timeoutMs": 1500, "lastStatus": "", "lastCheckedAt": null, "brokerVersion": null, "capabilities": null, "createdAt": 0, "updatedAt": 0
    })
}

// --- the world the tools reach ----------------------------------------------------------------

struct World {
    mock: Mock,
    mock_url: String,
    /// Pulsar's binary address: accepts and closes, counting connections.
    tripwire_url: String,
    tripwire: Arc<AtomicUsize>,
    session: String,
    archive_version: i64,
}

impl World {
    /// Every request any upstream saw so far.
    fn upstream_requests(&self) -> usize {
        self.mock.requests().len() + self.tripwire.load(Ordering::SeqCst)
    }

    /// The example's fake addresses, pointed at the mocks.
    fn example(&self, example: Value) -> Value {
        let host = self.mock_url.trim_start_matches("http://");
        // Through a marker: the mock's own port may start with 9.
        let text = example.to_string().replace("pulsar://127.0.0.1:6650", "\u{1}TRIP\u{1}").replace("127.0.0.1:8080", "\u{1}MOCK\u{1}").replace("127.0.0.1:9", "\u{1}MOCK\u{1}");
        serde_json::from_str(&text.replace("\u{1}TRIP\u{1}", &self.tripwire_url).replace("\u{1}MOCK\u{1}", host)).unwrap()
    }
}

/// Every upstream in one: a Vault KV value, else 200 with the request's headers echoed back.
fn upstream(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    let echo = json!(req.headers);
    if path.starts_with("/v1/") && path.contains("/data/") {
        return Resp::json(200, json!({ "data": { "data": { "DB_PASSWORD": VAULT_VALUE, "REQUEST_SIGNING": { "verify": { "requesters": { "payment": { "keys": [HMAC_KEY] } } } }, "echo": echo.to_string() }, "metadata": { "version": 3, "created_time": "2026-11-01T00:00:00Z" } } }));
    }
    Resp::json(200, json!({ "echo": echo, "message": format!("you sent {}", req.headers.values().cloned().collect::<Vec<_>>().join(" ")) }))
}

struct ContractPlaces {
    url: String,
    db: std::path::PathBuf,
}

impl Places for ContractPlaces {
    fn vault(&self, _site: &str, _env: &str) -> Result<vault::Target, super::BridgeError> {
        vault::Target::new(&self.url, Zeroizing::new(VAULT_TOKEN.into()))
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<argocd::Target, super::BridgeError> {
        argocd::Target::new(&self.url, "admin".into(), Zeroizing::new(ARGO_PASSWORD.into()))
    }
    fn jenkins(&self) -> Result<jenkins::Target, super::BridgeError> {
        jenkins::Target::new(&self.url, "dev".into(), Zeroizing::new(JENKINS_TOKEN.into()), crate::ops::http::creds::SecretKind::Token)
    }
    fn grafana(&self) -> Result<grafana::Target, super::BridgeError> {
        grafana::Target::new(&self.url, Zeroizing::new(GRAFANA_TOKEN.into()), None)
    }
    fn sls(&self) -> Result<sls::Target, super::BridgeError> {
        Ok(sls::Target::at(&self.url, Some(STS_TOKEN), Some("demo-project")))
    }
    fn address(&self, _site: &str, _env: &str, _kind: Endpoint) -> Option<String> {
        Some(self.url.clone())
    }
    fn record(&self, _site: &str, _env: &str, _kind: Endpoint, _url: &str, _status: &'static str) {}
    fn jenkins_address(&self) -> Option<String> {
        Some(self.url.clone())
    }
    fn db(&self) -> Result<rusqlite::Connection, super::BridgeError> {
        rusqlite::Connection::open(&self.db).map_err(|e| super::BridgeError::internal(e.to_string()))
    }
    /// The platform is the same echoing mock, with its seeded token: a tool's read 经过平台 sends it there.
    fn platform(&self) -> Result<crate::ops::platform::Target, super::BridgeError> {
        crate::ops::platform::Target::new(&self.url, Zeroizing::new(PLATFORM_TOKEN.into()), None)
    }
    fn route(&self, site: &str, env: &str, kind: Endpoint) -> Result<crate::ops::platform::Route, super::BridgeError> {
        crate::sites::route(&self.db()?, site, env, kind)
    }
}

async fn tripwire() -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("pulsar://{}", listener.local_addr().unwrap());
    let count: Arc<AtomicUsize> = Arc::default();
    let seen = count.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            seen.fetch_add(1, Ordering::SeqCst);
            drop(socket);
        }
    });
    (url, count)
}

/// Seeds the fixture: sites, Client environments with a TOKEN and a signing key, default headers, a saved request,
/// REST secret and cookie, Broker connections (one with a token), and the places the ops tools reach.
async fn seed(root: &std::path::Path) -> World {
    let mock = serve(upstream).await;
    let mock_url = mock.url.clone();
    let (tripwire_url, tripwire) = tripwire().await;
    // The look for a Pulsar on "this computer" goes to the tripwire and the mock: a look before the permission check is counted.
    crate::broker::commands::local_targets_for_tests(&tripwire_url, &mock_url);
    crate::ops::set_places_for_tests(Some(Arc::new(ContractPlaces { url: mock_url.clone(), db: root.join("ops.sqlite3") })));
    {
        // The places' own database: CP × QAT with one SLS logstore (sls_pod_logs reads the place's first), CP × UAT
        // and NP × UAT. The examples' Argo CD (CP × QAT) and Vault (CP × UAT) reads go 经过平台, with the token's kept
        // /me; their changes, and NP × UAT (a compare's other side), go direct.
        let mut conn = rusqlite::Connection::open(root.join("ops.sqlite3")).unwrap();
        crate::db::apply_schema(&conn).unwrap();
        for site in ["CP", "NP"] {
            crate::sites::upsert_site(&mut conn, site, None).unwrap();
        }
        for (site, env) in [("CP", "QAT"), ("CP", "UAT"), ("NP", "UAT")] {
            crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: site.into(), env: env.into(), ..Default::default() }).unwrap();
        }
        crate::sites::add_sls_logstores(&mut conn, "CP", "QAT", &[crate::sites::SiteSlsLogstore { project: "demo-project".into(), logstore: "app-log".into(), region: None }]).unwrap();
        use crate::ops::platform::{Link, Way};
        let link = |env: &str| Link { site: "alpha".into(), project: "alpha-shop".into(), env: env.into() };
        crate::sites::set_platform_route(&conn, "CP", "QAT", Some(&link("qat")), Way::Direct, Way::Platform).unwrap();
        crate::sites::set_platform_route(&conn, "CP", "UAT", Some(&link("uat")), Way::Platform, Way::Direct).unwrap();
        let mut me: Value = serde_json::from_str(&crate::ops::platform::fake::fixture("me", "me-write-token.json").body).unwrap();
        me["token"]["expires_at"] = json!((chrono::Utc::now() + chrono::Duration::days(30)).to_rfc3339());
        crate::ops::platform::keep_for_tests(&conn, &mock_url, PLATFORM_TOKEN, chrono::Utc::now().timestamp_millis(), &crate::ops::platform::me::parse(me).unwrap());
    }
    *crate::agent_tasks::TEST_CTX.lock().unwrap() = Some(crate::agent_tasks::Ctx { db: Some(root.join("agent.sqlite3")), ..Default::default() });

    {
        let mut conn = crate::db::open_product_db_shared().unwrap();
        for site in ["CP", "NP"] {
            crate::sites::upsert_site(&mut conn, site, None).unwrap();
        }
        for (site, env) in [("CP", "QAT"), ("CP", "UAT"), ("NP", "UAT")] {
            let input = crate::sites::SiteEnvInput { site: site.into(), env: env.into(), previous_env: None, vault_url: None, argo_url: None };
            crate::sites::upsert_site_env(&mut conn, &input).unwrap();
        }
        // The platform: its address, its token, and a kept /me (platform_status reads all three, and never says the token).
        crate::sites::set_platform_url(&conn, Some(&mock_url)).unwrap();
        crate::ops::http::creds::set(crate::ops::http::creds::System::Platform, None, None, None, PLATFORM_TOKEN.into(), crate::ops::http::creds::SecretKind::Token, Some(&mock_url)).unwrap();
        let me = crate::ops::platform::me::parse(serde_json::from_str(&crate::ops::platform::fake::fixture("me", "me-write-token.json").body).unwrap()).unwrap();
        crate::ops::platform::keep_for_tests(&conn, &mock_url, PLATFORM_TOKEN, 1_000, &me);
    }
    let token_vars = |url: &str| json!([{ "key": "URL", "value": url }, { "key": "TOKEN", "value": CLIENT_TOKEN }, { "key": "X_ENV_TAG", "value": "cp-qat" }, { "key": "HMAC_DEMO_KEY", "value": crate::client_signing::KEY_SET_MARKER }, { "key": "HMAC_DEMO_SERVICE", "value": "demo" }]);
    let set = |key: &str, value: Value| crate::db::app_value_set_internal(key.into(), value.to_string()).unwrap();
    set("penguin-grpc-web-environments", json!([{ "id": "w1", "name": "QAT", "site": "CP", "variables": token_vars(&mock_url) }, { "id": "w2", "name": "PROD", "site": "CP", "variables": token_vars(&mock_url) }]));
    set("penguin-grpc-environments", json!([{ "id": "g1", "name": "QAT", "site": "CP", "variables": token_vars(mock_url.trim_start_matches("http://")) }]));
    set("penguin-sdk-environments", json!([{ "id": "s1", "name": "QAT", "site": "CP", "variables": token_vars(&mock_url) }]));
    set("penguin-default-headers", json!({ "grpc": [{ "key": "Authorization", "value": format!("Bearer {DEFAULT_HEADER_TOKEN}") }], "grpc-web": [{ "key": "x-api-key", "value": DEFAULT_HEADER_TOKEN }] }));
    let keychain = crate::rest::keychain::active_adapter();
    keychain.save(crate::client_signing::KEYCHAIN_SERVICE, &crate::client_signing::account("g1", "HMAC_DEMO_KEY").unwrap(), HMAC_KEY).unwrap();
    crate::db::db_upsert_saved_request(json!({ "id": "seeded", "name": "Seeded", "protocol": "grpc-web", "url": mock_url, "metadata": [{ "key": "Authorization", "value": format!("Bearer {SAVED_REQUEST_TOKEN}") }] })).unwrap();
    crate::db::db_put_history_entry(json!({ "id": "h1", "timestamp": 1, "protocol": "grpc-web", "methodFullName": "a.B/C", "url": mock_url, "metadata": [{ "key": "x-token", "value": SAVED_REQUEST_TOKEN }] }), 100).unwrap();

    keychain.save(crate::rest::commands::KEYCHAIN_SERVICE, "rest:secret:example", &format!("Bearer {REST_SECRET}")).unwrap();
    let cookie: crate::rest::commands::SaveCookiePayload = serde_json::from_value(json!({ "collectionId": "col_example", "cookie": { "domain": "127.0.0.1", "name": "sid", "value": REST_COOKIE } })).unwrap();
    crate::rest::commands::rest_save_cookie(cookie).await.unwrap();

    // Broker: conn-example on the mocks; conn-archive to archive; conn-token holds the owner's token.
    for id in ["conn-example", "conn-archive"] {
        crate::broker::commands::broker_upsert_connection(serde_json::from_value(connection(id, &mock_url, &tripwire_url)).unwrap(), None, None).await.unwrap();
    }
    let mut secure = connection("conn-token", &mock_url.replace("http://", "https://"), &tripwire_url.replace("pulsar://", "pulsar+ssl://"));
    secure["authType"] = json!("jwt");
    crate::broker::commands::broker_upsert_connection(serde_json::from_value(secure).unwrap(), Some(BROKER_TOKEN.into()), None).await.unwrap();
    let listed = crate::broker::commands::broker_list_connections().await.unwrap();
    let archive_version = serde_json::to_value(&listed).unwrap().as_array().unwrap().iter().find(|c| c["id"] == "conn-archive").unwrap()["configVersion"].as_i64().unwrap();
    let session = crate::broker::commands::begin_topic_session_for("conn-example".into(), crate::broker::topic_session::SessionOwner::Ai).await.unwrap();

    World { mock, mock_url, tripwire_url, tripwire, session, archive_version }
}

// --- the checks -------------------------------------------------------------------------------

/// (e) access follows the capability's op; a write is tier 3, never an entry tool; only the index is tier 0.
fn catalog_problems(name: &str, cap: &Capability) -> Vec<String> {
    let op = cap.op;
    // open_view shows a page and changes no data (catalog::READ_CAPABILITIES says why).
    let reads = op == "read" || op.starts_with("read_") || op.ends_with("_read") || ["list", "history", "investigate", "open_view", "ask"].contains(&op);
    let (access, tier) = (catalog::access(cap), catalog::tier(name, cap));
    let mut out = Vec::new();
    if (access == "read") != reads {
        out.push(format!("{name}: access {access} but capability op {op} says {}", if reads { "read" } else { "write" }));
    }
    if access == "write" && tier != 3 {
        out.push(format!("{name}: a write tool is tier 3, not {tier}"));
    }
    if (tier == 0) != (name == catalog::INDEX_TOOL) {
        out.push(format!("{name}: tier 0 is the index alone"));
    }
    out
}

fn leaked(text: &str) -> Vec<&'static str> {
    SECRETS.iter().copied().filter(|s| text.contains(s)).collect()
}

#[test]
fn every_tool_has_a_contract() {
    registry::ensure_registered();
    let names: Vec<&str> = registry::tools().iter().filter(|t| t.cap.module != "test").map(|t| t.name).collect();
    let mut problems = Vec::new();
    for name in &names {
        let fixtures = CONTRACTS.iter().filter(|(n, _)| n == name).count();
        let skipped = ALLOW_SKIPPED.iter().filter(|(n, _)| n == name).count();
        if fixtures + skipped != 1 {
            problems.push(format!("{name}: needs exactly one contract fixture in ai_bridge/contract_tests.rs CONTRACTS (or a reasoned ALLOW_SKIPPED entry); has {fixtures} fixture(s), {skipped} skip(s)"));
        }
    }
    for (name, _) in CONTRACTS.iter().map(|(n, f)| (n, f)).chain(ALLOW_SKIPPED.iter().map(|(n, _)| (n, &Example))) {
        if !names.contains(name) {
            problems.push(format!("{name}: has a contract entry but is no tool any more; remove it"));
        }
    }
    for (name, reason) in ALLOW_SKIPPED {
        if reason.trim().len() < 40 {
            problems.push(format!("{name}: a skip needs a real reason"));
        }
    }
    for tool in registry::tools().iter().filter(|t| t.cap.module != "test") {
        problems.extend(catalog_problems(tool.name, &tool.cap));
    }
    assert!(problems.is_empty(), "contract table:\n  {}", problems.join("\n  "));
}

#[test]
fn the_catalog_rule_catches_a_misclassified_capability() {
    // An op that reads but is missing from catalog::READ_CAPABILITIES counts as a write: the rule says so.
    assert!(catalog_problems("demo_list", &crate::capability!(demo, list, Allow)).iter().any(|p| p.contains("access write")));
    // A write capability is never an entry tool or tier 2.
    assert!(catalog_problems("vault_read", &crate::capability!(vault, read_value, Deny)).is_empty());
    assert!(catalog_problems("argocd_sync", &crate::capability!(argocd, sync, Ask)).is_empty());
}

struct Approver;

impl confirm::Presenter for Approver {
    fn present(&self, request: &confirm::Request) -> bool {
        let id = request.id.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(5));
            confirm::respond(&id, true, false);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

/// One dispatched call on its own task: a panic inside the tool is reported as such, not as a failed test elsewhere.
async fn run(name: &'static str, args: Value) -> Result<(Result<Value, super::BridgeError>, super::Extra), String> {
    tokio::spawn(async move { super::dispatch_traced("contract-test", name, args, Some("contract".into()), None).await })
        .await
        .map_err(|e| if e.is_panic() { format!("{name}: PANICKED") } else { format!("{name}: {e}") })
}

#[test]
fn every_tool_keeps_its_contract() {
    super::tools::tests::isolated_at("ai_bridge::contract_tests::every_tool_keeps_its_contract", || {
        super::tools::tests::setup();
        let root = std::path::PathBuf::from(std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap());
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let world = seed(&root).await;
            confirm::set_presenter(Some(Arc::new(Approver) as Arc<dyn confirm::Presenter>));
            let conn = store::open().unwrap();
            let mut tools: Vec<_> = registry::tools().into_iter().filter(|t| t.cap.module != "test").collect();
            // The audit read last: it reads back every call made before it.
            tools.sort_by_key(|t| t.name == "ai_audit_read");
            let mut problems: Vec<String> = Vec::new();
            let mut outcomes: Vec<String> = Vec::new();
            let mut links: Vec<&str> = Vec::new();
            let mut answered: Vec<&str> = Vec::new();
            for tool in &tools {
                let name = tool.name;
                let fixture = CONTRACTS.iter().find(|(n, _)| *n == name).map(|(_, f)| f);
                let args = match fixture {
                    Some(With(build)) => build(&world),
                    _ => world.example(tool.handler.example_args()),
                };
                // (a) the fixture is valid for its own schema.
                if let Err(e) = schema::validate(&tool.handler.input_schema(), &args) {
                    problems.push(format!("{name}: fixture fails its own schema: {e}"));
                    continue;
                }
                // (b) denied: refused, and no upstream saw a request.
                permissions::set(&conn, &tool.cap, None, None, Some(Perm::Deny)).unwrap();
                let before = world.upstream_requests();
                match run(name, args.clone()).await {
                    Ok((Err(e), _)) if e.code == "PERMISSION_DENIED" => {}
                    Ok((other, _)) => problems.push(format!("{name}: under Deny answered {other:?}")),
                    Err(panic) => problems.push(panic),
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
                if world.upstream_requests() != before {
                    problems.push(format!("{name}: under Deny {} upstream request(s) went out", world.upstream_requests() - before));
                }
                permissions::set(&conn, &tool.cap, None, None, None).unwrap();
                if ALLOW_SKIPPED.iter().any(|(n, _)| *n == name) {
                    outcomes.push(format!("{name}: allowed run skipped"));
                    continue;
                }
                // (a) allowed: an answer or a structured error, never a panic or a skipped check.
                permissions::set(&conn, &tool.cap, None, None, Some(Perm::Allow)).unwrap();
                let (result, extra) = match run(name, args).await {
                    Ok(done) => done,
                    Err(panic) => {
                        problems.push(panic);
                        continue;
                    }
                };
                match &result {
                    Ok(_) => outcomes.push(format!("{name}: ok")),
                    Err(e) => {
                        outcomes.push(format!("{name}: {} ({})", e.code, e.message_en.chars().take(140).collect::<String>()));
                        if ["INTERNAL", "UNKNOWN_TOOL", "PERMISSION_DENIED"].contains(&e.code.as_str()) || e.code == "NETWORK_DOWN" || e.message_en.trim().is_empty() {
                            problems.push(format!("{name}: allowed, it failed without a structured answer: {e:?}"));
                        }
                    }
                }
                // (c) + (d): the answer line as the MCP server gets it.
                let line = super::server::call_result_line("contract-1", name, result, &extra);
                // The one exception to (c): the asked key's value is the answer; every other seeded secret still counts.
                let asked_value = (name == "vault_read_values").then_some(VAULT_VALUE);
                if asked_value.is_some_and(|value| !line.contains(value)) {
                    problems.push(format!("{name}: its answer does not carry the value of the key it asked for"));
                }
                for secret in leaked(&line).into_iter().filter(|secret| Some(*secret) != asked_value) {
                    problems.push(format!("{name}: its answer carries the seeded secret {secret}"));
                }
                let parsed: Value = serde_json::from_str(line.trim()).unwrap();
                if parsed["ok"] == true {
                    let meta = &parsed["meta"];
                    let bytes = meta["bytes"].as_u64().unwrap_or(u64::MAX) as usize;
                    if meta["tool"] != name || meta["requestId"] != "contract-1" {
                        problems.push(format!("{name}: answer meta missing or wrong: {meta}"));
                    }
                    // An "open in Penguin" link is Penguin's own and never carries a secret-looking value.
                    if let Some(link) = meta.get("openInPenguin") {
                        let link = link.as_str().unwrap_or_default();
                        let decoded: String = url::form_urlencoded::parse(link.split_once('?').map(|(_, q)| q).unwrap_or("").as_bytes()).map(|(_, v)| v.into_owned()).collect::<Vec<_>>().join(" ");
                        if !link.starts_with(super::open_link::PREFIX) || super::redact::secret_like(&decoded) {
                            problems.push(format!("{name}: meta.openInPenguin is not a clean penguin://open/ link: {link}"));
                        }
                        links.push(name);
                    }
                    // So is each item's own (an SLS log's, an alert row's), at any depth of the answer.
                    fn item_links<'a>(value: &'a Value, out: &mut Vec<&'a Value>) {
                        match value {
                            Value::Object(map) => map.iter().for_each(|(k, v)| if k == "openInPenguin" { out.push(v) } else { item_links(v, out) }),
                            Value::Array(items) => items.iter().for_each(|v| item_links(v, out)),
                            _ => {}
                        }
                    }
                    let mut items = Vec::new();
                    item_links(&parsed["data"], &mut items);
                    for link in items {
                        let link = link.as_str().unwrap_or_default();
                        let decoded: String = url::form_urlencoded::parse(link.split_once('?').map(|(_, q)| q).unwrap_or("").as_bytes()).map(|(_, v)| v.into_owned()).collect::<Vec<_>>().join(" ");
                        if !link.starts_with(super::open_link::PREFIX) || super::redact::secret_like(&decoded) {
                            problems.push(format!("{name}: an item's openInPenguin is not a clean penguin://open/ link: {link}"));
                        }
                    }
                    answered.push(name);
                    if bytes > catalog::result_cap(name) || bytes != serde_json::to_vec(&parsed["data"]).unwrap().len() {
                        problems.push(format!("{name}: meta.bytes {bytes} is over the cap {} or not the data's size", catalog::result_cap(name)));
                    }
                }
            }
            // The routed reads reached the platform, each with the seeded token (which no answer above carried back).
            // Argo CD's own API is under /api/v1/ too: the platform's paths are its systems'.
            let routed: Vec<_> = world.mock.requests().into_iter().filter(|r| r.path.starts_with("/api/v1/argocd/") || r.path.starts_with("/api/v1/vault/")).collect();
            if routed.is_empty() || routed.iter().any(|r| r.header("authorization") != Some(format!("Bearer {PLATFORM_TOKEN}").as_str())) {
                problems.push(format!("{} request(s) reached the platform, not every one with its token", routed.len()));
            }
            // The audit rows themselves (every call above, args included) never kept a secret.
            let audit = super::audit::list(&conn, &Default::default()).unwrap();
            for secret in leaked(&serde_json::to_string(&audit).unwrap()) {
                problems.push(format!("the audit log keeps the seeded secret {secret}"));
            }
            // Every answer of these that came back carries its open-in-Penguin link (a recorded call: its call id).
            for name in LINKED_TOOLS {
                if answered.contains(name) && !links.contains(name) {
                    problems.push(format!("{name}: answered without meta.openInPenguin"));
                }
            }
            eprintln!("contract outcomes ({}, {} with an open-in-Penguin link: {}):\n  {}", outcomes.len(), links.len(), links.join(", "), outcomes.join("\n  "));
            assert!(problems.is_empty(), "{} contract problem(s):\n  {}", problems.len(), problems.join("\n  "));
            assert_eq!(outcomes.len(), tools.len(), "every tool ran");
            crate::ops::set_places_for_tests(None);
        });
    });
}
