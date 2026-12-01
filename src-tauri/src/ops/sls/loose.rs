//! Two log shapes that are not JSON, read so the AI groups them by what they say (`insight::group_patterns`): an
//! object Node's util.inspect wrote after a label, and a first line followed by `key: value` lines. The UI reads the
//! same shapes for its object view (src/workbench/vault/sls/slsLoose.ts); both are tested on fixtures/looseLogs.json.
use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// Texts larger than this (in UTF-16 units, as the screen counts), and objects nested deeper, are not read: they stay text.
const MOST: usize = 256 * 1024;
const DEEPEST: usize = 64;
/// shortcut: the object is looked for from the first 8 brackets only, as for JSON.
const STARTS: usize = 8;
/// The field that names a log, the first found; without one its keys do (an error's header before its fields).
const NAMED: &[&str] = &["message", "msg", "action", "event", "[error]"];
/// Most pieces of one split string joined.
const PIECES: usize = 1000;
/// A number as util.inspect writes it (a BigInt ends in `n`), as the TS side reads it.
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?n?").expect("pattern"));
const SHOWN: &[&str] = &["Object", "Array", "Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction", "class", "Circular", "Getter", "Setter", "Symbol"];
/// Values util.inspect writes that JSON has no word for, kept as written: a date (or `Invalid Date`), a symbol, a Buffer.
static ATOM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z|Invalid Date|Symbol\([^()\n]*\)|<Buffer(?: [0-9a-f]{2})*(?: \.\.\. [0-9]+ more bytes?)?>)").expect("pattern")
});
/// A key written as a symbol: `Symbol(k): v`.
static SYMBOL_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^Symbol\([^()\n]*\)").expect("pattern"));
/// An error printed without its stack (`[RangeError: too big]`); a box after it holds its own fields.
static ERROR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[(?:[A-Z][A-Za-z0-9_$]*)?Error(?:: [^\]\n]*)?\]").expect("pattern"));
/// A class before its box (`Service {`, `Uint8Array(3) [`, `Map(2) {`), the box checked after it.
static CLASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([A-Z][A-Za-z0-9_$]*)(?:\([0-9]+\))? ").expect("pattern"));
static REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^<ref \*[0-9]+> ").expect("pattern"));
const NULL_PROTO: &str = "[Object: null prototype] ";
/// A string util.inspect wrote in place of what it cut short: `[Object]`, `[Array]`, `... 3 more items`.
static CUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:\[Object\]|\[Array\]|\.\.\. [0-9]+ more (?:items?|bytes))$").expect("pattern"));

/// Over the size limit, in UTF-16 units as the screen's twin counts; bytes are never fewer, so they are checked first.
pub(super) fn too_big(text: &str) -> bool {
    text.len() > MOST && text.encode_utf16().count() > MOST
}

type Entries = Vec<(String, Value)>;

/// A reader over the bytes of a text; every refusal is `None`.
struct Reader<'a> {
    text: &'a str,
    at: usize,
    /// The keys of the last object read at depth 0, in the order written (`Value::Object` sorts them).
    keys: Vec<String>,
}

impl<'a> Reader<'a> {
    fn new(text: &'a str, at: usize) -> Self {
        Reader { text, at, keys: Vec::new() }
    }
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }
    fn rest(&self) -> &'a str {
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
    /// What `pattern` finds right here, consumed.
    fn token(&mut self, pattern: &Regex) -> Option<&'a str> {
        let rest = self.rest();
        let len = pattern.find(rest)?.end();
        self.at += len;
        Some(&rest[..len])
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
        // `n` hex digits, nothing else (`from_str_radix` alone would take `+1`).
        let hex = |chars: &mut std::str::CharIndices<'_>, n: usize| -> Option<u32> {
            let s: String = (0..n).map(|_| chars.next().map(|(_, c)| c)).collect::<Option<_>>()?;
            s.bytes().all(|b| b.is_ascii_hexdigit()).then(|| u32::from_str_radix(&s, 16).ok())?
        };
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
                    out.push(match e {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        'b' => '\u{8}',
                        'f' => '\u{c}',
                        'v' => '\u{b}',
                        '0' => '\0',
                        'x' => char::from_u32(hex(&mut chars, 2)?)?,
                        'u' if chars.as_str().starts_with('{') => {
                            chars.next();
                            let digits: String = chars.by_ref().map(|(_, c)| c).take(7).take_while(|c| *c != '}').collect();
                            if digits.is_empty() || digits.len() > 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
                                return None;
                            }
                            char::from_u32(u32::from_str_radix(&digits, 16).ok()?)?
                        }
                        'u' => match hex(&mut chars, 4)? {
                            // A surrogate pair (😀) is joined; a lone half is refused, as the screen does.
                            high @ 0xD800..=0xDBFF => {
                                let rest = chars.as_str();
                                rest.starts_with("\\u").then_some(())?;
                                chars.next();
                                chars.next();
                                let low = hex(&mut chars, 4).filter(|low| (0xDC00..=0xDFFF).contains(low))?;
                                char::from_u32(0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00))?
                            }
                            code => char::from_u32(code)?,
                        },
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
    /// A value with what util.inspect writes before its box (`<ref *1>`, `[Object: null prototype]`, `[Error: x]`, a
    /// class, `Map(n)`, `Set(n)`): the box, the prefix dropped (an error's header kept as its `[error]` field). `None`:
    /// no prefix here; `Some(None)`: a prefix whose box does not read.
    fn prefixed(&mut self, depth: usize) -> Option<Option<Value>> {
        let opens = |r: &Self, at: usize| r.text.as_bytes().get(at).copied();
        if self.token(&REF).is_some() {
            // One reference mark a box, never a run of them.
            return Some(if self.rest().starts_with("<ref ") { None } else { self.value(depth).filter(|v| v.is_object() || v.is_array()) });
        }
        if self.rest().starts_with(NULL_PROTO) && opens(self, self.at + NULL_PROTO.len()) == Some(b'{') {
            self.at += NULL_PROTO.len();
            return Some(self.object(depth).map(|e| self.boxed(e, depth)));
        }
        if let Some(error) = self.token(&ERROR) {
            if !self.rest().starts_with(" {") {
                return Some(Some(Value::String(error.to_owned())));
            }
            self.at += 1;
            let Some(mut entries) = self.object(depth) else { return Some(None) };
            if entries.iter().any(|(k, _)| k == "[error]") {
                return Some(None);
            }
            entries.insert(0, ("[error]".into(), Value::String(error[1..error.len() - 1].to_owned())));
            return Some(Some(self.boxed(entries, depth)));
        }
        let class = CLASS.captures(self.rest())?;
        let (len, name) = (class[0].len(), class.get(1).map_or("", |m| m.as_str()));
        let open = opens(self, self.at + len).filter(|b| matches!(b, b'{' | b'['))?;
        self.at += len;
        Some(match (name, open) {
            ("Map", b'{') => self.map(depth).map(|e| self.boxed(e, depth)),
            ("Set", b'{') => self.items_list(b'}', depth).map(Value::Array),
            ("Map" | "Set", _) => None,
            (_, b'{') => self.object(depth).map(|e| self.boxed(e, depth)),
            _ => self.list(depth).map(Value::Array),
        })
    }
    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > DEEPEST {
            return None;
        }
        if let Some(read) = self.prefixed(depth) {
            return read;
        }
        if let Some(shown) = self.shown() {
            return Some(Value::String(shown));
        }
        match self.peek()? {
            b'\'' | b'"' | b'`' => self.quoted(depth > 0).map(Value::String),
            b'{' => self.object(depth).map(|e| self.boxed(e, depth)),
            b'[' => self.list(depth).map(Value::Array),
            _ if self.rest().starts_with("-Infinity") && !self.rest()[9..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$') => {
                self.at += 9;
                Some(Value::String("-Infinity".into()))
            }
            b'-' | b'0'..=b'9' if !ATOM.is_match(self.rest()) => {
                let token = self.token(&NUMBER)?;
                let number = serde_json::from_str::<Value>(token).ok().filter(Value::is_number);
                // An integer past 64 bits is kept as its digits: serde_json would round it to an f64.
                let rounded = number.as_ref().is_some_and(|n| n.is_f64()) && token.bytes().all(|b| b.is_ascii_digit() || b == b'-') && token.parse::<i64>().is_err() && token.parse::<u64>().is_err();
                Some(number.filter(|_| !rounded).unwrap_or_else(|| Value::String(token.to_owned())))
            }
            _ => {
                if let Some(atom) = self.token(&ATOM) {
                    return Some(Value::String(atom.to_owned()));
                }
                match self.ident()? {
                    "true" => Some(Value::Bool(true)),
                    "false" => Some(Value::Bool(false)),
                    "null" | "undefined" => Some(Value::Null),
                    word @ ("NaN" | "Infinity") => Some(Value::String(word.to_owned())),
                    _ => None,
                }
            }
        }
    }
    /// An object's entries as JSON, its keys kept in order when it is the root.
    fn boxed(&mut self, entries: Entries, depth: usize) -> Value {
        if depth == 0 {
            self.keys = entries.iter().map(|(k, _)| k.clone()).collect();
        }
        Value::Object(entries.into_iter().collect())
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
    fn items_list(&mut self, close: u8, depth: usize) -> Option<Vec<Value>> {
        let mut out = Vec::new();
        self.items(close, |r| {
            out.push(r.value(depth + 1)?);
            Some(())
        })?;
        Some(out)
    }
    fn list(&mut self, depth: usize) -> Option<Vec<Value>> {
        self.items_list(b']', depth)
    }
    fn object(&mut self, depth: usize) -> Option<Entries> {
        let mut out: Entries = Vec::new();
        let mut seen = HashSet::new();
        self.items(b'}', |r| {
            let key = match r.token(&SYMBOL_KEY) {
                Some(symbol) => symbol.to_owned(),
                None if matches!(r.peek(), Some(b'\'' | b'"')) => r.piece()?,
                None => r.ident()?.to_owned(),
            };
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
    /// `Map(n) { 'a' => 1 }`: each key a string, not an index and not repeated, else the map stays text.
    fn map(&mut self, depth: usize) -> Option<Entries> {
        let mut out: Entries = Vec::new();
        let mut seen = HashSet::new();
        self.items(b'}', |r| {
            if !matches!(r.peek(), Some(b'\'' | b'"')) {
                return None;
            }
            let key = r.piece()?;
            r.space();
            r.rest().starts_with("=>").then_some(())?;
            r.at += 2;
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

/// Worth opening: an object with something in it, or a list holding such an object or a list with something in it
/// (as the screen's `worthOpening`). A plain line that only ends in {}, [] or [1, 2] is not an object to open.
pub(super) fn worth_opening(value: &Value) -> bool {
    let filled = |v: &Value| v.as_object().is_some_and(|o| !o.is_empty()) || v.as_array().is_some_and(|a| !a.is_empty());
    match value {
        Value::Array(items) => items.iter().any(filled),
        other => filled(other),
    }
}

/// `text` without the ASCII whitespace at its end, as the screen's `trimSpace` (`trim_end` and JS `trimEnd` differ on
/// U+0085 and U+FEFF).
fn trim_space(text: &str) -> &str {
    text.trim_end_matches(|c: char| c.is_ascii_whitespace())
}

/// The object or list util.inspect wrote at the end of `text` (the whole text first, then from each of its first
/// brackets), with the text before it and the root object's keys in the order written.
pub(super) fn inspect_in(text: &str) -> Option<(&str, Value, Vec<String>)> {
    let end = trim_space(text);
    if too_big(text) || !end.ends_with(['}', ']']) {
        return None;
    }
    std::iter::once(0).chain(end.match_indices(['{', '[']).take(STARTS).map(|(i, _)| i)).find_map(|start| {
        let mut r = Reader::new(end, start);
        let value = r.value(0)?;
        (r.at == end.len() && worth_opening(&value)).then(|| (&text[..start], value, r.keys))
    })
}

/// The object or list util.inspect wrote that is the whole of `text` (`Service {…}` and `<ref *1> {…}` too), as JSON;
/// `None` when it is not one worth opening (the screen's `inspectWhole`).
pub(super) fn inspect_value(text: &str) -> Option<Value> {
    let end = trim_space(text);
    if too_big(text) {
        return None;
    }
    let mut r = Reader::new(end, 0);
    let value = r.value(0)?;
    (r.at == end.len() && worth_opening(&value)).then_some(value)
}

/// `fields_in` as JSON: the first line, and its `key: value` lines as an object.
pub(super) fn fields_value(text: &str) -> Option<(&str, Value)> {
    fields_in(text).map(|(label, entries)| (label, Value::Object(entries.into_iter().collect())))
}

/// Node util.inspect output cut short: a whole inspect text holding `[Object]`, `[Array]` or `... N more items`.
pub(super) fn cut_short(text: &str) -> bool {
    fn cut(value: &Value) -> bool {
        match value {
            Value::String(s) => CUT.is_match(s),
            Value::Array(items) => items.iter().any(cut),
            Value::Object(o) => o.values().any(cut),
            _ => false,
        }
    }
    inspect_value(text).is_some_and(|v| cut(&v))
}

/// A first line, then two or more `key: value` lines, each value the rest of its line or a block over several lines.
fn fields_in(text: &str) -> Option<(&str, Entries)> {
    let first = text.find('\n')?;
    let label = text[..first].trim();
    if too_big(text) || label.is_empty() {
        return None;
    }
    let mut out: Entries = Vec::new();
    let mut seen = HashSet::new();
    let mut at = first + 1;
    while !text[at..].trim().is_empty() {
        let mut r = Reader::new(text, at);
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

/// The label and what names the log: its message / action field (itself read once more when it is such a text, a
/// pm2 label's JSON whose msg Node printed), else its keys; `None`: neither shape.
pub fn loose_message(text: &str) -> Option<String> {
    message_in(text, true)
}

fn message_in(text: &str, again: bool) -> Option<String> {
    // A whole JSON text is `json_message`'s, or keeps the signature it always had.
    if serde_json::from_str::<Value>(text).is_ok() {
        return None;
    }
    let (label, value, keys) = match fields_in(text) {
        Some((label, entries)) => {
            let keys = entries.iter().map(|(k, _)| k.clone()).collect();
            (label, Value::Object(entries.into_iter().collect()), keys)
        }
        None => inspect_in(text)?,
    };
    let o = value.as_object()?;
    let gist = match NAMED.iter().find_map(|name| o.get(*name).and_then(Value::as_str)) {
        Some(named) if again => message_in(named, false).unwrap_or_else(|| named.to_owned()),
        Some(named) => named.to_owned(),
        None => format!("{{{}}}", keys.join(", ")),
    };
    Some(format!("{} {gist}", label.trim()).trim_start().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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

    /// Each case of the fixture the screen's suite runs too (slsLoose.test.ts): the same value, label and kind, read as
    /// the log's own field and as a `msg` string inside a JSON field (`unpacked`).
    #[test]
    fn every_shared_case_reads_to_the_value_the_screen_reads() {
        use crate::ops::sls::applog::{json_in, unpacked_json};
        let cases = fixture("cases");
        let cases = cases.as_array().expect("cases");
        assert!(cases.len() >= 140, "{}", cases.len());
        let (mut values, mut texts) = (0, 0);
        for case in cases {
            let (id, text) = (case["id"].as_str().expect("id"), case["text"].as_str().expect("text"));
            let read = json_in(text);
            let want = match &case["expect"] {
                Value::Null => {
                    assert_eq!(read, None, "{id} stays text");
                    texts += 1;
                    None
                }
                expect => {
                    let want = case.get("aiJson").unwrap_or(&expect["json"]);
                    let (label, kind, value) = read.unwrap_or_else(|| panic!("{id}: not read"));
                    assert_eq!(&value, want, "{id}");
                    assert_eq!((label.as_deref(), kind), (expect["label"].as_str(), expect["kind"].as_str().expect("kind")), "{id}");
                    values += 1;
                    Some(want.clone())
                }
            };
            let mut fields = serde_json::Map::new();
            fields.insert("content".into(), json!(json!({ "msg": text }).to_string()));
            let nested = unpacked_json(&fields).map_or_else(|| json!(text), |u| u["content"]["value"]["msg"].clone());
            let want = match case.get("nested") {
                Some(Value::Null) => json!(text),
                Some(nested) => nested.clone(),
                None => want.unwrap_or_else(|| json!(text)),
            };
            assert_eq!(nested, want, "{id} as $.msg");
        }
        assert_eq!((values, texts), (91, 67));
        // Over 256 KB stays text, as the field and as a msg.
        let big = format!("{{ a: '{}' }}", "x".repeat(262_200));
        assert_eq!(json_in(&big), None);
        assert!(!cut_short(&big));
    }

    #[test]
    fn cut_short_finds_what_node_left_out() {
        let heavy = fixture("cases").as_array().expect("cases").iter().find(|c| c["id"] == "truncatedHeavy").expect("case")["text"].as_str().expect("text").to_owned();
        assert!(cut_short(&heavy));
        assert!(cut_short("{ a: { b: [Array] } }"));
        assert!(!cut_short("{ a: 1, b: '[Object] is a word here' }"));
        assert!(!cut_short("[Object]"));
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
            Log { time: Some(1), source: None, topic: None, pack_id: None, pack_meta: None, tags: Default::default(), fields, index: None, app_logs: None, app_logs_left_out: None, unpacked: None, unpacked_left_out: None }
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
