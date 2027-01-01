//! Active Choices parameters against a fake Jenkins shaped like the owner's jobs (A-SYSTEM-QAT-UPDATE,
//! FPMS-NT-SWIM-UPDATE, NEWPORT-UAT-UPDATE; names made up): the build page as the plugin's jelly renders it (each
//! parameter bound to the page's session with Stapler's `<script src=".../$stapler/bound/script/...?var=...">`), the
//! bound calls the form's script makes, and builds stored with the web form's trailing comma.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use zeroize::Zeroizing;

use super::uno::read_controls;
use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const JOB: &str = "/job/A/job/UPDATE";
const SESSION: &str = "JSESSIONID.n0=page-session";
const CRUMB: &str = "page-crumb";

fn id(n: u8) -> String {
    format!("{n:08}-0000-0000-0000-000000000000")
}

/// One parameter's part of the page: the entry, its hidden name, `body`, and (when bound) the data holder and script.
fn part(name: &str, body: &str, bound: Option<(&str, u8, &str)>, hidden: bool) -> String {
    let class = if hidden { "hidden_uno_choice_parameter" } else { "active-choice" };
    let mut html = format!(r#"<div class="jenkins-form-item"><div name="parameter" class="{class}" id="choice-parameter-{name}"><input type="hidden" name="name" value="{name}" />{body}</div></div>"#);
    if let Some((holder, n, refs)) = bound {
        let proxy = format!("{holder}_{n}");
        html.push_str(&format!(r#"<span class="{holder}-parameter-data-holder" data-proxy-name="{proxy}" data-referenced-parameters="{refs}" data-param-name="p{n}" data-name="{name}"></span>"#));
        html.push_str(&format!(r#"<script src="/$stapler/bound/script/$stapler/bound/{}?var={proxy}&amp;methods=doUpdate,getChoicesForUI" type="text/javascript"></script>"#, id(n)));
    }
    html
}

const EMPTY_BOX: &str = r#"<input type="text" name="value" value="" class="jenkins-hidden" />"#;

fn page() -> String {
    let reference = |n: u8, name: &str, hidden: bool| part(name, &format!("<div id='formattedHtml_{n}'></div>{EMPTY_BOX}"), Some(("dynamic-reference", n, "ENV_TYPE")), hidden);
    [
        r#"<html><head data-rooturl="" data-crumb-header="Jenkins-Crumb" data-crumb-value="page-crumb"></head><body><form>"#.to_owned(),
        part("ENV_TYPE", r#"<select name="value"><option value="qat">qat</option><option value="uat">uat</option></select>"#, None, false),
        // Rendered with no referenced values, the namespace script gave nothing: the form asks again on load.
        part("NAMESPACE", r#"<div class="jenkins-select ac-ignore"><select name="value" class="jenkins-select__input"></select></div><input class='uno_choice_filter jenkins-input' type='text' value='' name='test'/>"#, Some(("cascade-choice", 1, "ENV_TYPE")), false),
        part("SERVICES_FPMS_NT", r#"<div id="ecp_x" class="dynamic_checkbox ac-container__wrapper"><div class="ac-container"></div></div><input class='uno_choice_filter' type='text' name='test'/>"#, Some(("cascade-choice", 2, "NAMESPACE")), false),
        part("SERVICES_FPMS", r#"<div id="ecp_y" class="dynamic_checkbox ac-container__wrapper"></div>"#, Some(("cascade-choice", 3, "NAMESPACE")), false),
        reference(4, "Update_All_Services", false),
        // Lists services only while Update_All_Services is unticked, as the real job's script does.
        part("Services", r#"<div id="ecp_z" class="dynamic_checkbox ac-container__wrapper"></div>"#, Some(("cascade-choice", 8, "Update_All_Services,ENV_TYPE")), false),
        reference(5, "Build image mode", false),
        reference(6, "Branch", false),
        reference(7, "TRIGGERED_BY", true),
        // A plain parameter may carry a `jenkins-hidden` empty box too: it is not the plugin's, and gets no comma.
        part("VERSION", &format!(r#"<input name="value" type="text" class="jenkins-input" value="" />{EMPTY_BOX}"#), None, false),
        part("Refresh pipeline", r#"<input name="value" type="checkbox" class="jenkins-checkbox" />"#, None, false),
        "</form></body></html>".to_owned(),
    ]
    .concat()
}

fn definitions() -> Value {
    let d = |name: &str, kind: &str, description: &str| json!({ "name": name, "type": kind, "description": description });
    json!([
        { "name": "ENV_TYPE", "type": "ChoiceParameterDefinition", "description": "Target environment", "choices": ["qat", "uat"], "defaultParameterValue": { "value": "qat" } },
        d("NAMESPACE", "CascadeChoiceParameter", "Select namespace; then pick services per line below"),
        d("SERVICES_FPMS_NT", "CascadeChoiceParameter", "fpms-nt services. Leave empty to skip NT update."),
        d("SERVICES_FPMS", "CascadeChoiceParameter", "fpms services. Leave empty to skip FPMS update."),
        d("Update_All_Services", "DynamicReferenceParameter", "(Optional) Please select this if you want to update all services"),
        d("Services", "CascadeChoiceParameter", "Please select service(s) to update"),
        d("Build image mode", "DynamicReferenceParameter", "\"with cache\" speeds up the build"),
        d("Branch", "DynamicReferenceParameter", "Please fill in branch"),
        d("TRIGGERED_BY", "DynamicReferenceParameter", ""),
        { "name": "VERSION", "type": "StringParameterDefinition", "description": "Semantic version. Required — pipeline will abort in Stage 3 if empty.", "defaultParameterValue": { "value": "" } },
        { "name": "Refresh pipeline", "type": "BooleanParameterDefinition", "description": "(Optional) Refresh pipeline", "defaultParameterValue": { "value": false } }
    ])
}

struct Fake {
    /// The last `doUpdate` per bound object.
    state: Mutex<HashMap<String, String>>,
    /// The bound calls answer this status instead (a Jenkins that refuses them).
    refuse: Option<u16>,
}

fn choices(labels: &[&str]) -> Value {
    json!([labels, labels.iter().map(|l| l.replace(":selected", "")).collect::<Vec<_>>()])
}

fn handle(fake: &Fake, req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    if path == format!("{JOB}/api/json") {
        return Resp::json(200, json!({
            "fullName": "A/UPDATE", "buildable": true,
            "property": [{ "parameterDefinitions": definitions() }],
            "builds": [{ "number": 433, "result": "SUCCESS", "building": false, "timestamp": 1, "duration": 2, "actions": [{ "parameters": [
                { "_class": "hudson.model.StringParameterValue", "name": "Branch", "value": "bug-fix," },
                { "_class": "hudson.model.StringParameterValue", "name": "Update_All_Services", "value": "false," },
                { "_class": "hudson.model.StringParameterValue", "name": "TRIGGERED_BY", "value": "old-h1dden," },
                { "_class": "hudson.model.StringParameterValue", "name": "Build image mode", "value": "with_cache," },
                { "_class": "hudson.model.StringParameterValue", "name": "SERVICES_FPMS_NT", "value": "admin,auth" },
                { "_class": "hudson.model.StringParameterValue", "name": "ENV_TYPE", "value": "uat" }
            ] }] }]
        }));
    }
    if req.method == "GET" && path == format!("{JOB}/build") {
        // As the plugin does: every render of the form clears the values its parameters were last updated with.
        fake.state.lock().unwrap().clear();
        // As Jenkins 2.504 answers it: the parameters form, with 405.
        return Resp::text(405, &page()).with("Set-Cookie", &format!("{SESSION}; Path=/; HttpOnly"));
    }
    if req.method == "POST" && path == format!("{JOB}/buildWithParameters") {
        return Resp::text(201, "").with("Location", "http://jenkins.example.invalid/queue/item/9/");
    }
    let Some(rest) = path.strip_prefix("/$stapler/bound/") else { return Resp::text(404, "Not Found") };
    let (bound, method) = rest.split_once('/').unwrap_or((rest, ""));
    // Bound objects live in the page's session; the call carries its crumb and the plugin's content type.
    let in_session = req.header("cookie").is_some_and(|c| c.contains(SESSION));
    let crumbed = req.header("jenkins-crumb") == Some(CRUMB) && req.header("crumb") == Some(CRUMB);
    let typed = req.header("content-type").is_some_and(|c| c.starts_with("application/x-stapler-method-invocation"));
    if !(in_session && crumbed && typed) || req.method != "POST" {
        return Resp::text(404, "Not Found");
    }
    if let Some(status) = fake.refuse {
        return Resp::text(status, "refused");
    }
    if method == "doUpdate" {
        let args = req.json();
        fake.state.lock().unwrap().insert(bound.to_owned(), args[0].as_str().unwrap_or("").to_owned());
        return Resp::json(200, Value::Null);
    }
    let state = fake.state.lock().unwrap().get(bound).cloned().unwrap_or_default();
    let n: u8 = bound[..8].parse().unwrap();
    let html = |s: &str| Resp::json(200, Value::String(s.to_owned()));
    match (n, method, state.as_str()) {
        (1, "getChoicesForUI", "ENV_TYPE=qat") => Resp::json(200, choices(&["fpms-nt-swim:selected", "fpms-swim"])),
        (1, "getChoicesForUI", "ENV_TYPE=uat") => Resp::json(200, choices(&["uat-a"])),
        (2, "getChoicesForUI", "NAMESPACE=fpms-nt-swim") => Resp::json(200, choices(&["admin", "auth", "captcha"])),
        (2, "getChoicesForUI", "NAMESPACE=fpms-swim") => Resp::json(200, choices(&["billing"])),
        (3, "getChoicesForUI", _) => Resp::json(200, choices(&["No services configured"])),
        (4, "getChoicesAsStringForUI", _) => html(r#"<input type="checkbox" name="value" class="setting-input">"#),
        (5, "getChoicesAsStringForUI", _) => html(r#"<input type="radio" name="value" value="with_cache" checked>with cache (accelerate build)<br><input type="radio" name="value" value="without_cache">without cache (clean build)"#),
        (6, "getChoicesAsStringForUI", _) => html(r#"<input name="value" value="" class="setting-input">"#),
        // The browser sends an unticked box as nothing; any value reads as "update all", which lists nothing.
        (8, "getChoicesForUI", "Update_All_Services=__LESEP__ENV_TYPE=qat") => Resp::json(200, choices(&["admin-private-rollout", "player-private-rollout"])),
        (8, "getChoicesForUI", _) => Resp::json(200, choices(&[])),
        (7, "getChoicesAsStringForUI", _) => html(r#"<input type="hidden" name="value" value="hidden-v4lue">"#),
        _ => Resp::text(500, "unexpected"),
    }
}

async fn fake(refuse: Option<u16>) -> (Mock, Arc<Fake>) {
    let fake = Arc::new(Fake { state: Mutex::default(), refuse });
    let state = Arc::clone(&fake);
    (serve(move |req| handle(&state, req)).await, fake)
}

fn target(mock: &Mock) -> Target {
    Target::new(&mock.url, "dev".into(), Zeroizing::new("token".into()), SecretKind::Token).unwrap()
}

fn param<'a>(detail: &'a JobDetail, name: &str) -> &'a ParamDef {
    detail.parameters.iter().find(|p| p.name == name).unwrap()
}

/// Owner 2026-11-29: the popup showed `false,`, `bug-fix,`, `with_cache,` and a lone `,` (Jenkins stores the web
/// form's reference values with the plugin's empty box joined on). A single value prefills exactly; empty stays empty.
#[tokio::test]
async fn the_last_build_reads_without_the_web_forms_trailing_comma() {
    let (mock, _) = fake(None).await;
    let detail = builds(&target(&mock), "A/UPDATE", None, false, &Map::new()).await.unwrap();
    let last = |name: &str| detail.last_parameters.get(name).and_then(Value::as_str).unwrap().to_owned();
    assert_eq!(
        (last("Branch"), last("Update_All_Services"), last("TRIGGERED_BY"), last("Build image mode")),
        ("bug-fix".into(), "false".into(), "old-h1dden".into(), "with_cache".into())
    );
    // A cascade list has no such box: its comma-joined picks stay as they were.
    assert_eq!(last("SERVICES_FPMS_NT"), "admin,auth");
    assert_eq!(detail.builds[0].parameters, detail.last_parameters);
    assert_eq!(without_form_comma("a,b,"), "a,b");
}

#[tokio::test]
async fn active_choices_are_read_as_the_build_form_reads_them() {
    let (mock, fake) = fake(None).await;
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    let shape = |name: &str| {
        let p = param(&detail, name);
        (p.control, p.choices.clone(), p.default.clone().unwrap_or_default())
    };
    let v = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(shape("ENV_TYPE"), ("select", v(&["qat", "uat"]), "qat".into()));
    // The namespace list as the form fills it on load (ENV_TYPE at its default), its `:selected` one picked.
    assert_eq!(shape("NAMESPACE"), ("select", v(&["fpms-nt-swim", "fpms-swim"]), "fpms-nt-swim".into()));
    assert_eq!(param(&detail, "NAMESPACE").referenced, v(&["ENV_TYPE"]));
    // The services list then follows the namespace just read.
    assert_eq!(shape("SERVICES_FPMS_NT"), ("checklist", v(&["admin", "auth", "captcha"]), String::new()));
    assert_eq!((param(&detail, "SERVICES_FPMS_NT").multiple, param(&detail, "SERVICES_FPMS_NT").referenced.clone()), (Some(true), v(&["NAMESPACE"])));
    assert_eq!(fake.state.lock().unwrap().get(&id(2)).map(String::as_str), Some("NAMESPACE=fpms-nt-swim"));
    // "No services configured" is an empty list with that line, never a value to tick.
    assert_eq!(shape("SERVICES_FPMS"), ("checklist", vec![], String::new()));
    assert_eq!(param(&detail, "SERVICES_FPMS").empty_text.as_deref(), Some("No services configured"));
    assert_eq!(shape("Update_All_Services"), ("toggle", vec![], "false".into()));
    assert_eq!(shape("Build image mode"), ("select", v(&["with_cache", "without_cache"]), "with_cache".into()));
    assert_eq!(param(&detail, "Build image mode").labels, v(&["with cache (accelerate build)", "without cache (clean build)"]));
    // A plain text box takes no warning; a hidden one is filled by Jenkins.
    assert_eq!(shape("Branch"), ("text", vec![], String::new()));
    assert_eq!(shape("TRIGGERED_BY"), ("hidden", vec![], "hidden-v4lue".into()));
    assert_eq!((param(&detail, "VERSION").control, param(&detail, "VERSION").required), ("text", true));
    assert!(!param(&detail, "Branch").required && !param(&detail, "Update_All_Services").required, "(Optional) is not required");
    assert_eq!(shape("Refresh pipeline"), ("toggle", vec![], "false".into()));
    assert!(detail.parameters.iter().all(|p| p.choices_note.is_none() && p.choices_why.is_none()), "{:?}", detail.parameters);
    // The page is read once: opening the form again within a minute reuses it (and its session).
    builds(&target(&mock), "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    assert_eq!(mock.requests().iter().filter(|r| r.method == "GET" && r.path.starts_with(&format!("{JOB}/build"))).count(), 1);
}

#[tokio::test]
async fn a_changed_choice_reads_the_lists_that_depend_on_it_again() {
    let (mock, _) = fake(None).await;
    let picked = Map::from_iter([("NAMESPACE".to_owned(), json!("fpms-swim"))]);
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &picked).await.unwrap();
    assert_eq!(param(&detail, "SERVICES_FPMS_NT").choices, vec!["billing".to_owned()]);
    let uat = Map::from_iter([("ENV_TYPE".to_owned(), json!("uat"))]);
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &uat).await.unwrap();
    assert_eq!((param(&detail, "NAMESPACE").choices.clone(), param(&detail, "NAMESPACE").default.clone()), (vec!["uat-a".to_owned()], Some("uat-a".to_owned())));
}

/// Only a choice list that truly could not be read says so, and why.
#[tokio::test]
async fn choices_that_cannot_be_read_say_why() {
    let (mock, _) = fake(Some(403)).await;
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    let ns = param(&detail, "NAMESPACE");
    assert_eq!((ns.control, ns.choices_why.as_deref(), ns.choices_note.as_deref(), ns.multiple), ("unknown", Some("403"), Some("选项未知：Jenkins 回答 403"), None));
    // Plain parameters are untouched by it.
    assert_eq!((param(&detail, "VERSION").control, param(&detail, "VERSION").choices_note.clone()), ("text", None));
    // A bound call refused with a kept page: the page was read again once before giving up.
    assert_eq!(mock.requests().iter().filter(|r| r.method == "GET" && r.path.starts_with(&format!("{JOB}/build"))).count(), 2);
}

/// What Penguin sends is what Jenkins' web form sends: a reference value with the plugin's box gets its comma back
/// (never twice), a cascade list's picks go comma-joined as they are.
#[tokio::test]
async fn a_trigger_sends_reference_values_as_the_web_form_does() {
    let (mock, _) = fake(None).await;
    let values = Map::from_iter([
        ("Branch".to_owned(), json!("bug-fix")),
        ("Update_All_Services".to_owned(), json!("false")),
        ("Build image mode".to_owned(), json!("with_cache,")),
        ("SERVICES_FPMS_NT".to_owned(), json!("admin,auth")),
        ("VERSION".to_owned(), json!("1.0")),
    ]);
    trigger(&target(&mock), "A/UPDATE", &values).await.unwrap();
    let body = mock.requests().into_iter().find(|r| r.path.ends_with("/buildWithParameters")).unwrap().body;
    let mut sent: Vec<(String, String)> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
    sent.sort();
    assert_eq!(sent, vec![
        ("Branch".into(), "bug-fix,".into()),
        ("Build image mode".into(), "with_cache,".into()),
        ("SERVICES_FPMS_NT".into(), "admin,auth".into()),
        // Not given (an AI never sees it): Penguin reads it as Jenkins' form fills it.
        ("TRIGGERED_BY".into(), "hidden-v4lue,".into()),
        ("Update_All_Services".into(), "false,".into()),
        ("VERSION".into(), "1.0".into()),
    ]);
}

#[test]
fn rendered_html_tells_the_control() {
    let f = read_controls(r#"<select name="value" multiple><option value="a">A</option><option value="b" selected>B</option></select>"#);
    assert_eq!((f.control, f.choices.clone(), f.labels.clone(), f.value.as_str()), (Some("checklist"), vec!["a".to_owned(), "b".to_owned()], vec!["A".to_owned(), "B".to_owned()], "b"));
    // The plugin's own checkbox list (each box carries `json`) is a list even with one box.
    let one = read_controls(r#"<input json="auth" name="value" value="auth" type="checkbox" title="auth">"#);
    assert_eq!((one.control, one.choices), (Some("checklist"), vec!["auth".to_owned()]));
    let toggle = read_controls(r#"<input type="checkbox" name="value" checked>"#);
    assert_eq!((toggle.control, toggle.value.as_str()), (Some("toggle"), "true"));
    // The plugin's radio list: visible radios named after the parameter, hidden twins with `json`.
    let radios = read_controls(r#"<input json="x" otherid="i0" name="P" value="x" type="radio" checked="checked"><label>X</label><input json="x" name="value" value="x" type="hidden"><input json="y" name="P" value="y" type="radio"><label>Y</label><input json="y" name="" value="y" type="hidden">"#);
    assert_eq!((radios.control, radios.choices, radios.value.as_str()), (Some("select"), vec!["x".to_owned(), "y".to_owned()], "x"));
    let text = read_controls(&format!(r#"<input name="value" value="main" class="setting-input">{EMPTY_BOX}"#));
    assert_eq!((text.control, text.value.as_str(), text.extra_empty, text.multiline), (Some("text"), "main", true, false));
    // A script's <textarea> (a whole env.yaml): its line breaks are part of the value.
    let area = read_controls("<textarea name=\"value\" class=\"setting-input\">a: 1\nb: 2</textarea>");
    assert_eq!((area.control, area.value.as_str(), area.multiline), (Some("text"), "a: 1\nb: 2", true));
    assert_eq!(read_controls("<p>just words</p>").control, None);
    // A script's own HTML in single quotes (common in Groovy), or none.
    let quoted = read_controls("<input name='value' value='feat/x' class='setting-input'>");
    assert_eq!((quoted.control, quoted.value.as_str()), (Some("text"), "feat/x"));
    assert_eq!(read_controls("<select name=value><option value=a>A</option></select>").choices, vec!["a".to_owned()]);
    // A password box never gives its value.
    let secret = read_controls(r#"<input type="password" name="value" value="s3cret">"#);
    assert_eq!((secret.control, secret.value.as_str()), (Some("text"), ""));
}

/// Two reads at once (the form re-reading, the AI asking) each get the list for their own values: `doUpdate` and the
/// read after it are never interleaved with another read's.
#[tokio::test]
async fn two_reads_at_once_each_get_their_own_list() {
    let (mock, _) = fake(None).await;
    let t = target(&mock);
    builds(&t, "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    let swim = Map::from_iter([("NAMESPACE".to_owned(), json!("fpms-swim"))]);
    let nt = Map::from_iter([("NAMESPACE".to_owned(), json!("fpms-nt-swim"))]);
    for _ in 0..5 {
        let (a, b) = tokio::join!(builds(&t, "A/UPDATE", Some(1), true, &swim), builds(&t, "A/UPDATE", Some(1), true, &nt));
        assert_eq!(param(&a.unwrap(), "SERVICES_FPMS_NT").choices, vec!["billing".to_owned()]);
        assert_eq!(param(&b.unwrap(), "SERVICES_FPMS_NT").choices.len(), 3);
    }
}

/// Owner rule: secrets never go to the AI. What an AI is answered names a hidden or password parameter but never its
/// value (definition, last build, history); the build Penguin starts for it still carries the real value.
#[tokio::test]
async fn the_ai_never_sees_a_hidden_value_but_the_build_still_carries_it() {
    let (mock, _) = fake(None).await;
    let t = target(&mock);
    for page_choices in [true, false] {
        let mut detail = builds(&t, "A/UPDATE", Some(1), page_choices, &Map::new()).await.unwrap();
        for_ai(&t, "A/UPDATE", &mut detail).await;
        let text = serde_json::to_string(&detail).unwrap();
        assert!(!text.contains("hidden-v4lue") && !text.contains("old-h1dden"), "{text}");
        assert_eq!(detail.last_parameters.get("TRIGGERED_BY"), Some(&json!(HIDDEN_FOR_AI)));
        assert_eq!(detail.builds[0].parameters.get("TRIGGERED_BY"), Some(&json!(HIDDEN_FOR_AI)));
        assert_eq!(param(&detail, "TRIGGERED_BY").default.as_deref(), Some(HIDDEN_FOR_AI));
        // What is not hidden stays as it is.
        assert_eq!(detail.last_parameters.get("Branch"), Some(&json!("bug-fix")));
    }
    // An AI passing the placeholder back: the real value goes instead.
    trigger(&t, "A/UPDATE", &Map::from_iter([("TRIGGERED_BY".to_owned(), json!(HIDDEN_FOR_AI)), ("VERSION".to_owned(), json!("2"))])).await.unwrap();
    let body = mock.requests().into_iter().rev().find(|r| r.path.ends_with("/buildWithParameters")).unwrap().body;
    assert!(body.contains("TRIGGERED_BY=hidden-v4lue%2C") && !body.contains("%E9%9A%90"), "{body}");
}

/// CP UAT 2026-11-29 (FPMS_NT_UAT_BRANCH_UPDATE): Jenkins refused the build page (405), and every reference
/// parameter's value (Branch, Version, ...) was masked as hidden. Only what the page shows hidden, and passwords,
/// are masked; a page that cannot be read hides nothing more.
#[tokio::test]
async fn a_build_page_jenkins_refuses_masks_only_passwords() {
    let state = Arc::new(Fake { state: Mutex::default(), refuse: None });
    let mock = serve(move |req| {
        if req.method == "GET" && req.path.split('?').next() == Some(&format!("{JOB}/build")[..]) {
            return Resp::text(405, "Method Not Allowed");
        }
        if req.path.split('?').next() == Some(&format!("{JOB}/api/json")[..]) {
            let mut defs = definitions();
            defs.as_array_mut().unwrap().push(json!({ "name": "DEPLOY_KEY", "type": "PasswordParameterDefinition", "description": "", "defaultParameterValue": { "value": "pw-default" } }));
            return Resp::json(200, json!({
                "fullName": "A/UPDATE", "buildable": true,
                "property": [{ "parameterDefinitions": defs }],
                "builds": [{ "number": 433, "result": "SUCCESS", "building": false, "timestamp": 1, "duration": 2, "actions": [{ "parameters": [
                    { "_class": "hudson.model.StringParameterValue", "name": "Branch", "value": "master," },
                    { "_class": "hudson.model.StringParameterValue", "name": "TRIGGERED_BY", "value": "kaixuan," },
                    { "_class": "hudson.model.PasswordParameterValue", "name": "DEPLOY_KEY", "value": "pw-s3cret" }
                ] }] }]
            }));
        }
        handle(&state, req)
    })
    .await;
    let t = target(&mock);
    for page_choices in [true, false] {
        let mut detail = builds(&t, "A/UPDATE", Some(1), page_choices, &Map::new()).await.unwrap();
        for_ai(&t, "A/UPDATE", &mut detail).await;
        let text = serde_json::to_string(&detail).unwrap();
        assert_eq!(detail.last_parameters.get("Branch"), Some(&json!("master")), "{text}");
        assert_eq!(detail.builds[0].parameters.get("TRIGGERED_BY"), Some(&json!("kaixuan")), "{text}");
        assert!(!text.contains("pw-s3cret") && !text.contains("pw-default"), "{text}");
        assert_eq!(param(&detail, "DEPLOY_KEY").default.as_deref(), Some(HIDDEN_FOR_AI));
        assert_ne!(param(&detail, "Branch").default.as_deref(), Some(HIDDEN_FOR_AI));
    }
}

/// A slow Jenkins (every answer 300 ms): independent lists are asked at once, only a list after the lists it depends
/// on (NAMESPACE, then the two service lists); each list's doUpdate → getChoices stays paired.
#[tokio::test]
async fn independent_lists_are_read_at_once() {
    let fake = Arc::new(Fake { state: Mutex::default(), refuse: None });
    let state = Arc::clone(&fake);
    let mock = crate::ops::http::mock::serve_slow(std::time::Duration::from_millis(300), move |req| handle(&state, req)).await;
    let t = target(&mock);
    let started = std::time::Instant::now();
    let detail = builds(&t, "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    let took = started.elapsed();
    let calls = mock.requests().iter().filter(|r| r.path.starts_with("/$stapler/bound/")).count();
    eprintln!("slow Jenkins: {calls} bound calls, all choices known in {took:?}");
    assert!(detail.parameters.iter().all(|p| p.choices_why.is_none()), "{:?}", detail.parameters);
    assert_eq!(param(&detail, "SERVICES_FPMS_NT").choices.len(), 3, "read after NAMESPACE");
    assert_eq!(calls, 16);
    // api/json + the page + two rounds of (doUpdate, getChoices): 6 × 300 ms, never 16 × 300 ms one after another.
    assert!(took < std::time::Duration::from_millis(2600), "{took:?}");
    // The form opened again within a minute: the kept page (and its session) is a hit, only the two rounds are asked.
    let started = std::time::Instant::now();
    let again = builds(&t, "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    let took = started.elapsed();
    eprintln!("slow Jenkins, page kept: all choices known in {took:?}");
    assert_eq!(param(&again, "SERVICES_FPMS_NT").choices.len(), 3);
    assert_eq!(mock.requests().iter().filter(|r| r.method == "GET" && r.path.starts_with(&format!("{JOB}/build"))).count(), 1);
    assert!(took < std::time::Duration::from_millis(2000), "{took:?}");
}

/// 11-30: an unticked Update_All_Services went to Jenkins as "false", the job's script read it as ticked, and every
/// environment's Services list came back empty.
#[tokio::test]
async fn an_unticked_box_is_sent_to_the_lists_as_nothing() {
    let (mock, _) = fake(None).await;
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &Map::new()).await.unwrap();
    assert_eq!(param(&detail, "Services").choices, vec!["admin-private-rollout".to_owned(), "player-private-rollout".to_owned()]);
    let given = Map::from_iter([("Update_All_Services".to_owned(), json!("false"))]);
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &given).await.unwrap();
    assert_eq!(param(&detail, "Services").choices.len(), 2, "a false the AI passes is sent as nothing too");
    let ticked = Map::from_iter([("Update_All_Services".to_owned(), json!("true"))]);
    let detail = builds(&target(&mock), "A/UPDATE", Some(1), true, &ticked).await.unwrap();
    let services = param(&detail, "Services");
    assert!(services.choices.is_empty() && services.empty_text.is_some(), "an empty list is said, never silent: {services:?}");
}

/// 11-30: right after start, the open form (its defaults) and an AI (another environment) each read a page of their
/// own; Jenkins keeps one set of values per parameter for every session, and the AI got the form's list.
#[tokio::test]
async fn two_first_reads_at_once_never_get_each_others_list() {
    for _ in 0..3 {
        let fake = Arc::new(Fake { state: Mutex::default(), refuse: None });
        let state = Arc::clone(&fake);
        let mock = crate::ops::http::mock::serve_slow(std::time::Duration::from_millis(50), move |req| handle(&state, req)).await;
        let t = target(&mock);
        let swim = Map::from_iter([("NAMESPACE".to_owned(), json!("fpms-swim"))]);
        let nt = Map::from_iter([("NAMESPACE".to_owned(), json!("fpms-nt-swim"))]);
        let (a, b) = tokio::join!(builds(&t, "A/UPDATE", Some(1), true, &swim), builds(&t, "A/UPDATE", Some(1), true, &nt));
        assert_eq!(param(&a.unwrap(), "SERVICES_FPMS_NT").choices, vec!["billing".to_owned()]);
        assert_eq!(param(&b.unwrap(), "SERVICES_FPMS_NT").choices.len(), 3);
    }
}
