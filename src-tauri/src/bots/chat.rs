//! 命令: what people in a group may @ an app bot to do, and what happens when they do.
//!
//! - The owner's table (`Command`): trigger words, ONE operation from a fixed list (`Op`: Jenkins build status / trigger,
//!   Argo CD status / sync / restart, Grafana "any new problem", SLS error summary, 帮助), the jobs / apps / place it
//!   may touch, who may use it (anyone in its chats, or named people) and in which chats, and on/off. Nothing deletes,
//!   reads a credential or touches Vault. Any configured site, environment or job may be named, whatever its name.
//! - Only a group text message that @mentions this bot is read (never all group messages; never another bot's), and
//!   each `message_id` once (`store::first_seen`, kept across restarts). The reply goes to that message, in its thread.
//! - A read replies with its result card. A write replies with a 确认 card: only the requester (or the command's named
//!   people) may press 确认, once, within 5 minutes; the command, the chat, the person, the bot's listening and the SASE
//!   gate are checked again right before it runs, and the same card becomes the result. A write whose answer never
//!   came is 结果未知 and is never run again by Penguin.
//! - Operations go through `ops::tools::run_for_lark` (never the raw dispatcher): an allow-list of chat operations and
//!   an audit row naming the Lark person.
//! - Every step is a line in the bot's history (`direction = in`).
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};

use async_trait::async_trait;
use futures::future::BoxFuture;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{lark, store, BotDetail, Config, Ctx, HistoryEntry, Step};
use crate::ai_bridge::BridgeError;

/// A 确认 card is good for this long.
pub const CONFIRM_FOR_MS: i64 = 5 * 60_000;
const MAX_CHOICES: usize = 20;
const MAX_PEOPLE: usize = 50;
const MAX_CHATS: usize = 50;

// --- the owner's table ---------------------------------------------------------------------------

/// What a command does: one of Penguin's operations, nothing else.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    JenkinsStatus,
    JenkinsBuild,
    ArgocdStatus,
    ArgocdSync,
    ArgocdRestart,
    GrafanaAlerts,
    SlsErrors,
    Help,
}

impl Op {
    /// Changes something: always 要确认.
    pub fn writes(self) -> bool {
        matches!(self, Op::JenkinsBuild | Op::ArgocdSync | Op::ArgocdRestart)
    }
    fn jobs(self) -> bool {
        matches!(self, Op::JenkinsStatus | Op::JenkinsBuild)
    }
    fn argo(self) -> bool {
        matches!(self, Op::ArgocdStatus | Op::ArgocdSync | Op::ArgocdRestart)
    }
    /// What it does, in the help card.
    fn words(self) -> &'static str {
        match self {
            Op::JenkinsStatus => "查 Jenkins 任务最近的构建",
            Op::JenkinsBuild => "触发 Jenkins 构建（要确认）",
            Op::ArgocdStatus => "看 Argo CD 应用现在怎么样",
            Op::ArgocdSync => "同步 Argo CD 应用（要确认）",
            Op::ArgocdRestart => "滚动重启 Argo CD 应用里的部署（要确认）",
            Op::GrafanaAlerts => "Grafana 现在有没有新问题",
            Op::SlsErrors => "SLS 最近的错误汇总",
            Op::Help => "列出这个群能用的命令",
        }
    }
    /// The argument's name in a usage line.
    fn arg(self) -> Option<&'static str> {
        if self.jobs() {
            Some("<任务>")
        } else if self.argo() {
            Some("<应用>")
        } else {
            None
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Person {
    pub open_id: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatRef {
    pub chat_id: String,
    #[serde(default)]
    pub name: String,
}

/// One command as the owner's form sends it and the database keeps it. The fields an operation does not use stay empty.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Command {
    /// What is typed after the @ (no spaces), e.g. 构建状态.
    pub trigger: String,
    pub op: Op,
    /// Jenkins: the jobs it may name.
    #[serde(default)]
    pub jobs: Vec<String>,
    /// Jenkins build: the parameter names a person may set (`NAME=value`); none: the job's defaults.
    #[serde(default)]
    pub params: Vec<String>,
    /// Argo CD: the site × environment and the apps it may name.
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub apps: Vec<String>,
    /// Grafana: "new" means began within this many hours.
    #[serde(default)]
    pub hours: Option<u32>,
    /// SLS: where, which service (a query filter), how far back.
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub logstore: Option<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub minutes: Option<u32>,
    /// Empty: anyone in its chats; else only these people.
    #[serde(default)]
    pub people: Vec<Person>,
    /// Empty: every chat the bot is in (read commands only).
    #[serde(default)]
    pub chats: Vec<ChatRef>,
    pub enabled: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommandDetail {
    pub id: String,
    pub bot_id: String,
    pub command: Command,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
    /// 要确认 (it changes something) or 只读.
    pub writes: bool,
}

impl CommandDetail {
    fn in_chat(&self, chat_id: &str) -> bool {
        self.command.chats.is_empty() || self.command.chats.iter().any(|c| c.chat_id == chat_id)
    }
    fn lets(&self, open_id: &str) -> bool {
        self.command.people.is_empty() || self.command.people.iter().any(|p| p.open_id == open_id)
    }
    /// May press 确认 on a card someone else asked for: one of the command's named people.
    fn may_confirm(&self, open_id: &str, requester: &str) -> bool {
        open_id == requester || self.command.people.iter().any(|p| p.open_id == open_id)
    }
    fn usage(&self) -> String {
        let mut line = self.command.trigger.clone();
        if let Some(arg) = self.command.op.arg() {
            line.push(' ');
            line.push_str(arg);
        }
        if self.command.op == Op::JenkinsBuild && !self.command.params.is_empty() {
            line.push_str(" [");
            line.push_str(&self.command.params.iter().map(|p| format!("{p}=…")).collect::<Vec<_>>().join(" "));
            line.push(']');
        }
        line
    }
    fn choices(&self) -> &[String] {
        if self.command.op.jobs() {
            &self.command.jobs
        } else {
            &self.command.apps
        }
    }
}

/// A write waiting for its 确认 (`store::bot_confirms`).
#[derive(Clone, Debug, PartialEq)]
pub struct Confirm {
    pub id: String,
    pub bot_id: String,
    pub command_id: String,
    pub command_rev: i64,
    pub chat_id: String,
    pub requester: String,
    /// `{target, params, text}`.
    pub args: Value,
    pub history_id: i64,
    pub card_message_id: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    /// `pending`, `running`, `done`, `failed`, `unknown`, `refused`, `cancelled` or `expired`.
    pub state: String,
    pub confirmer: Option<String>,
}

fn invalid(zh: impl Into<String>, en: impl Into<String>) -> BridgeError {
    BridgeError::new("INVALID_ARGS", zh, en, false)
}

fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

/// The command checked and trimmed, as it is stored.
pub fn checked(c: &Command) -> Result<Command, BridgeError> {
    let trigger = c.trigger.trim();
    if trigger.is_empty() || trigger.chars().count() > 20 || trigger.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '@') {
        return Err(invalid("触发词要有，最多 20 个字，不能有空格或 @", "A trigger is needed: at most 20 characters, no spaces or @"));
    }
    let list = |items: &[String], what_zh: &str| -> Result<Vec<String>, BridgeError> {
        let items: Vec<String> = items.iter().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect();
        if items.len() > MAX_CHOICES {
            return Err(invalid(format!("{what_zh}最多 {MAX_CHOICES} 个"), format!("At most {MAX_CHOICES} items")));
        }
        let mut seen = std::collections::BTreeSet::new();
        if !items.iter().all(|i| seen.insert(i.clone())) {
            return Err(invalid(format!("{what_zh}有重复"), "An item is listed twice"));
        }
        Ok(items)
    };
    let text = |v: &Option<String>, max: usize| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| (s.chars().count() <= max && plain(s)).then(|| s.to_owned()).ok_or(())).transpose();
    let op = c.op;
    let mut out = Command {
        trigger: trigger.to_owned(),
        op,
        jobs: Vec::new(),
        params: Vec::new(),
        site: None,
        env: None,
        apps: Vec::new(),
        hours: None,
        project: None,
        logstore: None,
        service: None,
        minutes: None,
        people: Vec::new(),
        chats: Vec::new(),
        enabled: c.enabled,
    };
    if op.jobs() {
        out.jobs = list(&c.jobs, "任务")?;
        if out.jobs.is_empty() {
            return Err(invalid("请选它能用的 Jenkins 任务", "Choose the Jenkins jobs it may use"));
        }
        for job in &out.jobs {
            crate::ops::jenkins::job_segments(job)?;
        }
    }
    if op == Op::JenkinsBuild {
        out.params = list(&c.params, "参数")?;
        if !out.params.iter().all(|p| p.len() <= 64 && p.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_') && p.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')) {
            return Err(invalid("参数名只能是字母、数字和 _", "A parameter name is letters, digits and _ only"));
        }
    }
    if op.argo() {
        let (Some(site), Some(env)) = (text(&c.site, 32).ok().flatten(), text(&c.env, 32).ok().flatten()) else {
            return Err(invalid("请选站点和环境", "Choose the site and environment"));
        };
        let (site, env) = crate::ops::check_place(&site, &env)?;
        out.apps = list(&c.apps, "应用")?;
        if out.apps.is_empty() {
            return Err(invalid("请选它能用的应用", "Choose the apps it may use"));
        }
        for app in &out.apps {
            crate::ops::argocd::check_name("app", app)?;
        }
        out.site = Some(site);
        out.env = Some(env);
    }
    if op == Op::GrafanaAlerts {
        match c.hours {
            Some(h @ 1..=72) => out.hours = Some(h),
            _ => return Err(invalid("请选「新」指多少小时内（1–72）", "Choose how many hours count as new (1-72)")),
        }
    }
    if op == Op::SlsErrors {
        out.logstore = text(&c.logstore, 128).map_err(|_| invalid("日志库名字太长或有不能用的字符", "The logstore name is too long or has a bad character"))?;
        if out.logstore.is_none() {
            return Err(invalid("请填日志库", "Enter the logstore"));
        }
        out.project = text(&c.project, 128).map_err(|_| invalid("项目名字太长或有不能用的字符", "The project name is too long or has a bad character"))?;
        out.service = text(&c.service, 200).map_err(|_| invalid("服务筛选太长或有不能用的字符", "The service filter is too long or has a bad character"))?;
        match c.minutes {
            Some(m @ 5..=1440) => out.minutes = Some(m),
            _ => return Err(invalid("请选看最近多少分钟（5–1440）", "Choose how many minutes back to look (5-1440)")),
        }
    }
    if c.people.len() > MAX_PEOPLE || c.chats.len() > MAX_CHATS {
        return Err(invalid("人或群太多了", "Too many people or chats"));
    }
    for p in &c.people {
        super::check_receiver(&p.open_id)?;
        if out.people.iter().any(|q: &Person| q.open_id == p.open_id) {
            continue;
        }
        out.people.push(Person { open_id: p.open_id.clone(), name: p.name.trim().chars().take(64).filter(|ch| !ch.is_control()).collect() });
    }
    for ch in &c.chats {
        super::check_receiver(&ch.chat_id)?;
        if out.chats.iter().any(|q: &ChatRef| q.chat_id == ch.chat_id) {
            continue;
        }
        out.chats.push(ChatRef { chat_id: ch.chat_id.clone(), name: ch.name.trim().chars().take(64).filter(|c| !c.is_control()).collect() });
    }
    if op.writes() && out.chats.is_empty() {
        return Err(invalid("会改东西的命令要选在哪些群能用", "A command that changes something needs the chats it may be used in"));
    }
    Ok(out)
}

pub fn not_found() -> BridgeError {
    BridgeError::new("NOT_FOUND", "没有这条命令（可能刚被删除）", "No such command (it may have just been deleted)", false)
}

fn conflict() -> BridgeError {
    BridgeError::new("CONFLICT", "这条命令刚被改过（别的窗口或导入设置），请重新打开再改", "This command was just changed elsewhere; reopen it and try again", false)
}

fn app_bot(ctx: &Ctx, bot_id: &str) -> Result<BotDetail, BridgeError> {
    let bot = super::get(ctx, bot_id)?;
    if !matches!(bot.config, Config::App { .. }) {
        return Err(BridgeError::new("NOT_APP_BOT", "群机器人（Webhook）不能听 @，所以没有命令：只有应用机器人可以", "A group (webhook) bot cannot hear @s, so it has no commands: only an app bot can", false));
    }
    Ok(bot)
}

pub fn list(ctx: &Ctx, bot_id: &str) -> Result<Vec<CommandDetail>, BridgeError> {
    super::check_id(bot_id)?;
    store::commands(&ctx.conn()?, Some(bot_id))
}

/// Adds (`id` None) or replaces the command at `revision`. Triggers are unique per bot.
pub fn save(ctx: &Ctx, bot_id: &str, id: Option<&str>, revision: Option<i64>, command: &Command) -> Result<CommandDetail, BridgeError> {
    app_bot(ctx, bot_id)?;
    let command = checked(command)?;
    let conn = ctx.conn()?;
    let others = store::commands(&conn, Some(bot_id))?;
    if others.iter().any(|o| Some(o.id.as_str()) != id && o.command.trigger.to_lowercase() == command.trigger.to_lowercase()) {
        return Err(invalid(format!("已经有「{}」这个命令了", command.trigger), format!("There is already a command {}", command.trigger)));
    }
    let id = match id {
        Some(id) => {
            super::check_id(id)?;
            let old = store::command(&conn, id)?.filter(|c| c.bot_id == bot_id).ok_or_else(not_found)?;
            if Some(old.revision) != revision || !store::update_command(&conn, id, old.revision, &command)? {
                return Err(conflict());
            }
            id.to_owned()
        }
        None => {
            if others.len() as i64 >= store::MAX_COMMANDS {
                return Err(invalid("命令太多了", "Too many commands"));
            }
            let id = format!("cmd_{}", uuid::Uuid::new_v4().simple());
            store::insert_command(&conn, &id, bot_id, &command, 1, store::now_ms())?;
            id
        }
    };
    store::command(&conn, &id)?.ok_or_else(not_found)
}

pub fn delete(ctx: &Ctx, id: &str, revision: i64) -> Result<(), BridgeError> {
    super::check_id(id)?;
    let conn = ctx.conn()?;
    if !store::delete_command(&conn, id, revision)? {
        return Err(if store::command(&conn, id)?.is_some() { conflict() } else { not_found() });
    }
    Ok(())
}

// --- reading a message ---------------------------------------------------------------------------

/// What Penguin reads of `im.message.receive_v1`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inbound {
    pub message_id: String,
    pub chat_id: String,
    pub chat_type: String,
    pub sender: String,
    pub sender_type: String,
    pub message_type: String,
    pub text: Option<String>,
    /// `(key, open_id)`: `@_user_1` and who it is.
    pub mentions: Vec<(String, String)>,
    pub in_thread: bool,
}

pub fn inbound_of(event: &Value) -> Option<Inbound> {
    let s = |p: &str| event.pointer(p).and_then(Value::as_str).unwrap_or("").to_owned();
    let message = event.pointer("/event/message")?;
    let content = message.get("content").and_then(Value::as_str).unwrap_or("");
    let text = serde_json::from_str::<Value>(content).ok().and_then(|c| c.get("text").and_then(Value::as_str).map(str::to_owned));
    let mentions = message
        .get("mentions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m.get("key")?.as_str()?.to_owned(), m.pointer("/id/open_id")?.as_str()?.to_owned())))
        .collect();
    Some(Inbound {
        message_id: s("/event/message/message_id"),
        chat_id: s("/event/message/chat_id"),
        chat_type: s("/event/message/chat_type"),
        sender: s("/event/sender/sender_id/open_id"),
        sender_type: s("/event/sender/sender_type"),
        message_type: s("/event/message/message_type"),
        text,
        mentions,
        in_thread: message.get("thread_id").and_then(Value::as_str).is_some_and(|t| !t.is_empty()),
    })
}

/// The words after the @ when this is a group text message from a person that @mentions the bot; None otherwise.
pub fn command_text(m: &Inbound, bot_open_id: &str) -> Option<String> {
    if m.chat_type != "group" || m.message_type != "text" || m.sender_type != "user" || m.message_id.is_empty() || m.chat_id.is_empty() || m.sender.is_empty() || bot_open_id.is_empty() {
        return None;
    }
    let keys: Vec<&str> = m.mentions.iter().filter(|(_, id)| id == bot_open_id).map(|(k, _)| k.as_str()).collect();
    if keys.is_empty() {
        return None;
    }
    let mut text = m.text.clone()?;
    for key in keys {
        text = text.replace(key, " ");
    }
    Some(text.split(|c: char| c.is_whitespace() || c == '\u{3000}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "))
}

static PARAM_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._/:@+-]{1,200}$").expect("PARAM_VALUE"));

/// What the text asks for.
#[derive(Debug, PartialEq)]
pub enum Parsed {
    /// A command with its job / app and build parameters.
    Run { command: CommandDetail, target: Option<String>, params: BTreeMap<String, String> },
    /// The trigger of a command, but not the way it is used (`why`).
    Usage { command: CommandDetail, why: String },
    /// No enabled command starts with this word.
    Unknown { word: String },
}

/// The strict grammar: `<trigger>`, then the job / app (when the command has more than one), then `NAME=value`
/// parameters it allows. Anything else is a usage error: nothing runs on a guess.
pub fn parse(text: &str, commands: &[CommandDetail]) -> Parsed {
    let words: Vec<&str> = text.split(' ').filter(|w| !w.is_empty()).collect();
    let first = words.first().copied().unwrap_or("");
    let Some(command) = commands.iter().find(|c| c.command.enabled && c.command.trigger.to_lowercase() == first.to_lowercase()).cloned() else {
        return Parsed::Unknown { word: first.chars().take(40).collect() };
    };
    let usage = |why: String| Parsed::Usage { command: command.clone(), why };
    let mut rest = &words[1..];
    let mut target = None;
    if command.command.op.arg().is_some() {
        let choices = command.choices();
        match rest.first() {
            Some(word) if !word.contains('=') => {
                let Some(found) = choices.iter().find(|c| c.as_str() == *word) else {
                    return usage(format!("「{word}」不在这个命令能用的范围里（能用：{}）", choices.join("、")));
                };
                target = Some(found.clone());
                rest = &rest[1..];
            }
            _ if choices.len() == 1 => target = choices.first().cloned(),
            _ => return usage(format!("要说是哪一个（能用：{}）", choices.join("、"))),
        }
    }
    let mut params = BTreeMap::new();
    for word in rest {
        let allowed = command.command.op == Op::JenkinsBuild && !command.command.params.is_empty();
        let Some((name, value)) = word.split_once('=').filter(|_| allowed) else {
            return usage(format!("多了「{word}」"));
        };
        if !command.command.params.iter().any(|p| p == name) {
            return usage(format!("不能设参数 {name}（能设：{}）", command.command.params.join("、")));
        }
        if !PARAM_VALUE.is_match(value) || params.insert(name.to_owned(), value.to_owned()).is_some() {
            return usage(format!("参数 {name} 的值不对，或者写了两次"));
        }
    }
    Parsed::Run { command, target, params }
}

// --- running -------------------------------------------------------------------------------------

/// Where chat commands run: the app's operations (`AppRunner`), or a fake in tests.
#[async_trait]
pub trait Runner: Send + Sync {
    /// The SASE gate, asked right before a confirmed command runs. A card click is answered on the Lark connection
    /// within 3 s (ws.rs), so this answers at once and never waits.
    fn gate_open(&self) -> bool;
    /// The SASE gate for an @ read, which runs on its own task: while the gate is still checking (launch, wake), it
    /// waits for the gate's decision (at most 15 s) instead of refusing.
    async fn gate_wait(&self) -> bool {
        self.gate_open()
    }
    /// One operation through `ops::tools::run_for_lark`; `actor` names the Lark people in the audit.
    async fn run(&self, ctx: &Ctx, tool: &'static str, args: Value, actor: &str) -> Result<Value, BridgeError>;
    /// The page of what `tool` touched (Jenkins job, Argo CD app), for the card's button.
    fn link(&self, tool: &str, args: &Value) -> Option<String>;
}

pub struct AppRunner;

#[async_trait]
impl Runner for AppRunner {
    fn gate_open(&self) -> bool {
        crate::sase_gate::is_open()
    }
    async fn gate_wait(&self) -> bool {
        crate::sase_gate::ensure_open().await.is_ok()
    }
    async fn run(&self, ctx: &Ctx, tool: &'static str, args: Value, actor: &str) -> Result<Value, BridgeError> {
        crate::ops::tools::run_for_lark(tool, args, &crate::ops::AppPlaces, actor, &|| ctx.conn()).await
    }
    fn link(&self, tool: &str, args: &Value) -> Option<String> {
        use crate::ops::Places;
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let base = if tool.starts_with("jenkins_") {
            let base = url::Url::parse(&crate::ops::AppPlaces.jenkins_address()?).ok()?;
            let segments = crate::ops::jenkins::job_segments(&s("job")).ok()?;
            crate::ops::http::join(&base, &segments.iter().map(String::as_str).collect::<Vec<_>>())
        } else if tool.starts_with("argocd_") {
            let base = url::Url::parse(&crate::ops::AppPlaces.address(&s("site"), &s("env"), crate::sites::Endpoint::ArgoCd)?).ok()?;
            crate::ops::http::join(&base, &["applications", &s("app")])
        } else {
            return None;
        };
        Some(base.to_string())
    }
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Ran {
    Done(Value),
    Failed(BridgeError),
    /// A write sent without an answer: maybe done. Never run again by Penguin.
    Unknown(BridgeError),
}

fn unknown_result(what: &str) -> BridgeError {
    BridgeError::new(
        "UNKNOWN_RESULT",
        format!("结果未知：请求已经发给 {what}，但没等到回答，不知道做了没有。Penguin 不会自动重做，请去 {what} 看一眼"),
        format!("Result unknown: the request went to {what} but no answer came, so it may or may not have happened. Penguin does not redo it; check {what}"),
        false,
    )
}

/// The operation and its arguments for a run of `c` on `target`.
fn call_of(c: &Command, target: Option<&str>, params: &BTreeMap<String, String>, now_ms: i64) -> (&'static str, Value) {
    let t = target.unwrap_or("");
    match c.op {
        Op::JenkinsStatus => ("jenkins_builds", json!({ "job": t, "limit": 5 })),
        Op::JenkinsBuild => ("jenkins_trigger", json!({ "job": t, "parameters": params })),
        Op::ArgocdStatus | Op::ArgocdRestart => ("argocd_app", json!({ "site": c.site, "env": c.env, "app": t })),
        Op::ArgocdSync => ("argocd_sync", json!({ "site": c.site, "env": c.env, "app": t })),
        Op::GrafanaAlerts => ("grafana_alert_summary", json!({ "new_within_hours": c.hours })),
        Op::SlsErrors => {
            let to = now_ms / 1000;
            let mut args = json!({ "logstore": c.logstore, "from": to - i64::from(c.minutes.unwrap_or(60)) * 60, "to": to });
            if let Some(p) = &c.project {
                args["project"] = json!(p);
            }
            if let Some(s) = &c.service {
                args["filter"] = json!(s);
            }
            ("sls_error_summary", args)
        }
        Op::Help => ("", Value::Null),
    }
}

fn system_of(op: Op) -> &'static str {
    match op {
        Op::JenkinsStatus | Op::JenkinsBuild => "Jenkins",
        Op::ArgocdStatus | Op::ArgocdSync | Op::ArgocdRestart => "Argo CD",
        Op::GrafanaAlerts => "Grafana",
        Op::SlsErrors => "SLS",
        Op::Help => "Penguin",
    }
}

async fn one(ctx: &Ctx, runner: &dyn Runner, op: Op, tool: &'static str, args: Value, actor: &str) -> Ran {
    match tokio::time::timeout(ctx.run_timeout, runner.run(ctx, tool, args, actor)).await {
        Ok(Ok(value)) => Ran::Done(value),
        // A write that went out and timed out, or whose connection dropped: it may have happened.
        Ok(Err(e)) if op.writes() && matches!(e.code.as_str(), "UNREACHABLE" | "UNKNOWN_RESULT" | "TIMEOUT") => Ran::Unknown(unknown_result(system_of(op))),
        Ok(Err(e)) => Ran::Failed(e),
        Err(_) if op.writes() => Ran::Unknown(unknown_result(system_of(op))),
        Err(_) => Ran::Failed(BridgeError::timeout(ctx.run_timeout.as_secs())),
    }
}

/// Runs the command once. A restart reads the app, then restarts each of its Deployments / StatefulSets.
async fn execute(ctx: &Ctx, runner: &dyn Runner, c: &Command, target: Option<&str>, params: &BTreeMap<String, String>, actor: &str) -> Ran {
    let (tool, args) = call_of(c, target, params, store::now_ms());
    let first = one(ctx, runner, c.op, tool, args.clone(), actor).await;
    if c.op != Op::ArgocdRestart {
        return first;
    }
    let Ran::Done(app) = first else {
        // Only the read went out: nothing was restarted.
        return match first {
            Ran::Unknown(e) | Ran::Failed(e) => Ran::Failed(e),
            done => done,
        };
    };
    let workloads: Vec<(String, String, String)> = app
        .get("resources")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|r| matches!(r.get("kind").and_then(Value::as_str), Some("Deployment" | "StatefulSet")))
        .filter_map(|r| Some((r.get("kind")?.as_str()?.to_owned(), r.get("name")?.as_str()?.to_owned(), r.get("namespace").and_then(Value::as_str).unwrap_or("").to_owned())))
        .take(10)
        .collect();
    if workloads.is_empty() {
        return Ran::Failed(invalid("这个应用里没有可以重启的部署（Deployment / StatefulSet）", "This app has no Deployment or StatefulSet to restart"));
    }
    let mut done = Vec::new();
    for (kind, name, namespace) in &workloads {
        let args = json!({ "site": c.site, "env": c.env, "app": target, "group": "apps", "kind": kind, "version": "v1", "resource": name, "namespace": namespace });
        match one(ctx, runner, c.op, "argocd_restart", args, actor).await {
            Ran::Done(_) => done.push(name.clone()),
            Ran::Failed(e) if done.is_empty() => return Ran::Failed(e),
            Ran::Failed(e) => return Ran::Failed(BridgeError::new(&e.code, format!("已重启 {}，之后的没有重启：{}", done.join("、"), e.message_zh), format!("Restarted {}; the rest were not: {}", done.join(", "), e.message_en), false)),
            unknown @ Ran::Unknown(_) => return unknown,
        }
    }
    Ran::Done(json!({ "restarted": done }))
}

// --- cards -------------------------------------------------------------------------------------

fn at(open_id: &str) -> String {
    format!("<at id={open_id}></at>")
}

fn local_hm(at_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at_ms).map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string()).unwrap_or_default()
}

/// A Lark card Penguin may change later (`update_multi`: everyone in the chat sees the change).
pub fn raw_card(title: &str, color: &str, body: &str, buttons: Vec<Value>, note: Option<&str>) -> Value {
    let mut elements = vec![json!({ "tag": "div", "text": { "tag": "lark_md", "content": body } })];
    if !buttons.is_empty() {
        elements.push(json!({ "tag": "action", "actions": buttons }));
    }
    if let Some(note) = note {
        elements.push(json!({ "tag": "note", "elements": [{ "tag": "plain_text", "content": note }] }));
    }
    json!({
        "config": { "wide_screen_mode": true, "update_multi": true },
        "header": { "template": color, "title": { "tag": "plain_text", "content": title } },
        "elements": elements,
    })
}

pub fn link_button(text: &str, url: &str) -> Value {
    json!({ "tag": "button", "text": { "tag": "plain_text", "content": text }, "type": "default", "url": url })
}

/// A button whose click comes back over the long connection as `card.action.trigger`, carrying `value`.
pub fn action_button(text: &str, kind: &str, value: Value) -> Value {
    json!({ "tag": "button", "text": { "tag": "plain_text", "content": text }, "type": kind, "value": value })
}

fn help_card(commands: &[CommandDetail], chat_id: &str, lead: Option<&str>) -> Value {
    let lines: Vec<String> = commands
        .iter()
        .filter(|c| c.command.enabled && c.in_chat(chat_id))
        .map(|c| format!("**{}**　{}{}", c.usage(), c.command.op.words(), if c.command.people.is_empty() { "" } else { "（只限指定的人）" }))
        .collect();
    let mut body = lead.map(|l| format!("{l}\n\n")).unwrap_or_default();
    body.push_str(&if lines.is_empty() { "这个群现在没有能用的命令。".to_owned() } else { lines.join("\n") });
    raw_card("这个群能用的命令", "blue", &body, Vec::new(), Some("在群里 @ 我，再打命令"))
}

fn refusal_card(title: &str, why: &str) -> Value {
    raw_card(title, "grey", why, Vec::new(), None)
}

fn place(c: &Command) -> String {
    format!("{} · {}", c.site.as_deref().unwrap_or(""), c.env.as_deref().unwrap_or(""))
}

fn what_lines(c: &Command, target: Option<&str>, params: &BTreeMap<String, String>) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(t) = target {
        lines.push(format!("**{}**　{t}", if c.op.jobs() { "任务" } else { "应用" }));
    }
    if c.op.argo() {
        lines.push(format!("**地方**　{}", place(c)));
    }
    if !params.is_empty() {
        lines.push(format!("**参数**　{}", params.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ")));
    }
    lines
}

fn confirm_title(op: Op) -> &'static str {
    match op {
        Op::JenkinsBuild => "要触发构建吗？",
        Op::ArgocdSync => "要同步这个应用吗？",
        _ => "要重启这个应用吗？",
    }
}

fn confirm_card(c: &CommandDetail, confirm: &Confirm, target: Option<&str>, params: &BTreeMap<String, String>) -> Value {
    let mut lines = what_lines(&c.command, target, params);
    lines.push(format!("**谁要的**　{}", at(&confirm.requester)));
    lines.push(format!("**有效到**　{}（5 分钟）", local_hm(confirm.expires_at)));
    let value = |a: &str| json!({ "penguin": "cmd", "c": confirm.id, "a": a });
    let who = if c.command.people.is_empty() { "只有要的人能点" } else { "要的人或命令里指定的人能点" };
    raw_card(confirm_title(c.command.op), "orange", &lines.join("\n"), vec![action_button("确认", "primary", value("confirm")), action_button("取消", "default", value("cancel"))], Some(&format!("{who}；只能点一次，过期作废")))
}

/// The result of a read, in a few lines.
fn read_body(op: Op, value: &Value) -> String {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    match op {
        Op::JenkinsStatus => {
            let builds: Vec<String> = value
                .get("builds")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(5)
                .map(|b| {
                    let result = if b.get("building").and_then(Value::as_bool).unwrap_or(false) { "构建中".to_owned() } else { build_word(&s(b, "result")) };
                    format!("#{} {result} · {}", b.get("number").and_then(Value::as_u64).unwrap_or(0), local_hm(b.get("timestamp").and_then(Value::as_i64).unwrap_or(0)))
                })
                .collect();
            if builds.is_empty() { "还没有构建。".into() } else { builds.join("\n") }
        }
        Op::ArgocdStatus => {
            let problems = value.get("resources").and_then(Value::as_array).map_or(0, |r| r.iter().filter(|r| !matches!(r.get("health").and_then(Value::as_str), Some("Healthy" | "") | None)).count());
            format!("**健康**　{}\n**同步**　{}\n**版本**　{}\n**有问题的资源**　{problems} 个", s(value, "health"), s(value, "sync"), s(value, "revision"))
        }
        Op::GrafanaAlerts => {
            let groups: Vec<&Value> = value.get("groups").and_then(Value::as_array).into_iter().flatten().collect();
            let new: Vec<&&Value> = groups.iter().filter(|g| g.get("new").and_then(Value::as_bool).unwrap_or(false)).collect();
            if new.is_empty() {
                format!("没有新问题。现在一共 {} 组告警在响。", groups.len())
            } else {
                let lines: Vec<String> = new.iter().take(8).map(|g| format!("• {} · {}", s(g, "severity"), s(g, "name"))).collect();
                format!("有 {} 组新问题：\n{}", new.len(), lines.join("\n"))
            }
        }
        Op::SlsErrors => {
            let total = value.get("total").and_then(Value::as_u64).unwrap_or(0);
            let patterns: Vec<String> = value
                .get("top_patterns")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(3)
                .map(|p| format!("• {} 次 · {}", p.get("count").and_then(Value::as_u64).unwrap_or(0), s(p, "pattern").chars().take(120).collect::<String>()))
                .collect();
            if total == 0 { "这段时间没有错误。".into() } else { format!("一共 {total} 条错误。最多的：\n{}", patterns.join("\n")) }
        }
        _ => String::new(),
    }
}

fn build_word(result: &str) -> String {
    match result {
        "SUCCESS" => "成功".into(),
        "FAILURE" => "失败".into(),
        "UNSTABLE" => "不稳定".into(),
        "ABORTED" => "已中止".into(),
        other => other.to_owned(),
    }
}

fn done_title(op: Op, value: &Value, target: Option<&str>) -> String {
    let t = target.unwrap_or("");
    match op {
        Op::JenkinsBuild => match value.get("queueId").and_then(Value::as_u64) {
            Some(q) => format!("构建已排队 · {t}（队列 #{q}）"),
            None => format!("构建已排队 · {t}"),
        },
        Op::ArgocdSync => format!("已开始同步 · {t}"),
        Op::ArgocdRestart => format!("已重启 · {t}（{} 个部署）", value.get("restarted").and_then(Value::as_array).map_or(0, Vec::len)),
        Op::JenkinsStatus => format!("构建状态 · {t}"),
        Op::ArgocdStatus => format!("应用状态 · {t}"),
        Op::GrafanaAlerts => "Grafana 现在".into(),
        Op::SlsErrors => "SLS 错误汇总".into(),
        Op::Help => String::new(),
    }
}

fn open_button(op: Op, link: Option<String>) -> Vec<Value> {
    // No penguin:// link is registered by the app, so a card has only the system's own page.
    link.map(|url| vec![link_button(if op.jobs() { "在 Jenkins 打开" } else { "在 Argo CD 打开" }, &url)]).unwrap_or_default()
}

/// A run's card: a read's answer, or what a 确认 card becomes.
fn result_card(c: &Command, target: Option<&str>, params: &BTreeMap<String, String>, ran: &Ran, confirmer: Option<(&str, i64)>, link: Option<String>) -> Value {
    let mut lines = if c.op.writes() { what_lines(c, target, params) } else { Vec::new() };
    if let Some((who, when)) = confirmer {
        lines.push(format!("**确认人**　{} {}", at(who), local_hm(when)));
    }
    let (title, color, body, note) = match ran {
        Ran::Done(value) => {
            if !c.op.writes() {
                lines.push(read_body(c.op, value));
            }
            (done_title(c.op, value, target), "green", lines, None)
        }
        Ran::Failed(e) => {
            lines.push(e.message_zh.clone());
            (format!("没有成功 · {}", target.unwrap_or(c.trigger.as_str())), "red", lines, None)
        }
        Ran::Unknown(e) => {
            lines.push(e.message_zh.clone());
            (format!("结果未知 · {}", target.unwrap_or(c.trigger.as_str())), "orange", lines, Some("不会自动重做"))
        }
    };
    raw_card(&title, color, &body.join("\n"), open_button(c.op, link), note)
}

fn closed_card(c: &Command, target: Option<&str>, params: &BTreeMap<String, String>, title: &str, line: String) -> Value {
    let mut lines = what_lines(c, target, params);
    lines.push(line);
    raw_card(title, "grey", &lines.join("\n"), Vec::new(), None)
}

// --- Lark calls ----------------------------------------------------------------------------------

/// Replies to `message_id` with `card` (in its thread when it is in one). `uuid`: Lark sends one reply per key.
async fn reply(ctx: &Ctx, bot: &BotDetail, m: &Inbound, card: &Value) -> lark::Outcome {
    let Config::App { platform, .. } = &bot.config else { return lark::Outcome::Failed(super::not_app()) };
    if let Err(e) = super::take_send(&bot.id) {
        return lark::Outcome::Failed(e);
    }
    let token = match super::tenant_token(ctx, bot).await {
        Ok(token) => token,
        Err(e) => return lark::Outcome::Failed(e),
    };
    let url = format!("{}/open-apis/im/v1/messages/{}/reply", ctx.api(*platform), m.message_id);
    let uuid: String = format!("pg{}", m.message_id).chars().take(50).collect();
    let body = json!({ "msg_type": "interactive", "content": card.to_string(), "reply_in_thread": m.in_thread, "uuid": uuid });
    lark::post(&url, Some(&token), &body, ctx.send_timeout).await
}

/// Changes a card Penguin sent.
pub async fn patch_card(ctx: &Ctx, bot: &BotDetail, message_id: &str, card: &Value) -> lark::Outcome {
    let Config::App { platform, .. } = &bot.config else { return lark::Outcome::Failed(super::not_app()) };
    if super::check_receiver(message_id).is_err() {
        return lark::Outcome::Failed(BridgeError::invalid("message id"));
    }
    let token = match super::tenant_token(ctx, bot).await {
        Ok(token) => token,
        Err(e) => return lark::Outcome::Failed(e),
    };
    let url = format!("{}/open-apis/im/v1/messages/{message_id}", ctx.api(*platform));
    lark::patch(&url, &token, &json!({ "content": card.to_string() }), ctx.send_timeout).await
}

fn reply_step(outcome: &lark::Outcome) -> (Step, Option<BridgeError>) {
    match outcome {
        lark::Outcome::Sent(_) => (Step::now("replied"), None),
        lark::Outcome::Failed(e) | lark::Outcome::Unknown(e) => (Step::noted("reply_failed", e.message_zh.clone()), Some(e.clone())),
    }
}

// --- the pipeline --------------------------------------------------------------------------------

fn actor(bot: &BotDetail, requester: &str, confirmer: Option<&str>) -> String {
    match confirmer {
        Some(c) if c != requester => format!("Lark · {} · {requester}（确认：{c}）", bot.name),
        _ => format!("Lark · {} · {requester}", bot.name),
    }
}

fn record_in(ctx: &Ctx, conn: &rusqlite::Connection, bot: &BotDetail, m: &Inbound, text: &str) -> Result<i64, BridgeError> {
    let entry = HistoryEntry {
        bot_id: bot.id.clone(),
        at: store::now_ms(),
        direction: "in".into(),
        destination: format!("chat:{}", m.chat_id),
        summary: text.chars().take(200).collect(),
        status: "running".into(),
        message_id: Some(m.message_id.clone()),
        actor: Some(m.sender.clone()),
        steps: vec![Step::by("received", &m.sender)],
        source: Some("command".into()),
        ..HistoryEntry::default()
    };
    store::record(conn, &entry, ctx.keep_history)
}

/// Replies with `card` and closes the line with `status` and its step(s).
#[allow(clippy::too_many_arguments)]
async fn answer(ctx: &Ctx, bot: &BotDetail, m: &Inbound, line: i64, card: &Value, status: &str, step: Option<Step>, error: Option<&BridgeError>) -> Result<(), BridgeError> {
    if let Some(step) = step {
        store::history_step(&ctx.conn()?, line, status, step, error)?;
    }
    let outcome = reply(ctx, bot, m, card).await;
    let (step, reply_error) = reply_step(&outcome);
    store::history_step(&ctx.conn()?, line, status, step, reply_error.as_ref().or(error))?;
    Ok(())
}

/// One `im.message.receive_v1` for `bot` (whose own open_id is `bot_open_id`). Anything that is not a person's group
/// text @mentioning the bot, or a message already handled, is dropped without a trace.
pub async fn handle_message(ctx: &Ctx, bot: &BotDetail, bot_open_id: &str, runner: &dyn Runner, event: &Value) -> Result<(), BridgeError> {
    let Some(m) = inbound_of(event) else { return Ok(()) };
    let Some(text) = command_text(&m, bot_open_id) else { return Ok(()) };
    if super::check_receiver(&m.message_id).is_err() || super::check_receiver(&m.chat_id).is_err() || super::check_receiver(&m.sender).is_err() {
        return Ok(());
    }
    let (line, commands) = {
        let conn = ctx.conn()?;
        if !store::first_seen(&conn, &bot.id, &m.message_id)? {
            return Ok(());
        }
        sweep_expired(&conn)?;
        (record_in(ctx, &conn, bot, &m, &text)?, store::commands(&conn, Some(&bot.id))?)
    };
    let (command, target, params) = match parse(&text, &commands) {
        Parsed::Unknown { word } => {
            let lead = if word.is_empty() { "要我做什么？".to_owned() } else { format!("没有「{word}」这个命令。") };
            let card = help_card(&commands, &m.chat_id, Some(&lead));
            return answer(ctx, bot, &m, line, &card, "refused", Some(Step::noted("refused", "没有这个命令")), None).await;
        }
        Parsed::Usage { command, why } => {
            if !command.in_chat(&m.chat_id) || !command.lets(&m.sender) {
                return refuse(ctx, bot, &m, line, &command).await;
            }
            let card = refusal_card(&format!("没听懂 · {}", command.command.trigger), &format!("{why}\n\n这样打：**{}**", command.usage()));
            return answer(ctx, bot, &m, line, &card, "refused", Some(Step::noted("refused", why)), None).await;
        }
        Parsed::Run { command, target, params } => (command, target, params),
    };
    if !command.in_chat(&m.chat_id) || !command.lets(&m.sender) {
        return refuse(ctx, bot, &m, line, &command).await;
    }
    let c = &command.command;
    if c.op == Op::Help {
        return answer(ctx, bot, &m, line, &help_card(&commands, &m.chat_id, None), "done", None, None).await;
    }
    if c.op.writes() {
        return ask(ctx, bot, &m, line, &command, target, params).await;
    }
    if !runner.gate_wait().await {
        let e = BridgeError::gate_blocked();
        let card = result_card(c, target.as_deref(), &params, &Ran::Failed(e.clone()), None, None);
        return answer(ctx, bot, &m, line, &card, "failed", Some(Step::noted("failed", e.message_zh.clone())), Some(&e)).await;
    }
    let ran = execute(ctx, runner, c, target.as_deref(), &params, &actor(bot, &m.sender, None)).await;
    let (tool, args) = call_of(c, target.as_deref(), &params, store::now_ms());
    let card = result_card(c, target.as_deref(), &params, &ran, None, runner.link(tool, &args));
    let (status, step, error) = ran_step(&ran);
    answer(ctx, bot, &m, line, &card, status, Some(step), error.as_ref()).await
}

fn ran_step(ran: &Ran) -> (&'static str, Step, Option<BridgeError>) {
    match ran {
        Ran::Done(_) => ("done", Step::now("executed"), None),
        Ran::Failed(e) => ("failed", Step::noted("failed", e.message_zh.clone()), Some(e.clone())),
        Ran::Unknown(e) => ("unknown", Step::noted("unknown", e.message_zh.clone()), Some(e.clone())),
    }
}

async fn refuse(ctx: &Ctx, bot: &BotDetail, m: &Inbound, line: i64, command: &CommandDetail) -> Result<(), BridgeError> {
    let (why, note) = if !command.in_chat(&m.chat_id) { ("这个群不能用这个命令。", "这个群不在名单里") } else { ("你不在这个命令的名单里。", "不在名单里") };
    let card = refusal_card(&format!("不能用「{}」", command.command.trigger), why);
    answer(ctx, bot, m, line, &card, "refused", Some(Step::noted("refused", note)), None).await
}

/// A write: the 确认 card. It runs only when the requester (or the command's people) presses 确认 in time.
async fn ask(ctx: &Ctx, bot: &BotDetail, m: &Inbound, line: i64, command: &CommandDetail, target: Option<String>, params: BTreeMap<String, String>) -> Result<(), BridgeError> {
    let now = store::now_ms();
    let confirm = Confirm {
        id: uuid::Uuid::new_v4().simple().to_string(),
        bot_id: bot.id.clone(),
        command_id: command.id.clone(),
        command_rev: command.revision,
        chat_id: m.chat_id.clone(),
        requester: m.sender.clone(),
        args: json!({ "target": target, "params": params }),
        history_id: line,
        card_message_id: None,
        created_at: now,
        expires_at: now + CONFIRM_FOR_MS,
        state: "pending".into(),
        confirmer: None,
    };
    store::insert_confirm(&ctx.conn()?, &confirm)?;
    store::history_step(&ctx.conn()?, line, "waiting", Step::now("confirm_asked"), None)?;
    let outcome = reply(ctx, bot, m, &confirm_card(command, &confirm, target.as_deref(), &params)).await;
    let conn = ctx.conn()?;
    match &outcome {
        lark::Outcome::Sent(Some(id)) => store::set_confirm_card(&conn, &confirm.id, id)?,
        lark::Outcome::Sent(None) => {}
        // Nobody saw a card to press: it is closed.
        lark::Outcome::Failed(_) | lark::Outcome::Unknown(_) => {
            store::move_confirm(&conn, &confirm.id, "pending", "failed", None)?;
        }
    }
    let (step, error) = reply_step(&outcome);
    let status = if error.is_some() { "failed" } else { "waiting" };
    store::history_step(&conn, line, status, step, error.as_ref())
}

/// Every 确认 past its 5 minutes: expired, and its line says so.
pub fn sweep_expired(conn: &rusqlite::Connection) -> Result<(), BridgeError> {
    for id in store::expired_confirms(conn, store::now_ms())? {
        if store::move_confirm(conn, &id, "pending", "expired", None)? {
            if let Some(c) = store::confirm(conn, &id)? {
                store::history_step(conn, c.history_id, "expired", Step::now("expired"), None)?;
            }
        }
    }
    Ok(())
}

/// What a card click answers right away (toast and card), and what runs after (the command, then the card's update).
pub struct Handled {
    pub answer: Option<Value>,
    pub then: Option<BoxFuture<'static, ()>>,
}

impl Handled {
    pub fn toast(kind: &str, text: &str) -> Handled {
        Handled { answer: Some(json!({ "toast": { "type": kind, "content": text } })), then: None }
    }
    pub fn card(kind: &str, text: &str, card: Value) -> Handled {
        Handled { answer: Some(json!({ "toast": { "type": kind, "content": text }, "card": { "type": "raw", "data": card } })), then: None }
    }
}

/// A button's value: an object (or, from older clients, its JSON text).
fn action_value(event: &Value) -> Value {
    match event.pointer("/event/action/value") {
        Some(Value::String(text)) => serde_json::from_str(text).unwrap_or(Value::Null),
        Some(v) => v.clone(),
        None => Value::Null,
    }
}

/// One `card.action.trigger` for `bot`. A click meant for another app, or on a card Penguin did not send, does nothing.
pub async fn handle_card(ctx: Arc<Ctx>, bot: &BotDetail, runner: Arc<dyn Runner>, event: &Value) -> Result<Handled, BridgeError> {
    let Config::App { app_id, .. } = &bot.config else { return Ok(Handled { answer: None, then: None }) };
    if event.pointer("/header/app_id").and_then(Value::as_str) != Some(app_id.as_str()) {
        return Ok(Handled { answer: None, then: None });
    }
    let value = action_value(event);
    let operator = event.pointer("/event/operator/open_id").and_then(Value::as_str).unwrap_or("").to_owned();
    let chat_id = event.pointer("/event/context/open_chat_id").and_then(Value::as_str).unwrap_or("").to_owned();
    let card_message = event.pointer("/event/context/open_message_id").and_then(Value::as_str).unwrap_or("").to_owned();
    if operator.is_empty() || super::check_receiver(&operator).is_err() {
        return Ok(Handled::toast("error", "认不出是谁点的"));
    }
    match value.get("penguin").and_then(Value::as_str) {
        Some("cmd") => {}
        Some("push") => return crate::ops::grafana::push::on_button(&ctx, bot, &value, &operator, &chat_id),
        _ => return Ok(Handled { answer: None, then: None }),
    }
    let id = value.get("c").and_then(Value::as_str).unwrap_or("");
    let action = value.get("a").and_then(Value::as_str).unwrap_or("");
    let conn = ctx.conn()?;
    sweep_expired(&conn)?;
    let Some(confirm) = store::confirm(&conn, id)?.filter(|c| c.bot_id == bot.id && c.chat_id == chat_id) else {
        return Ok(Handled::toast("error", "这张卡片已经没用了"));
    };
    if confirm.card_message_id.as_deref().is_some_and(|m| m != card_message) {
        return Ok(Handled::toast("error", "这张卡片已经没用了"));
    }
    let command = store::command(&conn, &confirm.command_id)?;
    let target = confirm.args.get("target").and_then(Value::as_str).map(str::to_owned);
    let params: BTreeMap<String, String> = serde_json::from_value(confirm.args.get("params").cloned().unwrap_or(Value::Null)).unwrap_or_default();
    let Some(command) = command else {
        store::move_confirm(&conn, &confirm.id, "pending", "refused", None)?;
        store::history_step(&conn, confirm.history_id, "refused", Step::noted("refused", "命令已经删了"), None)?;
        return Ok(Handled::card("warning", "命令已经删了", refusal_card("没有执行", "这条命令已经被删掉了。")));
    };
    let c = &command.command;
    match confirm.state.as_str() {
        "pending" => {}
        "expired" => return Ok(Handled::card("warning", "已经过期了", closed_card(c, target.as_deref(), &params, "已过期，没有执行", "过了 5 分钟没人确认。".into()))),
        _ => return Ok(Handled::toast("info", "已经处理过了")),
    }
    if !command.may_confirm(&operator, &confirm.requester) {
        store::history_step(&conn, confirm.history_id, "waiting", Step::by("confirm_refused", &operator), None)?;
        return Ok(Handled::toast("error", "只有要的人（或命令里指定的人）能点"));
    }
    if action == "cancel" {
        if !store::move_confirm(&conn, &confirm.id, "pending", "cancelled", Some(&operator))? {
            return Ok(Handled::toast("info", "已经处理过了"));
        }
        store::history_step(&conn, confirm.history_id, "cancelled", Step::by("cancelled", &operator), None)?;
        return Ok(Handled::card("info", "已取消", closed_card(c, target.as_deref(), &params, "已取消", format!("{} 取消了，没有执行。", at(&operator)))));
    }
    if action != "confirm" {
        return Ok(Handled { answer: None, then: None });
    }
    // One use: whoever moves it out of `pending` first runs it; every later click finds it taken.
    if !store::move_confirm(&conn, &confirm.id, "pending", "running", Some(&operator))? {
        return Ok(Handled::toast("info", "已经处理过了"));
    }
    store::history_step(&conn, confirm.history_id, "running", Step::by("confirmed", &operator), None)?;
    // Checked again now: the command as it was asked for, its chat and people, listening, the gate.
    let bot_now = store::get(&conn, &bot.id)?;
    let listening = matches!(bot_now.as_ref().map(|b| &b.config), Some(Config::App { listen: true, .. }));
    let why = if command.revision != confirm.command_rev {
        Some("命令刚被改过，请重新 @ 一次")
    } else if !c.enabled {
        Some("命令已经关掉了")
    } else if !command.in_chat(&confirm.chat_id) || !command.lets(&confirm.requester) || !command.may_confirm(&operator, &confirm.requester) {
        Some("已经不在名单里了")
    } else if !listening {
        Some("Penguin 已经不听 @ 了")
    } else if !runner.gate_open() {
        Some("SASE 没连上")
    } else {
        None
    };
    if let Some(why) = why {
        store::move_confirm(&conn, &confirm.id, "running", "refused", None)?;
        store::history_step(&conn, confirm.history_id, "refused", Step::noted("refused", why), None)?;
        return Ok(Handled::card("warning", why, closed_card(c, target.as_deref(), &params, "没有执行", why.to_owned())));
    }
    let now = store::now_ms();
    let mut running = what_lines(c, target.as_deref(), &params);
    running.push(format!("**确认人**　{} {}", at(&operator), local_hm(now)));
    let answer = Handled::card("info", "正在执行…", raw_card("正在执行…", "blue", &running.join("\n"), Vec::new(), None)).answer;
    let bot = bot.clone();
    let then = Box::pin(async move {
        let c = &command.command;
        let actor = actor(&bot, &confirm.requester, Some(&operator));
        let ran = execute(&ctx, runner.as_ref(), c, target.as_deref(), &params, &actor).await;
        let (tool, args) = call_of(c, target.as_deref(), &params, now);
        let card = result_card(c, target.as_deref(), &params, &ran, Some((&operator, now)), runner.link(tool, &args));
        let (status, step, error) = ran_step(&ran);
        let result = async {
            let conn = ctx.conn()?;
            store::move_confirm(&conn, &confirm.id, "running", status, None)?;
            store::history_step(&conn, confirm.history_id, status, step, error.as_ref())?;
            drop(conn);
            let outcome = patch_card(&ctx, &bot, confirm.card_message_id.as_deref().unwrap_or(&card_message), &card).await;
            let (step, reply_error) = reply_step(&outcome);
            store::history_step(&ctx.conn()?, confirm.history_id, status, step, reply_error.as_ref().or(error.as_ref()))
        };
        if let Err(e) = result.await {
            eprintln!("bots: a confirmed command's result could not be recorded: {}", e.code);
        }
    });
    Ok(Handled { answer, then: Some(then) })
}

// --- settings export / import ----------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandOut {
    pub id: String,
    pub bot_id: String,
    pub command: Command,
}

pub fn export(conn: &rusqlite::Connection) -> Result<Vec<CommandOut>, String> {
    Ok(store::commands(conn, None).map_err(|e| e.message_en)?.into_iter().map(|c| CommandOut { id: c.id, bot_id: c.bot_id, command: c.command }).collect())
}

/// Refuses what `import` would. `bots`: the file's bots, when it replaces them (each command's bot must be one).
pub fn check_import(commands: &[CommandOut], bots: Option<&[super::BotOut]>) -> Result<(), String> {
    let mut ids = std::collections::BTreeSet::new();
    for c in commands {
        super::check_id(&c.id).map_err(|_| format!("bots.commands: the id {:?} is not valid", c.id))?;
        if !ids.insert(c.id.as_str()) {
            return Err(format!("bots.commands: two commands have the id {}", c.id));
        }
        checked(&c.command).map_err(|e| format!("bots.commands: {}: {}", c.command.trigger, e.message_en))?;
        if let Some(bots) = bots {
            if !bots.iter().any(|b| b.id == c.bot_id && matches!(b.config, Config::App { .. })) {
                return Err(format!("bots.commands: command {} belongs to bot {}, which the file does not hold as an app bot", c.command.trigger, c.bot_id));
            }
        }
    }
    Ok(())
}

/// Replaces the commands with the file's, every one DISABLED (the owner turns each on after looking at it). Each
/// command's bot must be an app bot here (after the bots' import). Open 确认 cards are closed.
pub fn import(conn: &rusqlite::Connection, commands: &[CommandOut]) -> Result<(), String> {
    check_import(commands, None)?;
    let before: std::collections::HashMap<String, i64> = store::commands(conn, None).map_err(|e| e.message_en)?.into_iter().map(|c| (c.id, c.revision)).collect();
    let apps: std::collections::BTreeSet<String> = store::all(conn).map_err(|e| e.message_en)?.into_iter().filter(|b| matches!(b.config, Config::App { .. })).map(|b| b.id).collect();
    conn.execute("DELETE FROM bot_commands", []).map_err(|e| e.to_string())?;
    conn.execute("UPDATE bot_confirms SET state = 'expired' WHERE state = 'pending'", []).map_err(|e| e.to_string())?;
    let now = store::now_ms();
    for (i, c) in (0..).zip(commands) {
        if !apps.contains(&c.bot_id) {
            return Err(format!("bots.commands: command {} belongs to bot {}, which is not an app bot here", c.command.trigger, c.bot_id));
        }
        let command = Command { enabled: false, ..checked(&c.command).map_err(|e| e.message_en)? };
        store::insert_command(conn, &c.id, &c.bot_id, &command, before.get(&c.id).map_or(1, |r| r + 1), now + i).map_err(|e| e.message_en)?;
    }
    Ok(())
}

/// Commands whose bot is gone (or is no longer an app bot) go too.
pub fn drop_orphans(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute("DELETE FROM bot_commands WHERE bot_id NOT IN (SELECT id FROM bots WHERE kind = 'app')", []).map_err(|e| e.to_string())?;
    Ok(())
}

/// What the confirm stored for a pending line (tests).
#[cfg(test)]
pub fn pending_for(conn: &rusqlite::Connection, history_id: i64) -> Option<Confirm> {
    let id: String = conn.query_row("SELECT id FROM bot_confirms WHERE history_id = ?1", [history_id], |r| r.get(0)).ok()?;
    store::confirm(conn, &id).ok()?
}
