//! The runner and a whole run against fake `claude` / `codex` scripts in a temp directory: the real CLIs are never
//! started, nothing reaches the network.
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::events::Event;
use super::runner::{self, End, Limits, Spawn};
use super::service::{self, StartRequest};
use super::templates::Target;
use super::*;

struct Dir(PathBuf);

impl Dir {
    fn new() -> Dir {
        let dir = std::env::temp_dir().join(format!("pgrun-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }
    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn spawn(program: &Path, dir: &Path) -> Spawn {
    Spawn { program: program.to_path_buf(), args: vec![], dir: dir.to_path_buf(), env: vec![] }
}

fn limits(secs: u64, calls: u32) -> Limits {
    Limits { max_time: Duration::from_secs(secs), max_tool_calls: calls, grace: Duration::from_millis(800) }
}

fn alive(pid: i32) -> bool {
    let out = std::process::Command::new("/bin/ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
    let stat = String::from_utf8_lossy(&out.stdout);
    !stat.trim().is_empty() && !stat.trim().starts_with('Z')
}

/// Lines a script prints with `cat <<'EOF'` (no shell expansion of the JSON).
fn printing(lines: &[String]) -> String {
    format!("cat <<'EOF'\n{}\nEOF\n", lines.join("\n"))
}

fn claude_step(id: &str, tool: &str) -> String {
    json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": format!("mcp__penguin__{tool}"), "input": { "site": "DEMO" } }] } }).to_string()
}

fn claude_done(id: &str, text: &str) -> String {
    json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": [{ "type": "text", "text": text }], "is_error": false }] } }).to_string()
}

fn claude_result(answer: &str) -> String {
    json!({ "type": "result", "subtype": "success", "num_turns": 3, "duration_ms": 900, "total_cost_usd": 0.85, "usage": { "input_tokens": 10, "output_tokens": 20 }, "result": answer }).to_string()
}

#[tokio::test]
async fn reads_the_lines_and_the_exit() {
    let d = Dir::new();
    let lines = vec![claude_step("t1", "argocd_list_apps"), claude_done("t1", "46 apps"), "{\"type\":\"future_line\"}".to_owned(), claude_result("fine")];
    let program = d.script("claude", &printing(&lines));
    let mut seen = Vec::new();
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, limits(30, 10), CancellationToken::new(), |e| seen.push(e)).await;
    assert_eq!(out.end, End::Exited(Some(0)));
    assert_eq!(out.tool_calls, 1);
    assert!(out.left.is_empty());
    assert!(matches!(seen[0], Event::Step { .. }));
    assert!(seen.iter().any(|e| matches!(e, Event::Raw { .. })), "unknown line kept raw");
    assert!(seen.iter().any(|e| matches!(e, Event::Final { text } if text == "fine")));
}

#[tokio::test]
async fn stop_kills_the_whole_tree_even_its_own_process_groups() {
    let d = Dir::new();
    let pid_file = d.0.join("child.pid");
    // Like an MCP child: its own process group, deaf to SIGTERM, keeping our stdout open.
    let body = format!(
        "{}perl -e 'setpgrp(0,0); $SIG{{TERM}}=\"IGNORE\"; open(my $f, \">\", \"{}\"); print $f $$; close $f; sleep 300' &\nsleep 300\n",
        printing(&[claude_step("t1", "grafana_alerts")]),
        pid_file.display()
    );
    let program = d.script("claude", &body);
    let cancel = CancellationToken::new();
    let stopper = cancel.clone();
    let mut first = true;
    let started = Instant::now();
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, limits(60, 10), cancel, move |_| {
        if first {
            first = false;
            let stopper = stopper.clone();
            // After a snapshot has seen the child.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                stopper.cancel();
            });
        }
    })
    .await;
    assert_eq!(out.end, End::Stopped);
    let child: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    assert!(out.left.is_empty(), "left: {:?}", out.left);
    assert!(!alive(child), "the child in its own group that ignores SIGTERM is gone");
    assert!(started.elapsed() < Duration::from_secs(15));
}

#[tokio::test]
async fn time_and_tool_call_limits_stop_the_run() {
    let d = Dir::new();
    let program = d.script("claude", &format!("{}sleep 300\n", printing(&[claude_step("t1", "sls_logs")])));
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, Limits { max_time: Duration::from_millis(700), ..limits(0, 10) }, CancellationToken::new(), |_| {}).await;
    assert_eq!(out.end, End::TimedOut);
    assert!(out.left.is_empty());
    let steps: Vec<String> = (0..5).map(|i| claude_step(&format!("t{i}"), "sls_logs")).collect();
    let program = d.script("claude2", &format!("{}sleep 300\n", printing(&steps)));
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, limits(30, 3), CancellationToken::new(), |_| {}).await;
    assert_eq!((out.end, out.tool_calls), (End::TooManyCalls, 4));
    let out = runner::run(spawn(&d.0.join("missing"), &d.0), Agent::Claude, limits(5, 3), CancellationToken::new(), |_| {}).await;
    assert!(matches!(out.end, End::SpawnFailed(_)));
}

// --- a whole run through the service ---------------------------------------------------------------

fn fake_claude(d: &Dir, signed_in: bool, run_lines: &[String]) -> PathBuf {
    let args_file = d.0.join("args.txt");
    let body = format!(
        "case \"$1\" in\n  --version) echo '9.9.9 (Claude Code)'; exit 0;;\n  auth) echo '{{\"loggedIn\":{signed_in},\"email\":\"someone@example.invalid\"}}'; exit {};;\nesac\nprintf '%s\\n' \"$@\" > '{}'\npwd >> '{}'\n{}",
        if signed_in { 0 } else { 1 },
        args_file.display(),
        args_file.display(),
        printing(run_lines)
    );
    d.script("claude", &body)
}

/// The service tests share the two running slots.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn ctx_for(d: &Dir) -> Ctx {
    Ctx { db: Some(d.0.join("t.sqlite3")), bin_dirs: Some(vec![d.0.clone()]), launcher: Some(d.0.join("penguin-mcp")), grace: Some(Duration::from_millis(500)) }
}

async fn wait_done(ctx: &Ctx, id: &str) -> Run {
    for _ in 0..200 {
        let (run, _) = service::get(ctx, id).unwrap();
        if run.status != "running" && !service::active_ids().contains(&run.id) {
            return run;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("run did not end");
}

fn report_answer(keys: &[(&str, &str)]) -> String {
    let findings: Vec<_> = keys
        .iter()
        .map(|(k, c)| json!({ "key": k, "severity": "P1", "module": "argocd", "title": format!("{k} 不健康"), "certainty": c, "evidence": [{ "text": "req-3f81c2", "link": "penguin://open/argocd" }], "suggestion": "s" }))
        .collect();
    format!("```json\n{}\n```", json!({ "summary": "巡检完成", "findings": findings }))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_end_to_end_with_a_fake_claude() {
    let _serial = SERIAL.lock().await;
    let d = Dir::new();
    let ctx = ctx_for(&d);
    let lines = vec![
        claude_step("t1", "argocd_list_apps"),
        claude_done("t1", "ok Authorization: Bearer abcdefghijklmnopqrst"),
        json!({ "type": "system", "subtype": "permission_denied", "tool_name": "mcp__penguin__argocd_restart_pod", "tool_use_id": "t2" }).to_string(),
        claude_result(&report_answer(&[("demo-orders-api", "confirmed")])),
    ];
    fake_claude(&d, true, &lines);
    let req = StartRequest { template_id: templates::PATROL.into(), site: "DEMO".into(), env: "UAT".into(), target: None, agent: None, origin: None };
    let run = service::start(&ctx, req.clone()).await.unwrap();
    assert_eq!((run.status.as_str(), run.agent), ("running", Agent::Claude));
    let run = wait_done(&ctx, &run.id).await;
    // The denied write makes the data partial: the conclusion is "likely", not "confirmed".
    assert_eq!(run.status, "partial", "{run:?}");
    assert_eq!(run.denied, 1);
    assert_eq!(run.usage.cost_usd, Some(0.85));
    assert_eq!(run.usage.tool_calls, 1);
    let report = run.report.clone().unwrap();
    assert_eq!(report.findings[0].certainty, "likely");
    // What it was started with: Penguin's MCP only, read tools only, an empty run directory since removed.
    let args = std::fs::read_to_string(d.0.join("args.txt")).unwrap();
    assert!(args.contains("--strict-mcp-config") && args.contains("mcp__penguin__argocd_list_apps"));
    let allowed = args.lines().skip_while(|l| *l != "--allowedTools").nth(1).unwrap();
    assert!(!allowed.contains("argocd_restart_pod") && !allowed.contains("vault_write") && !allowed.contains("vault_patch"));
    let cwd = args.lines().last().unwrap();
    assert!(cwd.contains("penguin-agent-") && !Path::new(cwd).exists(), "{cwd}");
    // Kept steps carry no credential.
    let (_, events) = service::get(&ctx, &run.id).unwrap();
    let stored = serde_json::to_string(&events).unwrap();
    assert!(!stored.contains("abcdefghijklmnopqrst"), "{stored}");
    // A second run compares with the first.
    fake_claude(&d, true, &[claude_result(&report_answer(&[("demo-gateway", "confirmed")]))]);
    let second = service::start(&ctx, req).await.unwrap();
    let second = wait_done(&ctx, &second.id).await;
    assert_eq!(second.status, "done");
    let marks: Vec<_> = second.report.unwrap().findings.iter().map(|f| (f.key.clone(), f.compare.clone())).collect();
    assert_eq!(marks, vec![("demo-gateway".to_owned(), Some("new".to_owned())), ("demo-orders-api".to_owned(), Some("fixed".to_owned()))]);
    // The AI's tools read the same runs.
    crate::ai_bridge::registry::ensure_registered();
    let listed = commands::run_for_ai(&second_run(&ctx), None);
    assert_eq!(listed["status"], "done");
}

fn second_run(ctx: &Ctx) -> Run {
    service::list(ctx, &store::RunFilter::default()).unwrap().remove(0)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_is_refused_when_no_agent_can_run() {
    let _serial = SERIAL.lock().await;
    let d = Dir::new();
    let ctx = ctx_for(&d);
    fake_claude(&d, false, &[]);
    let req = StartRequest { template_id: templates::POD.into(), site: "DEMO".into(), env: "UAT".into(), target: Some(Target { kind: "pod".into(), name: "demo-orders-api-7d9f".into(), detail: String::new() }), agent: None, origin: Some("pod".into()) };
    assert_eq!(service::start(&ctx, req.clone()).await.unwrap_err(), "NOT_READY");
    let statuses = super::cli::status(Agent::Claude, std::slice::from_ref(&d.0)).await;
    assert_eq!((statuses.signed_in, statuses.can_run, statuses.sign_in_command.as_deref()), (Some(false), false, Some("claude auth login")));
    assert_eq!(statuses.version.as_deref(), Some("9.9.9 (Claude Code)"));
    let gemini = super::cli::status(Agent::Gemini, std::slice::from_ref(&d.0)).await;
    assert!(gemini.path.is_none() && !gemini.can_run, "not installed");
    // A target is required for a pod template.
    assert_eq!(service::start(&ctx, StartRequest { target: None, ..req }).await.unwrap_err(), "INVALID: target");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_cli_ends_failed_with_its_words() {
    let _serial = SERIAL.lock().await;
    let d = Dir::new();
    let ctx = ctx_for(&d);
    let body = "case \"$1\" in\n  --version) echo 1; exit 0;;\n  auth) echo '{\"loggedIn\":true}'; exit 0;;\nesac\necho 'boom: password=hunter22' >&2\nexit 3\n";
    d.script("claude", body);
    let req = StartRequest { template_id: templates::PATROL.into(), site: "DEMO".into(), env: "QAT".into(), target: None, agent: Some(Agent::Claude), origin: None };
    let run = service::start(&ctx, req).await.unwrap();
    let run = wait_done(&ctx, &run.id).await;
    assert_eq!((run.status.as_str(), run.error.as_deref()), ("failed", Some("EXIT_3")));
    let detail = run.error_detail.unwrap();
    assert!(detail.contains("boom") && !detail.contains("hunter22"), "{detail}");
}

#[tokio::test]
async fn a_tool_outside_penguin_stops_the_run() {
    let d = Dir::new();
    let bash = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t9", "name": "Bash", "input": { "command": "id" } }] } }).to_string();
    let program = d.script("claude", &format!("{}sleep 300\n", printing(&[bash])));
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, limits(30, 10), CancellationToken::new(), |_| {}).await;
    assert_eq!(out.end, End::Violation("Bash".into()));
    assert!(out.left.is_empty());
}

#[tokio::test]
async fn a_cli_that_exits_while_a_child_holds_its_output_ends_at_once() {
    let d = Dir::new();
    let body = format!("{}(sleep 300) &\nexit 0\n", printing(&[claude_result("fine")]));
    let program = d.script("claude", &body);
    let started = Instant::now();
    let out = runner::run(spawn(&program, &d.0), Agent::Claude, limits(60, 10), CancellationToken::new(), |_| {}).await;
    assert_eq!(out.end, End::Exited(Some(0)));
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    assert!(out.left.is_empty());
}
