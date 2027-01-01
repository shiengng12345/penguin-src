//! Jenkins against a fake server: Basic auth, the CSRF crumb (and its session cookie) for passwords,
//! an expired crumb fetched again, no crumb for API tokens, the job tree, builds with parameters, the
//! console by byte offset, the queue, trigger and abort.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine;
use serde_json::{json, Map};
use zeroize::Zeroizing;

use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const SECRET: &str = "jenkins-secret-42";
const LOG: &str = "14:02:11 Building player-service 3.4.1\n14:04:05 denied: requested access to the resource is denied\n14:04:05 Finished: FAILURE\n";

struct Server {
    crumb: Mutex<String>,
    issued: AtomicUsize,
    /// How much of LOG the build has written so far.
    written: AtomicUsize,
    /// Jenkins skips the crumb for API-token calls.
    token_calls: std::sync::atomic::AtomicBool,
}

fn basic_ok(req: &Req) -> bool {
    let expected = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("dev:{SECRET}")));
    req.header("authorization") == Some(expected.as_str())
}

fn handle(server: &Server, req: &Req) -> Resp {
    if !basic_ok(req) {
        return Resp::text(401, "<html><title>Unauthorized</title></html>");
    }
    let path = req.path.split('?').next().unwrap_or("");
    let query = req.path.split_once('?').map(|(_, q)| q).unwrap_or("");
    if path == "/crumbIssuer/api/json" {
        let n = server.issued.fetch_add(1, Ordering::SeqCst) + 1;
        let crumb = format!("crumb-{n}");
        *server.crumb.lock().unwrap() = crumb.clone();
        return Resp::json(200, json!({ "crumbRequestField": "Jenkins-Crumb", "crumb": crumb })).with("Set-Cookie", &format!("JSESSIONID.node0=sess-{n}; Path=/; HttpOnly"));
    }
    if req.method == "POST" && !server.token_calls.load(Ordering::SeqCst) {
        let crumb = server.crumb.lock().unwrap().clone();
        let n = crumb.trim_start_matches("crumb-").to_string();
        let cookie_ok = req.header("cookie").is_some_and(|c| c.contains(&format!("JSESSIONID.node0=sess-{n}")));
        if req.header("jenkins-crumb") != Some(crumb.as_str()) || !cookie_ok {
            return Resp::text(403, "<html><title>Error 403 No valid crumb was included in the request</title></html>");
        }
    }
    match (req.method.as_str(), path) {
        ("GET", "/api/json") => {
            if query.contains("tree=mode") {
                return Resp::json(200, json!({ "mode": "NORMAL" }));
            }
            Resp::json(200, json!({ "jobs": [
                { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "FPMS_NT", "jobs": [
                    { "_class": "hudson.model.FreeStyleProject", "name": "player-service-deploy", "color": "red" },
                    { "_class": "hudson.model.FreeStyleProject", "name": "admin-grpc-web", "color": "blue_anime" }
                ] },
                { "_class": "hudson.model.FreeStyleProject", "name": "flink-job-sync", "color": "blue" }
            ] }))
        }
        ("GET", "/job/FPMS_NT/job/player-service-deploy/api/json") => Resp::json(200, json!({
            "fullName": "FPMS_NT/player-service-deploy",
            "buildable": true,
            "property": [{ "parameterDefinitions": [
                { "name": "SITE", "type": "ChoiceParameterDefinition", "description": "site", "choices": ["CP", "NP"], "defaultParameterValue": { "value": "CP" } },
                { "name": "BRANCH", "type": "StringParameterDefinition", "description": "", "defaultParameterValue": { "value": "main" } },
                { "name": "DEPLOY_KEY", "type": "PasswordParameterDefinition", "description": "", "defaultParameterValue": { "value": "should-not-show" } },
                { "name": "SERVICES", "type": "CascadeChoiceParameter", "description": "services", "defaultParameterValue": { "value": "ERROR: Failed to get service list" } }
            ] }],
            "builds": [
                { "number": 241, "result": "FAILURE", "building": false, "timestamp": 1763900000000i64, "duration": 134000, "actions": [
                    { "causes": [{ "userName": "albertKok" }] },
                    { "parameters": [
                        { "_class": "hudson.model.StringParameterValue", "name": "BRANCH", "value": "release/3.4" },
                        { "_class": "hudson.model.ChoiceParameterValue", "name": "SITE", "value": "NP" },
                        { "_class": "hudson.model.PasswordParameterValue", "name": "DEPLOY_KEY" }
                    ] }
                ] },
                { "number": 238, "result": "SUCCESS", "building": false, "timestamp": 1763800000000i64, "duration": 192000, "actions": [] }
            ]
        })),
        ("GET", "/job/FPMS_NT/job/player-service-deploy/build") => Resp::text(200, concat!(
            r#"<div name="parameter"><input name="name" type="hidden" value="SITE"><select name="value"><option value="CP">CP</option><option value="NP">NP</option></select></div>"#,
            r#"<div name="parameter"><input type="hidden" name="name" value="SERVICES"><table><tr><td><input json="auth" name="value" value="auth" type="checkbox"><label>auth</label></td></tr>"#,
            r#"<tr><td><input name="value" type="checkbox" value="payment&amp;co"></td></tr><tr><td><input name="value" type="checkbox" value="auth"></td></tr></table></div>"#
        )),
        ("GET", "/job/FPMS_NT/job/player-service-deploy/241/logText/progressiveText") => {
            let start: usize = query.strip_prefix("start=").and_then(|s| s.parse().ok()).unwrap_or(0);
            let written = server.written.load(Ordering::SeqCst).min(LOG.len());
            let more = written < LOG.len();
            let text = LOG.get(start.min(written)..written).unwrap_or("");
            Resp::text(200, text).with("X-Text-Size", &written.to_string()).with("X-More-Data", if more { "true" } else { "false" })
        }
        // A job without parameters (what `trigger` asks before an empty form).
        ("GET", "/job/flink-job-sync/api/json") => Resp::json(200, json!({ "property": [] })),
        ("GET", "/job/env-update/api/json") => Resp::json(200, json!({ "property": [{ "parameterDefinitions": [
            { "name": "ENV_YAML", "type": "TextParameterDefinition", "description": "", "defaultParameterValue": { "value": "a: 1\nb: 2" } },
            { "name": "BRANCH", "type": "StringParameterDefinition", "description": "", "defaultParameterValue": { "value": "main" } }
        ] }] })),
        ("GET", "/queue/api/json") => Resp::json(200, json!({ "items": [
            { "id": 77, "why": "Waiting for next available executor", "inQueueSince": 1763900000000i64, "stuck": false, "blocked": false, "task": { "name": "player-service-deploy", "url": "http://ignored/job/FPMS_NT/job/player-service-deploy/" } }
        ] })),
        ("POST", "/job/FPMS_NT/job/player-service-deploy/buildWithParameters") | ("POST", "/job/flink-job-sync/build") => {
            Resp::text(201, "").with("Location", "http://jenkins.example.invalid/queue/item/123/")
        }
        ("POST", "/job/FPMS_NT/job/player-service-deploy/241/stop") => Resp::text(302, "").with("Location", "/job/FPMS_NT/job/player-service-deploy/241/"),
        _ => Resp::text(404, "<html><title>Not Found</title></html>"),
    }
}

async fn fake() -> (Mock, Arc<Server>) {
    let server = Arc::new(Server { crumb: Mutex::new(String::new()), issued: AtomicUsize::new(0), written: AtomicUsize::new(LOG.len()), token_calls: Default::default() });
    let state = Arc::clone(&server);
    (serve(move |req| handle(&state, req)).await, server)
}

fn target(mock: &Mock, kind: SecretKind) -> Target {
    Target::new(&mock.url, "dev".into(), Zeroizing::new(SECRET.into()), kind).unwrap()
}

#[tokio::test]
async fn a_password_write_carries_the_crumb_and_its_session_cookie_and_refreshes_an_expired_one() {
    let (mock, server) = fake().await;
    let t = target(&mock, SecretKind::Password);
    let triggered = trigger(&t, "FPMS_NT/player-service-deploy", &Map::from_iter([("BRANCH".to_string(), json!("main")), ("DRY_RUN".to_string(), json!(true))])).await.unwrap();
    assert_eq!(triggered.queue_id, Some(123));
    assert_eq!(server.issued.load(Ordering::SeqCst), 1);
    // Jenkins restarts: the old crumb is no longer valid. One 403, one new crumb, the abort lands.
    *server.crumb.lock().unwrap() = "crumb-99".into();
    abort(&t, "FPMS_NT/player-service-deploy", 241).await.unwrap();
    assert_eq!(server.issued.load(Ordering::SeqCst), 2);
    let posted = mock.requests().into_iter().find(|r| r.path.ends_with("/buildWithParameters")).unwrap();
    assert!(posted.body.contains("BRANCH=main") && posted.body.contains("DRY_RUN=true"), "{}", posted.body);
    assert_eq!(posted.header("jenkins-crumb"), Some("crumb-1"));
}

#[tokio::test]
async fn an_api_token_needs_no_crumb() {
    let (mock, server) = fake().await;
    server.token_calls.store(true, Ordering::SeqCst);
    let t = target(&mock, SecretKind::Token);
    assert_eq!(trigger(&t, "flink-job-sync", &Map::new()).await.unwrap().queue_id, Some(123));
    assert_eq!(server.issued.load(Ordering::SeqCst), 0);
    assert!(mock.requests().iter().all(|r| r.path != "/crumbIssuer/api/json"));
    let post = mock.requests().into_iter().find(|r| r.method == "POST").unwrap();
    assert!(post.header("jenkins-crumb").is_none());
}

/// Plan §1.2 #1: Jenkins answers an empty form posted to `build` of a job with parameters with 400 "Nothing is
/// submitted": an empty form goes to `buildWithParameters` there (each parameter takes its default).
#[tokio::test]
async fn an_empty_form_on_a_parameterized_job_uses_build_with_parameters() {
    let (mock, server) = fake().await;
    server.token_calls.store(true, Ordering::SeqCst);
    let t = target(&mock, SecretKind::Token);
    assert_eq!(trigger(&t, "FPMS_NT/player-service-deploy", &Map::new()).await.unwrap().queue_id, Some(123));
    let posts: Vec<Req> = mock.requests().into_iter().filter(|r| r.method == "POST").collect();
    assert_eq!(posts.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), vec!["/job/FPMS_NT/job/player-service-deploy/buildWithParameters"]);
    assert_eq!(posts[0].body, "");
}

#[tokio::test]
async fn an_empty_form_on_a_plain_job_still_uses_build() {
    let (mock, server) = fake().await;
    server.token_calls.store(true, Ordering::SeqCst);
    let t = target(&mock, SecretKind::Token);
    trigger(&t, "flink-job-sync", &Map::new()).await.unwrap();
    let asked: Vec<String> = mock.requests().into_iter().map(|r| format!("{} {}", r.method, r.path.split('?').next().unwrap_or(""))).collect();
    // One read of its definitions, no build page, then `build`.
    assert_eq!(asked, vec!["GET /job/flink-job-sync/api/json", "POST /job/flink-job-sync/build"]);
}

/// A job whose builds carry the causes Jenkins gives (P0.B: #25512 was started by misa as a Rebuild of #25509, and the
/// plugin's cause may come first), queue ids, and one Jenkins does not know.
async fn caused() -> (Mock, JobDetail) {
    let user = |who: &str| json!({ "_class": "hudson.model.Cause$UserIdCause", "shortDescription": format!("Started by user {who}"), "userName": who });
    let rebuild = |n: u64| json!({ "_class": REBUILD_CAUSE, "shortDescription": format!("Rebuilds build #{n}"), "upstreamBuild": n, "upstreamProject": "A/b" });
    let upstream = json!({ "_class": "hudson.model.Cause$UpstreamCause", "shortDescription": "Started by upstream project \"A/c\" build number 7", "upstreamBuild": 7, "upstreamProject": "A/c" });
    let build = |n: u64, queue: Value, causes: Vec<Value>| json!({ "number": n, "queueId": queue, "result": "SUCCESS", "building": false, "timestamp": 1, "duration": 2, "actions": [{ "causes": causes }, {}] });
    let list = json!([
        build(25512, json!(88123), vec![user("misa"), rebuild(25509)]),
        build(25511, json!(-1), vec![rebuild(25500), user("albert")]),
        build(25510, Value::Null, vec![upstream.clone(), user("albert"), rebuild(25490)]),
        build(25509, json!(88001), vec![upstream]),
        build(25508, json!(88000), vec![rebuild(25400)]),
    ]);
    let mock = serve(move |req: &Req| match req.path.split('?').next().unwrap_or("") {
        "/job/A/job/b/api/json" => Resp::json(200, json!({ "fullName": "A/b", "buildable": true, "property": [], "builds": list })),
        _ => Resp::text(404, ""),
    })
    .await;
    let detail = builds(&target(&mock, SecretKind::Token), "A/b", None, false, &Map::new()).await.unwrap();
    (mock, detail)
}

/// Plan §1.2 #2: "who" was the first cause with words, so a rebuild read "Rebuilds build #25,509".
#[tokio::test]
async fn by_prefers_the_user_over_the_rebuild_cause() {
    let (_, detail) = caused().await;
    let by: Vec<Option<&str>> = detail.builds.iter().map(|b| b.by.as_deref()).collect();
    assert_eq!(by, vec![Some("misa"), Some("albert"), Some("albert"), Some("Started by upstream project \"A/c\" build number 7"), None]);
}

#[tokio::test]
async fn a_rebuild_cause_from_the_plugin_is_read_as_rerun_of() {
    let (mock, detail) = caused().await;
    let of: Vec<Option<(u64, &str)>> = detail.builds.iter().map(|b| b.rerun_of.as_ref().map(|r| (r.build, r.source))).collect();
    // An upstream cause names a build too, but only the plugin's says "rebuilt".
    assert_eq!(of, vec![Some((25509, "jenkins")), Some((25500, "jenkins")), Some((25490, "jenkins")), None, Some((25400, "jenkins"))]);
    assert_eq!(serde_json::to_value(&detail.builds[0]).unwrap()["rerunOf"], json!({ "build": 25509, "source": "jenkins" }));
    let asked = &mock.requests()[0].path;
    assert!(asked.contains("_class") && asked.contains("upstreamBuild"), "{asked}");
}

/// The plugin copies the source build's causes onto a rerun: a rerun of a rerun of #25400 carries both RebuildCauses,
/// and the larger build is the one it ran again.
#[tokio::test]
async fn the_rebuild_cause_with_the_largest_upstream_build_is_the_source() {
    let rebuild = |n: u64| json!({ "_class": REBUILD_CAUSE, "shortDescription": format!("Rebuilds build #{n}"), "upstreamBuild": n });
    let list = json!([{ "number": 25520, "actions": [{ "causes": [rebuild(25400), { "userName": "misa" }, rebuild(25508)] }] }]);
    let mock = serve(move |req: &Req| match req.path.split('?').next().unwrap_or("") {
        "/job/A/job/b/api/json" => Resp::json(200, json!({ "property": [], "builds": list })),
        _ => Resp::text(404, ""),
    })
    .await;
    let detail = builds(&target(&mock, SecretKind::Token), "A/b", None, false, &Map::new()).await.unwrap();
    assert_eq!(detail.builds[0].rerun_of.as_ref().map(|r| r.build), Some(25508));
}

#[tokio::test]
async fn builds_bring_their_queue_id() {
    let (mock, detail) = caused().await;
    let queued: Vec<Option<u64>> = detail.builds.iter().map(|b| b.queue_id).collect();
    // -1 is Jenkins not knowing; none is none.
    assert_eq!(queued, vec![Some(88123), None, None, Some(88001), Some(88000)]);
    assert_eq!(serde_json::to_value(&detail.builds[0]).unwrap()["queueId"], json!(88123));
    assert!(serde_json::to_value(&detail.builds[1]).unwrap().get("queueId").is_none());
    assert!(mock.requests()[0].path.contains("queueId"));
}

#[tokio::test]
async fn wrong_credentials_are_rejected_without_echoing_them() {
    let (mock, _) = fake().await;
    let t = Target::new(&mock.url, "dev".into(), Zeroizing::new("not-the-secret".into()), SecretKind::Token).unwrap();
    let error = list_jobs(&t, "", 2).await.unwrap_err();
    assert_eq!(error.code, "CREDENTIALS_REJECTED");
    assert!(!format!("{error:?}").contains("not-the-secret"));
    check(&target(&mock, SecretKind::Token)).await.unwrap();
}

#[tokio::test]
async fn the_job_tree_flattens_with_full_paths_and_statuses() {
    let (mock, _) = fake().await;
    let jobs = list_jobs(&target(&mock, SecretKind::Token), "", 2).await.unwrap();
    let seen: Vec<(&str, &str, &str, u32)> = jobs.iter().map(|j| (j.full_name.as_str(), j.kind, j.status, j.depth)).collect();
    assert_eq!(seen, vec![
        ("FPMS_NT", "folder", "unknown", 0),
        ("FPMS_NT/player-service-deploy", "job", "failed", 1),
        ("FPMS_NT/admin-grpc-web", "job", "building", 1),
        ("flink-job-sync", "job", "success", 0),
    ]);
    let asked = mock.requests().into_iter().find(|r| r.path.starts_with("/api/json")).unwrap();
    assert!(asked.path.contains("tree=jobs"), "{}", asked.path);
}

#[tokio::test]
async fn builds_bring_parameters_and_the_last_values_without_passwords() {
    let (mock, _) = fake().await;
    let detail = builds(&target(&mock, SecretKind::Token), "FPMS_NT/player-service-deploy", None, false, &Map::new()).await.unwrap();
    assert_eq!(detail.builds.iter().map(|b| (b.number, b.result.as_deref())).collect::<Vec<_>>(), vec![(241, Some("FAILURE")), (238, Some("SUCCESS"))]);
    assert_eq!(detail.builds[0].by.as_deref(), Some("albertKok"));
    assert_eq!(detail.parameters.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), vec!["SITE", "BRANCH", "DEPLOY_KEY", "SERVICES"]);
    assert_eq!(detail.parameters[0].choices, vec!["CP", "NP"]);
    assert_eq!(detail.parameters[2].default, None, "a password default is not shown");
    assert_eq!(detail.last_parameters.get("BRANCH"), Some(&json!("release/3.4")));
    assert!(!detail.last_parameters.contains_key("DEPLOY_KEY"));
    // Each build carries what it ran with, passwords left out; one without parameters has none.
    assert_eq!(detail.builds[0].parameters, detail.last_parameters);
    assert!(detail.builds[1].parameters.is_empty());
    assert!(!serde_json::to_string(&detail).unwrap().contains("should-not-show"));
    // Without page_choices the build page is not read, and an Active Choices default (its script's fallback) is dropped.
    assert_eq!((detail.parameters[3].choices.len(), detail.parameters[3].default.as_deref()), (0, None));
    assert!(!mock.requests().iter().any(|r| r.path.contains("/build?")));
    assert!(mock.requests().iter().any(|r| r.path.contains("%7B0%2C25%7D") || r.path.contains("{0,25}")), "25 builds by default");
}

/// A multi-line text parameter is marked, so the form gives it a box that keeps its line breaks.
#[tokio::test]
async fn a_text_parameter_is_multiline() {
    let (mock, _) = fake().await;
    let detail = builds(&target(&mock, SecretKind::Token), "env-update", None, false, &Map::new()).await.unwrap();
    let got: Vec<_> = detail.parameters.iter().map(|p| (p.name.as_str(), p.multiline, p.default.as_deref())).collect();
    assert_eq!(got, vec![("ENV_YAML", true, Some("a: 1\nb: 2")), ("BRANCH", false, Some("main"))]);
}

#[tokio::test]
async fn active_choices_come_from_the_build_page_and_the_limit_is_capped() {
    let (mock, _) = fake().await;
    let detail = builds(&target(&mock, SecretKind::Token), "FPMS_NT/player-service-deploy", Some(5000), true, &Map::new()).await.unwrap();
    let services = &detail.parameters[3];
    assert_eq!((services.choices.clone(), services.multiple), (vec!["auth".to_owned(), "payment&co".to_owned()], Some(true)));
    // Only Active Choices parameters take the page's choices; a plain choice keeps the API's.
    assert_eq!((detail.parameters[0].choices.clone(), detail.parameters[0].multiple), (vec!["CP".to_owned(), "NP".to_owned()], Some(false)));
    assert!(mock.requests().iter().any(|r| r.path.contains("%7B0%2C200%7D") || r.path.contains("{0,200}")), "at most 200 builds");
}

#[tokio::test]
async fn the_console_reads_on_from_its_offset_until_the_build_stops_writing() {
    let (mock, server) = fake().await;
    let t = target(&mock, SecretKind::Token);
    server.written.store(38, Ordering::SeqCst);
    let first = console(&t, "FPMS_NT/player-service-deploy", 241, 0, 1 << 20).await.unwrap();
    assert_eq!((first.text.as_str(), first.next, first.more), (&LOG[..38], 38, true));
    server.written.store(LOG.len(), Ordering::SeqCst);
    let rest = console(&t, "FPMS_NT/player-service-deploy", 241, first.next, 1 << 20).await.unwrap();
    assert_eq!(format!("{}{}", first.text, rest.text), LOG);
    assert_eq!((rest.next, rest.more), (LOG.len() as u64, false));
    // A cap cuts the chunk on a character boundary and asks for more from where it stopped.
    let capped = bounded("ab日本".as_bytes().to_vec(), false, 100, false, 4);
    assert_eq!((capped.text.as_str(), capped.next, capped.more, capped.cut), ("ab", 102, true, true));
    // Cut while reading (bytes left unread): the same, from the bytes that came.
    let read_part = bounded("ab日本".as_bytes()[..7].to_vec(), true, 100, false, 4);
    assert_eq!((read_part.text.as_str(), read_part.next, read_part.more), ("ab", 102, true));
    let whole = bounded("ab日".as_bytes().to_vec(), false, 100, false, 8);
    assert_eq!((whole.text.as_str(), whole.next, whole.more, whole.cut), ("ab日", 105, false, false));
    assert!(console(&t, "FPMS_NT/player-service-deploy", 0, 0, 1024).await.is_err());
}

/// progressiveText sends the whole rest of the log on every request: pieces read one after the other
/// go on reading one answer, so the log crosses the wire once and not once per piece.
#[tokio::test]
async fn console_pieces_in_a_row_read_one_answer_from_jenkins() {
    let log: Arc<String> = Arc::new("14:02:11 构建 player-service 日本語 ok\n".repeat(400));
    let asked = Arc::new(AtomicUsize::new(0));
    let (l, a) = (log.clone(), asked.clone());
    let mock = serve(move |req: &Req| {
        a.fetch_add(1, Ordering::SeqCst);
        let start: usize = req.path.split("start=").nth(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        Resp::text(200, &l[start..]).with("X-Text-Size", &l.len().to_string()).with("X-More-Data", "false")
    })
    .await;
    let t = target(&mock, SecretKind::Token);
    let read_all = |from: u64| {
        let t = &t;
        async move {
            let (mut text, mut next, mut pieces) = (String::new(), from, 0);
            loop {
                let c = console(t, "A/b", 7, next, 1024).await.unwrap();
                assert!(c.text.len() <= 1024, "a piece keeps to its size");
                text.push_str(&c.text);
                next = c.next;
                pieces += 1;
                if !c.more {
                    return (text, next, pieces);
                }
                assert!(c.cut);
            }
        }
    };
    let (text, next, pieces) = read_all(0).await;
    assert_eq!(text, *log, "every character whole, across the cuts");
    assert_eq!(next, log.len() as u64);
    assert!(pieces > 15);
    assert_eq!(asked.load(Ordering::SeqCst), 1, "one request for the whole log");
    // A piece from somewhere else (no answer stopped there) asks Jenkins again, from that offset.
    let middle = log.char_indices().nth(5000).unwrap().0 as u64;
    let (rest, _, _) = read_all(middle).await;
    assert_eq!(rest, log[middle as usize..]);
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

/// CP UAT 2026-11-29: two readers paging one failed build in turn; one stopped mid-line (`at hudson.mo`) and its
/// next page came back empty and finished, without `Finished: FAILURE`. Each reader must read the whole log, every
/// piece ends on a whole line, and only the true end of a finished build says it is done.
#[tokio::test]
async fn two_interleaved_readers_of_a_failed_build_both_read_its_last_line() {
    let mut text = String::new();
    for i in 0..300 {
        text.push_str(&format!("\tat hudson.model.ResourceController.execute(ResourceController.java:{i})\n"));
    }
    text.push_str("Finished: FAILURE\n");
    let log: Arc<String> = Arc::new(text);
    let l = log.clone();
    let mock = serve(move |req: &Req| {
        let start: usize = req.path.split("start=").nth(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        Resp::text(200, &l[start.min(l.len())..]).with("X-Text-Size", &l.len().to_string()).with("X-More-Data", "false")
    })
    .await;
    let t = target(&mock, SecretKind::Token);
    // A small page for one, a larger one for the other, read in turn.
    let (mut a, mut b) = ((String::new(), 0u64, false), (String::new(), 0u64, false));
    for _ in 0..200 {
        for (reader, max) in [(&mut a, 1024usize), (&mut b, 1500usize)] {
            if reader.2 {
                continue;
            }
            let c = console(&t, "A/b", 9, reader.1, max).await.unwrap();
            assert!(!c.running, "the build has finished");
            if c.more_log {
                assert!(c.text.ends_with('\n'), "a piece ends on a whole line: {:?}", &c.text[c.text.len().saturating_sub(30)..]);
            }
            reader.0.push_str(&c.text);
            reader.1 = c.next;
            reader.2 = !c.more_log;
        }
        if a.2 && b.2 {
            break;
        }
    }
    for (name, reader) in [("A", &a), ("B", &b)] {
        assert!(reader.2, "{name} reached the end");
        assert!(reader.0.ends_with("Finished: FAILURE\n"), "{name}: {:?}", &reader.0[reader.0.len().saturating_sub(60)..]);
        assert_eq!(reader.0, *log, "{name} read every byte once");
    }
}

/// CP UAT 2026-11-29 #27: re-reading page 2 of finished #1641 with the same start and max_bytes came back 8,576 bytes
/// earlier, with the same `next`. Jenkins' `start` counts the raw log, hidden ConsoleNotes (`ESC[8mha:…ESC[0m`) and all,
/// while progressiveText sends the text without them. Pages read again (and pages read first from the middle) must be
/// the same bytes, and the pages stitched together the whole log.
#[tokio::test]
async fn a_finished_console_reads_the_same_page_every_time() {
    let mut raw = String::new();
    for i in 0..120 {
        raw.push_str(&format!("\u{1b}[8mha:////4LmV{}AAAA==\u{1b}[0m[Pipeline] sh\n", "x".repeat(60 + i % 7)));
        raw.push_str(&format!("{i:03} 构建 fpms-nt 服务清单已更新 日本語 ok\n"));
    }
    raw.push_str("Finished: UNSTABLE\n");
    let strip = |text: &str| -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find("\u{1b}[8m") {
            out.push_str(&rest[..at]);
            rest = rest[at..].split_once("\u{1b}[0m").map_or("", |(_, after)| after);
        }
        out.push_str(rest);
        out
    };
    let shown = strip(&raw);
    let raw = Arc::new(raw);
    let r = raw.clone();
    let mock = serve(move |req: &Req| {
        let start: usize = req.path.split("start=").nth(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        Resp::text(200, &strip(&String::from_utf8_lossy(&r.as_bytes()[start.min(r.len())..]))).with("X-Text-Size", &r.len().to_string()).with("X-More-Data", "false")
    })
    .await;
    let t = target(&mock, SecretKind::Token);
    let mut pages = Vec::new();
    let mut next = 0;
    loop {
        let c = console(&t, "FPMS_NT/FPMS_NT_UAT_BRANCH_UPDATE", 1641, next, 1024).await.unwrap();
        pages.push((next, c.text.clone(), c.next));
        next = c.next;
        if !c.more {
            break;
        }
    }
    assert_eq!(pages.iter().map(|p| p.1.as_str()).collect::<String>(), shown, "read in a row: the whole log");
    for (start, text, after) in &pages {
        let again = console(&t, "FPMS_NT/FPMS_NT_UAT_BRANCH_UPDATE", 1641, *start, 1024).await.unwrap();
        assert_eq!((&again.text, again.next), (text, *after), "page at {start} read again");
        // A reader that never saw the pages before it (another build number of the same log).
        let fresh = console(&t, "FPMS_NT/FPMS_NT_UAT_BRANCH_UPDATE", 9_000_000 + *start, *start, 1024).await.unwrap();
        assert_eq!((&fresh.text, fresh.next), (text, *after), "page at {start} read first");
    }
}

/// CP UAT 2026-11-29 #19: #1641 took 11 min 16.903 s in all; Jenkins knows the queue time and each stage's, the
/// console does not. Each is said apart, and what Jenkins does not say is 未知.
#[tokio::test]
async fn a_build_says_its_total_queue_and_stage_times_apart() {
    let mock = serve(|req: &Req| match req.path.split('?').next().unwrap_or("") {
        "/job/A/job/b/1641/wfapi/describe" => Resp::json(200, json!({ "durationMillis": 676_903, "queueDurationMillis": 4_200, "stages": [
            { "name": "Update Branch", "status": "SUCCESS", "durationMillis": 61_500 },
            { "name": "Argo Refresh", "status": "NOT_EXECUTED", "durationMillis": 0 },
        ] })),
        "/job/A/job/b/1700/wfapi/describe" => Resp::json(200, json!({ "status": "IN_PROGRESS", "durationMillis": 90_000, "stages": [] })),
        // Not a pipeline: only the build's own total.
        "/job/A/job/b/7/api/json" => Resp::json(200, json!({ "duration": 9_000 })),
        _ => Resp::text(404, ""),
    })
    .await;
    let t = target(&mock, SecretKind::Token);
    let pipeline = timing(&t, "A/b", 1641).await;
    assert_eq!(pipeline.zh, "总耗时 11 分 16.9 秒 · 排队耗时 4.2 秒 · 阶段耗时：Update Branch 1 分 1.5 秒、Argo Refresh 未执行");
    assert_eq!((pipeline.total_ms, pipeline.queue_ms), (Some(676_903), Some(4_200)));
    let plain = timing(&t, "A/b", 7).await;
    assert_eq!(plain.zh, "总耗时 9 秒 · 排队耗时 未知 · 阶段耗时 未知");
    let running = timing(&t, "A/b", 1700).await;
    assert_eq!((running.running, running.zh.as_str()), (true, "已运行（未结束）1 分 30 秒 · 排队耗时 未知 · 阶段耗时 未知"));
    let none = timing(&t, "A/b", 8).await;
    assert_eq!(none.zh, "总耗时 未知 · 排队耗时 未知 · 阶段耗时 未知");
}

/// CP UAT 2026-11-29 #23: `Services` (Active Choices) came back choices=[] multiple=false with page_choices, though
/// #1640 ran with four services: choices that cannot be read are 选项未知, never "one choice only".
#[test]
fn unread_dynamic_choices_are_unknown_not_single() {
    let mut p = ParamDef {
        name: "Services".into(), kind: "ChoiceParameter".into(), description: String::new(), default: None, choices: vec![], multiple: Some(false), choices_note: None,
        choices_why: None, control: "unknown", labels: vec![], referenced: vec![], required: false, empty_text: None, multiline: false,
    };
    let mut unread = p.clone();
    mark_unknown_choices(std::slice::from_mut(&mut p), true);
    assert_eq!((p.multiple, p.choices_note.as_deref()), (None, Some("选项未知")));
    // The build page not read at all (11-30): the note says page_choices fills the list.
    mark_unknown_choices(std::slice::from_mut(&mut unread), false);
    assert!(unread.choices_note.as_deref().is_some_and(|n| n.contains("page_choices: true")), "{:?}", unread.choices_note);
    let mut known = ParamDef { choices: vec!["auth".into()], multiple: Some(true), choices_note: None, control: "checklist", ..p.clone() };
    mark_unknown_choices(std::slice::from_mut(&mut known), true);
    assert_eq!((known.multiple, known.choices_note), (Some(true), None));
}

#[tokio::test]
async fn the_queue_names_jobs_by_full_path() {
    let (mock, _) = fake().await;
    let items = queue(&target(&mock, SecretKind::Token)).await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, 77);
    assert_eq!(items[0].job, "FPMS_NT/player-service-deploy", "the path counts, whatever host Jenkins names");
    let base = Url::parse("http://jenkins.example.invalid").unwrap();
    assert_eq!(job_of_url(&base, "http://jenkins.example.invalid/job/FPMS_NT/job/a%20b/"), "FPMS_NT/a b");
}

#[test]
fn job_paths_and_parameters_are_checked() {
    assert_eq!(job_segments("FPMS_NT/x").unwrap(), vec!["job", "FPMS_NT", "job", "x"]);
    assert!(job_segments("../x").is_err());
    assert!(check_parameters(&Map::from_iter([("".to_string(), json!("x"))])).is_err());
    assert!(check_parameters(&Map::from_iter([("A".to_string(), json!({ "nested": 1 }))])).is_err());
    assert_eq!(check_parameters(&Map::from_iter([("N".to_string(), json!(3))])).unwrap(), vec![("N".to_string(), "3".to_string())]);
    assert_eq!(status_of_color("red_anime"), "building");
}

/// CP UAT 2026-11-29: #1641's build list showed only the input version; its console had the image tag, the manifest
/// path and the GitOps commit eec65eb pushed to fpms-nt-aliyun. Read from a trimmed, secret-free console.
#[test]
fn a_console_tells_the_images_manifests_and_gitops_commit_a_build_pushed() {
    let text = include_str!("testdata/console-deploy.txt");
    let d = super::origin::deploy_of(text);
    assert_eq!(d.images, vec!["registry.example.invalid/qat/fpms-nt-auth-player:fpms-nt-aliyun__20261128-1542-10".to_owned()]);
    assert_eq!(d.manifests, vec!["manifests/fpms-nt/auth-rollout.yaml".to_owned()]);
    assert_eq!((d.gitops_commit.as_deref(), d.gitops_branch.as_deref(), d.gitops_repo.as_deref()), (Some("eec65eb"), Some("fpms-nt-aliyun"), Some("https://github.com/example-org/fpms-qat.git")));
    assert_eq!((d.app_repo.as_deref(), d.app_commit.as_deref()), (Some("https://github.com/example-org/FPMS-NT-Auth-Player"), Some("be2b4495b6cfde0daab7eece14ba0e03c1ec88df")));
    // Deployed only when Argo CD's history has that GitOps revision; otherwise said so, with how many entries were checked.
    let seen = super::origin::deployed(&d, &["21dcaf6aaaa".to_owned(), "eec65eb1234567".to_owned()]);
    assert_eq!((seen["state"].clone(), seen["zh"].clone()), (serde_json::json!("deployed"), serde_json::json!("已部署（Argo 同步记录里有 eec65eb）")));
    let not = super::origin::deployed(&d, &["21dcaf6aaaa".to_owned()]);
    assert_eq!(not["state"], serde_json::json!("pushed_not_synced"));
    assert_eq!(not["zh"], serde_json::json!("清单已推送，未找到对应的 Argo 同步记录（查了最近 1 条）"));
    // A console with none of it: nothing made up.
    let none = super::origin::deploy_of("Started\nFinished: FAILURE\n");
    assert!(none.images.is_empty() && none.gitops_commit.is_none());
    assert_eq!(super::origin::deployed(&none, &[])["state"], serde_json::json!("no_push_found"));
}

/// A failed build's raw log with hidden ConsoleNotes and Chinese, the text progressiveText sends, and a fake Jenkins
/// that, like stapler's LargeText, starts again from 0 when `start` is past the raw log ("text rolled over").
async fn noted_console() -> (Mock, String) {
    let mut raw = String::new();
    for i in 0..400 {
        raw.push_str(&format!("\u{1b}[8mha:////4LmV{}AAAA==\u{1b}[0m[Pipeline] stage\n", "y".repeat(80 + i % 11)));
        raw.push_str(&format!("{i:03} 构建 FPMS_NT_MCP_UPDATE 服务清单已更新 日本語 ok\n"));
    }
    raw.push_str("Finished: FAILURE\n");
    let strip = |text: &str| -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find("\u{1b}[8m") {
            out.push_str(&rest[..at]);
            rest = rest[at..].split_once("\u{1b}[0m").map_or("", |(_, after)| after);
        }
        out.push_str(rest);
        out
    };
    let shown = strip(&raw);
    let raw = Arc::new(raw);
    let mock = serve(move |req: &Req| {
        let mut start: usize = req.path.split("start=").nth(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        if start > raw.len() {
            start = 0;
        }
        Resp::text(200, &strip(&String::from_utf8_lossy(&raw.as_bytes()[start..]))).with("X-Text-Size", &raw.len().to_string()).with("X-More-Data", "false")
    })
    .await;
    (mock, shown)
}

/// CP UAT 2026-11-29 #38 (round 11 acceptance 10): two readers paging MCP_UPDATE#5 in turn at max_bytes=4096 got
/// 51,110 / 49,904 bytes for a 28,852-byte log (one continuation per build, the other reader's cut overwrote it).
/// Each reader must stitch exactly the log, no byte twice, with `Finished: FAILURE`.
#[tokio::test]
async fn two_readers_paging_one_noted_console_in_turn_each_read_it_exactly_once() {
    let (mock, shown) = noted_console().await;
    let t = target(&mock, SecretKind::Token);
    let (mut a, mut b) = ((String::new(), 0u64, false), (String::new(), 0u64, false));
    for _ in 0..500 {
        for reader in [&mut a, &mut b] {
            if !reader.2 {
                let c = console(&t, "FPMS_NT/FPMS_NT_MCP_UPDATE", 5, reader.1, 4096).await.unwrap();
                assert!(c.text.len() <= 4096);
                reader.0.push_str(&c.text);
                reader.1 = c.next;
                reader.2 = !c.more;
            }
        }
        if a.2 && b.2 {
            break;
        }
    }
    for (name, reader) in [("A", &a), ("B", &b)] {
        assert!(reader.2, "{name} reached the end");
        assert_eq!(reader.0.len(), shown.len(), "{name}: byte count equals the single-reader log");
        assert_eq!(reader.0, shown, "{name} read every byte once");
        assert!(reader.0.ends_with("Finished: FAILURE\n"));
    }
}

/// CP UAT 2026-11-29 #43: a start past the end came back as the whole log from 0 (Jenkins starts again when `start`
/// is past its raw log). Past the end is an empty piece that says the log is done.
#[tokio::test]
async fn a_start_past_the_end_reads_nothing_and_is_done() {
    let (mock, shown) = noted_console().await;
    let t = target(&mock, SecretKind::Token);
    let end = shown.len() as u64;
    // Once the end is known (read to it), and on a build never read before.
    let mut next = 0;
    loop {
        let c = console(&t, "A/b", 43, next, 1 << 20).await.unwrap();
        next = c.next;
        if !c.more {
            break;
        }
    }
    for build in [43, 44] {
        for start in [end, end + 1, end + 5_000, end * 3] {
            let c = console(&t, "A/b", build, start, 4096).await.unwrap();
            assert_eq!((c.text.as_str(), c.next, c.more, c.more_log), ("", start, false, false), "build {build} start {start}");
        }
    }
}
