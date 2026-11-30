//! 命令 and 听 @ 命令 against a mock Lark (`ops::http::mock`), a fake runner (no Jenkins / Argo CD / Grafana / SLS)
//! and a fake long connection that feeds parsed events: never the network, never ~/.penguin. Mention parsing and the
//! strict grammar, allow-lists, once-only handling across redelivery and restart, reads, the 确认 flow (requester
//! only, once, expiry, cancel, rechecks right before running, unknown results), production refused, help, the listen
//! lock and gaps, the owner-only commands, export / import, and the wire frames.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::chat::{self, ChatRef, Command, Op, Parsed, Person, Runner};
use super::listen::{self, Connector};
use super::*;
use crate::ai_bridge::{CallContext, CALL};
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const APP_ID: &str = "cli_FIXTUREa1b2";
const SECRET: &str = "app-secret-FIXTURE-0123456789";
const BOT_OPEN_ID: &str = "ou_bot";

fn lark(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    match (req.method.as_str(), path) {
        ("POST", "/open-apis/auth/v3/tenant_access_token/internal") => Resp::json(200, json!({ "code": 0, "tenant_access_token": "t-FIXTURE", "expire": 7200 })),
        ("GET", "/open-apis/bot/v3/info") => Resp::json(200, json!({ "code": 0, "bot": { "app_name": "值班小助手", "open_id": BOT_OPEN_ID } })),
        ("POST", p) if p.ends_with("/reply") => {
            let id = p.trim_start_matches("/open-apis/im/v1/messages/").trim_end_matches("/reply");
            Resp::json(200, json!({ "code": 0, "data": { "message_id": format!("om_card_{id}") } }))
        }
        ("PATCH", p) if p.starts_with("/open-apis/im/v1/messages/") => Resp::json(200, json!({ "code": 0, "data": {} })),
        ("GET", p) if p.starts_with("/open-apis/im/v1/chats/") && p.ends_with("/members") => {
            Resp::json(200, json!({ "code": 0, "data": { "items": [{ "member_id": "ou_alice", "name": "Alice" }], "has_more": false } }))
        }
        _ => Resp::text(404, ""),
    }
}

fn temp_db() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("pgchat-{}.sqlite3", uuid::Uuid::new_v4().simple()))
}

/// An app bot that listens (its switch on), and the context.
async fn setup() -> (Mock, Arc<Ctx>, BotDetail) {
    let mock = serve(lark).await;
    let ctx = Arc::new(Ctx::test(temp_db(), &mock.url));
    let bot = app_bot(&ctx, "值班小助手", true);
    (mock, ctx, bot)
}

fn app_bot(ctx: &Ctx, name: &str, listen: bool) -> BotDetail {
    let draft = Draft { name: name.into(), config: Config::App { platform: Platform::Lark, app_id: APP_ID.into(), app_secret: SECRET.into(), listen: false } };
    let bot = create(ctx, &draft).unwrap();
    if listen {
        let on = Config::App { platform: Platform::Lark, app_id: APP_ID.into(), app_secret: SECRET.into(), listen: true };
        assert!(store::set_listen(&ctx.conn().unwrap(), &bot.id, bot.revision, &on).unwrap());
    }
    get(ctx, &bot.id).unwrap()
}

fn base(trigger: &str, op: Op) -> Command {
    Command {
        trigger: trigger.into(),
        op,
        jobs: vec![],
        params: vec![],
        site: None,
        env: None,
        apps: vec![],
        hours: None,
        project: None,
        logstore: None,
        service: None,
        minutes: None,
        people: vec![],
        chats: vec![],
        enabled: true,
    }
}

fn chats(ids: &[&str]) -> Vec<ChatRef> {
    ids.iter().map(|id| ChatRef { chat_id: (*id).into(), name: format!("群 {id}") }).collect()
}

fn status_cmd() -> Command {
    Command { jobs: vec!["a-qat".into(), "b-qat".into()], ..base("构建状态", Op::JenkinsStatus) }
}

fn build_cmd() -> Command {
    Command { jobs: vec!["pay-qat".into()], params: vec!["BRANCH".into()], chats: chats(&["oc_1"]), ..base("构建", Op::JenkinsBuild) }
}

fn save(ctx: &Ctx, bot: &BotDetail, c: Command) -> chat::CommandDetail {
    chat::save(ctx, &bot.id, None, None, &c).unwrap()
}

fn message(id: &str, chat: &str, sender: &str, text: &str) -> Value {
    json!({
        "schema": "2.0",
        "header": { "event_type": "im.message.receive_v1", "app_id": APP_ID },
        "event": {
            "sender": { "sender_id": { "open_id": sender }, "sender_type": "user" },
            "message": {
                "message_id": id, "chat_id": chat, "chat_type": "group", "message_type": "text",
                "content": json!({ "text": format!("@_user_1 {text}") }).to_string(),
                "mentions": [{ "key": "@_user_1", "id": { "open_id": BOT_OPEN_ID }, "name": "值班小助手" }],
            },
        },
    })
}

fn click(chat: &str, operator: &str, value: &Value, card_message: &str) -> Value {
    json!({
        "schema": "2.0",
        "header": { "event_type": "card.action.trigger", "app_id": APP_ID },
        "event": {
            "operator": { "open_id": operator },
            "action": { "tag": "button", "value": value },
            "context": { "open_message_id": card_message, "open_chat_id": chat },
        },
    })
}

#[derive(Default)]
struct FakeRunner {
    closed: AtomicBool,
    calls: Mutex<Vec<(String, Value, String)>>,
    answers: Mutex<HashMap<&'static str, Result<Value, BridgeError>>>,
    /// Hang this long before answering (to time out).
    hang: Mutex<Option<Duration>>,
}

impl FakeRunner {
    fn answering(tool: &'static str, answer: Result<Value, BridgeError>) -> Arc<FakeRunner> {
        let runner = FakeRunner::default();
        runner.answers.lock().unwrap().insert(tool, answer);
        Arc::new(runner)
    }
    fn calls(&self) -> Vec<(String, Value, String)> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl Runner for FakeRunner {
    fn gate_open(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }
    async fn run(&self, _ctx: &Ctx, tool: &'static str, args: Value, actor: &str) -> Result<Value, BridgeError> {
        self.calls.lock().unwrap().push((tool.into(), args, actor.into()));
        let hang = *self.hang.lock().unwrap();
        if let Some(hang) = hang {
            tokio::time::sleep(hang).await;
        }
        self.answers.lock().unwrap().get(tool).cloned().unwrap_or_else(|| Ok(json!({})))
    }
    fn link(&self, tool: &str, _args: &Value) -> Option<String> {
        tool.starts_with("jenkins_").then(|| "https://jenkins.example.invalid/job/pay-qat/".to_owned())
    }
}

/// The cards Lark got as replies, in order: `(to message, card)`.
fn replies(mock: &Mock) -> Vec<(String, Value)> {
    mock.requests()
        .into_iter()
        .filter(|r| r.method == "POST" && r.path.ends_with("/reply"))
        .map(|r| (r.path.trim_start_matches("/open-apis/im/v1/messages/").trim_end_matches("/reply").to_owned(), serde_json::from_str(r.json()["content"].as_str().unwrap()).unwrap()))
        .collect()
}

fn patches(mock: &Mock) -> Vec<(String, Value)> {
    mock.requests()
        .into_iter()
        .filter(|r| r.method == "PATCH")
        .map(|r| (r.path.trim_start_matches("/open-apis/im/v1/messages/").to_owned(), serde_json::from_str(r.json()["content"].as_str().unwrap()).unwrap()))
        .collect()
}

fn title(card: &Value) -> &str {
    card["header"]["title"]["content"].as_str().unwrap_or("")
}

fn line(ctx: &Ctx, bot: &BotDetail) -> HistoryEntry {
    let entry = history(ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().find(|h| h.direction == "in").expect("an inbound line");
    assert_eq!(entry.source.as_deref(), Some("command"), "an @command's line says so");
    entry
}

fn steps(entry: &HistoryEntry) -> Vec<&str> {
    entry.steps.iter().map(|s| s.step.as_str()).collect()
}

/// The 确认 button's value on a card.
fn button(card: &Value, text: &str) -> Value {
    card["elements"].as_array().unwrap().iter().filter_map(|e| e["actions"].as_array()).flatten().find(|b| b["text"]["content"] == text).unwrap()["value"].clone()
}

#[test]
fn only_a_persons_group_text_that_mentions_the_bot_is_read_and_the_grammar_is_strict() {
    let read = |event: Value| chat::inbound_of(&event).and_then(|m| chat::command_text(&m, BOT_OPEN_ID));
    assert_eq!(read(message("om_1", "oc_1", "ou_a", "构建状态  a-qat ")), Some("构建状态 a-qat".into()));
    assert_eq!(read(message("om_1", "oc_1", "ou_a", "构建状态\u{3000}a-qat")), Some("构建状态 a-qat".into()), "a full-width space separates too");
    let mut other = message("om_1", "oc_1", "ou_a", "构建状态");
    other["event"]["message"]["mentions"][0]["id"]["open_id"] = json!("ou_someone_else");
    assert_eq!(read(other), None, "an @ of someone else is not for the bot");
    for (pointer, value) in [("/event/message/chat_type", "p2p"), ("/event/sender/sender_type", "app"), ("/event/message/message_type", "image")] {
        let mut event = message("om_1", "oc_1", "ou_a", "构建状态");
        *event.pointer_mut(pointer).unwrap() = json!(value);
        assert_eq!(read(event), None, "{pointer} = {value}");
    }

    let detail = |c: Command| chat::CommandDetail { id: format!("cmd_{}", c.trigger), bot_id: "bot_x".into(), writes: c.op.writes(), command: c, revision: 1, created_at: 0, updated_at: 0 };
    let commands = vec![detail(status_cmd()), detail(build_cmd()), detail(Command { hours: Some(1), ..base("告警", Op::GrafanaAlerts) }), detail(Command { enabled: false, ..base("Help", Op::Help) })];
    let run = |text: &str| match chat::parse(text, &commands) {
        Parsed::Run { command, target, params } => Some((command.command.trigger, target, params.into_iter().collect::<Vec<_>>())),
        _ => None,
    };
    assert_eq!(run("构建状态 a-qat"), Some(("构建状态".into(), Some("a-qat".into()), vec![])));
    assert_eq!(run("构建 BRANCH=release/1.8"), Some(("构建".into(), Some("pay-qat".into()), vec![("BRANCH".into(), "release/1.8".into())])), "one job: it may be left out");
    assert_eq!(run("构建 pay-qat"), Some(("构建".into(), Some("pay-qat".into()), vec![])));
    assert_eq!(run("告警"), Some(("告警".into(), None, vec![])));
    for usage in ["构建状态", "构建状态 c-qat", "构建状态 a-qat extra", "构建 pay-qat FOO=1", "构建 pay-qat BRANCH=a BRANCH=b", "构建 pay-qat BRANCH=$(rm)", "告警 现在", "构建状态 A-QAT"] {
        assert!(matches!(chat::parse(usage, &commands), Parsed::Usage { .. }), "{usage}");
    }
    assert!(matches!(chat::parse("部署 x", &commands), Parsed::Unknown { word } if word == "部署"));
    assert!(matches!(chat::parse("help", &commands), Parsed::Unknown { .. }), "a command turned off is not there");
    assert!(matches!(chat::parse("", &commands), Parsed::Unknown { word } if word.is_empty()));
}

#[tokio::test]
async fn commands_are_checked_when_saved_and_any_configured_environment_is_allowed() {
    let (_mock, ctx, bot) = setup().await;
    let hook = create(&ctx, &Draft { name: "群".into(), config: Config::Webhook { url: "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh12".into(), secret: None, keyword: None } }).unwrap();
    assert_eq!(chat::save(&ctx, &hook.id, None, None, &status_cmd()).unwrap_err().code, "NOT_APP_BOT");
    let argo = |env: &str| Command { site: Some("CP".into()), env: Some(env.into()), apps: vec!["wallet".into()], chats: chats(&["oc_1"]), ..base("重启", Op::ArgocdRestart) };
    for (bad, code) in [
        (Command { chats: vec![], ..build_cmd() }, "INVALID_ARGS"),
        (Command { jobs: vec![], ..status_cmd() }, "INVALID_ARGS"),
        (Command { trigger: "构建 状态".into(), ..status_cmd() }, "INVALID_ARGS"),
        (Command { hours: None, ..base("告警", Op::GrafanaAlerts) }, "INVALID_ARGS"),
        (Command { logstore: Some("app-log".into()), minutes: Some(2), ..base("错误", Op::SlsErrors) }, "INVALID_ARGS"),
        (Command { people: vec![Person { open_id: "ou bad".into(), name: String::new() }], ..status_cmd() }, "INVALID_ARGS"),
    ] {
        assert_eq!(chat::save(&ctx, &bot.id, None, None, &bad).unwrap_err().code, code, "{bad:?}");
    }
    // Named like production, or not QAT: saved like any other (each under a trigger of its own).
    let sls = |name: &str| Command { project: Some(format!("{name}-project")), logstore: Some(name.into()), minutes: Some(30), ..base("错误", Op::SlsErrors) };
    for (i, fine) in [
        Command { jobs: vec!["pay-prod".into()], ..build_cmd() },
        Command { jobs: vec!["PROD/pay-qat".into()], ..build_cmd() },
        Command { jobs: vec!["pay-uat".into()], ..build_cmd() },
        Command { jobs: vec!["pay-live".into()], ..status_cmd() },
        argo("PROD"),
        argo("PRD-SG"),
        argo("LIVE"),
        sls("payment-prod"),
    ]
    .into_iter()
    .enumerate()
    {
        let saved = chat::save(&ctx, &bot.id, None, None, &Command { trigger: format!("t{i}"), ..fine.clone() }).unwrap_or_else(|e| panic!("{fine:?}: {e:?}"));
        assert_eq!((saved.command.jobs, saved.command.env), (fine.jobs, fine.env.map(|e| e.to_ascii_uppercase())));
        chat::delete(&ctx, &saved.id, 1).unwrap();
    }
    let saved = save(&ctx, &bot, argo("QAT"));
    assert!(saved.writes && saved.command.site.as_deref() == Some("CP"));
    assert_eq!(chat::save(&ctx, &bot.id, None, None, &Command { trigger: "重启".into(), ..status_cmd() }).unwrap_err().code, "INVALID_ARGS", "one trigger per bot");
    let changed = chat::save(&ctx, &bot.id, Some(&saved.id), Some(1), &Command { enabled: false, ..argo("QAT") }).unwrap();
    assert_eq!((changed.revision, changed.command.enabled), (2, false));
    assert_eq!(chat::save(&ctx, &bot.id, Some(&saved.id), Some(1), &argo("QAT")).unwrap_err().code, "CONFLICT");
    assert_eq!(chat::delete(&ctx, &saved.id, 1).unwrap_err().code, "CONFLICT");
    chat::delete(&ctx, &saved.id, 2).unwrap();
    assert!(chat::list(&ctx, &bot.id).unwrap().is_empty());
}

#[tokio::test]
async fn a_read_replies_with_its_result_card_in_the_same_thread() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, status_cmd());
    let runner = FakeRunner::answering("jenkins_builds", Ok(json!({ "fullName": "a-qat", "builds": [{ "number": 243, "result": "SUCCESS", "building": false, "timestamp": 1_795_687_200_000_i64 }, { "number": 244, "building": true, "timestamp": 1_795_687_200_000_i64 }] })));
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_1", "oc_1", "ou_alice", "构建状态 a-qat")).await.unwrap();
    assert_eq!(runner.calls(), [("jenkins_builds".to_owned(), json!({ "job": "a-qat", "limit": 5 }), "Lark · 值班小助手 · ou_alice".to_owned())]);
    let replies = replies(&mock);
    assert_eq!(replies.len(), 1);
    let (to, card) = &replies[0];
    assert_eq!(to, "om_1");
    assert_eq!(title(card), "构建状态 · a-qat");
    let text = card.to_string();
    assert!(text.contains("#243 成功") && text.contains("#244 构建中") && text.contains("在 Jenkins 打开"), "{text}");
    let posted = mock.requests().into_iter().find(|r| r.path.ends_with("/reply")).unwrap().json();
    assert_eq!((posted["msg_type"].as_str(), posted["reply_in_thread"].as_bool()), (Some("interactive"), Some(false)));
    let entry = line(&ctx, &bot);
    assert_eq!((entry.status.as_str(), entry.actor.as_deref(), entry.summary.as_str(), entry.destination.as_str()), ("done", Some("ou_alice"), "构建状态 a-qat", "chat:oc_1"));
    assert_eq!(steps(&entry), ["received", "executed", "replied"]);

    // A message in a thread is answered in that thread.
    let mut threaded = message("om_2", "oc_1", "ou_alice", "构建状态 b-qat");
    threaded["event"]["message"]["thread_id"] = json!("omt_1");
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &threaded).await.unwrap();
    let posted = mock.requests().into_iter().rfind(|r| r.path.ends_with("/reply")).unwrap().json();
    assert_eq!(posted["reply_in_thread"], true);
}

#[tokio::test]
async fn chats_and_people_outside_the_lists_are_refused_and_nothing_runs() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, Command { chats: chats(&["oc_ok"]), people: vec![Person { open_id: "ou_alice".into(), name: "Alice".into() }], ..status_cmd() });
    let runner = Arc::new(FakeRunner::default());
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_1", "oc_other", "ou_alice", "构建状态 a-qat")).await.unwrap();
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_2", "oc_ok", "ou_carol", "构建状态 a-qat")).await.unwrap();
    assert!(runner.calls().is_empty());
    let lines = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap();
    let notes: Vec<(&str, Option<&str>)> = lines.iter().map(|l| (l.status.as_str(), l.steps.iter().find(|s| s.step == "refused").and_then(|s| s.note.as_deref()))).collect();
    assert_eq!(notes, [("refused", Some("不在名单里")), ("refused", Some("这个群不在名单里"))]);
    let titles: Vec<String> = replies(&mock).iter().map(|(_, c)| title(c).to_owned()).collect();
    assert_eq!(titles, ["不能用「构建状态」", "不能用「构建状态」"]);

    // No @ of the bot, or a bot talking: not even a line.
    let mut quiet = message("om_3", "oc_ok", "ou_alice", "构建状态 a-qat");
    quiet["event"]["message"]["mentions"] = json!([]);
    let mut from_bot = message("om_4", "oc_ok", "ou_alice", "构建状态 a-qat");
    from_bot["event"]["sender"]["sender_type"] = json!("app");
    for event in [quiet, from_bot] {
        chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &event).await.unwrap();
    }
    assert_eq!(history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().len(), 2);
    assert_eq!(replies(&mock).len(), 2);
}

#[tokio::test]
async fn a_message_runs_once_across_redelivery_and_a_restart() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, status_cmd());
    let runner = Arc::new(FakeRunner::default());
    let event = message("om_1", "oc_1", "ou_alice", "构建状态 a-qat");
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &event).await.unwrap();
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &event).await.unwrap();
    // Penguin restarts: the same database, a new everything else.
    let path = ctx.db.clone().unwrap();
    let again = Ctx::test(path, &mock.url);
    chat::handle_message(&again, &bot, BOT_OPEN_ID, runner.as_ref(), &event).await.unwrap();
    assert_eq!(runner.calls().len(), 1);
    assert_eq!(replies(&mock).len(), 1);
    assert_eq!(history(&again, Some(&bot.id), None, None, &Default::default()).unwrap().len(), 1);
}

/// Alice asks for a build; the 确认 card's message id.
async fn ask(ctx: &Ctx, bot: &BotDetail, runner: &FakeRunner, id: &str) -> (Value, String) {
    chat::handle_message(ctx, bot, BOT_OPEN_ID, runner, &message(id, "oc_1", "ou_alice", "构建 pay-qat BRANCH=release/1.8")).await.unwrap();
    super::forget(&bot.id);
    let card_message = format!("om_card_{id}");
    let conn = ctx.conn().unwrap();
    let entry = history(ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().find(|h| h.message_id.as_deref() == Some(id)).unwrap();
    let pending = chat::pending_for(&conn, entry.id).unwrap();
    assert_eq!(pending.card_message_id.as_deref(), Some(card_message.as_str()));
    (json!({ "penguin": "cmd", "c": pending.id }), card_message)
}

fn with(value: &Value, a: &str) -> Value {
    let mut v = value.clone();
    v["a"] = json!(a);
    v
}

async fn press(ctx: &Arc<Ctx>, bot: &BotDetail, runner: &Arc<FakeRunner>, who: &str, value: &Value, card: &str) -> chat::Handled {
    chat::handle_card(Arc::clone(ctx), bot, Arc::clone(runner) as Arc<dyn Runner>, &click("oc_1", who, value, card)).await.unwrap()
}

fn toast(h: &chat::Handled) -> String {
    h.answer.as_ref().map(|a| a["toast"]["content"].as_str().unwrap_or("").to_owned()).unwrap_or_default()
}

#[tokio::test]
async fn a_write_asks_first_and_runs_once_on_the_requesters_confirm_and_the_card_becomes_the_result() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, build_cmd());
    let runner = FakeRunner::answering("jenkins_trigger", Ok(json!({ "queueId": 243 })));
    let (value, card_message) = ask(&ctx, &bot, &runner, "om_1").await;
    assert!(runner.calls().is_empty(), "nothing runs before 确认");
    let (_, card) = &replies(&mock)[0];
    assert_eq!(title(card), "要触发构建吗？");
    let text = card.to_string();
    for shown in ["pay-qat", "BRANCH=release/1.8", "<at id=ou_alice></at>", "有效到", "5 分钟"] {
        assert!(text.contains(shown), "{shown} not in {text}");
    }
    assert_eq!(button(card, "确认"), with(&value, "confirm"));
    assert_eq!(line(&ctx, &bot).status, "waiting");

    // Someone else: refused, nothing runs, the card stays.
    let bob = press(&ctx, &bot, &runner, "ou_bob", &with(&value, "confirm"), &card_message).await;
    assert!(bob.then.is_none() && bob.answer.as_ref().unwrap().get("card").is_none());
    assert!(toast(&bob).contains("只有要的人"));
    // A click for another app is not ours.
    let mut foreign = click("oc_1", "ou_alice", &with(&value, "confirm"), &card_message);
    foreign["header"]["app_id"] = json!("cli_other");
    let ignored = chat::handle_card(Arc::clone(&ctx), &bot, Arc::clone(&runner) as Arc<dyn Runner>, &foreign).await.unwrap();
    assert!(ignored.answer.is_none() && ignored.then.is_none());

    // Alice confirms: the card says it runs, then becomes the result; it ran once.
    let alice = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card_message).await;
    assert_eq!(title(&alice.answer.as_ref().unwrap()["card"]["data"]), "正在执行…");
    alice.then.unwrap().await;
    let again = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card_message).await;
    assert!(again.then.is_none() && toast(&again).contains("已经处理过了"));
    let calls = runner.calls();
    assert_eq!(calls.len(), 1, "one use");
    assert_eq!((calls[0].0.as_str(), &calls[0].1), ("jenkins_trigger", &json!({ "job": "pay-qat", "parameters": { "BRANCH": "release/1.8" } })));
    assert_eq!(calls[0].2, "Lark · 值班小助手 · ou_alice");
    let patched = patches(&mock);
    assert_eq!(patched.len(), 1);
    assert_eq!(patched[0].0, card_message, "the same card");
    assert_eq!(title(&patched[0].1), "构建已排队 · pay-qat（队列 #243）");
    assert!(patched[0].1.to_string().contains("确认人") && patched[0].1.to_string().contains("在 Jenkins 打开"));
    let entry = line(&ctx, &bot);
    assert_eq!(entry.status, "done");
    assert_eq!(steps(&entry), ["received", "confirm_asked", "replied", "confirm_refused", "confirmed", "executed", "replied"]);
    assert_eq!(entry.steps[4].who.as_deref(), Some("ou_alice"));
}

#[tokio::test]
async fn a_named_person_may_confirm_for_the_requester() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, Command { people: vec![Person { open_id: "ou_alice".into(), name: "Alice".into() }, Person { open_id: "ou_lead".into(), name: "Lead".into() }], ..build_cmd() });
    let runner = Arc::new(FakeRunner::default());
    let (value, card) = ask(&ctx, &bot, &runner, "om_1").await;
    press(&ctx, &bot, &runner, "ou_lead", &with(&value, "confirm"), &card).await.then.unwrap().await;
    assert_eq!(runner.calls()[0].2, "Lark · 值班小助手 · ou_alice（确认：ou_lead）");
    assert_eq!(patches(&mock).len(), 1);
}

/// A write on an environment named like production asks for 确认 and runs on it, exactly like QAT.
#[tokio::test]
async fn a_write_on_an_environment_named_like_production_asks_first_and_runs_on_confirm() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, Command { site: Some("CP".into()), env: Some("PROD".into()), apps: vec!["wallet".into()], chats: chats(&["oc_1"]), ..base("同步", Op::ArgocdSync) });
    let runner = Arc::new(FakeRunner::default());
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_1", "oc_1", "ou_alice", "同步 wallet")).await.unwrap();
    super::forget(&bot.id);
    assert!(runner.calls().is_empty(), "nothing runs before 确认");
    assert_eq!(title(&replies(&mock)[0].1), "要同步这个应用吗？");
    let conn = ctx.conn().unwrap();
    let entry = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().find(|h| h.message_id.as_deref() == Some("om_1")).unwrap();
    let pending = chat::pending_for(&conn, entry.id).unwrap();
    let value = json!({ "penguin": "cmd", "c": pending.id });
    let card = pending.card_message_id.clone().unwrap();
    let pressed = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    pressed.then.expect("it runs").await;
    assert_eq!(runner.calls(), [("argocd_sync".to_owned(), json!({ "site": "CP", "env": "PROD", "app": "wallet" }), "Lark · 值班小助手 · ou_alice".to_owned())]);
    assert_eq!(line(&ctx, &bot).status, "done");
}

#[tokio::test]
async fn cancel_and_expiry_close_the_card_and_nothing_runs() {
    let (_mock, ctx, bot) = setup().await;
    save(&ctx, &bot, build_cmd());
    let runner = Arc::new(FakeRunner::default());
    let (value, card) = ask(&ctx, &bot, &runner, "om_1").await;
    let bob = press(&ctx, &bot, &runner, "ou_bob", &with(&value, "cancel"), &card).await;
    assert!(toast(&bob).contains("只有要的人"), "someone else cannot cancel either");
    let cancelled = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "cancel"), &card).await;
    assert_eq!(title(&cancelled.answer.as_ref().unwrap()["card"]["data"]), "已取消");
    assert!(toast(&press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await).contains("已经处理过了"));
    assert_eq!(line(&ctx, &bot).status, "cancelled");

    let (value, card) = ask(&ctx, &bot, &runner, "om_2").await;
    ctx.conn().unwrap().execute("UPDATE bot_confirms SET expires_at = 0 WHERE state = 'pending'", []).unwrap();
    let late = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    assert!(late.then.is_none());
    assert_eq!(title(&late.answer.as_ref().unwrap()["card"]["data"]), "已过期，没有执行");
    let expired = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().find(|h| h.message_id.as_deref() == Some("om_2")).unwrap();
    assert_eq!((expired.status.as_str(), expired.steps.last().unwrap().step.as_str()), ("expired", "expired"));
    assert!(runner.calls().is_empty());
}

#[tokio::test]
async fn the_command_the_people_listening_and_the_gate_are_checked_again_right_before_it_runs() {
    let (_mock, ctx, bot) = setup().await;
    let command = save(&ctx, &bot, build_cmd());
    let runner = Arc::new(FakeRunner::default());
    let refused = |h: &chat::Handled| h.answer.as_ref().unwrap()["card"]["data"].to_string();

    // The owner changed the command after the card went out.
    let (value, card) = ask(&ctx, &bot, &runner, "om_1").await;
    chat::save(&ctx, &bot.id, Some(&command.id), Some(1), &Command { jobs: vec!["pay-qat".into(), "wallet-qat".into()], ..build_cmd() }).unwrap();
    let h = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    assert!(h.then.is_none() && refused(&h).contains("命令刚被改过"));

    // The SASE gate closed.
    let (value, card) = ask(&ctx, &bot, &runner, "om_2").await;
    runner.closed.store(true, Ordering::SeqCst);
    let h = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    assert!(h.then.is_none() && refused(&h).contains("SASE"));
    runner.closed.store(false, Ordering::SeqCst);

    // Alice was taken off the list.
    let (value, card) = ask(&ctx, &bot, &runner, "om_3").await;
    let now = chat::list(&ctx, &bot.id).unwrap().remove(0);
    chat::save(&ctx, &bot.id, Some(&now.id), Some(now.revision), &Command { people: vec![Person { open_id: "ou_bob".into(), name: String::new() }], ..now.command.clone() }).unwrap();
    // (A new revision refuses too; the people check is what this one is about, so match the revision back.)
    ctx.conn().unwrap().execute("UPDATE bot_confirms SET command_rev = (SELECT revision FROM bot_commands) WHERE state = 'pending'", []).unwrap();
    let h = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    assert!(h.then.is_none() && refused(&h).contains("不在名单里"), "{}", refused(&h));

    // Listening was switched off.
    let now = chat::list(&ctx, &bot.id).unwrap().remove(0);
    chat::save(&ctx, &bot.id, Some(&now.id), Some(now.revision), &build_cmd()).unwrap();
    let (value, card) = ask(&ctx, &bot, &runner, "om_4").await;
    let b = get(&ctx, &bot.id).unwrap();
    store::set_listen(&ctx.conn().unwrap(), &bot.id, b.revision, &Config::App { platform: Platform::Lark, app_id: APP_ID.into(), app_secret: SECRET.into(), listen: false }).unwrap();
    let h = press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await;
    assert!(h.then.is_none() && refused(&h).contains("不听"));
    assert!(runner.calls().is_empty());
    let statuses: Vec<String> = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().map(|h| h.status).collect();
    assert_eq!(statuses, ["refused", "refused", "refused", "refused"]);
}

#[tokio::test]
async fn a_write_without_an_answer_is_unknown_and_never_run_again() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, build_cmd());
    let runner = FakeRunner::answering("jenkins_trigger", Err(BridgeError::new("UNREACHABLE", "Jenkins 没有正常应答", "no answer", true)));
    let (value, card) = ask(&ctx, &bot, &runner, "om_1").await;
    press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await.then.unwrap().await;
    assert!(toast(&press(&ctx, &bot, &runner, "ou_alice", &with(&value, "confirm"), &card).await).contains("已经处理过了"));
    assert_eq!(runner.calls().len(), 1);
    let patched = patches(&mock);
    assert_eq!(title(&patched[0].1), "结果未知 · pay-qat");
    assert!(patched[0].1.to_string().contains("不会自动重做"));
    assert_eq!(line(&ctx, &bot).status, "unknown");

    // One that runs past its time is unknown too.
    let slow = Arc::new(FakeRunner::default());
    *slow.hang.lock().unwrap() = Some(Duration::from_secs(5));
    let fast = Arc::new(Ctx { run_timeout: Duration::from_millis(50), ..Ctx::test(ctx.db.clone().unwrap(), &mock.url) });
    let (value, card) = ask(&fast, &bot, &slow, "om_2").await;
    press(&fast, &bot, &slow, "ou_alice", &with(&value, "confirm"), &card).await.then.unwrap().await;
    let entry = history(&fast, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().find(|h| h.message_id.as_deref() == Some("om_2")).unwrap();
    assert_eq!(entry.status, "unknown");
    assert_eq!(slow.calls().len(), 1);
}

#[tokio::test]
async fn help_lists_only_the_commands_of_this_chat() {
    let (mock, ctx, bot) = setup().await;
    save(&ctx, &bot, Command { chats: chats(&["oc_1"]), ..status_cmd() });
    save(&ctx, &bot, Command { chats: chats(&["oc_2"]), hours: Some(1), ..base("告警", Op::GrafanaAlerts) });
    save(&ctx, &bot, Command { logstore: Some("app-log".into()), minutes: Some(30), ..base("错误", Op::SlsErrors) });
    save(&ctx, &bot, Command { enabled: false, hours: Some(1), ..base("新问题", Op::GrafanaAlerts) });
    save(&ctx, &bot, base("帮助", Op::Help));
    let runner = Arc::new(FakeRunner::default());
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_1", "oc_1", "ou_alice", "帮助")).await.unwrap();
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, runner.as_ref(), &message("om_2", "oc_1", "ou_alice", "部署")).await.unwrap();
    let replies = replies(&mock);
    let help = replies[0].1.to_string();
    for shown in ["构建状态 <任务>", "错误", "帮助"] {
        assert!(help.contains(shown), "{shown} not in {help}");
    }
    for hidden in ["告警", "新问题"] {
        assert!(!help.contains(hidden), "{hidden} in {help}");
    }
    assert!(replies[1].1.to_string().contains("没有「部署」这个命令"));
    assert!(runner.calls().is_empty());
    let lines = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap();
    assert_eq!(lines.iter().map(|l| l.status.as_str()).collect::<Vec<_>>(), ["refused", "done"]);
}

/// A connection that fails once after being up, then stays up and delivers one @message.
struct FakeConnector {
    sessions: AtomicUsize,
    deliver: Mutex<Option<Value>>,
}

#[async_trait]
impl Connector for FakeConnector {
    async fn identity(&self, _ctx: &Ctx, _bot: &BotDetail) -> Result<String, BridgeError> {
        Ok(BOT_OPEN_ID.into())
    }
    async fn session(&self, _ctx: &Ctx, _bot: &BotDetail, stop: &CancellationToken, ready: &(dyn Fn() + Send + Sync), on_event: &(dyn Fn(Value) -> ws::Answer + Send + Sync)) -> Result<(), BridgeError> {
        let n = self.sessions.fetch_add(1, Ordering::SeqCst);
        ready();
        if n == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            return Err(BridgeError::new("LISTEN_LOST", "断了", "dropped", true));
        }
        let event = self.deliver.lock().unwrap().take();
        if let Some(event) = event {
            assert!(on_event(event).await.is_none(), "a message is acked with no answer");
        }
        stop.cancelled().await;
        Ok(())
    }
}

async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..300 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn one_listener_per_app_a_drop_is_a_gap_and_events_reach_the_commands() {
    let (mock, ctx, _) = setup().await;
    let bot = app_bot(&ctx, "值班小助手", false);
    let twin = app_bot(&ctx, "同一个应用", false);
    save(&ctx, &bot, status_cmd());
    let connector = Arc::new(FakeConnector { sessions: AtomicUsize::new(0), deliver: Mutex::new(Some(message("om_1", "oc_1", "ou_alice", "构建状态 a-qat"))) });
    let runner = Arc::new(FakeRunner::default());
    let on = listen::set_listen(Arc::clone(&ctx), &bot.id, bot.revision, true, connector.clone(), runner.clone()).unwrap();
    assert!(matches!(on.config, Config::App { listen: true, .. }));
    // The same App ID again: refused, and its switch stays off.
    let taken = listen::set_listen(Arc::clone(&ctx), &twin.id, twin.revision, true, connector.clone(), runner.clone()).unwrap_err();
    assert_eq!(taken.code, "LISTEN_TAKEN");
    assert!(matches!(get(&ctx, &twin.id).unwrap().config, Config::App { listen: false, .. }));

    until("the second connection", || connector.sessions.load(Ordering::SeqCst) >= 2 && listen::status(&ctx, &bot.id).unwrap().state == "connected").await;
    let status = listen::status(&ctx, &bot.id).unwrap();
    assert!(status.on && status.since.is_some());
    assert_eq!(status.gaps.len(), 1);
    let gap = &status.gaps[0];
    assert_eq!((gap.direction.as_str(), gap.status.as_str()), ("gap", "closed"));
    assert_eq!(gap.steps.iter().map(|s| s.step.as_str()).collect::<Vec<_>>(), ["down", "up"]);
    assert_eq!(gap.steps[0].note.as_deref(), Some("断了"));
    // The @message the connection delivered was handled.
    until("the reply", || !replies(&mock).is_empty()).await;
    assert_eq!(runner.calls().len(), 1);

    // Off: stopped (not a gap), and the App ID is free again.
    let now = get(&ctx, &bot.id).unwrap();
    listen::set_listen(Arc::clone(&ctx), &bot.id, now.revision, false, connector.clone(), runner.clone()).unwrap();
    assert_eq!(listen::status(&ctx, &bot.id).unwrap().state, "off");
    let twin = get(&ctx, &twin.id).unwrap();
    listen::set_listen(Arc::clone(&ctx), &twin.id, twin.revision, true, connector.clone(), runner.clone()).unwrap();
    listen::stop(&twin.id);
    let gaps = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().into_iter().filter(|h| h.direction == "gap").count();
    assert_eq!(gaps, 1);
    // A webhook bot cannot listen.
    let hook = create(&ctx, &Draft { name: "群".into(), config: Config::Webhook { url: "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh12".into(), secret: None, keyword: None } }).unwrap();
    assert_eq!(listen::set_listen(Arc::clone(&ctx), &hook.id, 1, true, connector, runner).unwrap_err().code, "NOT_APP_BOT");
}

/// Up, then dropped, then up for good. Right before the drop, and before the reconnect says it is up, it takes the
/// database's write lock and hands it to the test (`held`): the gap cannot be opened or closed until the test lets
/// go, while the status can still be read.
#[derive(Default)]
struct HoldingConnector {
    sessions: AtomicUsize,
    held: Mutex<Option<rusqlite::Connection>>,
}

impl HoldingConnector {
    fn hold(&self, ctx: &Ctx) {
        let lock = ctx.conn().unwrap();
        lock.execute_batch("BEGIN IMMEDIATE").unwrap();
        *self.held.lock().unwrap() = Some(lock);
    }
}

#[async_trait]
impl Connector for HoldingConnector {
    async fn identity(&self, _ctx: &Ctx, _bot: &BotDetail) -> Result<String, BridgeError> {
        Ok(BOT_OPEN_ID.into())
    }
    async fn session(&self, ctx: &Ctx, _bot: &BotDetail, stop: &CancellationToken, ready: &(dyn Fn() + Send + Sync), _on_event: &(dyn Fn(Value) -> ws::Answer + Send + Sync)) -> Result<(), BridgeError> {
        if self.sessions.fetch_add(1, Ordering::SeqCst) == 0 {
            ready();
            self.hold(ctx);
            return Err(BridgeError::new("LISTEN_LOST", "断了", "dropped", true));
        }
        self.hold(ctx);
        ready();
        stop.cancelled().await;
        Ok(())
    }
}

#[tokio::test]
async fn connected_is_never_shown_beside_an_open_gap_on_a_drop_or_a_reconnect() {
    let (_mock, ctx, bot) = setup().await;
    let connector = Arc::new(HoldingConnector::default());
    listen::start(Arc::clone(&ctx), &bot.id, connector.clone(), Arc::new(FakeRunner::default())).unwrap();
    let seen = || {
        let status = listen::status(&ctx, &bot.id).unwrap();
        (status.state, status.gaps.into_iter().map(|g| g.status).collect::<Vec<_>>())
    };
    let held = || connector.held.lock().unwrap().is_some();
    let let_go = || drop(connector.held.lock().unwrap().take());
    // The drop: the state leaves connected while its gap cannot be written yet.
    until("the drop", held).await;
    until("the state to leave connected before the gap is written", || seen() == ("waiting", vec![])).await;
    let_go();
    // The reconnect: while its gap cannot be closed, the state does not say connected (watched, not waited on).
    until("the reconnect", held).await;
    let window = tokio::time::Instant::now() + Duration::from_millis(300);
    while tokio::time::Instant::now() < window {
        assert_eq!(seen(), ("connecting", vec!["open".to_owned()]));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let_go();
    until("connected", || seen().0 == "connected").await;
    assert_eq!(seen(), ("connected", vec!["closed".to_owned()]));
    listen::stop(&bot.id);
}

#[tokio::test]
async fn the_new_owner_commands_refuse_inside_an_ai_call() {
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    CALL.scope(ctx, async {
        let codes = [
            commands::bot_commands_list("bot_x".into()).unwrap_err().code,
            commands::bot_command_save("bot_x".into(), None, None, status_cmd()).unwrap_err().code,
            commands::bot_command_delete("cmd_x".into(), 1).unwrap_err().code,
            commands::bot_listen_set("bot_x".into(), 1, true).await.unwrap_err().code,
            commands::bot_listen_status("bot_x".into()).unwrap_err().code,
            commands::bot_chat_members("bot_x".into(), "oc_1".into(), None).await.unwrap_err().code,
        ];
        assert!(codes.iter().all(|c| c == "OWNER_ONLY"), "{codes:?}");
    })
    .await;
    crate::ai_bridge::registry::ensure_registered();
    let names: Vec<&str> = crate::ai_bridge::registry::tools().iter().filter(|t| t.cap.module == "bot").map(|t| t.name).collect();
    assert!(names.iter().all(|n| !n.contains("command") && !n.contains("listen")), "no AI tool makes or switches commands: {names:?}");
}

#[tokio::test]
async fn the_ai_history_has_inbound_steps_and_no_secret() {
    let (_mock, ctx, bot) = setup().await;
    save(&ctx, &bot, status_cmd());
    chat::handle_message(&ctx, &bot, BOT_OPEN_ID, &FakeRunner::default(), &message("om_1", "oc_1", "ou_alice", "构建状态 a-qat")).await.unwrap();
    let read = tools::run("bot_history", json!({ "id": bot.id }), &ctx).await.unwrap();
    assert_eq!(read[0]["direction"], "in");
    assert_eq!(read[0]["actor"], "ou_alice");
    assert_eq!(read[0]["steps"][0]["step"], "received");
    let text = read.to_string();
    assert!(!text.contains(SECRET) && !text.contains("t-FIXTURE") && !text.contains(APP_ID));
}

#[tokio::test]
async fn commands_travel_with_their_bots_and_arrive_turned_off_as_do_the_listen_switches() {
    let (_mock, ctx, bot) = setup().await;
    save(&ctx, &bot, status_cmd());
    save(&ctx, &bot, build_cmd());
    let conn = ctx.conn().unwrap();
    let (bots, templates) = export(&conn).unwrap();
    let commands = chat::export(&conn).unwrap();
    assert_eq!(commands.len(), 2);
    assert!(commands.iter().all(|c| c.command.enabled));
    assert!(matches!(bots[0].config, Config::App { listen: true, .. }), "the file says what this machine has");

    import(&conn, Some(&bots), Some(&templates)).unwrap();
    chat::import(&conn, &commands).unwrap();
    assert!(matches!(store::all(&conn).unwrap()[0].config, Config::App { listen: false, .. }));
    let after = chat::list(&ctx, &bot.id).unwrap();
    assert_eq!(after.len(), 2);
    assert!(after.iter().all(|c| !c.command.enabled), "every imported command is off");
    assert_eq!(after[0].revision, 2, "a page open on it must reload");

    // A command for a bot the file does not hold (or a webhook) is refused whole.
    let mut stray = commands.clone();
    stray[0].bot_id = "bot_gone".into();
    assert!(chat::check_import(&stray, Some(&bots)).unwrap_err().contains("bot_gone"));
    assert!(chat::import(&conn, &stray).is_err());
    let twice = vec![commands[0].clone(), commands[0].clone()];
    assert!(chat::check_import(&twice, None).unwrap_err().contains("two commands"));
    // Its bot gone: the command goes too.
    delete(&ctx, &bot.id, get(&ctx, &bot.id).unwrap().revision).unwrap();
    chat::drop_orphans(&conn).unwrap();
    assert!(chat::export(&conn).unwrap().is_empty());
}

#[test]
fn the_long_connection_frames_round_trip_join_parts_and_carry_the_answer() {
    use prost::Message as _;
    let frame = ws::Frame { seq_id: 7, log_id: 11, service: 42, method: ws::METHOD_DATA, headers: vec![ws::Header { key: "type".into(), value: "event".into() }], payload: Some(b"{}".to_vec()), ..Default::default() };
    assert_eq!(ws::Frame::decode(frame.encode_to_vec().as_slice()).unwrap(), frame);

    let answer = json!({ "toast": { "type": "info", "content": "ok" } });
    let ack = ws::ack(&frame, Some(&answer), Duration::from_millis(3));
    assert_eq!((ack.seq_id, ack.log_id, ack.service, ack.method), (7, 11, 42, ws::METHOD_DATA));
    assert_eq!(ack.header("biz_rt"), Some("3"));
    let payload: Value = serde_json::from_slice(ack.payload.as_deref().unwrap()).unwrap();
    assert_eq!(payload["code"], 200);
    let data = base64::engine::general_purpose::STANDARD.decode(payload["data"].as_str().unwrap()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&data).unwrap(), answer);
    let bare: Value = serde_json::from_slice(ws::ack(&frame, None, Duration::ZERO).payload.as_deref().unwrap()).unwrap();
    assert_eq!(bare, json!({ "code": 200 }));

    let ping = ws::ping(42);
    assert_eq!((ping.method, ping.service, ping.header("type")), (ws::METHOD_CONTROL, 42, Some("ping")));

    // An event in three parts, arriving out of order.
    let part = |seq: usize, bytes: &[u8]| ws::Frame {
        method: ws::METHOD_DATA,
        headers: [("type", "event"), ("sum", "3"), ("seq", &seq.to_string()), ("message_id", "m1")].iter().map(|(k, v)| ws::Header { key: (*k).into(), value: (*v).into() }).collect(),
        payload: Some(bytes.to_vec()),
        ..Default::default()
    };
    let mut parts = ws::Parts::default();
    assert_eq!(parts.take(&part(2, b"c\"}")), None);
    assert_eq!(parts.take(&part(0, b"{\"a\":")), None);
    assert_eq!(parts.take(&part(1, b"\"b")), Some(b"{\"a\":\"bc\"}".to_vec()));
    assert_eq!(parts.take(&part(9, b"x")), None, "a part past the sum is dropped");

    let ok = json!({ "code": 0, "data": { "URL": "wss://msg-frontier.example.invalid/ws/v2?device_id=d&service_id=33&ticket=FIXTURE", "ClientConfig": { "PingInterval": 90 } } });
    let endpoint = ws::endpoint_of(&ok).unwrap();
    assert_eq!((endpoint.service, endpoint.ping), (33, Duration::from_secs(90)));
    assert!(ws::endpoint_of(&json!({ "code": 0, "data": { "URL": "http://plain.example.invalid/ws" } })).is_err(), "only wss");
    let refused = ws::endpoint_of(&json!({ "code": 10014, "msg": "app secret invalid" })).unwrap_err();
    assert_eq!(refused.code, "CREDENTIALS_REJECTED");
}

use base64::Engine as _;

/// One long-connection session against a local WebSocket server speaking Lark's frames (no network): ready is called,
/// a card click's event is answered in its ack, a server ping gets a pong, and the server closing ends the session.
#[tokio::test]
async fn a_session_answers_events_in_their_ack_and_pings_with_a_pong() {
    use futures::{SinkExt, StreamExt};
    use prost::Message as _;
    use tokio_tungstenite::tungstenite::Message as Ws;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws?service_id=5", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let event = json!({ "header": { "event_type": "card.action.trigger" }, "event": {} });
        let frame = ws::Frame { seq_id: 3, log_id: 4, service: 5, method: ws::METHOD_DATA, headers: vec![ws::Header { key: "type".into(), value: "event".into() }], payload: Some(event.to_string().into_bytes()), ..Default::default() };
        socket.send(Ws::Binary(frame.encode_to_vec().into())).await.unwrap();
        let Some(Ok(Ws::Binary(ack))) = socket.next().await else { panic!("no ack") };
        let ack = ws::Frame::decode(ack.as_ref()).unwrap();
        let ping = ws::Frame { seq_id: 9, service: 5, method: ws::METHOD_CONTROL, headers: vec![ws::Header { key: "type".into(), value: "ping".into() }], ..Default::default() };
        socket.send(Ws::Binary(ping.encode_to_vec().into())).await.unwrap();
        let Some(Ok(Ws::Binary(pong))) = socket.next().await else { panic!("no pong") };
        socket.close(None).await.unwrap();
        (ack, ws::Frame::decode(pong.as_ref()).unwrap())
    });
    let endpoint = ws::Endpoint { url, service: 5, ping: Duration::from_secs(60) };
    let ready = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (r, s) = (Arc::clone(&ready), Arc::clone(&seen));
    let on_event = move |event: Value| -> ws::Answer {
        s.lock().unwrap().push(event);
        Box::pin(async { Some(json!({ "toast": { "type": "info", "content": "ok" } })) })
    };
    ws::session(&endpoint, &CancellationToken::new(), &move || r.store(true, Ordering::SeqCst), &on_event).await.unwrap();
    let (ack, pong) = server.await.unwrap();
    assert!(ready.load(Ordering::SeqCst));
    assert_eq!(seen.lock().unwrap()[0]["header"]["event_type"], "card.action.trigger");
    assert_eq!((ack.seq_id, ack.log_id, ack.method), (3, 4, ws::METHOD_DATA));
    let payload: Value = serde_json::from_slice(ack.payload.as_deref().unwrap()).unwrap();
    let answer: Value = serde_json::from_slice(&base64::engine::general_purpose::STANDARD.decode(payload["data"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(answer["toast"]["content"], "ok");
    assert_eq!((pong.seq_id, pong.method, pong.header("type")), (9, ws::METHOD_CONTROL, Some("pong")));
}
