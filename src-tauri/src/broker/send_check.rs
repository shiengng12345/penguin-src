//! The send guard's check (safe-sending spec §1.3, §1.5, §1.7): what Penguin finds in a message
//! before it is sent, and the shapes the composer, the AI and the ledger read.
//!
//! It looks at the bytes the broker would get, whatever the encoding: every string value of a JSON
//! body at its JSON Pointer, a body that is not JSON as one value at `""` (and each `"…"` string in it), the message key and every
//! property value. Object keys and property names are never checked. Every rule is a generic shape
//! (an unfilled template slot) or a W3C convention, never a field name, topic name or pattern of any
//! one company. One pass over each string, with a bounded look-ahead: no regex, no backtracking.

use crate::broker::connection_extras::MaskRule;
use crate::broker::live::valid_traceparent;
use crate::broker::send::{hex_digest, SendProperty};
use crate::broker::send_ledger::IDENTITY;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Write as _;

/// Whole values that are a template's unfilled slot: ASCII case-insensitive (the last two have no
/// letters, so they match exactly).
pub const SENTINELS: &[&str] = &[
    "REPLACE_ME",
    "REPLACEME",
    "CHANGE_ME",
    "CHANGEME",
    "PLACEHOLDER",
    "待填写",
    "***",
];
/// Whole values that only warn (ASCII case-insensitive).
pub const TODO_WORDS: &[&str] = &["TODO", "TBD", "FIXME"];
/// Tag names that are markup, not a slot, when they stand in angle brackets (W3C HTML).
pub const HTML_TAGS: &[&str] = &[
    "a",
    "abbr",
    "b",
    "bdi",
    "bdo",
    "big",
    "blockquote",
    "br",
    "center",
    "cite",
    "code",
    "dd",
    "del",
    "dfn",
    "div",
    "dl",
    "dt",
    "em",
    "font",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "ins",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "samp",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "sup",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "tt",
    "u",
    "ul",
    "var",
    "wbr",
];
/// Findings kept per level; the rest are counted in `more`.
pub const MAX_FINDINGS: usize = 50;
/// `found` is cut to this many characters.
pub const MAX_FOUND_CHARS: usize = 80;
/// The inside of a `<…>`, `${…}`, `{{…}}` or bracket pair is 1 to this many characters.
pub const MAX_INNER_CHARS: usize = 200;
/// A finding keeps at most this many characters of its pointer, then `…`.
pub const MAX_POINTER_CHARS: usize = 200;

const WHOLE_ANGLE: &str = "placeholder.wholeAngle";
const ANGLE_INSIDE: &str = "placeholder.angleInside";
const SENTINEL: &str = "placeholder.sentinel";
const TEMPLATE_VAR: &str = "placeholder.templateVar";
const TODO: &str = "placeholder.todo";
const ANGLE_WORD: &str = "placeholder.angleWord";
const BRACKETED: &str = "placeholder.bracketed";
const TRACEPARENT: &str = "property.traceparent";
const BINARY: &str = "payload.binary";
/// The placeholder rules that stop a send; every other one only warns.
const BLOCKS: [&str; 3] = [WHOLE_ANGLE, ANGLE_INSIDE, SENTINEL];
/// A bracketed whole value (`{新 UUID}`, `【当前时间】`…) only warns.
const BRACKETS: [(char, char); 6] = [
    ('{', '}'),
    ('[', ']'),
    ('【', '】'),
    ('［', '］'),
    ('｛', '｝'),
    ('＜', '＞'),
];

// --- wire shapes (§1.7) ---------------------------------------------------------------------------

/// What the check found. Present on every admitted prepare and on a check refusal.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendCheck {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocking: Vec<Finding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<Finding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<Note>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contract: Option<ContractRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learned: Option<LearnedRef>,
    /// What the owner's go-on must name; set with any finding and stripped from every MCP answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_digest: Option<String>,
    /// Findings past the caps.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub more: u32,
}

fn is_zero(count: &u32) -> bool {
    *count == 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Note {
    NoContract,
    FormatsNotLearned,
    ContractFileChanged,
    ContractFileMissing,
    ContractFileUnchecked,
    ContractFirstErrorOnly,
    ContractOnOtherConnection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub rule: String,
    pub at: Location,
    /// The matched text, cut to `MAX_FOUND_CHARS`; never under a mask rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub found: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub found_class: Option<String>,
    /// The schema side of a contract finding, or the learned class: never a message's value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Evidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "in", rename_all = "camelCase")]
pub enum Location {
    /// RFC 6901: `~` is written `~0` and `/` is written `~1`.
    Body {
        pointer: String,
    },
    Key,
    Property {
        name: String,
    },
}

impl Location {
    /// What the ledger keeps instead of the pointer or the name.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Body { .. } => "body",
            Self::Key => "key",
            Self::Property { .. } => "property",
        }
    }
}

/// Counts behind a learned-format warning: never another message's value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub samples: u32,
    pub agreeing: u32,
    pub partitions: Vec<u32>,
    pub from: String,
    pub to: String,
}

/// The contract a send was checked against.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractRef {
    pub binding_digest: String,
    pub pointer: String,
    /// Set when the binding of another connection to the same Pulsar applied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedRef {
    pub samples: u32,
    pub learned_at: i64,
}

/// What the ledger keeps of a check: no pointer and no value, because pointers are built from object
/// keys, which can be data, and the ledger is kept forever.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRecord {
    #[serde(default)]
    pub rules: Vec<RuleCount>,
    #[serde(default)]
    pub as_is: bool,
    #[serde(default)]
    pub warnings_acked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCount {
    pub rule: String,
    /// `body`, `key` or `property`.
    pub kind: String,
    pub count: u32,
}

impl CheckRecord {
    /// Each rule with a count per location kind; the go-on flags are the gate's to set.
    pub fn of(check: &SendCheck) -> Self {
        let mut counts = BTreeMap::<(&str, &str), u32>::new();
        for finding in check.blocking.iter().chain(&check.warnings) {
            *counts
                .entry((finding.rule.as_str(), finding.at.kind()))
                .or_default() += 1;
        }
        Self {
            rules: counts
                .into_iter()
                .map(|((rule, kind), count)| RuleCount {
                    rule: rule.to_string(),
                    kind: kind.to_string(),
                    count,
                })
                .collect(),
            as_is: false,
            warnings_acked: false,
            binding_digest: check
                .contract
                .as_ref()
                .map(|contract| contract.binding_digest.clone()),
        }
    }
}

// --- the scan ---------------------------------------------------------------------------------------

/// One pass over a message: the body parsed once, and the findings under their caps.
#[derive(Debug, Default)]
pub struct Scan {
    /// The body as JSON, kept for the contract check; `None` when it is not JSON.
    pub json: Option<Value>,
    pub blocking: Vec<Finding>,
    pub warnings: Vec<Finding>,
    pub more: u32,
}

impl Scan {
    /// Keeps the first `MAX_FINDINGS` of each level in the order found and counts the rest.
    pub fn push(&mut self, blocks: bool, finding: Finding) {
        if self.full(blocks) {
            self.more = self.more.saturating_add(1);
        } else if blocks {
            self.blocking.push(finding);
        } else {
            self.warnings.push(finding);
        }
    }

    fn full(&self, blocks: bool) -> bool {
        let list = if blocks {
            &self.blocking
        } else {
            &self.warnings
        };
        list.len() >= MAX_FINDINGS
    }
}

/// Scans the decoded payload and key, and every property value.
pub fn scan(
    payload: &[u8],
    key: Option<&[u8]>,
    properties: &[SendProperty],
    masks: &[MaskRule],
) -> Scan {
    let mut out = Scan::default();
    let whole_body = || Location::Body {
        pointer: String::new(),
    };
    match std::str::from_utf8(payload) {
        Err(_) => out.push(false, finding(BINARY, whole_body(), None)),
        // A leading byte-order mark is no JSON to serde_json; many consumers skip it.
        Ok(text) => match serde_json::from_str::<Value>(text.strip_prefix('\u{FEFF}').unwrap_or(text)) {
            Ok(json) => {
                walk(&json, &mut String::new(), masks, &mut out);
                out.json = Some(json);
            }
            Err(_) => {
                findings_in(text, whole_body, masks, &mut out);
                // What serde_json refuses a consumer may still read as JSON (a number past f64, a lone surrogate,
                // nesting past 128): each string in it is a value too, so neither those nor escapes hide one.
                for literal in string_literals(text) {
                    findings_in(&literal, whole_body, masks, &mut out);
                }
            }
        },
    }
    // A key that is not UTF-8 is opaque bytes: nothing to read in it.
    if let Some(text) = key.and_then(|key| std::str::from_utf8(key).ok()) {
        findings_in(text, || Location::Key, masks, &mut out);
    }
    for property in properties {
        let at = || Location::Property {
            name: property.key.clone(),
        };
        findings_in(&property.value, at, masks, &mut out);
        if property.key.eq_ignore_ascii_case("traceparent") && !valid_traceparent(&property.value) {
            let at = at();
            let found = (!masked(&at, masks)).then(|| cut(&property.value));
            out.push(false, finding(TRACEPARENT, at, found));
        }
    }
    out
}

/// Adds what one value matches to `out`. The location is built only when something matched; `found`
/// stays out when a mask rule matches the property name or any key on the pointer.
pub fn findings_in(text: &str, at: impl FnOnce() -> Location, masks: &[MaskRule], out: &mut Scan) {
    let hits = matches(text);
    if hits.is_empty() {
        return;
    }
    // Past the caps a finding is only counted: a body of placeholders builds nothing more.
    if hits.iter().all(|(rule, _)| out.full(BLOCKS.contains(rule))) {
        out.more = out.more.saturating_add(hits.len() as u32);
        return;
    }
    let at = at();
    let shown = !masked(&at, masks);
    // Only the body's size bounds a key: a finding keeps the start of its pointer, never a copy of a long key.
    let at = match at {
        Location::Body { pointer } if pointer.chars().nth(MAX_POINTER_CHARS).is_some() => {
            Location::Body {
                pointer: pointer
                    .chars()
                    .take(MAX_POINTER_CHARS)
                    .chain(['…'])
                    .collect(),
            }
        }
        at => at,
    };
    for (rule, found) in hits {
        out.push(
            BLOCKS.contains(&rule),
            finding(rule, at.clone(), shown.then(|| cut(found))),
        );
    }
}

fn finding(rule: &str, at: Location, found: Option<String>) -> Finding {
    Finding {
        rule: rule.to_string(),
        at,
        found,
        found_class: None,
        expected: None,
        evidence: None,
    }
}

fn cut(text: &str) -> String {
    text.chars().take(MAX_FOUND_CHARS).collect()
}

/// Every string value at its pointer. serde_json refuses a body nested deeper than 128, so this
/// recursion is bounded.
fn walk(value: &Value, pointer: &mut String, masks: &[MaskRule], out: &mut Scan) {
    match value {
        Value::String(text) => findings_in(
            text,
            || Location::Body {
                pointer: pointer.clone(),
            },
            masks,
            out,
        ),
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                let len = pointer.len();
                let _ = write!(pointer, "/{index}");
                walk(item, pointer, masks, out);
                pointer.truncate(len);
            }
        }
        Value::Object(members) => {
            for (key, item) in members {
                let len = pointer.len();
                pointer.push('/');
                for ch in key.chars() {
                    match ch {
                        '~' => pointer.push_str("~0"),
                        '/' => pointer.push_str("~1"),
                        _ => pointer.push(ch),
                    }
                }
                walk(item, pointer, masks, out);
                pointer.truncate(len);
            }
        }
        _ => {}
    }
}

/// Each `"…"` of a text that is not JSON, as JSON reads it: escapes undone, `\uXXXX` pairs joined and a lone surrogate
/// read as U+FFFD. One pass, nothing nested kept; an escape that is not one stays as written.
fn string_literals(text: &str) -> impl Iterator<Item = String> + '_ {
    let mut chars = text.chars();
    std::iter::from_fn(move || {
        chars.by_ref().find(|&ch| ch == '"')?;
        let (mut literal, mut units) = (String::new(), Vec::<u16>::new());
        loop {
            let next = chars.next();
            if next == Some('\\') {
                let escaped = chars.next();
                if escaped == Some('u') {
                    let hex: String = chars.by_ref().take(4).collect();
                    match u16::from_str_radix(&hex, 16) {
                        Ok(unit) if hex.len() == 4 => units.push(unit),
                        _ => {
                            utf16_into(&mut units, &mut literal);
                            literal.push_str("\\u");
                            literal.push_str(&hex);
                        }
                    }
                    continue;
                }
                utf16_into(&mut units, &mut literal);
                match escaped {
                    Some('n') => literal.push('\n'),
                    Some('r') => literal.push('\r'),
                    Some('t') => literal.push('\t'),
                    Some('b') => literal.push('\u{8}'),
                    Some('f') => literal.push('\u{c}'),
                    Some(other) => literal.push(other),
                    None => break,
                }
                continue;
            }
            utf16_into(&mut units, &mut literal);
            match next {
                None | Some('"') => break,
                Some(ch) => literal.push(ch),
            }
        }
        Some(literal)
    })
}

/// Moves the `\uXXXX` units read so far into `literal`.
fn utf16_into(units: &mut Vec<u16>, literal: &mut String) {
    literal.extend(char::decode_utf16(units.drain(..)).map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER)));
}

/// The viewer shows a matched key's whole value as `***`, so a value anywhere under one stays
/// hidden here too. An array index never names a field; a rule that happens to match one only hides
/// more.
fn masked(at: &Location, masks: &[MaskRule]) -> bool {
    if masks.is_empty() {
        return false;
    }
    let named = |name: &str| masks.iter().any(|rule| rule.matches(name));
    match at {
        Location::Body { pointer } => pointer
            .split('/')
            .skip(1)
            .any(|token| named(&token.replace("~1", "/").replace("~0", "~"))),
        Location::Key => false,
        Location::Property { name } => named(name),
    }
}

/// The rules one value matches, each with the text it matched: one per rule, the first match.
fn matches(value: &str) -> Vec<(&'static str, &str)> {
    let mut hits = Vec::new();
    let start = value.len() - value.trim_start().len();
    let whole = value.trim();
    if SENTINELS
        .iter()
        .any(|word| whole.eq_ignore_ascii_case(word))
    {
        hits.push((SENTINEL, whole));
    } else if TODO_WORDS
        .iter()
        .any(|word| whole.eq_ignore_ascii_case(word))
    {
        hits.push((TODO, whole));
    } else if bracketed(whole) {
        hits.push((BRACKETED, whole));
    }
    let markup = value.contains("</");
    let (mut inside, mut word) = (None, None);
    for (open, end) in segments(value) {
        if inside.is_some() && (markup || word.is_some()) {
            break;
        }
        let segment = &value[open..end];
        let inner = &segment[1..segment.len() - 1];
        // `=`, `/` and quotes make it a tag with attributes, a closing tag or a link.
        if inner.contains(['=', '/', '"', '\'']) {
            continue;
        }
        if (open, end) == (start, start + whole.len()) {
            if whole_angle(inner) {
                hits.push((WHOLE_ANGLE, segment));
                continue;
            }
        } else if !inner.is_ascii() {
            inside.get_or_insert(segment);
            continue;
        }
        if !markup && word.is_none() && angle_word(inner) {
            word = Some(segment);
        }
    }
    hits.extend(inside.map(|segment| (ANGLE_INSIDE, segment)));
    hits.extend(word.map(|segment| (ANGLE_WORD, segment)));
    hits.extend(template_var(value).map(|var| (TEMPLATE_VAR, var)));
    hits
}

/// A whole `<…>` that reads as a slot: a space or a non-ASCII character inside, or an upper-case
/// word of two or more (`<YOUR_TOKEN>`) that is not an HTML tag (`<BR>`).
fn whole_angle(inner: &str) -> bool {
    inner.chars().any(|ch| ch.is_whitespace() || !ch.is_ascii())
        || (inner.len() >= 2
            && inner.starts_with(|ch: char| ch.is_ascii_uppercase())
            && inner
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
            && !html_name(inner))
}

/// `[A-Za-z][A-Za-z0-9_.:-]{0,63}` and not an HTML tag: `<uuid>`, `<HH:mm>`, `<eventId>`.
fn angle_word(inner: &str) -> bool {
    inner.len() <= 64
        && inner.starts_with(|ch: char| ch.is_ascii_alphabetic())
        && inner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
        && !html_name(inner)
}

fn html_name(inner: &str) -> bool {
    HTML_TAGS.iter().any(|tag| tag.eq_ignore_ascii_case(inner))
}

/// One bracket pair around the whole value, with a space or a non-ASCII character inside and none
/// of the characters that make it data (`[1, 2]`, `{"a": 1}`, `{a=b}`, `[http://…]`).
fn bracketed(whole: &str) -> bool {
    BRACKETS.iter().any(|&(open, close)| {
        whole
            .strip_prefix(open)
            .and_then(|rest| rest.strip_suffix(close))
            .is_some_and(|inner| {
                !inner.is_empty()
                    && inner.chars().nth(MAX_INNER_CHARS).is_none()
                    && !inner.contains([open, close, '"', '\'', ',', '=', '/', ':'])
                    && inner.chars().any(|ch| ch.is_whitespace() || !ch.is_ascii())
            })
    })
}

/// Each `<…>` with 1 to `MAX_INNER_CHARS` characters inside and no `<` or `>` among them, as byte
/// ranges. A `<` inside a candidate starts the next one, so each character is looked at a bounded
/// number of times.
fn segments(value: &str) -> impl Iterator<Item = (usize, usize)> + '_ {
    let mut from = 0;
    std::iter::from_fn(move || {
        while let Some(open) = value[from..].find('<').map(|at| from + at) {
            from = open + 1;
            for (count, (at, ch)) in value[from..].char_indices().enumerate() {
                if ch == '>' && count > 0 {
                    from += at + 1;
                    return Some((open, from));
                }
                if ch == '<' || ch == '>' || count == MAX_INNER_CHARS {
                    break;
                }
            }
        }
        None
    })
}

/// The first `${…}` or `{{…}}` with 1 to `MAX_INNER_CHARS` characters inside, on one line, without
/// `{` or `}`.
fn template_var(value: &str) -> Option<&str> {
    let bytes = value.as_bytes();
    let mut from = 0;
    while let Some(brace) = value[from..].find('{').map(|at| from + at) {
        from = brace + 1;
        if brace > 0 && bytes[brace - 1] == b'$' {
            if let Some(end) = closed_by(value, brace + 1, "}") {
                return Some(&value[brace - 1..end]);
            }
        }
        if bytes.get(brace + 1) == Some(&b'{') {
            if let Some(end) = closed_by(value, brace + 2, "}}") {
                return Some(&value[brace..end]);
            }
        }
    }
    None
}

/// Where `close` ends, after an inside starting at `from` of 1 to `MAX_INNER_CHARS` characters on
/// one line, without `{` or `}`.
fn closed_by(value: &str, from: usize, close: &str) -> Option<usize> {
    for (count, (at, ch)) in value[from..].char_indices().enumerate() {
        match ch {
            '}' => {
                return (count > 0 && value[from + at..].starts_with(close))
                    .then_some(from + at + close.len())
            }
            '{' | '\n' | '\r' => return None,
            _ if count == MAX_INNER_CHARS => return None,
            _ => {}
        }
    }
    None
}

// --- the check ---------------------------------------------------------------------------------------

/// What a send is checked with. `properties` are the ones that go out (`x-penguin-id` stamped).
pub struct CheckInput<'a> {
    pub connection_id: &'a str,
    /// The full topic name.
    pub topic: &'a str,
    pub payload: &'a [u8],
    pub key: Option<&'a [u8]>,
    pub properties: &'a [SendProperty],
    /// The connection's mask rules: they hide `found`, never a finding.
    pub masks: &'a [MaskRule],
    /// The contract bound to this topic; `None` notes `noContract`. It is named in the answer and in
    /// the go-on digest; the body is not validated against it yet (only placeholders are checked).
    pub contract: Option<ContractRef>,
    /// The learned formats in the cache: named in the answer, not compared yet.
    pub learned: Option<LearnedRef>,
}

pub fn check(input: &CheckInput<'_>) -> SendCheck {
    let Scan {
        blocking,
        warnings,
        more,
        ..
    } = scan(input.payload, input.key, input.properties, input.masks);
    let ack_digest = (!blocking.is_empty() || !warnings.is_empty())
        .then(|| ack_digest(input, &blocking, &warnings));
    SendCheck {
        notes: input
            .contract
            .is_none()
            .then_some(Note::NoContract)
            .into_iter()
            .collect(),
        contract: input.contract.clone(),
        learned: input.learned.clone(),
        blocking,
        warnings,
        ack_digest,
        more,
    }
}

/// What the owner's go-on names (§1.5): the message as the broker gets it, every finding by level,
/// rule and place, and the contract. Not the `x-penguin-id` a fresh prepare stamps again, nor the
/// found text, class or evidence, which change as the learned cache refreshes: the same message with
/// the same findings gives the same digest on the next press.
pub fn ack_digest(input: &CheckInput<'_>, blocking: &[Finding], warnings: &[Finding]) -> String {
    // Quoted as JSON, so a `=` or a line break inside a name or a pointer cannot make two different
    // messages read the same.
    let quoted = |text: &str| serde_json::to_string(text).unwrap_or_default();
    let mut text = String::from("penguin-send-ack-v1\n");
    text.push_str(&format!(
        "{}\n{}\n{}\n{}\n",
        quoted(input.connection_id),
        quoted(input.topic),
        hex_digest(input.payload),
        input.key.map_or_else(|| "-".to_string(), hex_digest),
    ));
    for property in input
        .properties
        .iter()
        .filter(|property| !property.key.eq_ignore_ascii_case(IDENTITY))
    {
        text.push_str(&format!(
            "{}={}\n",
            quoted(&property.key),
            hex_digest(property.value.as_bytes())
        ));
    }
    let levels = blocking
        .iter()
        .map(|finding| ("block", finding))
        .chain(warnings.iter().map(|finding| ("warn", finding)));
    for (level, finding) in levels {
        let at = serde_json::to_string(&finding.at).unwrap_or_default();
        text.push_str(&format!("{level}:{}@{at}\n", quoted(&finding.rule)));
    }
    text.push_str(
        input
            .contract
            .as_ref()
            .map_or("-", |contract| contract.binding_digest.as_str()),
    );
    hex_digest(text.as_bytes())
}
