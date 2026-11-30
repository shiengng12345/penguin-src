//! Starting, following and stopping runs. At most two run at once; a button pressed again on the same thing while
//! it is being looked at gets the run already going.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::Deserialize;
use tokio_util::sync::CancellationToken;

use super::events::Event;
use super::runner::{self, End, Limits, Spawn};
use super::templates::{self, Target, Template};
use super::{cli, readonly, report, store, Agent, Ctx, Run, Stamped, Usage};

pub const MAX_RUNNING: usize = 2;
pub const DEFAULT_AGENT_KEY: &str = "default_agent";

struct Active {
    cancel: CancellationToken,
    run: Mutex<Run>,
    events: Mutex<Vec<Stamped>>,
}

static ACTIVE: LazyLock<Mutex<HashMap<String, Arc<Active>>>> = LazyLock::new(Default::default);

fn active() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Active>>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn active_ids() -> Vec<String> {
    active().keys().cloned().collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartRequest {
    pub template_id: String,
    pub site: String,
    pub env: String,
    #[serde(default)]
    pub target: Option<Target>,
    #[serde(default)]
    pub agent: Option<Agent>,
    /// tasks | alert | pod | release
    #[serde(default)]
    pub origin: Option<String>,
}

pub fn template(ctx: &Ctx, id: &str) -> Result<Template, String> {
    if let Some(t) = templates::builtin(id) {
        return Ok(t);
    }
    store::template(&ctx.conn()?, id)?.ok_or_else(|| "NOT_FOUND: template".to_owned())
}

pub fn all_templates(ctx: &Ctx) -> Result<Vec<Template>, String> {
    let mut all = templates::builtins();
    all.extend(store::templates(&ctx.conn()?)?);
    Ok(all)
}

fn field(text: &str, name: &str, max: usize) -> Result<String, String> {
    let t = text.trim();
    if t.is_empty() || t.chars().count() > max || t.chars().any(char::is_control) {
        return Err(format!("INVALID: {name}"));
    }
    Ok(t.to_owned())
}

/// The owner's default agent (Settings › AI 接入), or the first that can run.
pub async fn pick_agent(ctx: &Ctx, asked: Option<Agent>) -> Result<(Agent, PathBuf), String> {
    let dirs = ctx.dirs();
    let preferred = match asked {
        Some(a) => vec![a],
        None => {
            let saved = store::setting(&ctx.conn()?, DEFAULT_AGENT_KEY)?.and_then(|s| serde_json::from_value::<Agent>(serde_json::Value::String(s)).ok());
            let mut order = vec![Agent::Claude, Agent::Codex];
            if let Some(s) = saved {
                order.retain(|a| *a != s);
                order.insert(0, s);
            }
            order
        }
    };
    for agent in preferred {
        let status = cli::status(agent, &dirs).await;
        if status.can_run {
            if let Some(path) = status.path {
                return Ok((agent, PathBuf::from(path)));
            }
        }
    }
    Err("NOT_READY".into())
}

/// Starts are one at a time: the two-run limit and the "already being looked at" check hold across the agent check.
static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn start(ctx: &Ctx, req: StartRequest) -> Result<Run, String> {
    let _one = STARTING.lock().await;
    let template = template(ctx, &req.template_id)?;
    let site = field(&req.site, "site", 120)?;
    let env = field(&req.env, "env", 120)?;
    let target = match (&template.target[..], req.target) {
        ("none", _) => None,
        (kind, Some(t)) => Some(Target { kind: kind.to_owned(), name: field(&t.name, "target", 300)?, detail: super::redact(&crate::ai_bridge::clean_text(&t.detail, 600, false)) }),
        (_, None) => return Err("INVALID: target".into()),
    };
    // The same thing already being looked at: that run.
    let same = active().values().map(|a| a.run.lock().unwrap_or_else(|e| e.into_inner()).clone()).find(|r| r.template_id == template.id && r.site == site && r.env == env && r.target == target);
    if let Some(run) = same {
        return Ok(run);
    }
    if active().len() >= MAX_RUNNING {
        return Err("BUSY".into());
    }
    let (agent, program) = pick_agent(ctx, req.agent).await?;
    let launcher = ctx.launcher().ok_or("NO_LAUNCHER")?;
    let run = Run {
        id: uuid::Uuid::new_v4().to_string(),
        template_id: template.id.clone(),
        template_name: template.name.clone(),
        site,
        env,
        target,
        agent,
        origin: req.origin.unwrap_or_else(|| "tasks".into()).chars().take(16).collect(),
        status: "running".into(),
        started_at: super::now_ms(),
        ended_at: None,
        max_minutes: template.max_minutes.clamp(1, 60),
        max_tool_calls: template.max_tool_calls.clamp(1, 200),
        usage: Usage::default(),
        denied: 0,
        report: None,
        error: None,
        error_detail: None,
    };
    let dir = run_dir(&run.id)?;
    let tools: Vec<String> = template.tools.iter().filter(|t| readonly::allows(t)).cloned().collect();
    let all_tools: Vec<String> = {
        crate::ai_bridge::registry::ensure_registered();
        crate::ai_bridge::registry::tools().iter().map(|t| t.name.to_owned()).collect()
    };
    let prompt = templates::prompt(&template, &run.site, &run.env, run.target.as_ref());
    let plan = cli::plan(
        agent,
        &program,
        &cli::PlanInput { prompt: &prompt, tools: &tools, all_tools: &all_tools, run_id: &run.id, run_dir: &dir, launcher: &launcher, max_turns: run.max_tool_calls + 5 },
    )?;
    for (name, content) in &plan.files {
        write_private(&dir.join(name), content)?;
    }
    let spawn = Spawn {
        program: plan.program,
        args: plan.args,
        dir: dir.clone(),
        env: vec![("PATH".into(), cli::path_env(&program, &ctx.dirs())), ("PENGUIN_AGENT_RUN_ID".into(), run.id.clone())],
    };
    let limits = Limits {
        max_time: Duration::from_secs(run.max_minutes as u64 * 60),
        max_tool_calls: run.max_tool_calls,
        grace: ctx.grace.unwrap_or(runner::GRACE),
    };
    store::save_run(&ctx.conn()?, &run)?;
    let entry = Arc::new(Active { cancel: CancellationToken::new(), run: Mutex::new(run.clone()), events: Mutex::new(Vec::new()) });
    active().insert(run.id.clone(), Arc::clone(&entry));
    super::open_notes(&run.id);
    let ctx = ctx.clone();
    tokio::spawn(async move { execute(ctx, entry, spawn, limits, dir).await });
    Ok(run)
}

/// A new empty directory only this user can read: the run's working directory (its MCP config lives here).
fn run_dir(id: &str) -> Result<PathBuf, String> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("penguin-agent-{id}"));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|e| format!("RUN_DIR: {e}"))?;
    Ok(dir)
}

fn write_private(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).map_err(|e| format!("RUN_DIR: {e}"))?;
    f.write_all(content.as_bytes()).map_err(|e| format!("RUN_DIR: {e}"))
}

async fn execute(ctx: Ctx, entry: Arc<Active>, spawn: Spawn, limits: Limits, dir: PathBuf) {
    let (run_id, agent) = {
        let r = entry.run.lock().unwrap_or_else(|e| e.into_inner());
        (r.id.clone(), r.agent)
    };
    let started = std::time::Instant::now();
    let conn = ctx.conn().ok();
    let events = Arc::clone(&entry);
    let mut seq = 0u32;
    let id = run_id.clone();
    let outcome = runner::run(spawn, agent, limits, entry.cancel.clone(), move |event| {
        seq += 1;
        let stamped = Stamped { seq, at: super::now_ms(), event: super::redact_event(event) };
        if let Some(conn) = &conn {
            let _ = store::insert_event(conn, &id, &stamped);
        }
        let mut run = events.run.lock().unwrap_or_else(|e| e.into_inner());
        match &stamped.event {
            Event::Step { .. } => run.usage.tool_calls += 1,
            Event::Denied { .. } => run.denied += 1,
            _ => {}
        }
        drop(run);
        events.events.lock().unwrap_or_else(|e| e.into_inner()).push(stamped);
    })
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    let notes = super::take_notes(&run_id);
    let events = entry.events.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut run = entry.run.lock().unwrap_or_else(|e| e.into_inner()).clone();
    finish(&mut run, &events, &outcome, notes, started.elapsed());
    if let Ok(conn) = ctx.conn() {
        if let Ok(Some(prev)) = store::previous(&conn, &run) {
            if let (Some(report), Some(prev_report)) = (run.report.as_mut(), prev.report.as_ref()) {
                report::compare(report, Some((&prev.id, prev_report)));
            }
        }
        if let Err(e) = store::save_run(&conn, &run) {
            eprintln!("agent tasks: saving run failed: {e}");
        }
        let _ = store::prune(&conn, &run.template_id, &run.site, &run.env, super::now_ms());
    }
    active().remove(&run.id);
}

/// The run's end: usage, the report (with what Penguin saw missing) and its status.
pub fn finish(run: &mut Run, events: &[Stamped], outcome: &runner::Outcome, notes: super::BridgeNotes, elapsed: Duration) {
    run.ended_at = Some(super::now_ms());
    run.usage.ms = elapsed.as_millis() as u64;
    run.usage.tool_calls = outcome.tool_calls;
    run.denied += notes.refused;
    let mut answer: Option<String> = None;
    let mut said: Option<String> = None;
    let mut failed: Option<String> = None;
    for e in events {
        match &e.event {
            Event::Usage { turns, cost_usd, input_tokens, output_tokens, .. } => {
                run.usage.turns = turns.or(run.usage.turns);
                run.usage.cost_usd = cost_usd.or(run.usage.cost_usd);
                // Codex reports each turn; Claude the run's total once.
                let sum = |a: Option<u64>, b: Option<u64>| if run.agent == super::Agent::Codex { Some(a.unwrap_or(0) + b.unwrap_or(0)) } else { b.or(a) };
                run.usage.input_tokens = sum(run.usage.input_tokens, *input_tokens);
                run.usage.output_tokens = sum(run.usage.output_tokens, *output_tokens);
            }
            Event::Final { text } => answer = Some(text.clone()),
            Event::Said { text } => said = Some(text.clone()),
            Event::Failed { message } => failed = Some(message.clone()),
            _ => {}
        }
    }
    // Claude's final answer, else the agent's last words (Codex).
    let answer = answer.or(said);
    let mut incomplete = notes.notes;
    match &outcome.end {
        End::TimedOut => incomplete.push(format!("到了最长时间（{} 分钟），被停下，没查完", run.max_minutes)),
        End::TooManyCalls => incomplete.push(format!("到了最多工具调用次数（{} 次），被停下，没查完", run.max_tool_calls)),
        End::Stopped => incomplete.push("你点了停止，没查完".into()),
        End::Violation(tool) => incomplete.push(format!("Agent 想用企鹅只读名单以外的工具（{}），企鹅马上停下了它，什么都没改", super::events::cut(tool, 80))),
        _ => {}
    }
    if run.denied > 0 {
        incomplete.push(format!("有 {} 次想用没开放的工具，被拦下（什么都没改）", run.denied));
    }
    if !outcome.left.is_empty() {
        eprintln!("agent tasks: {} processes outlived the stop of run {}", outcome.left.len(), run.id);
    }
    let started = answer.is_some() || outcome.tool_calls > 0;
    run.report = Some(report::build(answer.as_deref(), incomplete));
    let parsed = run.report.as_ref().is_some_and(|r| r.parsed);
    let partial = run.report.as_ref().is_some_and(|r| !r.incomplete.is_empty());
    (run.status, run.error) = match &outcome.end {
        End::Stopped => ("stopped".into(), None),
        End::SpawnFailed(e) => ("failed".into(), Some(format!("SPAWN_FAILED: {}", super::redact(e)))),
        End::Exited(code) if !parsed && (code != &Some(0) || !started) => ("failed".into(), Some(format!("EXIT_{}", code.map_or("signal".into(), |c| c.to_string())))),
        _ if partial => ("partial".into(), None),
        _ => ("done".into(), None),
    };
    if run.status == "failed" {
        let detail = failed.unwrap_or_else(|| outcome.stderr_tail.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"));
        run.error_detail = Some(super::events::cut(&super::redact(&detail), 2000)).filter(|d| !d.trim().is_empty());
    }
}

/// The app is quitting: every run is told to stop.
// shortcut: the stop is not awaited (the runtime ends with the app); the CLI dies with its process group and its MCP
// children end when their input closes (Phase 1 probe). Upgrade to a bounded blocking stop if leftovers are reported.
pub fn stop_all() {
    for a in active().values() {
        a.cancel.cancel();
    }
}

pub fn stop(id: &str) -> bool {
    match active().get(id) {
        Some(a) => {
            a.cancel.cancel();
            true
        }
        None => false,
    }
}

/// A run with its steps: a running one from memory, a finished one from the database.
pub fn get(ctx: &Ctx, id: &str) -> Result<(Run, Vec<Stamped>), String> {
    if let Some(a) = active().get(id).cloned() {
        let mut run = a.run.lock().unwrap_or_else(|e| e.into_inner()).clone();
        run.usage.ms = (super::now_ms() - run.started_at).max(0) as u64;
        return Ok((run, a.events.lock().unwrap_or_else(|e| e.into_inner()).clone()));
    }
    let conn = ctx.conn()?;
    let run = store::run(&conn, id)?.ok_or("NOT_FOUND: run")?;
    Ok((run, store::events(&conn, id)?))
}

pub fn list(ctx: &Ctx, filter: &store::RunFilter) -> Result<Vec<Run>, String> {
    let conn = ctx.conn()?;
    store::recover(&conn, &active_ids())?;
    let mut runs = store::runs(&conn, filter)?;
    // A running one's live counts.
    for r in &mut runs {
        if let Some(a) = active().get(&r.id) {
            *r = a.run.lock().unwrap_or_else(|e| e.into_inner()).clone();
            r.usage.ms = (super::now_ms() - r.started_at).max(0) as u64;
        }
    }
    Ok(runs)
}
