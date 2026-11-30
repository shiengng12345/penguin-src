//! 卡片积木: the card builder's block model, one implementation for the page and the AI. A `CardDoc` is a header and a
//! vertical list of blocks (Lark cards are a vertical flow; 分栏 is the only side-by-side), compiled here to Lark card
//! JSON 1.0, the shape the send path already posts. `{{name}}` variables are filled by Rust (`fill`); a card with one
//! left unfilled is never sent (`super::body_of`). Old templates (`fn card`'s title/colour/body/buttons, or a raw card)
//! open converted (`from_message`). Only what works with the owner's existing access is offered: no images (needs an
//! upload scope), no callback buttons (needs an event subscription), no @person (needs the contact scope).
use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub use super::card_convert::from_message;
pub use super::card_preview::preview;
pub use super::starters::starter_templates;
use crate::ai_bridge::BridgeError;

/// Lark's header templates (the official colours, nothing else).
pub const HEADER_COLORS: [&str; 13] = ["blue", "wathet", "turquoise", "green", "yellow", "orange", "red", "carmine", "violet", "purple", "indigo", "grey", "default"];
/// A header tag's colours (Lark `text_tag`).
pub const TAG_COLORS: [&str; 13] = ["neutral", "blue", "turquoise", "lime", "orange", "violet", "indigo", "wathet", "green", "yellow", "red", "purple", "carmine"];
pub const MAX_BLOCKS: usize = 50;
pub const MAX_TEXT: usize = 10_000;
/// Group bot: the whole request (signature included) at most 20 KB; app bot: the card at most 30 KB.
pub const WEBHOOK_LIMIT: usize = 20_000;
pub const APP_LIMIT: usize = 30_000;
/// What a webhook's `timestamp` + `sign` add to the request.
pub const SIGN_BYTES: usize = 80;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CardDoc {
    pub header: Header,
    #[serde(default)]
    pub blocks: Vec<Block>,
    /// 宽屏: the card fills the chat's width on desktop.
    #[serde(default = "yes")]
    pub wide: bool,
    /// @所有人 at the top (the page inserts `<at id=all></at>` in a text instead; kept for the AI).
    #[serde(default)]
    pub at_all: bool,
}

fn yes() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    pub color: String,
    #[serde(default)]
    pub tags: Vec<Tag>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tag {
    pub text: String,
    pub color: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ButtonStyle {
    Primary,
    #[default]
    Default,
    Danger,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Field {
    pub key: String,
    pub value: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkButton {
    pub text: String,
    pub url: String,
    #[serde(default)]
    pub style: ButtonStyle,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Column {
    /// 1–5: the column's share of the width.
    pub weight: u8,
    #[serde(default)]
    pub blocks: Vec<Block>,
}

/// One block. `id` is the page's handle (drag, select); Lark never sees it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Block {
    /// 正文: Lark markdown.
    Markdown {
        id: String,
        text: String,
        #[serde(default)]
        align: Align,
    },
    /// 分栏: 2–4 columns side by side, each a list of blocks (no 分栏 inside).
    Columns { id: String, columns: Vec<Column> },
    /// 字段: key–value pairs; `short`: two to a row.
    Fields {
        id: String,
        fields: Vec<Field>,
        #[serde(default = "yes")]
        short: bool,
    },
    /// 按钮组: link buttons only.
    Buttons { id: String, buttons: Vec<LinkButton> },
    /// 分割线.
    Divider { id: String },
    /// 小字备注.
    Note { id: String, text: String },
}

impl Block {
    pub fn id(&self) -> &str {
        match self {
            Block::Markdown { id, .. } | Block::Columns { id, .. } | Block::Fields { id, .. } | Block::Buttons { id, .. } | Block::Divider { id } | Block::Note { id, .. } => id,
        }
    }
}

// --- checks ----------------------------------------------------------------------------------

fn invalid(zh: impl Into<String>, en: impl Into<String>) -> BridgeError {
    BridgeError::new("INVALID_ARGS", zh, en, false)
}

fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

fn texty(text: &str) -> bool {
    !text.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
}

pub(super) fn has_var(text: &str) -> bool {
    VAR.is_match(text)
}

/// The request Lark gets for `card` through `bot` (none: an app bot), in bytes, and that bot's limit: a group bot's
/// body with its signature, an app bot's body with the card as an escaped string.
pub fn request_size(card: &Value, bot: Option<&super::Config>) -> (usize, usize) {
    match bot {
        Some(super::Config::Webhook { secret, .. }) => (json!({ "msg_type": "interactive", "card": card }).to_string().len() + if secret.is_some() { SIGN_BYTES } else { 0 }, WEBHOOK_LIMIT),
        _ => (json!({ "receive_id": "x".repeat(64), "msg_type": "interactive", "content": card.to_string() }).to_string().len(), APP_LIMIT),
    }
}

/// A button's link: https with a host, or (in a template) one that still holds a `{{variable}}`.
pub fn link_ok(url: &str) -> bool {
    let url = url.trim();
    url.len() <= 2048 && (has_var(url) || url::Url::parse(url).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some()))
}

/// The widths the builder offers: two columns 1:1, 1:2 or 2:1; three or four columns equal.
pub fn weights_ok(weights: &[u8]) -> bool {
    match weights {
        [a, b] => matches!((a, b), (1, 1) | (1, 2) | (2, 1)),
        _ => weights.iter().all(|w| *w == 1),
    }
}

fn check_blocks(blocks: &[Block], nested: bool, count: &mut usize) -> Result<(), BridgeError> {
    for block in blocks {
        *count += 1;
        let id = block.id();
        if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Err(invalid("积木的编号不对", "A block id is not valid"));
        }
        match block {
            Block::Markdown { text, .. } | Block::Note { text, .. } => {
                if text.trim().is_empty() || text.chars().count() > MAX_TEXT || !texty(text) {
                    return Err(invalid("正文 / 备注不能是空的，最多 10000 个字", "A text or note block cannot be empty and is at most 10000 characters"));
                }
            }
            Block::Columns { columns, .. } => {
                if nested {
                    return Err(invalid("分栏里不能再放分栏", "A column cannot hold columns"));
                }
                if !(2..=4).contains(&columns.len()) {
                    return Err(invalid("分栏要 2 到 4 栏", "Columns are 2 to 4"));
                }
                if !weights_ok(&columns.iter().map(|c| c.weight).collect::<Vec<_>>()) {
                    return Err(invalid("两栏的宽度只能是 1:1、1:2、2:1；三栏、四栏平分", "Two columns are 1:1, 1:2 or 2:1; three or four are equal"));
                }
                for column in columns {
                    check_blocks(&column.blocks, true, count)?;
                }
            }
            Block::Fields { fields, .. } => {
                if fields.is_empty() || fields.len() > 10 {
                    return Err(invalid("字段要 1 到 10 个", "Fields are 1 to 10"));
                }
                for f in fields {
                    if f.key.trim().is_empty() || f.key.chars().count() > 100 || !plain(&f.key) || f.value.chars().count() > 2000 || !texty(&f.value) {
                        return Err(invalid("字段要有名字（最多 100 个字），值最多 2000 个字", "A field needs a name (at most 100 characters); a value is at most 2000 characters"));
                    }
                }
            }
            Block::Buttons { buttons, .. } => {
                if buttons.is_empty() || buttons.len() > 5 {
                    return Err(invalid("按钮组要 1 到 5 个按钮", "A button group has 1 to 5 buttons"));
                }
                for b in buttons {
                    if b.text.trim().is_empty() || b.text.chars().count() > 40 || !plain(&b.text) || !link_ok(&b.url) {
                        return Err(invalid("按钮要有文字（最多 40 个字）和 https:// 链接", "A button needs a text (at most 40 characters) and an https:// link"));
                    }
                }
            }
            Block::Divider { .. } => {}
        }
    }
    if *count > MAX_BLOCKS {
        return Err(invalid("积木最多 50 块", "At most 50 blocks"));
    }
    Ok(())
}

impl CardDoc {
    /// What Lark would refuse (and what the builder cannot draw), refused here first.
    pub fn check(&self) -> Result<(), BridgeError> {
        let h = &self.header;
        if h.title.trim().is_empty() || h.title.chars().count() > 200 || !plain(&h.title) {
            return Err(invalid("卡片要有标题，最多 200 个字", "A card needs a title, at most 200 characters"));
        }
        if h.subtitle.chars().count() > 200 || !plain(&h.subtitle) {
            return Err(invalid("副标题最多 200 个字", "The subtitle is at most 200 characters"));
        }
        if !HEADER_COLORS.contains(&h.color.as_str()) {
            return Err(invalid("标题颜色只能用飞书的标题颜色", "The header colour must be one of Lark's header colours"));
        }
        if h.tags.len() > 3 || h.tags.iter().any(|t| t.text.trim().is_empty() || t.text.chars().count() > 20 || !plain(&t.text) || !TAG_COLORS.contains(&t.color.as_str())) {
            return Err(invalid("标签最多 3 个，每个最多 20 个字", "At most 3 tags, each at most 20 characters"));
        }
        let mut count = 0;
        check_blocks(&self.blocks, false, &mut count)?;
        let mut ids = std::collections::BTreeSet::new();
        if !all_blocks(&self.blocks).iter().all(|b| ids.insert(b.id())) {
            return Err(invalid("两块积木的编号一样", "Two blocks have the same id"));
        }
        Ok(())
    }

    /// Lark card JSON 1.0.
    pub fn compile(&self) -> Value {
        let h = &self.header;
        let mut header = json!({ "template": h.color, "title": { "tag": "plain_text", "content": h.title } });
        if !h.subtitle.trim().is_empty() {
            header["subtitle"] = json!({ "tag": "plain_text", "content": h.subtitle });
        }
        if !h.tags.is_empty() {
            header["text_tag_list"] = Value::Array(h.tags.iter().map(|t| json!({ "tag": "text_tag", "text": { "tag": "plain_text", "content": t.text }, "color": t.color })).collect());
        }
        let mut elements = Vec::new();
        if self.at_all {
            elements.push(json!({ "tag": "markdown", "content": "<at id=all></at>" }));
        }
        elements.extend(self.blocks.iter().map(element));
        json!({ "config": { "wide_screen_mode": self.wide, "enable_forward": true }, "header": header, "elements": elements })
    }

    /// The `{{name}}` variables, in the order a person reads them (links included).
    pub fn variables(&self) -> Vec<String> {
        let mut names: Vec<String> = Vec::new();
        for text in self.texts(true) {
            for c in VAR.captures_iter(&text) {
                if !names.iter().any(|n| n == &c[1]) {
                    names.push(c[1].to_owned());
                }
            }
        }
        names
    }

    /// Every `{{name}}` with a value replaced by it; one without stays as written (and is then refused at send).
    pub fn fill(&self, values: &BTreeMap<String, String>) -> CardDoc {
        let value = fill_value(&serde_json::to_value(self).unwrap_or_default(), values);
        serde_json::from_value(value).unwrap_or_else(|_| self.clone())
    }

    /// The words a person sees, top to bottom (history body, keyword check, the AI's summary).
    pub fn words(&self) -> String {
        self.texts(false).join("\n")
    }

    /// Every text top to bottom; `links`: buttons' links too.
    fn texts(&self, links: bool) -> Vec<String> {
        let mut out = vec![self.header.title.clone()];
        if !self.header.subtitle.is_empty() {
            out.push(self.header.subtitle.clone());
        }
        out.extend(self.header.tags.iter().map(|t| t.text.clone()));
        fn walk(blocks: &[Block], links: bool, out: &mut Vec<String>) {
            for block in blocks {
                match block {
                    Block::Markdown { text, .. } | Block::Note { text, .. } => out.push(text.clone()),
                    Block::Fields { fields, .. } => out.extend(fields.iter().map(|f| format!("{}：{}", f.key, f.value))),
                    Block::Buttons { buttons, .. } => buttons.iter().for_each(|b| {
                        out.push(b.text.clone());
                        if links {
                            out.push(b.url.clone());
                        }
                    }),
                    Block::Columns { columns, .. } => columns.iter().for_each(|c| walk(&c.blocks, links, out)),
                    Block::Divider { .. } => {}
                }
            }
        }
        walk(&self.blocks, links, &mut out);
        out
    }

    /// The body words only (the header is the history line's title).
    pub fn body_words(&self) -> String {
        CardDoc { header: Header { title: String::new(), subtitle: String::new(), color: String::new(), tags: Vec::new() }, ..self.clone() }.words().trim_start().to_owned()
    }
}

fn all_blocks(blocks: &[Block]) -> Vec<&Block> {
    let mut out = Vec::new();
    for block in blocks {
        out.push(block);
        if let Block::Columns { columns, .. } = block {
            columns.iter().for_each(|c| out.extend(all_blocks(&c.blocks)));
        }
    }
    out
}

fn element(block: &Block) -> Value {
    match block {
        Block::Markdown { text, align, .. } => {
            let mut v = json!({ "tag": "markdown", "content": text });
            if *align != Align::Left {
                v["text_align"] = json!(align);
            }
            v
        }
        Block::Columns { columns, .. } => json!({
            "tag": "column_set",
            "flex_mode": "none",
            "background_style": "default",
            "columns": columns.iter().map(|c| json!({ "tag": "column", "width": "weighted", "weight": c.weight, "vertical_align": "top", "elements": c.blocks.iter().map(element).collect::<Vec<_>>() })).collect::<Vec<_>>(),
        }),
        Block::Fields { fields, short, .. } => json!({
            "tag": "div",
            "fields": fields.iter().map(|f| json!({ "is_short": short, "text": { "tag": "lark_md", "content": format!("**{}**\n{}", f.key, f.value) } })).collect::<Vec<_>>(),
        }),
        Block::Buttons { buttons, .. } => json!({
            "tag": "action",
            // Only https links (or a {{variable}} still to fill) reach a card; a javascript: or other link is dropped.
            "actions": buttons.iter().filter(|b| link_ok(&b.url)).map(|b| json!({ "tag": "button", "text": { "tag": "plain_text", "content": b.text }, "type": b.style, "url": b.url.trim() })).collect::<Vec<_>>(),
        }),
        Block::Divider { .. } => json!({ "tag": "hr" }),
        Block::Note { text, .. } => json!({ "tag": "note", "elements": [{ "tag": "lark_md", "content": text }] }),
    }
}

static VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}").expect("VAR"));

fn fill_value(value: &Value, values: &BTreeMap<String, String>) -> Value {
    match value {
        // An empty value is no value: the variable stays, and is then missing.
        Value::String(s) => json!(VAR.replace_all(s, |c: &regex::Captures| values.get(&c[1]).filter(|v| !v.trim().is_empty()).cloned().unwrap_or_else(|| c[0].to_owned())).into_owned()),
        Value::Array(items) => Value::Array(items.iter().map(|v| fill_value(v, values)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), fill_value(v, values))).collect()),
        other => other.clone(),
    }
}

/// Values the page or the AI gives: names as variables are named, each at most 4000 characters, no `{{`.
pub fn check_values(values: &BTreeMap<String, String>) -> Result<(), BridgeError> {
    if values.len() > 100 {
        return Err(invalid("变量最多 100 个", "At most 100 variables"));
    }
    for (name, value) in values {
        if !VAR.is_match(&format!("{{{{{name}}}}}")) || value.chars().count() > 4000 || !texty(value) || value.contains("{{") {
            return Err(invalid(format!("变量 {name} 的值不对（最多 4000 个字，不能有 {{{{ ）"), format!("The value of {name} is not valid (at most 4000 characters, no {{{{)")));
        }
        // A value never @s people the card itself does not.
        if value.to_ascii_lowercase().contains("<at") {
            return Err(invalid(format!("变量 {name} 的值不能 @ 人（<at …>）"), format!("The value of {name} cannot @ people (<at …>)")));
        }
    }
    Ok(())
}

// --- templates ---------------------------------------------------------------------------------------

/// A `blocks` template's body: the card and an example value for each variable (the builder's test values).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlocksBody {
    pub doc: CardDoc,
    #[serde(default)]
    pub examples: BTreeMap<String, String>,
}

pub fn blocks_body(body: &Value) -> Result<BlocksBody, BridgeError> {
    let parsed: BlocksBody = serde_json::from_value(body.clone()).map_err(|e| BridgeError::invalid(e.to_string()))?;
    parsed.doc.check()?;
    check_values(&parsed.examples)?;
    Ok(parsed)
}
