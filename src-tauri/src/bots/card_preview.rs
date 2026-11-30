//! 卡片积木's checks before a send: the card filled, compiled, measured against the bot's limit, and warned about.
use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::blocks::{has_var, link_ok, request_size, Block, CardDoc};

// --- warnings (the live preview's and the AI's preview) ------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    /// `missing_vars`, `bad_url`, `keyword_missing`, `too_large`, `secret_like`, `invalid`.
    pub code: &'static str,
    pub zh: String,
    pub en: String,
}

fn warn(code: &'static str, zh: impl Into<String>, en: impl Into<String>) -> Warning {
    Warning { code, zh: zh.into(), en: en.into() }
}

static SECRETS: LazyLock<Vec<(Regex, &'static str, &'static str)>> = LazyLock::new(|| {
    vec![
        (Regex::new(r"open-apis/bot/v2/hook/").expect("hook"), "飞书机器人地址", "a Lark bot address"),
        (Regex::new(r"(?i)\b(secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key)\b\s*[:=：]\s*\S{6,}").expect("kv"), "密码 / 密钥", "a password or key"),
        (Regex::new(r"\b(AKIA|ASIA|LTAI)[A-Za-z0-9]{12,}").expect("ak"), "云账号密钥", "a cloud access key"),
        (Regex::new(r"-----BEGIN [A-Z ]*PRIVATE KEY-----").expect("pem"), "私钥", "a private key"),
    ]
});

static DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b\d(?:[ -]?\d){12,18}\b").expect("digits"));

fn luhn(digits: &str) -> bool {
    let d: Vec<u32> = digits.chars().filter_map(|c| c.to_digit(10)).collect();
    (13..=19).contains(&d.len()) && d.iter().rev().enumerate().map(|(i, &x)| if i % 2 == 1 { let y = x * 2; if y > 9 { y - 9 } else { y } } else { x }).sum::<u32>() % 10 == 0
}

/// What looks risky in the filled card: a secret, a webhook address, a card number.
pub fn secret_like(words: &str) -> Vec<&'static str> {
    let mut found: Vec<&'static str> = SECRETS.iter().filter(|(re, _, _)| re.is_match(words)).map(|(_, zh, _)| *zh).collect();
    if DIGITS.find_iter(words).any(|m| luhn(m.as_str())) {
        found.push("银行卡号");
    }
    found
}

/// The preview: the card filled with `values`, compiled, its size against the bot's limit, and every warning.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub card: Value,
    pub bytes: usize,
    pub limit: usize,
    pub variables: Vec<String>,
    pub missing: Vec<String>,
    pub warnings: Vec<Warning>,
    pub summary: String,
    pub words: String,
}

/// `bot`: the bot it would go through (its kind sets the limit; a group bot's keyword is checked).
pub fn preview(doc: &CardDoc, values: &BTreeMap<String, String>, bot: Option<&super::Config>) -> Preview {
    let variables = doc.variables();
    let filled = doc.fill(values);
    let missing: Vec<String> = filled.variables();
    let card = filled.compile();
    let (bytes, limit) = request_size(&card, bot);
    let words = filled.words();
    let mut warnings = Vec::new();
    if let Err(e) = filled.check() {
        warnings.push(warn("invalid", e.message_zh, e.message_en));
    }
    if missing.is_empty() && card.to_string().contains("{{") {
        warnings.push(warn("unfilled_braces", "卡片里还有「{{」，不是能填的变量（变量名只能用英文字母、数字、_ . -）", "The card still holds \"{{\" that is not a variable (names are letters, digits, _ . -)"));
    }
    if !missing.is_empty() {
        warnings.push(warn("missing_vars", format!("还有变量没填：{}", missing.join("、")), format!("Variables not filled: {}", missing.join(", "))));
    }
    let mut bad = Vec::new();
    fn urls(blocks: &[Block], out: &mut Vec<String>) {
        for b in blocks {
            match b {
                Block::Buttons { buttons, .. } => out.extend(buttons.iter().map(|b| b.url.clone())),
                Block::Columns { columns, .. } => columns.iter().for_each(|c| urls(&c.blocks, out)),
                _ => {}
            }
        }
    }
    urls(&filled.blocks, &mut bad);
    bad.retain(|u| !has_var(u) && !link_ok(u));
    if !bad.is_empty() {
        warnings.push(warn("bad_url", format!("按钮链接不对：{}", bad.join("、")), format!("A button link is not valid: {}", bad.join(", "))));
    }
    if let Some(super::Config::Webhook { keyword: Some(k), .. }) = bot {
        if !super::mentions(&card, k) {
            warnings.push(warn("keyword_missing", format!("这个群机器人要求看得见的文字里有「{k}」"), format!("This group bot needs \"{k}\" in the visible text")));
        }
    }
    if bytes > limit {
        warnings.push(warn("too_large", format!("卡片太大：{} KB，上限 {} KB", bytes.div_ceil(1000), limit / 1000), format!("The card is too large: {} KB, the limit is {} KB", bytes.div_ceil(1000), limit / 1000)));
    }
    let found = secret_like(&words);
    if !found.is_empty() {
        warnings.push(warn("secret_like", format!("好像有不该发的东西：{}", found.join("、")), "This looks like it holds something that should not be sent (a secret, a bot address or a card number)"));
    }
    Preview { card, bytes, limit, variables, missing, warnings, summary: format!("卡片 · {}", filled.header.title).chars().take(200).collect(), words: words.chars().take(4000).collect() }
}
