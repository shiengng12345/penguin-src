//! 导入全部设置, compared: each thing the file holds next to the same thing here, and an import that takes, item by
//! item, the side the owner picked (Settings › 数据与缓存).
//!
//! - Both sides are documents of the same shape: the file's sections, and this machine's export with whatever the
//!   file left out taken out the same way (`here_like`), so a password the file leaves blank is not "different".
//! - The owner's picks build one merged document, which the ordinary import then applies (checks, backup, undo).
//! - An environment's addresses, its Vault / Argo CD credentials (bound to those addresses), its Vault default mount,
//!   its SLS 日志 and its Pulsar bindings are one item, Jenkins' address and credential another, Grafana's address, root CA, Argo
//!   CD link and token a third, SLS's settings and AccessKey a fourth, and the platform's address and token a fifth: picking them apart would leave a password
//!   sent to an address it was not entered for. Signing keys follow their Client environment and REST secrets the requests that
//!   use them.
//! - Not picked: what differs or only the file has comes from the file; what only this machine has stays.
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::{BOT_MODULE, ENVIRONMENT_FIELDS, REST_KINDS};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Side {
    Here,
    File,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum State {
    Same,
    Differs,
    OnlyHere,
    OnlyFile,
}

/// One line of a side as the page shows it: `key` a field name the page words (`vaultUrl`, `vault.secret`), or a
/// variable or header name.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct Line {
    pub key: String,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub id: String,
    /// The export area it belongs to (`CHOICES`' areas): the page groups by it.
    pub area: &'static str,
    pub label: String,
    pub state: State,
    pub here: Option<Vec<Line>>,
    pub file: Option<Vec<Line>>,
}

/// A thing of one side: what decides "the same", and what the page shows.
struct Entry {
    area: &'static str,
    label: String,
    value: Value,
}

const MAX_LINES: usize = 60;

fn up(text: &str) -> String {
    text.trim().to_ascii_uppercase()
}

fn text_of(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn array<'a>(sections: &'a Map<String, Value>, section: &str, field: &str) -> Option<&'a Vec<Value>> {
    sections.get(section)?.get(field)?.as_array()
}

fn has(sections: &Map<String, Value>, section: &str, field: &str) -> bool {
    sections.get(section).and_then(Value::as_object).is_some_and(|s| s.contains_key(field))
}

fn env_id(site: &str, env: &str) -> String {
    format!("env:{}/{}", up(site), up(env))
}

fn cred_place(item: &Value) -> (String, String, String) {
    (text_of(item, "system"), up(&text_of(item, "site")), up(&text_of(item, "env")))
}

/// Each environment of the sites list, with its credentials and bindings; a site without environments as itself.
fn site_entries(sections: &Map<String, Value>, out: &mut BTreeMap<String, Entry>) {
    let Some(sites) = array(sections, "sites", "sites") else { return };
    let creds = array(sections, "sites", "credentials");
    let bindings = array(sections, "sites", "pulsarBindings");
    for site in sites {
        let key = text_of(site, "key");
        let envs = site.get("environments").and_then(Value::as_array).cloned().unwrap_or_default();
        if envs.is_empty() {
            out.insert(format!("site:{}", up(&key)), Entry { area: "sites", label: key.clone(), value: json!({}) });
        }
        for env in envs {
            let name = text_of(&env, "env");
            let field = |name: &str| env.get(name).cloned().unwrap_or(Value::Null);
            let mut value = json!({ "vaultUrl": field("vaultUrl"), "argoUrl": field("argoUrl"), "vaultMount": field("vaultMount") });
            // SLS 日志 as one line, in its order: `project/logstore@region, …` (no region known: no `@`; none: no line, as
            // a file from before it).
            let sls: Vec<String> = env
                .get("slsLogstores")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|one| {
                    let region = one.get("region").and_then(Value::as_str).filter(|r| !r.is_empty()).map(|r| format!("@{r}")).unwrap_or_default();
                    format!("{}/{}{region}", text_of(one, "project"), text_of(one, "logstore"))
                })
                .collect();
            if !sls.is_empty() {
                value["slsLogstores"] = json!(sls);
            }
            // Grafana labels as one line, in order: `Env=PROD, Project=ORDERS` (none: no line, as a file from before them).
            let labels: Vec<String> = env.get("grafanaLabels").and_then(Value::as_array).into_iter().flatten().map(|one| format!("{}={}", text_of(one, "name"), text_of(one, "value"))).collect();
            if !labels.is_empty() {
                value["grafanaLabels"] = json!(labels.join(", "));
            }
            // The 平台环境 as one line, `site / project / env`, and a way only when it is 经过平台 (none: no line, as a file
            // from before them).
            if let Some(link) = env.get("platform").filter(|l| l.is_object()) {
                value["platform"] = json!(format!("{} / {} / {}", text_of(link, "site"), text_of(link, "project"), text_of(link, "env")));
            }
            for way in ["vaultRoute", "argoRoute"] {
                if let Some(word) = env.get(way).and_then(Value::as_str).filter(|w| *w != "direct") {
                    value[way] = json!(word);
                }
            }
            if let Some(creds) = creds {
                for system in ["vault", "argocd"] {
                    let found = creds.iter().find(|c| cred_place(c) == (system.to_owned(), up(&key), up(&name)));
                    value[system] = found.cloned().unwrap_or(Value::Null);
                }
            }
            if let Some(bindings) = bindings {
                let mut ids: Vec<String> = bindings.iter().filter(|b| up(&text_of(b, "site")) == up(&key) && up(&text_of(b, "env")) == up(&name)).map(|b| text_of(b, "connectionId")).collect();
                ids.sort();
                value["pulsar"] = json!(ids);
            }
            out.insert(env_id(&key, &name), Entry { area: "sites", label: format!("{key} · {name}"), value });
        }
    }
    if has(sections, "sites", "jenkinsUrl") {
        let url = sections["sites"]["jenkinsUrl"].clone();
        let cred = creds.and_then(|c| c.iter().find(|c| text_of(c, "system") == "jenkins")).cloned().unwrap_or(Value::Null);
        let offset = sections["sites"].get("jenkinsTagOffsetMinutes").cloned().unwrap_or(Value::Null);
        out.insert("jenkins".into(), Entry { area: "sites", label: "Jenkins".into(), value: json!({ "url": url, "jenkins": cred, "tagOffsetMinutes": offset }) });
    }
    if has(sections, "sites", "grafanaUrl") {
        let (url, cred) = grafana_of(sections, creds.map(Vec::as_slice).unwrap_or_default());
        let mut value = json!({ "url": url, "grafana": cred.unwrap_or(Value::Null) });
        for field in GRAFANA_WITH_URL {
            value[field] = sections["sites"].get(field).cloned().unwrap_or(Value::Null);
        }
        out.insert("grafana".into(), Entry { area: "sites", label: "Grafana".into(), value });
    }
    if has(sections, "sites", "slsSettings") {
        let (settings, cred) = sls_of(sections, creds.map(Vec::as_slice).unwrap_or_default());
        out.insert("sls".into(), Entry { area: "sites", label: "SLS".into(), value: json!({ "settings": settings, "sls": cred.unwrap_or(Value::Null) }) });
    }
    if has(sections, "sites", "platformUrl") {
        let (url, cred) = platform_of(sections, creds.map(Vec::as_slice).unwrap_or_default());
        out.insert("platform".into(), Entry { area: "sites", label: "Platform".into(), value: json!({ "url": url, "platform": cred.unwrap_or(Value::Null) }) });
    }
}

/// The platform's address and token (平台令牌) of one side: one item, as Grafana's.
fn platform_of(sections: &Map<String, Value>, creds: &[Value]) -> (Value, Option<Value>) {
    (sections.get("sites").and_then(|s| s.get("platformUrl")).cloned().unwrap_or(Value::Null), creds.iter().find(|c| text_of(c, "system") == "platform").cloned())
}

/// SLS's settings (endpoint, region, default project) and AccessKey of one side: one item, as Grafana's.
fn sls_of(sections: &Map<String, Value>, creds: &[Value]) -> (Value, Option<Value>) {
    (sections.get("sites").and_then(|s| s.get("slsSettings")).cloned().unwrap_or(Value::Null), creds.iter().find(|c| text_of(c, "system") == "sls").cloned())
}

/// What goes with the Grafana address as one item (its token aside).
const GRAFANA_WITH_URL: [&str; 2] = ["grafanaCaPem", "grafanaArgoLink"];

/// Grafana's address and token of one side.
fn grafana_of(sections: &Map<String, Value>, creds: &[Value]) -> (Value, Option<Value>) {
    (sections.get("sites").and_then(|s| s.get("grafanaUrl")).cloned().unwrap_or(Value::Null), creds.iter().find(|c| text_of(c, "system") == "grafana").cloned())
}

/// A list of things with an id of their own.
struct Keyed {
    section: &'static str,
    field: &'static str,
    /// Its items' id prefix.
    prefix: String,
    area: &'static str,
    key: fn(&Value) -> Option<String>,
    label: fn(&Value) -> String,
}

fn by_id(v: &Value) -> Option<String> {
    v.get("id").and_then(Value::as_str).map(str::to_owned)
}
fn environment_label(v: &Value) -> String {
    format!("{} · {}", text_of(v, "name"), text_of(v, "site"))
}
fn name_label(v: &Value) -> String {
    text_of(v, "name")
}
fn connection_key(v: &Value) -> Option<String> {
    v.get("connection")?.get("id")?.as_str().map(str::to_owned)
}
fn connection_label(v: &Value) -> String {
    text_of(&v["connection"], "name")
}
/// None for an old file's bot.* row: the import skips it, so it is never offered to pick.
fn permission_key(v: &Value) -> Option<String> {
    let module = text_of(v, "module");
    (module != BOT_MODULE).then(|| format!("{module}.{}@{}/{}", text_of(v, "op"), up(&text_of(v, "site")), up(&text_of(v, "env"))))
}
fn permission_label(v: &Value) -> String {
    let op = format!("{}.{}", text_of(v, "module"), text_of(v, "op"));
    let place = [text_of(v, "site"), text_of(v, "env")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
    if place.is_empty() { op } else { format!("{op} ({place})") }
}

fn keyed_lists() -> Vec<Keyed> {
    let mut lists: Vec<Keyed> = ENVIRONMENT_FIELDS.iter().map(|field| Keyed { section: "client", field, prefix: format!("client:{field}"), area: "client", key: by_id, label: environment_label }).collect();
    lists.push(Keyed { section: "client", field: "savedRequests", prefix: "saved".into(), area: "client", key: by_id, label: name_label });
    lists.push(Keyed { section: "broker", field: "connections", prefix: "conn".into(), area: "broker", key: connection_key, label: connection_label });
    lists.push(Keyed { section: "ai", field: "permissions", prefix: "ai".into(), area: "ai", key: permission_key, label: permission_label });
    lists
}

/// Every item of one side, by id.
fn entries(sections: &Map<String, Value>) -> BTreeMap<String, Entry> {
    let mut out = BTreeMap::new();
    site_entries(sections, &mut out);
    for list in keyed_lists() {
        for item in array(sections, list.section, list.field).into_iter().flatten() {
            if let Some(id) = (list.key)(item) {
                out.insert(format!("{}:{id}", list.prefix), Entry { area: list.area, label: (list.label)(item), value: item.clone() });
            }
        }
    }
    if let Some(items) = sections.get("rest").and_then(|r| r.get("items")).and_then(Value::as_object) {
        for kind in REST_KINDS {
            for item in items.get(kind).and_then(Value::as_array).into_iter().flatten() {
                let Some(id) = item.get("id").and_then(Value::as_str) else { continue };
                let name = [text_of(item, "name"), text_of(item, "key")].into_iter().find(|n| !n.is_empty()).unwrap_or_else(|| id.to_owned());
                out.insert(format!("rest:{kind}:{id}"), Entry { area: "rest", label: name, value: item.clone() });
            }
        }
    }
    if let Some(headers) = sections.get("client").and_then(|c| c.get("defaultHeaders")).and_then(Value::as_object) {
        for (protocol, list) in headers {
            out.insert(format!("headers:{protocol}"), Entry { area: "client", label: protocol.clone(), value: list.clone() });
        }
    }
    for (section, field, id) in [("client", "defaultWebTransport", "transport"), ("broker", "defaults", "brokerDefaults"), ("sase", "config", "sase")] {
        if let Some(value) = sections.get(section).and_then(|s| s.get(field)).filter(|v| !v.is_null()) {
            out.insert(id.into(), Entry { area: section, label: id.into(), value: without_ranges(id, value) });
        }
    }
    out
}

/// The network check config without the SASE ranges of older builds' files (read and ignored), so a file that
/// differs only in them shows no difference.
fn without_ranges(id: &str, value: &Value) -> Value {
    let mut value = value.clone();
    if let (true, Some(fields)) = (id == "sase", value.as_object_mut()) {
        fields.remove("ranges");
    }
    value
}

/// What the page shows of a value: fields as lines, a variable or header list as its names and values.
fn lines(value: &Value) -> Vec<Line> {
    fn walk(value: &Value, prefix: &str, out: &mut Vec<Line>) {
        let join = |key: &str| if prefix.is_empty() { key.to_owned() } else { format!("{prefix}.{key}") };
        match value {
            Value::Null => {}
            Value::Object(map) => {
                for (key, v) in map.iter().filter(|(k, _)| !matches!(k.as_str(), "id" | "system" | "site" | "env" | "kind" | "origin" | "color" | "position" | "createdAt" | "updatedAt" | "savedAt")) {
                    walk(v, &join(key), out);
                }
            }
            Value::Array(items) if items.iter().all(|i| i.get("key").is_some_and(Value::is_string)) && !items.is_empty() => {
                for item in items {
                    let off = item.get("enabled") == Some(&Value::Bool(false));
                    let text = item.get("value").map(|v| v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string())).unwrap_or_default();
                    out.push(Line { key: text_of(item, "key"), text: if off { format!("{text} (off)") } else { text } });
                }
            }
            Value::Array(items) if items.iter().all(|i| !i.is_object() && !i.is_array()) => {
                if !items.is_empty() {
                    out.push(Line { key: prefix.to_owned(), text: items.iter().map(|i| i.as_str().map(str::to_owned).unwrap_or_else(|| i.to_string())).collect::<Vec<_>>().join(", ") });
                }
            }
            Value::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    walk(item, &format!("{prefix}[{i}]"), out);
                }
            }
            Value::String(text) => out.push(Line { key: prefix.to_owned(), text: text.clone() }),
            other => out.push(Line { key: prefix.to_owned(), text: other.to_string() }),
        }
    }
    let mut out = Vec::new();
    walk(value, "", &mut out);
    if out.len() > MAX_LINES {
        let more = out.len() - MAX_LINES;
        out.truncate(MAX_LINES);
        out.push(Line { key: "…".into(), text: format!("+{more}") });
    }
    out
}

/// Each item of either side, in the file's order, then what only this machine has.
pub(crate) fn compare(here: &Map<String, Value>, file: &Map<String, Value>) -> Vec<Item> {
    let (mut here, file) = (entries(here), entries(file));
    let mut items: Vec<Item> = file
        .iter()
        .map(|(id, f)| {
            let h = here.remove(id);
            let state = match &h {
                None => State::OnlyFile,
                Some(h) if h.value == f.value => State::Same,
                Some(_) => State::Differs,
            };
            Item { id: id.clone(), area: f.area, label: f.label.clone(), state, here: h.map(|h| lines(&h.value)), file: Some(lines(&f.value)) }
        })
        .collect();
    items.extend(here.into_iter().map(|(id, h)| Item { id, area: h.area, label: h.label, state: State::OnlyHere, here: Some(lines(&h.value)), file: None }));
    let order = ["sites", "client", "rest", "broker", "ai", "sase"];
    items.sort_by_key(|item| order.iter().position(|a| *a == item.area).unwrap_or(order.len()));
    items
}

/// The side an item comes from: the owner's pick, else the file unless only this machine has it.
fn side_of(id: &str, in_here: bool, in_file: bool, picks: &BTreeMap<String, Side>) -> Side {
    match picks.get(id) {
        Some(side) => *side,
        None if in_here && !in_file => Side::Here,
        None => Side::File,
    }
}

/// Builds the list of `field` from both sides: ids in the file's order, then this machine's; each from its side.
fn merge_list(here: Option<&Vec<Value>>, file: &[Value], prefix: &str, key: fn(&Value) -> Option<String>, picks: &BTreeMap<String, Side>) -> Vec<Value> {
    let here = here.cloned().unwrap_or_default();
    let by = |list: &[Value]| list.iter().filter_map(|v| key(v).map(|k| (k, v.clone()))).collect::<Vec<_>>();
    let (h, f) = (by(&here), by(file));
    let mut ids: Vec<String> = f.iter().map(|(k, _)| k.clone()).collect();
    ids.extend(h.iter().map(|(k, _)| k.clone()).filter(|k| !f.iter().any(|(fk, _)| fk == k)));
    let find = |list: &[(String, Value)], id: &str| list.iter().find(|(k, _)| k == id).map(|(_, v)| v.clone());
    ids.iter()
        .filter_map(|id| {
            let (hv, fv) = (find(&h, id), find(&f, id));
            match side_of(&format!("{prefix}:{id}"), hv.is_some(), fv.is_some(), picks) {
                Side::Here => hv,
                Side::File => fv,
            }
        })
        .collect()
}

/// The file's sections with every item taken from the side picked; what the file does not hold stays out (the import
/// leaves it here as it is).
pub(crate) fn merge(here: &Map<String, Value>, file: &Map<String, Value>, picks: &BTreeMap<String, Side>) -> Map<String, Value> {
    let mut merged = file.clone();
    merge_sites(here, file, picks, &mut merged);

    let mut env_sides: BTreeMap<String, Side> = BTreeMap::new();
    for Keyed { section, field, prefix, key, .. } in keyed_lists() {
        let Some(list) = array(file, section, field) else { continue };
        let here_list = array(here, section, field);
        if ENVIRONMENT_FIELDS.contains(&field) {
            let ids: BTreeSet<String> = list.iter().chain(here_list.into_iter().flatten()).filter_map(key).collect();
            for id in ids {
                let (h, f) = (here_list.is_some_and(|l| l.iter().any(|v| key(v).as_deref() == Some(&id))), list.iter().any(|v| key(v).as_deref() == Some(&id)));
                env_sides.insert(id.clone(), side_of(&format!("{prefix}:{id}"), h, f, picks));
            }
        }
        let value = merge_list(here_list, list, &prefix, key, picks);
        if let Some(section) = merged.get_mut(section).and_then(Value::as_object_mut) {
            section.insert(field.to_owned(), Value::Array(value));
        }
    }
    // Signing keys go with their environment, from the side it came from.
    if let Some(keys) = array(file, "client", "signingKeys") {
        let pick = |side: Side| { let env_sides = &env_sides; move |k: &&Value| env_sides.get(&text_of(k, "envId")) == Some(&side) };
        let mut chosen: Vec<Value> = keys.iter().filter(pick(Side::File)).cloned().collect();
        chosen.extend(array(here, "client", "signingKeys").into_iter().flatten().filter(pick(Side::Here)).cloned());
        merged["client"]["signingKeys"] = Value::Array(chosen);
    }
    if let Some(headers) = file.get("client").and_then(|c| c.get("defaultHeaders")).and_then(Value::as_object) {
        let here_headers = here.get("client").and_then(|c| c.get("defaultHeaders")).and_then(Value::as_object).cloned().unwrap_or_default();
        let mut out = Map::new();
        for protocol in headers.keys().chain(here_headers.keys().filter(|k| !headers.contains_key(*k))) {
            let (h, f) = (here_headers.get(protocol), headers.get(protocol));
            if let Some(v) = match side_of(&format!("headers:{protocol}"), h.is_some(), f.is_some(), picks) {
                Side::Here => h,
                Side::File => f,
            } {
                out.insert(protocol.clone(), v.clone());
            }
        }
        merged["client"]["defaultHeaders"] = Value::Object(out);
    }
    for (section, field, id) in [("client", "defaultWebTransport", "transport"), ("broker", "defaults", "brokerDefaults"), ("sase", "config", "sase")] {
        if !has(file, section, field) {
            continue;
        }
        let h = here.get(section).and_then(|s| s.get(field)).filter(|v| !v.is_null());
        let f = file[section].get(field).filter(|v| !v.is_null());
        if side_of(id, h.is_some(), f.is_some(), picks) == Side::Here {
            merged[section][field] = h.map(|v| without_ranges(id, v)).unwrap_or(Value::Null);
        }
    }
    merge_rest(here, file, picks, &mut merged);
    // A binding whose connection is not kept goes too.
    if let (Some(bindings), Some(connections)) = (merged.get("sites").and_then(|s| s.get("pulsarBindings")).and_then(Value::as_array).cloned(), merged.get("broker").and_then(|b| b.get("connections")).and_then(Value::as_array)) {
        let kept: BTreeSet<String> = connections.iter().filter_map(|c| c.get("connection")?.get("id")?.as_str().map(str::to_owned)).collect();
        merged["sites"]["pulsarBindings"] = Value::Array(bindings.into_iter().filter(|b| kept.contains(&text_of(b, "connectionId"))).collect());
    }
    merged
}

/// Sites, their environments with what goes with each, and Jenkins.
fn merge_sites(here: &Map<String, Value>, file: &Map<String, Value>, picks: &BTreeMap<String, Side>, merged: &mut Map<String, Value>) {
    let empty = Vec::new();
    let creds_of = |sections: &Map<String, Value>| array(sections, "sites", "credentials").cloned().unwrap_or_default();
    let (here_creds, file_creds) = (creds_of(here), creds_of(file));
    let mut creds: Vec<Value> = Vec::new();
    if let Some(file_sites) = array(file, "sites", "sites") {
        let here_sites = array(here, "sites", "sites").unwrap_or(&empty);
        let find_site = |list: &[Value], key: &str| list.iter().find(|s| up(&text_of(s, "key")) == up(key)).cloned();
        let mut keys: Vec<String> = file_sites.iter().map(|s| text_of(s, "key")).collect();
        let only_here: Vec<String> = here_sites.iter().map(|s| text_of(s, "key")).filter(|k| !keys.iter().any(|f| up(f) == up(k))).collect();
        keys.extend(only_here);
        let here_bindings = array(here, "sites", "pulsarBindings").cloned().unwrap_or_default();
        let file_bindings = array(file, "sites", "pulsarBindings").cloned().unwrap_or_default();
        let mut sites = Vec::new();
        let mut bindings = Vec::new();
        for key in keys {
            let (hs, fs) = (find_site(here_sites, &key), find_site(file_sites, &key));
            let envs_of = |s: &Option<Value>| s.as_ref().and_then(|s| s.get("environments")).and_then(Value::as_array).cloned().unwrap_or_default();
            let (he, fe) = (envs_of(&hs), envs_of(&fs));
            let mut names: Vec<String> = fe.iter().map(|e| text_of(e, "env")).collect();
            let only_here: Vec<String> = he.iter().map(|e| text_of(e, "env")).filter(|n| !names.iter().any(|f| up(f) == up(n))).collect();
            names.extend(only_here);
            let mut kept = Vec::new();
            for name in names {
                let find_env = |list: &[Value]| list.iter().find(|e| up(&text_of(e, "env")) == up(&name)).cloned();
                let (h, f) = (find_env(&he), find_env(&fe));
                let side = side_of(&env_id(&key, &name), h.is_some(), f.is_some(), picks);
                let (env, from_creds, from_bindings) = match side {
                    Side::Here => (h, &here_creds, &here_bindings),
                    Side::File => (f, &file_creds, &file_bindings),
                };
                let Some(env) = env else { continue };
                let here_place = |v: &Value| up(&text_of(v, "site")) == up(&key) && up(&text_of(v, "env")) == up(&name);
                creds.extend(from_creds.iter().filter(|c| matches!(text_of(c, "system").as_str(), "vault" | "argocd") && here_place(c)).cloned());
                bindings.extend(from_bindings.iter().filter(|b| here_place(b)).cloned());
                kept.push(env);
            }
            // A site without environments is an item of its own; one whose environments all went stays only if picked.
            let (lone_here, lone_file) = (hs.is_some() && he.is_empty(), fs.is_some() && fe.is_empty());
            let keep_lone = match side_of(&format!("site:{}", up(&key)), lone_here, lone_file, picks) {
                Side::Here => lone_here,
                Side::File => lone_file,
            };
            if !kept.is_empty() || keep_lone {
                let base = fs.clone().or(hs.clone()).unwrap_or_else(|| json!({ "key": key }));
                let mut site = base;
                site["environments"] = Value::Array(kept);
                sites.push(site);
            }
        }
        merged["sites"]["sites"] = Value::Array(sites);
        if has(file, "sites", "pulsarBindings") {
            merged["sites"]["pulsarBindings"] = Value::Array(bindings);
        }
    }
    if has(file, "sites", "jenkinsUrl") {
        let jenkins = |sections: &Map<String, Value>, creds: &[Value]| (sections.get("sites").and_then(|s| s.get("jenkinsUrl")).cloned().unwrap_or(Value::Null), creds.iter().find(|c| text_of(c, "system") == "jenkins").cloned());
        let h_set = has(here, "sites", "jenkinsUrl") && !here["sites"]["jenkinsUrl"].is_null();
        let f_set = !file["sites"]["jenkinsUrl"].is_null();
        let (url, cred) = match side_of("jenkins", h_set, f_set, picks) {
            Side::Here => jenkins(here, &here_creds),
            Side::File => jenkins(file, &file_creds),
        };
        merged["sites"]["jenkinsUrl"] = url;
        let side = if side_of("jenkins", h_set, f_set, picks) == Side::Here { &here } else { &file };
        if let Some(minutes) = side.get("sites").and_then(|s| s.get("jenkinsTagOffsetMinutes")) {
            merged["sites"]["jenkinsTagOffsetMinutes"] = minutes.clone();
        }
        creds.extend(cred);
    }
    if has(file, "sites", "grafanaUrl") {
        let h_set = has(here, "sites", "grafanaUrl") && !here["sites"]["grafanaUrl"].is_null();
        let f_set = !file["sites"]["grafanaUrl"].is_null();
        let (side, side_creds) = match side_of("grafana", h_set, f_set, picks) {
            Side::Here => (here, &here_creds),
            Side::File => (file, &file_creds),
        };
        let (url, cred) = grafana_of(side, side_creds);
        merged["sites"]["grafanaUrl"] = url;
        for field in GRAFANA_WITH_URL {
            merged["sites"][field] = side.get("sites").and_then(|s| s.get(field)).cloned().unwrap_or(Value::Null);
        }
        creds.extend(cred);
    }
    if has(file, "sites", "slsSettings") {
        let h_set = has(here, "sites", "slsSettings") && !here["sites"]["slsSettings"].is_null();
        let f_set = !file["sites"]["slsSettings"].is_null();
        let (settings, cred) = match side_of("sls", h_set, f_set, picks) {
            Side::Here => sls_of(here, &here_creds),
            Side::File => sls_of(file, &file_creds),
        };
        merged["sites"]["slsSettings"] = settings;
        creds.extend(cred);
    }
    // The token comes from the side whose address is kept: never one side's token with the other's address.
    if has(file, "sites", "platformUrl") {
        let h_set = has(here, "sites", "platformUrl") && !here["sites"]["platformUrl"].is_null();
        let f_set = !file["sites"]["platformUrl"].is_null();
        let (url, cred) = match side_of("platform", h_set, f_set, picks) {
            Side::Here => platform_of(here, &here_creds),
            Side::File => platform_of(file, &file_creds),
        };
        merged["sites"]["platformUrl"] = url;
        creds.extend(cred);
    }
    if has(file, "sites", "credentials") {
        merged["sites"]["credentials"] = Value::Array(creds);
    }
}

/// REST items by kind; the secrets those kept use, from the side that has them (the file's first).
fn merge_rest(here: &Map<String, Value>, file: &Map<String, Value>, picks: &BTreeMap<String, Side>, merged: &mut Map<String, Value>) {
    let Some(file_items) = file.get("rest").and_then(|r| r.get("items")).and_then(Value::as_object) else { return };
    let here_items = here.get("rest").and_then(|r| r.get("items")).and_then(Value::as_object).cloned().unwrap_or_default();
    let mut items = Map::new();
    let by_id: fn(&Value) -> Option<String> = |v| v.get("id").and_then(Value::as_str).map(str::to_owned);
    for kind in REST_KINDS {
        let list = file_items.get(kind).and_then(Value::as_array).cloned().unwrap_or_default();
        items.insert(kind.into(), Value::Array(merge_list(here_items.get(kind).and_then(Value::as_array), &list, &format!("rest:{kind}"), by_id, picks)));
    }
    if let Some(file_secrets) = file.get("rest").and_then(|r| r.get("secrets")).and_then(Value::as_array) {
        let mut used = BTreeSet::new();
        items.values().for_each(|list| crate::rest_store::handles_in(list, &mut used));
        let here_secrets = here.get("rest").and_then(|r| r.get("secrets")).and_then(Value::as_array).cloned().unwrap_or_default();
        let secrets: Vec<Value> = used.iter().filter_map(|handle| file_secrets.iter().chain(here_secrets.iter()).find(|s| text_of(s, "handle") == *handle).cloned()).collect();
        merged["rest"]["secrets"] = Value::Array(secrets);
    }
    merged["rest"]["items"] = Value::Object(items);
}
