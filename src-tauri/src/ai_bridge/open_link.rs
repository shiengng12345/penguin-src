//! "Open in Penguin": `penguin://open/<module>?<params>` links that take the owner to the page an AI looked at.
//! Opening only navigates and pre-fills: nothing is sent, triggered, written or deleted (a page's own reads on open,
//! an SLS query or Grafana's panels, are fine). Links reach the page three ways, all through `deliver`: a click on a
//! link (the OS hands it to the deep-link plugin, a running Penguin gets it forwarded by the single-instance plugin),
//! the app's cold start with a link, and the AI's `penguin_open`. The page drains the queue (`open_link_take`) on
//! load and on every `penguin-open` event, so a link that came before the page was ready is opened once it is.
//! The parameter rules mirror src/workbench/openLink.ts (`parseOpenLink`), which checks every link again on open.
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::{authorize, BridgeError, Capability, ConfirmSummary, FnTool};

/// Changes no data: it shows a page. Allowed by default; the owner can still turn it off.
pub(crate) const OPEN_VIEW: Capability = crate::capability!(app, open_view, Allow);

pub(crate) const PREFIX: &str = "penguin://open/";
/// The page listens for this event, then drains the queue.
pub(crate) const OPEN_EVENT: &str = "penguin-open";
const MAX_LINK: usize = 8192;
const MAX_VALUE: usize = 2048;
const MAX_QUERY: usize = 4096;
/// Links the page has not taken yet (a cold start before the page loads); older ones are dropped beyond this.
const MAX_QUEUED: usize = 16;

/// (module, parameters it takes, parameters it needs).
const MODULES: &[(&str, &[&str], &[&str])] = &[
    ("sls", &["project", "logstore", "query", "from", "to", "preset", "case", "find", "order", "page", "size", "log", "mark", "site", "env"], &["logstore"]),
    // `alert`: one alert in Grafana's alerts / 告警初诊 view (告警初诊 started); a link needs uid or alert.
    ("grafana", &["uid", "var", "from", "to", "panel", "alert"], &[]),
    ("jenkins", &["job", "build"], &["job"]),
    ("vault", &["site", "env", "mount", "path"], &["site", "env"]),
    ("argocd", &["site", "env", "app", "kind", "name", "pod", "container"], &["site", "env"]),
    ("broker", &["connection", "topic", "message", "position", "from", "view"], &["connection"]),
    ("client", &["call"], &["call"]),
    ("rest", &["call"], &["call"]),
];

/// The parameters that may repeat (Grafana's `var=name=value`, SLS's `mark`).
const REPEATABLE: &[&str] = &["var", "mark"];
/// SLS `mark`s one link may carry.
const MAX_MARKS: usize = 5;

thread_local! {
    /// Each rule's pattern, compiled once per thread: an answer's per-log links check every value (a hundred logs, ~6
    /// checks each). `COMPILED` counts the compilations, for the test that says so.
    static PATTERNS: std::cell::RefCell<std::collections::HashMap<&'static str, Option<regex::Regex>>> = Default::default();
    static COMPILED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn matches(re: &'static str, text: &str) -> bool {
    PATTERNS.with(|cache| {
        let mut cache = cache.borrow_mut();
        let pattern = cache.entry(re).or_insert_with(|| {
            COMPILED.with(|n| n.set(n.get() + 1));
            regex::Regex::new(re).ok()
        });
        pattern.as_ref().is_some_and(|r| r.is_match(text))
    })
}

/// Why `value` cannot be parameter `key` of `module`, or None when it can.
fn refuse(module: &str, key: &str, value: &str) -> Option<String> {
    let limit = if matches!(key, "query" | "find") { MAX_QUERY } else { MAX_VALUE };
    if value.trim().is_empty() {
        return Some(format!("{key} is empty"));
    }
    if value.chars().count() > limit {
        return Some(format!("{key} is longer than {limit} characters"));
    }
    if value.chars().any(char::is_control) {
        return Some(format!("{key} has control characters"));
    }
    if matches(r"(?i)^\s*(javascript|vbscript|data|file):", value) {
        return Some(format!("{key} is a script or file address"));
    }
    if super::redact::secret_like(value) {
        return Some(format!("{key} looks like it carries a secret; a link never does"));
    }
    let ok = match (module, key) {
        (_, "build" | "panel" | "position") => matches(r"^[0-9]{1,12}$", value),
        ("sls", "from" | "to") => matches(r"^[0-9]{1,12}$", value),
        ("sls", "preset") => matches(r"^[0-9]{1,4}[mhd]$", value),
        ("sls", "case") => value.chars().count() <= 64,
        // `<time>|<packId>|<packMeta>`: a packId never holds `|`, a packMeta does (`shard|base64|size|index`).
        ("sls", "log") => matches(r"^[0-9]{1,12}\|[\x21-\x7b\x7d\x7e]{1,512}\|[\x21-\x7e]{1,512}$", value),
        ("sls", "mark") => matches(r"^[A-Za-z0-9_.@:-]{1,64}$", value),
        ("sls", "order") => value == "newest" || value == "oldest",
        ("sls", "page") => matches(r"^[1-9][0-9]{0,5}$", value),
        ("sls", "size") => value.parse::<u32>().is_ok_and(|n| (1..=100).contains(&n)),
        // The place a logstore was read for (its tab says AP · PROD); Settings' site and environment codes.
        ("sls", "site" | "env") => matches(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$", value),
        ("grafana", "uid") => value.len() <= 128 && matches(r"^[A-Za-z0-9._-]+$", value) && value != "." && value != "..",
        ("grafana", "from" | "to") => matches(r"^(now(-[0-9]{1,6}[smhdw])?|[0-9]{1,16})$", value),
        ("grafana", "var") => matches(r"^[A-Za-z0-9_.-]{1,128}=", value) && value.len() <= 640,
        ("grafana", "alert") => matches(r"^[A-Za-z0-9]{1,64}$", value),
        ("vault", "path" | "mount") => !value.split('/').any(|part| part == ".." || part == "."),
        ("broker", "topic") => matches(r"^(persistent|non-persistent)://[^/\s]+/[^/\s]+/\S+$", value),
        ("broker", "message") => matches(r"^[0-9]{1,19}:[0-9]{1,19}(:-?[0-9]{1,9}){0,2}$", value),
        ("broker", "from") => matches(r"^(earliest|latest)$", value),
        ("broker", "view") => value == "queue",
        (_, "call") => matches(r"^[A-Za-z0-9-]{1,64}$", value),
        _ => true,
    };
    (!ok).then(|| format!("{key} is not a valid {module} {key}"))
}

/// The link for `module` with these parameters, every value checked; an error says which one is wrong.
pub(crate) fn build(module: &str, params: &[(String, String)]) -> Result<String, String> {
    let Some((_, allowed, required)) = MODULES.iter().find(|(m, ..)| *m == module) else {
        return Err(format!("unknown module {module}"));
    };
    for (key, value) in params {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("{module} links take no {key}"));
        }
        if !REPEATABLE.contains(&key.as_str()) && params.iter().filter(|(k, _)| k == key).count() > 1 {
            return Err(format!("{key} appears twice"));
        }
        if let Some(why) = refuse(module, key, value) {
            return Err(why);
        }
    }
    if let Some(missing) = required.iter().find(|r| !params.iter().any(|(k, _)| k == *r)) {
        return Err(format!("a {module} link needs {missing}"));
    }
    let has = |name: &str| params.iter().any(|(k, _)| k == name);
    if module == "grafana" && !has("uid") && !has("alert") {
        return Err("a grafana link needs uid or alert".into());
    }
    if module == "sls" {
        let marks = params.iter().filter(|(k, _)| k == "mark").count();
        if marks > 0 && !has("log") {
            return Err("mark goes with log".into());
        }
        if marks > MAX_MARKS {
            return Err(format!("at most {MAX_MARKS} marks"));
        }
        if has("log") && has("find") {
            return Err("log does not go with find".into());
        }
        if has("site") != has("env") {
            return Err("site and env go together".into());
        }
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in params {
        query.append_pair(key, value);
    }
    let query = query.finish();
    let link = if query.is_empty() { format!("{PREFIX}{module}") } else { format!("{PREFIX}{module}?{query}") };
    if link.len() > MAX_LINK {
        return Err(format!("the link is longer than {MAX_LINK} characters"));
    }
    Ok(link)
}

// --- links on tool answers (`meta.openInPenguin`) ----------------------------------------------------

fn text(value: &Value, key: &str) -> Option<String> {
    match value.get(key)? {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

struct Params(Vec<(String, String)>);

impl Params {
    fn put(&mut self, key: &str, value: Option<String>) -> &mut Self {
        if let Some(value) = value {
            self.0.push((key.to_owned(), value));
        }
        self
    }
}

/// `sls_logs`' cursor carries the whole search: its fields count as arguments.
fn sls_args(args: &Value) -> Value {
    use base64::Engine;
    let mut out = args.clone();
    let decoded = args
        .get("cursor")
        .and_then(Value::as_str)
        .and_then(|c| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(c).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    if let (Some(Value::Object(search)), Some(map)) = (decoded, out.as_object_mut()) {
        for (key, value) in search {
            if !value.is_null() {
                map.entry(key).or_insert(value);
            }
        }
    }
    out
}

fn grafana_link(uid: &str, panel: Option<String>, vars: Option<&Value>, from: Option<String>, to: Option<String>) -> Option<String> {
    let mut p = Params(vec![("uid".into(), uid.to_owned())]);
    for (name, value) in vars.and_then(Value::as_object).into_iter().flatten() {
        let values: Vec<&str> = match value {
            Value::String(s) => vec![s.as_str()],
            Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
            _ => vec![],
        };
        for one in values {
            p.put("var", Some(format!("{name}={one}")));
        }
    }
    p.put("from", from).put("to", to).put("panel", panel);
    build("grafana", &p.0).ok()
}

fn broker_topic(args: &Value) -> Option<String> {
    let kind = if args.get("persistent").and_then(Value::as_bool) == Some(false) { "non-persistent" } else { "persistent" };
    Some(format!("{kind}://{}/{}/{}", text(args, "tenant")?, text(args, "namespace")?, text(args, "topic")?))
}

/// The order and page a search was read in, so its link lands on the same logs (CP UAT 2026-11-29: the other order
/// and page 2 gave the same link). sls_find reads newest first; sls_logs as `reverse` says (oldest first by default).
fn order_page(tool: &str, args: &Value) -> Vec<(String, String)> {
    let reverse = tool == "sls_find" || args.get("reverse").and_then(Value::as_bool) == Some(true);
    let mut out = vec![("order".to_owned(), if reverse { "newest" } else { "oldest" }.to_owned())];
    let line = args.get("line").and_then(Value::as_u64).unwrap_or(100).clamp(1, 100);
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0);
    if tool == "sls_logs" && offset > 0 {
        out.push(("page".into(), (offset / line + 1).to_string()));
        out.push(("size".into(), line.to_string()));
    }
    out
}

/// `sls_logs` / `sls_find`: each log with its pair gets `openInPenguin`, the answer's own search opened at that log
/// (`sls_find`'s own query, never `find`; over a site · environment, each logstore's own). Newest first, only while
/// the links fit the answer's byte budget: a link never pushes a log out of the answer. A query that cannot go into a
/// link (a secret) gives none. Rows without a pair (an analytic query's) get none. No `mark`: the AI adds it.
fn log_links(tool: &str, args: &Value, data: &mut Value) {
    let cap = super::catalog::result_cap(tool);
    let mut room = cap.saturating_sub(super::envelope::size(data) + 64);
    let mut search_link: Option<String> = None;
    let mut add = |base: Vec<(String, String)>, logs: &mut Vec<Value>| {
        let mut order: Vec<usize> = (0..logs.len()).collect();
        order.sort_by_key(|&i| std::cmp::Reverse(logs[i].get("time").and_then(Value::as_i64).unwrap_or(i64::MIN)));
        for i in order {
            let log = &logs[i];
            let Some(pair) = text(log, "time").zip(text(log, "packId")).zip(text(log, "packMeta")).map(|((t, id), meta)| format!("{t}|{id}|{meta}")) else { continue };
            let mut params = base.clone();
            params.push(("log".into(), pair));
            let Ok(link) = build("sls", &params) else { continue };
            // `,"openInPenguin":"<link>"` (the link's JSON is its text plus quotes: it holds nothing escaped).
            let cost = super::envelope::size(&json!(link)) + r#","openInPenguin":"#.len();
            if cost > room {
                return;
            }
            room -= cost;
            if let Some(map) = logs[i].as_object_mut() {
                map.insert("openInPenguin".into(), json!(link));
            }
        }
    };
    let search = |project: Option<String>, logstore: Option<String>, query: Option<String>| {
        let mut p = Params(Vec::new());
        p.put("project", project).put("logstore", logstore).put("query", query).put("from", text(args, "from")).put("to", text(args, "to"));
        p.0.extend(order_page(tool, args));
        p.0
    };
    if data.get("logstores").is_some() {
        // Over a site · environment: each logstore links to its window there (its tab then says AP · PROD), failed ones
        // too (the page says why), and sls_find's logs each to themselves.
        let place = [("site", text(data, "site")), ("env", text(data, "env"))];
        for one in data.get_mut("logstores").and_then(Value::as_array_mut).into_iter().flatten() {
            let query = one.get("result").and_then(|r| text(r, "query"));
            let mut own = Params(Vec::new());
            own.put("project", text(one, "project")).put("logstore", text(one, "logstore")).put("query", query.clone()).put("from", text(args, "from")).put("to", text(args, "to"));
            let mut base = search(text(one, "project"), text(one, "logstore"), query);
            for (key, value) in &place {
                own.put(key, value.clone());
                base.push(((*key).to_owned(), value.clone().unwrap_or_default()));
            }
            if let (Ok(link), Some(map)) = (build("sls", &own.0), one.as_object_mut()) {
                map.insert("openInPenguin".into(), json!(link));
            }
            if tool == "sls_find" {
                if let Some(logs) = one.get_mut("result").and_then(|r| r.get_mut("logs")).and_then(Value::as_array_mut) {
                    add(base, logs);
                }
            }
        }
    } else {
        let query = if tool == "sls_find" { text(data, "query") } else { text(args, "query") };
        let base = search(text(args, "project"), text(args, "logstore"), query);
        search_link = build("sls", &base).ok();
        if let Some(logs) = data.get_mut("logs").and_then(Value::as_array_mut) {
            add(base, logs);
        }
    }
    if tool == "sls_find" {
        // Over a place: the first logstore read without an error is the search to open when nothing was found.
        let first_read = data.get("logstores").and_then(Value::as_array).into_iter().flatten().find(|one| one.get("error").is_none());
        if let Some(link) = first_read.and_then(|one| text(one, "openInPenguin")) {
            search_link = Some(link);
        }
        best_hit_link(data, cap, search_link);
    }
}

/// `sls_find`: the newest log found, over every logstore read, as the answer's own top-level `openInPenguin` (so an AI
/// opens the hit without looking through each logstore's logs). Nothing found: the search itself (session speed P2,
/// 2026-12-01), so a log that arrives late is opened from the answer without sending anything again. Only while it
/// fits the answer's byte budget.
fn best_hit_link(data: &mut Value, cap: usize, search: Option<String>) {
    let mut lists: Vec<&Value> = data.get("logs").into_iter().collect();
    lists.extend(data.get("logstores").and_then(Value::as_array).into_iter().flatten().filter_map(|one| one.pointer("/result/logs")));
    let best = lists
        .into_iter()
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(|log| Some((log.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN), log.get("openInPenguin")?.as_str()?)))
        .max_by_key(|(time, _)| *time)
        .map(|(_, link)| link.to_owned());
    let Some(link) = best.or(search) else { return };
    if super::envelope::size(data) + super::envelope::size(&json!(link)) + r#","openInPenguin":"#.len() <= cap {
        data["openInPenguin"] = json!(link);
    }
}

/// The link for a tool's answer, from its arguments (and for a list, links put on its items). None when the tool
/// has no page to open or a value cannot go into a link (a secret-looking query: the answer then has no link).
pub(crate) fn for_result(tool: &str, args: &Value, data: &mut Value) -> Option<String> {
    let mut p = Params(Vec::new());
    let module = match tool {
        "sls_error_summary" => {
            let mut a = args.clone();
            let _ = crate::ops::tools::sls_seconds(Some(&mut a));
            log_links(tool, &a, data);
            return None;
        }
        "sls_logs" | "sls_histogram" | "sls_find" => {
            let mut a = sls_args(args);
            // Read by site and env: the logstore it read is the answer's place (sls_logs / sls_histogram).
            if let Some(place) = data.get("place").filter(|_| tool != "sls_find") {
                for key in ["project", "logstore"] {
                    if a.get(key).is_none_or(Value::is_null) {
                        a[key] = place[key].clone();
                    }
                }
            }
            // The window as read: SLS tools take milliseconds or ISO 8601 too, a link only seconds.
            let _ = crate::ops::tools::sls_seconds(Some(&mut a));
            // The page filters a topic in its query (CP UAT 2026-11-29 #41: the link showed every topic's logs).
            if let Some(topic) = text(&a, "topic").filter(|t| !t.is_empty()) {
                a["query"] = json!(crate::ops::sls::with_topic(&text(&a, "query").unwrap_or_default(), &topic));
            }
            // sls_find's own query (the id in the fields it searched): the id alone would open every field's hits.
            let query = if tool == "sls_find" { text(data, "query") } else { text(&a, "query") };
            p.put("project", text(&a, "project")).put("logstore", text(&a, "logstore")).put("query", query);
            p.put("from", text(&a, "from")).put("to", text(&a, "to"));
            if tool != "sls_histogram" {
                log_links(tool, &a, data);
            }
            if tool == "sls_find" {
                p.put("find", text(&a, "id"));
            }
            if tool != "sls_histogram" {
                p.0.extend(order_page(tool, &a));
            }
            // sls_logs with at: the log it placed, at the page size it was placed in (so the link opens the page the AI was
            // told; order_page gives a size only with an offset, which at never has).
            if let Some(at) = a.get("at").filter(|_| tool == "sls_logs") {
                p.put("log", text(at, "time").zip(text(at, "pack_id")).zip(text(at, "pack_meta")).map(|((t, id), meta)| format!("{t}|{id}|{meta}")));
                p.put("size", Some(a.get("line").and_then(Value::as_u64).unwrap_or(100).clamp(1, 100).to_string()));
            }
            "sls"
        }
        "sls_patterns" => {
            let mut a = args.clone();
            let _ = crate::ops::tools::sls_seconds(Some(&mut a));
            let query = match text(&a, "topic").filter(|t| !t.is_empty()) {
                Some(topic) => Some(crate::ops::sls::with_topic(&text(&a, "query").unwrap_or_default(), &topic)),
                None => text(&a, "query"),
            };
            p.put("project", text(&a, "project")).put("logstore", text(&a, "logstore")).put("query", query);
            p.put("from", text(&a, "from")).put("to", text(&a, "to"));
            "sls"
        }
        "sls_context" => {
            // The chosen log (index 0) opened in its place, in the half hour around it (every log, no query).
            let chosen = data.get("logs").and_then(Value::as_array).into_iter().flatten().find(|l| l.get("index").and_then(Value::as_i64) == Some(0));
            let time = chosen.and_then(|l| l.get("time")).and_then(Value::as_i64)?;
            p.put("project", text(args, "project")).put("logstore", text(args, "logstore"));
            p.put("from", Some((time - 900).max(0).to_string())).put("to", Some((time + 900).to_string()));
            p.put("log", Some(format!("{time}|{}|{}", text(args, "pack_id")?, text(args, "pack_meta")?)));
            "sls"
        }
        "grafana_compare" => {
            // The current window, as epoch milliseconds (the tool takes ISO 8601 and now-1h too).
            let current = args.get("current")?;
            let (from, to) = crate::ops::grafana::insight::window(text(current, "from").as_deref(), text(current, "to").as_deref()).ok()?;
            let panel = args.get("panel_ids").and_then(Value::as_array).filter(|ids| ids.len() == 1).and_then(|ids| ids[0].as_i64()).map(|n| n.to_string());
            return grafana_link(&text(args, "uid")?, panel, args.get("vars"), Some(from.to_string()), Some(to.to_string()));
        }
        "grafana_dashboard_read" | "grafana_panels" => {
            let panel = args.get("panel_ids").and_then(Value::as_array).filter(|ids| ids.len() == 1).and_then(|ids| ids[0].as_i64()).map(|n| n.to_string());
            return grafana_link(&text(args, "uid")?, panel, args.get("vars"), text(args, "from"), text(args, "to"));
        }
        "grafana_alert_summary" => {
            for key in ["groups", "silenced"] {
                for row in data.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten() {
                    let link = text(row, "dashboardUid").and_then(|uid| grafana_link(&uid, text(row, "panelId"), None, None, None));
                    if let (Some(link), Some(map)) = (link, row.as_object_mut()) {
                        map.insert("openInPenguin".into(), json!(link));
                    }
                }
            }
            return None;
        }
        "jenkins_builds" | "jenkins_console" | "jenkins_trigger" => {
            p.put("job", text(args, "job"));
            if tool == "jenkins_console" {
                p.put("build", text(args, "build"));
            }
            "jenkins"
        }
        "vault_read" | "vault_read_values" | "vault_list" => {
            p.put("site", text(args, "site")).put("env", text(args, "env")).put("mount", text(args, "mount")).put("path", text(args, "path"));
            "vault"
        }
        "vault_patch" => {
            // The first target, where the change was written first.
            let first = args.pointer("/targets/0").unwrap_or(&Value::Null);
            p.put("site", text(args, "site")).put("env", text(args, "env")).put("mount", text(first, "mount").or_else(|| text(args, "mount"))).put("path", text(first, "path"));
            "vault"
        }
        "argocd_app" | "argocd_pod" | "argocd_logs" | "argocd_events" | "argocd_diff" | "argocd_history" => {
            p.put("site", text(args, "site")).put("env", text(args, "env")).put("app", text(args, "app"));
            if matches!(tool, "argocd_pod" | "argocd_logs") {
                p.put("pod", text(args, "pod"));
            }
            if tool == "argocd_logs" {
                p.put("container", text(args, "container"));
            }
            // A resource's events select it when its kind is known (the page selects by kind and name).
            if tool == "argocd_events" && text(args, "kind").is_some() {
                p.put("kind", text(args, "kind")).put("name", text(args, "resource"));
            }
            "argocd"
        }
        "ops_investigate" => {
            // The app's page when Argo CD was read, else the dashboard's over the window.
            if text(args, "argo_app").is_some() {
                p.put("site", text(args, "site")).put("env", text(args, "env")).put("app", text(args, "argo_app"));
                "argocd"
            } else {
                let ms = |key: &str| args.get(key).and_then(Value::as_i64).map(|s| (s * 1000).to_string());
                return grafana_link(&text(args, "grafana_uid")?, None, args.get("grafana_vars"), ms("from"), ms("to"));
            }
        }
        "broker_topic_tail" | "broker_queue_snapshot" | "broker_message_progress" => {
            p.put("connection", text(args, "connectionId")).put("topic", broker_topic(args));
            if tool != "broker_topic_tail" {
                // The queue tools' answer is the queue view, whichever main view the owner chose last.
                p.put("view", Some("queue".into()));
            }
            "broker"
        }
        "broker_view_messages" => {
            let request = args.get("request")?;
            let read = request.get("read").cloned().unwrap_or(Value::Null);
            p.put("connection", text(request, "connection_id")).put("topic", broker_topic(request));
            match read.get("kind").and_then(Value::as_str) {
                Some("ledger_entry") => {
                    let message = text(&read, "ledger_id").zip(text(&read, "entry_id")).map(|(l, e)| format!("{l}:{e}"));
                    p.put("message", message);
                }
                Some("examine") => {
                    p.put("position", text(&read, "position")).put("from", text(&read, "from"));
                }
                _ => {}
            }
            "broker"
        }
        _ => return None,
    };
    build(module, &p.0).ok()
}

// --- delivering a link to the page ----------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Delivery {
    pub link: String,
    /// "ai": `penguin_open`; "link": a click (or the link Penguin was started with).
    pub source: &'static str,
}

fn queue() -> &'static Mutex<Vec<Delivery>> {
    static QUEUE: OnceLock<Mutex<Vec<Delivery>>> = OnceLock::new();
    QUEUE.get_or_init(Default::default)
}

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Kept at setup: links that arrive later (a click, the AI) reach the page through it.
pub(crate) fn set_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// Queues a link for the page, brings the window forward and tells the page. Whether a window was there to tell.
pub(crate) fn deliver(link: &str, source: &'static str) -> bool {
    // Only Penguin's own links; the page checks every parameter again before it opens anything.
    if !link.starts_with(PREFIX) || link.len() > MAX_LINK {
        return false;
    }
    {
        let mut queued = queue().lock().unwrap_or_else(|e| e.into_inner());
        // The same link told twice before the page took it (a cold start's link can come both ways) opens once.
        if queued.iter().any(|d| d.link == link) {
            return APP.get().is_some();
        }
        queued.push(Delivery { link: link.to_owned(), source });
        let extra = queued.len().saturating_sub(MAX_QUEUED);
        queued.drain(..extra);
    }
    let Some(app) = APP.get() else { return false };
    use tauri::Emitter;
    // Also from the menu bar (a background start): the window comes back with its Dock icon.
    crate::menu_bar::show_main_window(app);
    app.emit(OPEN_EVENT, ()).is_ok()
}

/// The page: every link not opened yet, oldest first (each is handed out once).
#[tauri::command]
pub(crate) fn open_link_take() -> Vec<Delivery> {
    std::mem::take(&mut *queue().lock().unwrap_or_else(|e| e.into_inner()))
}

// --- penguin_open ----------------------------------------------------------------------------------

/// The tool's flat arguments as the link's parameters, per module.
fn params_of(args: &Value) -> Result<(String, Vec<(String, String)>), BridgeError> {
    let module = text(args, "module").ok_or_else(|| BridgeError::invalid("module is required"))?;
    let mut p = Params(Vec::new());
    let s = |k: &str| text(args, k);
    match module.as_str() {
        "sls" => {
            // The window as every SLS tool takes it (seconds, epoch ms or ISO 8601); the link carries seconds.
            let mut window = args.clone();
            // A blank or null from / to is left out, as it was before the window was converted.
            if let Some(m) = window.as_object_mut() {
                m.retain(|k, _| !matches!(k.as_str(), "from" | "to") || text(args, k).is_some());
            }
            crate::ops::tools::sls_seconds(Some(&mut window))?;
            // An older caller's `case` (a 排查 before 2026-12-24) is accepted by the schema and left out of the link.
            for key in ["project", "logstore", "query", "from", "to", "preset", "find", "site", "env"] {
                p.put(key, text(&window, key));
            }
            if let Some(topic) = s("topic") {
                let query = crate::ops::sls::with_topic(&s("query").unwrap_or_default(), &topic);
                p.0.retain(|(k, _)| k != "query");
                p.put("query", Some(query));
            }
            if let Some(reverse) = args.get("reverse").and_then(Value::as_bool) {
                p.put("order", Some(if reverse { "newest" } else { "oldest" }.to_owned()));
            }
            if let Some(log) = args.get("log").filter(|v| !v.is_null()) {
                let part = |k: &str| text(log, k).ok_or_else(|| BridgeError::invalid(format!("log needs time, pack_id and pack_meta (from an sls_logs / sls_find log); {k} is missing")));
                p.put("log", Some(format!("{}|{}|{}", part("time")?, part("pack_id")?, part("pack_meta")?)));
            }
            for mark in args.get("mark").and_then(Value::as_array).into_iter().flatten() {
                p.put("mark", mark.as_str().map(str::to_owned));
            }
        }
        "grafana" => {
            let link_params = |vars: Option<&Value>| -> Vec<(String, String)> {
                let mut out = Vec::new();
                for (name, value) in vars.and_then(Value::as_object).into_iter().flatten() {
                    match value {
                        Value::String(v) => out.push(("var".to_owned(), format!("{name}={v}"))),
                        Value::Array(items) => out.extend(items.iter().filter_map(Value::as_str).map(|v| ("var".to_owned(), format!("{name}={v}")))),
                        _ => {}
                    }
                }
                out
            };
            p.put("uid", s("uid"));
            p.0.extend(link_params(args.get("vars")));
            p.put("from", s("from")).put("to", s("to")).put("panel", s("panel"));
        }
        "jenkins" => {
            p.put("job", s("job")).put("build", s("build"));
        }
        "vault" => {
            for key in ["site", "env", "mount", "path"] {
                p.put(key, s(key));
            }
        }
        "argocd" => {
            for key in ["site", "env", "app", "kind", "name", "pod", "container"] {
                p.put(key, s(key));
            }
        }
        "broker" => {
            for key in ["connection", "topic", "message", "position", "from"] {
                p.put(key, s(key));
            }
        }
        "client" | "rest" => {
            p.put("call", s("call"));
        }
        other => return Err(BridgeError::invalid(format!("unknown module {other}"))),
    }
    Ok((module, p.0))
}

async fn open(args: Value) -> Result<Value, BridgeError> {
    let (module, params) = params_of(&args)?;
    let link = build(&module, &params).map_err(BridgeError::invalid)?;
    let summary = ConfirmSummary {
        title: "在 Penguin 打开页面".into(),
        target: format!("Penguin › {module}"),
        operation: "open a page (navigate and pre-fill only; nothing is sent)".into(),
        payload_preview: link.clone(),
        ..Default::default()
    };
    authorize(&OPEN_VIEW, None, None, summary).await?;
    let opened = deliver(&link, "ai");
    let mut out = json!({ "opened": opened, "link": link });
    if !opened {
        out["note"] = json!("Penguin's window is not ready: the page opens once it is (the link is queued). The owner can also click the link.");
    }
    Ok(out)
}

fn schema() -> Value {
    let s = |max: u32, d: &str| json!({ "type": "string", "minLength": 1, "maxLength": max, "description": d });
    let time = |d: &str| json!({ "type": ["string", "integer"], "description": d });
    // Added after: one json! with every property goes past the macro's recursion limit.
    let log = json!({
        "type": "object",
        "required": ["time", "pack_id", "pack_meta"],
        "additionalProperties": false,
        "description": "sls: open Penguin at this one log in its place: the page runs this query over from / to in this order (reverse), opens the page holding the log and marks it, open, in its own row among the logs before and after it (its time, packId and packMeta from sls_logs / sls_find; their openInPenguin links already carry it). Give the query, from / to and reverse it was read with: its time must be inside from / to (none given: the half hour around it). A query with a | part cannot place it. Not with find",
        "properties": {
            "time": { "type": "integer", "minimum": 0, "description": "the log's time, unix seconds" },
            "pack_id": { "type": "string", "minLength": 1, "maxLength": 512, "description": "the log's packId" },
            "pack_meta": { "type": "string", "minLength": 1, "maxLength": 512, "description": "the log's packMeta" }
        }
    });
    let mark = json!({ "type": "array", "maxItems": 5, "items": { "type": "string", "pattern": "^[A-Za-z0-9_.@:-]{1,64}$", "description": "a field name in that log" }, "description": "sls with log: field names to mark (ringed) in that log's row, found at any depth (JSON inside text included), e.g. [\"operation\", \"httpStatus\"]" });
    let mut schema = json!({
        "type": "object",
        "required": ["module"],
        "additionalProperties": false,
        "properties": {
            "module": { "type": "string", "enum": MODULES.iter().map(|(m, ..)| *m).collect::<Vec<_>>(), "description": "Which page: sls (logs), grafana, jenkins, vault, argocd, broker, client or rest" },
            "project": s(256, "sls: SLS project (default: the configured one)"),
            "logstore": s(256, "sls: logstore (required for sls)"),
            "query": s(4096, "sls: the query, as sls_logs takes it"),
            "from": time("sls: window start, unix seconds, epoch ms or ISO 8601. grafana: now-6h style or epoch milliseconds. broker: earliest or latest (with position)"),
            "to": time("sls: window end, unix seconds, epoch ms or ISO 8601. grafana: now or epoch milliseconds"),
            "preset": { "type": "string", "pattern": "^[0-9]{1,4}[mhd]$", "description": "sls: a relative window instead of from/to, e.g. 15m, 1h, 7d" },
            // Kept so an older caller's `case` is not refused: the log page has one row of tabs (owner 2026-12-24).
            "case": s(64, "sls: no longer used; an older caller's value is accepted and ignored"),
            "find": s(4096, "sls: an id (trace id, request id) to look up in the window, as sls_find takes it"),
            "uid": s(128, "grafana: dashboard uid"),
            "vars": { "type": "object", "additionalProperties": { "type": ["string", "array"], "maxItems": 50, "items": { "type": "string", "maxLength": 512, "description": "One value of the variable" }, "description": "A value or a list of values" }, "description": "grafana: dashboard variables, name to value(s)" },
            "panel": { "type": "integer", "minimum": 0, "description": "grafana: panel id to scroll to and highlight" },
            "job": s(512, "jenkins: job full name, e.g. folder/job"),
            "build": { "type": "integer", "minimum": 1, "description": "jenkins: build number (opens its console)" },
            "site": s(64, "vault / argocd: site key from sites_list; sls: the site the logstore was read for (with env), shown on its tab"),
            "env": s(64, "vault / argocd: environment of the site; sls: with site"),
            "mount": s(256, "vault: secrets engine mount"),
            "path": s(1024, "vault: path inside the mount (the page shows the values; the link never carries one)"),
            "app": s(256, "argocd: application name"),
            "kind": s(128, "argocd: resource kind to select, e.g. Deployment (with name)"),
            "name": s(256, "argocd: resource name to select (with kind)"),
            "pod": s(256, "argocd: pod name to select"),
            "connection": s(128, "broker: connection id from broker_list_connections"),
            "topic": s(1024, "broker: full topic name, persistent://tenant/namespace/topic. sls: the log topic read (as sls_logs' topic)"),
            "message": { "type": "string", "pattern": "^[0-9]{1,19}:[0-9]{1,19}(:-?[0-9]{1,9}){0,2}$", "description": "broker: message id ledgerId:entryId to show" },
            "position": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "broker: nth message from `from` (earliest / latest)" },
            "call": { "type": "string", "pattern": "^[A-Za-z0-9-]{1,64}$", "description": "client / rest: the call id from a call_method / rest_send answer's openInPenguin link" }
        }
    });
    schema["properties"]["log"] = log;
    schema["properties"]["mark"] = mark;
    // Out of the literal above: one more key passes json!'s recursion limit.
    schema["properties"]["container"] = s(256, "argocd: the pod's container whose log to show (with pod)");
    schema["properties"]["reverse"] = json!({ "type": "boolean", "description": "sls: true opens newest first, false oldest first (as sls_logs' reverse)" });
    schema
}

pub(crate) fn register() {
    super::register_tool(
        "penguin_open",
        OPEN_VIEW,
        FnTool {
            description: "Open a page in the owner's Penguin window so they can see what you found: SLS logs, a Grafana dashboard, a Jenkins build, a Vault path, an Argo CD app or pod, a Broker topic or message, or a Client / REST call you made (by its call id). For SLS, log + mark open the search at one exact log, in its place (its own page, marked among the logs around it), its key fields ringed (e.g. mark [\"operation\", \"httpStatus\"]). Only navigates and pre-fills: nothing is sent, triggered, written or deleted, and no secret goes into the link. Answers {opened, link}; the link (penguin://open/...) can also be given to the owner to click. Many answers already carry one in meta.openInPenguin.",
            schema,
            ui_command: "open_link_take",
            example: || json!({ "module": "sls", "logstore": "app-log", "query": "level: ERROR", "preset": "1h" }),
            mcp_name: None,
            timeout: Duration::from_secs(10),
            run: |args| Box::pin(open(args)),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn builds_one_link_per_module() {
        type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str);
        let cases: &[Case] = &[
            ("sls", &[("logstore", "app"), ("query", "level: ERROR and svc: pay"), ("from", "1700000000"), ("to", "1700003600"), ("case", "退款失败")], "penguin://open/sls?logstore=app&query=level%3A+ERROR+and+svc%3A+pay&from=1700000000&to=1700003600&case=%E9%80%80%E6%AC%BE%E5%A4%B1%E8%B4%A5"),
            ("grafana", &[("uid", "abc-1"), ("var", "env=qat"), ("var", "env=uat"), ("from", "now-6h"), ("panel", "12")], "penguin://open/grafana?uid=abc-1&var=env%3Dqat&var=env%3Duat&from=now-6h&panel=12"),
            ("jenkins", &[("job", "team/deploy"), ("build", "42")], "penguin://open/jenkins?job=team%2Fdeploy&build=42"),
            ("vault", &[("site", "CP"), ("env", "QAT"), ("mount", "secret"), ("path", "app/config")], "penguin://open/vault?site=CP&env=QAT&mount=secret&path=app%2Fconfig"),
            ("argocd", &[("site", "CP"), ("env", "QAT"), ("app", "pay"), ("pod", "pay-7c9-x")], "penguin://open/argocd?site=CP&env=QAT&app=pay&pod=pay-7c9-x"),
            ("broker", &[("connection", "c1"), ("topic", "persistent://public/default/orders"), ("message", "12:3")], "penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Fpublic%2Fdefault%2Forders&message=12%3A3"),
            ("client", &[("call", "0b9f6c1e-7d2a-4c47-9d5e-3f1a2b3c4d5e")], "penguin://open/client?call=0b9f6c1e-7d2a-4c47-9d5e-3f1a2b3c4d5e"),
            ("rest", &[("call", "c-1")], "penguin://open/rest?call=c-1"),
            // One alert in Grafana's alerts / 告警初诊 view (no dashboard).
            ("grafana", &[("alert", "a1b2c3d4e5f60718")], "penguin://open/grafana?alert=a1b2c3d4e5f60718"),
        ];
        for (module, params, want) in cases {
            assert_eq!(build(module, &p(params)).as_deref(), Ok(*want), "{module}");
        }
    }

    #[test]
    fn refuses_bad_links() {
        let bad: &[(&str, &[(&str, &str)])] = &[
            ("nope", &[("x", "1")]),
            ("sls", &[("query", "a")]),                                   // no logstore
            ("sls", &[("logstore", "a"), ("token", "x")]),                // unknown parameter
            ("sls", &[("logstore", "a"), ("logstore", "b")]),             // twice
            ("sls", &[("logstore", "a"), ("query", "authorization: Bearer abcdefghijklmnop")]),
            ("sls", &[("logstore", "a"), ("query", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc")]),
            ("sls", &[("logstore", "a"), ("query", "password=hunter2hunter2")]),
            ("sls", &[("logstore", "a"), ("query", "javascript:alert(1)")]),
            ("sls", &[("logstore", "a"), ("query", "x\u{0}y")]),
            ("sls", &[("logstore", "a"), ("from", "-5")]),
            ("sls", &[("logstore", "a"), ("query", &"q".repeat(MAX_QUERY + 1))]),
            ("grafana", &[("uid", "../etc")]),
            ("grafana", &[("uid", "a"), ("from", "yesterday")]),
            ("grafana", &[("from", "now-6h")]),                           // neither a dashboard nor an alert
            ("grafana", &[("alert", "fp/../x")]),
            ("jenkins", &[("job", "a"), ("build", "1x")]),
            ("vault", &[("site", "CP"), ("env", "QAT"), ("path", "a/../b")]),
            ("broker", &[("connection", "c"), ("topic", "orders")]),
            ("broker", &[("connection", "c"), ("view", "split")]),             // only the queue view is named
            ("bots", &[("bot", "b1")]),                                   // the bots page is gone
            ("client", &[("call", "x y")]),
        ];
        for (module, params) in bad {
            assert!(build(module, &p(params)).is_err(), "{module} {params:?}");
        }
        // A trace id is not a secret: sls_find's link keeps it.
        assert!(build("sls", &p(&[("logstore", "a"), ("find", "4bf92f3577b34da6a3ce929d0e0e4736")])).is_ok());
    }

    /// CP UAT 2026-11-29: a trace_id search (7 hits) and a span_id search (0 hits) of one id gave the same link, and so
    /// did the other order and page 2. A link carries the query (sls_find's own field filter), the order and the page.
    #[test]
    fn sls_links_carry_the_query_order_and_page_they_were_read_with() {
        let find = |field: &str| {
            let mut data = json!({ "query": format!("{field}: \"4bf92f35\""), "logs": [] });
            for_result("sls_find", &json!({ "logstore": "app", "from": 1, "to": 2, "id": "4bf92f35", "fields": [field] }), &mut data).unwrap()
        };
        let (trace, span) = (find("trace_id"), find("span_id"));
        assert_ne!(trace, span);
        assert!(trace.contains("query=trace_id%3A+%224bf92f35%22") && trace.contains("order=newest"), "{trace}");
        let page = |extra: Value| {
            let mut args = json!({ "logstore": "app", "from": 1, "to": 2, "query": "level: ERROR", "line": 20 });
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            for_result("sls_logs", &args, &mut json!({ "logs": [] })).unwrap()
        };
        let (newest, oldest, second) = (page(json!({ "reverse": true })), page(json!({ "reverse": false })), page(json!({ "reverse": true, "offset": 20 })));
        assert!(newest.ends_with("&order=newest") && oldest.ends_with("&order=oldest"), "{newest} {oldest}");
        assert!(second.ends_with("&order=newest&page=2&size=20"), "{second}");
        // Each log's own link carries them too.
        let mut data = json!({ "logs": [{ "time": 1, "packId": "P-1", "packMeta": "0|M|1|1" }] });
        for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2, "query": "x", "line": 20, "offset": 40, "reverse": true }), &mut data).unwrap();
        assert!(data["logs"][0]["openInPenguin"].as_str().unwrap().contains("order=newest&page=3&size=20&log="), "{}", data["logs"][0]);
        for bad in [("order", "sideways"), ("page", "0"), ("size", "500")] {
            assert!(build("sls", &[("logstore".into(), "a".into()), (bad.0.into(), bad.1.into())]).is_err(), "{bad:?}");
        }
    }

    /// CP UAT 2026-11-29 #41: an SLS link lost the topic it was read with, penguin_open could not say the order, and
    /// sls_context / sls_patterns / grafana_compare answers had no meta.openInPenguin.
    #[test]
    fn sls_links_keep_the_topic_and_order_and_context_patterns_compare_have_links() {
        let topic = for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2, "query": "level: ERROR | select count(*) as n", "topic": "pay \"x\"" }), &mut json!({ "logs": [] })).unwrap();
        let query = url::form_urlencoded::parse(topic.split_once('?').unwrap().1.as_bytes()).find(|(k, _)| k == "query").unwrap().1.into_owned();
        assert_eq!(query, "__topic__: \"pay \\\"x\\\"\" and (level: ERROR) | select count(*) as n");
        let (module, params) = params_of(&json!({ "module": "sls", "logstore": "app", "query": "*", "topic": "pay", "reverse": true, "log": { "time": 5, "pack_id": "P", "pack_meta": "0|M|1|1" } })).unwrap();
        let link = build(&module, &params).unwrap();
        assert!(link.contains("query=__topic__%3A+%22pay%22") && link.contains("order=newest") && link.contains("log=5%7CP%7C0%7CM%7C1%7C1"), "{link}");
        assert!(params_of(&json!({ "module": "sls", "logstore": "app", "reverse": false })).unwrap().1.contains(&("order".into(), "oldest".into())));
        // penguin_open's SLS window as the SLS tools take it: seconds, epoch ms or ISO 8601, the link in seconds.
        let (_, window) = params_of(&json!({ "module": "sls", "logstore": "app", "from": 1_700_000_000_000_i64, "to": "2023-11-15T07:13:20+08:00" })).unwrap();
        assert!(window.contains(&("from".into(), "1700000000".into())) && window.contains(&("to".into(), "1700003600".into())), "{window:?}");
        assert_eq!(params_of(&json!({ "module": "sls", "logstore": "app", "from": "yesterday" })).unwrap_err().code, "INVALID_ARGS");
        // A blank or null window end is left out, as before, not refused.
        let (_, window) = params_of(&json!({ "module": "sls", "logstore": "app", "from": " ", "to": null, "preset": "1h" })).unwrap();
        assert!(!window.iter().any(|(k, _)| k == "from" || k == "to") && window.contains(&("preset".into(), "1h".into())), "{window:?}");
        let context = for_result("sls_context", &json!({ "logstore": "app", "pack_id": "P-1", "pack_meta": "0|M|1|1" }), &mut json!({ "logs": [{ "time": 1_700_000_000, "index": -1 }, { "time": 1_700_000_005, "index": 0 }] })).unwrap();
        assert_eq!(context, "penguin://open/sls?logstore=app&from=1699999105&to=1700000905&log=1700000005%7CP-1%7C0%7CM%7C1%7C1");
        let patterns = for_result("sls_patterns", &json!({ "logstore": "app", "from": 1_700_000_000, "to": 1_700_000_300, "query": "level: ERROR" }), &mut json!({})).unwrap();
        assert_eq!(patterns, "penguin://open/sls?logstore=app&query=level%3A+ERROR&from=1700000000&to=1700000300");
        let topic = for_result("sls_patterns", &json!({ "logstore": "app", "from": 1, "to": 2, "query": "level: ERROR", "topic": "pay" }), &mut json!({})).unwrap();
        assert!(topic.contains("query=__topic__%3A+%22pay%22+and+%28level%3A+ERROR%29"), "{topic}");
        let compare = for_result("grafana_compare", &json!({ "uid": "abc", "baseline": { "from": "1700000000000", "to": "1700000600000" }, "current": { "from": "1700003600000", "to": "1700004200000" }, "panel_ids": [7] }), &mut json!({})).unwrap();
        assert_eq!(compare, "penguin://open/grafana?uid=abc&from=1700003600000&to=1700004200000&panel=7");
    }

    #[test]
    fn a_jenkins_trigger_answer_carries_the_job_link() {
        // A trigger or a rerun opens its job, where the new build lands.
        for args in [json!({ "job": "a/b" }), json!({ "job": "a/b", "from_build": 7 })] {
            assert_eq!(for_result("jenkins_trigger", &args, &mut json!({ "queueId": 9 })).unwrap(), "penguin://open/jenkins?job=a%2Fb");
        }
    }

    #[test]
    fn answers_carry_links_built_from_their_arguments() {
        let mut data = json!({ "logs": [] });
        let link = for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2, "query": "x" }), &mut data).unwrap();
        assert_eq!(link, "penguin://open/sls?logstore=app&query=x&from=1&to=2&order=oldest", "sls_logs reads oldest first unless reverse");
        let link = for_result("jenkins_console", &json!({ "job": "a/b", "build": 7 }), &mut data).unwrap();
        assert_eq!(link, "penguin://open/jenkins?job=a%2Fb&build=7");
        let link = for_result("grafana_dashboard_read", &json!({ "uid": "d1", "vars": { "env": ["qat"] }, "panel_ids": [4] }), &mut data).unwrap();
        assert_eq!(link, "penguin://open/grafana?uid=d1&var=env%3Dqat&panel=4");
        let args = json!({ "request": { "connection_id": "c1", "session_id": "s", "tenant": "t", "namespace": "n", "topic": "o", "persistent": true, "read": { "kind": "ledger_entry", "ledger_id": 5, "entry_id": 6 } } });
        assert_eq!(for_result("broker_view_messages", &args, &mut data).unwrap(), "penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Ft%2Fn%2Fo&message=5%3A6");
        // The queue tools open the queue view; the tail opens the topic as the owner left it.
        let topic = json!({ "connectionId": "c1", "tenant": "t", "namespace": "n", "topic": "o", "persistent": true });
        for tool in ["broker_queue_snapshot", "broker_message_progress"] {
            assert_eq!(for_result(tool, &topic, &mut data).unwrap(), "penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Ft%2Fn%2Fo&view=queue", "{tool}");
        }
        assert_eq!(for_result("broker_topic_tail", &topic, &mut data).unwrap(), "penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Ft%2Fn%2Fo");
        // A secret-looking query: no link at all.
        assert!(for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2, "query": "token=abcdefgh12345678" }), &mut data).is_none());
        // Lists: each item that names its page gets a link of its own.
        let mut alerts = json!({ "groups": [{ "dashboardUid": "d9", "panelId": 3 }, { "dashboardUid": null }] });
        assert!(for_result("grafana_alert_summary", &json!({}), &mut alerts).is_none());
        assert_eq!(alerts["groups"][0]["openInPenguin"], "penguin://open/grafana?uid=d9&panel=3");
        assert!(alerts["groups"][1].get("openInPenguin").is_none());
        assert!(for_result("sls_projects", &json!({}), &mut data).is_none());
    }

    /// CP UAT 2026-11-29 (#41): an Argo link had no container, and argocd_logs / events / diff / history and
    /// ops_investigate had no openInPenguin.
    #[test]
    fn every_argo_answer_and_an_investigation_link_to_their_page() {
        let mut data = json!({});
        let at = json!({ "site": "CP", "env": "UAT", "app": "fpms-nt", "pod": "api-7c9-x", "container": "sidecar" });
        assert_eq!(for_result("argocd_logs", &at, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt&pod=api-7c9-x&container=sidecar");
        assert_eq!(for_result("argocd_pod", &at, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt&pod=api-7c9-x");
        let app = json!({ "site": "CP", "env": "UAT", "app": "fpms-nt" });
        for tool in ["argocd_diff", "argocd_history"] {
            assert_eq!(for_result(tool, &app, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt", "{tool}");
        }
        let events = json!({ "site": "CP", "env": "UAT", "app": "fpms-nt", "resource": "config-internal", "namespace": "ns", "kind": "Rollout" });
        assert_eq!(for_result("argocd_events", &events, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt&kind=Rollout&name=config-internal");
        let pod_events = json!({ "site": "CP", "env": "UAT", "app": "fpms-nt", "resource": "api-7c9-x", "namespace": "ns" });
        assert_eq!(for_result("argocd_events", &pod_events, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt");
        let inv = json!({ "service": "s", "site": "CP", "env": "UAT", "from": 1, "to": 2, "argo_app": "fpms-nt", "grafana_uid": "d1" });
        assert_eq!(for_result("ops_investigate", &inv, &mut data).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=fpms-nt");
        assert_eq!(for_result("ops_investigate", &json!({ "service": "s", "from": 1, "to": 2, "grafana_uid": "d1" }), &mut data).unwrap(), "penguin://open/grafana?uid=d1&from=1000&to=2000");
        // penguin_open takes the container too.
        let (module, params) = params_of(&json!({ "module": "argocd", "site": "CP", "env": "UAT", "app": "a", "pod": "p", "container": "c" })).unwrap();
        assert_eq!(build(&module, &params).unwrap(), "penguin://open/argocd?site=CP&env=UAT&app=a&pod=p&container=c");
    }

    #[test]
    fn the_tool_arguments_become_the_link() {
        let (module, params) = params_of(&json!({ "module": "grafana", "uid": "d1", "vars": { "env": "qat" }, "from": "now-1h", "panel": 2 })).unwrap();
        assert_eq!(build(&module, &params).unwrap(), "penguin://open/grafana?uid=d1&var=env%3Dqat&from=now-1h&panel=2");
        assert!(params_of(&json!({ "module": "settings" })).is_err());
        assert!(params_of(&json!({ "module": "bots", "bot": "b1" })).is_err());
    }

    // --- one exact log, its fields marked (linkage item 1) ---

    const PAIR_LOG: &str = "1795868758|5F2C1A9B3D7E4C10-1|0|MTc5NTg2ODc1OA==|1|0";

    #[test]
    fn builds_a_log_link_with_marks() {
        let link = build("sls", &p(&[("logstore", "app"), ("log", PAIR_LOG), ("mark", "operation"), ("mark", "httpStatus")])).unwrap();
        assert_eq!(link, "penguin://open/sls?logstore=app&log=1795868758%7C5F2C1A9B3D7E4C10-1%7C0%7CMTc5NTg2ODc1OA%3D%3D%7C1%7C0&mark=operation&mark=httpStatus");
        // A log alone (no marks) is a link too.
        assert!(build("sls", &p(&[("logstore", "app"), ("log", PAIR_LOG)])).is_ok());
    }

    #[test]
    fn refuses_bad_log_and_mark() {
        let six: Vec<(&str, &str)> = [("logstore", "a"), ("log", PAIR_LOG)].into_iter().chain(["a", "b", "c", "d", "e", "f"].map(|m| ("mark", m))).collect();
        let long = "m".repeat(65);
        let bad: &[&[(&str, &str)]] = &[
            &[("logstore", "a"), ("log", "x|PACK|0|meta|1|0")],               // time not digits
            &[("logstore", "a"), ("log", "1795868758|PACK")],                 // no packMeta
            &[("logstore", "a"), ("log", "1795868758||0|meta|1|0")],          // empty packId
            &[("logstore", "a"), ("log", "1795868758|PA CK|0|meta|1|0")],     // a space
            &[("logstore", "a"), ("log", PAIR_LOG), ("log", PAIR_LOG)],       // twice
            &[("logstore", "a"), ("log", PAIR_LOG), ("mark", "http status")],
            &[("logstore", "a"), ("log", PAIR_LOG), ("mark", &long)],
            &[("logstore", "a"), ("log", PAIR_LOG), ("mark", "token=abcdefgh12345678")],
            &six,
            &[("logstore", "a"), ("mark", "httpStatus")],                     // mark without log
            &[("logstore", "a"), ("log", PAIR_LOG), ("find", "trace-1")],     // two "current" rows
        ];
        for params in bad {
            assert!(build("sls", &p(params)).is_err(), "{params:?}");
        }
        // Five marks are fine.
        assert!(build("sls", &p(&six[..7])).is_ok());
    }

    #[test]
    fn penguin_open_takes_log_and_mark() {
        let args = json!({ "module": "sls", "logstore": "app", "log": { "time": 1_795_868_758_i64, "pack_id": "5F2C1A9B3D7E4C10-1", "pack_meta": "0|MTc5NTg2ODc1OA==|1|0" }, "mark": ["operation", "httpStatus"] });
        let (module, params) = params_of(&args).unwrap();
        assert_eq!(build(&module, &params).unwrap(), build("sls", &p(&[("logstore", "app"), ("log", PAIR_LOG), ("mark", "operation"), ("mark", "httpStatus")])).unwrap());
        let half = json!({ "module": "sls", "logstore": "app", "log": { "time": 1, "pack_id": "P" } });
        assert_eq!(params_of(&half).unwrap_err().code, "INVALID_ARGS");
        let schema = schema();
        assert_eq!(schema["properties"]["log"]["required"], json!(["time", "pack_id", "pack_meta"]));
        assert_eq!(schema["properties"]["mark"]["maxItems"], 5);
    }

    #[test]
    fn penguin_open_still_takes_an_old_case_and_offers_none() {
        // One row of tabs since 2026-12-24: an older caller's case passes the schema (the page leaves it aside), and no
        // argument tells an AI about a 排查 any more.
        let schema = schema();
        assert!(crate::ai_bridge::schema::validate(&schema, &json!({ "module": "sls", "logstore": "app", "case": "退款失败" })).is_ok());
        let (_, params) = params_of(&json!({ "module": "sls", "logstore": "app", "case": "退款失败" })).unwrap();
        assert_eq!(params, p(&[("logstore", "app")]));
        assert!(!schema.to_string().contains("排查"));
    }

    fn logs_of(n: usize) -> Value {
        json!({ "logs": (0..n).map(|i| json!({ "time": 1_795_868_000 + i as i64, "packId": format!("PACK-{i}"), "packMeta": format!("0|bWV0YQ==|{i}|0"), "fields": { "content": "x" } })).collect::<Vec<_>>(), "count": n, "complete": true })
    }

    #[test]
    fn each_listed_log_gets_a_link_to_itself() {
        let mut data = logs_of(3);
        data["logs"][1]["packId"] = Value::Null; // an aggregate row: no pair, no link
        let args = json!({ "project": "p", "logstore": "app", "query": "level: ERROR", "from": 1, "to": 2 });
        let meta = for_result("sls_logs", &args, &mut data).unwrap();
        assert_eq!(meta, "penguin://open/sls?project=p&logstore=app&query=level%3A+ERROR&from=1&to=2&order=oldest");
        assert_eq!(data["logs"][0]["openInPenguin"], format!("{meta}&log=1795868000%7CPACK-0%7C0%7CbWV0YQ%3D%3D%7C0%7C0"));
        assert!(data["logs"][1].get("openInPenguin").is_none());
        assert!(data["logs"][2]["openInPenguin"].as_str().unwrap().contains("log=1795868002%7CPACK-2"));
        // sls_find: its own query, never find.
        let mut found = json!({ "id": "trace-1", "query": "traceId: \"trace-1\"", "logs": logs_of(1)["logs"] });
        let meta = for_result("sls_find", &json!({ "logstore": "app", "id": "trace-1", "from": 1, "to": 2 }), &mut found).unwrap();
        assert!(meta.contains("find=trace-1"));
        let one = found["logs"][0]["openInPenguin"].as_str().unwrap();
        assert!(one.contains("query=traceId%3A+%22trace-1%22") && !one.contains("find=") && one.contains("log="), "{one}");
        // sls_find over a site · environment: each logstore's logs link to that logstore.
        let mut place = json!({ "site": "AP", "env": "PROD", "logstores": [{ "project": "p2", "logstore": "s2", "result": { "query": "\"trace-1\"", "logs": logs_of(1)["logs"] } }, { "project": "p3", "logstore": "s3", "error": { "code": "X" } }] });
        assert!(for_result("sls_find", &json!({ "site": "AP", "env": "PROD", "id": "trace-1", "from": 1, "to": 2 }), &mut place).is_none());
        let one = place["logstores"][0]["result"]["logs"][0]["openInPenguin"].as_str().unwrap();
        assert!(one.starts_with("penguin://open/sls?project=p2&logstore=s2&query=%22trace-1%22&from=1&to=2&order=newest&site=AP&env=PROD&log="), "{one}");
    }

    /// Session speed P1 (2026-12-01): sls_find's newest hit over every logstore is the answer's own openInPenguin; an
    /// answer with no hit has none.
    #[test]
    fn sls_find_puts_its_best_hit_on_top() {
        let mut older = logs_of(1)["logs"].clone();
        older[0]["time"] = json!(1_795_867_000);
        older[0]["packId"] = json!("OLD");
        let mut place = json!({ "site": "AP", "env": "PROD", "logstores": [
            { "project": "p1", "logstore": "s1", "result": { "query": "\"t\"", "logs": older } },
            { "project": "p2", "logstore": "s2", "result": { "query": "\"t\"", "logs": logs_of(1)["logs"] } },
            { "project": "p3", "logstore": "s3", "result": { "query": "\"t\"", "logs": [] } },
        ] });
        for_result("sls_find", &json!({ "site": "AP", "env": "PROD", "id": "t", "from": 1, "to": 2 }), &mut place);
        assert_eq!(place["openInPenguin"], place["logstores"][1]["result"]["logs"][0]["openInPenguin"], "{place}");
        assert!(place["openInPenguin"].as_str().unwrap().contains("logstore=s2"));
        let mut single = json!({ "id": "t", "query": "\"t\"", "logs": logs_of(2)["logs"] });
        for_result("sls_find", &json!({ "logstore": "app", "id": "t", "from": 1, "to": 2 }), &mut single);
        assert_eq!(single["openInPenguin"], single["logs"][1]["openInPenguin"], "the newer of the two");
        // Nothing found (P2): the search itself, to open once a late log has arrived; over a place, the first
        // logstore read (a failed one is skipped).
        let mut none = json!({ "id": "t", "query": "\"t\"", "logs": [] });
        for_result("sls_find", &json!({ "logstore": "app", "id": "t", "from": 1, "to": 2 }), &mut none);
        assert_eq!(none["openInPenguin"], json!("penguin://open/sls?logstore=app&query=%22t%22&from=1&to=2&order=newest"));
        let mut empty = json!({ "site": "AP", "env": "PROD", "logstores": [
            { "project": "p1", "logstore": "s1", "error": { "code": "X" } },
            { "project": "p2", "logstore": "s2", "result": { "query": "reqid: \"t\"", "logs": [] } },
        ] });
        for_result("sls_find", &json!({ "site": "AP", "env": "PROD", "id": "t", "from": 1, "to": 2 }), &mut empty);
        assert_eq!(empty["openInPenguin"], empty["logstores"][1]["openInPenguin"], "{empty}");
        assert!(empty["openInPenguin"].as_str().unwrap().contains("logstore=s2&query=reqid"));
    }

    /// Linkage item 2: over a site · environment each logstore links to its window there with the place (failed ones
    /// too), its logs carry the place, and a window given in milliseconds or ISO 8601 links in seconds.
    #[test]
    fn a_places_links_carry_its_site_env_and_seconds() {
        let mut place = json!({ "site": "AP", "env": "PROD", "logstores": [{ "project": "p2", "logstore": "s2", "result": { "query": "\"t\"", "logs": logs_of(1)["logs"] } }, { "project": "p3", "logstore": "s3", "error": { "code": "X" } }] });
        assert!(for_result("sls_find", &json!({ "site": "AP", "env": "PROD", "id": "t", "from": 1_700_000_000_000_i64, "to": "2023-11-14T23:13:20Z" }), &mut place).is_none());
        assert_eq!(place["logstores"][1]["openInPenguin"], json!("penguin://open/sls?project=p3&logstore=s3&from=1700000000&to=1700003600&site=AP&env=PROD"));
        assert_eq!(place["logstores"][0]["openInPenguin"], json!("penguin://open/sls?project=p2&logstore=s2&query=%22t%22&from=1700000000&to=1700003600&site=AP&env=PROD"));
        let log = place["logstores"][0]["result"]["logs"][0]["openInPenguin"].as_str().unwrap();
        assert!(log.contains("from=1700000000&to=1700003600") && log.contains("site=AP&env=PROD&log="), "{log}");
        let mut summary = json!({ "site": "AP", "env": "PROD", "logstores": [{ "project": "p2", "logstore": "s2", "result": {} }] });
        assert!(for_result("sls_error_summary", &json!({ "site": "AP", "env": "PROD", "from": 1, "to": 2 }), &mut summary).is_none());
        assert_eq!(summary["logstores"][0]["openInPenguin"], json!("penguin://open/sls?project=p2&logstore=s2&from=1&to=2&site=AP&env=PROD"));
        let mut single = logs_of(1);
        let meta = for_result("sls_logs", &json!({ "logstore": "app", "from": "2023-11-14T22:13:20Z", "to": 1_700_003_600_000_i64 }), &mut single).unwrap();
        assert!(meta.contains("from=1700000000&to=1700003600"), "{meta}");
        assert!(build("sls", &p(&[("logstore", "a"), ("site", "AP")])).is_err(), "half a place");
        assert!(build("sls", &p(&[("logstore", "a"), ("site", "A P"), ("env", "PROD")])).is_err());
        assert!(build("sls", &p(&[("logstore", "a"), ("site", "AP"), ("env", "PROD")])).is_ok());
    }

    #[test]
    fn a_secret_never_reaches_a_log_link() {
        let mut data = logs_of(2);
        assert!(for_result("sls_logs", &json!({ "logstore": "app", "query": "token=abcdefgh12345678", "from": 1, "to": 2 }), &mut data).is_none());
        assert!(data["logs"].as_array().unwrap().iter().all(|log| log.get("openInPenguin").is_none()));
    }

    #[test]
    fn log_links_never_cost_the_answer_a_log() {
        let cap = crate::ai_bridge::catalog::result_cap("sls_logs");
        // Fill the answer to just under the cap: only the links that still fit are added, newest first.
        let mut data = logs_of(100);
        let room = cap - crate::ai_bridge::envelope::size(&data) - 64;
        let pad = room - 2_000;
        data["logs"][0]["fields"]["content"] = json!("y".repeat(pad));
        for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2 }), &mut data).unwrap();
        assert!(crate::ai_bridge::envelope::size(&data) <= cap, "over the cap");
        let linked: Vec<i64> = data["logs"].as_array().unwrap().iter().filter(|l| l.get("openInPenguin").is_some()).map(|l| l["time"].as_i64().unwrap()).collect();
        assert!(!linked.is_empty() && linked.len() < 100, "{}", linked.len());
        let newest = data["logs"].as_array().unwrap().iter().map(|l| l["time"].as_i64().unwrap()).max().unwrap();
        assert!(linked.contains(&newest), "the newest log is linked first");
        assert_eq!(data["logs"].as_array().unwrap().len(), 100);
    }

    #[test]
    fn a_hundred_log_links_compile_each_pattern_once() {
        let mut data = logs_of(100);
        for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2 }), &mut data).unwrap();
        let before = COMPILED.with(std::cell::Cell::get);
        let mut data = logs_of(100);
        for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2 }), &mut data).unwrap();
        assert_eq!(COMPILED.with(std::cell::Cell::get), before, "no pattern compiled again");
    }

    #[test]
    fn the_queue_hands_each_link_out_once() {
        let _ = open_link_take();
        assert!(!deliver("https://evil.example/", "link"), "only penguin://open/ links are queued");
        deliver("penguin://open/rest?call=c-1", "link");
        assert_eq!(open_link_take(), vec![Delivery { link: "penguin://open/rest?call=c-1".into(), source: "link" }]);
        assert!(open_link_take().is_empty());
        for i in 0..(MAX_QUEUED + 4) {
            deliver(&format!("penguin://open/rest?call=c-{i}"), "ai");
        }
        let all = open_link_take();
        assert_eq!(all.len(), MAX_QUEUED);
        assert_eq!(all.last().unwrap().link, format!("penguin://open/rest?call=c-{}", MAX_QUEUED + 3));
    }

    /// Gap 2026-11-29: sls_logs / sls_histogram read by site and env open the logstore they read (the answer's place).
    #[test]
    fn an_sls_read_by_site_and_env_links_the_logstore_it_read() {
        let args = json!({ "site": "CP", "env": "QAT", "from": 1, "to": 2, "query": "x" });
        for tool in ["sls_logs", "sls_histogram"] {
            let mut data = json!({ "place": { "site": "CP", "env": "QAT", "project": "qat-logs", "logstore": "app-log" }, "logs": [{ "time": 1, "packId": "P-1", "packMeta": "0|M|1|1" }] });
            let link = for_result(tool, &args, &mut data).unwrap();
            assert!(link.contains("project=qat-logs") && link.contains("logstore=app-log"), "{tool}: {link}");
            if tool == "sls_logs" {
                assert!(data["logs"][0]["openInPenguin"].as_str().unwrap().contains("logstore=app-log"), "{}", data["logs"][0]);
            }
        }
    }

    /// Plan sls-open-in-place §5.4: an sls_logs answer read with `at` opens at that log, in the order and at the page size it
    /// was placed in (the page the AI was told); each listed log still links to itself as before.
    #[test]
    fn an_at_read_links_its_meta_to_the_log() {
        let mut data = logs_of(2);
        let at = json!({ "time": 1_795_868_001, "pack_id": "PACK-1", "pack_meta": "0|bWV0YQ==|1|0" });
        let args = json!({ "project": "p", "logstore": "app", "query": "level: ERROR", "from": 1, "to": 2, "line": 20, "reverse": true, "at": at });
        let meta = for_result("sls_logs", &args, &mut data).unwrap();
        let search = "penguin://open/sls?project=p&logstore=app&query=level%3A+ERROR&from=1&to=2&order=newest";
        assert_eq!(meta, format!("{search}&log=1795868001%7CPACK-1%7C0%7CbWV0YQ%3D%3D%7C1%7C0&size=20"));
        assert_eq!(data["logs"][0]["openInPenguin"], format!("{search}&log=1795868000%7CPACK-0%7C0%7CbWV0YQ%3D%3D%7C0%7C0"));
        // No line: the page of 100 it was placed in; oldest first by default.
        let meta = for_result("sls_logs", &json!({ "logstore": "app", "from": 1, "to": 2, "at": at }), &mut logs_of(1)).unwrap();
        assert!(meta.ends_with("&order=oldest&log=1795868001%7CPACK-1%7C0%7CbWV0YQ%3D%3D%7C1%7C0&size=100"), "{meta}");
        // Only sls_logs takes at: another tool's link never carries it.
        let histogram = for_result("sls_histogram", &json!({ "logstore": "app", "from": 1, "to": 2, "at": at }), &mut json!({})).unwrap();
        assert!(!histogram.contains("log=") && !histogram.contains("size="), "{histogram}");
    }
}
