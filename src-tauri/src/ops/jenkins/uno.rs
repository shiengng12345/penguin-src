//! Active Choices (uno-choice) parameters, read the way Jenkins' own build form reads them: the build page
//! (`build?delay=0sec`) renders each one and binds it to the page's session (`st:bind`), then the form's script asks
//! the bound parameter for its choices with the referenced parameters' current values: `doUpdate("A=x__LESEP__B=y")`
//! then `getChoicesForUI()` (cascade / choice: `[labels, values]`) or `getChoicesAsStringForUI()` (reference: HTML).
//! Shapes from jenkinsci/active-choices-plugin (index.jelly, UnoChoice.es6) and jenkinsci/stapler (BindTag).
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{json, Map, Value};

use super::{attr, authed, get, is_active_choice, job_segments, at, value_text, ParamDef, Target, SYSTEM};
use crate::ai_bridge::BridgeError;
use crate::ops::http::{self, client};

/// One read of the page and its choices may take this long; parameters not reached by then are left unknown.
const BUDGET: Duration = Duration::from_secs(12);
const CALL_TIMEOUT: Duration = Duration::from_secs(6);
/// The page (its session and bound parameters) is reused this long: opening the form again, a cascade re-read, a trigger.
const PAGE_FOR: Duration = Duration::from_secs(60);
const SEPARATOR: &str = "__LESEP__";

/// What a parameter's rendered HTML asks for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Field {
    /// toggle, select, checklist, text or hidden; None: nothing to fill in.
    pub control: Option<&'static str>,
    pub choices: Vec<String>,
    pub labels: Vec<String>,
    /// What is ticked / selected / typed as rendered.
    pub value: String,
    /// The plugin's own empty `value` box (a reference parameter not set to omit it): Jenkins joins it on, so the
    /// web form sends `x,` and a build stores that.
    pub extra_empty: bool,
    /// Typed into a `<textarea>` (several lines, e.g. a whole env.yaml): its line breaks are part of the value.
    pub multiline: bool,
}

#[derive(Debug, Clone, Default)]
struct PageParam {
    field: Field,
    /// Cascade shape (checkboxes or a multi-select) when the page rendered no choices yet.
    checklist: bool,
    hidden: bool,
    referenced: Vec<String>,
    proxy: Option<String>,
}

#[derive(Debug, Default)]
struct Page {
    params: HashMap<String, PageParam>,
    cookie: String,
    crumb: Option<(String, String)>,
    /// `doUpdate` then `getChoices*` change and read one shared object: two reads of it at once must not interleave.
    /// One lock per bound object, so different lists are asked at once.
    asking: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn tags() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?is)<(/?select|input|option|textarea)\b[^>]*>").expect("a fixed pattern"))
}

/// The text after a tag, up to the next tag (an option's or a radio's label, also inside a `<label>` right after).
fn text_after(html: &str, end: usize) -> String {
    let mut rest = html.get(end..).unwrap_or("").trim_start();
    if rest.get(..6).is_some_and(|t| t.eq_ignore_ascii_case("<label")) {
        rest = rest.split_once('>').map(|(_, r)| r).unwrap_or("");
    }
    let text = rest.split('<').next().unwrap_or("").trim();
    text.replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").replace("&nbsp;", " ").trim().to_owned()
}

/// What a parameter's HTML (the page's part for it, or the reference script's output) lets one fill in.
pub fn read_controls(html: &str) -> Field {
    let (mut options, mut radios, mut boxes) = (Vec::<(String, String, bool)>::new(), Vec::new(), Vec::new());
    let (mut select, mut multi, mut in_select, mut boxes_json) = (false, false, false, false);
    let mut text: Option<(String, bool)> = None;
    let (mut extra_empty, mut multiline) = (false, false);
    for m in tags().find_iter(html) {
        let tag = m.as_str();
        let lower = tag.to_ascii_lowercase();
        let name = attr(tag, "name").unwrap_or_default();
        if lower.starts_with("</select") {
            in_select = false;
        } else if lower.starts_with("<select") {
            if name == "value" {
                select = true;
                in_select = true;
                multi |= attr(tag, "multiple").is_some() || lower.contains(" multiple");
            }
        } else if lower.starts_with("<option") {
            if in_select {
                let label = text_after(html, m.end());
                let value = attr(tag, "value").unwrap_or_else(|| label.clone());
                options.push((value, label, attr(tag, "selected").is_some() || lower.contains(" selected")));
            }
        } else if lower.starts_with("<textarea") {
            if name == "value" {
                text = Some((text_after(html, m.end()), false));
                multiline = true;
            }
        } else {
            let kind = attr(tag, "type").unwrap_or_else(|| "text".into()).to_ascii_lowercase();
            let checked = attr(tag, "checked").is_some() || lower.contains(" checked");
            let value = attr(tag, "value");
            match kind.as_str() {
                // The plugin's radio list: the visible radio is named after the parameter, a hidden twin carries `json`.
                "radio" => radios.push((value.or_else(|| attr(tag, "json")).unwrap_or_default(), text_after(html, m.end()), checked)),
                "checkbox" if name == "value" => {
                    boxes_json |= attr(tag, "json").is_some();
                    let label = attr(tag, "title").unwrap_or_else(|| text_after(html, m.end()));
                    boxes.push((value.or_else(|| attr(tag, "json")).unwrap_or_else(|| "true".into()), label, checked));
                }
                "hidden" if attr(tag, "json").is_some() => {}
                // Never its value: a password box the script renders is typed in, like a password parameter.
                "password" if name == "value" => {
                    text = Some((String::new(), false));
                    multiline = false;
                }
                _ if name == "value" => {
                    let class = attr(tag, "class").unwrap_or_default();
                    if class.split_whitespace().any(|c| c == "jenkins-hidden") && value.as_deref().unwrap_or("").is_empty() {
                        extra_empty = true;
                    } else {
                        text = Some((value.unwrap_or_default(), kind == "hidden"));
                        multiline = false;
                    }
                }
                _ => {}
            }
        }
    }
    let list = |items: Vec<(String, String, bool)>, control: &'static str, joined: bool| {
        let value = items.iter().filter(|i| i.2).map(|i| i.0.clone()).collect::<Vec<_>>();
        let value = if joined { value.join(",") } else { value.into_iter().next().unwrap_or_default() };
        let mut seen = std::collections::HashSet::new();
        let (choices, labels): (Vec<String>, Vec<String>) = items
            .into_iter()
            .filter(|i| !i.0.is_empty() && seen.insert(i.0.clone()))
            .map(|i| {
                let label = if i.1.is_empty() { i.0.clone() } else { i.1 };
                (i.0, label)
            })
            .unzip();
        Field { control: Some(control), labels: if labels == choices { vec![] } else { labels }, choices, value, extra_empty, multiline: false }
    };
    if select {
        let first = options.first().map(|o| o.0.clone()).unwrap_or_default();
        let mut field = list(options, if multi { "checklist" } else { "select" }, multi);
        // A single select with nothing marked selected shows (and sends) its first option.
        if !multi && field.value.is_empty() {
            field.value = first;
        }
        return field;
    }
    if !radios.is_empty() {
        return list(radios, "select", false);
    }
    // One checkbox of its own (no `json`): Jenkins sends true or false.
    if boxes.len() == 1 && !boxes_json {
        return Field { control: Some("toggle"), value: boxes[0].2.to_string(), extra_empty, ..Field::default() };
    }
    if !boxes.is_empty() {
        return list(boxes, "checklist", true);
    }
    match text {
        Some((value, hidden)) => Field { control: Some(if hidden { "hidden" } else { "text" }), value, extra_empty, multiline, ..Field::default() },
        None => Field { extra_empty, ..Field::default() },
    }
}

fn holder() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?is)<span\b[^>]*class="(?:cascade-choice|dynamic-reference)-parameter-data-holder"[^>]*>"#).expect("a fixed pattern"))
}

/// The bound object's id for the page variable `proxy`: `<script src=".../$stapler/bound/script/$stapler/bound/<id>?var=<proxy>&...">`,
/// or (older Stapler) `<proxy>=makeStaplerProxy('.../$stapler/bound/<id>','<crumb>',[...])`.
fn bound_id(html: &str, proxy: &str) -> Option<String> {
    let name = regex::escape(proxy);
    let modern = Regex::new(&format!(r#"\$stapler/bound/([0-9A-Fa-f-]{{36}})\?var={name}(?:&|"|')"#)).ok()?;
    let legacy = Regex::new(&format!(r#"{name}\s*=\s*makeStaplerProxy\(\s*['"][^'"]*\$stapler/bound/([0-9A-Fa-f-]{{36}})['"]"#)).ok()?;
    modern.captures(html).or_else(|| legacy.captures(html)).map(|c| c[1].to_owned())
}

/// Each parameter's part of the build page: from its hidden `name` input to the next one.
fn parse_page(html: &str) -> HashMap<String, PageParam> {
    let multiple = Regex::new(r#"(?is)<select\b[^>]*\bmultiple"#).expect("a fixed pattern");
    let names: Vec<(usize, String)> = tags()
        .find_iter(html)
        .filter(|m| m.as_str().to_ascii_lowercase().starts_with("<input") && attr(m.as_str(), "name").as_deref() == Some("name"))
        .filter_map(|m| attr(m.as_str(), "value").map(|v| (m.end(), v)))
        .collect();
    let mut out = HashMap::new();
    for (i, (start, name)) in names.iter().enumerate() {
        let end = names.get(i + 1).map(|n| n.0).unwrap_or(html.len());
        let part = &html[*start..end];
        let mut p = PageParam { field: read_controls(part), ..PageParam::default() };
        p.checklist = part.contains("dynamic_checkbox") || multiple.is_match(part);
        // The page part runs from the name input; the `hidden` class sits on the div just before it.
        let mut from = start.saturating_sub(400);
        while !html.is_char_boundary(from) {
            from -= 1;
        }
        let before = &html[from..*start];
        p.hidden = before.rfind("<div").is_some_and(|at| before[at..].contains("hidden_uno_choice_parameter"));
        // Only a reference parameter has the plugin's own empty box (`jenkins-hidden` is a general Jenkins class).
        p.field.extra_empty &= part.contains("dynamic-reference-parameter-data-holder");
        if let Some(span) = holder().find(part) {
            p.referenced = attr(span.as_str(), "data-referenced-parameters")
                .unwrap_or_default()
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            p.proxy = attr(span.as_str(), "data-proxy-name").and_then(|proxy| bound_id(html, &proxy));
        }
        out.insert(name.clone(), p);
    }
    out
}

fn crumb_of(html: &str) -> Option<(String, String)> {
    let head = Regex::new(r"(?is)<head\b[^>]*>").ok()?.find(html)?;
    Some((attr(head.as_str(), "data-crumb-header")?, attr(head.as_str(), "data-crumb-value")?))
}

/// Pages read, by Jenkins, user and job: when read, and what.
type Pages = Mutex<HashMap<String, (Instant, Arc<Page>)>>;

fn pages() -> &'static Pages {
    static MAP: OnceLock<Pages> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Why the choices could not be read, as the form and the AI show it: an HTTP status, `timeout`, `unreachable`,
/// `absent` (the page has no such parameter) or `unreadable`.
fn why_of(error: &BridgeError) -> String {
    match error.code.as_str() {
        "TIMEOUT" => "timeout".into(),
        "UNREACHABLE" | "NETWORK_DOWN" => "unreachable".into(),
        // A status Jenkins answered is told apart before this; what is left is an answer that could not be read.
        _ => "unreadable".into(),
    }
}

async fn page(t: &Target, job: &str, fresh: bool) -> Result<Arc<Page>, String> {
    let key = format!("{}\u{0}{job}", t.key());
    if !fresh {
        if let Some((at, page)) = pages().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            if at.elapsed() < PAGE_FOR {
                return Ok(Arc::clone(page));
            }
        }
    }
    let segments = job_segments(job).map_err(|_| "unreadable".to_owned())?;
    let mut url = at(t, &segments, &["build"]);
    url.query_pairs_mut().append_pair("delay", "0sec");
    let response = tokio::time::timeout(CALL_TIMEOUT, get(t, url)).await.map_err(|_| "timeout".to_owned())?.map_err(|e| why_of(&e))?;
    let status = response.status().as_u16();
    // Jenkins (2.504 seen) serves the "This build requires parameters" form with 405 (the URL itself wants POST).
    if !response.status().is_success() && status != 405 {
        return Err(status.to_string());
    }
    let cookie = super::cookies_of(&response);
    let html = tokio::time::timeout(CALL_TIMEOUT, http::body_text(SYSTEM, response)).await.map_err(|_| "timeout".to_owned())?.map_err(|e| why_of(&e))?;
    let page = Arc::new(Page { params: parse_page(&html), cookie, crumb: crumb_of(&html), asking: Default::default() });
    let mut all = pages().lock().unwrap_or_else(|e| e.into_inner());
    all.retain(|_, (at, _)| at.elapsed() < PAGE_FOR);
    all.insert(key, (Instant::now(), Arc::clone(&page)));
    Ok(page)
}

/// Credentials changed: pages read with the old ones go.
pub fn forget() {
    pages().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// A call to a bound parameter, as the form's script makes it (a JSON array of arguments, in the page's session).
async fn invoke(t: &Target, page: &Page, id: &str, method: &str, args: Value) -> Result<Value, String> {
    let url = http::join(&t.base, &["$stapler", "bound", id, method]);
    let mut builder = authed(t, client().post(url))
        .header(reqwest::header::CONTENT_TYPE, "application/x-stapler-method-invocation;charset=UTF-8")
        .body(args.to_string())
        .timeout(CALL_TIMEOUT);
    if !page.cookie.is_empty() {
        builder = builder.header(reqwest::header::COOKIE, page.cookie.as_str());
    }
    if let Some((field, value)) = &page.crumb {
        builder = builder.header(field.as_str(), value.as_str()).header("Crumb", value.as_str());
    }
    let response = builder.send().await.map_err(|e| if e.is_timeout() { "timeout".to_owned() } else { "unreachable".to_owned() })?;
    if !response.status().is_success() {
        return Err(response.status().as_u16().to_string());
    }
    let text = http::body_text(SYSTEM, response).await.map_err(|e| why_of(&e))?;
    Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// `[labels, values]` from `getChoicesForUI`, the `:selected` / `:disabled` marks taken off as the form does.
fn choices_of(answer: &Value, checklist: bool) -> Result<Field, String> {
    let lists = answer.as_array().filter(|a| a.len() == 2).ok_or_else(|| "unreadable".to_owned())?;
    let text = |v: &Value| value_text(v).unwrap_or_default();
    let labels: Vec<String> = lists[0].as_array().ok_or("unreadable")?.iter().map(text).collect();
    let values: Vec<String> = lists[1].as_array().ok_or("unreadable")?.iter().map(text).collect();
    let mark = Regex::new(r"(:selected|:disabled)+$").expect("a fixed pattern");
    if labels.len() != values.len() {
        return Err("unreadable".to_owned());
    }
    let mut items: Vec<(String, String, bool)> = Vec::new();
    for (label, value) in labels.iter().zip(values.iter()) {
        let selected = label.contains(":selected") || value.contains(":selected");
        let value = mark.replace(value, "").into_owned();
        if !items.iter().any(|i| i.0 == value) {
            items.push((value, mark.replace(label, "").into_owned(), selected));
        }
    }
    let picked: Vec<String> = items.iter().filter(|i| i.2).map(|i| i.0.clone()).collect();
    let first = items.first().map(|i| i.0.clone()).unwrap_or_default();
    let (choices, labels): (Vec<String>, Vec<String>) = items.into_iter().map(|i| (i.0, i.1)).unzip();
    let value = if checklist { picked.join(",") } else { picked.into_iter().next().unwrap_or(first) };
    Ok(Field { control: Some(if checklist { "checklist" } else { "select" }), labels: if labels == choices { vec![] } else { labels }, choices, value, ..Field::default() })
}

/// A list holding only a line such as "No services configured" is an empty list with that line, not a choice.
fn empty_line(field: &mut Field) -> Option<String> {
    let only = (field.choices.len() == 1).then(|| field.labels.first().unwrap_or(&field.choices[0]).clone())?;
    let says_none = Regex::new(r"(?i)^\(?\s*no\s.*\b(configured|available|found)\b.*$|^(没有|无).*(可选|配置|服务)").expect("a fixed pattern").is_match(only.trim());
    if !says_none {
        return None;
    }
    field.choices.clear();
    field.labels.clear();
    field.value.clear();
    Some(only)
}

fn apply(p: &mut ParamDef, mut field: Field, hidden: bool) {
    let list = field.control == Some("checklist") || field.control == Some("select");
    p.empty_text = if list { empty_line(&mut field) } else { None };
    // An empty answer is said, so the AI stops there instead of guessing from old builds.
    if list && p.empty_text.is_none() && field.choices.is_empty() {
        p.empty_text = Some("Jenkins 按现在的选择没有列出任何选项".to_owned());
    }
    p.control = if hidden && field.control.is_some() { "hidden" } else { field.control.unwrap_or("hidden") };
    p.multiple = Some(p.control == "checklist");
    p.choices = field.choices;
    p.labels = field.labels;
    p.multiline = field.multiline && p.control == "text";
    p.default = Some(field.value);
    p.choices_note = None;
    p.choices_why = None;
}

/// One parameter's choices from its bound object, the referenced parameters at `current`.
async fn ask(t: &Target, page: &Page, kind: &str, on_page: &PageParam, id: &str, current: &HashMap<String, String>) -> Result<Field, String> {
    let state = on_page.referenced.iter().map(|r| format!("{r}={}", current.get(r).map(String::as_str).unwrap_or(""))).collect::<Vec<_>>().join(SEPARATOR);
    let lock = Arc::clone(page.asking.lock().unwrap_or_else(|e| e.into_inner()).entry(id.to_owned()).or_default());
    let _one_at_a_time = lock.lock().await;
    invoke(t, page, id, "doUpdate", json!([state])).await?;
    let mut field = if kind == "DynamicReferenceParameter" {
        read_controls(invoke(t, page, id, "getChoicesAsStringForUI", json!([])).await?.as_str().unwrap_or(""))
    } else {
        choices_of(&invoke(t, page, id, "getChoicesForUI", json!([])).await?, on_page.checklist)?
    };
    field.extra_empty = on_page.field.extra_empty;
    Ok(field)
}

/// One parameter against the page as it is now: its referenced names (when the page has it) and its field, or why
/// not (`true`: a bound call failed, which a page read again may fix).
async fn attempt(t: &Target, page_now: &Result<Arc<Page>, String>, p: &ParamDef, current: &HashMap<String, String>, started: Instant) -> (Option<Vec<String>>, Result<(Field, bool), (String, bool)>) {
    let now = match page_now {
        Ok(now) => Arc::clone(now),
        Err(why) => return (None, Err((why.clone(), false))),
    };
    let Some(on_page) = now.params.get(&p.name) else { return (None, Err(("absent".to_owned(), false))) };
    let referenced = Some(on_page.referenced.clone());
    let Some(id) = on_page.proxy.as_deref().filter(|_| !on_page.referenced.is_empty()) else {
        // Nothing referenced: what the page rendered is all the form shows.
        let mut field = on_page.field.clone();
        if field.control.is_none() && on_page.checklist {
            field.control = Some("checklist");
        } else if field.control.is_none() && p.kind != "DynamicReferenceParameter" {
            field.control = Some("select");
        }
        return (referenced, Ok((field, on_page.hidden)));
    };
    if started.elapsed() > BUDGET {
        return (referenced, Err(("timeout".to_owned(), false)));
    }
    match ask(t, &now, &p.kind, on_page, id, current).await {
        Ok(field) => (referenced, Ok((field, on_page.hidden))),
        Err(why) => {
            let again = why != "timeout";
            (referenced, Err((why, again)))
        }
    }
}

/// A parameter's value as the build form hands it to the lists referencing it: an unticked box sends nothing, not
/// "false" (a script reading any non-empty value as ticked would list nothing).
/// shortcut: a ticked box still sends "true", not the box's own value attribute; read that if a script compares it.
fn sent(p: &ParamDef, value: String) -> String {
    // A reference parameter given before it is read is not known as a toggle yet; Penguin's "false" is only a toggle's.
    let toggle = p.control == "toggle" || p.kind == "DynamicReferenceParameter";
    if toggle && value == "false" { String::new() } else { value }
}

/// Reads the Active Choices parameters' choices and defaults as the build form shows them, with the referenced
/// parameters at `values` (else at their defaults, as the form starts). One that cannot be read says why.
/// A list is asked once the Active Choices lists before it that it references are read (the values the form would
/// hold then); lists independent of each other are asked at once.
pub async fn read(t: &Target, job: &str, params: &mut [ParamDef], values: &Map<String, Value>) {
    if !params.iter().any(|p| is_active_choice(&p.kind)) {
        return;
    }
    // Jenkins keeps one set of referenced values per parameter for every session (and a page render clears it), so
    // two reads of one job at once (the open form and an AI, each with its own page) answer each other's lists: one
    // read of a job at a time. Its lists still go at once.
    let whole = {
        static READS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
        let key = format!("{}\u{0}{job}", t.key());
        Arc::clone(READS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).entry(key).or_default())
    };
    let _one_read_of_this_job = whole.lock().await;
    let started = Instant::now();
    let mut page_now = page(t, job, false).await;
    let mut refreshed = false;
    // What each parameter holds now, for the ones referring to it.
    let mut current: HashMap<String, String> = params.iter().map(|p| (p.name.clone(), sent(p, p.default.clone().unwrap_or_default()))).collect();
    current.extend(values.iter().filter_map(|(k, v)| {
        let v = value_text(v)?;
        Some((k.clone(), params.iter().find(|p| &p.name == k).map_or(v.clone(), |p| sent(p, v))))
    }));
    let mut left: Vec<usize> = (0..params.len()).filter(|&i| is_active_choice(&params[i].kind)).collect();
    while !left.is_empty() {
        // Ready: every list it references that comes before it (and was not given a value) is read. The first one
        // left always is, so each round reads at least one.
        let waits_on = |i: usize, page_now: &Result<Arc<Page>, String>| -> bool {
            let Ok(page) = page_now else { return false };
            let refs = page.params.get(&params[i].name).map(|p| p.referenced.as_slice()).unwrap_or(&[]);
            left.iter().any(|&j| j < i && refs.contains(&params[j].name) && !values.contains_key(&params[j].name))
        };
        let (ready, rest): (Vec<usize>, Vec<usize>) = left.iter().partition(|&&i| !waits_on(i, &page_now));
        left = rest;
        let mut answers = futures::future::join_all(ready.iter().map(|&i| attempt(t, &page_now, &params[i], &current, started))).await;
        // A page kept from earlier may have lost its session: read it again, once, and ask the failed ones again.
        if !refreshed && answers.iter().any(|a| matches!(a.1, Err((_, true)))) {
            refreshed = true;
            page_now = page(t, job, true).await;
            let again: Vec<usize> = (0..ready.len()).filter(|&k| matches!(answers[k].1, Err((_, true)))).collect();
            let retried = futures::future::join_all(again.iter().map(|&k| attempt(t, &page_now, &params[ready[k]], &current, started))).await;
            for (k, answer) in again.into_iter().zip(retried) {
                answers[k] = answer;
            }
        }
        for (&i, (referenced, field)) in ready.iter().zip(answers) {
            let p = &mut params[i];
            if let Some(referenced) = referenced {
                p.referenced = referenced;
            }
            match field {
                Ok((field, hidden)) => {
                    apply(p, field, hidden);
                    if !values.contains_key(&p.name) {
                        current.insert(p.name.clone(), sent(p, p.default.clone().unwrap_or_default()));
                    }
                }
                Err((why, _)) => p.choices_why = Some(why),
            }
        }
    }
}

/// The parameters the build page hides (Jenkins fills them in); why not when the page cannot be read.
pub async fn hidden(t: &Target, job: &str) -> Result<Vec<String>, String> {
    page(t, job, false).await.map(|page| page.params.iter().filter(|(_, p)| p.hidden).map(|(n, _)| n.clone()).collect())
}

/// The parameters whose web form adds the plugin's empty `value` box (so Jenkins stores `x,`), from the page;
/// none when it cannot be read.
pub async fn extra_empty(t: &Target, job: &str) -> Vec<String> {
    match page(t, job, false).await {
        Ok(page) => page.params.iter().filter(|(_, p)| p.field.extra_empty).map(|(n, _)| n.clone()).collect(),
        Err(_) => Vec::new(),
    }
}
