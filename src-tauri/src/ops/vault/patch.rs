//! `vault_patch`: add or change single fields inside existing KV v2 secrets without replacing them. Penguin reads each
//! secret, edits the raw JSON text in place (`text`), checks that nothing was removed (`kept`) and that the result is
//! exactly the planned change (`verify`), and writes with check-and-set on the version it read. Nothing can be removed:
//! the ops are `add`, `set` (one scalar), `append` (end of a list) and `test`. Secret values come from `sources`
//! (generated here, or copied from another Vault field) and never pass through the AI: results and errors carry paths,
//! shapes and versions only. `plan` reads and merges (no write); `apply` rereads and writes.
use std::collections::BTreeSet;
use std::fmt::Write as _;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use zeroize::Zeroizing;

use super::{check_data, check_mount, mounts, read_raw, write_raw, Step, Target, SYSTEM};
use crate::ai_bridge::{clean_text, BridgeError};
use crate::ops::http::{self, path_segments};

mod text;
pub mod ui;
use text::{Kind, Node};

#[cfg(test)]
#[path = "patch_tests.rs"]
mod tests;

const MAX_TARGETS: usize = 2;
const MAX_OPS: usize = 32;
const MAX_SOURCES: usize = 4;
const MAX_STEPS: usize = 32;
const MAX_KEY_BYTES: usize = 256;
const MAX_PATH_BYTES: usize = 512;
const MAX_LITERAL_BYTES: usize = 16 * 1024;
const MAX_LITERAL_DEPTH: usize = 16;
/// What one confirm-dialog value shows at most (`Readable::cleaned`): a value longer is never written from a literal
/// or a copy, so the owner never approves text that differs from what is written.
const POPUP_CHARS: usize = 64 * 1024;
/// Marks JSON held as text when two trees are compared (`opened`): a real key never starts with NUL (paths refuse it).
const LAYER: &str = "\u{0}json-text";

// --- arguments -----------------------------------------------------------------------------------

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PatchArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    #[serde(default)]
    pub sources: Vec<SourceArgs>,
    pub targets: Vec<TargetArgs>,
}

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SourceArgs {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generate: Option<Generate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_from: Option<CopyFrom>,
}

#[derive(Deserialize, Serialize, Debug, Clone, Default)]
#[serde(deny_unknown_fields)]
pub struct Generate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<Encoding>,
}

#[derive(Deserialize, Serialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    #[default]
    Hex,
    Base64,
    Base64url,
}

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct CopyFrom {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount: Option<String>,
    pub path: String,
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
}

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TargetArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<u64>,
    pub ops: Vec<OpArgs>,
}

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct OpArgs {
    pub op: OpKind,
    pub path: String,
    /// `null` reads as absent, so a null value is refused as "neither value nor source".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_parents: Option<bool>,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub want: Option<JsonType>,
}

#[derive(Deserialize, Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OpKind {
    Add,
    Set,
    Append,
    Test,
}

#[derive(Deserialize, Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum JsonType {
    Object,
    Array,
    String,
    Number,
    Boolean,
}

impl JsonType {
    fn name(self) -> &'static str {
        match self {
            JsonType::Object => "object",
            JsonType::Array => "array",
            JsonType::String => "string",
            JsonType::Number => "number",
            JsonType::Boolean => "boolean",
        }
    }
}

// --- field paths ---------------------------------------------------------------------------------

/// `A.b.c[0]`, with `["a.b"]` for a key holding dots or brackets (a JSON string). A superset of `steps()`.
pub(crate) fn parse_path(path: &str) -> Result<Vec<Step>, BridgeError> {
    let bad = || BridgeError::invalid(format!("field path {path:?} is not like A.b.c[0] (a key with dots as [\"a.b\"]), at most 32 steps and 512 bytes"));
    if path.is_empty() || path.len() > MAX_PATH_BYTES || clean_text(path, MAX_PATH_BYTES, false) != path {
        return Err(bad());
    }
    let b = path.as_bytes();
    let (mut steps, mut i, mut need_name) = (Vec::new(), 0, true);
    while i < b.len() {
        match b[i] {
            b'[' => {
                // After a dot comes a name.
                if need_name && !steps.is_empty() {
                    return Err(bad());
                }
                i += 1;
                if b.get(i) == Some(&b'"') {
                    let end = quoted_end(b, i).ok_or_else(bad)?;
                    let key: String = serde_json::from_str(&path[i..end]).map_err(|_| bad())?;
                    steps.push(Step::Name(key));
                    i = end;
                } else {
                    let from = i;
                    while b.get(i).is_some_and(u8::is_ascii_digit) {
                        i += 1;
                    }
                    let digits = &path[from..i];
                    if steps.is_empty() || digits.is_empty() || (digits.len() > 1 && digits.starts_with('0')) {
                        return Err(bad());
                    }
                    steps.push(Step::Index(digits.parse().map_err(|_| bad())?));
                }
                if b.get(i) != Some(&b']') {
                    return Err(bad());
                }
                i += 1;
                need_name = false;
            }
            b'.' if !need_name => {
                need_name = true;
                i += 1;
            }
            b'.' | b']' => return Err(bad()),
            _ if need_name => {
                let from = i;
                while i < b.len() && !matches!(b[i], b'.' | b'[' | b']') {
                    i += 1;
                }
                steps.push(Step::Name(path[from..i].to_owned()));
                need_name = false;
            }
            _ => return Err(bad()),
        }
    }
    let key_ok = |s: &Step| match s {
        Step::Name(k) => !k.is_empty() && k.len() <= MAX_KEY_BYTES && clean_text(k, MAX_KEY_BYTES, false) == *k,
        Step::Index(_) => true,
    };
    if need_name || steps.len() > MAX_STEPS || !steps.iter().all(key_ok) {
        return Err(bad());
    }
    Ok(steps)
}

/// Where the JSON string starting at `b[from]` (a quote) ends: the index after its closing quote.
fn quoted_end(b: &[u8], from: usize) -> Option<usize> {
    let mut i = from + 1;
    loop {
        match *b.get(i)? {
            b'\\' => i += 2,
            b'"' => return Some(i + 1),
            _ => i += 1,
        }
    }
}

/// The path as `parse_path` reads it back.
pub(crate) fn show(steps: &[Step]) -> String {
    let mut out = String::new();
    for step in steps {
        match step {
            Step::Name(k) if !k.is_empty() && !k.contains(['.', '[', ']']) => {
                if !out.is_empty() {
                    out.push('.');
                }
                out.push_str(k);
            }
            Step::Name(k) => {
                let _ = write!(out, "[{}]", Value::from(k.as_str()));
            }
            Step::Index(n) => {
                let _ = write!(out, "[{n}]");
            }
        }
    }
    out
}

// --- errors (fixed words, never a value) ------------------------------------------------------------

fn with(mut error: BridgeError, details: Value) -> BridgeError {
    error.details = Some(Box::new(details));
    error
}

fn field_not_found(reached: &[Step], kind: &str) -> BridgeError {
    let at = show(reached);
    with(
        BridgeError::new("FIELD_NOT_FOUND", format!("路径没走通：{} 之后的那一步不存在", if at.is_empty() { "secret 顶层" } else { &at }), format!("the path stops after {:?}: the next step does not exist", at), false),
        json!({ "reached": at, "type": kind }),
    )
}

fn field_exists(path: &str) -> BridgeError {
    BridgeError::new("FIELD_EXISTS", format!("{path} 已经存在，add 只新增；要改值请用 set"), format!("{path} already exists; add only creates (use set to change a value)"), false)
}

fn type_mismatch(path: &str, expected: &str, actual: &str) -> BridgeError {
    with(
        BridgeError::new("TYPE_MISMATCH", format!("{path} 的类型不对：需要 {expected}，实际是 {actual}"), format!("{path} has the wrong type: expected {expected}, found {actual}"), false),
        json!({ "path": path, "expected": expected, "actual": actual }),
    )
}

fn json_text_set(path: &str) -> BridgeError {
    with(
        BridgeError::new("TYPE_MISMATCH", format!("{path} 是一段 JSON 文本，请改里面的具体字段"), format!("{path} holds JSON as text: set a field inside it, not the whole text"), false),
        json!({ "path": path, "expected": "string, number or boolean", "actual": "JSON text" }),
    )
}

fn conflict(mount: &str, path: &str, base: u64) -> BridgeError {
    BridgeError::new(
        "CONFLICT",
        format!("{mount}/{path} 在第 {base} 版之后被改过（或被删除），什么都没写。请重新调用，Penguin 会基于最新版本重新确认"),
        format!("{mount}/{path} changed (or was deleted) after version {base}; nothing was written. Call again: Penguin bases the change on the latest version and asks again"),
        false,
    )
}

fn not_a_value() -> BridgeError {
    BridgeError::failed("that field is not a single value (text, number or true/false) that Penguin can copy")
}

fn broken() -> BridgeError {
    BridgeError::internal("the edited secret did not come out as planned; nothing was written")
}

fn too_large() -> BridgeError {
    BridgeError::new("TOO_LARGE", "改完后的 secret 超过 2000 个字段或 1 MiB，没有写入", "the secret would exceed 2000 fields or 1 MiB; nothing was written", false)
}

// --- arguments checked (no request yet) ------------------------------------------------------------

struct Op {
    kind: OpKind,
    steps: Vec<Step>,
    literal: Option<Value>,
    /// Index into the sources.
    source: Option<usize>,
    create_parents: bool,
    want: Option<JsonType>,
}

struct CheckedTarget {
    mount: String,
    path: String,
    expected: Option<u64>,
    ops: Vec<Op>,
}

struct Copy {
    mount: String,
    path: String,
    field: Vec<Step>,
    version: Option<u64>,
}

struct Checked {
    targets: Vec<CheckedTarget>,
    /// Per source: what to copy (`None`: generated).
    copies: Vec<Option<Copy>>,
}

fn depth(v: &Value) -> usize {
    match v {
        Value::Object(m) => 1 + m.values().map(depth).max().unwrap_or(0),
        Value::Array(a) => 1 + a.iter().map(depth).max().unwrap_or(0),
        _ => 0,
    }
}

/// The text the confirm dialog shows for a value: a text as itself, anything else as pretty JSON.
pub(crate) fn popup_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    }
}

/// The dialog shows `v` exactly: no hidden character, not cut.
pub(crate) fn shows_exactly(v: &Value) -> bool {
    let text = popup_text(v);
    clean_text(&text, POPUP_CHARS, true) == text
}

fn check_args(args: &PatchArgs) -> Result<Checked, BridgeError> {
    crate::ops::check_place(&args.site, &args.env)?;
    let mount = check_mount(&args.mount)?;
    if args.targets.is_empty() || args.targets.len() > MAX_TARGETS {
        return Err(BridgeError::invalid("targets: 1 or 2 secrets"));
    }
    if args.sources.len() > MAX_SOURCES {
        return Err(BridgeError::invalid("sources: at most 4"));
    }
    let id_ok = |id: &str| (1..=32).contains(&id.len()) && id.starts_with(|c: char| c.is_ascii_lowercase()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    let mut copies = Vec::new();
    for (i, s) in args.sources.iter().enumerate() {
        if !id_ok(&s.id) || args.sources[..i].iter().any(|o| o.id == s.id) {
            return Err(BridgeError::invalid(format!("source id {:?} must be unique and like ccms_key", s.id)));
        }
        copies.push(match (&s.generate, &s.copy_from) {
            (Some(g), None) => {
                if !(16..=64).contains(&g.bytes.unwrap_or(32)) {
                    return Err(BridgeError::invalid("generate.bytes: 16 to 64"));
                }
                None
            }
            (None, Some(c)) => Some(Copy {
                mount: check_mount(c.mount.as_deref().unwrap_or(&mount))?,
                path: path_segments("copyFrom.path", &c.path, false)?.join("/"),
                field: parse_path(&c.field)?,
                version: match c.version {
                    Some(0) => return Err(BridgeError::invalid("copyFrom.version starts at 1")),
                    v => v,
                },
            }),
            _ => return Err(BridgeError::invalid(format!("source {}: exactly one of generate or copyFrom", s.id))),
        });
    }
    let mut targets = Vec::new();
    let mut used = vec![false; args.sources.len()];
    let total: usize = args.targets.iter().map(|t| t.ops.len()).sum();
    if total > MAX_OPS {
        return Err(BridgeError::invalid("at most 32 ops in all"));
    }
    for t in &args.targets {
        let place = (check_mount(t.mount.as_deref().unwrap_or(&mount))?, path_segments("path", &t.path, false)?.join("/"));
        if targets.iter().any(|o: &CheckedTarget| (&o.mount, &o.path) == (&place.0, &place.1)) {
            return Err(BridgeError::invalid("the two targets are the same secret"));
        }
        if t.ops.is_empty() {
            return Err(BridgeError::invalid("each target needs 1 to 32 ops"));
        }
        if t.expected_version == Some(0) {
            return Err(BridgeError::invalid("expectedVersion starts at 1"));
        }
        let mut ops: Vec<Op> = Vec::new();
        for o in &t.ops {
            let steps = parse_path(&o.path)?;
            let writes = o.op != OpKind::Test;
            let p = &o.path;
            if writes != (o.value.is_some() ^ o.source.is_some()) || (!writes && (o.value.is_some() || o.source.is_some())) {
                return Err(BridgeError::invalid(format!("{p}: add, set and append take exactly one of value or source (not null); test takes neither")));
            }
            if o.create_parents.is_some() && !matches!(o.op, OpKind::Add | OpKind::Append) {
                return Err(BridgeError::invalid(format!("{p}: createParents is for add and append only")));
            }
            if o.want.is_some() && writes {
                return Err(BridgeError::invalid(format!("{p}: type is for test only")));
            }
            if matches!(o.op, OpKind::Add | OpKind::Set) && matches!(steps.last(), Some(Step::Index(_))) {
                return Err(BridgeError::invalid(format!("{p}: add and set name a key; a list item cannot be replaced (append adds to a list)")));
            }
            if let Some(v) = &o.value {
                if depth(v) > MAX_LITERAL_DEPTH || v.to_string().len() > MAX_LITERAL_BYTES {
                    return Err(with(BridgeError::invalid(format!("{p}: a value nests at most 16 levels and is at most 16 KiB")), json!({ "code": "TOO_LARGE" })));
                }
                if !shows_exactly(v) {
                    return Err(BridgeError::invalid(format!("{p}: the value has hidden characters or is over 64K characters, so the confirmation could not show it exactly")));
                }
            }
            let source = match &o.source {
                Some(id) => {
                    let at = args.sources.iter().position(|s| s.id == *id).ok_or_else(|| BridgeError::invalid(format!("{p}: source {id:?} is not in sources")))?;
                    used[at] = true;
                    Some(at)
                }
                None => None,
            };
            if writes {
                for other in ops.iter().filter(|x| x.kind != OpKind::Test) {
                    let same = other.steps == steps && !(other.kind == OpKind::Append && o.op == OpKind::Append);
                    let under_set = other.kind == OpKind::Set && steps.starts_with(&other.steps);
                    let set_over = o.op == OpKind::Set && other.steps.starts_with(&steps);
                    if same || under_set || set_over {
                        return Err(BridgeError::invalid(format!("{p}: two ops write the same place")));
                    }
                }
            }
            ops.push(Op { kind: o.op, steps, literal: o.value.clone(), source, create_parents: o.create_parents.unwrap_or(false), want: o.want });
        }
        targets.push(CheckedTarget { mount: place.0, path: place.1, expected: t.expected_version, ops });
    }
    if let Some(unused) = used.iter().position(|u| !u) {
        return Err(BridgeError::invalid(format!("source {:?} is not used by any op", args.sources[unused].id)));
    }
    Ok(Checked { targets, copies })
}

// --- sources ---------------------------------------------------------------------------------------

/// A source's value, made or read once and used by every op that names it.
pub(crate) struct Material {
    pub id: String,
    pub value: Value,
    /// `generated:<id>` or `copied:<id>@v<N>`.
    pub origin: String,
    /// Shown (with its length) in results: Penguin made it. A copied value gives its type only.
    pub generated: bool,
}

fn generate(bytes: usize, encoding: Encoding) -> Result<Zeroizing<String>, BridgeError> {
    use ring::rand::SecureRandom;
    let mut raw = Zeroizing::new(vec![0u8; bytes]);
    ring::rand::SystemRandom::new().fill(&mut raw).map_err(|_| BridgeError::internal("the random generator failed; nothing was asked or written"))?;
    let mut out = Zeroizing::new(String::with_capacity(bytes * 2));
    match encoding {
        Encoding::Hex => raw.iter().for_each(|b| {
            let _ = write!(out, "{b:02x}");
        }),
        Encoding::Base64 => base64::engine::general_purpose::STANDARD.encode_string(&*raw, &mut out),
        Encoding::Base64url => base64::engine::general_purpose::URL_SAFE_NO_PAD.encode_string(&*raw, &mut out),
    }
    Ok(out)
}

/// JSON held as text: the parsed object or list. Lenient on purpose (a repeated key or deep nesting still counts), so
/// such a field is never replaced whole by `set` or passed by `kept` as a plain string; whether Penguin can edit inside
/// it is the strict scanner's call (`edit`).
fn json_text(s: &str) -> Option<Value> {
    if !s.trim_start().starts_with(['{', '[']) {
        return None;
    }
    serde_json::from_str(s).ok().filter(|v: &Value| v.is_object() || v.is_array())
}

/// The exact text at `steps` in raw JSON, walked as `value_at` walks it: a number's spelling as stored (`1.50`, `1e3`).
fn raw_at(doc: &str, steps: &[Step], layered: bool) -> Option<String> {
    let root = text::scan(doc)?;
    let mut node = &root;
    for (i, step) in steps.iter().enumerate() {
        if matches!(node.kind, Kind::String) {
            let inner: Zeroizing<String> = Zeroizing::new(serde_json::from_str(&doc[node.start..node.end]).ok()?);
            return if layered { None } else { raw_at(&inner, &steps[i..], true) };
        }
        node = match (&node.kind, step) {
            (Kind::Object(_), Step::Name(k)) => node.member(k)?,
            (Kind::Array(items), Step::Index(n)) => items.get(*n)?,
            _ => return None,
        };
    }
    Some(doc[node.start..node.end].to_owned())
}

/// The value at `steps` in a secret, stepping into JSON held as text once at most.
fn value_at(v: &Value, steps: &[Step], layered: bool) -> Option<Value> {
    let Some((step, rest)) = steps.split_first() else { return Some(v.clone()) };
    if let Value::String(s) = v {
        return if layered { None } else { value_at(&json_text(s)?, steps, true) };
    }
    let next = match step {
        Step::Name(k) => v.as_object()?.get(k)?,
        Step::Index(n) => v.as_array()?.get(*n)?,
    };
    value_at(next, rest, layered)
}

// --- the merge (pure: text in, text out) -----------------------------------------------------------

/// One change in a target, for the result (paths, shapes, origins) and the dialog (`before` / `after`, never returned).
pub(crate) struct Change {
    pub op: &'static str,
    pub steps: Vec<Step>,
    pub path: String,
    pub shape: Value,
    /// `literal`, `parent`, `generated:<id>` or `copied:<id>@v<N>`.
    pub from: String,
    /// The source id behind the value.
    pub source: Option<String>,
    /// A source value already there: nothing written.
    pub skipped: bool,
    pub after: Option<Value>,
}

pub(crate) struct Merged {
    pub proposed: Zeroizing<String>,
    pub changes: Vec<Change>,
    /// Fields holding JSON as text that an op stepped into.
    pub stored_as_text: BTreeSet<String>,
    /// Something is written (a literal `set` always is, even when equal).
    pub writes: bool,
}

/// The value an op writes, and where it came from.
struct Given<'a> {
    value: &'a Value,
    from: &'a str,
    source: Option<&'a Material>,
}

impl Given<'_> {
    fn shape(&self, value: &Value) -> Value {
        let ai = self.source.is_none();
        let shown = ai || self.source.is_some_and(|m| m.generated);
        match value {
            Value::Object(m) if ai => json!({ "type": "object", "keys": m.keys().collect::<Vec<_>>() }),
            Value::Object(_) => json!({ "type": "object" }),
            Value::Array(a) => json!({ "type": "array", "items": a.len() }),
            Value::String(s) if shown => json!({ "type": "string", "length": s.chars().count() }),
            Value::String(_) => json!({ "type": "string" }),
            Value::Number(_) => json!({ "type": "number" }),
            Value::Bool(_) => json!({ "type": "boolean" }),
            Value::Null => json!({ "type": "null" }),
        }
    }
    fn change(&self, op: &'static str, steps: Vec<Step>, skipped: bool) -> Change {
        Change {
            op,
            path: show(&steps),
            steps,
            shape: self.shape(self.value),
            from: self.from.to_owned(),
            source: self.source.map(|m| m.id.clone()),
            skipped,
            after: Some(self.value.clone()),
        }
    }
}

fn parent_change(steps: Vec<Step>, created: &Value) -> Change {
    let (shape, after) = match created {
        Value::Object(m) => (json!({ "type": "object", "keys": m.keys().collect::<Vec<_>>() }), json!({})),
        _ => (json!({ "type": "array", "items": 1 }), json!([])),
    };
    Change { op: "add", path: show(&steps), steps, shape, from: "parent".into(), source: None, skipped: false, after: Some(after) }
}

fn json_type(v: &Value) -> &'static str {
    match v {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Null => "null",
    }
}

/// Applies `ops` to the secret's raw `data.data`, keeping every untouched byte, then checks the result.
fn merge(snapshot: &str, ops: &[Op], sources: &[Material]) -> Result<Merged, BridgeError> {
    let mut doc = Zeroizing::new(snapshot.to_owned());
    let mut out = Merged { proposed: Zeroizing::new(String::new()), changes: Vec::new(), stored_as_text: BTreeSet::new(), writes: false };
    for op in ops {
        let source = op.source.map(|i| &sources[i]);
        let literal = op.literal.as_ref();
        let given = source.map(|m| Given { value: &m.value, from: &m.origin, source: Some(m) }).or_else(|| literal.map(|v| Given { value: v, from: "literal", source: None }));
        if let Some(next) = edit(&doc, op, given.as_ref(), 0, false, &mut out)? {
            doc = Zeroizing::new(next);
        }
    }
    out.writes = out.changes.iter().any(|c| !c.skipped);
    verify(snapshot, &doc, &out.changes)?;
    out.proposed = doc;
    Ok(out)
}

/// `op` applied to `doc` from step `at` on. `layered`: `doc` is JSON held as text in a field (one layer at most).
/// `None`: nothing changed.
fn edit(doc: &str, op: &Op, given: Option<&Given>, at: usize, layered: bool, out: &mut Merged) -> Result<Option<String>, BridgeError> {
    let root = text::scan(doc).ok_or_else(|| if layered { broken() } else { http::bad_response(SYSTEM, "the secret is not strict JSON") })?;
    let steps = &op.steps;
    let last = steps.len() - 1;
    let mut node = &root;
    let mut i = at;
    loop {
        if matches!(node.kind, Kind::String) {
            // Steps are left and this is text: it must hold a JSON object or list.
            let here = show(&steps[..i]);
            if layered {
                return Err(type_mismatch(&here, "object or array", "nested JSON text"));
            }
            let inner: String = serde_json::from_str(&doc[node.start..node.end]).map_err(|_| broken())?;
            let inner = Zeroizing::new(inner);
            if !text::scan(&inner).is_some_and(|n| n.is_container()) {
                return Err(type_mismatch(&here, "object or array", "string"));
            }
            out.stored_as_text.insert(here);
            let Some(edited) = edit(&inner, op, given, i, true, out)? else { return Ok(None) };
            let quoted = Zeroizing::new(Value::String(edited).to_string());
            return Ok(Some(text::splice(doc, node.start, node.end, &quoted)));
        }
        if i == last {
            break;
        }
        node = match (&node.kind, &steps[i]) {
            (Kind::Object(_), Step::Name(k)) => match node.member(k) {
                Some(child) => child,
                None if op.create_parents && steps[i..].iter().all(|s| matches!(s, Step::Name(_))) => return create(doc, node, i, op, given, out).map(Some),
                None => return Err(field_not_found(&steps[..i], "object")),
            },
            (Kind::Array(items), Step::Index(n)) => items.get(*n).ok_or_else(|| field_not_found(&steps[..i], "array"))?,
            (_, step) => return Err(type_mismatch(&show(&steps[..i]), if matches!(step, Step::Name(_)) { "object" } else { "array" }, node.type_name())),
        };
        i += 1;
    }
    // `node` holds the last step.
    let parent_path = &steps[..last];
    let child = match (&node.kind, &steps[last]) {
        (Kind::Object(_), Step::Name(k)) => node.member(k),
        (Kind::Array(items), Step::Index(n)) => items.get(*n),
        (_, step) => return Err(type_mismatch(&show(parent_path), if matches!(step, Step::Name(_)) { "object" } else { "array" }, node.type_name())),
    };
    let path = show(steps);
    let value_of = |n: &Node| serde_json::from_str::<Value>(&doc[n.start..n.end]).map_err(|_| broken());
    match op.kind {
        OpKind::Test => {
            let found = child.ok_or_else(|| field_not_found(parent_path, node.type_name()))?;
            match op.want {
                Some(want) if want.name() != found.type_name() => Err(type_mismatch(&path, want.name(), found.type_name())),
                _ => Ok(None),
            }
        }
        OpKind::Add => {
            let given = given.expect("checked: add has a value");
            if child.is_some() {
                return Err(field_exists(&path));
            }
            let Step::Name(key) = &steps[last] else { unreachable!("checked: add names a key") };
            out.changes.push(given.change("add", steps.clone(), false));
            Ok(Some(text::insert_member(doc, node, key, given.value)))
        }
        OpKind::Set => {
            let given = given.expect("checked: set has a value");
            let found = child.ok_or_else(|| field_not_found(parent_path, node.type_name()))?;
            let before = value_of(found)?;
            let kind = match &before {
                Value::String(s) if json_text(s).is_some() => return Err(json_text_set(&path)),
                Value::String(_) | Value::Number(_) | Value::Bool(_) => json_type(&before),
                other => return Err(type_mismatch(&path, "string, number or boolean", json_type(other))),
            };
            if json_type(given.value) != kind {
                return Err(type_mismatch(&path, kind, json_type(given.value)));
            }
            // Only a source's value is skipped when equal: a literal is always written, so the AI learns nothing of
            // whether its guess matched.
            if given.source.is_some() && *given.value == before {
                out.changes.push(given.change("set", steps.clone(), true));
                return Ok(None);
            }
            out.changes.push(given.change("set", steps.clone(), false));
            Ok(Some(text::replace(doc, found, given.value)))
        }
        OpKind::Append => {
            let given = given.expect("checked: append has a value");
            let Some(list) = child else {
                if op.create_parents && matches!(node.kind, Kind::Object(_)) {
                    return create(doc, node, last, op, Some(given), out).map(Some);
                }
                return Err(field_not_found(parent_path, node.type_name()));
            };
            let Kind::Array(items) = &list.kind else { return Err(type_mismatch(&path, "array", list.type_name())) };
            if given.source.is_some() {
                // Skip-same: a source value already in the list is not added again (a repeated repair is a no-op).
                let current: Vec<Value> = serde_json::from_str(&doc[list.start..list.end]).map_err(|_| broken())?;
                if let Some(k) = current.iter().position(|v| v == given.value) {
                    let mut at = steps.clone();
                    at.push(Step::Index(k));
                    out.changes.push(given.change("append", at, true));
                    return Ok(None);
                }
            }
            let mut at = steps.clone();
            at.push(Step::Index(items.len()));
            out.changes.push(given.change("append", at, false));
            Ok(Some(text::insert_item(doc, list, given.value)))
        }
    }
}

/// `createParents`: the object `parent` lacks `op.steps[from]`; that key goes in with the missing objects (and, for
/// append, the list) inside it, in one insert.
fn create(doc: &str, parent: &Node, from: usize, op: &Op, given: Option<&Given>, out: &mut Merged) -> Result<String, BridgeError> {
    let given = given.expect("checked: add and append have a value");
    let steps = &op.steps;
    let names: Vec<&str> = steps[from..].iter().map(|s| if let Step::Name(k) = s { k.as_str() } else { unreachable!("checked: names only") }).collect();
    let mut value = if op.kind == OpKind::Append { json!([given.value]) } else { given.value.clone() };
    for name in names[1..].iter().rev() {
        value = json!({ *name: value });
    }
    let mut created = Vec::new();
    let mut at = &value;
    for k in from..steps.len() {
        let is_list = op.kind == OpKind::Append && k == steps.len() - 1;
        if k + 1 < steps.len() || is_list {
            created.push(parent_change(steps[..=k].to_vec(), at));
        }
        if let Some(Step::Name(next)) = steps.get(k + 1) {
            at = &at[next.as_str()];
        }
    }
    out.changes.extend(created);
    if op.kind == OpKind::Append {
        let mut item = steps.clone();
        item.push(Step::Index(0));
        out.changes.push(given.change("append", item, false));
    } else {
        out.changes.push(given.change("add", steps.clone(), false));
    }
    Ok(text::insert_member(doc, parent, names[0], &value))
}

// --- checks on the result ----------------------------------------------------------------------------

/// Nothing in `before` is gone from `after`: every key is still there, every list keeps its items as a prefix, every
/// leaf is equal except the `set` leaves. JSON held as text is compared inside, and is never itself a `set` leaf.
pub(crate) fn kept(before: &Value, after: &Value, at: &mut Vec<Step>, sets: &[&[Step]]) -> bool {
    match (before, after) {
        (Value::Object(b), Value::Object(a)) => b.iter().all(|(k, bv)| {
            a.get(k).is_some_and(|av| {
                at.push(Step::Name(k.clone()));
                let ok = kept(bv, av, at, sets);
                at.pop();
                ok
            })
        }),
        (Value::Array(b), Value::Array(a)) => {
            a.len() >= b.len()
                && b.iter().zip(a).enumerate().all(|(i, (bv, av))| {
                    at.push(Step::Index(i));
                    let ok = kept(bv, av, at, sets);
                    at.pop();
                    ok
                })
        }
        (b, a) => match b.as_str().and_then(json_text) {
            Some(bj) => a.as_str().and_then(json_text).is_some_and(|aj| kept(&bj, &aj, at, sets)),
            None => b == a || (json_type(b) == json_type(a) && !b.is_object() && !b.is_array() && sets.contains(&at.as_slice())),
        },
    }
}

/// JSON held as text replaced by `{LAYER: <parsed>}`, so two trees compare by content without losing which fields
/// are text.
fn opened(v: Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(m.into_iter().map(|(k, v)| (k, opened(v))).collect()),
        Value::Array(a) => Value::Array(a.into_iter().map(opened).collect()),
        Value::String(s) => match json_text(&s) {
            Some(inner) => json!({ LAYER: opened(inner) }),
            None => Value::String(s),
        },
        other => other,
    }
}

/// `change` applied to an `opened` tree. `None`: it does not fit (the editor went wrong).
fn apply_change(tree: &mut Value, change: &Change) -> Option<()> {
    let (last, path) = change.steps.split_last()?;
    let mut at = tree;
    for step in path {
        at = step_into(at, step)?;
    }
    let at = unlayer(at);
    let after = opened(change.after.clone()?);
    match (last, change.op) {
        (Step::Name(k), "add") => at.as_object_mut()?.insert(k.clone(), after).is_none().then_some(()),
        (Step::Name(k), "set") => {
            *at.as_object_mut()?.get_mut(k)? = after;
            Some(())
        }
        (Step::Index(n), "append") => {
            let list = at.as_array_mut()?;
            (list.len() == *n).then(|| list.push(after))
        }
        _ => None,
    }
}

fn unlayer(v: &mut Value) -> &mut Value {
    if v.as_object().is_some_and(|m| m.len() == 1 && m.contains_key(LAYER)) {
        return v.get_mut(LAYER).expect("checked");
    }
    v
}

fn step_into<'a>(v: &'a mut Value, step: &Step) -> Option<&'a mut Value> {
    let v = unlayer(v);
    match step {
        Step::Name(k) => v.as_object_mut()?.get_mut(k),
        Step::Index(n) => v.as_array_mut()?.get_mut(*n),
    }
}

/// The proposed text parses, keeps everything (`kept`) and equals the snapshot with exactly `changes` applied.
pub(crate) fn verify(snapshot: &str, proposed: &str, changes: &[Change]) -> Result<(), BridgeError> {
    let before: Value = serde_json::from_str(snapshot).map_err(|_| http::bad_response(SYSTEM, "the secret is not JSON"))?;
    let after: Value = serde_json::from_str(proposed).map_err(|_| broken())?;
    let sets: Vec<&[Step]> = changes.iter().filter(|c| c.op == "set" && !c.skipped).map(|c| c.steps.as_slice()).collect();
    if !kept(&before, &after, &mut Vec::new(), &sets) {
        return Err(broken());
    }
    let mut expected = opened(before);
    for change in changes.iter().filter(|c| !c.skipped) {
        apply_change(&mut expected, change).ok_or_else(broken)?;
    }
    if opened(after) != expected {
        return Err(broken());
    }
    Ok(())
}

// --- plan ------------------------------------------------------------------------------------------

/// One secret's planned change.
pub(crate) struct TargetPlan {
    pub mount: String,
    pub path: String,
    pub base_version: u64,
    /// The latest version has a deletion time set while its data is live (a scheduled deletion).
    pub scheduled_deletion: bool,
    /// `data.data` as Vault returned it, and the text Penguin would send.
    pub snapshot: Zeroizing<String>,
    pub merged: Merged,
}

/// What `plan` read and would write; `apply` writes it. Holds values: never serialized, never returned to the AI.
pub struct Plan {
    pub(crate) args: PatchArgs,
    pub(crate) sources: Vec<Material>,
    pub(crate) targets: Vec<TargetPlan>,
}

impl std::fmt::Debug for Plan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Paths and versions only: a plan holds secret values.
        let targets: Vec<String> = self.targets.iter().map(|t| format!("{}/{} v{} ({} changes)", t.mount, t.path, t.base_version, t.merged.changes.len())).collect();
        f.debug_struct("Plan").field("targets", &targets).finish()
    }
}

impl Plan {
    /// Nothing would be written anywhere.
    pub fn unchanged(&self) -> bool {
        self.targets.iter().all(|t| !t.merged.writes)
    }
}

fn unsupported(mount: &str) -> BridgeError {
    BridgeError::new(
        "UNSUPPORTED_MOUNT",
        format!("{mount} 不是 KV 第 2 版挂载点（vault_mounts 列出可用的），vault_patch 只能改 KV v2"),
        format!("{mount} is not a KV version 2 mount (vault_mounts lists them); vault_patch works on KV v2 only"),
        false,
    )
}

/// Reads every target and copy source, makes the sources, and merges: nothing is written. Errors come before any
/// dialog. The caller has checked the read permissions (`vault.list`, `vault.read_value`) at the site × environment.
pub async fn plan(t: &Target, args: PatchArgs) -> Result<Plan, BridgeError> {
    let checked = check_args(&args)?;
    let used: BTreeSet<&str> = checked.targets.iter().map(|c| c.mount.as_str()).chain(checked.copies.iter().flatten().map(|c| c.mount.as_str())).collect();
    let listed = mounts(t).await?;
    if let Some(m) = used.iter().find(|m| !listed.iter().any(|l| l.path == **m && l.version == "2")) {
        return Err(unsupported(m));
    }
    let target_reads = futures::future::try_join_all(checked.targets.iter().map(|c| read_raw(t, &c.mount, &c.path, None)));
    let copy_reads = futures::future::try_join_all(checked.copies.iter().map(|c| async move {
        match c {
            Some(c) => read_raw(t, &c.mount, &c.path, c.version).await,
            None => Ok(None),
        }
    }));
    let (target_reads, copy_reads) = futures::future::try_join(target_reads, copy_reads).await?;

    let mut sources = Vec::new();
    for ((spec, copy), read) in args.sources.iter().zip(&checked.copies).zip(copy_reads) {
        sources.push(match (&spec.generate, copy) {
            (Some(g), _) => {
                let made = generate(g.bytes.unwrap_or(32) as usize, g.encoding.unwrap_or_default())?;
                Material { id: spec.id.clone(), value: Value::String(made.to_string()), origin: format!("generated:{}", spec.id), generated: true }
            }
            (None, Some(copy)) => {
                let (secret, raw) = read.filter(|(s, raw)| raw.is_some() && !s.destroyed).ok_or_else(not_a_value)?;
                let data = Value::Object(secret.data.ok_or_else(not_a_value)?);
                let value = value_at(&data, &copy.field, false).filter(|v| matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_)) && shows_exactly(v)).ok_or_else(not_a_value)?;
                // A number is copied only when it would be written exactly as stored (`1.50`, `1e3` or a number past
                // 64 bits would come out respelled or rounded).
                if value.is_number() && raw.as_deref().and_then(|r| raw_at(r.get(), &copy.field, false)) != Some(value.to_string()) {
                    return Err(not_a_value());
                }
                Material { id: spec.id.clone(), value, origin: format!("copied:{}@v{}", spec.id, secret.version), generated: false }
            }
            (None, None) => unreachable!("checked: one of generate or copyFrom"),
        });
    }

    let mut targets = Vec::new();
    for (c, read) in checked.targets.iter().zip(target_reads) {
        let place = format!("{}/{}", c.mount, c.path);
        let Some((secret, raw)) = read else {
            return Err(with(
                BridgeError::new("NOT_FOUND", format!("Vault 里没有 {place}"), format!("{place} does not exist in Vault"), false),
                json!({ "fix": "vault_patch only changes existing secrets; create a new one with vault_write (cas 0)" }),
            ));
        };
        let Some(raw) = raw.filter(|_| !secret.destroyed && secret.data.is_some()) else {
            return Err(with(
                BridgeError::new("NOT_LIVE", format!("{place} 的最新版本已被删除或销毁，没有改"), format!("the latest version of {place} is deleted or destroyed; nothing was changed"), false),
                json!({ "fix": "the owner restores it on Penguin's Vault page first" }),
            ));
        };
        if secret.version == 0 {
            return Err(http::bad_response(SYSTEM, "read"));
        }
        if c.expected.is_some_and(|v| v != secret.version) {
            return Err(conflict(&c.mount, &c.path, c.expected.unwrap_or_default()));
        }
        let snapshot = Zeroizing::new(raw.get().to_owned());
        let merged = merge(&snapshot, &c.ops, &sources)?;
        let proposed: Map<String, Value> = serde_json::from_str(&merged.proposed).map_err(|_| broken())?;
        check_data(&proposed).map_err(|_| too_large())?;
        targets.push(TargetPlan { mount: c.mount.clone(), path: c.path.clone(), base_version: secret.version, scheduled_deletion: secret.deleted, snapshot, merged });
    }
    Ok(Plan { args, sources, targets })
}

// --- apply -----------------------------------------------------------------------------------------

/// The target is still exactly what was planned on: live, at the base version, with the same data bytes.
async fn still_base(t: &Target, tp: &TargetPlan) -> Result<(), BridgeError> {
    let same = match read_raw(t, &tp.mount, &tp.path, None).await? {
        Some((secret, Some(raw))) => !secret.destroyed && secret.version == tp.base_version && raw.get() == tp.snapshot.as_str(),
        _ => false,
    };
    if same {
        Ok(())
    } else {
        Err(conflict(&tp.mount, &tp.path, tp.base_version))
    }
}

/// After a write with no clear answer: did version base + 1 land with exactly the proposed data?
async fn landed(t: &Target, tp: &TargetPlan) -> Option<u64> {
    let (secret, raw) = read_raw(t, &tp.mount, &tp.path, None).await.ok()??;
    let wrote: Value = serde_json::from_str(&tp.merged.proposed).ok()?;
    let now: Value = serde_json::from_str(raw?.get()).ok()?;
    (secret.version == tp.base_version + 1 && now == wrote).then_some(secret.version)
}

/// Vault answered and said no: nothing was written. Anything else (no answer, 5xx, an answer Penguin could not read)
/// may still have committed.
fn definite(error: &BridgeError) -> bool {
    matches!(error.code.as_str(), "CONFLICT" | "CREDENTIALS_REJECTED" | "FORBIDDEN" | "FAILED" | "NOT_FOUND" | "INVALID_ARGS")
}

fn target_result(tp: &TargetPlan, version: Option<u64>) -> Value {
    let changes: Vec<Value> = tp
        .merged
        .changes
        .iter()
        .map(|c| {
            let mut out = json!({ "op": c.op, "path": c.path, "shape": c.shape, "from": c.from });
            if c.skipped {
                out["skipped"] = json!(true);
            }
            out
        })
        .collect();
    json!({ "mount": tp.mount, "path": tp.path, "baseVersion": tp.base_version, "version": version, "storedAsText": tp.merged.stored_as_text, "changes": changes })
}

/// A ready call that finishes target `failed` alone: a source already written to an earlier target is copied from
/// there, at the version written (so the same value lands, read inside Penguin); others stay as they were.
fn repair(plan: &Plan, written: &[(usize, u64)], failed: usize) -> Value {
    let spec = &plan.args.targets[failed];
    let ids: BTreeSet<&str> = spec.ops.iter().filter_map(|o| o.source.as_deref()).collect();
    let sources: Vec<Value> = ids
        .into_iter()
        .filter_map(|id| {
            let held = written.iter().find_map(|&(j, version)| {
                let tp = &plan.targets[j];
                tp.merged.changes.iter().find(|c| c.source.as_deref() == Some(id)).map(|c| (tp, version, c))
            });
            match held {
                Some((tp, version, c)) => Some(json!({ "id": id, "copyFrom": { "mount": tp.mount, "path": tp.path, "field": c.path, "version": version } })),
                None => plan.args.sources.iter().find(|s| s.id == id).and_then(|s| serde_json::to_value(s).ok()),
            }
        })
        .collect();
    let tp = &plan.targets[failed];
    json!({
        "site": plan.args.site, "env": plan.args.env, "mount": plan.args.mount,
        "sources": sources,
        "targets": [ { "mount": tp.mount, "path": tp.path, "ops": spec.ops } ],
    })
}

fn written_list(plan: &Plan, written: &[(usize, u64)]) -> Vec<Value> {
    written
        .iter()
        .map(|&(j, version)| {
            let tp = &plan.targets[j];
            let changes: Vec<Value> = tp.merged.changes.iter().filter(|c| !c.skipped).map(|c| json!({ "op": c.op, "path": c.path, "from": c.from })).collect();
            json!({ "mount": tp.mount, "path": tp.path, "baseVersion": tp.base_version, "version": version, "changes": changes })
        })
        .collect()
}

fn partial(plan: &Plan, written: &[(usize, u64)], failed: usize, cause: &BridgeError) -> BridgeError {
    let tp = &plan.targets[failed];
    let place = format!("{}/{}", tp.mount, tp.path);
    with(
        BridgeError::new(
            "PARTIAL_APPLY",
            format!("第一处已写入并保留，第二处 {place} 没有写入（{}）。用 retry 里的调用补写，需要负责人再确认一次", cause.code),
            format!("The first secret was written and is kept; {place} was not written ({}). Run the call in retry to finish it; the owner confirms again", cause.code),
            false,
        ),
        json!({
            "written": written_list(plan, written),
            "failed": { "mount": tp.mount, "path": tp.path, "baseVersion": tp.base_version, "code": cause.code },
            "fix": "The first target already holds the new values. Repair the second with the call in retry: it copies them from the first inside Penguin; the owner confirms again.",
            "retry": repair(plan, written, failed),
        }),
    )
}

fn unknown(plan: &Plan, written: &[(usize, u64)], at: usize) -> BridgeError {
    let tp = &plan.targets[at];
    let place = format!("{}/{}", tp.mount, tp.path);
    let mut details = json!({
        "target": { "mount": tp.mount, "path": tp.path, "baseVersion": tp.base_version, "expectedVersion": tp.base_version + 1 },
        "written": written_list(plan, written),
        "fix": "Do not resend. Check the secret's versions (vault_versions); the owner decides on Penguin's Vault page.",
    });
    if !written.is_empty() {
        details["retry"] = repair(plan, written, at);
    }
    with(
        BridgeError::new(
            "OUTCOME_UNKNOWN",
            format!("写 {place} 时没有收到明确答复，读回也无法确认是否写入（基于第 {} 版）。没有重发，也没有继续写下一处", tp.base_version),
            format!("Writing {place} got no clear answer and reading it back could not confirm it (based on version {}). Nothing was resent and no further secret was written", tp.base_version),
            false,
        ),
        details,
    )
}

/// Rereads every target (any change since the plan: CONFLICT, nothing written), then writes them in order with
/// check-and-set on the version read. No rollback: a second write that fails leaves the first in place
/// (`PARTIAL_APPLY` with a ready repair call). Returns paths, shapes and versions, never a value.
pub async fn apply(t: &Target, plan: &Plan) -> Result<Value, BridgeError> {
    for tp in &plan.targets {
        still_base(t, tp).await?;
    }
    let mut written: Vec<(usize, u64)> = Vec::new();
    let mut results = Vec::new();
    for (i, tp) in plan.targets.iter().enumerate() {
        if !tp.merged.writes {
            results.push(target_result(tp, None));
            continue;
        }
        let fail = |e: BridgeError, written: &[(usize, u64)]| if written.is_empty() { e } else { partial(plan, written, i, &e) };
        if i > 0 {
            if let Err(e) = still_base(t, tp).await {
                return Err(fail(e, &written));
            }
        }
        let version = match write_raw(t, &tp.mount, &tp.path, &tp.merged.proposed, tp.base_version).await {
            Ok(v) => v,
            Err(e) if definite(&e) => return Err(fail(e, &written)),
            Err(_) => landed(t, tp).await.ok_or_else(|| unknown(plan, &written, i))?,
        };
        written.push((i, version));
        results.push(target_result(tp, Some(version)));
    }
    Ok(json!({ "status": if written.is_empty() { "unchanged" } else { "applied" }, "targets": results }))
}

// --- the confirm dialog (human only: values in full, never returned or audited) --------------------

/// Fills the dialog's summary from a plan: the plain view (`readable`), the raw before/after of each target (`diff`)
/// and the audit's one-line `operation` (paths and origins, never a value). `payload_preview` stays the AI's own
/// arguments, which hold source specs and literals the AI wrote, never a generated or copied value.
pub(crate) fn describe(plan: &Plan, summary: &mut crate::ai_bridge::ConfirmSummary) {
    summary.operation = operation(plan);
    summary.readable = Some(readable(plan));
    // Now: indented with every key and value as stored (a number's spelling too); serde's pretty only for text the
    // strict scanner refuses. After: as Vault will keep it, the order and numbers of the popup's cards: keys sorted by
    // byte at every level, numbers as floats (`1.50` → 1.5, `2.0` → 2, 9007199254740993 → …992). JSON held as text is
    // text to Vault and stays as Penguin writes it.
    let pretty = |raw: &str| text::pretty(raw).or_else(|| serde_json::from_str::<Value>(raw).ok().and_then(|v| serde_json::to_string_pretty(&v).ok())).unwrap_or_default();
    let kept = |raw: &str| {
        serde_json::from_str::<Value>(raw)
            .ok()
            .and_then(|mut v| {
                vault_numbers(&mut v);
                serde_json::to_string_pretty(&v).ok()
            })
            .unwrap_or_default()
    };
    let (mut before, mut after) = (String::new(), String::new());
    for (i, tp) in plan.targets.iter().enumerate() {
        let head = format!("# {} {}/{} (v{})\n", i + 1, tp.mount, tp.path, tp.base_version);
        before.push_str(&format!("{head}{}\n", pretty(tp.snapshot.as_str())));
        after.push_str(&format!("{head}{}\n", kept(tp.merged.proposed.as_str())));
    }
    // A character that does not show is written out here too, as in the cards (`cleaned` would drop it).
    use crate::ai_bridge::readable::shown_text;
    summary.diff = Some((shown_text(&before), shown_text(&after)));
}

/// The audit's operation, at most 200 characters: `patch v12: append A.b [generated:k] | v7: …`.
fn operation(plan: &Plan) -> String {
    let parts: Vec<String> = plan
        .targets
        .iter()
        .map(|tp| {
            let ops: Vec<String> = tp.merged.changes.iter().filter(|c| c.from != "parent").map(|c| format!("{} {} [{}{}]", c.op, c.path, c.from, if c.skipped { ", skipped" } else { "" })).collect();
            format!("v{}: {}", tp.base_version, ops.join(", "))
        })
        .collect();
    let text = format!("patch {}", parts.join(" | "));
    if text.chars().count() <= 200 {
        text
    } else {
        text.chars().take(199).collect::<String>() + "…"
    }
}


fn plural(n: usize) -> &'static str {
    if n == 1 {
        ""
    } else {
        "s"
    }
}

/// JSON held as text that the popup can open and still show exactly as Vault keeps it (the text itself). The UI opens it
/// with JSON.parse, which keeps the text's key order but puts an integer-like key ("2") first, respells numbers (`1.50`,
/// past 2^53, `1e-7`) and turns an escape (`\u200b`) into a character that does not show: any of those, and it stays
/// shut, shown as the text.
fn opens_exactly(raw: &str) -> bool {
    fn exact(raw: &str, node: &Node) -> bool {
        use crate::ai_bridge::readable::shown_text;
        let span = &raw[node.start..node.end];
        match &node.kind {
            Kind::Object(members) => members.iter().all(|m| !index_like(&m.key) && shown_text(&m.key) == m.key && exact(raw, &m.value)),
            Kind::Array(items) => items.iter().all(|item| exact(raw, item)),
            Kind::String => serde_json::from_str::<String>(span).is_ok_and(|s| shown_text(&s) == s),
            // JS writes a number as Rust does between 1e-6 and 1e21, and -0 as 0.
            Kind::Number => span.parse::<f64>().is_ok_and(|f| format!("{f}") == span && (span == "0" || (f != 0.0 && (1e-6..1e21).contains(&f.abs())))),
            Kind::Bool | Kind::Null => true,
        }
    }
    text::scan(raw).is_some_and(|root| root.is_container() && exact(raw, &root))
}

/// A key JS puts before every other key of its object, in number order ("0", "2", "10"): an array index.
pub(crate) fn index_like(k: &str) -> bool {
    k == "0" || (!k.starts_with('0') && k.len() <= 10 && k.bytes().all(|b| b.is_ascii_digit()) && k.parse::<u64>().is_ok_and(|n| n < u64::from(u32::MAX)))
}

fn steps_json(steps: &[Step]) -> Value {
    Value::Array(
        steps
            .iter()
            .map(|s| match s {
                Step::Name(k) => Value::from(k.as_str()),
                Step::Index(n) => Value::from(*n),
            })
            .collect(),
    )
}

/// Numbers as Vault gives them back: it keeps every number as a float, so a whole one is written without `.0` and
/// one past 2^53 comes back rounded.
fn vault_numbers(v: &mut Value) {
    match v {
        Value::Object(m) => m.values_mut().for_each(vault_numbers),
        Value::Array(items) => items.iter_mut().for_each(vault_numbers),
        Value::Number(n) => {
            if let Some(f) = n.as_f64().filter(|f| f.fract() == 0.0 && f.abs() < 9.2e18) {
                *n = serde_json::Number::from(f as i64);
            }
        }
        _ => {}
    }
}

/// The first whole number in an AI's value that already came in as a float past 2^53 (its digits past what a float
/// holds are gone before Penguin plans anything; `rounded` sees only those still exact).
fn beyond(v: &Value) -> Option<f64> {
    match v {
        Value::Object(m) => m.values().find_map(beyond),
        Value::Array(items) => items.iter().find_map(beyond),
        Value::Number(n) if n.is_f64() => n.as_f64().filter(|f| f.fract() == 0.0 && f.abs() >= 9_007_199_254_740_992.0),
        _ => None,
    }
}

/// Whole numbers Vault would round, as (path, given, kept): Vault keeps every number as a float (a dev Vault turned
/// 9007199254740993 into …992, JSON-CHECK.md). JSON held as text is text to Vault, so it is not looked into.
fn rounded(v: &Value, at: &mut Vec<Step>, out: &mut Vec<(String, String, String)>) {
    match v {
        Value::Object(m) => m.iter().for_each(|(k, x)| {
            at.push(Step::Name(k.clone()));
            rounded(x, at, out);
            at.pop();
        }),
        Value::Array(items) => items.iter().enumerate().for_each(|(i, x)| {
            at.push(Step::Index(i));
            rounded(x, at, out);
            at.pop();
        }),
        Value::Number(n) => {
            let whole = n.as_i64().map(i128::from).or_else(|| n.as_u64().map(i128::from));
            if let Some(whole) = whole.filter(|w| (*w as f64) as i128 != *w) {
                out.push((show(at), whole.to_string(), format!("{}", whole as f64)));
            }
        }
        _ => {}
    }
}

/// The plain-language view (owner 12-27, look A 左右对比): each source with its value in full (generated or copied
/// values get their own card, CHECK.md B1), one card per secret with its whole JSON now and after the write in Vault's
/// order, real counts (a parent object made on the way is no value), every line in both languages. Never a remove: no
/// op removes anything.
pub(crate) fn readable(plan: &Plan) -> crate::ai_bridge::readable::Readable {
    use crate::ai_bridge::readable::{any_text, code, holds_unseen, row, t, text, Level, Readable, SecretCard};
    let (site, env) = (plan.args.site.as_str(), plan.args.env.as_str());
    // The values written. A parent made on the way is not one (MOCK.md: 「新增 7 项」 for 4 values).
    let live: Vec<&Change> = plan.targets.iter().flat_map(|tp| tp.merged.changes.iter()).filter(|c| !c.skipped && c.op != "test" && c.from != "parent").collect();
    let changed = live.iter().filter(|c| c.op == "set").count();
    let added = live.len() - changed;
    // A target that only checks (its ops are `test`, or it is already so) stays a card but is not one written (C8).
    let writing = plan.targets.iter().filter(|tp| tp.merged.writes).count();
    let n = if writing == 0 { plan.targets.len() } else { writing };
    let (secrets_zh, secrets_en) = (format!("{n} 个 Vault secret"), format!("{n} Vault secret{}", plural(n)));
    let headline = if plan.unchanged() {
        t(format!("在 {site} {env} 改 {secrets_zh}：已经是这样了，不会写入"), format!("Change {secrets_en} on {site} {env}: already so, nothing is written"))
    } else {
        // Only the counts that are not zero: this is the popup's big line.
        let counts = [(added, "新增", "add"), (changed, "改", "change")].into_iter().filter(|(k, ..)| *k > 0);
        let zh = counts.clone().map(|(k, w, _)| format!("{w} {k} 个值")).collect::<Vec<_>>().join("、");
        let en = counts.map(|(k, _, w)| format!("{w} {k} value{}", plural(k))).collect::<Vec<_>>().join(", ");
        t(format!("在 {site} {env} 改 {secrets_zh}：{zh}，不删除任何内容"), format!("Change {secrets_en} on {site} {env}: {en}, remove nothing"))
    };
    let mut r = Readable::new(headline).at(Some(site), Some(env), None).badge(t("只增改，不删除", "Adds and changes only"));

    for (m, spec) in plan.sources.iter().zip(&plan.args.sources) {
        let uses = live.iter().filter(|c| c.source.as_deref() == Some(m.id.as_str())).count();
        let value = popup_text(&m.value);
        if let Some(g) = &spec.generate {
            let bytes = g.bytes.unwrap_or(32);
            let form = match g.encoding.unwrap_or_default() {
                Encoding::Hex => (format!("{} 位小写十六进制", bytes * 2), format!("{} lowercase hex characters", bytes * 2)),
                Encoding::Base64 => ("base64（带补齐）".to_owned(), "base64, padded".to_owned()),
                Encoding::Base64url => ("base64url（不补齐）".to_owned(), "base64url, unpadded".to_owned()),
            };
            r = r.section_noted(
                t(format!("Penguin 生成的新密钥 {}", m.id), format!("New key made by Penguin: {}", m.id)),
                vec![row(t("新密钥", "New key"), Some(m.id.as_str()), code(value)).penguin()],
                t(format!("{bytes} 字节，{}，写入 {uses} 处，AI 看不到", form.0), format!("{bytes} bytes, {}, written to {uses} place{}; the AI never sees it", form.1, plural(uses))),
            );
        } else if let Some(c) = &spec.copy_from {
            let version = m.origin.rsplit_once("@v").map_or("", |(_, v)| v);
            let from = format!("{}/{} · {}", c.mount.as_deref().unwrap_or(&plan.args.mount), c.path, c.field);
            r = r.section_noted(
                t(format!("从 Vault 复制的值 {}", m.id), format!("Value copied from Vault: {}", m.id)),
                vec![row(t("值", "Value"), Some(m.id.as_str()), code(value)).penguin(), row(t("来源", "From"), None, text(from)).penguin()],
                t(format!("从第 {version} 版复制，写入 {uses} 处，AI 看不到"), format!("Copied from version {version}, written to {uses} place{}; the AI never sees it", plural(uses))),
            );
        }
    }

    let (mut sets, mut scheduled, mut big) = (0, false, Vec::new());
    for tp in &plan.targets {
        let mut notes = Vec::new();
        if !tp.merged.writes {
            notes.push(t("已经是这样了，这个 secret 不会写入", "Already so: nothing is written to this secret"));
        }
        for c in tp.merged.changes.iter().filter(|c| c.skipped) {
            notes.push(t(format!("{} 已经有这个值，不重复写入", c.path), format!("{} already has this value: not written again", c.path)));
        }
        let before = serde_json::from_str::<Value>(&tp.snapshot).unwrap_or_default();
        let after = serde_json::from_str::<Value>(&tp.merged.proposed).unwrap_or_default();
        rounded(&after, &mut Vec::new(), &mut big);
        let mut card = SecretCard { mount: tp.mount.clone(), path: tp.path.clone(), base: tp.base_version, writes: tp.merged.writes, ..SecretCard::default() };
        for c in tp.merged.changes.iter().filter(|c| !c.skipped && c.op == "set") {
            sets += 1;
            card.sets.push(steps_json(&c.steps));
            // A literal is written even when equal (`edit`); a number may also read the same (1 and 1.0).
            let same = match (value_at(&before, &c.steps, false), value_at(&after, &c.steps, false)) {
                (Some(b), Some(a)) => b == a || b.as_f64().zip(a.as_f64()).is_some_and(|(x, y)| x == y),
                _ => false,
            };
            if same {
                notes.push(t(format!("{} 写入的值和现在一样，Vault 仍会多出一版", c.path), format!("{}: the value written is the same as now; Vault still makes a new version", c.path)));
            }
        }
        // Fields holding JSON as text open in the UI in their own order, when that shows them exactly.
        let (mut open, mut shut) = (Vec::new(), Vec::new());
        for name in &tp.merged.stored_as_text {
            let Ok(steps) = parse_path(name) else { continue };
            let exact = |v: &Value| value_at(v, &steps, true).as_ref().and_then(Value::as_str).is_some_and(opens_exactly);
            if exact(&before) && exact(&after) {
                card.opened.push(steps_json(&steps));
                open.push(name.as_str());
            } else {
                shut.push(name.as_str());
            }
        }
        if !open.is_empty() {
            notes.push(t(
                format!("{} 存的是一段 JSON 文本，这里按它自己的顺序展开来看；Penguin 只在里面插入或修改，其余不变", open.join("、")),
                format!("{} holds JSON as text, opened here in its own order to read; Penguin only inserts or changes inside it and leaves the rest as it is", open.join(", ")),
            ));
        }
        if !shut.is_empty() {
            notes.push(t(
                format!("{} 存的是一段 JSON 文本，展开后有的内容会看起来不一样，所以这里照原文显示", shut.join("、")),
                format!("{} holds JSON as text; opened, some of it would read differently, so it is shown as the text itself", shut.join(", ")),
            ));
        }
        (card.before, card.after, card.notes) = (before, after, notes);
        scheduled |= tp.scheduled_deletion;
        r.cards.push(card);
    }

    // One quiet line: whose values these are (only the AI's need checking) and whose order the keys are in.
    let ai = live.iter().filter(|c| c.from == "literal").count();
    let (zh, en) = match ai {
        0 => (String::new(), String::new()),
        1 if live.len() == 1 => ("这个值是 AI 给的，请核对。".to_owned(), "This value comes from the AI: check it. ".to_owned()),
        k if k == live.len() => (format!("这 {k} 个值都是 AI 给的，请核对。"), format!("All {k} values come from the AI: check them. ")),
        1 => ("其中 1 个值是 AI 给的，请核对。".to_owned(), format!("1 of the {} values comes from the AI: check it. ", live.len())),
        k => (format!("其中 {k} 个值是 AI 给的，请核对。"), format!("{k} of the {} values come from the AI: check them. ", live.len())),
    };
    // A JSON text opened in a card shows its own order, not Vault's: the line says so (vp RECHECK nit 1).
    let (own_zh, own_en) = if r.cards.iter().any(|c| !c.opened.is_empty()) { ("；展开的 JSON 文本按它原来的顺序", "; JSON text opened here keeps its own order") } else { ("", "") };
    // An index-like key ("2") would stand first in a JS object: the card sends Vault's order with it (`key_order`).
    r.note = Some(t(format!("{zh}键的顺序就是写入后 Vault 里的顺序（Vault 按字母排，大写在前{own_zh}）"), format!("{en}Keys are in the order Vault keeps them after the write (sorted A to Z, capitals first{own_en})")));

    if writing > 1 {
        r = r.warn(Level::Warn, t("两个 secret 分开写：第二个如果失败，第一个已经写好，不会撤回", "The two secrets are written one after the other: if the second fails, the first stays written"));
    }
    if sets > 0 {
        let en = if sets == 1 { "1 existing value is changed; the old one stays in the previous version".to_owned() } else { format!("{sets} existing values are changed; the old ones stay in the previous version") };
        r = r.warn(Level::Warn, t(format!("有 {sets} 个已有值会被改掉，旧值仍在上一版历史里"), en));
    }
    for (path, given, kept) in big {
        r = r.warn(Level::Warn, t(format!("{path} 的数字 {given} 太大，Vault 会存成 {kept}"), format!("{path}: the number {given} is too big for Vault, which keeps it as {kept}")));
    }
    for c in live.iter().filter(|c| c.from == "literal") {
        if let Some(n) = c.after.as_ref().and_then(beyond) {
            r = r.warn(Level::Warn, t(format!("{} 的数字 {n} 太大，AI 给的位数可能已经丢了，请核对", c.path), format!("{}: the number {n} is too big to keep every digit; the AI's digits may already be lost: check it", c.path)));
        }
    }
    let any = |test: &dyn Fn(&str) -> bool| r.cards.iter().any(|c| any_text(&c.before, test) || any_text(&c.after, test));
    let (unseen, literal) = (any(&holds_unseen), any(&|s: &str| s.contains("<U+")));
    if unseen {
        r = r.warn(Level::Warn, t("有看不见的字符（比如零宽空格），弹窗里写成 <U+200B> 这样；Vault 里存的是字符本身", "Some characters do not show (such as a zero-width space): the popup writes them as <U+200B>; Vault keeps the character itself"));
    }
    if literal {
        r = r.warn(Level::Info, t("值里本来就写着 <U+，弹窗里写成 <U+003C>U+，免得和看不见的字符搞混；Vault 里存的还是 <U+", "A value already holds the text <U+: the popup writes it as <U+003C>U+ so it is not taken for a hidden character; Vault keeps <U+"));
    }
    if scheduled {
        r = r.warn(Level::Warn, t("该版本设置了自动删除时间", "This version has a scheduled deletion time"));
    }
    r
}
