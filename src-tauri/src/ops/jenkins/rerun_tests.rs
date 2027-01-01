//! 「用同样参数再跑」 against a fake Jenkins: job A/DEPLOY with Active Choices (a namespace list following ENV_TYPE, a
//! services checklist following the namespace, a reference text box, a hidden reference), plain parameters, a password
//! and one added since; build #7 as Jenkins gives it back. What Penguin sends is read from the request body.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use zeroize::Zeroizing;

use super::rerun::{self, Rerun, Row, State};
use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::{argocd, grafana, sls, vault, Places};
use crate::sites::Endpoint;

const JOB: &str = "/job/A/job/DEPLOY";
const SESSION: &str = "JSESSIONID.n0=page-session";
const CRUMB: &str = "page-crumb";
const EMPTY_BOX: &str = r#"<input type="text" name="value" value="" class="jenkins-hidden" />"#;

fn id(n: u8) -> String {
    format!("{n:08}-0000-0000-0000-000000000000")
}

/// One Active Choices parameter's part of the build page, bound to the page's session (as in `uno_tests`).
fn part(name: &str, body: &str, holder: &str, n: u8, refs: &str, hidden: bool) -> String {
    let class = if hidden { "hidden_uno_choice_parameter" } else { "active-choice" };
    let proxy = format!("{holder}_{n}");
    [
        format!(r#"<div class="jenkins-form-item"><div name="parameter" class="{class}" id="choice-parameter-{name}"><input type="hidden" name="name" value="{name}" />{body}</div></div>"#),
        format!(r#"<span class="{holder}-parameter-data-holder" data-proxy-name="{proxy}" data-referenced-parameters="{refs}" data-param-name="p{n}" data-name="{name}"></span>"#),
        format!(r#"<script src="/$stapler/bound/script/$stapler/bound/{}?var={proxy}&amp;methods=doUpdate,getChoicesForUI" type="text/javascript"></script>"#, id(n)),
    ]
    .concat()
}

fn page() -> String {
    [
        r#"<html><head data-rooturl="" data-crumb-header="Jenkins-Crumb" data-crumb-value="page-crumb"></head><body><form>"#.to_owned(),
        part("NAMESPACE", r#"<div class="jenkins-select ac-ignore"><select name="value" class="jenkins-select__input"></select></div>"#, "cascade-choice", 1, "ENV_TYPE", false),
        part("SERVICES", r#"<div id="ecp_x" class="dynamic_checkbox ac-container__wrapper"><div class="ac-container"></div></div>"#, "cascade-choice", 2, "NAMESPACE", false),
        part("Branch", &format!("<div id='formattedHtml_3'></div>{EMPTY_BOX}"), "dynamic-reference", 3, "ENV_TYPE", false),
        part("TRIGGERED_BY", &format!("<div id='formattedHtml_4'></div>{EMPTY_BOX}"), "dynamic-reference", 4, "ENV_TYPE", true),
        // A reference parameter whose script only shows text: nothing to type in, Jenkins fills it in (a job has it
        // only when a test adds its definition).
        part("SHOWN", "<div id='formattedHtml_5'></div>", "dynamic-reference", 5, "ENV_TYPE", false),
        "</form></body></html>".to_owned(),
    ]
    .concat()
}

fn definitions() -> Vec<Value> {
    let active = |name: &str, kind: &str| json!({ "name": name, "type": kind, "description": "" });
    let plain = |name: &str, kind: &str, description: &str, default: Value| json!({ "name": name, "type": kind, "description": description, "defaultParameterValue": { "value": default } });
    vec![
        json!({ "name": "ENV_TYPE", "type": "ChoiceParameterDefinition", "description": "", "choices": ["qat", "uat"], "defaultParameterValue": { "value": "qat" } }),
        active("NAMESPACE", "CascadeChoiceParameter"),
        active("SERVICES", "CascadeChoiceParameter"),
        active("Branch", "DynamicReferenceParameter"),
        active("TRIGGERED_BY", "DynamicReferenceParameter"),
        plain("VERSION", "StringParameterDefinition", "Required", json!("")),
        plain("DRY_RUN", "BooleanParameterDefinition", "", json!(false)),
        plain("NOTE", "StringParameterDefinition", "", json!("n/a")),
        plain("DEPLOY_KEY", "PasswordParameterDefinition", "", json!("pw-default")),
        // Added after #7.
        plain("SKIP_TESTS", "BooleanParameterDefinition", "", json!(true)),
    ]
}

/// What #7 ran with, as Jenkins gives it back: a reference value with the web form's comma, a password without its
/// value, and OLD_FLAG, which the job no longer has.
fn ran() -> Vec<Value> {
    let s = |name: &str, value: &str| json!({ "_class": "hudson.model.StringParameterValue", "name": name, "value": value });
    vec![
        s("ENV_TYPE", "uat"),
        s("NAMESPACE", "ns-u"),
        s("SERVICES", "x,y"),
        s("Branch", "release/1.2,"),
        s("TRIGGERED_BY", "hidden-old,"),
        s("VERSION", "1.2.3"),
        json!({ "_class": "hudson.model.BooleanParameterValue", "name": "DRY_RUN", "value": false }),
        s("NOTE", ""),
        json!({ "_class": "hudson.model.PasswordParameterValue", "name": "DEPLOY_KEY" }),
        s("OLD_FLAG", "true"),
    ]
}

struct Fake {
    defs: Vec<Value>,
    ran: Vec<Value>,
    /// The bound calls answer this status instead (a Jenkins that refuses them).
    refuse: Option<u16>,
    /// The queue item a build gets (none: Jenkins names none).
    queue: Option<u64>,
    /// The hidden value's next reads that fail (500).
    hidden_fails: Mutex<usize>,
    /// What Jenkins' form works the hidden value out as: `<tag>-<ENV_TYPE>`.
    hidden_tag: Arc<Mutex<String>>,
    /// The last `doUpdate` per bound object.
    state: Mutex<HashMap<String, String>>,
}

impl Default for Fake {
    fn default() -> Fake {
        Fake { defs: definitions(), ran: ran(), refuse: None, queue: Some(501), hidden_fails: Mutex::new(0), hidden_tag: Arc::new(Mutex::new("hidden".to_owned())), state: Mutex::default() }
    }
}

impl Fake {
    /// #7 ran `name` with `value` instead.
    fn ran_with(mut self, name: &str, value: Value) -> Fake {
        for p in self.ran.iter_mut().filter(|p| p["name"] == name) {
            p["value"] = value.clone();
        }
        self
    }
}

fn choices(labels: &[&str]) -> Value {
    json!([labels, labels.iter().map(|l| l.replace(":selected", "")).collect::<Vec<_>>()])
}

fn handle(fake: &Fake, req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    if path == format!("{JOB}/api/json") {
        // #8 is the rerun's build, just left queue item 501.
        let now = crate::ai_bridge::store::now_ms();
        let builds = json!([
            { "number": 8, "queueId": 501, "result": null, "building": true, "timestamp": now, "duration": 0, "actions": [{ "causes": [{ "userName": "albert" }] }] },
            { "number": 7, "queueId": 400, "result": "SUCCESS", "building": false, "timestamp": now - 3_600_000, "duration": 2, "actions": [{ "parameters": fake.ran }] }
        ]);
        return Resp::json(200, json!({ "fullName": "A/DEPLOY", "buildable": true, "property": [{ "parameterDefinitions": fake.defs }], "builds": builds }));
    }
    if path == format!("{JOB}/7/api/json") {
        return Resp::json(200, json!({ "number": 7, "building": false, "actions": [{ "causes": [{ "userName": "albert" }] }, { "parameters": fake.ran }] }));
    }
    if req.method == "GET" && path == format!("{JOB}/build") {
        fake.state.lock().unwrap().clear();
        return Resp::text(405, &page()).with("Set-Cookie", &format!("{SESSION}; Path=/; HttpOnly"));
    }
    if req.method == "POST" && path == format!("{JOB}/buildWithParameters") {
        return match fake.queue {
            Some(q) => Resp::text(201, "").with("Location", &format!("http://jenkins.example.invalid/queue/item/{q}/")),
            None => Resp::text(201, ""),
        };
    }
    let Some(rest) = path.strip_prefix("/$stapler/bound/") else { return Resp::text(404, "Not Found") };
    let (bound, method) = rest.split_once('/').unwrap_or((rest, ""));
    let in_session = req.header("cookie").is_some_and(|c| c.contains(SESSION));
    let crumbed = req.header("jenkins-crumb") == Some(CRUMB) && req.header("crumb") == Some(CRUMB);
    if !in_session || !crumbed || req.method != "POST" {
        return Resp::text(404, "Not Found");
    }
    if let Some(status) = fake.refuse {
        return Resp::text(status, "refused");
    }
    if method == "doUpdate" {
        fake.state.lock().unwrap().insert(bound.to_owned(), req.json()[0].as_str().unwrap_or("").to_owned());
        return Resp::json(200, Value::Null);
    }
    let state = fake.state.lock().unwrap().get(bound).cloned().unwrap_or_default();
    if bound.starts_with(&id(4)) && method == "getChoicesAsStringForUI" {
        let mut fails = fake.hidden_fails.lock().unwrap();
        if *fails > 0 {
            *fails -= 1;
            return Resp::text(500, "failed");
        }
    }
    let html = |s: String| Resp::json(200, Value::String(s));
    match (bound[..8].parse::<u8>().unwrap(), method, state.as_str()) {
        (1, "getChoicesForUI", "ENV_TYPE=qat") => Resp::json(200, choices(&["ns-a:selected", "ns-b"])),
        (1, "getChoicesForUI", "ENV_TYPE=uat") => Resp::json(200, choices(&["ns-u"])),
        (1, "getChoicesForUI", _) => Resp::json(200, choices(&[])),
        (2, "getChoicesForUI", "NAMESPACE=ns-a") => Resp::json(200, choices(&["admin", "auth"])),
        (2, "getChoicesForUI", "NAMESPACE=ns-u") => Resp::json(200, choices(&["x", "y", "z"])),
        (2, "getChoicesForUI", _) => Resp::json(200, choices(&[])),
        (3, "getChoicesAsStringForUI", _) => html(r#"<input name="value" value="main" class="setting-input">"#.to_owned()),
        (4, "getChoicesAsStringForUI", s) => html(format!(r#"<input type="hidden" name="value" value="{}-{}">"#, fake.hidden_tag.lock().unwrap(), s.trim_start_matches("ENV_TYPE="))),
        (5, "getChoicesAsStringForUI", _) => html("<b>the uat lane</b>".to_owned()),
        _ => Resp::text(500, "unexpected"),
    }
}

async fn serve_fake(fake: Fake) -> Mock {
    let fake = Arc::new(fake);
    serve(move |req| handle(&fake, req)).await
}

fn target(mock: &Mock) -> Target {
    Target::new(&mock.url, "dev".into(), Zeroizing::new("token".into()), SecretKind::Token).unwrap()
}

fn given(overrides: Value) -> Map<String, Value> {
    overrides.as_object().cloned().unwrap_or_default()
}

async fn plan_of(mock: &Mock, overrides: Value) -> Result<Rerun, BridgeError> {
    Ok(rerun::plan(&target(mock), "A/DEPLOY", 7, &given(overrides), Some(1)).await?.1)
}

/// The rerun of #7 started as the page and the AI start it (no idempotency key).
async fn start(mock: &Mock, places: &Here, overrides: Value) -> Result<Value, BridgeError> {
    let t = target(mock);
    let asked = given(overrides);
    let (_, plan) = rerun::plan(&t, "A/DEPLOY", 7, &asked, Some(1)).await?;
    rerun::start(places, &t, "A/DEPLOY", &plan, &asked, None).await
}

fn row<'a>(plan: &'a Rerun, name: &str) -> &'a Row {
    plan.rows.iter().find(|r| r.name == name).unwrap()
}

/// What the rerun sent Jenkins, sorted by name.
fn sent(mock: &Mock) -> Vec<(String, String)> {
    let body = mock.requests().into_iter().find(|r| r.path.ends_with("/buildWithParameters")).expect("a build was started").body;
    let mut sent: Vec<(String, String)> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
    sent.sort();
    sent
}

fn posted(mock: &Mock) -> usize {
    mock.requests().iter().filter(|r| r.method == "POST" && !r.path.starts_with("/$stapler/")).count()
}

/// A test's own database file (the rerun records and the ledger), and the fake Jenkins when a test calls the tools.
struct Here(std::path::PathBuf, Option<String>);

fn here() -> Here {
    Here(std::env::temp_dir().join(format!("pgrerun-{}.sqlite3", uuid::Uuid::new_v4().simple())), None)
}

/// `here`, with `mock` as Penguin's Jenkins (the page's commands run `tools::run` and `tools::jenkins_builds`).
fn here_at(mock: &Mock) -> Here {
    let mut places = here();
    places.1 = Some(mock.url.clone());
    places
}

impl Drop for Here {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Places for Here {
    fn vault(&self, _site: &str, _env: &str) -> Result<vault::Target, BridgeError> {
        Err(BridgeError::internal("not in this test"))
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<argocd::Target, BridgeError> {
        Err(BridgeError::internal("not in this test"))
    }
    fn jenkins(&self) -> Result<Target, BridgeError> {
        let url = self.1.as_deref().ok_or_else(|| BridgeError::internal("not in this test"))?;
        Target::new(url, "dev".into(), Zeroizing::new("token".into()), SecretKind::Token)
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        Err(BridgeError::internal("not in this test"))
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        Err(BridgeError::internal("not in this test"))
    }
    fn address(&self, _site: &str, _env: &str, _kind: Endpoint) -> Option<String> {
        None
    }
    fn record(&self, _site: &str, _env: &str, _kind: Endpoint, _url: &str, _status: &'static str) {}
    fn db(&self) -> Result<rusqlite::Connection, BridgeError> {
        rusqlite::Connection::open(&self.0).map_err(|e| BridgeError::internal(e.to_string()))
    }
}

fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[tokio::test]
async fn a_rerun_copies_every_value_as_it_was() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let states: Vec<(&str, State)> = plan.rows.iter().map(|r| (r.name.as_str(), r.state)).collect();
    use State::*;
    assert_eq!(states, vec![
        ("ENV_TYPE", Same), ("NAMESPACE", Same), ("SERVICES", Same), ("Branch", Same), ("TRIGGERED_BY", Hidden), ("VERSION", Same),
        ("DRY_RUN", Same), ("NOTE", Same), ("DEPLOY_KEY", Password), ("SKIP_TESTS", Added), ("OLD_FLAG", Removed),
    ]);
    assert!(!plan.blocked);
    // The reference value reads without the web form's comma, an empty value stays empty, a Boolean is its text.
    assert_eq!((row(&plan, "Branch").send.as_deref(), row(&plan, "NOTE").send.as_deref(), row(&plan, "DRY_RUN").send.as_deref()), (Some("release/1.2"), Some(""), Some("false")));
    let places = here();
    let answer = start(&mock, &places, json!({})).await.unwrap();
    assert_eq!(sent(&mock), pairs(&[
        // `trigger` gives a reference value with the plugin's box its comma back, as the web form sends it.
        ("Branch", "release/1.2,"),
        ("DRY_RUN", "false"),
        ("ENV_TYPE", "uat"),
        ("NAMESPACE", "ns-u"),
        ("NOTE", ""),
        ("SERVICES", "x,y"),
        ("SKIP_TESTS", "true"),
        ("TRIGGERED_BY", "hidden-uat,"),
        ("VERSION", "1.2.3"),
    ]));
    assert_eq!((answer["queueId"].clone(), answer["fromBuild"].clone(), answer["job"].clone()), (json!(501), json!(7), json!("A/DEPLOY")));
    assert!(answer.get("unchecked").is_none(), "{answer}");
}

#[tokio::test]
async fn a_rerun_leaves_passwords_out_so_jenkins_uses_the_job_default() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "DEPLOY_KEY").state, row(&plan, "DEPLOY_KEY").send.as_deref()), (State::Password, None));
    // Left empty in the form: still not sent.
    assert_eq!(plan_of(&mock, json!({ "DEPLOY_KEY": "" })).await.unwrap().send().get("DEPLOY_KEY"), None);
    let answer = start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).iter().all(|(name, _)| name != "DEPLOY_KEY"));
    assert_eq!(answer["notCopied"][0]["name"], json!("DEPLOY_KEY"));
    // One typed now is sent (and never shown back).
    let mock = serve_fake(Fake::default()).await;
    let answer = start(&mock, &here(), json!({ "DEPLOY_KEY": "typed-now" })).await.unwrap();
    assert!(sent(&mock).contains(&("DEPLOY_KEY".to_owned(), "typed-now".to_owned())));
    assert!(!answer.to_string().contains("typed-now"), "{answer}");
}

#[tokio::test]
async fn a_rerun_sends_defaults_for_parameters_added_since() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "SKIP_TESTS").state, row(&plan, "SKIP_TESTS").old.as_deref(), row(&plan, "SKIP_TESTS").send.as_deref()), (State::Added, None, Some("true")));
    // Given its default: still added, not a change.
    assert_eq!(row(&plan_of(&mock, json!({ "SKIP_TESTS": "true" })).await.unwrap(), "SKIP_TESTS").state, State::Added);
    let answer = start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).contains(&("SKIP_TESTS".to_owned(), "true".to_owned())));
    assert!(answer["changed"].as_array().unwrap().iter().any(|r| r["name"] == "SKIP_TESTS" && r["sent"] == "true"), "{answer}");
}

#[tokio::test]
async fn an_added_parameter_whose_default_is_unknown_is_left_out() {
    let mut fake = Fake::default();
    // An Active Choices list added since, not on the build page: its default cannot be read.
    fake.defs.push(json!({ "name": "NEW_LIST", "type": "CascadeChoiceParameter", "description": "" }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "NEW_LIST").state, row(&plan, "NEW_LIST").send.as_deref()), (State::AddedUnknown, None));
    assert!(!plan.blocked);
    start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).iter().all(|(name, _)| name != "NEW_LIST"));
}

#[tokio::test]
async fn a_rerun_drops_parameters_the_job_no_longer_has() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let last = plan.rows.last().unwrap();
    assert_eq!((last.name.as_str(), last.state, last.old.as_deref(), last.send.as_deref()), ("OLD_FLAG", State::Removed, Some("true"), None));
    start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).iter().all(|(name, _)| name != "OLD_FLAG"));
}

#[tokio::test]
async fn a_rerun_recomputes_hidden_values_instead_of_copying_them() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let hidden = row(&plan, "TRIGGERED_BY");
    // Worked out at #7's values, as Jenkins' form would now.
    assert_eq!((hidden.state, hidden.old.as_deref(), hidden.send.as_deref()), (State::Hidden, Some("hidden-old"), Some("hidden-uat")));
    assert_eq!(plan.send().get("TRIGGERED_BY"), Some(&json!("hidden-uat")), "sent as shown");
    // The AI's placeholder handed back is no value.
    let answer = start(&mock, &here(), json!({ "TRIGGERED_BY": HIDDEN_FOR_AI })).await.unwrap();
    assert!(sent(&mock).contains(&("TRIGGERED_BY".to_owned(), "hidden-uat,".to_owned())));
    let text = answer.to_string();
    assert!(!text.contains("hidden-uat") && !text.contains("hidden-old"), "{text}");
    let mut masked = plan.clone();
    masked.mask();
    assert_eq!((row(&masked, "TRIGGERED_BY").old.as_deref(), row(&masked, "TRIGGERED_BY").send.as_deref()), (Some(HIDDEN_FOR_AI), Some(HIDDEN_FOR_AI)));
    assert_eq!(row(&masked, "Branch").old.as_deref(), Some("release/1.2"), "only secrets are masked");
}

/// The hidden reference's value reads, as Jenkins answers them.
fn worked_out(mock: &Mock) -> usize {
    mock.requests().iter().filter(|r| r.path.starts_with(&format!("/$stapler/bound/{}/getChoicesAsStringForUI", id(4)))).count()
}

#[tokio::test]
async fn a_hidden_value_is_worked_out_once_and_sent_as_shown() {
    let mock = serve_fake(Fake::default()).await;
    let (t, places) = (target(&mock), here());
    let (_, plan) = rerun::plan(&t, "A/DEPLOY", 7, &Map::new(), Some(1)).await.unwrap();
    let read = worked_out(&mock);
    assert!(read >= 1);
    rerun::start(&places, &t, "A/DEPLOY", &plan, &Map::new(), None).await.unwrap();
    assert!(sent(&mock).contains(&("TRIGGERED_BY".to_owned(), "hidden-uat,".to_owned())));
    assert_eq!(worked_out(&mock), read, "trigger did not work it out again");
}

/// The hidden values the page's popup showed (its rows, the page's own unmasked copy): what its 开始 hands back, as the
/// popup picks them (each row with a value Jenkins' form fills in: `hidden`, or `same` when it came out as #7 had it).
fn shown_in(preview: &Value) -> Value {
    let filled_in = |name: &Value| preview["parameters"].as_array().unwrap().iter().any(|p| &p["name"] == name && p["control"] == "hidden");
    let rows = preview["rerun"]["rows"].as_array().unwrap();
    Value::Object(rows.iter().filter(|r| r.get("send").is_some() && filled_in(&r["name"])).map(|r| (r["name"].as_str().unwrap().to_owned(), r["send"].clone())).collect())
}

/// Plan D5 on the page: its 开始 goes through `tools::run` (the Tauri command), which plans again. A hidden value
/// Jenkins now works out otherwise starts nothing (the popup checks again and shows it); shown, it is what is sent.
#[tokio::test]
async fn the_popups_start_sends_the_hidden_values_it_showed_or_nothing() {
    let fake = Fake::default();
    let tag = Arc::clone(&fake.hidden_tag);
    let mock = serve_fake(fake).await;
    let places = here_at(&mock);
    let preview = || crate::ops::tools::jenkins_builds(json!({ "job": "A/DEPLOY", "limit": 1, "rerun_of": 7 }), &places, true);
    let start = |shown: Value| crate::ops::tools::run("jenkins_trigger", json!({ "job": "A/DEPLOY", "parameters": {}, "from_build": 7, "shown": shown }), &places);
    let shown = shown_in(&preview().await.unwrap());
    assert_eq!(shown, json!({ "TRIGGERED_BY": "hidden-uat" }));
    // Someone pushes before 开始: Jenkins' form now works it out as moved-uat.
    *tag.lock().unwrap() = "moved".to_owned();
    let error = start(shown).await.unwrap_err();
    assert_eq!((error.code.as_str(), error.retryable), ("RERUN_CHANGED", false));
    assert_eq!(posted(&mock), 0, "nothing was started");
    // Checked again, the popup shows the new value; 开始 then sends exactly it.
    let shown = shown_in(&preview().await.unwrap());
    assert_eq!(shown, json!({ "TRIGGERED_BY": "moved-uat" }));
    let answer = start(shown).await.unwrap();
    assert_eq!((answer["queueId"].clone(), posted(&mock)), (json!(501), 1));
    assert!(sent(&mock).contains(&("TRIGGERED_BY".to_owned(), "moved-uat,".to_owned())), "{:?}", sent(&mock));
    // Nothing Jenkins fills in shown (it was to be worked out as the run starts): nothing to hold the start to.
    *tag.lock().unwrap() = "later".to_owned();
    assert!(start(json!({})).await.is_ok());
}

/// Decided 2026-12-07 (fix round 2): a value Jenkins' form works out as #7 had it goes as it was, `same`, from this one
/// plan. The page's popup counts it 照原样; the AI's card lists it once, with the values Penguin copied (no note, as
/// the popup has none), not under 和 #7 不一样; the AI sees it masked. The page's 开始 is still held to the value shown.
#[tokio::test]
async fn a_hidden_value_worked_out_as_it_was_counts_as_same_for_the_page_and_the_ai() {
    use crate::ai_bridge::readable::{jenkins_rerun, ReadableValue, Source};
    let fake = Fake::default().ran_with("TRIGGERED_BY", json!("hidden-uat,"));
    let tag = Arc::clone(&fake.hidden_tag);
    let mock = serve_fake(fake).await;
    let places = here_at(&mock);
    let preview = || crate::ops::tools::jenkins_builds(json!({ "job": "A/DEPLOY", "limit": 1, "rerun_of": 7 }), &places, true);
    let page = preview().await.unwrap();
    let hidden = page["rerun"]["rows"].as_array().unwrap().iter().find(|r| r["name"] == "TRIGGERED_BY").unwrap().clone();
    assert_eq!(hidden, json!({ "name": "TRIGGERED_BY", "state": "same", "old": "hidden-uat", "send": "hidden-uat" }));
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let card = jenkins_rerun("A/DEPLOY", "jenkins.example.invalid", &plan);
    let listed: Vec<(&str, &crate::ai_bridge::readable::Row)> =
        card.sections.iter().flat_map(|s| s.rows.iter().map(move |r| (s.title.zh.as_str(), r))).filter(|(_, r)| r.raw_key.as_deref() == Some("TRIGGERED_BY")).collect();
    assert_eq!(listed.len(), 1, "listed once: {listed:?}");
    let (section, r) = listed[0];
    assert!(section != "和 #7 不一样" && r.source == Source::Penguin && r.change.is_none(), "{section}: {r:?}");
    assert_eq!(r.value, ReadableValue::Text { text: "hidden-uat".into() });
    assert!(card.warnings.iter().all(|w| !w.text.zh.contains("Jenkins 自己填")), "{:?}", card.warnings);
    let mut masked = plan.clone();
    masked.mask();
    let ai = row(&masked, "TRIGGERED_BY");
    assert_eq!((ai.state, ai.old.as_deref(), ai.send.as_deref()), (State::Same, Some(HIDDEN_FOR_AI), None));
    // 开始 with what the popup showed: held to it, as a hidden value worked out otherwise is.
    let start = |shown: Value| crate::ops::tools::run("jenkins_trigger", json!({ "job": "A/DEPLOY", "parameters": {}, "from_build": 7, "shown": shown }), &places);
    let shown = shown_in(&page);
    assert_eq!(shown, json!({ "TRIGGERED_BY": "hidden-uat" }));
    *tag.lock().unwrap() = "moved".to_owned();
    assert_eq!(start(shown.clone()).await.unwrap_err().code, "RERUN_CHANGED");
    assert_eq!(posted(&mock), 0, "nothing was started");
    *tag.lock().unwrap() = "hidden".to_owned();
    let answer = start(shown).await.unwrap();
    assert!(sent(&mock).contains(&("TRIGGERED_BY".to_owned(), "hidden-uat,".to_owned())), "{:?}", sent(&mock));
    let changed: Vec<&str> = answer["changed"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(changed, ["SKIP_TESTS"], "as it was: not among what changed");
}

#[tokio::test]
async fn a_hidden_value_that_cannot_be_worked_out_is_left_to_trigger() {
    // The check's read and its one retry fail; the read when the run starts works.
    let mock = serve_fake(Fake { hidden_fails: Mutex::new(2), ..Fake::default() }).await;
    let (t, places) = (target(&mock), here());
    let (_, plan) = rerun::plan(&t, "A/DEPLOY", 7, &Map::new(), Some(1)).await.unwrap();
    let hidden = row(&plan, "TRIGGERED_BY");
    assert_eq!((hidden.state, hidden.send.as_deref()), (State::Hidden, None));
    assert_eq!(plan.send().get("TRIGGERED_BY"), None);
    rerun::start(&places, &t, "A/DEPLOY", &plan, &Map::new(), None).await.unwrap();
    assert!(sent(&mock).contains(&("TRIGGERED_BY".to_owned(), "hidden-uat,".to_owned())), "{:?}", sent(&mock));
}

#[tokio::test]
async fn the_lists_are_read_with_the_builds_values_and_the_overrides_on_top() {
    let mock = serve_fake(Fake::default()).await;
    // At #7's values: uat lists ns-u, ns-u lists x, y and z.
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "NAMESPACE").state, row(&plan, "SERVICES").state, row(&plan, "TRIGGERED_BY").send.as_deref()), (State::Same, State::Same, Some("hidden-uat")));
    // ENV_TYPE given as qat: the namespace list and the hidden value follow it; the services list stays at #7's namespace.
    let plan = plan_of(&mock, json!({ "ENV_TYPE": "qat" })).await.unwrap();
    assert_eq!((row(&plan, "NAMESPACE").state, row(&plan, "NAMESPACE").gone.clone()), (State::Stale, vec!["ns-u".to_owned()]));
    assert_eq!(row(&plan, "SERVICES").state, State::Same);
    assert_eq!(row(&plan, "TRIGGERED_BY").send.as_deref(), Some("hidden-qat"));
}

#[tokio::test]
async fn a_rerun_sends_unread_choices_as_they_were_and_says_why() {
    let mock = serve_fake(Fake { refuse: Some(500), ..Fake::default() }).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    for name in ["NAMESPACE", "SERVICES", "Branch"] {
        let r = row(&plan, name);
        assert_eq!((r.state, r.why.as_deref()), (State::Unread, Some("500")), "{name}");
    }
    // Hidden, and its value could not be worked out now: Jenkins fills it in when the run starts.
    assert_eq!((row(&plan, "TRIGGERED_BY").state, row(&plan, "TRIGGERED_BY").send.as_deref()), (State::Hidden, None));
    assert!(!plan.blocked);
    let answer = start(&mock, &here(), json!({})).await.unwrap();
    let sent = sent(&mock);
    for (name, value) in [("NAMESPACE", "ns-u"), ("SERVICES", "x,y"), ("Branch", "release/1.2,")] {
        assert!(sent.contains(&(name.to_owned(), value.to_owned())), "{name}: {sent:?}");
    }
    assert_eq!(answer["unchecked"], json!(["NAMESPACE", "SERVICES", "Branch"]));
}

#[tokio::test]
async fn a_value_jenkins_does_not_give_back_is_lost_not_guessed() {
    let mut fake = Fake::default();
    // Some plugins' parameter values are exported without a value.
    fake.ran.retain(|p| p["name"] != "NOTE");
    fake.ran.push(json!({ "_class": "org.example.CustomParameterValue", "name": "NOTE" }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "NOTE").state, row(&plan, "NOTE").send.as_deref()), (State::Lost, None));
    let answer = start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).iter().all(|(name, _)| name != "NOTE"), "not its default n/a either: Jenkins applies it");
    assert!(answer["notCopied"].as_array().unwrap().iter().any(|r| r["name"] == "NOTE" && r["state"] == "lost"), "{answer}");
}

#[tokio::test]
async fn a_run_parameter_is_sent_as_job_and_number() {
    let mut fake = Fake::default();
    fake.defs.push(json!({ "name": "BASE", "type": "RunParameterDefinition", "description": "" }));
    fake.defs.push(json!({ "name": "BASE_UNKNOWN", "type": "RunParameterDefinition", "description": "" }));
    fake.ran.push(json!({ "_class": "hudson.model.RunParameterValue", "name": "BASE", "jobName": "A/BUILD", "number": "42" }));
    // Without the fields Jenkins reads back, it is not guessed.
    fake.ran.push(json!({ "_class": "hudson.model.RunParameterValue", "name": "BASE_UNKNOWN" }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "BASE").state, row(&plan, "BASE").send.as_deref()), (State::Same, Some("A/BUILD#42")));
    assert_eq!(row(&plan, "BASE_UNKNOWN").state, State::Lost);
    start(&mock, &here(), json!({})).await.unwrap();
    assert!(sent(&mock).contains(&("BASE".to_owned(), "A/BUILD#42".to_owned())));
}

#[tokio::test]
async fn a_choice_no_longer_offered_blocks_the_rerun() {
    // A plain choice list.
    let mock = serve_fake(Fake::default().ran_with("ENV_TYPE", json!("prod"))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "ENV_TYPE").state, row(&plan, "ENV_TYPE").gone.clone(), row(&plan, "ENV_TYPE").send.as_deref()), (State::Stale, vec!["prod".to_owned()], None));
    assert!(plan.blocked);
    // An Active Choices list of several picks: one gone is enough.
    let mock = serve_fake(Fake::default().ran_with("SERVICES", json!("x,gone-svc"))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "SERVICES").state, row(&plan, "SERVICES").gone.clone()), (State::Stale, vec!["gone-svc".to_owned()]));
    assert_eq!(plan.rows.iter().filter(|r| r.state.blocks()).count(), 1);
    let error = start(&mock, &here(), json!({})).await.unwrap_err();
    assert_eq!(error.code, "RERUN_BLOCKED");
    assert!(error.message_zh.contains("#7 有 1 项不能照原样重跑，没有触发：SERVICES（选项里已经没有 gone-svc）"), "{}", error.message_zh);
    assert!(error.message_en.contains("SERVICES (gone-svc is no longer a choice)"), "{}", error.message_en);
    let details = error.details.as_deref().unwrap();
    assert_eq!(details["candidates"], json!([{ "name": "SERVICES", "choices": ["x", "y", "z"] }]));
    // Every row, the ones that do not block too.
    let rows = details["rows"].as_array().unwrap();
    assert_eq!(rows.len(), plan.rows.len());
    assert_eq!(rows.iter().find(|r| r["name"] == "SERVICES").unwrap()["gone"], json!(["gone-svc"]));
    assert_eq!(posted(&mock), 0, "nothing was triggered");
}

#[tokio::test]
async fn a_file_parameter_is_known_by_its_definition_or_by_its_value_class() {
    let mut fake = Fake::default();
    // The File Parameters plugin's kind, and #7 without a value for it.
    fake.defs.push(json!({ "name": "B64", "type": "Base64FileParameterDefinition", "description": "" }));
    // A kind Penguin does not know, whose value #7 kept as a file.
    fake.defs.push(json!({ "name": "UPLOAD", "type": "org.example.UploadParameterDefinition", "description": "" }));
    fake.ran.push(json!({ "_class": "hudson.model.FileParameterValue", "name": "UPLOAD", "originalFileName": "a.zip" }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "B64").state, row(&plan, "UPLOAD").state, plan.blocked), (State::File, State::File, true));
    let error = start(&mock, &here(), json!({})).await.unwrap_err();
    assert!(error.message_en.contains("B64 (a file parameter), UPLOAD (a file parameter)"), "{}", error.message_en);
    assert_eq!(posted(&mock), 0);
}

#[tokio::test]
async fn a_boolean_whose_old_value_is_not_true_or_false_is_stale() {
    // DRY_RUN became a switch after #7: Jenkins would read "yes" as false.
    let mock = serve_fake(Fake::default().ran_with("DRY_RUN", json!("yes"))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let dry = row(&plan, "DRY_RUN");
    assert_eq!((dry.state, dry.gone.clone(), dry.send.as_deref(), plan.blocked), (State::Stale, vec!["yes".to_owned()], None, true));
    let error = start(&mock, &here(), json!({})).await.unwrap_err();
    assert_eq!(error.details.as_deref().unwrap()["candidates"], json!([{ "name": "DRY_RUN", "choices": ["true", "false"] }]));
    // A switch given now is checked the same way.
    assert_eq!(row(&plan_of(&mock, json!({ "DRY_RUN": "true" })).await.unwrap(), "DRY_RUN").state, State::Override);
}

#[tokio::test]
async fn a_file_parameter_blocks_the_rerun() {
    let mut fake = Fake::default();
    fake.defs.push(json!({ "name": "UPLOAD", "type": "FileParameterDefinition", "description": "" }));
    fake.ran.push(json!({ "_class": "hudson.model.FileParameterValue", "name": "UPLOAD", "originalFileName": "a.zip" }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "UPLOAD").state, plan.blocked), (State::File, true));
    let error = start(&mock, &here(), json!({})).await.unwrap_err();
    assert_eq!(error.code, "RERUN_BLOCKED");
    assert!(error.message_zh.contains("UPLOAD（文件参数）"), "{}", error.message_zh);
    assert!(error.details.as_deref().unwrap()["fix"].as_str().unwrap().contains("Jenkins page"));
    assert_eq!(posted(&mock), 0);
}

#[tokio::test]
async fn an_empty_required_value_blocks_the_rerun() {
    let mock = serve_fake(Fake::default().ran_with("VERSION", json!(""))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    assert_eq!((row(&plan, "VERSION").state, plan.blocked), (State::Required, true));
    assert!(start(&mock, &here(), json!({})).await.unwrap_err().message_en.contains("VERSION (required, was empty)"));
    // A value given now unblocks it.
    let fixed = plan_of(&mock, json!({ "VERSION": "1.2.4" })).await.unwrap();
    assert_eq!((row(&fixed, "VERSION").state, row(&fixed, "VERSION").send.as_deref(), fixed.blocked), (State::Override, Some("1.2.4"), false));
}

#[tokio::test]
async fn a_required_parameter_added_since_takes_its_default_and_does_not_block() {
    let mut fake = Fake::default();
    // Added after #7, required, its default empty: #7 never had it, so it is not 「必填，当时是空的」 (plan §3.2: added
    // comes before required).
    fake.defs.push(json!({ "name": "VERSION2", "type": "StringParameterDefinition", "description": "Required", "defaultParameterValue": { "value": "" } }));
    let mock = serve_fake(fake).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let added = row(&plan, "VERSION2");
    assert_eq!((added.state, added.send.as_deref(), plan.blocked), (State::Added, Some(""), false));
    // A value given now is checked again.
    assert_eq!(row(&plan_of(&mock, json!({ "VERSION2": " " })).await.unwrap(), "VERSION2").state, State::Required);
}

#[tokio::test]
async fn a_value_over_64_kib_blocks_the_rerun() {
    let long = "x".repeat(MAX_PARAM_VALUE + 1);
    let mock = serve_fake(Fake::default().ran_with("NOTE", json!(long))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let note = row(&plan, "NOTE");
    assert_eq!((note.state, note.send.as_deref(), plan.blocked), (State::TooBig, None, true));
    // The page has it whole (and shows it cut), with its size.
    assert_eq!((note.old.as_deref().map(str::len), note.bytes), (Some(MAX_PARAM_VALUE + 1), Some(MAX_PARAM_VALUE + 1)));
    assert!(start(&mock, &here(), json!({})).await.unwrap_err().message_en.contains("NOTE (over 64 KiB)"));
}

#[tokio::test]
async fn a_too_big_value_reaches_the_ai_as_200_characters_and_its_size() {
    let long = "界".repeat(MAX_PARAM_VALUE / 3 + 1);
    let mock = serve_fake(Fake::default().ran_with("NOTE", json!(long))).await;
    let plan = plan_of(&mock, json!({})).await.unwrap();
    let mut masked = plan.clone();
    masked.mask();
    let note = row(&masked, "NOTE");
    assert_eq!((note.old.clone(), note.bytes), (Some(format!("{}…", "界".repeat(200))), Some(long.len())));
    let error = start(&mock, &here(), json!({})).await.unwrap_err();
    let rows = &error.details.as_deref().unwrap()["rows"];
    let shown = rows.as_array().unwrap().iter().find(|r| r["name"] == "NOTE").unwrap();
    assert_eq!((shown["old"].as_str().map(|o| o.chars().count()), shown["bytes"].clone()), (Some(201), json!(long.len())));
}

#[tokio::test]
async fn send_is_left_out_when_it_equals_old() {
    let mock = serve_fake(Fake::default()).await;
    let mut masked = plan_of(&mock, json!({ "VERSION": "2.0.0" })).await.unwrap();
    // Compared before masking: the page's copy keeps both.
    assert_eq!(row(&masked, "NOTE").send.as_deref(), Some(""));
    masked.mask();
    let shown = |name: &str| (row(&masked, name).old.clone(), row(&masked, name).send.clone());
    assert_eq!(shown("ENV_TYPE"), (Some("uat".to_owned()), None));
    assert_eq!(shown("NOTE"), (Some(String::new()), None));
    assert_eq!(shown("VERSION"), (Some("1.2.3".to_owned()), Some("2.0.0".to_owned())));
    assert_eq!(shown("SKIP_TESTS"), (None, Some("true".to_owned())));
    assert_eq!(shown("TRIGGERED_BY"), (Some(HIDDEN_FOR_AI.to_owned()), Some(HIDDEN_FOR_AI.to_owned())), "hidden-old and hidden-uat differ");
}

#[tokio::test]
async fn overrides_change_single_names_and_are_checked_again() {
    let mock = serve_fake(Fake::default()).await;
    let plan = plan_of(&mock, json!({ "VERSION": "2.0.0", "ENV_TYPE": "uat" })).await.unwrap();
    let version = row(&plan, "VERSION");
    assert_eq!((version.state, version.old.as_deref(), version.send.as_deref()), (State::Override, Some("1.2.3"), Some("2.0.0")));
    // The value it had anyway is no change; the rest are copied.
    assert_eq!(row(&plan, "ENV_TYPE").state, State::Same);
    assert_eq!(plan.rows.iter().filter(|r| r.state == State::Override).count(), 1);
    // Checked again: required, the list's choices now, size.
    assert_eq!(row(&plan_of(&mock, json!({ "VERSION": " " })).await.unwrap(), "VERSION").state, State::Required);
    let stale = plan_of(&mock, json!({ "SERVICES": "z,nope" })).await.unwrap();
    assert_eq!((row(&stale, "SERVICES").state, row(&stale, "SERVICES").gone.clone()), (State::Stale, vec!["nope".to_owned()]));
    let too_big = plan_of(&mock, json!({ "NOTE": "x".repeat(MAX_PARAM_VALUE + 1) })).await.unwrap_err();
    assert_eq!(too_big.code, "INVALID_ARGS");
    // A list read at the value given: a namespace given now lists its services.
    let other = plan_of(&mock, json!({ "ENV_TYPE": "qat", "NAMESPACE": "ns-a", "SERVICES": "auth" })).await.unwrap();
    assert!(!other.blocked, "{:?}", other.rows);
    start(&mock, &here(), json!({ "VERSION": "2.0.0" })).await.unwrap();
    assert!(sent(&mock).contains(&("VERSION".to_owned(), "2.0.0".to_owned())));
}

#[tokio::test]
async fn an_override_equal_to_what_the_row_sends_is_not_an_override() {
    // The lists cannot be read: NAMESPACE given as it was stays unchecked, not changed.
    let mock = serve_fake(Fake { refuse: Some(500), ..Fake::default() }).await;
    let plan = plan_of(&mock, json!({ "NAMESPACE": "ns-u", "VERSION": "1.2.3", "SKIP_TESTS": "true" })).await.unwrap();
    let states: Vec<State> = ["NAMESPACE", "VERSION", "SKIP_TESTS"].iter().map(|n| row(&plan, n).state).collect();
    assert_eq!(states, vec![State::Unread, State::Same, State::Added]);
    assert!(plan.rows.iter().all(|r| r.state != State::Override));
}

#[tokio::test]
async fn the_ai_placeholder_is_not_an_override() {
    let mock = serve_fake(Fake::default()).await;
    let copied = json!({ "TRIGGERED_BY": HIDDEN_FOR_AI, "DEPLOY_KEY": HIDDEN_FOR_AI, "VERSION": HIDDEN_FOR_AI });
    let plan = plan_of(&mock, copied).await.unwrap();
    assert_eq!(plan, plan_of(&mock, json!({})).await.unwrap());
    assert!(plan.rows.iter().all(|r| r.state != State::Override));
}

#[tokio::test]
async fn an_override_for_a_name_the_job_does_not_have_is_refused() {
    let mock = serve_fake(Fake::default()).await;
    for name in ["NOPE", "OLD_FLAG"] {
        let error = start(&mock, &here(), json!({ name: "1" })).await.unwrap_err();
        assert_eq!(error.code, "INVALID_ARGS");
        assert_eq!(error.message_zh, format!("参数不对：{name} is not a parameter of this job"));
    }
    assert_eq!(posted(&mock), 0);
}

#[tokio::test]
async fn a_hidden_parameter_cannot_be_overridden() {
    let mock = serve_fake(Fake::default()).await;
    let error = start(&mock, &here(), json!({ "TRIGGERED_BY": "me" })).await.unwrap_err();
    assert_eq!(error.code, "INVALID_ARGS");
    assert_eq!(error.message_zh, "参数不对：TRIGGERED_BY is filled in by Jenkins and cannot be given");
    assert_eq!(posted(&mock), 0);
}

#[tokio::test]
async fn a_field_the_page_has_no_box_for_cannot_be_overridden() {
    let mut fake = Fake::default();
    // Not marked hidden on the page, but its script only shows text: Jenkins fills it in, so it is hidden too.
    fake.defs.push(json!({ "name": "SHOWN", "type": "DynamicReferenceParameter", "description": "" }));
    let mock = serve_fake(fake).await;
    assert_eq!(row(&plan_of(&mock, json!({})).await.unwrap(), "SHOWN").state, State::Hidden);
    let error = start(&mock, &here(), json!({ "SHOWN": "mine" })).await.unwrap_err();
    assert_eq!((error.code.as_str(), error.message_zh.as_str()), ("INVALID_ARGS", "参数不对：SHOWN is filled in by Jenkins and cannot be given"));
    assert_eq!(posted(&mock), 0);
}

#[tokio::test]
async fn a_rerun_of_a_build_jenkins_no_longer_has_says_so() {
    let mock = serve_fake(Fake::default()).await;
    let error = rerun::plan(&target(&mock), "A/DEPLOY", 6, &Map::new(), Some(1)).await.unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");
    assert_eq!(error.message_zh, "Jenkins 里已经没有 #6 了（构建记录被清理了），复制不了它的参数。");
    assert_eq!(rerun::plan(&target(&mock), "A/DEPLOY", 0, &Map::new(), Some(1)).await.unwrap_err().code, "INVALID_ARGS");
}

#[tokio::test]
async fn a_rerun_never_calls_the_rebuild_plugin() {
    let mock = serve_fake(Fake::default()).await;
    start(&mock, &here(), json!({ "VERSION": "2.0.0" })).await.unwrap();
    let asked: Vec<String> = mock.requests().into_iter().map(|r| format!("{} {}", r.method, r.path)).collect();
    assert!(asked.iter().all(|r| !r.to_lowercase().contains("/rebuild")), "{asked:?}");
    let posts: Vec<&String> = asked.iter().filter(|r| r.starts_with("POST") && !r.contains("/$stapler/")).collect();
    assert_eq!(posts, vec![&format!("POST {JOB}/buildWithParameters")]);
}

#[tokio::test]
async fn a_rerun_is_recorded_by_queue_id_and_shown_on_the_new_build() {
    let mock = serve_fake(Fake::default()).await;
    let places = here();
    start(&mock, &places, json!({})).await.unwrap();
    let t = target(&mock);
    let mut detail = builds(&t, "A/DEPLOY", None, false, &Map::new()).await.unwrap();
    rerun::label(&places, t.base.as_str(), "A/DEPLOY", &mut detail.builds);
    let of: Vec<(u64, Option<(u64, &str)>)> = detail.builds.iter().map(|b| (b.number, b.rerun_of.as_ref().map(|r| (r.build, r.source)))).collect();
    assert_eq!(of, vec![(8, Some((7, "penguin"))), (7, None)]);
    // The job named another way is the same job; another Jenkins is not.
    let mut again = detail.builds.clone();
    again.iter_mut().for_each(|b| b.rerun_of = None);
    rerun::label(&places, t.base.as_str(), "/A/DEPLOY/", &mut again);
    assert_eq!(again[0].rerun_of.as_ref().map(|r| r.build), Some(7));
    again.iter_mut().for_each(|b| b.rerun_of = None);
    rerun::label(&places, "http://other.invalid/", "A/DEPLOY", &mut again);
    assert_eq!(again[0].rerun_of, None);
    // Only numbers and the job's path are kept.
    let kept: Vec<(String, String, i64, i64)> = places.db().unwrap().prepare("SELECT base, job, queue_id, from_build FROM jenkins_rerun").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(kept, vec![(t.base.to_string(), "A/DEPLOY".to_owned(), 501, 7)]);
}

fn queued(number: u64, queue_id: u64, timestamp: i64) -> Build {
    Build { number, result: None, building: false, timestamp, duration_ms: 0, by: None, parameters: Map::new(), queue_id: Some(queue_id), rerun_of: None }
}

#[test]
fn a_record_only_matches_a_build_started_within_a_day() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let now = 1_765_000_000_000i64;
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 501, 7, now).unwrap();
    let minute = 60_000;
    let mut builds = vec![
        queued(1, 501, now - 10 * minute),
        queued(2, 501, now - 2 * minute),
        queued(3, 501, now + 23 * 60 * minute),
        queued(4, 501, now + 25 * 60 * minute),
        queued(5, 502, now + minute),
    ];
    rerun::mark(&conn, "http://j/", "A/DEPLOY", &mut builds).unwrap();
    let marked: Vec<u64> = builds.iter().filter(|b| b.rerun_of.is_some()).map(|b| b.number).collect();
    // A queue id Jenkins used again after a restart (before, or a day later) is not this rerun; the clocks may differ by minutes.
    assert_eq!(marked, vec![2, 3]);
}

#[test]
fn records_older_than_ninety_days_are_dropped() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let day = 24 * 3600 * 1000i64;
    let now = 1_765_000_000_000i64;
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 1, 7, now - 91 * day).unwrap();
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 2, 7, now - 89 * day).unwrap();
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 3, 8, now).unwrap();
    let ids: Vec<i64> = conn.prepare("SELECT queue_id FROM jenkins_rerun ORDER BY queue_id").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(ids, vec![2, 3]);
}

#[tokio::test]
async fn a_rerun_without_a_queue_id_is_not_recorded() {
    let mock = serve_fake(Fake { queue: None, ..Fake::default() }).await;
    let places = here();
    let answer = start(&mock, &places, json!({})).await.unwrap();
    assert_eq!(answer["queueId"], Value::Null);
    assert!(answer["next"].as_str().unwrap().contains("no queue id"), "{answer}");
    let tables: i64 = places.db().unwrap().query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'jenkins_rerun'", [], |r| r.get(0)).unwrap();
    assert_eq!(tables, 0, "nothing written");
}

#[test]
fn the_same_queue_id_twice_keeps_the_first_record() {
    // Jenkins folds an identical request into the queue item it already has.
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let now = 1_765_000_000_000i64;
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 501, 7, now).unwrap();
    rerun::keep(&conn, "http://j/", "A/DEPLOY", 501, 9, now + 1000).unwrap();
    let kept: Vec<(i64, i64)> = conn.prepare("SELECT from_build, created_at FROM jenkins_rerun").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(kept, vec![(7, now)]);
}

/// A database that cannot be opened.
fn nowhere() -> Here {
    Here(std::path::PathBuf::from("/nonexistent-pgrerun/db.sqlite3"), None)
}

#[tokio::test]
async fn a_record_that_fails_is_logged_and_the_answer_still_comes_back() {
    let mock = serve_fake(Fake::default()).await;
    let answer = start(&mock, &nowhere(), json!({})).await.unwrap();
    assert_eq!((answer["queueId"].clone(), answer["fromBuild"].clone()), (json!(501), json!(7)));
    assert_eq!(posted(&mock), 1, "started once");
}

#[test]
fn recorded_answers_nothing_instead_of_failing() {
    let mut builds = vec![queued(8, 501, crate::ai_bridge::store::now_ms())];
    // No database.
    rerun::label(&nowhere(), "http://j/", "A/DEPLOY", &mut builds);
    assert_eq!(builds[0].rerun_of, None);
    // A table that is not what Penguin made: the lookup fails.
    let places = here();
    places.db().unwrap().execute_batch("CREATE TABLE jenkins_rerun (x INTEGER);").unwrap();
    rerun::label(&places, "http://j/", "A/DEPLOY", &mut builds);
    assert_eq!(builds[0].rerun_of, None);
}

/// Plan §7.8: what `jenkins_builds` adds (open, look up 200 builds' queue ids among 1,000 records) stays under 2 ms.
/// Timing: run by hand, `cargo test --lib -- --ignored the_lookup_costs`.
#[test]
#[ignore]
fn the_lookup_costs_under_two_ms_for_200_builds() {
    let places = here();
    let now = crate::ai_bridge::store::now_ms();
    {
        let conn = places.db().unwrap();
        for q in 0..1000u64 {
            rerun::keep(&conn, "http://j/", "A/DEPLOY", 10_000 + q * 3, q + 1, now - 60_000).unwrap();
        }
    }
    let fresh: Vec<Build> = (0..200u64).map(|i| queued(5000 - i, 10_000 + i * 2, now)).collect();
    let mut took: Vec<std::time::Duration> = (0..21)
        .map(|_| {
            let mut builds = fresh.clone();
            let started = std::time::Instant::now();
            rerun::label(&places, "http://j/", "A/DEPLOY", &mut builds);
            let took = started.elapsed();
            assert!(builds.iter().filter(|b| b.rerun_of.is_some()).count() > 60);
            took
        })
        .collect();
    took.sort();
    eprintln!("rerun lookup, 200 builds among 1,000 records: median {:?}, slowest {:?}", took[10], took[20]);
    assert!(took[10] < std::time::Duration::from_millis(2), "{:?}", took[10]);
}
