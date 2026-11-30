//! Two log shapes that are not JSON, read so the AI groups them by what they say (`insight::group_patterns`): an
//! object Node's util.inspect wrote after a label, and a first line followed by `key: value` lines. The UI reads the
//! same shapes for its object view (src/workbench/vault/sls/slsLoose.ts); both are tested on fixtures/looseLogs.json.
use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// Texts larger than this, and objects nested deeper, are not read: they stay text.
const MOST: usize = 256 * 1024;
const DEEPEST: usize = 64;
/// shortcut: the object is looked for from the first 8 brackets only, as for JSON.
const STARTS: usize = 8;
/// The field that names a log, the first found; without one its keys do.
const NAMED: &[&str] = &["message", "msg", "action", "event"];
/// Most pieces of one split string joined.
const PIECES: usize = 1000;
/// A number as util.inspect writes it (a BigInt ends in `n`), as the TS side reads it.
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?").expect("pattern"));
const SHOWN: &[&str] = &["Object", "Array", "Function", "class", "Circular", "Getter", "Setter", "Symbol"];

type Entries = Vec<(String, Value)>;

/// A reader over the bytes of a text; every refusal is `None`.
struct Reader<'a> {
    text: &'a str,
    at: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }
    fn rest(&self) -> &str {
        &self.text[self.at..]
    }
    fn space(&mut self) {
        while self.peek().is_some_and(|b| b.is_ascii_whitespace()) {
            self.at += 1;
        }
    }
    fn ident(&mut self) -> Option<&str> {
        let start = self.at;
        let ok = |b: u8, first: bool| b == b'_' || b == b'$' || b.is_ascii_alphabetic() || (!first && b.is_ascii_digit());
        while self.peek().is_some_and(|b| ok(b, self.at == start)) {
            self.at += 1;
        }
        (self.at > start).then(|| &self.text[start..self.at])
    }
    /// `[Object]`, `[Function: x]`, `... 3 more items`: kept as written.
    fn shown(&mut self) -> Option<String> {
        let rest = self.rest();
        let len = if let Some(inner) = rest.strip_prefix('[') {
            let word = SHOWN.iter().find(|w| inner.starts_with(*w) && !inner[w.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))?;
            let close = inner[word.len()..].find([']', '\n'])?;
            (inner.as_bytes()[word.len() + close] == b']').then_some(1 + word.len() + close + 1)?
        } else {
            let digits = rest.strip_prefix("... ")?;
            let n = digits.bytes().take_while(u8::is_ascii_digit).count();
            let tail = digits[n..].strip_prefix(" more item")?;
            (n > 0).then_some(4 + n + 10 + usize::from(tail.starts_with('s')))?
        };
        let out = rest[..len].to_owned();
        self.at += len;
        Some(out)
    }
    fn piece(&mut self) -> Option<String> {
        let quote = self.peek()? as char;
        self.at += 1;
        let mut out = String::new();
        let mut chars = self.rest().char_indices();
        loop {
            let (i, c) = chars.next()?;
            match c {
                '\n' => return None,
                c if c == quote => {
                    self.at += i + 1;
                    return Some(out);
                }
                '\\' => {
                    let (_, e) = chars.next()?;
                    let hex = |chars: &mut std::str::CharIndices<'_>, n: usize| -> Option<char> {
                        let s: String = (0..n).map(|_| chars.next().map(|(_, c)| c)).collect::<Option<_>>()?;
                        char::from_u32(u32::from_str_radix(&s, 16).ok()?)
                    };
                    out.push(match e {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        'b' => '\u{8}',
                        'f' => '\u{c}',
                        'v' => '\u{b}',
                        '0' => '\0',
                        'x' => hex(&mut chars, 2)?,
                        'u' if chars.as_str().starts_with('{') => {
                            chars.next();
                            let digits: String = chars.by_ref().map(|(_, c)| c).take(7).take_while(|c| *c != '}').collect();
                            if digits.is_empty() || digits.len() > 6 {
                                return None;
                            }
                            char::from_u32(u32::from_str_radix(&digits, 16).ok()?)?
                        }
                        // shortcut: an escaped surrogate pair (😀) is refused, TS joins it; only AI grouping differs.
                        'u' => hex(&mut chars, 4)?,
                        // An escape util.inspect never writes: refused, so the text keeps its backslash.
                        other @ ('\\' | '\'' | '"' | '`') => other,
                        _ => return None,
                    });
                }
                c => out.push(c),
            }
        }
    }
    /// A string; inside an object one util.inspect split (`'a' +\n  'b'`) is joined, a bounded number of pieces.
    fn quoted(&mut self, join: bool) -> Option<String> {
        let mut out = self.piece()?;
        for _ in 1..if join { PIECES } else { 1 } {
            let after = self.at;
            self.space();
            if self.peek() != Some(b'+') {
                self.at = after;
                break;
            }
            self.at += 1;
            self.space();
            if !matches!(self.peek(), Some(b'\'' | b'"' | b'`')) {
                self.at = after;
                break;
            }
            out += &self.piece()?;
        }
        Some(out)
    }
    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > DEEPEST {
            return None;
        }
        if let Some(shown) = self.shown() {
            return Some(Value::String(shown));
        }
        match self.peek()? {
            b'\'' | b'"' | b'`' => self.quoted(depth > 0).map(Value::String),
            b'{' => self.object(depth).map(|e| Value::Object(e.into_iter().collect())),
            b'[' => self.list(depth).map(Value::Array),
            b'-' | b'0'..=b'9' => {
                let len = NUMBER.find(self.rest())?.end();
                let token = &self.text[self.at..self.at + len];
                self.at += len;
                Some(serde_json::from_str::<Value>(token).ok().filter(Value::is_number).unwrap_or_else(|| Value::String(token.to_owned())))
            }
            _ => match self.ident()? {
                "true" => Some(Value::Bool(true)),
                "false" => Some(Value::Bool(false)),
                "null" | "undefined" => Some(Value::Null),
                word @ ("NaN" | "Infinity") => Some(Value::String(word.to_owned())),
                _ => None,
            },
        }
    }
    /// The items up to `close`, commas between them (and after the last) consumed.
    fn items(&mut self, close: u8, mut item: impl FnMut(&mut Self) -> Option<()>) -> Option<()> {
        self.at += 1;
        self.space();
        while self.peek()? != close {
            item(self)?;
            self.space();
            if self.peek() == Some(b',') {
                self.at += 1;
            } else if self.peek()? != close {
                return None;
            }
            self.space();
        }
        self.at += 1;
        Some(())
    }
    fn list(&mut self, depth: usize) -> Option<Vec<Value>> {
        let mut out = Vec::new();
        self.items(b']', |r| {
            out.push(r.value(depth + 1)?);
            Some(())
        })?;
        Some(out)
    }
    fn object(&mut self, depth: usize) -> Option<Entries> {
        let mut out: Entries = Vec::new();
        let mut seen = HashSet::new();
        self.items(b'}', |r| {
            let key = if matches!(r.peek(), Some(b'\'' | b'"')) { r.piece()? } else { r.ident()?.to_owned() };
            r.space();
            if r.peek()? != b':' {
                return None;
            }
            r.at += 1;
            r.space();
            let value = r.value(depth + 1)?;
            fresh(&mut seen, &key)?;
            out.push((key, value));
            Some(())
        })?;
        Some(out)
    }
}

/// `Some` when `key` was not seen yet and is not a list index (an object would put it first, out of order).
fn fresh(seen: &mut HashSet<String>, key: &str) -> Option<()> {
    let index = key == "0" || (!key.starts_with('0') && !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()));
    (!index && seen.insert(key.to_owned())).then_some(())
}

/// The object util.inspect wrote at the end of `text`, with the text before it.
fn inspect_in(text: &str) -> Option<(&str, Entries)> {
    let end = text.trim_end();
    if text.len() > MOST || !end.ends_with('}') {
        return None;
    }
    end.match_indices(['{', '[']).take(STARTS).find_map(|(start, _)| {
        let mut r = Reader { text: end, at: start };
        let entries = if end.as_bytes()[start] == b'{' { r.object(0)? } else { return None };
        (r.at == end.len() && !entries.is_empty()).then(|| (&text[..start], entries))
    })
}

/// A first line, then two or more `key: value` lines, each value the rest of its line or a block over several lines.
fn fields_in(text: &str) -> Option<(&str, Entries)> {
    let first = text.find('\n')?;
    let label = text[..first].trim();
    if text.len() > MOST || label.is_empty() {
        return None;
    }
    let mut out: Entries = Vec::new();
    let mut seen = HashSet::new();
    let mut at = first + 1;
    while !text[at..].trim().is_empty() {
        let mut r = Reader { text, at };
        let key = r.text[r.at..].split_once(':').map(|(k, _)| k).filter(|k| {
            k.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$') && k.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$' | b'.' | b'-'))
        })?;
        fresh(&mut seen, key)?;
        r.at += key.len() + 1;
        match r.peek() {
            Some(b' ') => r.at += 1,
            None | Some(b'\n' | b'\r') => {}
            _ => return None,
        }
        let start = r.at;
        let mut stop = text[start..].find('\n').map_or(text.len(), |i| start + i);
        let rest = text[start..stop].trim_end_matches('\r');
        let value = if rest.starts_with(['{', '[']) {
            // A block: it ends a line, maybe a later one.
            let value = r.value(0)?;
            let tail = &text[r.at..];
            let line_end = tail.find('\n').unwrap_or(tail.len());
            if !tail[..line_end].trim().is_empty() {
                return None;
            }
            stop = r.at + line_end;
            value
        } else {
            match r.value(0) {
                Some(v) if r.at == start + rest.trim_end().len() && !rest.trim_end().is_empty() => v,
                _ => Value::String(rest.to_owned()),
            }
        };
        out.push((key.to_owned(), value));
        if stop >= text.len() {
            break;
        }
        at = stop + 1;
    }
    (out.len() >= 2).then_some((label, out))
}

/// The label and what names the log: its message / action field, else its keys; `None`: neither shape.
pub fn loose_message(text: &str) -> Option<String> {
    // A whole JSON text is `json_message`'s, or keeps the signature it always had.
    if serde_json::from_str::<Value>(text).is_ok() {
        return None;
    }
    let (label, entries) = fields_in(text).or_else(|| inspect_in(text))?;
    let named = NAMED.iter().find_map(|name| entries.iter().find(|(k, _)| k == name).and_then(|(_, v)| v.as_str()));
    let gist = named.map_or_else(|| format!("{{{}}}", entries.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(", ")), str::to_owned);
    Some(format!("{} {gist}", label.trim()).trim_start().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::sls::insight::group_patterns;
    use crate::ops::sls::Log;

    static FIXTURES: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/looseLogs.json");
    fn fixture(name: &str) -> Value {
        serde_json::from_str::<Value>(FIXTURES).expect("fixtures")[name].clone()
    }
    fn text(name: &str) -> String {
        fixture(name).as_str().expect("text").to_owned()
    }

    #[test]
    fn node_inspect_objects_and_key_value_lines_are_named_by_their_label_and_gist() {
        assert_eq!(loose_message(&text("shapeA")).as_deref(), Some("2026-11-29T05:24:17.108Z API request / response: DepositEndpointHandler.createProposalV2"));
        assert_eq!(loose_message(&text("shapeB")).as_deref(), Some("/riskcontrol.DepositLimitService/CheckPlayerDepositLimit {tokenPlayerId, loginTokenPlayerId, receivedMetadata}"));
        assert_eq!(loose_message(&text("inspectExtras")).as_deref(), Some("user saved: {id, name, note, tags, owner, rows, big, ok, gone, x-id, trail}"));
        assert_eq!(loose_message("GET /x\nstatus: 200 OK\nmessage: done").as_deref(), Some("GET /x done"));
        assert_eq!(loose_message(&text("inspectJoined")).as_deref(), Some("joined: {a, b}"));
        assert_eq!(loose_message("event\nname: constructor\nmessage: 'a' + 'b'").as_deref(), Some("event 'a' + 'b'"));
        assert_eq!(loose_message("x: {\n  message: '\\u{4e2d}文',\n}").as_deref(), Some("x: 中文"));
    }

    #[test]
    fn anything_else_stays_text() {
        for plain in fixture("staysText").as_array().expect("list") {
            let plain = plain.as_str().expect("text");
            assert_eq!(loose_message(plain), None, "{plain}");
        }
        assert_eq!(loose_message(r#"{"a": 1}"#).as_deref(), None, "strict JSON is json_message's");
    }

    #[test]
    fn large_and_deep_texts_stay_text_quickly() {
        let started = std::time::Instant::now();
        let object = |n: usize| format!("prefix: {{\n{}\n}}", (0..n).map(|i| format!("  k{i}: '{}',", "v".repeat(20))).collect::<Vec<_>>().join("\n"));
        assert!(loose_message(&object(5_000)).is_some());
        assert_eq!(loose_message(&object(20_000)), None);
        assert_eq!(loose_message(&format!("x: {}{}", "[".repeat(5000), "]".repeat(5000))), None);
        assert_eq!(loose_message(&format!("x: {}", "{ a: ".repeat(20_000))), None);
        assert_eq!(loose_message(&format!("a\n{}", "k: v\n".repeat(50_000))), None);
        assert!(started.elapsed().as_millis() < 1500, "{:?}", started.elapsed());
    }

    #[test]
    fn patterns_group_them_by_label_and_gist() {
        let line = |content: String| {
            let mut fields = serde_json::Map::new();
            fields.insert("content".into(), Value::String(content));
            Log { time: Some(1), source: None, topic: None, pack_id: None, pack_meta: None, tags: Default::default(), fields, index: None }
        };
        let logs: Vec<Log> = ["shapeA", "shapeA2", "shapeA3", "shapeB", "shapeB2"].iter().map(|n| line(text(n))).collect();
        let p = group_patterns(&logs);
        let shapes: Vec<(&str, u64)> = p.iter().map(|p| (p.pattern.as_str(), p.count)).collect();
        assert_eq!(
            shapes,
            vec![
                ("/riskcontrol.DepositLimitService/CheckPlayerDepositLimit {tokenPlayerId, loginTokenPlayerId, receivedMetadata}", 2),
                ("<n>-<n>-<n>T<n>:<n>:<n>Z API request / response: DepositEndpointHandler.createProposalV<n>", 2),
                ("<n>-<n>-<n>T<n>:<n>:<n>Z API request / response: WithdrawEndpointHandler.submit", 1),
            ]
        );
    }
}
