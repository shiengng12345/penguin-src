//! A strict JSON scanner that records byte spans, and edits that splice new text into them: every byte not edited
//! stays exactly as it was (key order, spacing, escapes, number spellings such as `1.50` or `1e3`, the trailing
//! newline). Used on a secret's raw `data.data` and on JSON held as text inside one of its fields.
use std::collections::HashSet;

use serde::Serialize;
use serde_json::Value;

/// Deeper JSON than this is refused (no real secret nests this far).
const MAX_DEPTH: usize = 64;

pub(crate) struct Node {
    pub start: usize,
    pub end: usize,
    pub kind: Kind,
}

pub(crate) enum Kind {
    Object(Vec<Member>),
    Array(Vec<Node>),
    String,
    Number,
    Bool,
    Null,
}

pub(crate) struct Member {
    /// The key decoded.
    pub key: String,
    /// The key's quoted text.
    pub key_start: usize,
    pub key_end: usize,
    pub value: Node,
}

impl Node {
    /// The JSON type's name, as errors and `test` say it.
    pub fn type_name(&self) -> &'static str {
        match self.kind {
            Kind::Object(_) => "object",
            Kind::Array(_) => "array",
            Kind::String => "string",
            Kind::Number => "number",
            Kind::Bool => "boolean",
            Kind::Null => "null",
        }
    }
    pub fn member(&self, key: &str) -> Option<&Node> {
        match &self.kind {
            Kind::Object(members) => members.iter().find(|m| m.key == key).map(|m| &m.value),
            _ => None,
        }
    }
    pub fn is_container(&self) -> bool {
        matches!(self.kind, Kind::Object(_) | Kind::Array(_))
    }
}

/// The whole text as one JSON value: `None` for bad syntax, a duplicate key, anything after the value, or more than
/// 64 levels.
pub(crate) fn scan(text: &str) -> Option<Node> {
    let mut s = Scanner { b: text.as_bytes(), text, at: 0 };
    s.ws();
    let node = s.value(0)?;
    s.ws();
    (s.at == s.b.len()).then_some(node)
}

struct Scanner<'a> {
    b: &'a [u8],
    text: &'a str,
    at: usize,
}

impl Scanner<'_> {
    fn ws(&mut self) {
        while matches!(self.b.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> bool {
        let hit = self.b.get(self.at) == Some(&byte);
        self.at += usize::from(hit);
        hit
    }
    fn digits(&mut self) -> usize {
        let from = self.at;
        while self.b.get(self.at).is_some_and(u8::is_ascii_digit) {
            self.at += 1;
        }
        self.at - from
    }
    fn word(&mut self, word: &str) -> Option<()> {
        self.b[self.at..].starts_with(word.as_bytes()).then(|| self.at += word.len())
    }
    fn string(&mut self) -> Option<()> {
        if !self.eat(b'"') {
            return None;
        }
        loop {
            match *self.b.get(self.at)? {
                b'"' => {
                    self.at += 1;
                    return Some(());
                }
                b'\\' => {
                    self.at += 1;
                    match *self.b.get(self.at)? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.at += 1,
                        b'u' if self.b.get(self.at + 1..self.at + 5)?.iter().all(u8::is_ascii_hexdigit) => self.at += 5,
                        _ => return None,
                    }
                }
                0..=0x1f => return None,
                _ => self.at += 1,
            }
        }
    }
    fn number(&mut self) -> Option<()> {
        self.eat(b'-');
        if !self.eat(b'0') && self.digits() == 0 {
            return None;
        }
        if self.eat(b'.') && self.digits() == 0 {
            return None;
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.digits() == 0 {
                return None;
            }
        }
        Some(())
    }
    fn value(&mut self, depth: usize) -> Option<Node> {
        if depth > MAX_DEPTH {
            return None;
        }
        let start = self.at;
        let kind = match *self.b.get(self.at)? {
            b'{' => {
                self.at += 1;
                self.ws();
                let mut members = Vec::new();
                if !self.eat(b'}') {
                    loop {
                        self.ws();
                        let key_start = self.at;
                        self.string()?;
                        let key_end = self.at;
                        let quoted = &self.text[key_start..key_end];
                        // Most keys have no escape: take the text between the quotes (the scanner checked it).
                        let key: String = if quoted.contains('\\') { serde_json::from_str(quoted).ok()? } else { quoted[1..quoted.len() - 1].to_owned() };
                        self.ws();
                        if !self.eat(b':') {
                            return None;
                        }
                        self.ws();
                        let value = self.value(depth + 1)?;
                        members.push(Member { key, key_start, key_end, value });
                        self.ws();
                        if self.eat(b'}') {
                            break;
                        }
                        if !self.eat(b',') {
                            return None;
                        }
                    }
                    let mut seen = HashSet::with_capacity(members.len());
                    if !members.iter().all(|m| seen.insert(m.key.as_str())) {
                        return None;
                    }
                }
                Kind::Object(members)
            }
            b'[' => {
                self.at += 1;
                self.ws();
                let mut items = Vec::new();
                if !self.eat(b']') {
                    loop {
                        self.ws();
                        items.push(self.value(depth + 1)?);
                        self.ws();
                        if self.eat(b']') {
                            break;
                        }
                        if !self.eat(b',') {
                            return None;
                        }
                    }
                }
                Kind::Array(items)
            }
            b'"' => {
                self.string()?;
                Kind::String
            }
            b't' => {
                self.word("true")?;
                Kind::Bool
            }
            b'f' => {
                self.word("false")?;
                Kind::Bool
            }
            b'n' => {
                self.word("null")?;
                Kind::Null
            }
            b'-' | b'0'..=b'9' => {
                self.number()?;
                Kind::Number
            }
            _ => return None,
        };
        Some(Node { start, end: self.at, kind })
    }
}

/// `text` indented two spaces a level for the confirm dialog, every key and value exactly as written (`1.50` stays
/// `1.50`). `None`: not strict JSON.
pub(crate) fn pretty(text: &str) -> Option<String> {
    fn put(text: &str, node: &Node, depth: usize, out: &mut String) {
        let line = |out: &mut String, depth: usize| {
            out.push('\n');
            out.push_str(&"  ".repeat(depth));
        };
        let (open, close, entries): (char, char, Vec<(Option<&str>, &Node)>) = match &node.kind {
            Kind::Object(m) if !m.is_empty() => ('{', '}', m.iter().map(|m| (Some(&text[m.key_start..m.key_end]), &m.value)).collect()),
            Kind::Array(items) if !items.is_empty() => ('[', ']', items.iter().map(|i| (None, i)).collect()),
            Kind::Object(_) => return out.push_str("{}"),
            Kind::Array(_) => return out.push_str("[]"),
            _ => return out.push_str(&text[node.start..node.end]),
        };
        out.push(open);
        for (i, (key, value)) in entries.into_iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            line(out, depth + 1);
            if let Some(key) = key {
                out.push_str(key);
                out.push_str(": ");
            }
            put(text, value, depth + 1, out);
        }
        line(out, depth);
        out.push(close);
    }
    let root = scan(text)?;
    let mut out = String::with_capacity(text.len() * 2);
    put(text, &root, 0, &mut out);
    Some(out)
}

/// `text` with `start..end` replaced by `new`.
pub(crate) fn splice(text: &str, start: usize, end: usize, new: &str) -> String {
    let mut out = String::with_capacity(text.len() - (end - start) + new.len());
    out.push_str(&text[..start]);
    out.push_str(new);
    out.push_str(&text[end..]);
    out
}

/// `node`'s span replaced by `value`'s JSON (a `set` of a scalar).
pub(crate) fn replace(text: &str, node: &Node, value: &Value) -> String {
    splice(text, node.start, node.end, &value.to_string())
}

/// `text` with `"key": value` added as the last member of the object `obj` (a node of `text`), in the object's own
/// layout.
pub(crate) fn insert_member(text: &str, obj: &Node, key: &str, value: &Value) -> String {
    let Kind::Object(members) = &obj.kind else { unreachable!("insert_member on an object") };
    let spans: Vec<(usize, usize)> = members.iter().map(|m| (m.key_start, m.value.end)).collect();
    // The colon as the last member writes it (`": "`, `":"`, `" : "`).
    let colon = members.last().map_or(":", |m| &text[m.key_end..m.value.start]);
    insert(text, obj, &spans, colon.ends_with(' '), |indent| format!("{}{colon}{}", Value::from(key), layout(text, obj, value, indent)))
}

/// `text` with `value` added as the last item of the list `arr`, in the list's own layout.
pub(crate) fn insert_item(text: &str, arr: &Node, value: &Value) -> String {
    let Kind::Array(items) = &arr.kind else { unreachable!("insert_item on a list") };
    let spans: Vec<(usize, usize)> = items.iter().map(|i| (i.start, i.end)).collect();
    insert(text, arr, &spans, false, |indent| layout(text, arr, value, indent))
}

/// The container's entries are `spans`; the new one goes after the last, behind a copy of the separator before it.
/// `spaced`: the text puts a space after its colons (a one-entry container has no separator to copy).
fn insert(text: &str, node: &Node, spans: &[(usize, usize)], spaced: bool, entry: impl Fn(Option<&str>) -> String) -> String {
    let open = node.start + 1;
    let Some(&(last_start, last_end)) = spans.last() else {
        // Empty `{}` / `[]`: compact, right after the bracket.
        return splice(text, open, open, &entry(None));
    };
    let separator = match spans.len() {
        1 => {
            let gap = &text[open..last_start];
            if gap.contains('\n') {
                format!(",{gap}")
            } else if gap.is_empty() && !spaced {
                ",".to_owned()
            } else {
                ", ".to_owned()
            }
        }
        n => text[spans[n - 2].1..last_start].to_owned(),
    };
    // On several lines: the entry's indent is what follows the separator's last newline.
    let indent = separator.rfind('\n').map(|at| &separator[at + 1..]);
    let new = format!("{separator}{}", entry(indent));
    splice(text, last_end, last_end, &new)
}

/// A new value's text: scalars and empty containers as JSON; a filled object or list compact when its container sits
/// on one line, else pretty with the text's own indent unit and newline, indented to where it goes.
fn layout(text: &str, container: &Node, value: &Value, indent: Option<&str>) -> String {
    let filled = matches!(value, Value::Object(m) if !m.is_empty()) || matches!(value, Value::Array(a) if !a.is_empty());
    let Some(indent) = indent.filter(|_| filled) else { return value.to_string() };
    let inside = &text[container.start..container.end];
    let newline = if inside.contains("\r\n") { "\r\n" } else { "\n" };
    // The closing bracket's indent: what follows the last newline before it.
    let close = inside[..inside.len() - 1].rfind('\n').map_or("", |at| &inside[at + 1..inside.len() - 1]);
    let unit = indent.strip_prefix(close).filter(|u| !u.is_empty() && u.chars().all(|c| c == ' ' || c == '\t')).unwrap_or("  ");
    let mut out = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(unit.as_bytes()));
    value.serialize(&mut ser).expect("a JSON value always serializes");
    String::from_utf8(out).expect("JSON is UTF-8").replace('\n', &format!("{newline}{indent}"))
}
