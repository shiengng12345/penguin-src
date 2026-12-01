//! The bots against a mock Lark (`ops::http::mock`) and a private database file: never the real Lark, never
//! ~/.penguin. Addresses, signing, keywords, the token cache, profile and chats, sends and what is posted, unknown
//! results, the rate limit, Lark's codes in plain words, revisions, the bounded history, the owner-only commands,
//! the AI tools' permissions, and that no secret reaches an error.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;

use super::*;
use crate::ai_bridge::{CallContext, Capability, ConfirmSummary, CALL};
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::tools::Gate;

const APP_SECRET: &str = "app-secret-FIXTURE-0123456789";
const SHORT_SECRET: &str = "short-lived-FIXTURE-secret";
const TENANT_TOKEN: &str = "t-FIXTURE-tenant-token-abcdef";
const SIGN_SECRET: &str = "sign-secret-FIXTURE";
const HOOK: &str = "https://open.larksuite.com/open-apis/bot/v2/hook/0f1e2d3c-FIXTURE-hook";
const HOOK_TOKEN: &str = "0f1e2d3c-FIXTURE-hook";

fn lark(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    let body = req.json();
    match (req.method.as_str(), path) {
        ("POST", "/open-apis/auth/v3/tenant_access_token/internal") => match body["app_secret"].as_str() {
            Some(APP_SECRET) => Resp::json(200, json!({ "code": 0, "msg": "ok", "tenant_access_token": TENANT_TOKEN, "expire": 7200 })),
            Some(SHORT_SECRET) => Resp::json(200, json!({ "code": 0, "msg": "ok", "tenant_access_token": TENANT_TOKEN, "expire": 200 })),
            _ => Resp::json(400, json!({ "code": 10014, "msg": "app secret invalid" })),
        },
        ("GET", "/open-apis/bot/v3/info") => Resp::json(200, json!({ "code": 0, "msg": "ok", "bot": { "app_name": "值班小助手", "avatar_url": "https://example.invalid/a.png", "open_id": "ou_bot" } })),
        ("GET", "/open-apis/im/v1/chats") if req.path.contains("page_token=p2") => {
            Resp::json(200, json!({ "code": 0, "data": { "items": [{ "chat_id": "oc_2", "name": "值班群" }], "has_more": false, "page_token": "" } }))
        }
        ("GET", "/open-apis/im/v1/chats") => Resp::json(200, json!({ "code": 0, "data": { "items": [{ "chat_id": "oc_1", "name": "支付测试群", "avatar": "https://example.invalid/c.png" }], "has_more": true, "page_token": "p2" } })),
        ("POST", "/open-apis/im/v1/messages") => match body["receive_id"].as_str() {
            Some("oc_out") => Resp::json(400, json!({ "code": 230002, "msg": "Bot/User can NOT be out of the chat." })),
            Some("oc_expired") => Resp::json(400, json!({ "code": 99991663, "msg": "Invalid access token for authorization." })),
            _ => Resp::json(200, json!({ "code": 0, "msg": "success", "data": { "message_id": "om_1" } })),
        },
        ("POST", p) if p.starts_with("/open-apis/bot/v2/hook/") => {
            if p.ends_with("badsign-FIXTURE") {
                Resp::json(200, json!({ "code": 19021, "msg": "sign match fail or timestamp is not within one hour from current time" }))
            } else if p.ends_with("down-FIXTURE") {
                Resp::text(502, "<html><title>Bad Gateway</title></html>")
            } else {
                Resp::json(200, json!({ "code": 0, "msg": "success", "data": {} }))
            }
        }
        _ => Resp::text(404, ""),
    }
}

fn temp_db() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("pgbots-{}.sqlite3", uuid::Uuid::new_v4().simple()))
}

fn ctx(mock: &Mock) -> Ctx {
    Ctx::test(temp_db(), &mock.url)
}

fn webhook(name: &str, url: &str, secret: Option<&str>, keyword: Option<&str>) -> Draft {
    Draft { name: name.into(), config: Config::Webhook { url: url.into(), secret: secret.map(Into::into), keyword: keyword.map(Into::into) } }
}

fn app(secret: &str) -> Draft {
    Draft { name: "值班小助手".into(), config: Config::App { platform: Platform::Lark, app_id: "cli_FIXTUREa1b2".into(), app_secret: secret.into(), listen: false } }
}

fn text(t: &str) -> Message {
    Message::Text { text: t.into() }
}

fn chat(id: &str) -> Option<Target> {
    Some(Target { kind: TargetKind::Chat, id: id.into() })
}

fn count(mock: &Mock, path: &str) -> usize {
    mock.requests().iter().filter(|r| r.path.starts_with(path)).count()
}

const TOKEN_PATH: &str = "/open-apis/auth/v3/tenant_access_token/internal";

/// No secret of the fixtures in `text`.
fn assert_no_secret(text: &str) {
    for secret in [APP_SECRET, SHORT_SECRET, TENANT_TOKEN, SIGN_SECRET, HOOK_TOKEN, "badsign-FIXTURE"] {
        assert!(!text.contains(secret), "a secret leaked: {text}");
    }
}

#[test]
fn webhook_addresses_must_be_exactly_a_lark_or_feishu_group_bot() {
    for ok in [HOOK, "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef12-3456", "  https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh  ", "https://OPEN.LARKSUITE.COM/open-apis/bot/v2/hook/abcdefgh"] {
        assert!(webhook_url(ok).is_ok(), "{ok}");
    }
    for bad in [
        "http://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "https://open.larksuite.com.evil.example/open-apis/bot/v2/hook/abcdefgh",
        "https://evil.example/open-apis/bot/v2/hook/abcdefgh",
        "https://larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "https://user:pw@open.larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "https://user@open.larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "https://open.larksuite.com:8443/open-apis/bot/v2/hook/abcdefgh",
        "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh?x=1",
        "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh#f",
        "https://open.larksuite.com/open-apis/bot/v2/hook/",
        "https://open.larksuite.com/open-apis/bot/v2/hook/short",
        "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh/more",
        "https://open.larksuite.com/open-apis/bot/v1/hook/abcdefgh",
        "https://open.larksuite.com/open-apis/bot/v2/hook/%2e%2e%2fabcdefgh",
        "https://open.larksuite.com/open-apis/bot/v2/hook/abc defgh",
        "https:\\\\open.larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "open.larksuite.com/open-apis/bot/v2/hook/abcdefgh",
        "",
    ] {
        let e = webhook_url(bad).unwrap_err();
        assert_eq!(e.code, "NOT_LARK_WEBHOOK", "{bad}");
        assert!(e.message_zh.contains("地址不是 Lark/飞书 群机器人地址"));
    }
}

#[test]
fn the_webhook_signature_matches_the_known_vector() {
    // HMAC-SHA256 keyed "1599360473\ntest-secret" over nothing, base64 (computed independently).
    assert_eq!(sign(1599360473, "test-secret"), "wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=");
}

#[test]
fn a_card_is_built_into_lark_card_json() {
    let card = card("QAT 今晚发布", "red", "**中断** 5 分钟", &[Button { text: "Jenkins".into(), url: "https://jenkins.example.invalid/job/a".into() }, Button { text: "Penguin".into(), url: "https://example.invalid/p".into() }]);
    assert_eq!(
        card,
        json!({
            "config": { "wide_screen_mode": true },
            "header": { "template": "red", "title": { "tag": "plain_text", "content": "QAT 今晚发布" } },
            "elements": [
                { "tag": "div", "text": { "tag": "lark_md", "content": "**中断** 5 分钟" } },
                { "tag": "action", "actions": [
                    { "tag": "button", "text": { "tag": "plain_text", "content": "Jenkins" }, "type": "primary", "url": "https://jenkins.example.invalid/job/a" },
                    { "tag": "button", "text": { "tag": "plain_text", "content": "Penguin" }, "type": "default", "url": "https://example.invalid/p" },
                ] },
            ],
        })
    );
    // No body, no buttons: the header alone.
    assert_eq!(super::card("t", "grey", " ", &[])["elements"], json!([]));
    let bad = |m: Message| m.check().unwrap_err().code;
    assert_eq!(bad(Message::Card { title: "t".into(), color: "purple".into(), body: String::new(), buttons: vec![] }), "INVALID_ARGS");
    assert_eq!(bad(Message::Card { title: " ".into(), color: "blue".into(), body: String::new(), buttons: vec![] }), "INVALID_ARGS");
    assert_eq!(bad(Message::Card { title: "t".into(), color: "blue".into(), body: String::new(), buttons: vec![Button { text: "x".into(), url: "javascript:alert(1)".into() }] }), "INVALID_ARGS");
    assert_eq!(bad(Message::RawCard { card: json!([1]) }), "INVALID_ARGS");
    assert_eq!(bad(text("  ")), "INVALID_ARGS");
}

#[test]
fn lark_codes_are_said_in_the_owners_words() {
    let cases: [(i64, &str, &str); 9] = [
        (19021, "SIGN_MISMATCH", "签名不对"),
        (19024, "KEYWORD_MISMATCH", "关键词不匹配"),
        (99991663, "TOKEN_INVALID", "授权"),
        (99991661, "TOKEN_INVALID", "授权"),
        (230002, "BOT_NOT_ALLOWED", "机器人不在这个群"),
        (10014, "CREDENTIALS_REJECTED", "App ID 或 App Secret 不对"),
        (9499, "RATE_LIMITED", "发送太频繁"),
        (19001, "NOT_LARK_WEBHOOK", "地址不是 Lark/飞书 群机器人地址"),
        (12345, "LARK_ERROR", "12345"),
    ];
    for (code, id, words) in cases {
        let e = lark::code_error(code, "reason");
        assert_eq!(e.code, id, "{code}");
        assert!(e.message_zh.contains(words), "{code}: {}", e.message_zh);
        assert!(!e.message_en.is_empty());
    }
    assert!(lark::unknown("open.larksuite.com").message_zh.contains("发送结果未知"));
}

#[tokio::test]
async fn bots_are_created_changed_and_deleted_by_revision() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &webhook(" 发布通知 ", HOOK, Some(SIGN_SECRET), None)).unwrap();
    assert_eq!((bot.name.as_str(), bot.revision), ("发布通知", 1));
    // The owner's page gets it in full.
    assert_eq!(get(&ctx, &bot.id).unwrap().config, Config::Webhook { url: HOOK.into(), secret: Some(SIGN_SECRET.into()), keyword: None });
    // The list carries no credential.
    let list = serde_json::to_string(&store::list(&ctx.conn().unwrap()).unwrap()).unwrap();
    assert!(list.contains("发布通知"));
    assert_no_secret(&list);

    let changed = update(&ctx, &bot.id, 1, &webhook("发布", HOOK, None, Some("发布"))).unwrap();
    assert_eq!(changed.revision, 2);
    assert_eq!(update(&ctx, &bot.id, 1, &webhook("x", HOOK, None, None)).unwrap_err().code, "CONFLICT");
    assert_eq!(delete(&ctx, &bot.id, 1).unwrap_err().code, "CONFLICT");
    delete(&ctx, &bot.id, 2).unwrap();
    assert_eq!(get(&ctx, &bot.id).unwrap_err().code, "NOT_FOUND");
    assert_eq!(delete(&ctx, &bot.id, 2).unwrap_err().code, "NOT_FOUND");

    // What is refused before anything is stored.
    for draft in [webhook("x", "https://evil.example/open-apis/bot/v2/hook/abcdefgh", None, None), webhook("", HOOK, None, None), app(""), app("has space")] {
        assert!(create(&ctx, &draft).is_err());
    }
    // Lark ↔ Feishu needs the secret again.
    let a = create(&ctx, &app(APP_SECRET)).unwrap();
    let mut feishu = app(APP_SECRET);
    if let Config::App { platform, .. } = &mut feishu.config {
        *platform = Platform::Feishu;
    }
    assert_eq!(update(&ctx, &a.id, 1, &feishu).unwrap_err().code, "SECRET_REQUIRED");
    if let Config::App { app_secret, .. } = &mut feishu.config {
        *app_secret = "a-new-secret".into();
    }
    assert_eq!(update(&ctx, &a.id, 1, &feishu).unwrap().revision, 2);
    // A draft with a field nobody knows is refused.
    assert!(serde_json::from_value::<Draft>(json!({ "name": "x", "config": { "kind": "webhook", "url": HOOK, "extra": 1 } })).is_err());
}

#[tokio::test]
async fn the_tenant_token_is_kept_fetched_once_and_dropped_when_the_bot_changes() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    // Five at once: one fetch.
    let calls = (0..5).map(|_| profile(&ctx, &bot.id));
    for p in futures::future::join_all(calls).await {
        assert_eq!(p.unwrap(), Profile { name: "值班小助手".into(), avatar_url: Some("https://example.invalid/a.png".into()), open_id: Some("ou_bot".into()) });
    }
    assert_eq!(count(&mock, TOKEN_PATH), 1);
    profile(&ctx, &bot.id).await.unwrap();
    assert_eq!(count(&mock, TOKEN_PATH), 1, "kept while it lives");
    let info = mock.requests().into_iter().find(|r| r.path == "/open-apis/bot/v3/info").unwrap();
    assert_eq!(info.header("authorization"), Some(format!("Bearer {TENANT_TOKEN}").as_str()));

    // A change: the token goes with the old revision.
    update(&ctx, &bot.id, 1, &app(APP_SECRET)).unwrap();
    assert!(!tokens().lock().unwrap().contains_key(&bot.id));
    profile(&ctx, &bot.id).await.unwrap();
    assert_eq!(count(&mock, TOKEN_PATH), 2);
    // Deleting drops it too.
    delete(&ctx, &bot.id, 2).unwrap();
    assert!(!tokens().lock().unwrap().contains_key(&bot.id));

    // One that lives less than the refresh margin is fetched again each time.
    let short = create(&ctx, &app(SHORT_SECRET)).unwrap();
    profile(&ctx, &short.id).await.unwrap();
    profile(&ctx, &short.id).await.unwrap();
    assert_eq!(count(&mock, TOKEN_PATH), 4);
}

#[tokio::test]
async fn testing_an_app_bot_checks_its_credentials_and_a_webhook_sends_nothing() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let good = create(&ctx, &app(APP_SECRET)).unwrap();
    let result = test(&ctx, &good.id).await.unwrap();
    assert_eq!((result.status, result.checked), ("ok", "credentials"));
    let last = get(&ctx, &good.id).unwrap().last_test.unwrap();
    assert!(last.ok && last.ms.is_some(), "the test keeps how long Lark took");

    let bad = create(&ctx, &app("wrong-secret-FIXTURE")).unwrap();
    let result = test(&ctx, &bad.id).await.unwrap();
    let error = result.error.unwrap();
    assert_eq!(error.code, "CREDENTIALS_REJECTED");
    assert!(error.message_zh.contains("App ID 或 App Secret 不对"));
    assert!(!serde_json::to_string(&error).unwrap().contains("wrong-secret-FIXTURE"));
    assert!(!get(&ctx, &bad.id).unwrap().last_test.unwrap().ok);

    let before = mock.requests().len();
    let hook = create(&ctx, &webhook("群", HOOK, None, None)).unwrap();
    let result = test(&ctx, &hook.id).await.unwrap();
    assert_eq!((result.status, result.checked), ("ok", "address"));
    assert_eq!(mock.requests().len(), before, "a webhook test sends nothing");
    assert_eq!(get(&ctx, &hook.id).unwrap().last_test.and_then(|t| t.ms), None, "nothing was asked of Lark");
    let sent = test_send(&ctx, &hook.id, None, "Penguin 测试".into()).await.unwrap();
    assert_eq!(sent.status, "sent");
    assert!(get(&ctx, &hook.id).unwrap().last_test.unwrap().ms.is_some());
    assert_eq!(profile(&ctx, &hook.id).await.unwrap_err().code, "NOT_APP_BOT");
}

#[tokio::test]
async fn chats_come_page_by_page() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let first = chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(first, ChatPage { items: vec![Chat { chat_id: "oc_1".into(), name: "支付测试群".into(), avatar_url: Some("https://example.invalid/c.png".into()) }], page_token: Some("p2".into()), has_more: true, read_at: first.read_at });
    let second = chats(&ctx, &bot.id, first.page_token.as_deref(), false).await.unwrap();
    assert_eq!((second.items[0].chat_id.as_str(), second.has_more, second.page_token), ("oc_2", false, None));
    assert!(mock.requests().iter().any(|r| r.path == "/open-apis/im/v1/chats?page_size=100&page_token=p2"));
}

#[tokio::test]
async fn an_app_bot_posts_exactly_the_message_and_records_it() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let sent = send(&ctx, &bot.id, chat("oc_1"), &text("hello \"team\"")).await.unwrap();
    assert_eq!(sent, SendResult { status: "sent", message_id: Some("om_1".into()), error: None });
    let post = mock.requests().into_iter().find(|r| r.path.starts_with("/open-apis/im/v1/messages")).unwrap();
    assert_eq!(post.path, "/open-apis/im/v1/messages?receive_id_type=chat_id");
    assert_eq!(post.header("authorization"), Some(format!("Bearer {TENANT_TOKEN}").as_str()));
    assert_eq!(post.json(), json!({ "receive_id": "oc_1", "msg_type": "text", "content": "{\"text\":\"hello \\\"team\\\"\"}" }));

    let card_message = Message::Card { title: "发布".into(), color: "blue".into(), body: "b".into(), buttons: vec![] };
    send(&ctx, &bot.id, Some(Target { kind: TargetKind::User, id: "ou_x".into() }), &card_message).await.unwrap();
    let post = mock.requests().into_iter().rfind(|r| r.path.starts_with("/open-apis/im/v1/messages")).unwrap();
    assert_eq!(post.path, "/open-apis/im/v1/messages?receive_id_type=open_id");
    assert_eq!(post.json(), json!({ "receive_id": "ou_x", "msg_type": "interactive", "content": card("发布", "blue", "b", &[]).to_string() }));

    // Lark refuses: failed, in plain words, in the history.
    let refused = send(&ctx, &bot.id, chat("oc_out"), &text("x")).await.unwrap();
    assert_eq!((refused.status, refused.error.as_ref().unwrap().code.as_str()), ("failed", "BOT_NOT_ALLOWED"));
    let history = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap();
    assert_eq!(history.iter().map(|h| (h.status.as_str(), h.destination.as_str())).collect::<Vec<_>>(), [("failed", "chat:oc_out"), ("sent", "user:ou_x"), ("sent", "chat:oc_1")]);
    assert_eq!((history[1].summary.as_str(), history[2].message_id.as_deref()), ("卡片 · 发布", Some("om_1")));
    // The timeline draws each line as the group saw it: a card's title, body and colour; a text's words.
    assert_eq!((history[1].title.as_deref(), history[1].body.as_deref(), history[1].color.as_deref()), (Some("发布"), Some("b"), Some("blue")));
    assert_eq!((history[2].title.as_deref(), history[2].body.as_deref(), history[2].color.as_deref()), (None, Some("hello \"team\""), None));
    assert!(history.iter().all(|h| h.direction == "out"));

    // A token Lark no longer takes is dropped (and the send is not retried).
    let before = count(&mock, "/open-apis/im/v1/messages");
    let expired = send(&ctx, &bot.id, chat("oc_expired"), &text("x")).await.unwrap();
    assert_eq!(expired.error.unwrap().code, "TOKEN_INVALID");
    assert_eq!(count(&mock, "/open-apis/im/v1/messages"), before + 1);
    assert!(!tokens().lock().unwrap().contains_key(&bot.id));
    // An app bot needs a destination.
    assert_eq!(send(&ctx, &bot.id, None, &text("x")).await.unwrap_err().code, "INVALID_ARGS");
}

#[tokio::test]
async fn a_webhook_posts_a_signed_card_and_refuses_without_its_keyword() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &webhook("群", HOOK, Some(SIGN_SECRET), Some("发布"))).unwrap();
    let before = mock.requests().len();
    let e = send(&ctx, &bot.id, None, &text("hello")).await.unwrap_err();
    assert_eq!(e.code, "KEYWORD_MISMATCH");
    assert!(e.message_zh.contains("关键词不匹配"));
    assert_eq!(mock.requests().len(), before, "refused before sending");
    assert!(history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap().is_empty());

    let message = Message::Card { title: "QAT".into(), color: "orange".into(), body: "今晚发布".into(), buttons: vec![] };
    assert_eq!(send(&ctx, &bot.id, None, &message).await.unwrap().status, "sent");
    let post = mock.requests().pop().unwrap();
    assert_eq!(post.path, format!("/open-apis/bot/v2/hook/{HOOK_TOKEN}"));
    let body = post.json();
    let timestamp: i64 = body["timestamp"].as_str().unwrap().parse().unwrap();
    assert!((store::now_ms() / 1000 - timestamp).abs() < 60);
    assert_eq!(body, json!({ "msg_type": "interactive", "card": card("QAT", "orange", "今晚发布", &[]), "timestamp": timestamp.to_string(), "sign": sign(timestamp, SIGN_SECRET) }));
    assert!(post.header("authorization").is_none());
    // A webhook sends only to its own group.
    assert_eq!(send(&ctx, &bot.id, chat("oc_1"), &text("发布")).await.unwrap_err().code, "INVALID_ARGS");

    // Unsigned text: no timestamp, no sign.
    let plain = create(&ctx, &webhook("p", HOOK, None, None)).unwrap();
    send(&ctx, &plain.id, None, &text("hi")).await.unwrap();
    assert_eq!(mock.requests().pop().unwrap().json(), json!({ "msg_type": "text", "content": { "text": "hi" } }));

    // A wrong signature, in plain words, with no secret in it.
    let badsign = create(&ctx, &webhook("b", "https://open.larksuite.com/open-apis/bot/v2/hook/badsign-FIXTURE", Some(SIGN_SECRET), None)).unwrap();
    let result = send(&ctx, &badsign.id, None, &text("hi")).await.unwrap();
    let error = result.error.unwrap();
    assert_eq!((result.status, error.code.as_str()), ("failed", "SIGN_MISMATCH"));
    assert!(error.message_zh.contains("签名不对"));
    assert_no_secret(&serde_json::to_string(&error).unwrap());
}

#[tokio::test]
async fn a_send_without_an_answer_is_unknown_recorded_and_never_retried() {
    // Accepts, reads, never answers.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let accepted = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&accepted);
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            seen.fetch_add(1, Ordering::SeqCst);
            held.push(socket);
        }
    });
    let mut ctx = Ctx::test(temp_db(), &url);
    ctx.send_timeout = Duration::from_millis(300);
    let bot = create(&ctx, &webhook("群", HOOK, None, None)).unwrap();
    let result = send(&ctx, &bot.id, None, &text("hi")).await.unwrap();
    assert_eq!(result.status, "unknown");
    let error = result.error.unwrap();
    assert_eq!(error.code, "UNKNOWN_RESULT");
    assert!(error.message_zh.contains("发送结果未知"));
    assert_no_secret(&serde_json::to_string(&error).unwrap());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(accepted.load(Ordering::SeqCst), 1, "not retried");
    let history = history(&ctx, Some(&bot.id), None, None, &Default::default()).unwrap();
    assert_eq!((history.len(), history[0].status.as_str()), (1, "unknown"));

    // A gateway error with no Lark answer: unknown too.
    let mock = serve(lark).await;
    let ctx = self::ctx(&mock);
    let down = create(&ctx, &webhook("d", "https://open.larksuite.com/open-apis/bot/v2/hook/down-FIXTURE", None, None)).unwrap();
    assert_eq!(send(&ctx, &down.id, None, &text("hi")).await.unwrap().status, "unknown");

    // Never connected: failed (nothing went out), no secret in the words.
    let ctx = Ctx::test(temp_db(), "http://127.0.0.1:1");
    let bot = create(&ctx, &webhook("x", HOOK, None, None)).unwrap();
    let result = send(&ctx, &bot.id, None, &text("hi")).await.unwrap();
    assert_eq!(result.status, "failed");
    let error = result.error.unwrap();
    assert!(error.code == "UNREACHABLE" || error.code.starts_with("SASE_"), "{error:?}");
    assert_no_secret(&serde_json::to_string(&error).unwrap());
    let app_bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let error = send(&ctx, &app_bot.id, chat("oc_1"), &text("hi")).await.unwrap_err();
    assert_no_secret(&serde_json::to_string(&error).unwrap());
}

#[tokio::test]
async fn a_bot_sends_at_most_five_a_second() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &webhook("群", HOOK, None, None)).unwrap();
    for _ in 0..5 {
        assert_eq!(send(&ctx, &bot.id, None, &text("hi")).await.unwrap().status, "sent");
    }
    let e = send(&ctx, &bot.id, None, &text("hi")).await.unwrap_err();
    assert_eq!(e.code, "RATE_LIMITED");
    assert!(e.message_zh.contains("发送太频繁"));
    assert_eq!(count(&mock, "/open-apis/bot/v2/hook/"), 5);
    // Another bot has its own allowance.
    let other = create(&ctx, &webhook("二", HOOK, None, None)).unwrap();
    assert_eq!(send(&ctx, &other.id, None, &text("hi")).await.unwrap().status, "sent");
}

#[tokio::test]
async fn the_history_keeps_the_newest_lines_pages_back_and_goes_with_its_bot() {
    let mock = serve(lark).await;
    let mut ctx = ctx(&mock);
    ctx.keep_history = 3;
    let bot = create(&ctx, &webhook("群", HOOK, None, None)).unwrap();
    for i in 0..5 {
        send(&ctx, &bot.id, None, &text(&format!("m{i}"))).await.unwrap();
    }
    let all = history(&ctx, None, None, None, &Default::default()).unwrap();
    assert_eq!(all.iter().map(|h| h.summary.as_str()).collect::<Vec<_>>(), ["m4", "m3", "m2"]);
    let older = history(&ctx, Some(&bot.id), Some(10), Some(all[0].id), &Default::default()).unwrap();
    assert_eq!(older.iter().map(|h| h.summary.as_str()).collect::<Vec<_>>(), ["m3", "m2"]);
    assert_eq!(history(&ctx, None, Some(1), None, &Default::default()).unwrap().len(), 1);
    delete(&ctx, &bot.id, 1).unwrap();
    assert!(history(&ctx, None, None, None, &Default::default()).unwrap().is_empty());
}

#[test]
fn an_older_history_gains_the_card_columns_and_its_lines_still_read() {
    let db = temp_db();
    let conn = rusqlite::Connection::open(&db).unwrap();
    // bot_history as it first shipped, with one line in it.
    conn.execute_batch(
        "CREATE TABLE bot_history (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, at INTEGER NOT NULL, direction TEXT NOT NULL, destination TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, error TEXT, message_id TEXT);
         INSERT INTO bot_history (bot_id, at, direction, destination, summary, status) VALUES ('bot_a', 1, 'out', 'webhook', '卡片 · 旧的', 'sent');",
    )
    .unwrap();
    store::apply_schema(&conn).unwrap();
    store::apply_schema(&conn).unwrap(); // twice: nothing changes
    let old = store::history(&conn, Some("bot_a"), 10, None, &Default::default()).unwrap();
    assert_eq!((old[0].summary.as_str(), old[0].title.as_deref(), old[0].body.as_deref(), old[0].color.as_deref()), ("卡片 · 旧的", None, None, None));
    let line = HistoryEntry { bot_id: "bot_a".into(), at: 2, direction: "out".into(), destination: "webhook".into(), summary: "卡片 · 新".into(), status: "sent".into(), title: Some("新".into()), body: Some("正文".into()), color: Some("red".into()), ..Default::default() };
    store::record(&conn, &line, store::MAX_HISTORY).unwrap();
    let both = store::history(&conn, Some("bot_a"), 10, None, &Default::default()).unwrap();
    assert_eq!((both[0].title.as_deref(), both[0].body.as_deref(), both[0].color.as_deref()), (Some("新"), Some("正文"), Some("red")));
    drop(conn);
    let _ = std::fs::remove_file(db);
}

#[test]
fn a_history_line_keeps_a_bounded_body() {
    let long = "字".repeat(MAX_HISTORY_BODY + 50);
    let (title, body, color) = Message::Card { title: "t".into(), color: "green".into(), body: long, buttons: vec![] }.parts();
    assert_eq!((title.as_deref(), body.map(|b| b.chars().count()), color.as_deref()), (Some("t"), Some(MAX_HISTORY_BODY), Some("green")));
}

#[tokio::test]
async fn templates_are_checked_saved_and_deleted() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let draft = TemplateDraft { id: None, name: "通知".into(), kind: "card".into(), body: json!({ "title": "通知", "color": "blue", "body": "…", "buttons": [] }) };
    let saved = template_save(&ctx, &draft).unwrap();
    let again = template_save(&ctx, &TemplateDraft { id: Some(saved.id.clone()), name: "通知 2".into(), ..draft.clone() }).unwrap();
    assert_eq!((again.created_at, again.name.as_str()), (saved.created_at, "通知 2"));
    assert_eq!(store::templates(&ctx.conn().unwrap()).unwrap().len(), 1);
    assert!(template_save(&ctx, &TemplateDraft { kind: "card".into(), body: json!({ "title": "x", "color": "pink" }), ..draft.clone() }).is_err());
    assert!(template_save(&ctx, &TemplateDraft { kind: "video".into(), ..draft.clone() }).is_err());
    template_delete(&ctx, &saved.id).unwrap();
    assert!(store::templates(&ctx.conn().unwrap()).unwrap().is_empty());
}

#[tokio::test]
async fn the_owners_commands_refuse_inside_an_ai_call() {
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    CALL.scope(ctx, async {
        let draft = || webhook("x", HOOK, None, None);
        let tpl = TemplateDraft { id: None, name: "t".into(), kind: "text".into(), body: json!({ "text": "x" }) };
        let codes = [
            commands::bot_get("bot_x".into()).unwrap_err().code,
            commands::bot_create(draft()).unwrap_err().code,
            commands::bot_update("bot_x".into(), 1, draft()).unwrap_err().code,
            commands::bot_delete("bot_x".into(), 1).unwrap_err().code,
            commands::bot_test("bot_x".into()).await.unwrap_err().code,
            commands::bot_test_send("bot_x".into(), None, "x".into()).await.unwrap_err().code,
            commands::bot_profile("bot_x".into()).await.unwrap_err().code,
            commands::bot_chats("bot_x".into(), None, None).await.unwrap_err().code,
            commands::bot_templates_list().unwrap_err().code,
            commands::bot_template_save(tpl).unwrap_err().code,
            commands::bot_template_delete("tpl_x".into()).unwrap_err().code,
        ];
        assert!(codes.iter().all(|c| c == "OWNER_ONLY"), "{codes:?}");
    })
    .await;
}

type Asked = (String, ConfirmSummary);

#[derive(Default)]
struct FakeGate {
    deny: bool,
    asked: Mutex<Vec<Asked>>,
}

#[async_trait]
impl Gate for FakeGate {
    async fn check(&self, cap: &Capability, _site: Option<&str>, _env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push((cap.id(), summary));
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

#[test]
fn the_ai_may_list_and_read_history_and_must_ask_to_send_and_nothing_else() {
    let expected = [("bot_list", "bot.list", "allow"), ("bot_history", "bot.history", "allow"), ("bot_send", "bot.send", "ask"), ("bot_preview", "bot.list", "allow"), ("bot_list_chats", "bot.list", "allow"), ("bot_list_templates", "bot.list", "allow"), ("bot_card_template_read", "bot.list", "allow"), ("bot_card_from_history", "bot.history", "allow"), ("bot_card_preview", "bot.list", "allow"), ("bot_card_template_save", "bot.template_edit", "ask")];
    assert_eq!(tools::TOOLS.len(), expected.len());
    for (name, cap, default) in expected {
        let spec = tools::spec(name).unwrap();
        assert_eq!((spec.cap.id().as_str(), spec.cap.default.as_str(), spec.cap.needs_site), (cap, default, false), "{name}");
        crate::ai_bridge::schema::validate(&(spec.schema)(), &(spec.example)()).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    crate::ai_bridge::registry::ensure_registered();
    let bot_tools: Vec<&str> = crate::ai_bridge::registry::tools().iter().filter(|t| t.cap.module == "bot").map(|t| t.name).collect();
    assert_eq!(bot_tools, ["bot_list", "bot_history", "bot_send", "bot_preview", "bot_list_chats", "bot_list_templates", "bot_card_template_read", "bot_card_from_history", "bot_card_preview", "bot_card_template_save"], "no AI create, change, delete, test, rule edit, or credential read; templates: save (asks), never delete");
}

#[tokio::test]
async fn an_ai_send_asks_with_the_bot_the_place_and_the_exact_text_and_a_refusal_sends_nothing() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let args = json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "message": { "kind": "text", "text": "今晚 22:00 发布" } });

    let deny = FakeGate { deny: true, ..Default::default() };
    assert_eq!(tools::call_tool("bot_send", args.clone(), &deny, &ctx).await.unwrap_err().code, "PERMISSION_DENIED");
    assert!(mock.requests().is_empty(), "a refused send reaches nothing");

    let gate = FakeGate::default();
    let result = tools::call_tool("bot_send", args.clone(), &gate, &ctx).await.unwrap();
    assert_eq!(result["status"], "sent");
    {
        let asked = gate.asked.lock().unwrap();
        let (cap, summary) = &asked[0];
        assert_eq!(cap, "bot.send");
        assert_eq!(summary.target, "值班小助手 → 群 oc_1");
        assert_eq!(summary.operation, "发文字：今晚 22:00 发布");
        assert!(summary.never_remember);
    }
    let card = json!({ "id": bot.id, "target": { "kind": "user", "id": "ou_x" }, "message": { "kind": "card", "title": "发布通知", "color": "green", "body": "b" } });
    let gate = FakeGate::default();
    tools::call_tool("bot_send", card, &gate, &ctx).await.unwrap();
    {
        let asked = gate.asked.lock().unwrap();
        assert_eq!((asked[0].1.target.as_str(), asked[0].1.operation.as_str()), ("值班小助手 → 个人 ou_x", "发卡片：发布通知"));
    }

    // The UI's command runs the same operation.
    let ui = tools::run("bot_send", args, &ctx).await.unwrap();
    assert_eq!(ui["status"], "sent");
}

#[tokio::test]
async fn bots_made_in_the_same_millisecond_list_in_the_order_they_were_made() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let conn = ctx.conn().unwrap();
    let config = |url: &str| webhook("x", url, None, None).config;
    // Ids sort against creation order: only the insertion order can put them right.
    store::insert(&conn, "bot_z", "first", &config(HOOK), 1, 7).unwrap();
    store::insert(&conn, "bot_a", "second", &config(HOOK), 1, 7).unwrap();
    let names: Vec<String> = store::list(&conn).unwrap().into_iter().map(|bot| bot.name).collect();
    assert_eq!(names, ["first", "second"]);
}

#[tokio::test]
async fn the_ai_reads_bots_and_history_without_a_secret() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let hook = create(&ctx, &webhook("发布通知", HOOK, Some(SIGN_SECRET), None)).unwrap();
    create(&ctx, &app(APP_SECRET)).unwrap();
    send(&ctx, &hook.id, None, &text("hi")).await.unwrap();
    let gate = FakeGate::default();
    let list = tools::call_tool("bot_list", json!({}), &gate, &ctx).await.unwrap();
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[1]["platform"], "lark");
    let history = tools::call_tool("bot_history", json!({ "limit": 5 }), &gate, &ctx).await.unwrap();
    assert_eq!((history["entries"][0]["status"].clone(), history["nextCursor"].clone()), (json!("sent"), Value::Null));
    for text in [list.to_string(), history.to_string()] {
        assert_no_secret(&text);
        assert!(!text.contains("cli_FIXTURE"), "no App ID either");
    }
    assert_eq!(gate.asked.lock().unwrap().iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>(), ["bot.list", "bot.history"]);
}

/// bot_preview: what bot_send would post, rendered and checked, nothing sent and nobody asked beyond a read.
#[tokio::test]
async fn a_preview_shows_the_exact_body_without_sending_or_asking_to_send() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let a = create(&ctx, &app(APP_SECRET)).unwrap();
    let hook = create(&ctx, &webhook("发布通知", HOOK, Some(SIGN_SECRET), Some("发布"))).unwrap();
    let gate = FakeGate::default();
    let out = tools::call_tool("bot_preview", json!({ "id": a.id, "target": { "kind": "chat", "id": "oc_1" }, "message": { "kind": "text", "text": "今晚 22:00 发布" } }), &gate, &ctx).await.unwrap();
    assert_eq!(out["body"], json!({ "receive_id": "oc_1", "msg_type": "text", "content": "{\"text\":\"今晚 22:00 发布\"}" }));
    assert_eq!((out["destination"].clone(), out["signedAtSend"].clone()), (json!("chat:oc_1"), json!(false)));
    let signed = tools::call_tool("bot_preview", json!({ "id": hook.id, "message": { "kind": "card", "title": "发布通知", "color": "green", "body": "b" } }), &gate, &ctx).await.unwrap();
    assert_eq!((signed["body"]["msg_type"].clone(), signed["body"]["card"]["header"]["title"]["content"].clone(), signed["signedAtSend"].clone()), (json!("interactive"), json!("发布通知"), json!(true)));
    assert!(signed["body"].get("sign").is_none() && signed["body"].get("timestamp").is_none());
    assert_no_secret(&signed.to_string());
    assert!(!signed.to_string().contains(HOOK), "the webhook address is not shown");
    // bot_send's own checks: a webhook bot's keyword, an app bot's target.
    assert_eq!(tools::call_tool("bot_preview", json!({ "id": hook.id, "message": { "kind": "text", "text": "hello" } }), &gate, &ctx).await.unwrap_err().code, "KEYWORD_MISMATCH");
    assert_eq!(tools::call_tool("bot_preview", json!({ "id": a.id, "message": { "kind": "text", "text": "hello" } }), &gate, &ctx).await.unwrap_err().code, "INVALID_ARGS");
    assert!(mock.requests().is_empty(), "nothing reaches Lark");
    assert!(gate.asked.lock().unwrap().iter().all(|(c, s)| c == "bot.list" && !s.never_remember), "a read, not a send");
    assert!(history(&ctx, None, None, None, &Default::default()).unwrap().is_empty(), "nothing in the history");
}

/// bot_history for the AI: filters by direction and status, and an explicit nextCursor for older lines.
#[tokio::test]
async fn the_ai_pages_bot_history_with_filters_and_a_next_cursor() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let a = create(&ctx, &app(APP_SECRET)).unwrap();
    let conn = ctx.conn().unwrap();
    for (i, (direction, status)) in [("out", "sent"), ("out", "failed"), ("in", "done"), ("out", "sent"), ("gap", "down")].iter().enumerate() {
        store::record(&conn, &HistoryEntry { id: 0, bot_id: a.id.clone(), at: i as i64, direction: (*direction).into(), destination: "chat:oc_1".into(), summary: format!("line {i}"), status: (*status).into(), error: None, message_id: None, ..Default::default() }, 100).unwrap();
    }
    let gate = FakeGate::default();
    let call = |args: Value| tools::call_tool("bot_history", args, &gate, &ctx);
    let first = call(json!({ "id": a.id, "direction": "out", "limit": 2 })).await.unwrap();
    let summaries = |v: &Value| v["entries"].as_array().unwrap().iter().map(|e| e["summary"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(summaries(&first), ["line 3", "line 1"]);
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let second = call(json!({ "id": a.id, "direction": "out", "limit": 2, "cursor": cursor })).await.unwrap();
    assert_eq!((summaries(&second), second["nextCursor"].clone()), (vec!["line 0".to_owned()], Value::Null));
    assert_eq!(summaries(&call(json!({ "status": "sent" })).await.unwrap()), ["line 3", "line 0"]);
    assert_eq!(call(json!({ "cursor": "abc" })).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(tools::run("bot_history", json!({ "direction": "sideways" }), &ctx).await.unwrap_err().code, "INVALID_ARGS");
    // The UI's command keeps its plain list.
    assert!(tools::run("bot_history", json!({ "id": a.id }), &ctx).await.unwrap().is_array());
}

#[test]
fn export_and_import_round_trip_the_bots_and_templates_but_not_the_history() {
    let path = temp_db();
    let ctx = Ctx::test(path, "http://127.0.0.1:1");
    let hook = create(&ctx, &webhook("发布通知", HOOK, Some(SIGN_SECRET), Some("发布"))).unwrap();
    let a = create(&ctx, &app(APP_SECRET)).unwrap();
    template_save(&ctx, &TemplateDraft { id: None, name: "通知".into(), kind: "text".into(), body: json!({ "text": "x" }) }).unwrap();
    let conn = ctx.conn().unwrap();
    store::record(&conn, &HistoryEntry { id: 0, bot_id: a.id.clone(), at: 1, direction: "out".into(), destination: "chat:oc_1".into(), summary: "kept".into(), status: "sent".into(), error: None, message_id: None, ..Default::default() }, 10).unwrap();
    let (bots, templates) = export(&conn).unwrap();
    let text = serde_json::to_string(&(&bots, &templates)).unwrap();
    for secret in [APP_SECRET, SIGN_SECRET, HOOK_TOKEN] {
        assert!(text.contains(secret), "the file holds {secret} (owner decision)");
    }
    assert!(!text.contains("kept") && !text.contains("revision"));

    // Import onto a machine with one bot of the same id changed and one more: replaced; nothing sent.
    update(&ctx, &hook.id, 1, &webhook("改过", HOOK, None, None)).unwrap();
    let extra = create(&ctx, &webhook("多余", HOOK, None, None)).unwrap();
    import(&conn, Some(&bots), Some(&templates)).unwrap();
    let after = store::all(&conn).unwrap();
    assert_eq!(after.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), [hook.id.as_str(), a.id.as_str()]);
    assert_eq!(after[0].name, "发布通知");
    assert_eq!(after[0].revision, 3, "a page open on it must reload");
    assert!(after.iter().all(|b| b.id != extra.id));
    assert_eq!(history(&ctx, None, None, None, &Default::default()).unwrap().len(), 1, "a kept bot keeps its history");
    // A bad file is refused whole.
    let mut bad = bots.clone();
    bad[0].config = Config::Webhook { url: "https://evil.example/open-apis/bot/v2/hook/abcdefgh".into(), secret: None, keyword: None };
    assert!(check_import(Some(&bad), None).is_err());
    let twice = vec![bots[0].clone(), bots[0].clone()];
    assert!(check_import(Some(&twice), None).unwrap_err().contains("two bots"));
}

#[tokio::test]
async fn the_ai_lists_an_app_bots_chats_page_by_page_and_a_webhook_has_none() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let hook = create(&ctx, &webhook("发布通知", HOOK, None, None)).unwrap();
    let gate = FakeGate::default();
    let first = tools::call_tool("bot_list_chats", json!({ "id": bot.id }), &gate, &ctx).await.unwrap();
    assert_eq!(first, json!({ "chats": [{ "chat_id": "oc_1", "name": "支付测试群" }], "next_cursor": "p2", "read_seconds_ago": 0 }));
    let second = tools::call_tool("bot_list_chats", json!({ "id": bot.id, "cursor": "p2" }), &gate, &ctx).await.unwrap();
    assert_eq!(second, json!({ "chats": [{ "chat_id": "oc_2", "name": "值班群" }], "next_cursor": null, "read_seconds_ago": 0 }));
    assert_no_secret(&format!("{first}{second}"));
    let refused = tools::call_tool("bot_list_chats", json!({ "id": hook.id }), &gate, &ctx).await.unwrap_err();
    assert_eq!(refused.code, not_app().code);
    assert_eq!(gate.asked.lock().unwrap().iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>(), ["bot.list", "bot.list", "bot.list"]);
    let deny = FakeGate { deny: true, ..Default::default() };
    let before = mock.requests().len();
    assert_eq!(tools::call_tool("bot_list_chats", json!({ "id": bot.id }), &deny, &ctx).await.unwrap_err().code, "PERMISSION_DENIED");
    assert_eq!(mock.requests().len(), before);
}

#[tokio::test]
async fn a_template_send_shows_the_fully_rendered_message_every_time_and_refuses_missing_variables() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let card = template_save(&ctx, &TemplateDraft { id: Some("tpl_release".into()), name: "发布通知".into(), kind: "card".into(), body: json!({ "title": "{{service}} 发布", "color": "green", "body": "版本 {{ version }} 已发布到 {{env}}，负责人 {{owner}}", "buttons": [{ "text": "看 {{service}}", "url": "https://ci.example.invalid/{{service}}" }] }) }).unwrap();
    template_save(&ctx, &TemplateDraft { id: Some("tpl_plain".into()), name: "纯文本".into(), kind: "text".into(), body: json!({ "text": "没有变量" }) }).unwrap();
    let gate = FakeGate::default();
    let listed = tools::call_tool("bot_list_templates", json!({}), &gate, &ctx).await.unwrap();
    let listed = listed.as_array().unwrap();
    assert_eq!(listed[..2], [
        json!({ "id": "tpl_release", "name": "发布通知", "kind": "card", "variables": ["service", "version", "env", "owner"], "starter": false }),
        json!({ "id": "tpl_plain", "name": "纯文本", "kind": "text", "variables": [], "starter": false }),
    ]);
    // Then the four starters.
    assert_eq!(listed[2..].iter().map(|t| t["id"].as_str().unwrap()).collect::<Vec<_>>(), ["starter_alert", "starter_release", "starter_daily", "starter_incident"]);

    let vars = json!({ "service": "payment-api", "version": "1.4.2", "env": "QAT", "owner": "阿明" });
    let args = json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "template_id": card.id, "vars": vars });
    for _ in 0..2 {
        let gate = FakeGate::default();
        assert_eq!(tools::call_tool("bot_send", args.clone(), &gate, &ctx).await.unwrap()["status"], "sent");
        let asked = gate.asked.lock().unwrap();
        let (cap, summary) = &asked[0];
        assert_eq!(cap, "bot.send");
        assert!(summary.never_remember, "every send is asked again");
        assert_eq!(summary.target, "值班小助手 → 群 oc_1");
        assert_eq!(summary.operation, "发卡片（模板 tpl_release）：payment-api 发布");
        for shown in ["payment-api 发布", "版本 1.4.2 已发布到 QAT，负责人 阿明", "看 payment-api", "https://ci.example.invalid/payment-api"] {
            assert!(summary.payload_preview.contains(shown), "{shown} not in {}", summary.payload_preview);
        }
        assert!(!summary.payload_preview.contains("{{"));
    }
    let posted = mock.requests().into_iter().rfind(|r| r.path.starts_with("/open-apis/im/v1/messages")).unwrap().json();
    let content = posted["content"].as_str().unwrap();
    assert!(content.contains("版本 1.4.2 已发布到 QAT") && !content.contains("{{"), "{content}");

    // A variable left out, or one the template does not take: refused before the owner is asked, nothing sent.
    let sent = mock.requests().len();
    for vars in [json!({ "service": "x", "version": "1", "env": "QAT" }), json!({ "service": "x", "version": "1", "env": "QAT", "owner": "a", "extra": "b" }), json!({ "service": "x\u{0}", "version": "1", "env": "QAT", "owner": "a" })] {
        let gate = FakeGate::default();
        let error = tools::call_tool("bot_send", json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "template_id": "tpl_release", "vars": vars }), &gate, &ctx).await.unwrap_err();
        assert_eq!(error.code, "INVALID_ARGS", "{vars}");
        assert!(gate.asked.lock().unwrap().is_empty());
    }
    let error = tools::call_tool("bot_send", json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "template_id": "tpl_release", "vars": { "service": "x" } }), &FakeGate::default(), &ctx).await.unwrap_err();
    assert!(error.message_en.contains("version, env, owner"), "{}", error.message_en);
    // Both a message and a template, or neither: refused.
    for bad in [json!({ "id": bot.id, "message": { "kind": "text", "text": "a" }, "template_id": "tpl_plain" }), json!({ "id": bot.id }), json!({ "id": bot.id, "template_id": "tpl_missing" })] {
        assert_eq!(tools::call_tool("bot_send", bad.clone(), &FakeGate::default(), &ctx).await.unwrap_err().code, "INVALID_ARGS", "{bad}");
    }
    assert_eq!(mock.requests().len(), sent);
    // The UI sends a template the same way.
    assert_eq!(tools::run("bot_send", json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "template_id": "tpl_plain" }), &ctx).await.unwrap()["status"], "sent");
}

/// bot_list counts today's sends in Rust (a Malaysia-time day, UTC+8) over every line, not the newest page, and names
/// each bot's newest sent message: the 机器人 home page and the AI read the same numbers.
#[tokio::test]
async fn bot_list_counts_todays_sends_past_one_page_and_names_the_newest() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let a = create(&ctx, &app(APP_SECRET)).unwrap();
    let quiet = create(&ctx, &webhook("发布通知", HOOK, None, None)).unwrap();
    let conn = ctx.conn().unwrap();
    let midnight = myt_midnight(store::now_ms());
    let line = |at: i64, direction: &str, status: &str, summary: &str| HistoryEntry { id: 0, bot_id: a.id.clone(), at, direction: direction.into(), destination: "chat:oc_1".into(), summary: summary.into(), status: status.into(), ..Default::default() };
    store::record(&conn, &line(midnight - 1, "out", "failed", "yesterday"), store::MAX_HISTORY).unwrap();
    for i in 0..60 {
        let status = if i < 3 { "failed" } else if i < 5 { "unknown" } else { "sent" };
        store::record(&conn, &line(midnight + i, "out", status, &format!("today {i}")), store::MAX_HISTORY).unwrap();
    }
    store::record(&conn, &line(midnight + 100, "in", "failed", "an @command"), store::MAX_HISTORY).unwrap();
    let list = tools::run("bot_list", json!({}), &ctx).await.unwrap();
    let mine = list.as_array().unwrap().iter().find(|b| b["id"] == a.id.as_str()).unwrap();
    assert_eq!(mine["today"], json!({ "sent": 60, "failed": 3, "unknown": 2 }));
    assert_eq!((mine["lastSent"]["summary"].as_str(), mine["lastSent"]["at"].as_i64(), mine["lastSent"]["status"].as_str()), (Some("today 59"), Some(midnight + 59), Some("sent")));
    let other = list.as_array().unwrap().iter().find(|b| b["id"] == quiet.id.as_str()).unwrap();
    assert_eq!((other["today"].clone(), other["lastSent"].clone()), (json!({ "sent": 0, "failed": 0, "unknown": 0 }), Value::Null));
}

#[test]
fn a_malaysia_day_starts_at_16_00_utc() {
    // 2026-11-29 07:48 UTC is 15:48 MYT; the MYT day began 2026-11-28 16:00 UTC.
    assert_eq!(myt_midnight(1_795_938_480_000), 1_795_881_600_000);
    assert_eq!(myt_midnight(1_795_881_600_000), 1_795_881_600_000);
}

/// Gap 2026-11-29: each visit to 机器人 read every app bot's chats from Lark. A page of chats is kept 5 minutes per bot
/// (the page and the AI's bot_list_chats share it, and say how old it is); 刷新 reads again, and so does a send to a
/// chat the kept pages do not list (the bot joined a new one) or one that failed.
#[tokio::test]
async fn an_app_bots_chats_are_kept_five_minutes_until_refreshed() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let read = || count(&mock, "/open-apis/im/v1/chats");
    let first = chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(read(), 1);
    let again = chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!((read(), again.items.clone(), again.read_at), (1, first.items.clone(), first.read_at), "kept: Lark not asked again");
    let gate = FakeGate::default();
    let ai = tools::call_tool("bot_list_chats", json!({ "id": bot.id }), &gate, &ctx).await.unwrap();
    assert_eq!((read(), ai["chats"][0]["chat_id"].as_str()), (1, Some("oc_1")), "the AI reads the same kept page");
    assert!(ai["read_seconds_ago"].as_i64().is_some_and(|s| (0..300).contains(&s)), "{ai}");
    // 刷新: read again.
    let fresh = chats(&ctx, &bot.id, None, true).await.unwrap();
    assert_eq!(read(), 2);
    assert!(fresh.read_at >= first.read_at);
    // Older than 5 minutes: read again.
    for ((_, owner, _, _), (at, _)) in CHATS.lock().unwrap().as_mut().unwrap().iter_mut() {
        if *owner == bot.id {
            *at -= CHATS_KEEP_MS + 1;
        }
    }
    chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(read(), 3);
    // A send to a chat the kept page lists keeps it; one to a chat it does not list reads again next time.
    assert_eq!(send(&ctx, &bot.id, chat("oc_1"), &text("hi")).await.unwrap().status, "sent");
    chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(read(), 3);
    assert_eq!(send(&ctx, &bot.id, chat("oc_new"), &text("hi")).await.unwrap().status, "sent");
    chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(read(), 4);
    assert_eq!(send(&ctx, &bot.id, chat("oc_out"), &text("hi")).await.unwrap().status, "failed");
    chats(&ctx, &bot.id, None, false).await.unwrap();
    assert_eq!(read(), 5, "a failed send to a chat (the bot left it) reads again");
}

// --- 卡片积木: the AI's card tools -------------------------------------------------------------------

#[tokio::test]
async fn the_ai_reads_previews_and_saves_card_templates_only_with_the_owners_yes() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    template_save(&ctx, &TemplateDraft { id: Some("tpl_old".into()), name: "旧卡片".into(), kind: "card".into(), body: json!({ "title": "{{service}} 发布", "color": "green", "body": "好了", "buttons": [{ "text": "看", "url": "https://e.example/{{service}}" }] }) }).unwrap();
    let gate = FakeGate::default();
    // An old card reads as blocks.
    let read = tools::call_tool("bot_card_template_read", json!({ "id": "tpl_old" }), &gate, &ctx).await.unwrap();
    assert_eq!(read["converted"], json!(true));
    assert_eq!(read["doc"]["blocks"][1]["type"], json!("buttons"));
    let starter = tools::call_tool("bot_card_template_read", json!({ "id": "starter_alert" }), &gate, &ctx).await.unwrap();
    assert_eq!(starter["starter"], json!(true));
    assert!(starter["examples"]["service"].is_string());
    // The preview of a template takes no values from its examples: it names what is missing.
    let p = tools::call_tool("bot_card_preview", json!({ "template_id": "starter_release", "values": { "service": "demo" } }), &gate, &ctx).await.unwrap();
    assert!(p["missing"].as_array().unwrap().contains(&json!("version")));
    assert!(p["warnings"].as_array().unwrap().iter().any(|w| w["code"] == "missing_vars"));

    // A save asks first, says the AI prepared it, and shows the card; a refusal saves nothing.
    let doc = starter["doc"].clone();
    let args = json!({ "name": "AI 告警", "doc": doc, "examples": { "service": "demo" } });
    let no = FakeGate { deny: true, ..FakeGate::default() };
    assert!(tools::call_tool("bot_card_template_save", args.clone(), &no, &ctx).await.is_err());
    assert_eq!(store::templates(&ctx.conn().unwrap()).unwrap().len(), 1, "nothing saved");
    let asked = no.asked.lock().unwrap().clone();
    assert_eq!(asked[0].0, "bot.template_edit");
    assert!(asked[0].1.title.contains("AI 准备的"));
    let yes = FakeGate::default();
    let saved = tools::call_tool("bot_card_template_save", args, &yes, &ctx).await.unwrap();
    assert!(saved["variables"].as_array().unwrap().contains(&json!("service")));
    let all = store::templates(&ctx.conn().unwrap()).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all.iter().find(|t| t.name == "AI 告警").unwrap().kind, "blocks");
    // Starters cannot be changed; a bad card is refused before anyone is asked.
    let gate = FakeGate::default();
    assert!(tools::call_tool("bot_card_template_save", json!({ "id": "starter_alert", "name": "x", "doc": doc }), &gate, &ctx).await.is_err());
    let bad = json!({ "name": "x", "doc": { "header": { "title": "t", "color": "pink" } } });
    assert!(tools::call_tool("bot_card_template_save", bad, &gate, &ctx).await.is_err());
    assert!(gate.asked.lock().unwrap().iter().all(|(cap, _)| cap != "bot.template_edit"), "neither a starter change nor a bad card was put to the owner");
}

#[tokio::test]
async fn an_ai_blocks_send_is_labelled_ai_prepared_and_never_goes_half_filled() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let doc = json!({ "header": { "title": "发布 · {{service}}", "color": "green" }, "blocks": [{ "type": "markdown", "id": "m1", "text": "{{service}} 好了" }] });
    let target = json!({ "kind": "chat", "id": "oc_1" });
    let gate = FakeGate::default();
    let half = json!({ "id": bot.id, "target": target, "message": { "kind": "blocks", "doc": doc, "values": {} } });
    assert_eq!(tools::call_tool("bot_send", half, &gate, &ctx).await.unwrap_err().code, "VARS_UNFILLED");
    assert!(gate.asked.lock().unwrap().is_empty(), "refused before asking");
    let full = json!({ "id": bot.id, "target": target, "message": { "kind": "blocks", "doc": doc, "values": { "service": "demo" } } });
    let sent = tools::call_tool("bot_send", full, &gate, &ctx).await.unwrap();
    assert_eq!(sent["status"], json!("sent"));
    let asked = gate.asked.lock().unwrap().clone();
    assert!(asked[0].1.title.contains("AI 准备的"));
    assert!(asked[0].1.operation.contains("发布 · demo"));
    assert!(asked[0].1.payload_preview.contains("demo 好了"), "the owner sees the filled words");
    let line = &history(&ctx, Some(&bot.id), None, None, &store::HistoryFilter::default()).unwrap()[0];
    assert_eq!(line.title.as_deref(), Some("发布 · demo"));
    assert_eq!(line.body.as_deref(), Some("demo 好了"));
}

#[tokio::test]
async fn a_sent_card_comes_back_as_blocks_with_its_variables_values_and_template() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let target = Some(Target { kind: TargetKind::Chat, id: "oc_1".into() });
    // From a starter, through the AI's template path: the line keeps the doc, the values and the template.
    let gate = FakeGate::default();
    let vars = json!({ "date": "11月29日", "alerts": "3", "releases": "2", "incidents": "0", "notes": "无", "oncall": "值班" });
    tools::call_tool("bot_send", json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "template_id": "starter_daily", "vars": vars }), &gate, &ctx).await.unwrap();
    // An old-style card and a text, from the page.
    send(&ctx, &bot.id, target.clone(), &Message::Card { title: "旧".into(), color: "red".into(), body: "b".into(), buttons: vec![Button { text: "看".into(), url: "https://e.example/x".into() }] }).await.unwrap();
    send(&ctx, &bot.id, target, &Message::Text { text: "t".into() }).await.unwrap();
    let lines = history(&ctx, Some(&bot.id), None, None, &store::HistoryFilter::default()).unwrap();
    let ids: Vec<i64> = lines.iter().map(|l| l.id).collect();
    let gate = FakeGate::default();
    let get = |id: i64| tools::call_tool("bot_card_from_history", json!({ "history_id": id }), &gate, &ctx);
    let text = get(ids[0]).await.unwrap();
    assert_eq!(text["card"], json!(false), "a text says it is not a card");
    let old = get(ids[1]).await.unwrap();
    assert_eq!(old["exact"], json!(true));
    assert_eq!(old["doc"]["blocks"][1]["buttons"][0]["url"], json!("https://e.example/x"));
    let daily = get(ids[2]).await.unwrap();
    assert_eq!(daily["templateId"], json!("starter_daily"));
    assert_eq!(daily["values"]["alerts"], json!("3"));
    assert_eq!(daily["doc"]["header"]["title"], json!("值班日报 · {{date}}"), "the variables stay variables");
    // A line from before cards were kept: rebuilt from its title and body.
    ctx.conn().unwrap().execute("DELETE FROM bot_sent_cards WHERE history_id = ?1", [ids[1]]).unwrap();
    let rebuilt = get(ids[1]).await.unwrap();
    assert_eq!(rebuilt["exact"], json!(false));
    assert_eq!(rebuilt["doc"]["header"]["title"], json!("旧"));
    assert_eq!(get(999_999).await.unwrap_err().code, "NOT_FOUND");
}

/// UAT 1.16.0: bot_preview refused inline blocks with `vars`; a card preview kept a javascript: button link in its
/// card JSON (a warning only); bot_card_from_history said null both for no such line and for a text.
#[tokio::test]
async fn inline_blocks_take_vars_unsafe_links_never_reach_a_card_and_from_history_says_why() {
    let mock = serve(lark).await;
    let ctx = ctx(&mock);
    let bot = create(&ctx, &app(APP_SECRET)).unwrap();
    let gate = FakeGate::default();
    let doc = json!({ "header": { "title": "发布 · {{service}}", "color": "green" }, "blocks": [{ "type": "markdown", "id": "m1", "text": "{{service}} 好了" }] });
    let out = tools::call_tool("bot_preview", json!({ "id": bot.id, "target": { "kind": "chat", "id": "oc_1" }, "message": { "kind": "blocks", "doc": doc }, "vars": { "service": "demo" } }), &gate, &ctx).await.unwrap();
    assert!(out.to_string().contains("demo 好了"), "{out}");
    // vars with a text message still make no sense.
    assert_eq!(tools::call_tool("bot_preview", json!({ "id": bot.id, "message": { "kind": "text", "text": "x" }, "vars": { "a": "b" } }), &gate, &ctx).await.unwrap_err().code, "INVALID_ARGS");

    let risky = json!({ "header": { "title": "t", "color": "blue" }, "blocks": [{ "type": "buttons", "id": "b1", "buttons": [
        { "text": "bad", "url": "javascript:alert(1)", "style": "default" }, { "text": "ok", "url": "https://e.example/x", "style": "default" } ] }] });
    let p = tools::call_tool("bot_card_preview", json!({ "doc": risky }), &gate, &ctx).await.unwrap();
    assert!(!p["card"].to_string().contains("javascript:"), "{}", p["card"]);
    assert!(p["card"].to_string().contains("https://e.example/x"));
    assert!(p["warnings"].to_string().contains("bad_url"));

    let target = Some(Target { kind: TargetKind::Chat, id: "oc_1".into() });
    send(&ctx, &bot.id, target, &Message::Text { text: "t".into() }).await.unwrap();
    let text_id = history(&ctx, Some(&bot.id), None, None, &store::HistoryFilter::default()).unwrap()[0].id;
    let text = tools::call_tool("bot_card_from_history", json!({ "history_id": text_id }), &gate, &ctx).await.unwrap();
    assert_eq!((text["card"].clone(), text["kind"].clone()), (json!(false), json!("text")), "{text}");
    assert_eq!(tools::call_tool("bot_card_from_history", json!({ "history_id": 999_999 }), &gate, &ctx).await.unwrap_err().code, "NOT_FOUND");
    // The owner's page keeps its plain null.
    assert_eq!(tools::run("bot_card_from_history", json!({ "history_id": 999_999 }), &ctx).await.unwrap(), Value::Null);
}
