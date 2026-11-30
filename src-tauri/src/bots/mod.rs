//! 机器人: the owner's Lark / Feishu bots. Two kinds:
//!
//! - a group webhook bot (`Config::Webhook`): sends to its one group only, optionally signed and keyword-gated;
//! - an app bot (`Config::App`): App ID + Secret on Lark or Feishu; sends to any chat it is in, or to a person.
//!
//! - `store`: the SQLite tables (bots, templates, bounded history). Credentials are kept in plain text and shown
//!   in full on the owner's own pages (their decision); no AI tool returns one.
//! - `lark`: the HTTP calls. `commands`: the owner's Tauri commands. `tools`: the AI tools (list, history, send).
//! - A send is never retried: one that went out without an answer is recorded as `unknown`.
//! - Deleting a bot deletes its history too (a line about a bot that is gone names nothing).
//! - Outward calls follow Ops: the UI commands pass the SASE gate first (the whole app is behind it), the AI tools
//!   pass `ai_bridge::authorize` (which includes it). Lark itself is public internet.
//!
//! - `listen` keeps an app bot's long connection (`ws`) while its 听 @ 命令 switch is on and Penguin runs; `chat` is
//!   what happens to an @message there: the owner's 命令 table, allow-lists, 确认 cards and their buttons (and the
//!   告警推送 cards' 已知道 / 静音 buttons, handed to that module). History lines carry a `direction`: `out` (sent),
//!   `in` (a command, with its steps) and `gap` (the connection was down: those @s were never heard).
pub mod blocks;
mod card_convert;
mod card_preview;
pub mod chat;
pub mod commands;
pub mod kept;
pub mod lark;
pub mod listen;
pub mod starters;
pub mod store;
pub mod tools;
pub mod ws;

#[cfg(test)]
mod blocks_tests;
#[cfg(test)]
mod chat_tests;
#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use hmac::{Hmac, Mac};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use url::Url;

use crate::ai_bridge::BridgeError;

pub const WEBHOOK_HOSTS: [&str; 2] = ["open.larksuite.com", "open.feishu.cn"];
pub const COLORS: [&str; 5] = ["blue", "green", "orange", "red", "grey"];
/// The tenant token is fetched again this long before Lark says it expires.
pub const REFRESH_BEFORE: Duration = Duration::from_secs(5 * 60);
/// Per bot: at most this many sends a second and a minute (Lark allows a group webhook 100 a minute, 5 a second).
const PER_SECOND: usize = 5;
const PER_MINUTE: usize = 100;
const SEND_TIMEOUT: Duration = Duration::from_secs(15);
/// A history line keeps at most this many characters of a message's body (the whole of it is in Lark).
pub const MAX_HISTORY_BODY: usize = 2000;

// --- types -----------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Lark,
    Feishu,
}

impl Platform {
    pub fn origin(self) -> &'static str {
        match self {
            Platform::Lark => "https://open.larksuite.com",
            Platform::Feishu => "https://open.feishu.cn",
        }
    }
}

/// What a bot is, with its credentials.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Config {
    Webhook {
        url: String,
        #[serde(default)]
        secret: Option<String>,
        #[serde(default)]
        keyword: Option<String>,
    },
    App {
        platform: Platform,
        app_id: String,
        app_secret: String,
        /// 听 @ 命令: keep the long connection while Penguin runs (set by `listen::set`, never by the edit form).
        #[serde(default)]
        listen: bool,
    },
}

impl Config {
    pub fn kind(&self) -> &'static str {
        match self {
            Config::Webhook { .. } => "webhook",
            Config::App { .. } => "app",
        }
    }
}

/// What the owner's form sends to create or change a bot.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub name: String,
    pub config: Config,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LastTest {
    pub at: i64,
    pub ok: bool,
    pub error: Option<BridgeError>,
    /// How long Lark took to answer, in milliseconds (none: nothing was asked of Lark, or saved before this was kept).
    #[serde(default)]
    pub ms: Option<i64>,
}

/// A bot as the list shows it: no credential.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotSummary {
    pub id: String,
    pub name: String,
    pub kind: &'static str,
    pub platform: Option<Platform>,
    pub listen: bool,
    pub revision: i64,
    pub last_test: Option<LastTest>,
    pub updated_at: i64,
    /// Messages it sent today (a Malaysia-time day), counted over every line kept.
    pub today: Tally,
    /// Its newest sent message (none: it never sent one).
    pub last_sent: Option<LastSent>,
}

/// Today's sends: every one, and how many failed or have no known result.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Tally {
    pub sent: i64,
    pub failed: i64,
    pub unknown: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LastSent {
    pub at: i64,
    pub summary: String,
    pub title: Option<String>,
    pub status: String,
}

/// The start of the Malaysia-time (UTC+8) day `now_ms` is in: every Penguin page counts "today" in MYT.
pub fn myt_midnight(now_ms: i64) -> i64 {
    const DAY: i64 = 86_400_000;
    const MYT: i64 = 8 * 3_600_000;
    now_ms - (now_ms + MYT).rem_euclid(DAY)
}

/// A bot in full, credentials included (the owner's own page only).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotDetail {
    pub id: String,
    pub name: String,
    pub config: Config,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_test: Option<LastTest>,
}

impl BotDetail {
    pub fn summary(&self) -> BotSummary {
        let (platform, listen) = match &self.config {
            Config::App { platform, listen, .. } => (Some(*platform), *listen),
            Config::Webhook { .. } => (None, false),
        };
        BotSummary { id: self.id.clone(), name: self.name.clone(), kind: self.config.kind(), platform, listen, revision: self.revision, last_test: self.last_test.clone(), updated_at: self.updated_at, today: Tally::default(), last_sent: None }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub bot_id: String,
    pub at: i64,
    /// `out` (a message sent), `in` (an @command) or `gap` (the long connection was down).
    pub direction: String,
    /// `webhook`, `chat:<chat_id>` or `user:<open_id>`.
    pub destination: String,
    /// What was sent, or the command as typed (without the @).
    pub summary: String,
    /// `out`: `sent`, `failed` or `unknown`. `in`: `waiting` (for 确认), `running`, `done`, `failed`, `unknown`,
    /// `refused`, `cancelled` or `expired`. `gap`: `open` or `closed`.
    pub status: String,
    pub error: Option<BridgeError>,
    pub message_id: Option<String>,
    /// `in`: who @'d the bot (an open_id).
    #[serde(default)]
    pub actor: Option<String>,
    /// `in` and `gap`: what happened, in order.
    #[serde(default)]
    pub steps: Vec<Step>,
    /// `out`: the message as the group sees it: a card's title and colour, and its body (or a text's words).
    /// None on lines saved before these were kept (then `summary` is all there is).
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    /// Who caused the line (`Source`): `owner`, `retry`, `ai`, `grafana`, `command` (an @command), `listen` (a gap);
    /// None on lines saved before it was kept (来源未知).
    #[serde(default)]
    pub source: Option<String>,
    /// `ai`: the client (e.g. claude-code); `grafana`: the push rule's name.
    #[serde(default)]
    pub source_detail: Option<String>,
}

/// Who caused a send: the 动态 chip and bot_history's `source` / `sourceDetail`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    /// The owner, on Penguin's page.
    Owner,
    /// The owner sending a line again with 重试.
    Retry,
    /// An AI client through Penguin MCP (the owner approved it), by the client's name.
    Ai(String),
    /// A Grafana push rule, by its name.
    Grafana(String),
}

impl Source {
    /// `fallback`, unless an AI call is running: then the AI's, whatever page command it went through.
    pub fn or_ai(fallback: Source) -> Source {
        crate::ai_bridge::CALL.try_with(|c| Source::Ai(c.client.clone())).unwrap_or(fallback)
    }
    fn columns(self) -> (Option<String>, Option<String>) {
        match self {
            Source::Owner => (Some("owner".into()), None),
            Source::Retry => (Some("retry".into()), None),
            Source::Ai(client) => (Some("ai".into()), Some(client)),
            Source::Grafana(rule) => (Some("grafana".into()), Some(rule)),
        }
    }
}

/// One step of an inbound command (`received`, `confirm_asked`, `confirmed`, `confirm_refused`, `cancelled`,
/// `expired`, `refused`, `executed`, `failed`, `unknown`, `replied`, `reply_failed`) or of a gap (`down`, `up`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub step: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub who: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Step {
    pub fn now(step: &str) -> Step {
        Step { step: step.into(), at: store::now_ms(), who: None, note: None }
    }
    pub fn by(step: &str, who: &str) -> Step {
        Step { who: Some(who.into()), ..Step::now(step) }
    }
    pub fn noted(step: &str, note: impl Into<String>) -> Step {
        Step { note: Some(note.into()), ..Step::now(step) }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: String,
    pub name: String,
    /// `text` or `card`.
    pub kind: String,
    /// `{text}` or `{title, color, body, buttons}`.
    pub body: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Chat,
    User,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub kind: TargetKind,
    pub id: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Button {
    pub text: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Message {
    Text {
        text: String,
    },
    Card {
        title: String,
        color: String,
        #[serde(default)]
        body: String,
        #[serde(default)]
        buttons: Vec<Button>,
    },
    RawCard {
        card: Value,
    },
    /// A card made in the builder (`blocks`): Rust fills `values` into its `{{variables}}` and compiles it.
    Blocks {
        doc: blocks::CardDoc,
        #[serde(default)]
        values: std::collections::BTreeMap<String, String>,
        /// The template it came from (再用这张 / 保存 put it back there).
        #[serde(default, rename = "templateId", alias = "template_id", skip_serializing_if = "Option::is_none")]
        template_id: Option<String>,
    },
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    /// `sent`, `failed` or `unknown`.
    pub status: &'static str,
    pub message_id: Option<String>,
    pub error: Option<BridgeError>,
}

// --- checks ----------------------------------------------------------------------------------

fn invalid(zh: &str, en: &str) -> BridgeError {
    BridgeError::new("INVALID_ARGS", zh, en, false)
}

fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

pub fn check_id(id: &str) -> Result<(), BridgeError> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(BridgeError::invalid("id"));
    }
    Ok(())
}

pub fn not_webhook() -> BridgeError {
    BridgeError::new(
        "NOT_LARK_WEBHOOK",
        "地址不是 Lark/飞书 群机器人地址（应该像 https://open.larksuite.com/open-apis/bot/v2/hook/… 或 https://open.feishu.cn/open-apis/bot/v2/hook/…）",
        "This is not a Lark/Feishu group bot address (it should look like https://open.larksuite.com/open-apis/bot/v2/hook/… or https://open.feishu.cn/open-apis/bot/v2/hook/…)",
        false,
    )
}

/// A group webhook address: https, exactly a Lark or Feishu open host, `/open-apis/bot/v2/hook/<token>`, nothing else.
pub fn webhook_url(raw: &str) -> Result<Url, BridgeError> {
    let raw = raw.trim();
    if raw.len() > 512 || raw.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') || !raw.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
        return Err(not_webhook());
    }
    let url = Url::parse(raw).map_err(|_| not_webhook())?;
    let host_ok = matches!(url.host(), Some(url::Host::Domain(host)) if WEBHOOK_HOSTS.contains(&host));
    if url.scheme() != "https" || !host_ok || !url.username().is_empty() || url.password().is_some() || url.port().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(not_webhook());
    }
    let segments: Vec<&str> = url.path_segments().map(Iterator::collect).unwrap_or_default();
    let token_ok = |t: &str| (8..=128).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    match segments.as_slice() {
        ["open-apis", "bot", "v2", "hook", token] if token_ok(token) => Ok(url),
        _ => Err(not_webhook()),
    }
}

fn optional(value: &Option<String>, max: usize, what_zh: &str, what_en: &str) -> Result<Option<String>, BridgeError> {
    let Some(value) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    if value.chars().count() > max || !plain(value) {
        return Err(invalid(&format!("{what_zh}太长或有不能用的字符"), &format!("The {what_en} is too long or has a character that cannot be used")));
    }
    Ok(Some(value.to_owned()))
}

fn credential(value: &str, what_zh: &str, what_en: &str) -> Result<String, BridgeError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(invalid(&format!("请填 {what_zh}"), &format!("Enter the {what_en}")));
    }
    if value.len() > 256 || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid(&format!("{what_zh} 太长或有空格等不能用的字符"), &format!("The {what_en} is too long or has a space or another character that cannot be used")));
    }
    Ok(value.to_owned())
}

/// The draft checked and trimmed, as it is stored.
pub fn checked(draft: &Draft) -> Result<(String, Config), BridgeError> {
    let name = draft.name.trim();
    if name.is_empty() || name.chars().count() > 64 || !plain(name) {
        return Err(invalid("名字要有，最多 64 个字", "A name is needed, at most 64 characters"));
    }
    let config = match &draft.config {
        Config::Webhook { url, secret, keyword } => Config::Webhook {
            url: webhook_url(url)?.to_string(),
            secret: optional(secret, 256, "签名密钥", "signing secret")?,
            keyword: optional(keyword, 64, "关键词", "keyword")?,
        },
        Config::App { platform, app_id, app_secret, listen } => Config::App {
            platform: *platform,
            app_id: credential(app_id, "App ID", "App ID")?,
            app_secret: credential(app_secret, "App Secret", "App Secret")?,
            listen: *listen,
        },
    };
    Ok((name.to_owned(), config))
}

fn button_url(url: &str) -> bool {
    url.len() <= 2048 && Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

impl Message {
    /// The message checked: what Lark would refuse, refused here first.
    pub fn check(&self) -> Result<(), BridgeError> {
        match self {
            Message::Text { text } => {
                if text.trim().is_empty() || text.chars().count() > 20_000 {
                    return Err(invalid("文字不能是空的，最多 20000 个字", "The text cannot be empty and is at most 20000 characters"));
                }
            }
            Message::Card { title, color, body, buttons } => {
                if title.trim().is_empty() || title.chars().count() > 200 || !plain(title) {
                    return Err(invalid("卡片要有标题，最多 200 个字", "A card needs a title, at most 200 characters"));
                }
                if !COLORS.contains(&color.as_str()) {
                    return Err(invalid("颜色只能是 蓝/绿/橙/红/灰", "The color must be blue, green, orange, red or grey"));
                }
                if body.chars().count() > 10_000 {
                    return Err(invalid("内容最多 10000 个字", "The body is at most 10000 characters"));
                }
                if buttons.len() > 5 {
                    return Err(invalid("最多 5 个按钮", "At most 5 buttons"));
                }
                for b in buttons {
                    if b.text.trim().is_empty() || b.text.chars().count() > 40 || !plain(&b.text) || !button_url(&b.url) {
                        return Err(invalid("按钮要有文字（最多 40 个字）和 http(s) 链接", "A button needs a text (at most 40 characters) and an http(s) link"));
                    }
                }
            }
            Message::Blocks { doc, values, template_id } => {
                if let Some(id) = template_id {
                    check_id(id)?;
                }
                blocks::check_values(values)?;
                doc.fill(values).check()?;
            }
            Message::RawCard { card } => {
                if !card.is_object() {
                    return Err(invalid("卡片 JSON 要是一个对象", "The card JSON must be an object"));
                }
            }
        }
        if self.content().1.to_string().len() > 30_000 {
            return Err(invalid("消息太大（Lark 卡片最多 30KB）", "The message is too large (a Lark card is at most 30 KB)"));
        }
        Ok(())
    }

    /// Lark's `msg_type` and the content (a text's `{text}`, or the card).
    pub fn content(&self) -> (&'static str, Value) {
        match self {
            Message::Text { text } => ("text", json!({ "text": text })),
            Message::Card { title, color, body, buttons } => ("interactive", card(title, color, body, buttons)),
            Message::RawCard { card } => ("interactive", card.clone()),
            Message::Blocks { doc, values, .. } => ("interactive", doc.fill(values).compile()),
        }
    }

    /// The card's title, its body (or a text's words) and its colour, as a history line keeps them (bounded).
    pub fn parts(&self) -> (Option<String>, Option<String>, Option<String>) {
        let cut = |text: &str, max: usize| Some(text.chars().take(max).collect::<String>());
        match self {
            Message::Text { text } => (None, cut(text, MAX_HISTORY_BODY), None),
            Message::Card { title, color, body, .. } => (cut(title, 200), cut(body, MAX_HISTORY_BODY), Some(color.clone())),
            Message::RawCard { card } => (card.pointer("/header/title/content").and_then(Value::as_str).and_then(|t| cut(t, 200)), None, card.pointer("/header/template").and_then(Value::as_str).map(str::to_owned)),
            Message::Blocks { doc, values, .. } => {
                let doc = doc.fill(values);
                (cut(&doc.header.title, 200), cut(&doc.body_words(), MAX_HISTORY_BODY), Some(doc.header.color))
            }
        }
    }

    /// One line for the history and the confirm dialog.
    pub fn summary(&self) -> String {
        let line = match self {
            Message::Text { text } => text.clone(),
            Message::Card { title, .. } => format!("卡片 · {title}"),
            Message::RawCard { card } => format!("卡片 · {}", card.pointer("/header/title/content").and_then(Value::as_str).unwrap_or("JSON")),
            Message::Blocks { doc, values, .. } => format!("卡片 · {}", doc.fill(values).header.title),
        };
        line.chars().take(200).collect()
    }
}

/// A Lark interactive card: a colored header, the body as Lark markdown, and link buttons (the first stands out).
pub fn card(title: &str, color: &str, body: &str, buttons: &[Button]) -> Value {
    let mut elements = Vec::new();
    if !body.trim().is_empty() {
        elements.push(json!({ "tag": "div", "text": { "tag": "lark_md", "content": body } }));
    }
    if !buttons.is_empty() {
        let actions: Vec<Value> = buttons
            .iter()
            .enumerate()
            .map(|(i, b)| json!({ "tag": "button", "text": { "tag": "plain_text", "content": b.text }, "type": if i == 0 { "primary" } else { "default" }, "url": b.url }))
            .collect();
        elements.push(json!({ "tag": "action", "actions": actions }));
    }
    json!({
        "config": { "wide_screen_mode": true },
        "header": { "template": color, "title": { "tag": "plain_text", "content": title } },
        "elements": elements,
    })
}

/// A group webhook's signature: HMAC-SHA256 keyed with `timestamp + "\n" + secret` over nothing, base64.
pub fn sign(timestamp: i64, secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(format!("{timestamp}\n{secret}").as_bytes()).expect("HMAC takes any key");
    mac.update(b"");
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

// --- where things are -------------------------------------------------------------------------

/// The database and the Lark hosts. The app: the product database and the real hosts; tests: a file of their own
/// and a mock server standing in for both Lark hosts.
pub struct Ctx {
    db: Option<PathBuf>,
    /// None: the real hosts.
    base: Option<String>,
    pub send_timeout: Duration,
    pub keep_history: i64,
    /// Where the listen locks live (one file per App ID); None: beside the product database.
    lock_dir: Option<PathBuf>,
    /// The reconnect wait's unit (1 s; tests: 1 ms).
    pub backoff_unit: Duration,
    /// How long a chat command may run before its result is unknown.
    pub run_timeout: Duration,
}

#[cfg(test)]
static TEST_APP: Mutex<Option<(PathBuf, String)>> = Mutex::new(None);

impl Ctx {
    pub fn app() -> Ctx {
        #[cfg(test)]
        if let Some((db, base)) = TEST_APP.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Ctx::test(db, &base);
        }
        Ctx { db: None, base: None, send_timeout: SEND_TIMEOUT, keep_history: store::MAX_HISTORY, lock_dir: None, backoff_unit: Duration::from_secs(1), run_timeout: Duration::from_secs(90) }
    }

    /// Tests: what `app()` is for the registered AI tools (a database file and a mock Lark; `None`: the app's).
    #[cfg(test)]
    pub fn set_app_for_tests(app: Option<(PathBuf, String)>) {
        *TEST_APP.lock().unwrap_or_else(|e| e.into_inner()) = app;
    }

    #[cfg(test)]
    pub fn test(db: PathBuf, base: &str) -> Ctx {
        let lock_dir = db.with_extension("locks");
        Ctx {
            db: Some(db),
            base: Some(base.trim_end_matches('/').to_owned()),
            send_timeout: SEND_TIMEOUT,
            keep_history: store::MAX_HISTORY,
            lock_dir: Some(lock_dir),
            backoff_unit: Duration::from_millis(1),
            run_timeout: Duration::from_secs(5),
        }
    }

    /// The folder of the listen locks (made on first use).
    pub fn lock_dir(&self) -> Result<PathBuf, BridgeError> {
        let dir = match &self.lock_dir {
            Some(dir) => dir.clone(),
            None => lock_home()?,
        };
        std::fs::create_dir_all(&dir).map_err(|e| BridgeError::internal(format!("listen lock folder: {e}")))?;
        Ok(dir)
    }

    pub fn conn(&self) -> Result<Connection, BridgeError> {
        match &self.db {
            Some(path) => {
                let conn = Connection::open(path).map_err(|e| BridgeError::internal(e.to_string()))?;
                conn.busy_timeout(Duration::from_secs(5)).map_err(|e| BridgeError::internal(e.to_string()))?;
                store::apply_schema(&conn).map_err(BridgeError::internal)?;
                Ok(conn)
            }
            None => app_conn(),
        }
    }

    fn api(&self, platform: Platform) -> String {
        self.base.clone().unwrap_or_else(|| platform.origin().to_owned())
    }

    /// Where a (checked) webhook address is posted: itself, or the mock's same path.
    fn webhook(&self, url: &Url) -> String {
        match &self.base {
            Some(base) => format!("{base}{}", url.path()),
            None => url.to_string(),
        }
    }
}

#[cfg(not(test))]
fn lock_home() -> Result<PathBuf, BridgeError> {
    let db = crate::db::product_db_path().map_err(BridgeError::internal)?;
    Ok(db.parent().ok_or_else(|| BridgeError::internal("the database has no folder"))?.join("bot-listen-locks"))
}

#[cfg(test)]
fn lock_home() -> Result<PathBuf, BridgeError> {
    Err(BridgeError::internal("tests never use the product folder"))
}

#[cfg(not(test))]
fn app_conn() -> Result<Connection, BridgeError> {
    crate::db::open_product_db_shared().map_err(|e| BridgeError::internal(format!("settings database: {e}")))
}

/// Tests never open the product database.
#[cfg(test)]
fn app_conn() -> Result<Connection, BridgeError> {
    Err(BridgeError::internal("tests never open the product database"))
}

// --- the tenant token, per bot ------------------------------------------------------------------

struct Cached {
    revision: i64,
    token: zeroize::Zeroizing<String>,
    expires: Instant,
}

type Slot = Arc<tokio::sync::Mutex<Option<Cached>>>;

fn tokens() -> &'static Mutex<HashMap<String, Slot>> {
    static TOKENS: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    TOKENS.get_or_init(Default::default)
}

/// A bot changed or went: its token goes (one being fetched lands in a slot nobody reads).
pub fn forget(bot_id: &str) {
    tokens().lock().unwrap_or_else(|e| e.into_inner()).remove(bot_id);
    sends().lock().unwrap_or_else(|e| e.into_inner()).remove(bot_id);
}

/// Every bot may have changed (a settings import).
pub fn forget_all() {
    tokens().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// The app bot's tenant token for this revision of its settings: the one kept while it has more than
/// `REFRESH_BEFORE` to live, else a new one. Callers at the same time wait for one fetch.
async fn tenant_token(ctx: &Ctx, bot: &BotDetail) -> Result<String, BridgeError> {
    let Config::App { platform, app_id, app_secret, .. } = &bot.config else { return Err(not_app()) };
    let slot = Arc::clone(tokens().lock().unwrap_or_else(|e| e.into_inner()).entry(bot.id.clone()).or_default());
    let mut kept = slot.lock().await;
    if let Some(c) = kept.as_ref().filter(|c| c.revision == bot.revision && c.expires > Instant::now() + REFRESH_BEFORE) {
        return Ok(c.token.to_string());
    }
    let (token, lives) = lark::tenant_token(&ctx.api(*platform), app_id, app_secret).await?;
    *kept = Some(Cached { revision: bot.revision, token: zeroize::Zeroizing::new(token.clone()), expires: Instant::now() + Duration::from_secs(lives) });
    Ok(token)
}

// --- rate limit ----------------------------------------------------------------------------------

fn sends() -> &'static Mutex<HashMap<String, VecDeque<Instant>>> {
    static SENDS: OnceLock<Mutex<HashMap<String, VecDeque<Instant>>>> = OnceLock::new();
    SENDS.get_or_init(Default::default)
}

/// Counts a send of `bot_id`, or refuses it past the limits.
fn take_send(bot_id: &str) -> Result<(), BridgeError> {
    let now = Instant::now();
    let mut all = sends().lock().unwrap_or_else(|e| e.into_inner());
    let times = all.entry(bot_id.to_owned()).or_default();
    while times.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60)) {
        times.pop_front();
    }
    let last_second = times.iter().filter(|t| now.duration_since(**t) < Duration::from_secs(1)).count();
    if last_second >= PER_SECOND || times.len() >= PER_MINUTE {
        return Err(lark::rate_limited());
    }
    times.push_back(now);
    Ok(())
}

// --- operations ---------------------------------------------------------------------------------

pub fn not_app() -> BridgeError {
    BridgeError::new("NOT_APP_BOT", "这是群机器人（Webhook），只有应用机器人才能做这件事", "This is a group (webhook) bot; only an app bot can do this", false)
}

pub fn create(ctx: &Ctx, draft: &Draft) -> Result<BotDetail, BridgeError> {
    let (name, config) = checked(draft)?;
    let conn = ctx.conn()?;
    if store::count(&conn, "bots")? >= store::MAX_BOTS {
        return Err(invalid("机器人太多了", "Too many bots"));
    }
    let id = format!("bot_{}", uuid::Uuid::new_v4().simple());
    store::insert(&conn, &id, &name, &config, 1, store::now_ms())?;
    store::require(&conn, &id)
}

pub fn update(ctx: &Ctx, id: &str, revision: i64, draft: &Draft) -> Result<BotDetail, BridgeError> {
    check_id(id)?;
    let (name, config) = checked(draft)?;
    let conn = ctx.conn()?;
    let old = store::require(&conn, id)?;
    if old.revision != revision {
        return Err(store::conflict());
    }
    if let (Config::App { platform: was, app_secret: old_secret, .. }, Config::App { platform: now, app_secret: new_secret, .. }) = (&old.config, &config) {
        if was != now && old_secret == new_secret {
            return Err(BridgeError::new(
                "SECRET_REQUIRED",
                "换了平台（Lark ↔ 飞书），请重新填 App Secret",
                "The platform changed (Lark ↔ Feishu); enter the App Secret again",
                false,
            ));
        }
    }
    store::update(&conn, id, revision, &name, &config)?;
    forget(id);
    store::require(&conn, id)
}

pub fn delete(ctx: &Ctx, id: &str, revision: i64) -> Result<(), BridgeError> {
    check_id(id)?;
    store::delete(&mut ctx.conn()?, id, revision)?;
    listen::stop(id);
    forget(id);
    Ok(())
}

pub fn get(ctx: &Ctx, id: &str) -> Result<BotDetail, BridgeError> {
    check_id(id)?;
    store::require(&ctx.conn()?, id)
}

fn destination(target: Option<&Target>) -> String {
    match target {
        None => "webhook".into(),
        Some(Target { kind: TargetKind::Chat, id }) => format!("chat:{id}"),
        Some(Target { kind: TargetKind::User, id }) => format!("user:{id}"),
    }
}

/// Sends one message and records it. `Err`: nothing was sent (a check, the rate limit, the token); otherwise the
/// result says sent, failed (Lark refused) or unknown (no answer), and is in the history.
pub async fn send(ctx: &Ctx, id: &str, target: Option<Target>, message: &Message) -> Result<SendResult, BridgeError> {
    send_as(ctx, id, target, message, None, Source::or_ai(Source::Owner)).await
}

/// The body Lark gets for `message` from `bot` to `target`, checked, before a webhook's signature is added (`send`
/// posts it; the AI's `bot_preview` shows it without sending).
pub fn body_of(bot: &BotDetail, target: Option<&Target>, message: &Message) -> Result<Value, BridgeError> {
    message.check()?;
    let (msg_type, content) = message.content();
    if let Message::Blocks { .. } = message {
        // Never a card with a `{{variable}}` left in it.
        let left = tools::template_vars(&content);
        if !left.is_empty() {
            return Err(BridgeError::new("VARS_UNFILLED", format!("还有变量没填：{}，没有发送", left.join("、")), format!("Variables not filled: {}; nothing was sent", left.join(", ")), false));
        }
        if content.to_string().contains("{{") {
            return Err(BridgeError::new("VARS_UNFILLED", "卡片里还有「{{」，不是能填的变量，没有发送", "The card still holds \"{{\" that is not a variable; nothing was sent", false));
        }
        let (bytes, limit) = blocks::request_size(&content, Some(&bot.config));
        if bytes > limit {
            return Err(invalid(&format!("卡片太大（{} KB，这个机器人最多 {} KB）", bytes.div_ceil(1000), limit / 1000), &format!("The card is too large ({} KB; this bot takes at most {} KB)", bytes.div_ceil(1000), limit / 1000)));
        }
    }
    match &bot.config {
        Config::Webhook { keyword, .. } => {
            if target.is_some() {
                return Err(invalid("群机器人只能发到它自己的群，不用选发到哪里", "A group bot sends to its own group only; leave the destination empty"));
            }
            if let Some(keyword) = keyword.as_deref().filter(|k| !mentions(&content, k)) {
                return Err(BridgeError::new(
                    "KEYWORD_MISMATCH",
                    format!("关键词不匹配：这个群机器人要求消息里有「{keyword}」，没有发送"),
                    format!("Keyword mismatch: this group bot needs \"{keyword}\" in the message; nothing was sent"),
                    false,
                ));
            }
            Ok(match msg_type {
                "text" => json!({ "msg_type": "text", "content": content }),
                _ => json!({ "msg_type": "interactive", "card": content }),
            })
        }
        Config::App { .. } => {
            let Some(target) = target else {
                return Err(invalid("请选发到哪个群或哪个人", "Choose the chat or the person to send to"));
            };
            check_receiver(&target.id)?;
            Ok(json!({ "receive_id": target.id, "msg_type": msg_type, "content": content.to_string() }))
        }
    }
}

/// `send`, with who caused it and the history line's summary given by the caller (another module's sends, e.g. 告警推送).
pub async fn send_as(ctx: &Ctx, id: &str, target: Option<Target>, message: &Message, summary: Option<String>, source: Source) -> Result<SendResult, BridgeError> {
    check_id(id)?;
    let bot = store::require(&ctx.conn()?, id)?;
    let mut body = body_of(&bot, target.as_ref(), message)?;
    let (url, token) = match &bot.config {
        Config::Webhook { url, secret, .. } => {
            let url = webhook_url(url)?;
            if let Some(secret) = secret {
                let timestamp = store::now_ms() / 1000;
                body["timestamp"] = json!(timestamp.to_string());
                body["sign"] = json!(sign(timestamp, secret));
            }
            take_send(id)?;
            (ctx.webhook(&url), None)
        }
        Config::App { platform, .. } => {
            take_send(id)?;
            let token = tenant_token(ctx, &bot).await?;
            let id_type = match target.as_ref().map(|t| &t.kind) {
                Some(TargetKind::User) => "open_id",
                _ => "chat_id",
            };
            (format!("{}/open-apis/im/v1/messages?receive_id_type={id_type}", ctx.api(*platform)), Some(token))
        }
    };
    let outcome = lark::post(&url, token.as_deref(), &body, ctx.send_timeout).await;
    let result = match outcome {
        lark::Outcome::Sent(message_id) => SendResult { status: "sent", message_id, error: None },
        lark::Outcome::Failed(e) => {
            if e.code == "TOKEN_INVALID" {
                forget(id);
            }
            SendResult { status: "failed", message_id: None, error: Some(e) }
        }
        lark::Outcome::Unknown(e) => SendResult { status: "unknown", message_id: None, error: Some(e) },
    };
    // The kept chats may be out of date: a chat they do not list (the bot joined it), or one a send failed to.
    if let Some(Target { kind: TargetKind::Chat, id: chat_id }) = &target {
        if result.status != "sent" || !chat_kept(id, chat_id) {
            forget_chats(id);
        }
    }
    let (title, text, color) = message.parts();
    let (source, source_detail) = source.columns();
    let entry = HistoryEntry {
        id: 0,
        bot_id: id.to_owned(),
        at: store::now_ms(),
        direction: "out".into(),
        destination: destination(target.as_ref()),
        summary: summary.map_or_else(|| message.summary(), |s| s.chars().take(200).collect()),
        status: result.status.into(),
        error: result.error.clone(),
        message_id: result.message_id.clone(),
        title,
        body: text,
        color,
        source,
        source_detail,
        ..HistoryEntry::default()
    };
    // The message is out: a history that cannot be written does not turn it into a failure.
    if let Err(e) = ctx.conn().and_then(|conn| store::record(&conn, &entry, ctx.keep_history).and_then(|id| kept::put(&conn, id, message))) {
        eprintln!("bots: could not record a send: {}", e.code);
    }
    Ok(result)
}

/// Whether any text in the message holds `word` (what Lark checks a group bot's keyword against).
pub(crate) fn mentions(value: &Value, word: &str) -> bool {
    match value {
        Value::String(text) => text.contains(word),
        Value::Array(items) => items.iter().any(|v| mentions(v, word)),
        Value::Object(map) => map.values().any(|v| mentions(v, word)),
        _ => false,
    }
}

pub(crate) fn check_receiver(id: &str) -> Result<(), BridgeError> {
    if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(invalid("群或人的 ID 不对", "The chat or person id is not valid"));
    }
    Ok(())
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub name: String,
    pub avatar_url: Option<String>,
    pub open_id: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    /// `ok` or `failed`.
    pub status: &'static str,
    /// What was checked: `address` (a webhook: its address only, nothing sent) or `credentials` (an app bot).
    pub checked: &'static str,
    pub profile: Option<Profile>,
    pub error: Option<BridgeError>,
}

async fn app_profile(ctx: &Ctx, bot: &BotDetail) -> Result<Profile, BridgeError> {
    let Config::App { platform, .. } = &bot.config else { return Err(not_app()) };
    let token = tenant_token(ctx, bot).await?;
    let info = lark::bot_info(&ctx.api(*platform), &token).await?;
    let text = |k: &str| info.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    Ok(Profile { name: text("app_name").unwrap_or_default(), avatar_url: text("avatar_url"), open_id: text("open_id") })
}

pub async fn profile(ctx: &Ctx, id: &str) -> Result<Profile, BridgeError> {
    let bot = get(ctx, id)?;
    app_profile(ctx, &bot).await
}

/// "测试连接": an app bot fetches a fresh token and its profile; a webhook's address is checked and nothing is sent
/// (`test_send` sends a real message on request).
pub async fn test(ctx: &Ctx, id: &str) -> Result<TestResult, BridgeError> {
    let bot = get(ctx, id)?;
    let started = Instant::now();
    let result = match &bot.config {
        Config::Webhook { url, .. } => {
            let error = webhook_url(url).err();
            return Ok(TestResult { status: if error.is_none() { "ok" } else { "failed" }, checked: "address", profile: None, error });
        }
        Config::App { .. } => {
            // A fresh token: the test is of the credentials as Lark sees them now.
            forget(id);
            match app_profile(ctx, &bot).await {
                Ok(profile) => TestResult { status: "ok", checked: "credentials", profile: Some(profile), error: None },
                Err(e) if e.code.starts_with("SASE_") => return Err(e),
                Err(e) => TestResult { status: "failed", checked: "credentials", profile: None, error: Some(e) },
            }
        }
    };
    let last = LastTest { at: store::now_ms(), ok: result.status == "ok", error: result.error.clone(), ms: Some(elapsed_ms(started)) };
    store::set_last_test(&ctx.conn()?, id, bot.revision, &last)?;
    Ok(result)
}

fn elapsed_ms(started: Instant) -> i64 {
    i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX)
}

/// A real text message, as a test; it is in the history and is the bot's last test.
pub async fn test_send(ctx: &Ctx, id: &str, target: Option<Target>, text: String) -> Result<SendResult, BridgeError> {
    let revision = get(ctx, id)?.revision;
    let started = Instant::now();
    let result = send(ctx, id, target, &Message::Text { text }).await?;
    let last = LastTest { at: store::now_ms(), ok: result.status == "sent", error: result.error.clone(), ms: Some(elapsed_ms(started)) };
    store::set_last_test(&ctx.conn()?, id, revision, &last)?;
    Ok(result)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub chat_id: String,
    pub name: String,
    pub avatar_url: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    pub items: Vec<Chat>,
    pub page_token: Option<String>,
    pub has_more: bool,
    /// When this page was read from Lark (ms): it may be a kept one (`CHATS_KEEP_MS`).
    pub read_at: i64,
}

/// How long a page of chats is kept, so 机器人's home (every app bot's card) does not ask Lark on every visit.
const CHATS_KEEP_MS: i64 = 5 * 60 * 1000;

/// Kept pages of chats by (Lark address, bot, its revision, page token): a changed bot misses.
type ChatsKey = (String, String, i64, String);
static CHATS: Mutex<Option<HashMap<ChatsKey, (i64, ChatPage)>>> = Mutex::new(None);

fn kept_chats() -> std::sync::MutexGuard<'static, Option<HashMap<ChatsKey, (i64, ChatPage)>>> {
    CHATS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Drops every kept page of `bot_id`'s chats.
fn forget_chats(bot_id: &str) {
    if let Some(all) = kept_chats().as_mut() {
        all.retain(|(_, bot, _, _), _| bot != bot_id);
    }
}

/// Whether a kept page of `bot_id`'s chats lists `chat_id`.
fn chat_kept(bot_id: &str, chat_id: &str) -> bool {
    kept_chats().as_ref().is_some_and(|all| all.iter().any(|((_, bot, _, _), (_, page))| bot == bot_id && page.items.iter().any(|c| c.chat_id == chat_id)))
}

/// One page of the chats the app bot is in: a page read in the last 5 minutes unless `fresh` (刷新), which reads
/// the first page again and drops the bot's other kept pages.
pub async fn chats(ctx: &Ctx, id: &str, page_token: Option<&str>, fresh: bool) -> Result<ChatPage, BridgeError> {
    let bot = get(ctx, id)?;
    let Config::App { platform, .. } = &bot.config else { return Err(not_app()) };
    let page_token = page_token.map(str::trim).filter(|p| !p.is_empty());
    if page_token.is_some_and(|p| p.len() > 512 || !plain(p)) {
        return Err(BridgeError::invalid("page_token"));
    }
    let key: ChatsKey = (ctx.api(*platform), bot.id.clone(), bot.revision, page_token.unwrap_or_default().to_owned());
    if fresh {
        forget_chats(&bot.id);
    } else if let Some((at, page)) = kept_chats().as_ref().and_then(|all| all.get(&key)) {
        if store::now_ms() - at < CHATS_KEEP_MS {
            return Ok(page.clone());
        }
    }
    // A first page read again starts the list over: later pages are never older than it.
    if page_token.is_none() {
        forget_chats(&bot.id);
    }
    let token = tenant_token(ctx, &bot).await?;
    let data = lark::chats(&ctx.api(*platform), &token, page_token).await?;
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    let items = data
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| Some(Chat { chat_id: text(c, "chat_id")?, name: text(c, "name").unwrap_or_default(), avatar_url: text(c, "avatar") }))
        .collect();
    let has_more = data.get("has_more").and_then(Value::as_bool).unwrap_or(false);
    let read_at = store::now_ms();
    let page = ChatPage { items, page_token: text(&data, "page_token").filter(|_| has_more), has_more, read_at };
    kept_chats().get_or_insert_with(HashMap::new).insert(key, (read_at, page.clone()));
    Ok(page)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub open_id: String,
    pub name: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemberPage {
    pub items: Vec<Member>,
    pub page_token: Option<String>,
    pub has_more: bool,
}

/// One page of a chat's members (for picking who may use a command).
pub async fn members(ctx: &Ctx, id: &str, chat_id: &str, page_token: Option<&str>) -> Result<MemberPage, BridgeError> {
    let bot = get(ctx, id)?;
    let Config::App { platform, .. } = &bot.config else { return Err(not_app()) };
    check_receiver(chat_id)?;
    let page_token = page_token.map(str::trim).filter(|p| !p.is_empty());
    if page_token.is_some_and(|p| p.len() > 512 || !plain(p)) {
        return Err(BridgeError::invalid("page_token"));
    }
    let token = tenant_token(ctx, &bot).await?;
    let data = lark::chat_members(&ctx.api(*platform), &token, chat_id, page_token).await?;
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    let items = data.get("items").and_then(Value::as_array).into_iter().flatten().filter_map(|m| Some(Member { open_id: text(m, "member_id")?, name: text(m, "name").unwrap_or_default() })).collect();
    let has_more = data.get("has_more").and_then(Value::as_bool).unwrap_or(false);
    Ok(MemberPage { items, page_token: text(&data, "page_token").filter(|_| has_more), has_more })
}

pub fn history(ctx: &Ctx, id: Option<&str>, limit: Option<u32>, before: Option<i64>, filter: &store::HistoryFilter) -> Result<Vec<HistoryEntry>, BridgeError> {
    if let Some(id) = id {
        check_id(id)?;
    }
    let conn = ctx.conn()?;
    // A 确认 nobody pressed in time shows as expired.
    chat::sweep_expired(&conn)?;
    store::history(&conn, id, limit.unwrap_or(50).clamp(1, 200), before, filter)
}

// --- templates -------------------------------------------------------------------------------------

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemplateDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    pub body: Value,
}

/// A template's body checked as the message it makes.
pub fn template_message(kind: &str, body: &Value) -> Result<Message, BridgeError> {
    let mut tagged = body.as_object().cloned().ok_or_else(|| BridgeError::invalid("body must be an object"))?;
    if !matches!(kind, "text" | "card" | "blocks") {
        return Err(BridgeError::invalid("kind must be text, card or blocks"));
    }
    if kind == "blocks" {
        let parsed = blocks::blocks_body(body)?;
        let message = Message::Blocks { doc: parsed.doc, values: Default::default(), template_id: None };
        message.check()?;
        return Ok(message);
    }
    tagged.insert("kind".into(), json!(kind));
    let message: Message = serde_json::from_value(Value::Object(tagged)).map_err(|e| BridgeError::invalid(e.to_string()))?;
    message.check()?;
    Ok(message)
}

pub fn template_checked(draft: &TemplateDraft, id: String, created_at: i64) -> Result<Template, BridgeError> {
    let name = draft.name.trim();
    if name.is_empty() || name.chars().count() > 64 || !plain(name) {
        return Err(invalid("模板要有名字，最多 64 个字", "A template needs a name, at most 64 characters"));
    }
    template_message(&draft.kind, &draft.body)?;
    Ok(Template { id, name: name.to_owned(), kind: draft.kind.clone(), body: draft.body.clone(), created_at, updated_at: store::now_ms() })
}

pub fn template_save(ctx: &Ctx, draft: &TemplateDraft) -> Result<Template, BridgeError> {
    let conn = ctx.conn()?;
    let existing = match &draft.id {
        Some(id) => {
            check_id(id)?;
            store::templates(&conn)?.into_iter().find(|t| &t.id == id)
        }
        None => None,
    };
    if existing.is_none() && store::count(&conn, "bot_templates")? >= store::MAX_TEMPLATES {
        return Err(invalid("模板太多了", "Too many templates"));
    }
    if draft.id.as_deref().is_some_and(|id| id.starts_with("starter_")) {
        return Err(invalid("示例模板不能改，请另存一个", "A starter cannot be changed; save a copy"));
    }
    let id = draft.id.clone().unwrap_or_else(|| format!("tpl_{}", uuid::Uuid::new_v4().simple()));
    let template = template_checked(draft, id, existing.map(|t| t.created_at).unwrap_or_else(store::now_ms))?;
    store::put_template(&conn, &template)?;
    Ok(template)
}

pub fn template_delete(ctx: &Ctx, id: &str) -> Result<(), BridgeError> {
    check_id(id)?;
    store::delete_template(&ctx.conn()?, id)?;
    Ok(())
}

// --- settings export / import -----------------------------------------------------------------------

/// A bot as the settings file holds it (secrets in plain text, the owner's decision).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BotOut {
    pub id: String,
    pub name: String,
    pub config: Config,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TemplateOut {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub body: Value,
}

pub fn export(conn: &Connection) -> Result<(Vec<BotOut>, Vec<TemplateOut>), String> {
    let bots = store::all(conn).map_err(|e| e.message_en)?.into_iter().map(|b| BotOut { id: b.id, name: b.name, config: b.config }).collect();
    let templates = store::templates(conn).map_err(|e| e.message_en)?.into_iter().map(|t| TemplateOut { id: t.id, name: t.name, kind: t.kind, body: t.body }).collect();
    Ok((bots, templates))
}

/// Refuses what `import` would (before an import writes anything).
pub fn check_import(bots: Option<&[BotOut]>, templates: Option<&[TemplateOut]>) -> Result<(), String> {
    let mut ids = std::collections::BTreeSet::new();
    for bot in bots.into_iter().flatten() {
        check_id(&bot.id).map_err(|_| format!("bots.bots: the id {:?} is not valid", bot.id))?;
        if !ids.insert(bot.id.as_str()) {
            return Err(format!("bots.bots: two bots have the id {}", bot.id));
        }
        checked(&Draft { name: bot.name.clone(), config: bot.config.clone() }).map_err(|e| format!("bots.bots: {}: {}", bot.id, e.message_en))?;
    }
    let mut ids = std::collections::BTreeSet::new();
    for t in templates.into_iter().flatten() {
        check_id(&t.id).map_err(|_| format!("bots.templates: the id {:?} is not valid", t.id))?;
        if !ids.insert(t.id.as_str()) {
            return Err(format!("bots.templates: two templates have the id {}", t.id));
        }
        template_checked(&TemplateDraft { id: None, name: t.name.clone(), kind: t.kind.clone(), body: t.body.clone() }, t.id.clone(), 0).map_err(|e| format!("bots.templates: {}: {}", t.id, e.message_en))?;
    }
    Ok(())
}

/// Replaces the bots (`Some`) and templates (`Some`) with the file's, in the file's order. A bot kept keeps its
/// history and gets a new revision (a page open on it must reload); one gone loses its history. Nothing starts: no
/// token is fetched, nothing is sent, and every app bot's 听 @ 命令 is off.
pub fn import(conn: &Connection, bots: Option<&[BotOut]>, templates: Option<&[TemplateOut]>) -> Result<(), String> {
    check_import(bots, templates)?;
    let now = store::now_ms();
    if let Some(bots) = bots {
        let before: HashMap<String, i64> = store::all(conn).map_err(|e| e.message_en)?.into_iter().map(|b| (b.id, b.revision)).collect();
        conn.execute("DELETE FROM bots", []).map_err(|e| e.to_string())?;
        // Every listener stops: an imported bot's 听 @ 命令 arrives off (the owner turns it on after looking).
        for bot in store::all(conn).map_err(|e| e.message_en)? {
            listen::stop(&bot.id);
        }
        for (i, bot) in (0..).zip(bots) {
            let (name, config) = checked(&Draft { name: bot.name.clone(), config: bot.config.clone() }).map_err(|e| e.message_en)?;
            let config = match config {
                Config::App { platform, app_id, app_secret, .. } => Config::App { platform, app_id, app_secret, listen: false },
                webhook => webhook,
            };
            let revision = before.get(&bot.id).map_or(1, |r| r + 1);
            // The list is ordered by creation: the file's order.
            store::insert(conn, &bot.id, &name, &config, revision, now + i).map_err(|e| e.message_en)?;
        }
        for table in ["bot_history", "bot_confirms", "bot_inbound"] {
            conn.execute(&format!("DELETE FROM {table} WHERE bot_id NOT IN (SELECT id FROM bots)"), []).map_err(|e| e.to_string())?;
        }
        forget_all();
    }
    if let Some(templates) = templates {
        conn.execute("DELETE FROM bot_templates", []).map_err(|e| e.to_string())?;
        for (i, t) in (0..).zip(templates) {
            let draft = TemplateDraft { id: None, name: t.name.clone(), kind: t.kind.clone(), body: t.body.clone() };
            store::put_template(conn, &template_checked(&draft, t.id.clone(), now + i).map_err(|e| e.message_en)?).map_err(|e| e.message_en)?;
        }
    }
    Ok(())
}

/// Registered on the AI bridge (`ai_bridge::registry::REGISTRARS`).
pub fn register_ai_tools() {
    tools::register();
}
