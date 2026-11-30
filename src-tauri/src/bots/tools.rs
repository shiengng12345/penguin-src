//! The bots' AI tools: list the bots (no credential), the chats an app bot is in, the message templates (with the
//! `{{variables}}` they take), read the history (sent messages, inbound @commands and their steps, connection gaps),
//! and send a message, written out or from a template rendered here
//! (asks the owner first, every time, showing the bot, where to, and the fully rendered message). Creating, changing,
//! deleting, testing a bot, editing templates or rules, the chat commands (命令) and the 听 @ 命令 switch (standing
//! authority to act on Lark's word), and reading credentials are the owner's alone: no tool. The
//! UI's `bot_list`, `bot_history`, `bot_send`, `bot_list_chats` and `bot_list_templates` run the same `run`.
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{blocks, Ctx, Message, Source, Target, TargetKind, COLORS};
use crate::ai_bridge::{BridgeError, Capability, ConfirmSummary, ToolFuture, ToolHandler};
use crate::ops::tools::{BridgeGate, Gate};

pub const BOT_LIST: Capability = crate::capability!(bot, list, Allow);
pub const BOT_HISTORY: Capability = crate::capability!(bot, history, Allow);
pub const BOT_SEND: Capability = crate::capability!(bot, send, Ask);
/// Create or change a 卡片积木 template (never delete): the owner approves each.
pub const BOT_TEMPLATE_EDIT: Capability = crate::capability!(bot, template_edit, Ask);

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct NoArgs {}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct HistoryArgs {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub before: Option<i64>,
    /// The AI's name for `before`: the `nextCursor` of the previous page.
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub direction: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub problem: Option<bool>,
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub since: Option<i64>,
    #[serde(default)]
    pub until: Option<i64>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
}

/// The `source` values bot_history filters by (`unknown`: lines saved before the source was kept).
const SOURCES: [&str; 7] = ["owner", "retry", "ai", "grafana", "command", "listen", "unknown"];

impl HistoryArgs {
    fn filter(self) -> Result<super::store::HistoryFilter, BridgeError> {
        if self.direction.as_deref().is_some_and(|d| !matches!(d, "in" | "out" | "gap")) {
            return Err(BridgeError::invalid("direction is in, out or gap"));
        }
        if self.source.as_deref().is_some_and(|s| !SOURCES.contains(&s)) {
            return Err(BridgeError::invalid(format!("source is one of {}", SOURCES.join(", "))));
        }
        if self.since.is_some_and(|t| t < 0) || self.until.is_some_and(|t| t < 0) {
            return Err(BridgeError::invalid("since and until are times in ms, not negative"));
        }
        let plain = |d: &str| d.len() <= 140 && d.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-:".contains(&b));
        if self.destination.as_deref().is_some_and(|d| !plain(d)) {
            return Err(BridgeError::invalid("destination is webhook, chat:<chat_id> or user:<open_id>"));
        }
        let query = self.query.map(|q| q.trim().to_owned()).filter(|q| !q.is_empty());
        if query.as_deref().is_some_and(|q| q.chars().count() > 200) {
            return Err(BridgeError::invalid("query is at most 200 characters"));
        }
        Ok(super::store::HistoryFilter {
            direction: self.direction,
            status: self.status,
            problem: self.problem.unwrap_or(false),
            destination: self.destination,
            since: self.since,
            until: self.until,
            source: self.source,
            query,
        })
    }
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SendArgs {
    pub id: String,
    #[serde(default)]
    pub target: Option<Target>,
    /// The message written out, or a template (`template_id`) and its `vars`: one of the two.
    #[serde(default)]
    pub message: Option<Message>,
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub vars: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ChatsArgs {
    pub id: String,
    #[serde(default)]
    pub cursor: Option<String>,
}

static VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}").expect("VAR"));

fn strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => out.push(s.clone()),
        Value::Array(items) => items.iter().for_each(|v| strings(v, out)),
        Value::Object(map) => {
            // A card read top to bottom: title, text, body, buttons, then the rest.
            const FIRST: [&str; 4] = ["title", "text", "body", "buttons"];
            FIRST.iter().filter_map(|k| map.get(*k)).for_each(|v| strings(v, out));
            map.iter().filter(|(k, _)| !FIRST.contains(&k.as_str())).for_each(|(_, v)| strings(v, out));
        }
        _ => {}
    }
}

/// The `{{name}}` variables a template body takes, in the order they first appear.
pub fn template_vars(body: &Value) -> Vec<String> {
    if let Ok(b) = serde_json::from_value::<blocks::BlocksBody>(body.clone()) {
        return b.doc.variables();
    }
    let mut texts = Vec::new();
    strings(body, &mut texts);
    let mut names: Vec<String> = Vec::new();
    for text in &texts {
        for c in VAR.captures_iter(text) {
            if !names.contains(&c[1].to_owned()) {
                names.push(c[1].to_owned());
            }
        }
    }
    names
}

fn fill(value: &Value, vars: &BTreeMap<String, String>) -> Value {
    match value {
        Value::String(s) => json!(VAR.replace_all(s, |c: &regex::Captures| vars.get(&c[1]).cloned().unwrap_or_default()).into_owned()),
        Value::Array(items) => Value::Array(items.iter().map(|v| fill(v, vars)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), fill(v, vars))).collect()),
        other => other.clone(),
    }
}

/// A template with every `{{variable}}` filled in, checked as the message it makes. A variable left out, or one the
/// template does not take, is refused: nothing is sent half-filled.
pub fn render(template: &super::Template, vars: &BTreeMap<String, String>) -> Result<Message, BridgeError> {
    let wanted = template_vars(&template.body);
    let missing: Vec<&str> = wanted.iter().filter(|w| !vars.contains_key(*w)).map(String::as_str).collect();
    if !missing.is_empty() {
        return Err(BridgeError::invalid(format!("template {} needs the variables {} (it takes: {})", template.name, missing.join(", "), wanted.join(", "))));
    }
    if let Some(extra) = vars.keys().find(|k| !wanted.contains(k)) {
        return Err(BridgeError::invalid(format!("template {} has no variable {extra} (it takes: {})", template.name, wanted.join(", "))));
    }
    if vars.values().any(|v| v.chars().count() > 4000 || v.chars().any(|c| c.is_control() && c != '\n' && c != '\t')) {
        return Err(BridgeError::invalid("a variable's value is at most 4000 characters, without control characters"));
    }
    if template.kind == "blocks" {
        // Kept with its variables and their values (再用这张 shows them again), filled by `Message::content`.
        let body = blocks::blocks_body(&template.body)?;
        let message = Message::Blocks { doc: body.doc, values: vars.clone(), template_id: Some(template.id.clone()) };
        message.check()?;
        return Ok(message);
    }
    super::template_message(&template.kind, &fill(&template.body, vars))
}

/// What a send sends: the message given, or the template rendered.
pub fn message_of(a: &SendArgs, ctx: &Ctx) -> Result<Message, BridgeError> {
    match (&a.message, &a.template_id) {
        (Some(message), None) if a.vars.is_none() => {
            message.check()?;
            Ok(message.clone())
        }
        // Inline blocks fill their {{variables}} from vars too, as a template's would (UAT 1.16.0).
        (Some(Message::Blocks { doc, values, template_id }), None) => {
            let mut values = values.clone();
            values.extend(a.vars.clone().unwrap_or_default());
            let message = Message::Blocks { doc: doc.clone(), values, template_id: template_id.clone() };
            message.check()?;
            Ok(message)
        }
        (None, Some(id)) => {
            super::check_id(id)?;
            let template = find_template(ctx, id)?;
            render(&template, a.vars.as_ref().unwrap_or(&BTreeMap::new()))
        }
        (Some(_), None) => Err(BridgeError::invalid("vars fill a blocks card or a template: a text or card message takes none")),
        _ => Err(BridgeError::invalid("give either message, or template_id with its vars")),
    }
}

/// A saved template, or one of the four starters (`starter_*`).
pub fn find_template(ctx: &Ctx, id: &str) -> Result<super::Template, BridgeError> {
    super::check_id(id)?;
    let saved = super::store::templates(&ctx.conn()?)?;
    saved.into_iter().chain(blocks::starter_templates()).find(|t| t.id == id).ok_or_else(|| BridgeError::invalid(format!("no template {id} (bot_list_templates lists them)")))
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct CardPreviewArgs {
    #[serde(default)]
    pub doc: Option<blocks::CardDoc>,
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub values: BTreeMap<String, String>,
    #[serde(default, rename = "botId", alias = "bot_id")]
    pub bot_id: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct FromHistoryArgs {
    pub history_id: i64,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct TemplateReadArgs {
    pub id: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct TemplateSaveArgs {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub doc: blocks::CardDoc,
    #[serde(default)]
    pub examples: BTreeMap<String, String>,
}

/// A template as blocks: a `blocks` one as it is, an old card converted (what blocks cannot hold counted in `dropped`).
pub fn template_blocks(t: &super::Template) -> Result<Value, BridgeError> {
    let base = json!({ "id": t.id, "name": t.name, "kind": t.kind, "starter": t.id.starts_with("starter_"), "variables": template_vars(&t.body) });
    let extra = match t.kind.as_str() {
        "blocks" => {
            let b = blocks::blocks_body(&t.body)?;
            json!({ "doc": b.doc, "examples": b.examples, "converted": false, "dropped": 0 })
        }
        "card" => {
            let message = super::template_message(&t.kind, &t.body)?;
            let (doc, dropped) = blocks::from_message(&message).ok_or_else(|| BridgeError::internal("card"))?;
            json!({ "doc": doc, "examples": {}, "converted": true, "dropped": dropped })
        }
        _ => json!({ "text": t.body.get("text").cloned().unwrap_or_default(), "note": "a text template has no blocks" }),
    };
    let mut out = base;
    out.as_object_mut().into_iter().zip(extra.as_object()).for_each(|(o, e)| o.extend(e.clone()));
    Ok(out)
}

fn template_save(a: &TemplateSaveArgs, ctx: &Ctx) -> Result<super::Template, BridgeError> {
    let body = to_value(blocks::BlocksBody { doc: a.doc.clone(), examples: a.examples.clone() })?;
    super::template_save(ctx, &super::TemplateDraft { id: a.id.clone(), name: a.name.clone(), kind: "blocks".into(), body })
}

/// The 卡片积木 preview (the page's live preview and the AI's): filled, compiled, measured, warned.
pub fn card_preview(a: CardPreviewArgs, ctx: &Ctx) -> Result<Value, BridgeError> {
    blocks::check_values(&a.values)?;
    let doc = match (a.doc, &a.template_id) {
        (Some(doc), None) => doc,
        (None, Some(id)) => {
            let t = find_template(ctx, id)?;
            serde_json::from_value(template_blocks(&t)?.get("doc").cloned().ok_or_else(|| BridgeError::invalid(format!("template {id} is text, not a card")))?).map_err(|e| BridgeError::internal(e.to_string()))?
        }
        _ => return Err(BridgeError::invalid("give either doc or template_id")),
    };
    let bot = match &a.bot_id {
        Some(id) => {
            super::check_id(id)?;
            Some(super::store::require(&ctx.conn()?, id)?.config)
        }
        None => None,
    };
    let preview = blocks::preview(&doc, &a.values, bot.as_ref());
    let mut out = to_value(preview)?;
    out["doc"] = to_value(&doc)?;
    Ok(out)
}

fn parse<T: DeserializeOwned>(args: Value) -> Result<T, BridgeError> {
    serde_json::from_value(args).map_err(|e| BridgeError::invalid(e.to_string()))
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, BridgeError> {
    serde_json::to_value(value).map_err(|e| BridgeError::internal(e.to_string()))
}

pub struct Spec {
    pub name: &'static str,
    pub cap: Capability,
    pub description: &'static str,
    pub schema: fn() -> Value,
    pub example: fn() -> Value,
}

fn object(required: &[&str], props: Value) -> Value {
    json!({ "type": "object", "required": required, "properties": props, "additionalProperties": false })
}

fn s_id() -> Value {
    json!({ "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "a bot id, as bot_list lists it" })
}

/// A 卡片积木 card (blocks.rs `CardDoc`), described for the AI.
fn doc_schema() -> Value {
    json!({
        "type": "object",
        "description": "A card made of blocks (for kind blocks, and the bot_card_* tools): {header: {title, subtitle?, color: one of HEADER (blue wathet turquoise green yellow orange red carmine violet purple indigo grey default), tags?: [{text (max 20), color: neutral blue turquoise lime orange violet indigo wathet green yellow red purple carmine}] (max 3)}, blocks: [block] (max 50 in all), wide?: bool (default true), atAll?: bool (@所有人 at the top; or write <at id=all></at> in a markdown text)}. A block is {type, id (unique, [A-Za-z0-9_-], max 32), ...}: markdown {text (Lark markdown; <font color='green|red|grey'>), align?: left|center|right}; columns {columns: [{weight, blocks: [block, no columns]}] (2-4; two columns weigh 1:1, 1:2 or 2:1, three or four all 1)}; fields {fields: [{key, value}] (1-10), short?: bool (two to a row, default true)}; buttons {buttons: [{text (max 40), url (https:// or a {{variable}}), style?: primary|default|danger}] (1-5)}; divider {}; note {text}. Any text may hold {{variable}} names (letters, digits, _ . -)."
    })
}

fn values_schema() -> Value {
    json!({ "type": "object", "additionalProperties": { "type": "string", "maxLength": 4000 }, "description": "{{variable}} name → its text (max 4000 chars each, no {{, no <at …>; an empty value counts as missing)" })
}

/// bot_send's arguments (bot_preview takes the same).
fn send_schema() -> Value {
    let target = object(&["kind", "id"], json!({ "kind": { "type": "string", "enum": ["chat", "user"], "description": "chat: a group chat; user: one person" }, "id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,128}$", "description": "chat_id from bot_list_chats, or a person's open_id" } }));
    let button = object(&["text", "url"], json!({ "text": { "type": "string", "minLength": 1, "maxLength": 40, "description": "Button label (max 40 characters)" }, "url": { "type": "string", "minLength": 1, "maxLength": 2048, "description": "Link the button opens (http/https URL)" } }));
    let message = object(
        &["kind"],
        json!({
            "kind": { "type": "string", "enum": ["text", "card", "raw_card", "blocks"], "description": "text: plain text; card: title/body/buttons; raw_card: a full Lark card JSON; blocks: a 卡片积木 card (doc) with its values" },
            "doc": doc_schema(),
            "values": values_schema(),
            "text": { "type": "string", "minLength": 1, "maxLength": 20000, "description": "Message text, for kind text" },
            "title": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Card header title, for kind card" },
            "color": { "type": "string", "enum": COLORS, "description": "Card header color, for kind card" },
            "body": { "type": "string", "maxLength": 10000, "description": "Card body in Lark markdown, for kind card" },
            "buttons": { "type": "array", "maxItems": 5, "items": button, "description": "Up to 5 link buttons, for kind card" },
            "card": { "type": "object", "description": "Lark interactive card JSON as the Lark API takes it, for kind raw_card" },
        }),
    );
    let mut target = target;
    target["description"] = json!("Where an app bot sends; omit for a webhook bot (it sends to its own group)");
    let mut message = message;
    message["description"] = json!("The message written out; give this or template_id, not both");
    object(&["id"], json!({
        "id": s_id(),
        "target": target,
        "message": message,
        "template_id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "Template id from bot_list_templates; give this or message" },
        "vars": { "type": "object", "additionalProperties": { "type": "string", "maxLength": 4000 }, "description": "With template_id: every {{variable}} name it takes mapped to its text (max 4000 chars each)" },
    }))
}

pub const TOOLS: &[Spec] = &[
    Spec {
        name: "bot_list",
        cap: BOT_LIST,
        description: "List the owner's Lark/Feishu bots: id, name, kind (webhook: one group only; app: any chat it is in, or a person), platform, the last test, today: {sent, failed, unknown} (messages it sent since midnight Malaysia time, UTC+8, over all kept history) and lastSent: {at, summary, title, status} (its newest sent message, or null). No credentials.",
        schema: || object(&[], json!({})),
        example: || json!({}),
    },
    Spec {
        name: "bot_history",
        cap: BOT_HISTORY,
        description: "A bot's timeline, newest first: messages Penguin's bots sent (direction out: where to (webhook, chat:<chat_id>, user:<open_id>), a one-line summary, the message as the group saw it (title and color of a card, body: its body or a text's words, at most 2000 characters; null on older lines), and sent, failed, or unknown: no answer came, it may have arrived), @commands people sent an app bot in a chat (direction in: the command as typed, actor = who asked (open_id), status waiting/running/done/failed/unknown/refused/cancelled/expired, and steps such as received, confirm_asked, confirmed, executed, replied), and times its long connection was down (direction gap: @s then were never heard). Every line says who caused it: source owner (the owner sent it on Penguin's page), retry (the owner sent a line again with 重试), ai (an AI client through Penguin MCP, approved by the owner; sourceDetail = the client's name), grafana (a Grafana push rule; sourceDetail = the rule's name), command (an @command and its reply), listen (a gap), or null (a line saved before sources were kept). Filters, all optional and combined, over every kept line (not just one page): id (bot), direction, status, problem (true: failed or unknown only), destination, since / until (ms, until exclusive), source (unknown: null-source lines) and query (words in the summary, card title or body, who asked, or sourceDetail). No credentials. Answers {entries, nextCursor}: pass nextCursor back as cursor for older lines (none: no more).",
        schema: || {
            object(&[], json!({
                "id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "Bot id from bot_list; omit for every bot's timeline" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Lines per page, newest first (default 50, max 200)" },
                "before": { "type": "integer", "minimum": 1, "description": "History line id of the oldest line already seen; returns older lines (cursor does the same)" },
                "cursor": { "type": "string", "pattern": "^[0-9]{1,18}$", "description": "nextCursor of the previous page; returns older lines" },
                "direction": { "type": "string", "enum": ["out", "in", "gap"], "description": "Only sent messages (out), inbound @commands (in) or connection gaps (gap)" },
                "status": { "type": "string", "pattern": "^[a-z_]{1,32}$", "description": "Only lines in this status, e.g. sent, failed, unknown, done, refused" },
                "problem": { "type": "boolean", "description": "true: only lines that failed or whose result is unknown" },
                "destination": { "type": "string", "pattern": "^[A-Za-z0-9_:-]{1,140}$", "description": "Only lines to this destination: webhook, chat:<chat_id> or user:<open_id>" },
                "since": { "type": "integer", "minimum": 0, "description": "Only lines at or after this time (ms since the epoch)" },
                "until": { "type": "integer", "minimum": 0, "description": "Only lines before this time (ms since the epoch)" },
                "source": { "type": "string", "enum": SOURCES, "description": "Only lines caused by: owner, retry, ai, grafana, command, listen, or unknown (saved before sources were kept)" },
                "query": { "type": "string", "maxLength": 200, "description": "Only lines with these words in the summary, card title or body, who asked, or sourceDetail (case ignored)" },
            }))
        },
        example: || json!({ "limit": 20 }),
    },
    Spec {
        name: "bot_send",
        cap: BOT_SEND,
        description: "Send one message with one of the owner's Lark/Feishu bots; the owner approves every send in Penguin, seeing the fully rendered message. A webhook bot sends to its own group (no target); an app bot needs a target: {kind: chat, id: chat_id from bot_list_chats} or {kind: user, id: open_id}. Either message: {kind: text, text} | {kind: card, title, color (blue/green/orange/red/grey), body (Lark markdown), buttons: [{text, url}]} | {kind: raw_card, card}, or template_id (from bot_list_templates) with vars: every {{variable}} it takes, filled in by Penguin. Never retried: status unknown means it may have arrived; check bot_history before sending again.",
        schema: send_schema,
        example: || json!({ "id": "bot_example", "target": { "kind": "chat", "id": "oc_example" }, "message": { "kind": "text", "text": "Hello from Penguin" } }),
    },
    Spec {
        name: "bot_preview",
        cap: BOT_LIST,
        description: "Render a message exactly as bot_send would send it, without sending and without asking the owner: the bot, where to, the one-line summary, and the request body Lark would get (a template filled with its vars; a webhook bot's timestamp / sign are added only at send time). The same checks as bot_send run (target, keyword, size, template variables), so a preview that fails names what bot_send would refuse. Takes bot_send's arguments.",
        schema: send_schema,
        example: || json!({ "id": "bot_example", "target": { "kind": "chat", "id": "oc_example" }, "message": { "kind": "text", "text": "Hello from Penguin" } }),
    },
    Spec {
        name: "bot_list_chats",
        cap: BOT_LIST,
        description: "The Lark/Feishu group chats an app bot (id from bot_list) is in, 20 or so a page: chat_id and name, the target bot_send takes. Pass next_cursor back as cursor. A webhook bot has only its own group: it takes no target. A page is read from Lark at most once every 5 minutes per bot (read_seconds_ago says how old it is); a chat the bot joined since may be missing until then.",
        schema: || object(&["id"], json!({ "id": s_id(), "cursor": { "type": "string", "minLength": 1, "maxLength": 512, "description": "next_cursor from the previous bot_list_chats page; omit for the first page" } })),
        example: || json!({ "id": "bot_example" }),
    },
    Spec {
        name: "bot_list_templates",
        cap: BOT_LIST,
        description: "The owner's message templates: id, name, kind (text, card, or blocks: a 卡片积木 card) and the {{variables}} each takes, then the four starters (starter: true; ids starter_alert, starter_release, starter_daily, starter_incident: 告警, 发布通知, 值班日报, 故障通告). bot_card_template_read shows one as blocks; bot_send sends one with template_id and vars.",
        schema: || object(&[], json!({})),
        example: || json!({}),
    },
    Spec {
        name: "bot_card_template_read",
        cap: BOT_LIST,
        description: "One template (id from bot_list_templates, a starter too) as 卡片积木 blocks: {id, name, kind, starter, variables, doc, examples (a test value per variable), converted (an old title/body/buttons card shown as blocks), dropped (parts blocks cannot hold)}; a text template gives its text. Edit the doc and save it with bot_card_template_save; check it first with bot_card_preview.",
        schema: || object(&["id"], json!({ "id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "Template id from bot_list_templates" } })),
        example: || json!({ "id": "starter_release" }),
    },
    Spec {
        name: "bot_card_from_history",
        cap: BOT_HISTORY,
        description: "A card a bot sent (a bot_history line id, direction out) back as 卡片积木 blocks to reuse: {doc, values (what each {{variable}} was filled with), templateId (the template it came from, or null), exact (false: an old line, rebuilt from its title and body only; its buttons and layout were not kept)}; null for a text line or an unknown id. Change it and check it with bot_card_preview, save it with bot_card_template_save, or send it with bot_send (kind blocks).",
        schema: || object(&["history_id"], json!({ "history_id": { "type": "integer", "minimum": 1, "description": "History line id from bot_history" } })),
        example: || json!({ "history_id": 1 }),
    },
    Spec {
        name: "bot_card_preview",
        cap: BOT_LIST,
        description: "Check a 卡片积木 card without sending and without asking the owner: the card filled with values, compiled to Lark card JSON 1.0 (exactly what bot_send posts), its size in bytes against the limit (group bot 20 KB with signature, app bot 30 KB; give bot_id), the variables and which are still missing, a plain-words summary, and warnings: missing_vars, bad_url, keyword_missing (a group bot's keyword not in the visible text), too_large, secret_like (a password, key, bot address or card number), unfilled_braces ({{ that is not a variable), invalid (what bot_send would refuse). Give doc, or template_id (its doc; values are NOT taken from its examples).",
        schema: || object(&[], json!({
            "doc": doc_schema(),
            "template_id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "Template id from bot_list_templates; give this or doc" },
            "values": values_schema(),
            "bot_id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "The bot it would go through (sets the size limit, checks the keyword); optional" },
        })),
        example: || json!({ "template_id": "starter_release", "values": { "service": "demo" } }),
    },
    Spec {
        name: "bot_card_template_save",
        cap: BOT_TEMPLATE_EDIT,
        description: "Create a 卡片积木 template (no id) or change one (id from bot_list_templates; an old card or text template becomes a blocks one). The owner approves each save in Penguin, seeing the card; nothing is sent. Same checks as the builder (bot_card_preview first). Starters cannot be changed: save a copy without id. Templates are never deleted by AI. examples: a test value for each {{variable}}. Answers {id, name, variables}.",
        schema: || object(&["name", "doc"], json!({
            "id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "The template to change; omit to create" },
            "name": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Template name (max 64)" },
            "doc": doc_schema(),
            "examples": values_schema(),
        })),
        example: || json!({ "name": "发布通知", "doc": { "header": { "title": "发布 · {{service}}", "color": "green" }, "blocks": [{ "type": "markdown", "id": "m1", "text": "{{service}} 已发布" }] }, "examples": { "service": "demo" } }),
    },
];

pub fn spec(name: &str) -> Option<&'static Spec> {
    TOOLS.iter().find(|s| s.name == name)
}

/// One operation, the UI's and the AI's alike.
pub async fn run(name: &str, args: Value, ctx: &Ctx) -> Result<Value, BridgeError> {
    match name {
        "bot_list" => {
            parse::<NoArgs>(args)?;
            to_value(super::store::list(&ctx.conn()?)?)
        }
        "bot_history" => {
            let a: HistoryArgs = parse(args)?;
            let before = match a.cursor.as_deref() {
                Some(c) => Some(c.parse::<i64>().map_err(|_| BridgeError::invalid("cursor is the nextCursor of the previous bot_history page"))?),
                None => a.before,
            };
            let (id, limit) = (a.id.clone(), a.limit);
            to_value(super::history(ctx, id.as_deref(), limit, before, &a.filter()?)?)
        }
        "bot_preview" => {
            let a: SendArgs = parse(args)?;
            super::check_id(&a.id)?;
            let message = message_of(&a, ctx)?;
            let bot = super::store::require(&ctx.conn()?, &a.id)?;
            let body = super::body_of(&bot, a.target.as_ref(), &message)?;
            let signed = matches!(&bot.config, super::Config::Webhook { secret: Some(_), .. });
            Ok(json!({
                "bot": { "id": bot.id, "name": bot.name, "kind": bot.summary().kind },
                "destination": super::destination(a.target.as_ref()),
                "summary": message.summary(),
                "body": body,
                "signedAtSend": signed,
                "note": if signed { "bot_send posts exactly this body, plus timestamp and sign (made at send time from the bot's secret)" } else { "bot_send posts exactly this body" },
            }))
        }
        "bot_send" => send_from(args, ctx, Source::Owner).await,
        "bot_list_chats" => {
            let a: ChatsArgs = parse(args)?;
            super::check_id(&a.id)?;
            let page = super::chats(ctx, &a.id, a.cursor.as_deref(), false).await?;
            let ago = (super::store::now_ms() - page.read_at).max(0) / 1000;
            Ok(json!({ "chats": page.items.iter().map(|c| json!({ "chat_id": c.chat_id, "name": c.name })).collect::<Vec<_>>(), "next_cursor": page.page_token, "read_seconds_ago": ago }))
        }
        "bot_list_templates" => {
            parse::<NoArgs>(args)?;
            let list = super::store::templates(&ctx.conn()?)?;
            Ok(Value::Array(list.iter().chain(&blocks::starter_templates()).map(|t| json!({ "id": t.id, "name": t.name, "kind": t.kind, "variables": template_vars(&t.body), "starter": t.id.starts_with("starter_") })).collect()))
        }
        "bot_card_template_read" => {
            let a: TemplateReadArgs = parse(args)?;
            template_blocks(&find_template(ctx, &a.id)?)
        }
        "bot_card_preview" => card_preview(parse(args)?, ctx),
        "bot_card_from_history" => {
            let a: FromHistoryArgs = parse(args)?;
            super::kept::read(&ctx.conn()?, a.history_id)
        }
        "bot_card_template_save" => {
            let t = template_save(&parse(args)?, ctx)?;
            Ok(json!({ "id": t.id, "name": t.name, "variables": template_vars(&t.body) }))
        }
        _ => Err(BridgeError::invalid(format!("unknown tool {name}"))),
    }
}

/// bot_send as the owner's page asks it: `source` is the owner's (重试: `Retry`) unless an AI call is running.
pub async fn send_from(args: Value, ctx: &Ctx, source: Source) -> Result<Value, BridgeError> {
    let a: SendArgs = parse(args)?;
    let message = message_of(&a, ctx)?;
    to_value(super::send_as(ctx, &a.id, a.target, &message, None, Source::or_ai(source)).await?)
}

/// What the owner is asked before an AI send: the bot, where to, and the exact text or card title (the whole
/// message, rendered, in the preview).
pub fn send_summary(bot_name: &str, a: &SendArgs, message: &Message) -> ConfirmSummary {
    let place = match &a.target {
        None => "它自己的群（Webhook）".to_owned(),
        Some(Target { kind: TargetKind::Chat, id }) => format!("群 {id}"),
        Some(Target { kind: TargetKind::User, id }) => format!("个人 {id}"),
    };
    let from = a.template_id.as_deref().map(|t| format!("（模板 {t}）")).unwrap_or_default();
    let operation = match message {
        Message::Text { text } => format!("发文字{from}：{text}"),
        Message::Card { title, .. } => format!("发卡片{from}：{title}"),
        Message::RawCard { card } => format!("发卡片（JSON）：{}", card.pointer("/header/title/content").and_then(Value::as_str).unwrap_or("(没有标题)")),
        Message::Blocks { .. } => format!("发卡片{from}：{}", message.summary().trim_start_matches("卡片 · ")),
    };
    ConfirmSummary {
        // AI 准备的: the owner sees the AI wrote it.
        title: "用机器人发消息（AI 准备的）".into(),
        target: format!("{bot_name} → {place}"),
        operation,
        payload_preview: match message {
            // What the group will read, then the card exactly as Lark gets it.
            Message::Blocks { doc, values, .. } => format!("{}\n\n{}", doc.fill(values).words(), serde_json::to_string_pretty(&message.content().1).unwrap_or_default()),
            _ => serde_json::to_string_pretty(message).unwrap_or_default(),
        },
        diff: None,
        ai_reason: None,
        // What is sent is not in the target: an approval of one message is not one for the next.
        never_remember: true,
    }
}

/// An AI call: the check point first (with the dialog's summary), then the same `run` as the UI.
pub async fn call_tool(name: &str, args: Value, gate: &dyn Gate, ctx: &Ctx) -> Result<Value, BridgeError> {
    let spec = spec(name).ok_or_else(|| BridgeError::invalid(format!("unknown tool {name}")))?;
    if name == "bot_send" {
        let a: SendArgs = parse(args)?;
        super::check_id(&a.id)?;
        // A send refused anyway reads nothing.
        if gate.refuses(&spec.cap, None, None) {
            let placeholder = a.message.clone().unwrap_or(Message::Text { text: format!("template {}", a.template_id.as_deref().unwrap_or("")) });
            gate.check(&spec.cap, None, None, send_summary(&a.id, &a, &placeholder)).await?;
            return Err(BridgeError::denied(&spec.cap));
        }
        let message = message_of(&a, ctx)?;
        let bot = super::store::require(&ctx.conn()?, &a.id)?;
        if matches!(message, Message::Blocks { .. }) {
            // A card the send would refuse (a variable left, too large) is refused before the owner is asked.
            super::body_of(&bot, a.target.as_ref(), &message)?;
        }
        gate.check(&spec.cap, None, None, send_summary(&bot.name, &a, &message)).await?;
        // Exactly what the owner approved is sent: the rendered message, not the template read again.
        let client = crate::ai_bridge::CALL.try_with(|c| c.client.clone()).unwrap_or_else(|_| "AI".into());
        return to_value(super::send_as(ctx, &a.id, a.target, &message, None, Source::Ai(client)).await?);
    }
    if name == "bot_card_template_save" {
        let a: TemplateSaveArgs = parse(args.clone())?;
        if a.id.as_deref().is_some_and(|id| id.starts_with("starter_")) {
            return Err(BridgeError::invalid("a starter cannot be changed: save a copy without id"));
        }
        // Refused before the owner is asked: the same checks the save runs.
        a.doc.check()?;
        blocks::check_values(&a.examples)?;
        let before = match &a.id {
            Some(id) => Some(find_template(ctx, id)?),
            None => None,
        };
        let summary = ConfirmSummary {
            title: "保存卡片模板（AI 准备的）".into(),
            target: match &before {
                Some(t) => format!("修改模板「{}」（{}）", t.name, t.id),
                None => format!("新建模板「{}」", a.name.trim()),
            },
            operation: format!("卡片 · {}（{} 块积木，变量：{}）", a.doc.header.title, a.doc.blocks.len(), a.doc.variables().join("、")),
            payload_preview: format!("{}\n\n{}", a.doc.words(), serde_json::to_string_pretty(&a.doc.compile()).unwrap_or_default()),
            diff: before.map(|t| (serde_json::to_string_pretty(&t.body).unwrap_or_default(), serde_json::to_string_pretty(&json!({ "doc": a.doc, "examples": a.examples })).unwrap_or_default())),
            ai_reason: None,
            never_remember: true,
        };
        gate.check(&spec.cap, None, None, summary).await?;
        return run(name, args, ctx).await;
    }
    let summary = ConfirmSummary { title: "查看机器人".into(), target: "机器人".into(), operation: name.trim_start_matches("bot_").into(), payload_preview: args.to_string(), ..ConfirmSummary::default() };
    gate.check(&spec.cap, None, None, summary).await?;
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
    let history_id = args.get("history_id").and_then(Value::as_i64);
    let out = run(name, args, ctx).await?;
    if name == "bot_card_from_history" && out.is_null() {
        // The page keeps its null; an AI is told which: no such line, or a text (UAT 1.16.0).
        return super::kept::not_a_card(&ctx.conn()?, history_id.unwrap_or(-1));
    }
    if name != "bot_history" {
        return Ok(out);
    }
    // The AI pages with an explicit cursor (the UI's command keeps its plain list and `before`).
    let entries = out.as_array().cloned().unwrap_or_default();
    let next = (entries.len() >= limit).then(|| entries.last().and_then(|e| e.get("id")).map(|id| id.to_string())).flatten();
    Ok(json!({ "entries": entries, "nextCursor": next }))
}

struct BotTool(&'static Spec);

impl ToolHandler for BotTool {
    fn call(&self, args: Value) -> ToolFuture {
        let name = self.0.name;
        Box::pin(async move { call_tool(name, args, &BridgeGate, &Ctx::app()).await })
    }
    fn description(&self) -> &'static str {
        self.0.description
    }
    fn input_schema(&self) -> Value {
        (self.0.schema)()
    }
    fn ui_command(&self) -> &'static str {
        self.0.name
    }
    fn example_args(&self) -> Value {
        (self.0.example)()
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(60)
    }
}

pub fn register() {
    for spec in TOOLS {
        crate::ai_bridge::register_tool(spec.name, spec.cap, BotTool(spec));
    }
}
