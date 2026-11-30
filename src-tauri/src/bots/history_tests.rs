//! 动态's source chip and its filters in Rust: every send records who caused it (你发的, Grafana 告警 with the rule,
//! AI 准备的 with the client, @ 指令, 重试; older lines 来源未知), and bot_history filters over all kept lines, page by
//! page, with the filter kept on 更早的. A mock Lark and a private database file only.
use std::sync::Arc;

use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{CallContext, Capability, ConfirmSummary, CALL};
use crate::ops::http::mock::{serve, Req, Resp};
use crate::ops::tools::Gate;

const HOOK: &str = "https://open.larksuite.com/open-apis/bot/v2/hook/0f1e2d3c-FIXTURE-hook";

fn lark(_req: &Req) -> Resp {
    Resp::json(200, json!({ "code": 0, "msg": "success", "data": {} }))
}

fn temp_db() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("pgbots-src-{}.sqlite3", uuid::Uuid::new_v4().simple()))
}

fn hook_bot(ctx: &Ctx) -> BotDetail {
    create(ctx, &Draft { name: "发布通知".into(), config: Config::Webhook { url: HOOK.into(), secret: None, keyword: None } }).unwrap()
}

fn hi() -> Message {
    Message::Text { text: "hi".into() }
}

struct Yes;

#[async_trait::async_trait]
impl Gate for Yes {
    async fn check(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>, _summary: ConfirmSummary) -> Result<(), BridgeError> {
        Ok(())
    }
    fn refuses(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
}

fn call_of(client: &str) -> Arc<CallContext> {
    Arc::new(CallContext { client: client.into(), tool: "bot_send", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() })
}

fn sources(ctx: &Ctx, bot: &str) -> Vec<(Option<String>, Option<String>)> {
    history(ctx, Some(bot), None, None, &Default::default()).unwrap().into_iter().rev().map(|h| (h.source, h.source_detail)).collect()
}

#[tokio::test]
async fn every_send_records_who_caused_it() {
    let mock = serve(lark).await;
    let ctx = Ctx::test(temp_db(), &mock.url);
    // Two bots: one takes at most five sends a second.
    let (bot, other) = (hook_bot(&ctx), hook_bot(&ctx));
    let args = json!({ "id": bot.id, "message": { "kind": "text", "text": "hi" } });
    let other_args = json!({ "id": other.id, "message": { "kind": "text", "text": "hi" } });

    // The owner's page (bot_send's command runs `run`), a test message, and 重试.
    tools::run("bot_send", args.clone(), &ctx).await.unwrap();
    test_send(&ctx, &bot.id, None, "test".into()).await.unwrap();
    tools::send_from(args.clone(), &ctx, Source::Retry).await.unwrap();
    // The AI, named by its client; the same command inside an AI call is the AI's too, never the owner's.
    CALL.scope(call_of("claude-code"), tools::call_tool("bot_send", other_args.clone(), &Yes, &ctx)).await.unwrap();
    CALL.scope(call_of("codex"), tools::send_from(other_args, &ctx, Source::Retry)).await.unwrap();
    // Another module's send (告警推送) names its rule.
    send_as(&ctx, &other.id, None, &hi(), Some("告警推送：严重告警".into()), Source::Grafana("严重告警".into())).await.unwrap();

    let s = |a: &str, b: Option<&str>| (Some(a.to_owned()), b.map(str::to_owned));
    assert_eq!(sources(&ctx, &bot.id), [s("owner", None), s("owner", None), s("retry", None)]);
    assert_eq!(sources(&ctx, &other.id), [s("ai", Some("claude-code")), s("ai", Some("codex")), s("grafana", Some("严重告警"))]);
    // bot_history shows it to the AI.
    let page = tools::call_tool("bot_history", json!({ "id": other.id, "limit": 1 }), &Yes, &ctx).await.unwrap();
    assert_eq!((page["entries"][0]["source"].clone(), page["entries"][0]["sourceDetail"].clone()), (json!("grafana"), json!("严重告警")));
}

#[test]
fn older_lines_are_source_unknown_except_commands_and_gaps_which_are_known() {
    let db = temp_db();
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch(
        "CREATE TABLE bot_history (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, at INTEGER NOT NULL, direction TEXT NOT NULL, destination TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, error TEXT, message_id TEXT);
         INSERT INTO bot_history (bot_id, at, direction, destination, summary, status) VALUES ('bot_a', 1, 'out', 'webhook', 'old', 'sent'), ('bot_a', 2, 'in', 'chat:oc_1', '构建状态', 'done'), ('bot_a', 3, 'gap', 'listen', '断线', 'closed');",
    )
    .unwrap();
    store::apply_schema(&conn).unwrap();
    store::apply_schema(&conn).unwrap();
    let rows = store::history(&conn, Some("bot_a"), 10, None, &Default::default()).unwrap();
    assert_eq!(rows.iter().rev().map(|h| h.source.as_deref()).collect::<Vec<_>>(), [None, Some("command"), Some("listen")]);
    let unknown = store::HistoryFilter { source: Some("unknown".into()), ..Default::default() };
    assert_eq!(store::history(&conn, None, 10, None, &unknown).unwrap().iter().map(|h| h.summary.as_str()).collect::<Vec<_>>(), ["old"]);
    drop(conn);
    let _ = std::fs::remove_file(db);
}

fn line(i: i64, direction: &str, status: &str, destination: &str, source: Option<&str>) -> HistoryEntry {
    HistoryEntry {
        bot_id: "bot_a".into(),
        at: 1_000 * i,
        direction: direction.into(),
        destination: destination.into(),
        summary: format!("line {i}"),
        status: status.into(),
        title: (i == 7).then(|| "Deploy NOTICE".into()),
        body: (i == 8).then(|| "支付回调 超时".into()),
        source: source.map(Into::into),
        ..Default::default()
    }
}

#[test]
fn the_filters_see_every_kept_line_and_older_pages_keep_them() {
    let db = temp_db();
    let conn = rusqlite::Connection::open(&db).unwrap();
    store::apply_schema(&conn).unwrap();
    for i in 1..=300 {
        let entry = match i {
            // Problems far past the newest page.
            3 | 5 => line(i, "out", if i == 3 { "failed" } else { "unknown" }, "chat:oc_2", Some("ai")),
            9 => line(i, "in", "failed", "chat:oc_1", Some("command")),
            _ => line(i, "out", "sent", "chat:oc_1", Some("owner")),
        };
        store::record(&conn, &entry, store::MAX_HISTORY).unwrap();
    }
    let ids = |f: &store::HistoryFilter, before: Option<i64>, limit: u32| store::history(&conn, Some("bot_a"), limit, before, f).unwrap().iter().map(|h| h.at / 1000).collect::<Vec<_>>();

    let problem = store::HistoryFilter { problem: true, ..Default::default() };
    assert_eq!(ids(&problem, None, 50), [9, 5, 3]);
    // 更早的 keeps the filter: the page after line 5 holds line 3 only.
    assert_eq!(ids(&problem, Some(5), 2), [3]);
    assert_eq!(ids(&store::HistoryFilter { direction: Some("in".into()), ..Default::default() }, None, 50), [9]);
    assert_eq!(ids(&store::HistoryFilter { destination: Some("chat:oc_2".into()), ..Default::default() }, None, 50), [5, 3]);
    assert_eq!(ids(&store::HistoryFilter { source: Some("ai".into()), ..Default::default() }, None, 50), [5, 3]);
    // A time range: since inclusive, until exclusive.
    assert_eq!(ids(&store::HistoryFilter { since: Some(4_000), until: Some(7_000), ..Default::default() }, None, 50), [6, 5, 4]);
    // Words in the summary, card title or body, any case.
    assert_eq!(ids(&store::HistoryFilter { query: Some("deploy notice".into()), ..Default::default() }, None, 50), [7]);
    assert_eq!(ids(&store::HistoryFilter { query: Some("回调".into()), ..Default::default() }, None, 50), [8]);
    // "%" and "_" are words, not patterns.
    assert!(ids(&store::HistoryFilter { query: Some("%".into()), ..Default::default() }, None, 50).is_empty());
    // Filters add up.
    assert_eq!(ids(&store::HistoryFilter { problem: true, source: Some("command".into()), ..Default::default() }, None, 50), [9]);
    drop(conn);
    let _ = std::fs::remove_file(db);
}

#[tokio::test]
async fn bot_history_takes_the_same_filters_and_checks_them() {
    let mock = serve(lark).await;
    let ctx = Ctx::test(temp_db(), &mock.url);
    let bot = hook_bot(&ctx);
    send(&ctx, &bot.id, None, &hi()).await.unwrap();
    send_as(&ctx, &bot.id, None, &hi(), Some("告警推送：x".into()), Source::Grafana("x".into())).await.unwrap();
    let run = |args: Value| tools::call_tool("bot_history", args, &Yes, &ctx);
    let page = run(json!({ "id": bot.id, "source": "grafana", "problem": false, "query": "告警", "since": 0, "until": 9_999_999_999_999i64, "destination": "webhook" })).await.unwrap();
    assert_eq!(page["entries"].as_array().unwrap().len(), 1);
    assert_eq!(run(json!({ "id": bot.id, "problem": true })).await.unwrap()["entries"], json!([]));
    for bad in [json!({ "source": "someone" }), json!({ "query": "x".repeat(201) }), json!({ "since": -1 }), json!({ "destination": "chat:a b" })] {
        assert_eq!(tools::run("bot_history", bad.clone(), &ctx).await.unwrap_err().code, "INVALID_ARGS", "{bad}");
    }
    let spec = tools::spec("bot_history").unwrap();
    crate::ai_bridge::schema::validate(&(spec.schema)(), &json!({ "source": "ai", "problem": true, "query": "x", "since": 1, "until": 2, "destination": "chat:oc_1" })).unwrap();
}
