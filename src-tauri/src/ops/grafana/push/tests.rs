//! 告警推送 against a mock Lark (`ops::http::mock`) and a private database file: never the real Lark or Grafana,
//! never ~/.penguin. Matching, the baseline, new → sent once, reminders, quiet hours, resolution after two clean reads
//! (a failed read never resolves), dedupe across restarts, unknown and nothing-sent results, the "你不在时" offer,
//! the owner-only commands, the AI's read, and export / import.
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{CallContext, Capability, ConfirmSummary, CALL};
use crate::bots::{Config, Draft};
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::tools::Gate;

const BASE: &str = "https://grafana.example.invalid";
/// 2026-11-26T10:00:00Z.
const T0: i64 = 1_795_687_200_000;
const MIN: i64 = 60_000;
const HOUR: i64 = 3_600_000;

fn lark(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    match (req.method.as_str(), path) {
        ("POST", p) if p.ends_with("down-FIXTURE") => Resp::text(502, "<html>Bad Gateway</html>"),
        ("POST", p) if p.starts_with("/open-apis/bot/v2/hook/") => Resp::json(200, json!({ "code": 0, "msg": "success", "data": {} })),
        _ => Resp::text(404, ""),
    }
}

fn hook(token: &str) -> String {
    format!("https://open.larksuite.com/open-apis/bot/v2/hook/{token}")
}

fn temp_db() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("pgpush-{}.sqlite3", uuid::Uuid::new_v4().simple()))
}

async fn setup() -> (Mock, Ctx) {
    let mock = serve(lark).await;
    let ctx = Ctx::test(temp_db(), &mock.url);
    (mock, ctx)
}

fn webhook_bot(ctx: &Ctx, token: &str, keyword: Option<&str>) -> String {
    let draft = Draft { name: "值班群机器人".into(), config: Config::Webhook { url: hook(token), secret: None, keyword: keyword.map(Into::into) } };
    bots::create(ctx, &draft).unwrap().id
}

fn rule(bot: &str) -> Rule {
    Rule {
        name: "严重告警 → 值班群".into(),
        enabled: true,
        mode: Mode::New,
        severities: vec![],
        folders: vec![],
        matchers: vec![],
        include_broken: false,
        bot_id: bot.into(),
        chat_id: None,
        chat_name: None,
        quiet: None,
        renotify_hours: 0,
        send_resolved: true,
        card: None,
    }
}

fn rfc(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339()
}

fn alert(fp: &str, name: &str, severity: &str, starts: i64) -> Value {
    json!({
        "fingerprint": fp,
        "labels": { "alertname": name, "severity": severity, "grafana_folder": "Aliyun-DataBase", "env": "prod-sg", "__alert_rule_uid__": format!("uid-{fp}") },
        "annotations": { "summary": format!("{name} 超过 80%") },
        "startsAt": rfc(starts),
        "updatedAt": rfc(starts),
        "status": { "state": "active", "silencedBy": [] },
    })
}

fn fired(items: &[Value]) -> Result<(Vec<Fired>, String), BridgeError> {
    Ok((items.iter().map(fired_of).collect(), BASE.into()))
}

fn clock(ms: i64) -> Clock {
    Clock { now_ms: ms, offset_secs: 0 }
}

/// The cards' titles Lark got, in order.
fn titles(mock: &Mock) -> Vec<String> {
    mock.requests().iter().filter(|r| r.method == "POST").map(|r| r.json()["card"]["header"]["title"]["content"].as_str().unwrap_or("").to_owned()).collect()
}

fn outcomes(ctx: &Ctx, id: &str) -> Vec<(String, String)> {
    log(ctx, id).unwrap().into_iter().rev().map(|l| (l.alert, l.outcome)).collect()
}

#[test]
fn a_rule_takes_alerts_by_severity_folder_labels_and_leaves_broken_monitoring_out() {
    let a = |labels: Value| fired_of(&json!({ "fingerprint": "f", "labels": labels, "startsAt": rfc(T0) }));
    let db = a(json!({ "alertname": "CPU", "severity": "Disaster", "grafana_folder": "DB", "env": "prod-sg" }));
    let mut r = rule("bot_x");
    assert!(matches(&r, &db), "an empty rule takes everything");
    r.severities = vec!["critical".into()];
    assert!(matches(&r, &db), "Disaster is critical, as the page words it");
    assert!(!matches(&r, &a(json!({ "alertname": "CPU", "severity": "warning" }))));
    r.folders = vec!["DB".into(), "K8s".into()];
    assert!(matches(&r, &db));
    assert!(!matches(&r, &a(json!({ "alertname": "CPU", "severity": "P1", "grafana_folder": "Other" }))));
    assert!(!matches(&r, &a(json!({ "alertname": "CPU", "severity": "P1" }))), "no folder is no match");
    r.matchers = vec![Matcher { key: "env".into(), op: "=~".into(), value: "prod-.*".into() }];
    assert!(matches(&r, &db));
    r.matchers = vec![Matcher { key: "env".into(), op: "=~".into(), value: "prod".into() }];
    assert!(!matches(&r, &db), "=~ matches the whole value");
    r.matchers = vec![Matcher { key: "team".into(), op: "=".into(), value: "".into() }];
    assert!(matches(&r, &db), "a missing label is empty");
    r.matchers = vec![Matcher { key: "env".into(), op: "=".into(), value: "prod-sg".into() }];
    assert!(matches(&r, &db));

    let broken = a(json!({ "alertname": "DatasourceError", "severity": "critical", "grafana_folder": "DB", "env": "prod-sg" }));
    assert!(matches(&r, &broken) && !takes(&r, &broken), "monitoring broken: left out by default");
    r.include_broken = true;
    assert!(takes(&r, &broken));
    let mut silenced = db.clone();
    silenced.alert.silenced = true;
    assert!(!takes(&r, &silenced));

    // What a rule may say.
    let ok = rule("bot_x");
    for (bad, why) in [
        (Rule { name: " ".into(), ..ok.clone() }, "name"),
        (Rule { severities: vec!["high".into()], ..ok.clone() }, "severity"),
        (Rule { matchers: vec![Matcher { key: "env".into(), op: "=~".into(), value: "(".into() }], ..ok.clone() }, "regex"),
        (Rule { matchers: vec![Matcher { key: "1x".into(), op: "=".into(), value: "a".into() }], ..ok.clone() }, "label"),
        (Rule { matchers: vec![Matcher { key: "env".into(), op: "!=".into(), value: "a".into() }], ..ok.clone() }, "op"),
        (Rule { quiet: Some(Quiet { start: "23:00".into(), end: "23:00".into() }), ..ok.clone() }, "quiet"),
        (Rule { quiet: Some(Quiet { start: "25:00".into(), end: "08:00".into() }), ..ok.clone() }, "quiet"),
        (Rule { renotify_hours: 2, ..ok.clone() }, "renotify"),
        (Rule { bot_id: "".into(), ..ok.clone() }, "bot"),
    ] {
        assert_eq!(checked(&bad).unwrap_err().code, "INVALID_ARGS", "{why}");
    }
    let fixed = checked(&Rule { name: "  x ".into(), severities: vec!["info".into(), "info".into()], ..ok }).unwrap();
    assert_eq!((fixed.name.as_str(), fixed.severities.len()), ("x", 1));
}

#[test]
fn quiet_hours_are_local_and_may_run_past_midnight() {
    let mut r = rule("bot_x");
    r.quiet = Some(Quiet { start: "23:00".into(), end: "08:00".into() });
    // 10:00 UTC is 18:00 at +08:00.
    assert!(!in_quiet(&r, &Clock { now_ms: T0, offset_secs: 8 * 3600 }));
    assert!(in_quiet(&r, &Clock { now_ms: T0 + 6 * HOUR, offset_secs: 8 * 3600 }), "00:00 local");
    assert!(!in_quiet(&r, &Clock { now_ms: T0 + 14 * HOUR, offset_secs: 8 * 3600 }), "08:00 local: over");
    r.quiet = Some(Quiet { start: "09:00".into(), end: "11:00".into() });
    assert!(in_quiet(&r, &clock(T0)));
}

#[tokio::test]
async fn the_first_read_is_a_baseline_and_a_new_alert_is_sent_once() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let saved = save(&ctx, None, None, &rule(&bot)).unwrap();
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[alert("old", "EIP 带宽", "critical", T0 - 72 * 24 * HOUR)]), &clock(T0)).await.unwrap();
    assert!(titles(&mock).is_empty(), "a baseline sends nothing");

    let now = [alert("old", "EIP 带宽", "critical", T0 - 72 * 24 * HOUR), alert("cpu", "MongoDB CPU 太高", "critical", T0 + 30_000)];
    poll(&ctx, &mut run, fired(&now), &clock(T0 + MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(&now), &clock(T0 + 2 * MIN)).await.unwrap();
    assert_eq!(titles(&mock), ["严重 · MongoDB CPU 太高"], "the old one never, the new one once");
    let card = &mock.requests()[0].json()["card"];
    assert_eq!(card["header"]["template"], "red");
    let text = card.to_string();
    assert!(text.contains("MongoDB CPU 太高 超过 80%") && text.contains("**开始**") && text.contains("**文件夹**　Aliyun-DataBase") && text.contains("**规则**　严重告警 → 值班群"), "{text}");
    assert!(text.contains("https://grafana.example.invalid/alerting/grafana/uid-cpu/view") && text.contains("在 Grafana 打开"));
    assert!(!text.contains("已知道") && !text.contains("静音"), "no button that needs Lark callbacks");
    assert_eq!(outcomes(&ctx, &saved.id), [("MongoDB CPU 太高".to_owned(), "sent".to_owned())]);
    let history = bots::history(&ctx, Some(&bot), None, None, &Default::default()).unwrap();
    assert_eq!((history.len(), history[0].summary.as_str(), history[0].direction.as_str()), (1, "告警推送：严重告警 → 值班群", "out"));
    assert_eq!((history[0].source.as_deref(), history[0].source_detail.as_deref()), (Some("grafana"), Some("严重告警 → 值班群")));
    assert_eq!(list(&ctx, &clock(T0 + 2 * MIN)).unwrap()[0].sent_today, 1);

    // A disabled rule sends nothing.
    save(&ctx, Some(&saved.id), Some(saved.revision), &Rule { enabled: false, ..rule(&bot) }).unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu2", "Disk", "warning", T0 + 2 * MIN)]), &clock(T0 + 3 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 1);
}

#[tokio::test]
async fn resolved_only_after_two_clean_reads_and_a_failed_read_never_resolves() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    save(&ctx, None, None, &rule(&bot)).unwrap();
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU", "warning", T0)]), &clock(T0 + MIN)).await.unwrap();
    let down = || Err(BridgeError::new("UNREACHABLE", "x", "x", true));
    for i in 2..6 {
        poll(&ctx, &mut run, down(), &clock(T0 + i * MIN)).await.unwrap();
    }
    assert_eq!(titles(&mock), ["警告 · CPU"], "failed reads resolve nothing");
    poll(&ctx, &mut run, fired(&[]), &clock(T0 + 6 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 1, "one clean read is not enough");
    poll(&ctx, &mut run, down(), &clock(T0 + 7 * MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(&[]), &clock(T0 + 8 * MIN)).await.unwrap();
    assert_eq!(titles(&mock), ["警告 · CPU", "已恢复 · CPU"]);
    assert_eq!(mock.requests()[1].json()["card"]["header"]["template"], "green");
    poll(&ctx, &mut run, fired(&[]), &clock(T0 + 9 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 2, "said once");
    // It fires again: a new firing, sent again.
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU", "warning", T0 + 10 * MIN)]), &clock(T0 + 10 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 3);
}

#[tokio::test]
async fn back_in_the_list_before_the_second_clean_read_is_not_resolved() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    save(&ctx, None, None, &Rule { send_resolved: true, ..rule(&bot) }).unwrap();
    let mut run = Run::default();
    let a = alert("cpu", "CPU", "warning", T0);
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(&[]), &clock(T0 + 2 * MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + 3 * MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(&[]), &clock(T0 + 4 * MIN)).await.unwrap();
    assert_eq!(titles(&mock), ["警告 · CPU"]);
}

#[tokio::test]
async fn reminders_come_at_the_interval_and_ongoing_rules_remind_of_old_alerts() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    save(&ctx, None, None, &Rule { renotify_hours: 1, ..rule(&bot) }).unwrap();
    save(&ctx, None, None, &Rule { name: "也提醒老问题".into(), mode: Mode::Ongoing, renotify_hours: 4, ..rule(&bot) }).unwrap();
    let old = alert("old", "Disk 满了", "warning", T0 - 24 * HOUR);
    let new = alert("cpu", "CPU", "critical", T0 + 30_000);
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&old)), &clock(T0)).await.unwrap();
    let both = [old.clone(), new.clone()];
    poll(&ctx, &mut run, fired(&both), &clock(T0 + MIN)).await.unwrap();
    assert_eq!(titles(&mock), ["严重 · CPU", "严重 · CPU"], "each rule sends the new one; no rule announces the old one");
    poll(&ctx, &mut run, fired(&both), &clock(T0 + 30 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 2, "not yet an hour");
    poll(&ctx, &mut run, fired(&both), &clock(T0 + 62 * MIN)).await.unwrap();
    assert_eq!(titles(&mock)[2..], ["严重 · CPU（还在响）"], "the hourly rule reminds once");
    poll(&ctx, &mut run, fired(&both), &clock(T0 + 63 * MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 3);
    poll(&ctx, &mut run, fired(&both), &clock(T0 + 4 * HOUR + MIN)).await.unwrap();
    let last: Vec<String> = titles(&mock)[3..].to_vec();
    assert!(last.contains(&"警告 · Disk 满了（还在响）".to_owned()), "ongoing: the old one, an interval after Penguin first saw it: {last:?}");
    assert!(last.contains(&"严重 · CPU（还在响）".to_owned()));
}

#[tokio::test]
async fn quiet_hours_hold_new_alerts_and_send_them_as_one_card_when_they_end() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let saved = save(&ctx, None, None, &Rule { quiet: Some(Quiet { start: "23:00".into(), end: "08:00".into() }), ..rule(&bot) }).unwrap();
    let night = T0 + 13 * HOUR; // 23:00 UTC
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(night)).await.unwrap();
    let a = alert("a", "CPU", "critical", night + 30_000);
    let b = alert("b", "Disk", "warning", night + 30_000);
    let gone = alert("c", "抖了一下", "warning", night + 30_000);
    poll(&ctx, &mut run, fired(&[a.clone(), b.clone(), gone.clone()]), &clock(night + MIN)).await.unwrap();
    assert!(titles(&mock).is_empty(), "held");
    assert_eq!(outcomes(&ctx, &saved.id).iter().filter(|(_, o)| o == "held").count(), 3);
    // One of them resolves during the night: it is not in the morning card.
    for i in 2..5 {
        poll(&ctx, &mut run, fired(&[a.clone(), b.clone()]), &clock(night + i * MIN)).await.unwrap();
    }
    let morning = night + 9 * HOUR + MIN; // 08:01
    poll(&ctx, &mut run, fired(&[a.clone(), b.clone()]), &clock(morning)).await.unwrap();
    assert_eq!(titles(&mock), ["安静时段攒下 2 条告警，还在响"]);
    let text = mock.requests()[0].json()["card"].to_string();
    assert!(text.contains("严重 · CPU") && text.contains("警告 · Disk") && !text.contains("抖了一下"), "{text}");
    assert_eq!(mock.requests()[0].json()["card"]["header"]["template"], "red", "coloured by the worst");
    poll(&ctx, &mut run, fired(&[a, b]), &clock(morning + MIN)).await.unwrap();
    assert_eq!(titles(&mock).len(), 1, "sent once");
}

#[tokio::test]
async fn what_was_sent_is_not_sent_again_after_a_restart() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    save(&ctx, None, None, &rule(&bot)).unwrap();
    let a = alert("cpu", "CPU", "critical", T0 + 30_000);
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + MIN)).await.unwrap();
    // Penguin restarts: a new run over the same database.
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + 10 * MIN)).await.unwrap();
    poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + 11 * MIN)).await.unwrap();
    assert_eq!(titles(&mock), ["严重 · CPU"]);
    assert!(digest_pending(&ctx, &run, &clock(T0 + 11 * MIN)).unwrap().is_empty(), "it began while Penguin was open");
}

#[tokio::test]
async fn an_unknown_result_is_recorded_and_never_retried_and_nothing_sent_is_tried_three_times() {
    let (mock, ctx) = setup().await;
    let down = webhook_bot(&ctx, "abcd-down-FIXTURE", None);
    let picky = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", Some("PENGUIN-KEYWORD"));
    let r1 = save(&ctx, None, None, &rule(&down)).unwrap();
    let r2 = save(&ctx, None, None, &Rule { name: "关键词不对".into(), ..rule(&picky) }).unwrap();
    let a = alert("cpu", "CPU", "critical", T0 + 30_000);
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    for i in 1..8 {
        poll(&ctx, &mut run, fired(std::slice::from_ref(&a)), &clock(T0 + i * MIN)).await.unwrap();
    }
    assert_eq!(mock.requests().len(), 1, "one post: the gateway's 502 is unknown, never sent again");
    assert_eq!(outcomes(&ctx, &r1.id), [("CPU".to_owned(), "unknown".to_owned())]);
    // A keyword the card lacks: nothing was sent, tried three times, then given up.
    let tries = outcomes(&ctx, &r2.id);
    assert_eq!(tries.len(), MAX_ATTEMPTS as usize);
    assert!(tries.iter().all(|(_, o)| o == "failed"));
    assert!(log(&ctx, &r2.id).unwrap()[0].error.as_ref().is_some_and(|e| e.code == "KEYWORD_MISMATCH"));
}

#[tokio::test]
async fn alerts_that_began_while_penguin_was_closed_are_offered_and_sent_only_when_asked() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let r1 = save(&ctx, None, None, &rule(&bot)).unwrap();
    let r2 = save(&ctx, None, None, &Rule { name: "第二条".into(), ..rule(&bot) }).unwrap();
    // Penguin last read Grafana an hour ago, then was closed.
    store::set_meta(&open(&ctx).unwrap(), LAST_POLL, T0 - HOUR).unwrap();
    let away = alert("away", "MongoDB CPU 太高", "critical", T0 - 30 * MIN);
    let old = alert("old", "EIP 带宽", "warning", T0 - 72 * 24 * HOUR);
    let broken = json!({ "fingerprint": "ds", "labels": { "alertname": "DatasourceError", "severity": "critical" }, "startsAt": rfc(T0 - 20 * MIN), "status": { "silencedBy": [] } });
    let now = [away.clone(), old.clone(), broken.clone()];
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&now), &clock(T0)).await.unwrap();
    assert!(titles(&mock).is_empty(), "offered, never sent unasked");
    let offers = digest_pending(&ctx, &run, &clock(T0)).unwrap();
    let mut ids: Vec<&str> = offers.iter().map(|o| o.rule_id.as_str()).collect();
    ids.sort_unstable();
    let mut want = [r1.id.as_str(), r2.id.as_str()];
    want.sort_unstable();
    assert_eq!(ids, want);
    assert_eq!(offers[0].alerts.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["MongoDB CPU 太高"], "not the 72-day one, not broken monitoring");

    let sent = digest_send(&ctx, &mut run, std::slice::from_ref(&r1.id), &clock(T0 + MIN)).await.unwrap();
    assert_eq!(sent, [DigestSent { rule_id: r1.id.clone(), outcome: "sent".into() }]);
    assert_eq!(titles(&mock), ["你不在时 · 1 条告警还在响"]);
    assert!(digest_pending(&ctx, &run, &clock(T0 + MIN)).unwrap().is_empty(), "answered: the offer is gone, for the other rule too");
    for i in 2..4 {
        poll(&ctx, &mut run, fired(&now), &clock(T0 + i * MIN)).await.unwrap();
    }
    assert_eq!(titles(&mock).len(), 1, "not sent again as new");
}

#[tokio::test]
async fn the_preview_says_what_each_firing_alert_would_get_and_sends_nothing() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let mut run = Run::default();
    let old = alert("old", "EIP 带宽", "warning", T0 - 72 * 24 * HOUR);
    let new = alert("cpu", "CPU", "critical", T0 + 30_000);
    let broken = json!({ "fingerprint": "ds", "labels": { "alertname": "DatasourceNoData", "severity": "critical" }, "startsAt": rfc(T0 + 20_000), "status": { "silencedBy": [] } });
    let mut silenced = alert("mute", "Mute", "info", T0 + 20_000);
    silenced["status"]["silencedBy"] = json!(["s1"]);
    poll(&ctx, &mut run, fired(std::slice::from_ref(&old)), &clock(T0)).await.unwrap();
    let all = [old, new, broken, silenced];
    poll(&ctx, &mut run, fired(&all), &clock(T0 + MIN)).await.unwrap();
    let list: Vec<Fired> = all.iter().map(fired_of).collect();
    let draft = rule(&bot);
    let verdicts = |r: &Rule, at: i64| preview(&ctx, None, r, &list, &clock(at)).unwrap().into_iter().map(|p| (p.name, p.verdict)).collect::<Vec<_>>();
    assert_eq!(verdicts(&draft, T0 + MIN), [("CPU".into(), Verdict::Send), ("EIP 带宽".into(), Verdict::Old), ("DatasourceNoData".into(), Verdict::Broken), ("Mute".into(), Verdict::Silenced)]);
    let quiet = Rule { quiet: Some(Quiet { start: "09:00".into(), end: "12:00".into() }), ..draft.clone() };
    assert_eq!(verdicts(&quiet, T0 + MIN)[0], ("CPU".into(), Verdict::Quiet));
    let ongoing = Rule { mode: Mode::Ongoing, renotify_hours: 4, severities: vec!["warning".into()], ..draft.clone() };
    assert_eq!(verdicts(&ongoing, T0 + MIN), [("EIP 带宽".into(), Verdict::Remind)]);
    assert!(mock.requests().is_empty(), "a preview sends nothing (there was no rule while polling)");
}

#[tokio::test]
async fn a_test_card_goes_through_the_chosen_bot_and_a_rule_needs_its_bots_destination() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let result = test_send(&ctx, &rule(&bot), BASE, &clock(T0)).await.unwrap();
    assert_eq!(result.status, "sent");
    assert_eq!(titles(&mock), ["严重 · 测试 · 严重告警 → 值班群"]);
    assert!(mock.requests()[0].json()["card"].to_string().contains("测试消息"));
    assert_eq!(bots::history(&ctx, Some(&bot), None, None, &Default::default()).unwrap()[0].summary, "告警推送：严重告警 → 值班群（测试）");
    assert!(log(&ctx, "push_none").unwrap().is_empty());
    // A webhook bot has no chats; a bot that is gone is refused.
    assert_eq!(save(&ctx, None, None, &Rule { chat_id: Some("oc_1".into()), ..rule(&bot) }).unwrap_err().code, "INVALID_ARGS");
    assert_eq!(save(&ctx, None, None, &rule("bot_gone")).unwrap_err().code, "INVALID_ARGS");
    // Revisions.
    let saved = save(&ctx, None, None, &rule(&bot)).unwrap();
    let again = save(&ctx, Some(&saved.id), Some(saved.revision), &Rule { name: "改名".into(), ..rule(&bot) }).unwrap();
    assert_eq!((again.revision, again.rule.name.as_str()), (2, "改名"));
    assert_eq!(save(&ctx, Some(&saved.id), Some(saved.revision), &rule(&bot)).unwrap_err().code, "CONFLICT");
    assert_eq!(delete(&ctx, &saved.id, 1).unwrap_err().code, "CONFLICT");
    delete(&ctx, &saved.id, 2).unwrap();
    assert_eq!(get(&ctx, &saved.id).unwrap_err().code, "NOT_FOUND");
}

#[tokio::test]
async fn the_owners_commands_refuse_inside_an_ai_call() {
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    CALL.scope(ctx, async {
        let codes = [
            commands::grafana_push_rules_list().unwrap_err().code,
            commands::grafana_push_rules_get("push_x".into()).unwrap_err().code,
            commands::grafana_push_rules_save(None, None, rule("bot_x")).unwrap_err().code,
            commands::grafana_push_rules_delete("push_x".into(), 1).unwrap_err().code,
            commands::grafana_push_rules_preview(None, rule("bot_x")).await.unwrap_err().code,
            commands::grafana_push_rules_test_send(rule("bot_x")).await.unwrap_err().code,
            commands::grafana_push_rules_log("push_x".into()).unwrap_err().code,
            commands::grafana_push_rules_digest_pending().await.unwrap_err().code,
            commands::grafana_push_rules_digest_send(vec![]).await.unwrap_err().code,
        ];
        assert!(codes.iter().all(|c| c == "OWNER_ONLY"), "{codes:?}");
    })
    .await;
}

#[derive(Default)]
struct FakeGate {
    deny: bool,
    asked: Mutex<Vec<String>>,
}

#[async_trait]
impl Gate for FakeGate {
    async fn check(&self, cap: &Capability, _site: Option<&str>, _env: Option<&str>, _summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push(cap.id());
        if self.deny {
            Err(BridgeError::denied(cap))
        } else {
            Ok(())
        }
    }
    fn refuses(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny
    }
}

#[tokio::test]
async fn the_ai_reads_rules_and_deliveries_without_a_credential_and_can_change_nothing() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    save(&ctx, None, None, &rule(&bot)).unwrap();
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU", "critical", T0 + 30_000)]), &clock(T0 + MIN)).await.unwrap();
    assert_eq!(mock.requests().len(), 1);

    let gate = FakeGate::default();
    let read = commands::call_read(json!({ "log_lines": 5 }), &gate, &ctx).await.unwrap();
    assert_eq!(gate.asked.lock().unwrap().as_slice(), ["grafana.read"]);
    let rule = &read["rules"][0];
    assert_eq!((rule["name"].as_str(), rule["bot"].as_str(), rule["enabled"].as_bool()), (Some("严重告警 → 值班群"), Some("值班群机器人"), Some(true)));
    assert_eq!(rule["recent_deliveries"][0]["outcome"], "sent");
    let text = read.to_string();
    assert!(!text.contains("FIXTURE-hook") && !text.contains("open.larksuite.com"), "no bot address: {text}");
    let denied = commands::call_read(json!({}), &FakeGate { deny: true, ..Default::default() }, &ctx).await.unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");

    // The one tool on the bridge reads; nothing creates, changes, enables or deletes a rule.
    crate::ai_bridge::registry::ensure_registered();
    let tools: Vec<&str> = crate::ai_bridge::registry::tools().iter().map(|t| t.name).filter(|n| n.starts_with("grafana_push")).collect();
    assert_eq!(tools, ["grafana_push_rules_read"]);
}

#[tokio::test]
async fn export_and_import_keep_each_rules_bot_and_bring_every_rule_back_off() {
    let (_mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let saved = save(&ctx, None, None, &rule(&bot)).unwrap();
    let conn = open(&ctx).unwrap();
    let out = export(&conn).unwrap();
    assert_eq!((out.len(), out[0].rule.enabled, out[0].rule.bot_id.as_str()), (1, true, bot.as_str()));

    // The file's bots must hold each rule's bot.
    let file_bots = crate::bots::export(&conn).unwrap().0;
    assert!(check_import(&out, Some(&file_bots)).is_ok());
    assert!(check_import(&out, Some(&[])).unwrap_err().contains("does not hold"));

    import(&conn, &out).unwrap();
    let back = store::rules(&conn).unwrap();
    assert_eq!((back[0].id.as_str(), back[0].rule.enabled, back[0].revision), (saved.id.as_str(), false, 2), "off, a new revision");

    // A rule whose bot is not here is refused.
    let other = Ctx::test(temp_db(), "http://127.0.0.1:9");
    assert!(import(&open(&other).unwrap(), &out).unwrap_err().contains("gone"));

    // The bots replaced without it: the rule is turned off.
    save(&ctx, Some(&saved.id), Some(2), &rule(&bot)).unwrap();
    bots::delete(&ctx, &bot, 1).unwrap();
    disable_orphans(&conn).unwrap();
    assert!(!store::rules(&conn).unwrap()[0].rule.enabled);
}

/// An app bot that listens: Lark's app API on the mock.
fn app_lark(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    match (req.method.as_str(), path) {
        ("POST", "/open-apis/auth/v3/tenant_access_token/internal") => Resp::json(200, json!({ "code": 0, "tenant_access_token": "t-FIXTURE", "expire": 7200 })),
        ("POST", "/open-apis/im/v1/messages") => Resp::json(200, json!({ "code": 0, "data": { "message_id": "om_alert" } })),
        _ => Resp::text(404, ""),
    }
}

/// The cards an app bot sent, in order.
fn app_cards(mock: &Mock) -> Vec<Value> {
    mock.requests().iter().filter(|r| r.path.starts_with("/open-apis/im/v1/messages")).map(|r| serde_json::from_str(r.json()["content"].as_str().unwrap()).unwrap()).collect()
}

#[tokio::test]
async fn known_and_mute_buttons_change_only_what_penguin_sends() {
    let mock = serve(app_lark).await;
    let ctx = Ctx::test(temp_db(), &mock.url);
    let config = |listen| Config::App { platform: bots::Platform::Lark, app_id: "cli_FIXTUREpush".into(), app_secret: "push-secret-FIXTURE".into(), listen };
    let bot = bots::create(&ctx, &Draft { name: "值班小助手".into(), config: config(false) }).unwrap();
    // Not listening: the card has no buttons it could not hear.
    let id = save(&ctx, None, None, &Rule { chat_id: Some("oc_duty".into()), renotify_hours: 1, ..rule(&bot.id) }).unwrap().id;
    assert!(!list(&ctx, &clock(T0)).unwrap()[0].bot_listens);
    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(&[alert("fp1", "MongoDB CPU", "critical", T0)]), &clock(T0 + MIN)).await.unwrap();
    assert!(!app_cards(&mock)[0].to_string().contains("已知道"));

    assert!(bots::store::set_listen(&ctx.conn().unwrap(), &bot.id, 1, &config(true)).unwrap());
    let bot = bots::get(&ctx, &bot.id).unwrap();
    assert!(list(&ctx, &clock(T0)).unwrap()[0].bot_listens);
    poll(&ctx, &mut run, fired(&[alert("fp1", "MongoDB CPU", "critical", T0), alert("fp2", "Redis 内存", "critical", T0 + 2 * MIN)]), &clock(T0 + 2 * MIN)).await.unwrap();
    let card = app_cards(&mock).pop().unwrap();
    let text = card.to_string();
    assert!(text.contains("Redis 内存") && text.contains("已知道") && text.contains("静音 1 小时") && text.contains(ONLY_PENGUIN), "{text}");
    let value = |a: &str, fp: &str, starts: i64| json!({ "penguin": "push", "a": a, "r": id, "f": fp, "s": rfc(starts) });
    let sent = mock.requests().len();

    // 已知道 on fp1: no more reminders for it (the rule reminds every hour).
    let acked = press(&ctx, &bot, &value("ack", "fp1", T0), "ou_alice", "oc_duty", T0 + 3 * MIN).unwrap();
    let answer = acked.answer.unwrap();
    assert!(answer["card"]["data"].to_string().contains("不会改 Grafana"));
    // 静音 1 小时 on fp2.
    press(&ctx, &bot, &value("mute", "fp2", T0 + 2 * MIN), "ou_alice", "oc_duty", T0 + 3 * MIN).unwrap();
    assert_eq!(mock.requests().len(), sent, "a button sends nothing anywhere: Grafana is never written");
    // 在 Penguin 里初诊: the card carries it; a click opens Penguin's Grafana at that alert (a penguin:// link handed to
    // the app, which starts 告警初诊 there). Only the clicker sees a toast: nothing goes to the group, the card stays.
    assert_eq!(text.contains(TRIAGE_BUTTON), TRIAGE_SHOWN, "hidden while Agent 任务 is: {text}");
    let opened = press(&ctx, &bot, &value("triage", "fp2", T0 + 2 * MIN), "ou_alice", "oc_duty", T0 + 3 * MIN).unwrap().answer.unwrap();
    assert!(opened.get("card").is_none(), "the card is not replaced: {opened}");
    assert!(opened["toast"]["content"].as_str().unwrap().contains("Penguin"), "{opened}");
    assert!(crate::ai_bridge::open_link::open_link_take().iter().any(|d| d.link == "penguin://open/grafana?alert=fp2"), "the link reached the app's queue");
    // Clicked again (by anyone in the group) within 3 minutes: Penguin is not brought forward or asked again.
    let again = press(&ctx, &bot, &value("triage", "fp2", T0 + 2 * MIN), "ou_bob", "oc_duty", T0 + 4 * MIN).unwrap().answer.unwrap();
    assert!(again["toast"]["content"].as_str().unwrap().contains("已经"), "{again}");
    assert!(!crate::ai_bridge::open_link::open_link_take().iter().any(|d| d.link == "penguin://open/grafana?alert=fp2"), "not handed over twice");
    // Once the run's longest time is over, a click opens it again.
    press(&ctx, &bot, &value("triage", "fp2", T0 + 2 * MIN), "ou_bob", "oc_duty", T0 + 3 * MIN + TRIAGE_AGAIN_MS + 1).unwrap();
    assert!(crate::ai_bridge::open_link::open_link_take().iter().any(|d| d.link == "penguin://open/grafana?alert=fp2"));
    assert_eq!(mock.requests().len(), sent, "初诊 sends nothing to Lark");
    // Another chat's click, or another bot's, changes nothing.
    assert!(press(&ctx, &bot, &value("mute", "fp1", T0), "ou_x", "oc_other", T0 + 3 * MIN).unwrap().answer.unwrap()["toast"]["content"].as_str().unwrap().contains("没有了"));

    let both = || fired(&[alert("fp1", "MongoDB CPU", "critical", T0), alert("fp2", "Redis 内存", "critical", T0 + 2 * MIN)]);
    poll(&ctx, &mut run, both(), &clock(T0 + 62 * MIN)).await.unwrap();
    assert_eq!(mock.requests().len(), sent, "fp1 acked, fp2 muted: nothing");
    poll(&ctx, &mut run, both(), &clock(T0 + 3 * MIN + 61 * MIN)).await.unwrap();
    let reminders: Vec<String> = app_cards(&mock).iter().skip(2).map(|c| c["header"]["title"]["content"].as_str().unwrap().to_owned()).collect();
    assert_eq!(reminders, ["严重 · Redis 内存（还在响）"], "the mute is over; the acked one stays quiet");
    let log: Vec<(String, String)> = outcomes(&ctx, &id).into_iter().filter(|(_, o)| o == "acked" || o == "muted").collect();
    assert_eq!(log, [("已知道 · MongoDB CPU".to_owned(), "acked".to_owned()), ("静音 1 小时 · Redis 内存".to_owned(), "muted".to_owned())]);
}

// --- a card template for the alerts ---------------------------------------------------------------

#[tokio::test]
async fn a_rule_sends_its_card_template_filled_from_the_alert_and_falls_back_when_it_is_gone() {
    let (mock, ctx) = setup().await;
    let bot = webhook_bot(&ctx, "0f1e2d3c-FIXTURE-hook", None);
    let doc = json!({ "header": { "title": "{{sev}} · {{what}}", "color": "red" }, "blocks": [
        { "type": "fields", "id": "f", "fields": [{ "key": "规则", "value": "{{rule}}" }, { "key": "状态", "value": "{{state}}" }] },
        { "type": "buttons", "id": "b", "buttons": [{ "text": "打开", "url": "{{go}}", "style": "primary" }] }
    ] });
    let t = bots::template_save(&ctx, &bots::TemplateDraft { id: None, name: "告警卡".into(), kind: "blocks".into(), body: json!({ "doc": doc, "examples": {} }) }).unwrap();
    let vars = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    // Every variable must be mapped, to a field the alert has.
    let half = Rule { card: Some(card::RuleCard { template_id: t.id.clone(), vars: vars(&[("sev", "severity")]) }), ..rule(&bot) };
    assert!(save(&ctx, None, None, &half).unwrap_err().message_zh.contains("what"));
    let wrong = Rule { card: Some(card::RuleCard { template_id: t.id.clone(), vars: vars(&[("sev", "severity"), ("what", "password"), ("rule", "rule"), ("state", "status"), ("go", "link")]) }), ..rule(&bot) };
    assert!(save(&ctx, None, None, &wrong).is_err());
    let gone = Rule { card: Some(card::RuleCard { template_id: "tpl_nope".into(), vars: vars(&[]) }), ..rule(&bot) };
    assert!(save(&ctx, None, None, &gone).is_err());
    let good = Rule { card: Some(card::RuleCard { template_id: t.id.clone(), vars: vars(&[("sev", "severity"), ("what", "name"), ("rule", "rule"), ("state", "status"), ("go", "link")]) }), ..rule(&bot) };
    save(&ctx, None, None, &good).unwrap();

    let mut run = Run::default();
    poll(&ctx, &mut run, fired(&[]), &clock(T0)).await.unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU {{x}}", "critical", T0 + 30_000)]), &clock(T0 + MIN)).await.unwrap();
    let card = mock.requests()[0].json()["card"].clone();
    assert_eq!(card["header"]["title"]["content"], "严重 · CPU { {x}}", "an alert's own braces never become a variable");
    assert_eq!(card["elements"][0]["fields"][1]["text"]["content"], "**状态**\n在响");
    assert_eq!(card["elements"][1]["actions"][0]["url"], format!("{BASE}/alerting/grafana/uid-cpu/view"));
    // A variable added to the template since the rule was saved: the built-in card goes, never a blank.
    let mut grown = bots::tools::find_template(&ctx, &t.id).unwrap();
    grown.body["doc"]["blocks"][0]["fields"][0]["value"] = json!("{{rule}} {{owner}}");
    bots::template_save(&ctx, &bots::TemplateDraft { id: Some(t.id.clone()), name: grown.name.clone(), kind: "blocks".into(), body: grown.body.clone() }).unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU {{x}}", "critical", T0 + 30_000), alert("disk", "DISK", "critical", T0 + 90_000)]), &clock(T0 + 2 * MIN)).await.unwrap();
    assert_eq!(mock.requests()[1].json()["card"]["header"]["title"]["content"], "严重 · DISK");
    // The template deleted: the built-in card still goes.
    bots::template_delete(&ctx, &t.id).unwrap();
    poll(&ctx, &mut run, fired(&[alert("cpu", "CPU {{x}}", "critical", T0 + 30_000), alert("disk", "DISK", "critical", T0 + 90_000), alert("mem", "MEM", "critical", T0 + 2 * MIN)]), &clock(T0 + 3 * MIN)).await.unwrap();
    assert_eq!(mock.requests()[2].json()["card"]["header"]["title"]["content"], "严重 · MEM");
}

#[test]
fn a_template_card_keeps_its_look_and_gets_penguins_buttons_when_the_bot_listens() {
    let doc: bots::blocks::CardDoc = serde_json::from_value(json!({ "header": { "title": "T", "color": "violet" }, "blocks": [{ "type": "markdown", "id": "m", "text": "x" }] })).unwrap();
    let m = Message::Blocks { doc, values: Default::default(), template_id: None };
    let snap = Snap { name: "n".into(), starts_at: rfc(T0), ..Snap::default() };
    let Message::RawCard { card } = with_buttons(&m, "push_1", &snap, "fp") else { panic!("raw card") };
    assert_eq!(card["header"]["template"], "violet");
    assert_eq!(card["elements"][1]["actions"].as_array().unwrap().len(), if TRIAGE_SHOWN { 3 } else { 2 });
}
