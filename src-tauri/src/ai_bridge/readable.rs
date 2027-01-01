//! The confirm dialog's plain-language view of a call (`ConfirmSummary::readable`): one sentence, the place, then
//! labelled rows. Human-only: values are shown in full (the owner's rule), and nothing here reaches the AI or the
//! audit log (which keeps `payload_preview`'s shape only). `payload_preview` and `diff` stay as they were, as the raw
//! view the dialog keeps under 「原始内容」.
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::clean_text;

#[cfg(test)]
#[path = "readable_tests.rs"]
mod tests;

/// Golden check of a summary as the dialog receives it (`cleaned`), kept at `src/workbench/ai/__fixtures__/<name>.json`:
/// the front end's contract test (`confirmFixtures.test.tsx`) checks the same files against `aiApi.ts`, so a field
/// renamed on either side fails a test. Regenerate with `PENGUIN_UPDATE_GOLDEN=1`, then review the diff. With the
/// first screen's facts as `authorize` adds them for `tool` (every fixture's request names no site or env of its own,
/// or the same as its readable place).
#[cfg(test)]
pub(crate) fn assert_fixture(name: &str, tool: &str, summary: &super::ConfirmSummary) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/workbench/ai/__fixtures__").join(format!("{name}.json"));
    let mut shown = summary.cleaned();
    shown.facts = Some(facts(tool, None, None, &shown));
    let json = serde_json::to_string_pretty(&shown).unwrap() + "\n";
    if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &json).unwrap();
    }
    let expected = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("missing fixture {name}; run once with PENGUIN_UPDATE_GOLDEN=1"));
    assert_eq!(json, expected, "fixture {name} changed; review, then regenerate with PENGUIN_UPDATE_GOLDEN=1");
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalizedText {
    pub zh: String,
    pub en: String,
}

/// Chinese and English of one text.
pub fn t(zh: impl Into<String>, en: impl Into<String>) -> LocalizedText {
    LocalizedText { zh: zh.into(), en: en.into() }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Readable {
    pub headline: LocalizedText,
    pub place: Option<Place>,
    pub badge: Option<LocalizedText>,
    pub sections: Vec<Section>,
    pub warnings: Vec<Warning>,
    /// The reason card's title in place of the dialog's own: 原因 for a change through the platform, which sends the
    /// reason on and keeps it in the platform's audit log (PLAN D11).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_title: Option<LocalizedText>,
    /// vault_patch: one card per secret, its whole JSON now and after the write (owner 12-27, look A 左右对比), drawn on
    /// the first screen in place of the strip. Empty for every other tool.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cards: Vec<SecretCard>,
    /// One quiet line under the cards (whose values these are, whose order the keys are in).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<LocalizedText>,
}

/// One secret a vault_patch writes. `before` is the version read; `after` the text Penguin sends, read back as a
/// `Value`: serde_json keeps no key order (no `preserve_order`), so its keys are sorted by byte at every level, the
/// order Vault keeps them in once written (checked against a dev Vault, JSON-MOCK.md).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecretCard {
    pub mount: String,
    pub path: String,
    /// The version read; a write makes `base + 1`.
    pub base: u64,
    /// Something is written to this secret.
    pub writes: bool,
    pub before: Value,
    pub after: Value,
    /// What the JSON cannot show (a value already there, a field that holds JSON as text).
    pub notes: Vec<LocalizedText>,
    /// Fields holding JSON as text that the UI opens to read, each as its steps (keys and list places): JSON.parse
    /// keeps the text's own order, which Vault keeps too. Only those it shows exactly (`patch::opens_exactly`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opened: Vec<Value>,
    /// Where each `set` writes, as steps: kept open and marked even when the value reads the same as now.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sets: Vec<Value>,
    /// Filled by `cleaned` (`key_order`): each object of `before` / `after` whose keys a JS object holds in another
    /// order than Vault's, as `{ "at": steps, "keys": [its keys in Vault's order] }`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub before_order: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub after_order: Vec<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub site: Option<String>,
    pub env: Option<String>,
    /// Where the place was read from when the call names none (Jenkins: "SITE / ENV_TYPE").
    pub derived_from: Option<String>,
    /// Penguin found it itself (a Client call's environment resolved to its entry): its word, not the AI's.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub found: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Section {
    pub title: LocalizedText,
    pub rows: Vec<Row>,
    /// One line under the rows, in both languages (a row's value is one text for both).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<LocalizedText>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Info,
    Warn,
    Danger,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Warning {
    pub level: Level,
    pub text: LocalizedText,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RowChange {
    Add,
    Change,
    Remove,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    #[default]
    Ai,
    Penguin,
    /// Nothing was found, so no one's word: the cell shows no tag (RECHECK-KP2 N5: 「看不出」 tagged 「AI 给的」).
    Nobody,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub label: LocalizedText,
    pub raw_key: Option<String>,
    pub value: ReadableValue,
    pub change: Option<RowChange>,
    pub source: Source,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReadableValue {
    Text { text: String },
    Code { text: String },
    List { items: Vec<String> },
    Bool { value: bool },
    Link { url: String, text: Option<String> },
    Change { before: Option<String>, after: Option<String> },
}

pub fn text(s: impl Into<String>) -> ReadableValue {
    ReadableValue::Text { text: s.into() }
}

pub fn code(s: impl Into<String>) -> ReadableValue {
    ReadableValue::Code { text: s.into() }
}

pub fn list<S: Into<String>>(items: impl IntoIterator<Item = S>) -> ReadableValue {
    ReadableValue::List { items: items.into_iter().map(Into::into).collect() }
}

/// A row of the AI's arguments; `.penguin()` for a fact Penguin knows itself.
pub fn row(label: LocalizedText, raw_key: Option<&str>, value: ReadableValue) -> Row {
    Row { label, raw_key: raw_key.map(str::to_owned), value, change: None, source: Source::Ai }
}

impl Row {
    pub fn penguin(mut self) -> Row {
        self.source = Source::Penguin;
        self
    }
    pub fn changed(mut self, change: RowChange) -> Row {
        self.change = Some(change);
        self
    }
}

impl Readable {
    pub fn new(headline: LocalizedText) -> Readable {
        Readable { headline, ..Readable::default() }
    }
    pub fn at(mut self, site: Option<&str>, env: Option<&str>, derived_from: Option<&str>) -> Readable {
        let given = |v: Option<&str>| v.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        if site.is_some() || env.is_some() {
            self.place = Some(Place { site: given(site), env: given(env), derived_from: derived_from.map(str::to_owned), found: false });
        }
        self
    }
    /// The place given to `at` is one Penguin found itself (RECHECK-KP K8).
    pub fn found(mut self) -> Readable {
        if let Some(place) = &mut self.place {
            place.found = true;
        }
        self
    }
    pub fn badge(mut self, badge: LocalizedText) -> Readable {
        self.badge = Some(badge);
        self
    }
    /// A section; one without rows is left out.
    pub fn section(mut self, title: LocalizedText, rows: Vec<Row>) -> Readable {
        if !rows.is_empty() {
            self.sections.push(Section { title, rows, note: None });
        }
        self
    }
    /// A section with a line under its rows.
    pub fn section_noted(mut self, title: LocalizedText, rows: Vec<Row>, note: LocalizedText) -> Readable {
        self.sections.push(Section { title, rows, note: Some(note) });
        self
    }
    pub fn warn(mut self, level: Level, text: LocalizedText) -> Readable {
        self.warnings.push(Warning { level, text });
        self
    }
    /// A change sent through the platform (PLAN D11): its target says the 平台环境, and the reason card is 原因.
    pub fn through_platform(mut self, link: &crate::ops::platform::Link) -> Readable {
        self = self.platform_row(link);
        self.reason_title = Some(t("原因", "Reason"));
        self
    }
    /// The 「经过平台 · site / project / env」 row in the target section: `facts` puts it under the 环境 cell.
    fn platform_row(mut self, link: &crate::ops::platform::Link) -> Readable {
        let row = row(t(PLATFORM_LABEL.0, PLATFORM_LABEL.1), None, text(format!("{} / {} / {}", link.site, link.project, link.env))).penguin();
        match self.sections.first_mut() {
            Some(target) => target.rows.push(row),
            None => self.sections.push(Section { title: t("目标", "Target"), rows: vec![row], note: None }),
        }
        self
    }

    /// Bounded and without hidden characters, as every other field of the summary (`ConfirmSummary::cleaned`).
    pub(crate) fn cleaned(&self) -> Readable {
        const LINE: usize = 1000;
        const VALUE: usize = 64 * 1024;
        let words = |t: &LocalizedText| LocalizedText { zh: clean_text(&t.zh, LINE, false), en: clean_text(&t.en, LINE, false) };
        let value = |v: &ReadableValue| match v {
            ReadableValue::Text { text } => ReadableValue::Text { text: clean_text(text, VALUE, true) },
            ReadableValue::Code { text } => ReadableValue::Code { text: clean_text(text, VALUE, true) },
            ReadableValue::List { items } => {
                const MAX: usize = 1000;
                let keep = if items.len() > MAX { MAX - 1 } else { items.len() };
                let mut shown: Vec<String> = items.iter().take(keep).map(|i| clean_text(i, LINE, false)).collect();
                if items.len() > keep {
                    shown.push(format!("… +{}", items.len() - keep));
                }
                ReadableValue::List { items: shown }
            }
            ReadableValue::Bool { value } => ReadableValue::Bool { value: *value },
            ReadableValue::Link { url, text } => ReadableValue::Link { url: clean_text(url, 4096, false), text: text.as_ref().map(|t| clean_text(t, LINE, false)) },
            ReadableValue::Change { before, after } => ReadableValue::Change {
                before: before.as_ref().map(|b| clean_text(b, VALUE, true)),
                after: after.as_ref().map(|a| clean_text(a, VALUE, true)),
            },
        };
        let short = |s: &Option<String>| s.as_ref().map(|s| clean_text(s, LINE, false));
        Readable {
            headline: words(&self.headline),
            place: self.place.as_ref().map(|p| Place { site: short(&p.site), env: short(&p.env), derived_from: short(&p.derived_from), found: p.found }),
            badge: self.badge.as_ref().map(words),
            sections: self
                .sections
                .iter()
                .map(|s| Section {
                    title: words(&s.title),
                    rows: s.rows.iter().map(|r| Row { label: words(&r.label), raw_key: short(&r.raw_key), value: value(&r.value), change: r.change, source: r.source }).collect(),
                    note: s.note.as_ref().map(words),
                })
                .collect(),
            warnings: self.warnings.iter().map(|w| Warning { level: w.level, text: words(&w.text) }).collect(),
            reason_title: self.reason_title.as_ref().map(words),
            cards: self
                .cards
                .iter()
                .map(|c| SecretCard {
                    mount: clean_text(&c.mount, LINE, false),
                    path: clean_text(&c.path, LINE, false),
                    base: c.base,
                    writes: c.writes,
                    before: shown_json(&c.before),
                    after: shown_json(&c.after),
                    notes: c.notes.iter().map(words).collect(),
                    // Steps name keys as the JSON above shows them: one identity per row (C5).
                    opened: c.opened.iter().map(shown_json).collect(),
                    sets: c.sets.iter().map(shown_json).collect(),
                    before_order: key_order(&c.before),
                    after_order: key_order(&c.after),
                })
                .collect(),
            note: self.note.as_ref().map(words),
        }
    }
}

/// A card's JSON shown exactly: a character that would not show (zero-width, bidi, soft hyphen, DEL, C1 controls) is
/// written as `<U+200B>`, and a `<` that starts the text `<U+` as `<U+003C>`, so the writing is one to one: two keys
/// never fall into one (a real U+200B and the text "<U+200B>" stay apart) and nothing written is hidden
/// (JSON.stringify already escapes C0 controls). Applied once (`cleaned`). Nothing is cut: a secret is at most 1 MiB
/// (`check_data`).
pub(crate) fn shown_json(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(shown_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(shown_json).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (shown_text(k), shown_json(x))).collect()),
        other => other.clone(),
    }
}

/// Dropped by `clean_text` (hidden or a control) and not a C0 control, which JSON.stringify escapes itself.
fn unseen(c: char) -> bool {
    c >= ' ' && clean_text(c.encode_utf8(&mut [0; 4]), 1, true).is_empty()
}

/// Whether any key or text in `v` passes `test`.
pub(crate) fn any_text(v: &Value, test: &dyn Fn(&str) -> bool) -> bool {
    match v {
        Value::String(s) => test(s),
        Value::Array(items) => items.iter().any(|x| any_text(x, test)),
        Value::Object(m) => m.iter().any(|(k, x)| test(k) || any_text(x, test)),
        _ => false,
    }
}

/// A character `shown_text` writes out as `<U+…>` because it does not show (not a literal `<U+` it escapes).
pub(crate) fn holds_unseen(s: &str) -> bool {
    s.chars().any(unseen)
}

pub(crate) fn shown_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for (i, c) in s.char_indices() {
        if unseen(c) || (c == '<' && s[i + 1..].starts_with("U+")) {
            out.push_str(&format!("<U+{:04X}>", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// Each object in a card's JSON (as stored, before `shown_json`) whose keys the UI's JSON.parse would hold in another
/// order than Vault's (C10): Vault keeps keys sorted as text at every level ("10" before "2"), a JS object puts the
/// index-like ones first in number order, and a key written out by `shown_text` may sort elsewhere. Where it is (steps,
/// keys as shown) and its keys in Vault's order, as shown.
fn key_order(v: &Value) -> Vec<Value> {
    fn walk(v: &Value, at: &mut Vec<Value>, out: &mut Vec<Value>) {
        match v {
            Value::Object(m) => {
                // serde_json's map is sorted as text: Vault's order.
                let vault: Vec<String> = m.keys().map(|k| shown_text(k)).collect();
                // JSON.parse of the shown object: index-like keys first in number order, then the rest as sent (sorted).
                let mut js = vault.clone();
                js.sort();
                js.sort_by_key(|k| if crate::ops::vault::patch::index_like(k) { (0, k.parse::<u64>().unwrap_or(0)) } else { (1, 0) });
                if js != vault {
                    out.push(json!({ "at": at.clone(), "keys": vault }));
                }
                for (k, x) in m {
                    at.push(Value::String(shown_text(k)));
                    walk(x, at, out);
                    at.pop();
                }
            }
            Value::Array(items) => items.iter().enumerate().for_each(|(i, x)| {
                at.push(json!(i));
                walk(x, at, out);
                at.pop();
            }),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(v, &mut Vec::new(), &mut out);
    out
}

// --- shared pieces ------------------------------------------------------------------------------

fn s<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// "CP UAT", "CP", or nothing.
fn place_words(site: Option<&str>, env: Option<&str>) -> Option<String> {
    let words: Vec<&str> = [site, env].into_iter().flatten().collect();
    (!words.is_empty()).then(|| words.join(" "))
}

/// One value as the owner reads it: text as it is, anything else as compact JSON.
pub fn plain(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// A JSON value as a row's value: text, yes / no, a list of plain items, or the rest as code.
pub fn value_of(value: &Value) -> ReadableValue {
    match value {
        Value::Bool(b) => ReadableValue::Bool { value: *b },
        Value::Array(items) if items.iter().all(|i| !i.is_object() && !i.is_array()) => list(items.iter().map(plain)),
        Value::Array(_) | Value::Object(_) => code(serde_json::to_string_pretty(value).unwrap_or_default()),
        other => text(plain(other)),
    }
}

fn truthy(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(b) => Some(*b),
        Value::String(s) if s.eq_ignore_ascii_case("true") => Some(true),
        Value::String(s) if s.eq_ignore_ascii_case("false") => Some(false),
        _ => None,
    }
}

/// One row per argument with the label `labels` gives it (the raw key when it has none), in the arguments' order.
pub fn rows_of(args: &Value, skip: &[&str], labels: fn(&str) -> Option<LocalizedText>) -> Vec<Row> {
    args.as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| !skip.contains(&k.as_str()))
        .map(|(k, v)| row(labels(k).unwrap_or_else(|| t(k.clone(), k.clone())), Some(k), value_of(v)))
        .collect()
}

// --- Jenkins ------------------------------------------------------------------------------------

/// The label of a Jenkins parameter, by the names the company's jobs use.
fn jenkins_label(key: &str) -> LocalizedText {
    let upper = key.to_ascii_uppercase();
    match upper.as_str() {
        "SITE" => t("站点", "Site"),
        "ENV_TYPE" | "ENV" | "ENVIRONMENT" => t("环境", "Environment"),
        "NAMESPACE" => t("泳道（namespace）", "Namespace"),
        "FRONTEND" => t("前端", "Frontend"),
        "BRANCH" => t("分支", "Branch"),
        _ => match upper.strip_suffix("_SERVICES").or_else(|| upper.strip_suffix("_SERVICE")) {
            Some(group) => {
                let group = group.replace('_', " ");
                t(format!("{group} 服务"), format!("{group} services"))
            }
            None => t(key, key),
        },
    }
}

/// A parameter that names what the job deploys: `FRONTEND`, or `SERVICES` / `SERVICES_*` / `*_SERVICES` (`_SERVICE`). A
/// name that says the opposite (SKIP_, EXCLUDE_, NO_) or something else about a service (SERVICE_VERSION, *_VERSION) is
/// not one.
fn deploy_param(key: &str) -> Option<bool> {
    let upper = key.to_ascii_uppercase();
    if ["SKIP_", "EXCLUDE_", "NO_"].iter().any(|p| upper.starts_with(p)) || upper.ends_with("_VERSION") {
        return None;
    }
    if upper == "FRONTEND" || upper.ends_with("_FRONTEND") {
        return Some(true);
    }
    (upper == "SERVICES" || upper == "SERVICE" || upper.starts_with("SERVICES_") || upper.ends_with("_SERVICES") || upper.ends_with("_SERVICE")).then_some(false)
}

fn split_list(text: &str) -> Vec<String> {
    text.split([',', '\n']).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

/// jenkins_trigger: the job, the site and environment read from its SITE / ENV_TYPE parameters, what it deploys
/// (service lists one by one, the frontend yes / no), then every other parameter. `idempotency_key` is left out
/// (it is in the raw view).
pub fn jenkins_trigger(args: &Value) -> Readable {
    let job = s(args, "job").unwrap_or("");
    let params = args.get("parameters").and_then(Value::as_object).cloned().unwrap_or_default();
    let param = |names: &[&str]| params.iter().find(|(k, v)| names.iter().any(|n| k.eq_ignore_ascii_case(n)) && v.is_string());
    let site = param(&["SITE"]);
    let env = param(&["ENV_TYPE", "ENV", "ENVIRONMENT"]);
    let upper = |p: Option<(&String, &Value)>| p.and_then(|(_, v)| v.as_str()).map(|v| v.trim().to_uppercase()).filter(|v| !v.is_empty());
    let (site_word, env_word) = (upper(site), upper(env));
    let derived: Vec<&str> = [site, env].into_iter().flatten().map(|(k, _)| k.as_str()).collect();
    let mut target = vec![row(t("任务", "Job"), Some("job"), text(job))];
    let (mut deploy, mut other) = (Vec::new(), Vec::new());
    let (mut services, mut frontend) = (0usize, false);
    for (key, value) in &params {
        let label = jenkins_label(key);
        let is_place = [site, env].into_iter().flatten().any(|(k, _)| k == key);
        match (deploy_param(key), truthy(value), value.as_str()) {
            // The place chips above already say it (read from these parameters); the raw view keeps them.
            _ if is_place => {}
            (Some(true), Some(yes), _) => {
                frontend |= yes;
                deploy.push(row(label, Some(key), ReadableValue::Bool { value: yes }));
            }
            (Some(false), None, Some(names)) => {
                let names = split_list(names);
                services += names.len();
                deploy.push(row(label, Some(key), list(names)));
            }
            (_, Some(yes), _) => other.push(row(label, Some(key), ReadableValue::Bool { value: yes })),
            _ if key.eq_ignore_ascii_case("NAMESPACE") => target.push(row(label, Some(key), value_of(value))),
            _ => other.push(row(label, Some(key), value_of(value))),
        }
    }
    let place = place_words(site_word.as_deref(), env_word.as_deref());
    let short = job.rsplit('/').next().unwrap_or(job);
    // What it deploys in words, used by the headline and the badge alike ("8 个服务和前端").
    let what = match (services, frontend) {
        (0, false) => None,
        (0, true) => Some(("前端".to_owned(), "the frontend".to_owned())),
        (n, front) => {
            let en = format!("{n} service{}", if n == 1 { "" } else { "s" });
            Some(if front { (format!("{n} 个服务和前端"), format!("{en} and the frontend")) } else { (format!("{n} 个服务"), en) })
        }
    };
    let headline = match (&what, &place) {
        (None, Some(p)) => t(format!("在 {p} 运行 Jenkins 任务 {short}"), format!("Run Jenkins job {short} on {p}")),
        (None, None) => t(format!("运行 Jenkins 任务 {short}"), format!("Run Jenkins job {short}")),
        (Some((zh, en)), Some(p)) => t(format!("在 {p} 部署 {zh}"), format!("Deploy {en} to {p}")),
        (Some((zh, en)), None) => t(format!("部署 {zh}"), format!("Deploy {en}")),
    };
    let mut readable = Readable::new(headline)
        .at(site_word.as_deref(), env_word.as_deref(), (!derived.is_empty()).then(|| derived.join(" / ")).as_deref())
        .section(t("目标", "Target"), target)
        .section(t("要部署什么", "What it deploys"), deploy)
        .section(t("其它参数", "Other parameters"), other);
    if let Some((zh, en)) = what {
        readable = readable
            .badge(t(format!("会部署 {zh}"), format!("Deploys {en}")))
            .warn(Level::Warn, t("会马上开始部署，部署到一半不能撤回", "Starts deploying now; it cannot be undone half way"));
    }
    if derived.is_empty() {
        readable = readable.warn(Level::Info, t("参数里没有写站点和环境", "The parameters name no site or environment"));
    }
    readable
}

/// jenkins_trigger with from_build: the trigger card of what will be sent, the values copied from #N marked as
/// Penguin's (one whose choices could not be read says so), then what differs from #N (the AI's changes marked 改) and
/// what is not copied. Hidden and password values in full: this card is the owner's.
pub fn jenkins_rerun(job: &str, jenkins: &str, plan: &crate::ops::jenkins::rerun::Rerun) -> Readable {
    use crate::ops::jenkins::rerun::State;
    let n = plan.from_build;
    let sent: Map<String, Value> = plan.rows.iter().filter_map(|r| Some((r.name.clone(), Value::String(r.send.clone()?)))).collect();
    let card = jenkins_trigger(&serde_json::json!({ "job": job, "parameters": sent }));
    let state = |key: &str| plan.rows.iter().find(|r| r.name == key).map(|r| r.state);
    let (mut differ, mut left_out) = (Vec::new(), Vec::new());
    for r in &plan.rows {
        let key = Some(r.name.as_str());
        let change = |before: Option<&String>, after: Option<&String>| ReadableValue::Change { before: before.cloned(), after: after.cloned() };
        match r.state {
            State::Override => differ.push(row(jenkins_label(&r.name), key, change(r.old.as_ref(), r.send.as_ref())).changed(RowChange::Change)),
            State::Added => differ.push(row(t(format!("#{n} 之后才加的参数"), format!("Added after #{n}")), key, change(None, r.send.as_ref())).penguin()),
            State::Hidden => differ.push(match &r.send {
                Some(now) => row(t("Jenkins 自己填的值", "Filled in by Jenkins"), key, change(r.old.as_ref(), Some(now))).penguin(),
                None => row(t("Jenkins 自己填的值，开始时再算", "Filled in by Jenkins when the run starts"), key, text(r.old.clone().unwrap_or_default())).penguin(),
            }),
            State::Password => left_out.push(row(t("不带，用任务的默认密码", "Left out: the job's default password"), key, text("")).penguin()),
            State::Removed => left_out.push(row(t("任务里已经没有了，不带", "No longer in the job: left out"), key, text(r.old.clone().unwrap_or_default())).penguin()),
            State::Lost => left_out.push(row(t("Jenkins 没给回这个值，用默认值", "Jenkins does not give this value back: its default"), key, text("")).penguin()),
            State::AddedUnknown => left_out.push(row(t(format!("#{n} 之后才加的，用 Jenkins 的默认值"), format!("Added after #{n}: Jenkins' default")), key, text("")).penguin()),
            _ => {}
        }
    }
    let short = job.rsplit('/').next().unwrap_or(job);
    let mut readable = Readable { headline: t(format!("照 #{n} 重跑：构建 {short}"), format!("Rerun #{n}: build {short}")), place: card.place, badge: card.badge, ..Readable::default() };
    let mut other = None;
    for section in card.sections {
        // Copied values are Penguin's; what is sent otherwise is under what differs.
        let mut rows: Vec<Row> = section
            .rows
            .into_iter()
            .filter_map(|r| match r.raw_key.as_deref().and_then(state) {
                Some(State::Same) => Some(r.penguin()),
                Some(State::Unread) => {
                    let label = t(format!("{}（读不到选项，没检查）", r.label.zh), format!("{} (choices not read: unchecked)", r.label.en));
                    Some(Row { label, ..r }.penguin())
                }
                Some(_) => None,
                None => Some(r),
            })
            .collect();
        if section.title.en == "Target" {
            rows.insert(0, row(t("Jenkins", "Jenkins"), None, text(jenkins)).penguin());
            rows.insert(rows.len().min(2), row(t(RERUN_OF_LABEL.0, RERUN_OF_LABEL.1), None, text(format!("#{n}"))).penguin());
        }
        if section.title.en == "Other parameters" {
            other = Some((section.title, rows));
        } else {
            readable = readable.section(section.title, rows);
        }
    }
    readable = readable.section(t(format!("和 #{n} 不一样"), format!("Not as in #{n}")), differ).section(t("带不上", "Not copied"), left_out);
    if let Some((title, rows)) = other {
        readable = readable.section(title, rows);
    }
    readable.warnings = card.warnings;
    let k = plan.rows.iter().filter(|r| r.state == State::Override).count();
    readable = readable.warn(Level::Info, t(format!("这些值是 Penguin 从 #{n} 读的，不是 AI 给的。AI 改了 {k} 项（标了「改」）。"), format!("Penguin read these values from #{n}; the AI did not supply them. The AI changed {k} (marked).")));
    if plan.rows.iter().any(|r| r.state == State::Password) {
        // A safety fact, so 注意 (on the popup's first screen), not a 提示 folded into 详情.
        readable = readable.warn(
            Level::Warn,
            t(format!("密码不带：Penguin 读不到 #{n} 用的密码，Jenkins 会用任务里设的默认密码（没设就是空的）。"), format!("Passwords are left out: Penguin cannot read the ones #{n} used, so Jenkins uses the job's default (empty if none is set).")),
        );
    }
    readable
}

/// jenkins_abort: which job and which build.
pub fn jenkins_abort(args: &Value) -> Readable {
    let job = s(args, "job").unwrap_or("");
    let build = args.get("build").and_then(Value::as_u64).unwrap_or(0);
    let short = job.rsplit('/').next().unwrap_or(job);
    Readable::new(t(format!("中止 Jenkins 任务 {short} 的第 {build} 次构建"), format!("Abort build #{build} of Jenkins job {short}")))
        .section(t("目标", "Target"), vec![row(t("任务", "Job"), Some("job"), text(job)), row(t("构建编号", "Build"), Some("build"), text(format!("#{build}")))])
        .warn(Level::Warn, t("中止后，这次构建做到一半的部署不会再继续", "A deployment this build has started stops half way"))
}

// --- Argo CD ------------------------------------------------------------------------------------

/// argocd_sync, argocd_sync_resource, argocd_restart, argocd_restart_pod and argocd_rollback.
pub fn argocd(name: &str, args: &Value) -> Readable {
    let (site, env) = (s(args, "site"), s(args, "env"));
    let at = place_words(site, env).map(|p| (format!("在 {p} "), format!(" on {p}"))).unwrap_or_default();
    let app = s(args, "app").unwrap_or("");
    let opt = |key: &str, label: LocalizedText| s(args, key).map(|v| row(label, Some(key), text(v)));
    let app_row = row(t("应用", "Application"), Some("app"), text(app));
    let resource_rows = || {
        [opt("kind", t("类型", "Kind")), opt("resource", t("名字", "Name")), opt("group", t("API 组", "API group")), opt("namespace", t("命名空间", "Namespace"))]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
    };
    let readable = match name {
        "argocd_sync" | "argocd_sync_resource" => {
            let one = name == "argocd_sync_resource";
            let revision = s(args, "revision").map(|r| row(t("同步到的版本", "Revision"), Some("revision"), text(r)));
            let what = if one {
                let res = format!("{} {}", s(args, "kind").unwrap_or(""), s(args, "resource").unwrap_or("")).trim().to_owned();
                t(format!("{}同步 Argo CD 应用 {app} 里的 {res}", at.0), format!("Sync {res} of Argo CD application {app}{}", at.1))
            } else {
                t(format!("{}同步 Argo CD 应用 {app}", at.0), format!("Sync Argo CD application {app}{}", at.1))
            };
            let mut rows = vec![app_row];
            if one {
                rows.extend(resource_rows());
            }
            let named = revision.is_some();
            rows.extend(revision);
            let mut readable = Readable::new(what)
                .badge(t("会更新应用", "Updates the application"))
                .section(t("目标", "Target"), rows)
                .warn(Level::Warn, t("会马上更新正在运行的应用", "Updates the running application right away"));
            if !named {
                readable = readable.warn(Level::Warn, t("没指定版本：同步到应用自己设定的版本", "No revision given: syncs to the application's own target revision"));
            }
            readable.warn(Level::Info, t("不会删除多余的资源（prune 关）", "Nothing extra is deleted (prune off)"))
        }
        "argocd_restart" => {
            let res = format!("{} {}", s(args, "kind").unwrap_or(""), s(args, "resource").unwrap_or("")).trim().to_owned();
            let mut rows = vec![app_row];
            rows.extend(resource_rows());
            Readable::new(t(format!("{}滚动重启 {res}", at.0), format!("Rolling restart of {res}{}", at.1)))
                .section(t("目标", "Target"), rows)
                .warn(Level::Warn, t("滚动重启：新的副本起来后旧的才停", "Rolling restart: old replicas stop once new ones are up"))
        }
        "argocd_restart_pod" => {
            let pod = s(args, "pod").unwrap_or("");
            let rows = [Some(app_row), opt("pod", t("Pod", "Pod")), opt("namespace", t("命名空间", "Namespace"))].into_iter().flatten().collect();
            Readable::new(t(format!("{}重启 Pod {pod}", at.0), format!("Restart pod {pod}{}", at.1)))
                .section(t("目标", "Target"), rows)
                .warn(Level::Warn, t("这个 Pod 会被删掉，系统再拉起一个新的", "This pod is deleted and a new one is started"))
        }
        _ => {
            let id = args.get("id").map(plain).unwrap_or_default();
            Readable::new(t(format!("{}把 Argo CD 应用 {app} 回滚到历史记录 {id}", at.0), format!("Roll Argo CD application {app} back to history {id}{}", at.1)))
                .section(t("目标", "Target"), vec![app_row, row(t("回到的历史记录", "History id"), Some("id"), text(id))])
                .warn(Level::Warn, t("应用会换回那次部署的版本，之后的改动不再生效", "The application goes back to that deployment; later changes stop applying"))
        }
    };
    readable.at(site, env, None)
}

// --- Vault --------------------------------------------------------------------------------------

/// vault_write: every key that is added, changed or removed (the data replaces the whole secret), values in full,
/// then the keys that stay. `current` is the secret as Penguin read it for the dialog (`""`: not read; `"{}"`: none
/// yet, a create).
pub fn vault_write(args: &Value, current: &str) -> Readable {
    let (site, env) = (s(args, "site"), s(args, "env"));
    let path = format!("{}/{}", s(args, "mount").unwrap_or(""), s(args, "path").unwrap_or(""));
    let empty = Map::new();
    let next = args.get("data").and_then(Value::as_object).unwrap_or(&empty);
    let now: Option<Map<String, Value>> = serde_json::from_str(current).ok();
    let target = vec![
        row(t("路径", "Path"), Some("path"), text(&path)),
        row(t("基于第几版", "Based on version"), Some("cas"), text(args.get("cas").map(plain).unwrap_or_default())),
    ];
    let at = place_words(site, env);
    let Some(now) = now else {
        let rows = next.iter().map(|(k, v)| row(t(k.clone(), k.clone()), Some(k), text(plain(v)))).collect();
        return Readable::new(match &at {
            Some(p) => t(format!("在 {p} 写 Vault 的 {path}"), format!("Write Vault {path} on {p}")),
            None => t(format!("写 Vault 的 {path}"), format!("Write Vault {path}")),
        })
        .at(site, env, None)
        .badge(t("整份替换", "Replaces the whole secret"))
        .section(t("目标", "Target"), target)
        .section(t("写入后的全部内容", "Everything after the write"), rows)
        .warn(Level::Warn, t("Penguin 读不到现在的值，没法标出改了哪些、删了哪些", "Penguin could not read the current values, so changes and removals are not marked"));
    };
    let mut keys: Vec<&String> = now.keys().chain(next.keys()).collect();
    keys.sort();
    keys.dedup();
    let (mut changed, mut same, mut removed) = (Vec::new(), Vec::new(), Vec::new());
    let (mut added, mut edited) = (0, 0);
    for key in keys {
        let label = t(key.clone(), key.clone());
        match (now.get(key), next.get(key)) {
            (None, Some(v)) => {
                added += 1;
                changed.push(row(label, Some(key), ReadableValue::Change { before: None, after: Some(plain(v)) }).changed(RowChange::Add));
            }
            (Some(b), None) => {
                removed.push(key.clone());
                changed.push(row(label, Some(key), ReadableValue::Change { before: Some(plain(b)), after: None }).changed(RowChange::Remove));
            }
            (Some(b), Some(a)) if b != a => {
                edited += 1;
                changed.push(row(label, Some(key), ReadableValue::Change { before: Some(plain(b)), after: Some(plain(a)) }).changed(RowChange::Change));
            }
            (_, Some(v)) => same.push(row(label, Some(key), text(plain(v)))),
            (None, None) => {}
        }
    }
    let n = removed.len();
    if now.is_empty() {
        // A new secret (an AI's vault_write only creates, `"{}"`): every key is new, nothing is replaced.
        return Readable::new(match &at {
            Some(p) => t(format!("在 {p} 新建 Vault 密钥 {path}，{added} 个键"), format!("Create Vault secret {path} on {p} with {added} key{}", if added == 1 { "" } else { "s" })),
            None => t(format!("新建 Vault 密钥 {path}，{added} 个键"), format!("Create Vault secret {path} with {added} key{}", if added == 1 { "" } else { "s" })),
        })
        .at(site, env, None)
        .badge(t("新的密钥，只新增", "A new secret: adds only"))
        .section(t("目标", "Target"), target)
        .section(t("要写入的键和值", "Keys and values to write"), changed);
    }
    let mut readable = Readable::new(match &at {
        Some(p) => t(
            format!("在 {p} 改 Vault 的 {path}：改 {edited} 个、删 {n} 个、新增 {added} 个"),
            format!("Change Vault {path} on {p}: {edited} changed, {n} removed, {added} added"),
        ),
        None => t(format!("改 Vault 的 {path}：改 {edited} 个、删 {n} 个、新增 {added} 个"), format!("Change Vault {path}: {edited} changed, {n} removed, {added} added")),
    })
    .at(site, env, None)
    .badge(t("整份替换", "Replaces the whole secret"))
    .section(t("目标", "Target"), target)
    .section(t("改了什么", "What changes"), changed)
    .section(t("保持不变", "Unchanged"), same);
    if !removed.is_empty() {
        let keys = removed.join("、");
        readable = readable.warn(
            Level::Danger,
            t(format!("整份替换：没写的键会被删掉：{keys}"), format!("The whole secret is replaced; keys not written are removed: {}", removed.join(", "))),
        );
    }
    readable
}

/// vault_copy_to_keychain: where the value is read, where it is saved, and where signed requests go.
pub fn vault_copy(args: &Value, target_site: &str, target_env: &str, service: &str, addresses: &[String], replacing: bool) -> Readable {
    let (site, env) = (s(args, "site"), s(args, "env"));
    let from = vec![
        row(t("站点环境", "Site and environment"), None, text(place_words(site, env).unwrap_or_default())),
        row(t("路径", "Path"), Some("path"), text(format!("{}/{}", s(args, "mount").unwrap_or(""), s(args, "path").unwrap_or("")))),
        row(t("字段", "Field"), Some("field"), text(s(args, "field").unwrap_or(""))),
    ];
    let mut into = vec![
        row(t("站点环境", "Site and environment"), Some("target"), text(format!("{target_site} {target_env}"))),
        row(t("签名身份（服务）", "Signing identity (service)"), Some("target.service"), text(service)),
    ];
    into.push(row(t("签名请求会发到", "Signed requests go to"), None, list(addresses.iter().cloned())).penguin());
    let mut readable = Readable::new(t(
        format!("把 Vault 里的一个密钥复制到 Penguin，作为 {target_site} {target_env} 的请求签名密钥"),
        format!("Copy a key from Vault into Penguin as the signing key of {target_site} {target_env}"),
    ))
    .at(site, env, None)
    .section(t("从哪里读", "Read from"), from)
    .section(t("存到哪里", "Saved to"), into)
    .warn(Level::Info, t("值由 Penguin 直接读取保存，不会给 AI 看", "Penguin reads and saves the value itself; the AI never sees it"));
    if replacing {
        readable = readable.warn(Level::Danger, t(format!("会替换 {service} 已保存的签名密钥，旧密钥找不回"), format!("Replaces the signing key saved for {service}; the old key cannot be recovered")));
    }
    readable
}

/// vault_read_values: which secret and which keys, and the way it is read (`way`, as the read will go). Never a value:
/// nothing is read before the owner answers.
pub fn vault_read_values(args: &Value, way: Option<&crate::ops::platform::capability::Via>) -> Readable {
    let mut rows = vec![
        row(t("挂载点", "Mount"), Some("mount"), text(s(args, "mount").unwrap_or(""))),
        row(t("路径", "Path"), Some("path"), text(s(args, "path").unwrap_or(""))),
    ];
    if let Some(version) = args.get("version").and_then(Value::as_u64) {
        rows.push(row(t("版本", "Version"), Some("version"), text(version.to_string())));
    }
    rows.push(row(t("键", "Keys"), Some("keys"), list(args.get("keys").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str))));
    let place = place_words(s(args, "site"), s(args, "env")).unwrap_or_default();
    // The sentence over the popup's three cells: which secret and how many keys, not only the verb the 动作 cell says.
    let path = format!("{}/{}", s(args, "mount").unwrap_or(""), s(args, "path").unwrap_or(""));
    let n = args.get("keys").and_then(Value::as_array).map_or(0, Vec::len);
    let (zh_at, en_at) = if place.is_empty() { (String::new(), String::new()) } else { (format!("在 {place} "), format!(" on {place}")) };
    let card = Readable::new(t(format!("{zh_at}读取 Vault 里 {path} 的 {n} 个值"), format!("Read {n} value{} of Vault {path}{en_at}", if n == 1 { "" } else { "s" })))
        .at(s(args, "site"), s(args, "env"), None)
        .section(t("要读的内容", "What will be read"), rows)
        .warn(Level::Warn, t("你同意后，AI 会看到这些键的值", "If you approve, the AI will see the values of these keys"));
    // The permission is the site's, the reach is the credential that reads: nothing ties the mount the AI names to a
    // site. A safety fact: 注意, on the first screen (the platform's 平台环境 also under the 环境 cell).
    match way {
        Some(crate::ops::platform::capability::Via::Platform(link)) => {
            let to = format!("{} / {} / {}", link.site, link.project, link.env);
            card.platform_row(link).warn(Level::Warn, t(format!("经过平台读：用平台令牌读平台环境 {to}；挂载点和路径是 AI 指定的"), format!("Read through the platform with the platform token, at platform environment {to}; the mount and path are the AI's choice")))
        }
        _ => card.warn(Level::Warn, t(format!("用 {place} 保存的 Vault 登录来读；挂载点和路径是 AI 指定的"), format!("Read with the Vault login saved for {place}; the mount and path are the AI's choice"))),
    }
}

// --- Client packages ----------------------------------------------------------------------------

pub fn install_package(protocol: &str, spec: &str) -> Readable {
    Readable::new(t(format!("给 Client 安装 npm 包 {spec}"), format!("Install npm package {spec} for the Client")))
        .section(
            t("安装什么", "What is installed"),
            vec![row(t("包和版本", "Package and version"), Some("packageSpec"), code(spec)), row(t("装到哪类", "Protocol"), Some("protocol"), text(protocol))],
        )
        .warn(Level::Warn, t("已装的同名包会换成这个版本，装好后 Client 自动刷新", "An installed package of the same name is replaced by this version; the Client refreshes"))
}

// --- Sites --------------------------------------------------------------------------------------

fn site_label(key: &str) -> Option<LocalizedText> {
    Some(match key {
        "key" | "site" => t("站点", "Site"),
        "previous_key" => t("原来的站点名", "Previous site name"),
        "env" => t("环境", "Environment"),
        "previous_env" => t("原来的环境名", "Previous environment name"),
        "vault_url" => t("Vault 地址", "Vault address"),
        "argo_url" => t("Argo CD 地址", "Argo CD address"),
        "connection_id" => t("Pulsar 连接", "Pulsar connection"),
        "mount" => t("挂载点", "Mount"),
        "logstores" => t("日志库", "Logstores"),
        "labels" => t("Grafana 标签", "Grafana labels"),
        "project" => t("SLS 项目", "SLS project"),
        "url" => t("Jenkins 地址", "Jenkins address"),
        "sites" => t("站点", "Sites"),
        _ => return None,
    })
}

/// A Sites tool in words. `diff` is the address change the dialog shows (`sites_tools::address_diff`): Jenkins as one
/// address, an environment as "Vault: …\nArgo CD: …" lines.
pub fn sites(tool: &str, args: &Value, diff: Option<&(String, String)>) -> Readable {
    let (site, env) = (s(args, "site").or(s(args, "key")), s(args, "env"));
    let at = place_words(site, env).unwrap_or_default();
    let count = |key: &str| args.get(key).and_then(Value::as_array).map_or(0, Vec::len);
    let headline = match tool {
        "sites_list" => t("查看站点列表", "Read the site list"),
        "jenkins_url_get" => t("查看共享的 Jenkins 地址", "Read the shared Jenkins address"),
        "platform_status" => t("查看平台连接的状态", "Read the platform connection's state"),
        "sites_upsert" => match s(args, "previous_key") {
            Some(from) if Some(from) != site => t(format!("把站点 {from} 改名为 {at}"), format!("Rename site {from} to {at}")),
            _ => t(format!("新增或保存站点 {at}"), format!("Add or save site {at}")),
        },
        "site_env_upsert" => match s(args, "previous_env") {
            Some(from) if Some(from) != env => t(
                format!("把站点 {} 的环境 {from} 改名为 {}", site.unwrap_or(""), env.unwrap_or("")),
                format!("Rename environment {from} of site {} to {}", site.unwrap_or(""), env.unwrap_or("")),
            ),
            _ => t(format!("新增或修改环境 {at}"), format!("Add or change environment {at}")),
        },
        "sites_pulsar_bind" => match site {
            Some(_) => t(format!("把 Pulsar 连接绑定到 {at}"), format!("Bind a Pulsar connection to {at}")),
            None => t("解除 Pulsar 连接的站点绑定", "Unbind a Pulsar connection from its site"),
        },
        "vault_default_mount_set" => t(format!("设置 {at} 的 Vault 默认挂载点"), format!("Set the default Vault mount of {at}")),
        "site_env_sls_add" => t(format!("给 {at} 加 {} 个 SLS 日志库", count("logstores")), format!("Add {} SLS logstores to {at}", count("logstores"))),
        "site_env_grafana_add" => t(format!("给 {at} 加 {} 个 Grafana 标签", count("labels")), format!("Add {} Grafana labels to {at}", count("labels"))),
        "sls_default_project_set" => t("设置 SLS 默认项目", "Set the default SLS project"),
        "jenkins_url_set" => t("修改共享的 Jenkins 地址", "Change the shared Jenkins address"),
        "platform_route_set" => t(format!("设置 {at} 的平台环境，以及 Vault、Argo CD 是否经过平台"), format!("Set the platform environment of {at}, and whether its Vault and Argo CD go through the platform")),
        "sites_merge" => t(format!("导入 {} 个站点（已有的不动）", count("sites")), format!("Import {} sites (existing ones are kept)", count("sites"))),
        other => t(format!("修改站点设置（{other}）"), format!("Change site settings ({other})")),
    };
    let mut rows = rows_of(args, &["logstores", "labels", "sites", "vault_url", "argo_url", "url", "platform_site", "platform_project", "platform_env", "vault_route", "argo_route"], site_label);
    let items = |key: &str, line: fn(&Value) -> String| args.get(key).and_then(Value::as_array).map(|a| a.iter().map(line).collect::<Vec<_>>());
    if let Some(stores) = items("logstores", |l| {
        let base = format!("{}/{}", l["project"].as_str().unwrap_or(""), l["logstore"].as_str().unwrap_or(""));
        l["region"].as_str().map_or(base.clone(), |r| format!("{base}（{r}）"))
    }) {
        rows.push(row(t("日志库", "Logstores"), Some("logstores"), list(stores)));
    }
    if let Some(labels) = items("labels", |l| format!("{} = {}", l["name"].as_str().unwrap_or(""), l["value"].as_str().unwrap_or(""))) {
        rows.push(row(t("Grafana 标签", "Grafana labels"), Some("labels"), list(labels)));
    }
    if let Some(sites) = items("sites", |s| format!("{}（{} 个环境）", s["key"].as_str().unwrap_or(""), s["environments"].as_array().map_or(0, Vec::len))) {
        rows.push(row(t("站点", "Sites"), Some("sites"), list(sites)));
    }
    // platform_route_set: the 平台环境 and each system's way, before (`sites_tools::route_diff`, when compared) and after.
    let mut ways = Vec::new();
    if tool == "platform_route_set" {
        let was = |i: usize| diff.and_then(|(now, _)| now.lines().nth(i)).and_then(|l| l.split_once(": ")).map(|(_, v)| v.to_owned());
        let link = [s(args, "platform_site"), s(args, "platform_project"), s(args, "platform_env")].into_iter().collect::<Option<Vec<_>>>().map(|v| v.join(" / ")).unwrap_or_default();
        let before = was(0);
        let linked = row(t("平台环境", "Platform environment"), Some("platform_env"), ReadableValue::Change { before: before.as_deref().and_then(some), after: some(&link) });
        ways.push(match &before {
            Some(b) if *b != link => linked.changed(change_of(b, &link)),
            _ => linked,
        });
        for (i, name, key) in [(1, "Vault", "vault_route"), (2, "Argo CD", "argo_route")] {
            let after = s(args, key).unwrap_or("direct");
            let way = row(t(format!("{name} 经过平台"), format!("{name} through the platform")), Some(key), ReadableValue::Bool { value: after == "platform" });
            ways.push(if was(i).is_some_and(|b| b != after) { way.changed(RowChange::Change) } else { way });
        }
    }
    let mut addresses = Vec::new();
    match diff {
        _ if tool == "platform_route_set" => {}
        Some((now, next)) if tool == "jenkins_url_set" => {
            addresses.push(row(t("Jenkins 地址", "Jenkins address"), Some("url"), ReadableValue::Change { before: some(now), after: some(next) }).changed(change_of(now, next)));
        }
        Some((now, next)) => {
            for (b, a) in now.lines().zip(next.lines()) {
                let (name, before) = b.split_once(": ").unwrap_or((b, ""));
                let after = a.split_once(": ").map_or("", |(_, v)| v);
                let key = if name.starts_with("Vault") { "vault_url" } else { "argo_url" };
                if before != after {
                    addresses.push(row(t(format!("{name} 地址"), format!("{name} address")), Some(key), ReadableValue::Change { before: some(before), after: some(after) }).changed(change_of(before, after)));
                }
            }
        }
        None => {
            // Not compared (refused anyway, or no database): what the call sets, as given.
            for key in ["vault_url", "argo_url", "url"] {
                if let Some(v) = args.get(key) {
                    let r = row(site_label(key).unwrap_or_default(), Some(key), if v.is_null() { ReadableValue::Change { before: None, after: None } } else { value_of(v) });
                    rows.push(if v.is_null() { r.changed(RowChange::Remove) } else { r });
                }
            }
        }
    }
    let moved = !addresses.is_empty();
    let mut readable = Readable::new(headline).at(site, env, None).section(t("要改什么", "What changes"), rows).section(t("地址", "Addresses"), addresses);
    if !ways.is_empty() {
        readable = readable.section(t("经过平台", "Through the platform"), ways).warn(
            Level::Info,
            t("平台不做的操作仍用直连；这里未添加直连时，这些操作会被拒绝", "What the platform does not do still goes direct; with no direct connection added here, those are refused"),
        );
    }
    if moved {
        readable = readable.warn(Level::Info, t("凭据还绑在旧地址上，要在设置里为新地址重新保存", "Credentials stay with the old address until saved again for the new one in Settings"));
    }
    readable
}

fn some(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_owned())
}

fn change_of(before: &str, after: &str) -> RowChange {
    match (before.is_empty(), after.is_empty()) {
        (true, _) => RowChange::Add,
        (_, true) => RowChange::Remove,
        _ => RowChange::Change,
    }
}

// --- Settings -----------------------------------------------------------------------------------

fn settings_label(key: &str) -> Option<LocalizedText> {
    Some(match key {
        "theme" => t("主题", "Theme"),
        "userName" => t("名字", "Name"),
        "language" => t("语言", "Language"),
        "defaultWebTransport" => t("默认传输方式", "Default web transport"),
        "clientHistorySize" => t("Client 历史条数", "Client history size"),
        "restHistorySize" => t("REST 历史条数", "REST history size"),
        "defaultHeaders" => t("默认请求头", "Default headers"),
        "tenant" => t("租户", "Tenant"),
        "namespace" => t("命名空间", "Namespace"),
        "timeoutMs" => t("超时（毫秒）", "Timeout (ms)"),
        "tlsVerify" => t("校验 TLS 证书", "Verify TLS"),
        "wrap" => t("自动换行", "Wrap lines"),
        "timeFormat" => t("时间格式", "Time format"),
        "json" => t("JSON 显示", "JSON view"),
        "colour" => t("颜色", "Colour"),
        "appLogs" => t("应用日志", "App logs"),
        "hiddenTags" => t("隐藏的标签", "Hidden tags"),
        "layout" => t("布局", "Layout"),
        "base" => t("基准站点", "Base site"),
        "aliases" => t("站点别名", "Site aliases"),
        "ignored" => t("忽略的项", "Ignored"),
        "on" => t("防止休眠", "Prevent sleep"),
        "service" => t("签名身份（服务）", "Signing identity (service)"),
        "renameFrom" => t("原来的服务名", "Previous service name"),
        "key" => t("签名密钥", "Signing key"),
        "site" => t("站点", "Site"),
        "env" => t("环境", "Environment"),
        _ => return None,
    })
}

/// Each leaf that differs between `before` and `after`, as "a.b.c" with its two values (a list is one leaf).
fn changed_leaves(path: &str, before: Option<&Value>, after: Option<&Value>, out: &mut Vec<(String, Option<String>, Option<String>)>) {
    // A group that is new or gone entirely (a protocol's first header) lists its names one by one too.
    let none = Value::Object(Map::new());
    let (before, after) = match (before, after) {
        (None, Some(a @ Value::Object(_))) => (Some(&none), Some(a)),
        (Some(b @ Value::Object(_)), None) => (Some(b), Some(&none)),
        other => other,
    };
    match (before, after) {
        (Some(Value::Object(b)), Some(Value::Object(a))) => {
            let mut keys: Vec<&String> = b.keys().chain(a.keys()).collect();
            keys.sort();
            keys.dedup();
            for k in keys {
                let p = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                changed_leaves(&p, b.get(k), a.get(k), out);
            }
        }
        (b, a) if b != a => {
            let shown = |v: Option<&Value>| v.map(|v| match v {
                Value::Array(items) => items.iter().map(plain).collect::<Vec<_>>().join("、"),
                other => plain(other),
            });
            out.push((path.to_owned(), shown(b), shown(a)));
        }
        _ => {}
    }
}

/// A settings change in words: only what differs between the group now and after (`diff`); without a diff (the call
/// is refused anyway, or the group could not be read) the arguments as given.
pub fn settings(title: LocalizedText, args: &Value, diff: Option<&(String, String)>) -> Readable {
    // The headline names the settings page already.
    let readable = Readable::new(title);
    let parsed = diff.and_then(|(b, a)| Some((serde_json::from_str::<Value>(b).ok()?, serde_json::from_str::<Value>(a).ok()?)));
    let Some((before, after)) = parsed else {
        return readable.section(t("要改什么", "What changes"), rows_of(args, &[], settings_label));
    };
    let mut leaves = Vec::new();
    changed_leaves("", Some(&before), Some(&after), &mut leaves);
    let rows = leaves
        .into_iter()
        .map(|(path, b, a)| {
            let (top, rest) = path.split_once('.').unwrap_or((&path, ""));
            let base = settings_label(top).unwrap_or_else(|| t(top, top));
            let label = if rest.is_empty() { base } else { t(format!("{} · {}", base.zh, rest.replace('.', " · ")), format!("{} · {}", base.en, rest.replace('.', " · "))) };
            let change = match (&b, &a) {
                (None, _) => RowChange::Add,
                (_, None) => RowChange::Remove,
                _ => RowChange::Change,
            };
            row(label, Some(&path), ReadableValue::Change { before: b, after: a }).changed(change)
        })
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return readable.warn(Level::Info, t("和现在的设置一样，没有变化", "Same as the current settings; nothing changes"));
    }
    readable.section(t("改了什么", "What changes"), rows)
}

// --- The popup's first screen: three facts (环境 / 服务·对象 / 动作) for every tool -------------------------------
// Owner 2026-12-24: 「我只是要知道重点罢了：什么环境，什么服务，什么 action」. One rule for every tool, here; the dialog
// only draws it (`AiConfirmHost.tsx`). Built from the cleaned summary, so it holds nothing the summary does not.

/// One cell: its name, the big value, a small line, and whether the AI said it or Penguin knows it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub label: LocalizedText,
    pub value: LocalizedText,
    pub sub: Option<LocalizedText>,
    pub source: Source,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
    /// The call as one sentence, without the place: the 环境 cell right under it says that.
    pub sentence: LocalizedText,
    /// Site and env as chips in the 环境 cell; empty: the cell shows `place.value` (a Pulsar connection, 不分站点).
    pub chips: Vec<String>,
    pub place: Fact,
    pub object: Fact,
    pub action: Fact,
    /// What the operation IS, on the first screen: every change (old → new, values in full), every list (services,
    /// keys), a body (a message, a request body, a new key) and the branch / revision. The rest is in the details.
    pub strip: Vec<Row>,
}

/// What each tool does, as the 动作 cell says it. ONE table: every tool that can ask the owner has its verb here
/// (`every_tool_that_asks_has_a_verb`); `jenkins_rerun` is jenkins_trigger with `from_build`, `jenkins_receipt` one
/// whose idempotency key was used already (nothing is started).
pub const VERBS: &[(&str, &str, &str)] = &[
    ("argocd_sync", "同步", "Sync"),
    ("argocd_sync_resource", "同步一个资源", "Sync one resource"),
    ("argocd_restart", "滚动重启", "Rolling restart"),
    ("argocd_restart_pod", "重启这个 Pod", "Restart this pod"),
    ("argocd_rollback", "回滚", "Roll back"),
    ("jenkins_trigger", "构建", "Build"),
    ("jenkins_rerun", "重新构建", "Rebuild"),
    ("jenkins_receipt", "取回上次的结果", "Get the earlier result"),
    ("jenkins_abort", "停止构建", "Stop the build"),
    ("vault_write", "新建 Vault 密钥", "Create a Vault secret"),
    ("vault_patch", "改 Vault 的值", "Change Vault values"),
    ("vault_read_values", "读取 Vault 的值", "Read Vault values"),
    ("vault_copy_to_keychain", "复制密钥到 Penguin", "Copy a key into Penguin"),
    ("broker_send_execute", "发消息", "Send a message"),
    ("broker_send_prepare", "准备一次发送", "Prepare a send"),
    ("broker_send_cancel", "取消准备好的发送", "Cancel a prepared send"),
    ("broker_resolve_send", "处理结果不明的发送", "Settle a send of unknown outcome"),
    ("broker_save_connection", "保存 Pulsar 连接", "Save a Pulsar connection"),
    ("broker_archive_connection", "归档 Pulsar 连接", "Archive a Pulsar connection"),
    ("broker_set_masks", "改脱敏规则", "Change masking rules"),
    ("broker_stop_sending", "停止发送", "Stop sending"),
    ("broker_resume_sending", "恢复发送", "Resume sending"),
    ("broker_create_topic", "创建 topic", "Create a topic"),
    ("broker_open_idle_topic", "打开空闲 topic", "Open an idle topic"),
    ("install_package", "安装 npm 包", "Install an npm package"),
    ("client_call", "调用接口", "Call a method"),
    ("client_http_call", "调用接口", "Call a method"),
    ("client_call_signed", "带签名调用接口", "Signed call"),
    ("client_http_abort", "取消调用", "Cancel a call"),
    ("client_saved_request_save", "保存请求", "Save a request"),
    ("client_saved_request_rename", "重命名请求", "Rename a request"),
    ("rest_send", "发请求", "Send a request"),
    ("rest_send_with_secrets", "带保存的凭据发请求", "Send with stored credentials"),
    ("rest_project_create", "新建 REST 项目", "Create a REST project"),
    ("rest_project_update", "改 REST 项目", "Change a REST project"),
    ("rest_collection_create", "新建集合", "Create a collection"),
    ("rest_collection_update", "改集合", "Change a collection"),
    ("rest_request_create", "新建请求", "Create a request"),
    ("rest_request_update", "改请求", "Change a request"),
    ("rest_import_curl", "导入 curl", "Import a curl command"),
    ("rest_cookie_save", "保存 cookie", "Save a cookie"),
    ("sites_upsert", "新增或改站点", "Add or change a site"),
    ("site_env_upsert", "新增或改环境", "Add or change an environment"),
    ("vault_default_mount_set", "设 Vault 默认挂载点", "Set the default Vault mount"),
    ("site_env_sls_add", "加 SLS 日志库", "Add SLS logstores"),
    ("site_env_grafana_add", "加 Grafana 标签", "Add Grafana labels"),
    ("sites_pulsar_bind", "改 Pulsar 连接的绑定", "Change a Pulsar binding"),
    ("platform_route_set", "设直连或经过平台", "Set direct or through the platform"),
    ("sls_default_project_set", "设 SLS 默认项目", "Set the default SLS project"),
    ("jenkins_url_set", "改 Jenkins 地址", "Change the Jenkins address"),
    ("sites_merge", "导入站点", "Import sites"),
    ("settings_appearance_set", "改外观和语言", "Change appearance"),
    ("settings_requests_set", "改请求设置", "Change request settings"),
    ("settings_client_env_set", "改 Client 环境", "Change a Client environment"),
    ("settings_signing_set", "改请求签名", "Change request signing"),
    ("settings_broker_defaults_set", "改 Pulsar 默认设置", "Change Pulsar defaults"),
    ("settings_sls_display_set", "改日志显示", "Change log display"),
    ("settings_structure_report_set", "改结构对比设置", "Change structure report settings"),
    ("prevent_sleep_set", "开关防止休眠", "Turn prevent sleep on or off"),
];

pub fn verb(kind: &str) -> Option<LocalizedText> {
    VERBS.iter().find(|(k, ..)| *k == kind).map(|(_, zh, en)| t(*zh, *en))
}

/// Raw keys that are the point of a call even as one line of text: which revision.
const POINT_KEYS: [&str; 1] = ["revision"];

fn same(text: impl Into<String>) -> LocalizedText {
    let text = text.into();
    t(text.clone(), text)
}

/// A value as one string for a cell: text and code as they are, a list joined; anything else none.
fn cell_text(value: &ReadableValue) -> Option<String> {
    match value {
        ReadableValue::Text { text } | ReadableValue::Code { text } => Some(text.trim().to_owned()).filter(|s| !s.is_empty()),
        ReadableValue::List { items } if !items.is_empty() => Some(items.join(", ")),
        _ => None,
    }
}

/// `summary.target` without its place ("CP × UAT", or a part made only of the place's words) and module ("Vault",
/// "Argo CD"…) parts; empty when nothing else is left. Never split on "/": a path or job stays whole.
fn target_rest(target: &str, chips: &[String]) -> String {
    const MODULES: [&str; 6] = ["Vault", "Argo CD", "Jenkins", "Grafana", "SLS", "Client"];
    let place_word = |p: &str| p.split_whitespace().all(|w| chips.iter().any(|c| c == w));
    let parts: Vec<&str> = target.split(" · ").map(str::trim).filter(|p| !p.is_empty() && !p.contains(" × ") && !MODULES.contains(p) && !place_word(p)).collect();
    // Nothing left (only the place, or only a module): empty, and the caller says the call's title instead.
    parts.join(" · ")
}

/// The headline without "在 CP UAT " / " on CP UAT" / " to CP UAT": the 环境 cell says it.
fn without_place(headline: &LocalizedText, chips: &[String]) -> LocalizedText {
    if chips.is_empty() {
        return headline.clone();
    }
    let p = chips.join(" ");
    let zh = headline.zh.strip_prefix(&format!("在 {p} ")).map_or_else(|| headline.zh.clone(), str::to_owned);
    let en = [" on ", " to "].iter().map(|w| format!("{w}{p}")).find(|w| headline.en.contains(w.as_str())).map_or_else(|| headline.en.clone(), |w| headline.en.replacen(&w, "", 1));
    t(zh, en)
}

const SITES_TOOLS: [&str; 9] =
    ["sites_upsert", "site_env_upsert", "vault_default_mount_set", "site_env_sls_add", "site_env_grafana_add", "sites_pulsar_bind", "sls_default_project_set", "jenkins_url_set", "sites_merge"];

/// Penguin's own rows the cells look for by their words (they have no raw key). One constant for the row and the
/// lookup, so a renamed label cannot silently empty a cell.
pub const CONNECTION_LABEL: (&str, &str) = ("连接", "Connection");
pub const RERUN_OF_LABEL: (&str, &str) = ("照哪次构建", "Rerun of");
/// The row a call through the platform carries (`Readable::through_platform`): on the first screen under 环境.
pub const PLATFORM_LABEL: (&str, &str) = ("经过平台", "Through the platform");

/// Tools that act on no site or environment: for them 「不分站点」 is Penguin's own fact. Any other tool whose place
/// Penguin did not find says so (a Jenkins job, an address or a connection may still decide one). A saved connection's
/// own settings (save, archive, masking rules) and a Pulsar unbind (no site given) are not of a site.
fn placeless(kind: &str) -> bool {
    const TOOLS: [&str; 12] = [
        "install_package",
        "prevent_sleep_set",
        "sls_default_project_set",
        "jenkins_url_set",
        "sites_merge",
        "sites_pulsar_bind",
        "broker_save_connection",
        "broker_archive_connection",
        "broker_set_masks",
        "rest_import_curl",
        "rest_cookie_save",
        "client_http_abort",
    ];
    TOOLS.contains(&kind) || ["settings_", "rest_project_", "rest_collection_", "rest_request_", "client_saved_request_"].iter().any(|p| kind.starts_with(p))
}

/// The three facts and the strip of a request (`tool` as the AI called it; `site`/`env` the request's own).
pub fn facts(tool: &str, site: Option<&str>, env: Option<&str>, summary: &super::ConfirmSummary) -> Facts {
    let readable = summary.readable.as_ref();
    let sections: &[Section] = readable.map_or(&[], |r| r.sections.as_slice());
    let rows: Vec<&Row> = sections.iter().flat_map(|s| &s.rows).collect();
    let by_key = |key: &str| rows.iter().copied().find(|r| r.raw_key.as_deref() == Some(key));
    let value = |key: &str| by_key(key).and_then(|r| cell_text(&r.value));
    let labelled = |label: (&str, &str)| rows.iter().copied().find(|r| r.raw_key.is_none() && r.source == Source::Penguin && r.label.en == label.1).and_then(|r| cell_text(&r.value));
    let kind = match tool {
        "jenkins_trigger" if summary.operation.starts_with("rerun") => "jenkins_rerun",
        // A key used already (`rerun_by_ai`): allowing starts nothing, the AI gets the first answer.
        "jenkins_trigger" if summary.operation.starts_with("receipt") => "jenkins_receipt",
        other => other,
    };
    let jenkins = matches!(kind, "jenkins_trigger" | "jenkins_rerun" | "jenkins_receipt");

    // 环境: the request's own place (what the owner allows), else the one the readable view names (Jenkins: read from
    // SITE / ENV_TYPE). A second ask of a cross-place copy is for the target, so its chips are the target's.
    let given = |v: Option<&str>| v.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let asked: Vec<String> = [given(site), given(env)].into_iter().flatten().collect();
    let (chips, derived, found) = match readable.and_then(|r| r.place.as_ref()) {
        Some(p) => {
            let read: Vec<String> = [p.site.clone(), p.env.clone()].into_iter().flatten().collect();
            if asked.is_empty() || read.iter().map(|w| w.to_lowercase()).eq(asked.iter().map(|w| w.to_lowercase())) {
                (read, p.derived_from.clone(), p.found)
            } else {
                (asked, None, false)
            }
        }
        None => (asked, None, false),
    };
    // A rerun's place is copied by Penguin from #N, unless the AI changed one of those parameters; a place Penguin
    // found itself (a resolved Client call) is its word too.
    let place_keys: Vec<&str> = derived.as_deref().map(|d| d.split(" / ").collect()).unwrap_or_default();
    let ai_moved = rows.iter().any(|r| r.change.is_some() && r.raw_key.as_deref().is_some_and(|k| place_keys.contains(&k)));
    let place_source = if found || (kind == "jenkins_rerun" && !ai_moved) { Source::Penguin } else { Source::Ai };
    // What the call does, without the place: the sentence, and the object cell when nothing else names the thing.
    let headline = readable.map_or_else(|| same(summary.title.clone()), |r| r.headline.clone());
    let sentence = without_place(&headline, &chips);
    let where_ = t("环境", "Where");
    let place = match (&chips[..], labelled(CONNECTION_LABEL)) {
        ([], Some(name)) => Fact { label: where_, value: same(name), sub: Some(t("Pulsar 连接", "Pulsar connection")), source: Source::Penguin },
        ([], None) if placeless(kind) => Fact { label: where_, value: t("不分站点", "Not site specific"), sub: None, source: Source::Penguin },
        // Not "not site specific": the job or the address may well hit one place; Penguin only cannot tell which.
        // A rerun's parameters are Penguin's copy of #N, so that it names no place is Penguin's word too.
        ([], None) => Fact {
            label: where_,
            value: t("看不出", "Not known"),
            sub: Some(if jenkins { t("参数里没写站点和环境", "The parameters name no site or environment") } else { t("Penguin 没认出站点和环境", "Penguin found no site or environment") }),
            // The parameters are their writer's (the AI's, or Penguin's copy of #N); a place not recognised is no one's.
            source: if jenkins { place_source } else { Source::Nobody },
        },
        // A call through the platform says so and names its 平台环境 on the first screen (PLAN D11).
        (words, _) => Fact {
            label: where_,
            value: same(words.join(" ")),
            sub: labelled(PLATFORM_LABEL).map(|to| t(format!("经过平台 · {to}"), format!("Through the platform · {to}"))).or_else(|| derived.map(|d| t(format!("从 {d} 看出来的"), format!("Read from {d}")))),
            source: place_source,
        },
    };

    // 服务 / 对象: the row that names the thing, its context small; the target without place and module otherwise, and
    // when nothing is left of it, the sentence (in both languages: the title is Chinese only).
    let rest = || Some(target_rest(&summary.target, &chips)).filter(|s| !s.is_empty()).map_or_else(|| sentence.clone(), same);
    let source_of = |key: &str| by_key(key).map_or(Source::Ai, |r| r.source);
    let fact = |label: LocalizedText, key: &str, sub: Option<LocalizedText>| Fact {
        label,
        value: value(key).map_or_else(rest, same),
        sub,
        source: source_of(key),
    };
    let app = || value("app").map(|a| t(format!("应用 {a}"), format!("application {a}")));
    // Any case, as `jenkins_trigger` reads it.
    let namespace = || {
        let row = rows.iter().find(|r| r.raw_key.as_deref().is_some_and(|k| k.eq_ignore_ascii_case("NAMESPACE")));
        row.and_then(|r| cell_text(&r.value)).map(|n| t(format!("泳道 {n}"), format!("namespace {n}")))
    };
    let (object, used): (Fact, &[&str]) = match kind {
        "argocd_restart" | "argocd_sync_resource" => {
            let label = if kind == "argocd_restart" { t("服务", "Service") } else { t("资源", "Resource") };
            let context = [value("kind").map(same), app()].into_iter().flatten().collect::<Vec<_>>();
            let sub = (!context.is_empty()).then(|| t(context.iter().map(|c| c.zh.as_str()).collect::<Vec<_>>().join(" · "), context.iter().map(|c| c.en.as_str()).collect::<Vec<_>>().join(" · ")));
            (fact(label, "resource", sub), &["resource", "kind", "app"][..])
        }
        "argocd_restart_pod" => (fact(t("Pod", "Pod"), "pod", app()), &["pod", "app"][..]),
        "argocd_rollback" => (fact(t("应用", "Application"), "app", value("id").map(|id| t(format!("回到历史记录 {id}"), format!("back to history {id}")))), &["app", "id"][..]),
        k if k.starts_with("argocd_") => (fact(t("应用", "Application"), "app", None), &["app"][..]),
        "jenkins_trigger" | "jenkins_receipt" => (fact(t("任务", "Job"), "job", namespace()), &["job", "NAMESPACE"][..]),
        "jenkins_rerun" => {
            let from = labelled(RERUN_OF_LABEL);
            (fact(t("任务", "Job"), "job", from.map(|n| t(format!("照 {n} 重跑"), format!("rerun of {n}")))), &["job", "NAMESPACE"][..])
        }
        "jenkins_abort" => (fact(t("任务", "Job"), "job", value("build").map(|b| t(format!("构建 {b}"), format!("build {b}")))), &["job", "build"][..]),
        "vault_read_values" => {
            let path = match (value("mount"), value("path")) {
                (Some(m), Some(p)) => same(format!("{m}/{p}")),
                _ => rest(),
            };
            let version = value("version").map(|v| t(format!("第 {v} 版"), format!("version {v}")));
            (Fact { label: t("路径", "Path"), value: path, sub: version, source: Source::Ai }, &["mount", "path", "version"][..])
        }
        "vault_write" => (fact(t("路径", "Path"), "path", None), &["path"][..]),
        "vault_copy_to_keychain" => (fact(t("路径", "Path"), "path", value("field").map(|f| t(format!("字段 {f}"), format!("field {f}")))), &["path", "field"][..]),
        "vault_patch" => match readable.map_or(&[][..], |r| r.cards.as_slice()) {
            many @ [first, _, ..] => {
                // The secrets written: one that only checks stays a card but is not counted (C8).
                let n = match many.iter().filter(|c| c.writes).count() {
                    0 => many.len(),
                    w => w,
                };
                let value = if many.iter().all(|c| c.mount == first.mount) { t(format!("{} 下 {n} 个", first.mount), format!("{n} in {}", first.mount)) } else { t(format!("{n} 个"), format!("{n} secrets")) };
                (Fact { label: t("哪些 secret", "Secrets"), value, sub: Some(t("路径在下面", "Paths below")), source: Source::Ai }, &[][..])
            }
            _ => (Fact { label: t("路径", "Path"), value: rest(), sub: None, source: Source::Ai }, &[][..]),
        },
        "install_package" => (fact(t("包", "Package"), "packageSpec", value("protocol").map(|p| t(format!("装到 {p}"), format!("for {p}")))), &["packageSpec", "protocol"][..]),
        "broker_send_execute" => (fact(t("Topic", "Topic"), "topic", value("connectionId").map(|c| t(format!("连接 {c}"), format!("connection {c}")))), &["topic", "connectionId"][..]),
        "rest_send" | "rest_send_with_secrets" | "client_call" | "client_http_call" | "client_call_signed" => {
            (Fact { label: t("地址", "Address"), value: rest(), sub: None, source: Source::Ai }, &[][..])
        }
        k if SITES_TOOLS.contains(&k) => (Fact { label: t("设置", "Settings"), value: t("站点与环境", "Sites and environments"), sub: None, source: Source::Penguin }, &[][..]),
        k if k.starts_with("settings_") || k == "prevent_sleep_set" => (Fact { label: t("设置", "Settings"), value: rest(), sub: None, source: Source::Penguin }, &[][..]),
        _ => (Fact { label: t("对象", "Object"), value: rest(), sub: None, source: Source::Ai }, &[][..]),
    };

    // 动作: the verb of this tool, what the call amounts to small (the badge). A read the owner set to ask: its title.
    let verb_here = match (kind, by_key("on").map(|r| &r.value)) {
        ("prevent_sleep_set", Some(ReadableValue::Bool { value: on })) => Some(if *on { t("打开防止休眠", "Turn prevent sleep on") } else { t("关掉防止休眠", "Turn prevent sleep off") }),
        _ => verb(kind),
    };
    let action = Fact {
        label: t("动作", "Action"),
        value: verb_here.unwrap_or_else(|| t(summary.title.clone(), if summary.operation.is_empty() { summary.title.clone() } else { summary.operation.clone() })),
        sub: if kind == "jenkins_receipt" { Some(t("不会再触发", "Triggers nothing")) } else { readable.and_then(|r| r.badge.clone()) },
        source: Source::Penguin,
    };

    // The strip: what the operation IS. A job's parameters and a settings call's values are each a handful and every
    // one decides what happens, so all of them; elsewhere changes, lists, bodies, the branch and the revision.
    let settings_like = SITES_TOOLS.contains(&kind) || kind.starts_with("settings_") || kind == "prevent_sleep_set";
    let point = |r: &Row| {
        let key = r.raw_key.as_deref().unwrap_or("");
        let place_key = if SITES_TOOLS.contains(&kind) { matches!(key, "site" | "key" | "env") } else { matches!(key, "site" | "env") };
        (r.raw_key.is_some() && (jenkins || (settings_like && !place_key)))
            || (kind == "broker_send_execute" && key == "key" && cell_text(&r.value).is_some())
            || r.change.is_some()
            || POINT_KEYS.contains(&key)
            || key.to_ascii_uppercase().contains("BRANCH")
            || match &r.value {
                ReadableValue::Change { .. } | ReadableValue::Code { .. } => true,
                ReadableValue::List { items } => !items.is_empty(),
                ReadableValue::Text { text } => text.contains('\n'),
                _ => false,
            }
    };
    // A Jenkins parameter name in any case (NAMESPACE); elsewhere exact (a Vault key "PATH" is not the path row).
    let unused = |r: &Row| r.raw_key.as_deref().is_none_or(|k| !used.iter().any(|u| *u == k || (jenkins && u.eq_ignore_ascii_case(k))));
    // vault_patch draws its own first screen: the source cards (its sections) and one card per secret.
    let strip = if readable.is_some_and(|r| !r.cards.is_empty()) { Vec::new() } else { rows.iter().copied().filter(|r| unused(r) && point(r)).cloned().collect() };
    Facts { sentence, chips, place, object, action, strip }
}

/// `{set: {name: value}, remove: [name]}` as rows: each set name with its value, each removed name marked removed.
pub fn set_remove_rows(change: &Value, prefix: &str) -> Vec<Row> {
    let mut rows: Vec<Row> = change["set"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| row(t(k.clone(), k.clone()), Some(format!("{prefix}set.{k}").as_str()), text(plain(v))))
        .collect();
    rows.extend(change["remove"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|k| {
        row(t(k, k), Some(format!("{prefix}remove").as_str()), ReadableValue::Change { before: None, after: None }).changed(RowChange::Remove)
    }));
    rows
}
