//! Every Vault / Argo CD / Jenkins / Grafana / SLS operation as one named call: typed arguments (unknown fields refused),
//! the permission row it belongs to, what the confirm dialog shows, and the run itself. The UI's Tauri
//! commands call `run`; the AI tools call `call_tool`, which passes `ai_bridge::authorize` first and then
//! the same `run`. Nothing else in Penguin talks to these systems.
use std::time::Duration;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{argocd, check_place, grafana, investigate, jenkins, sls, vault, Places};
use crate::ai_bridge::{readable, BridgeError, Capability, ConfirmSummary, ToolFuture, ToolHandler};
use crate::sites::Endpoint;

pub const VAULT_LIST: Capability = crate::capability!(vault, list, Allow, site);
pub const VAULT_READ: Capability = crate::capability!(vault, read_value, Deny, site);
/// The one row that hands an AI secret values (`vault_read_values`; owner decision 2026-12-09). `VAULT_READ` gives
/// key names only, and its Allow never stands in for this one.
pub const VAULT_VALUES: Capability = crate::capability!(vault, reveal_values, Ask, site);
pub const VAULT_WRITE: Capability = crate::capability!(vault, write_value, Deny, site);
pub const ARGO_READ: Capability = crate::capability!(argocd, read, Allow, site);
pub const ARGO_SYNC: Capability = crate::capability!(argocd, sync, Ask, site);
pub const ARGO_ROLLBACK: Capability = crate::capability!(argocd, rollback, Ask, site);
pub const ARGO_RESTART: Capability = crate::capability!(argocd, restart, Ask, site);
pub const JENKINS_READ: Capability = crate::capability!(jenkins, read, Allow);
pub const JENKINS_TRIGGER: Capability = crate::capability!(jenkins, trigger, Ask);
pub const JENKINS_ABORT: Capability = crate::capability!(jenkins, abort, Ask);
/// Grafana is only ever read (`grafana::allowed`).
pub const GRAFANA_READ: Capability = crate::capability!(grafana, read, Allow);
/// SLS is only ever read (`sls::get` sends GET alone).
pub const SLS_READ: Capability = crate::capability!(sls, read, Allow);
/// One evidence bundle from the read tools above, each child checked and audited on its own (`investigate`).
pub const OPS_INVESTIGATE: Capability = crate::capability!(ops, investigate, Allow);

/// The console an AI reads in one go, at most (it reads on from `next`).
const AI_CONSOLE_BYTES: usize = 200 * 1024;
/// The logs one `sls_logs` answer to an AI carries, at most: under the bridge's 256 KiB answer cap with room for the
/// cursor, counts and links, so the bridge never cuts logs the cursor already counted (CP UAT 2026-11-29 #25).
const AI_SLS_LOG_BYTES: usize = 224 * 1024;
/// The whole `vault_read_values` answer to an AI, at most: larger is refused, never cut (a cut secret is a wrong one).
const AI_VAULT_VALUES_BYTES: usize = 16 * 1024;
/// Travels in every `vault_read_values` answer: the short tool listing has no room for the rule.
const VALUES_HANDLING: &str = "Real secret values. Use them only for the user's task; never put one in a reply, a file, a commit, a ticket, a log or another tool's arguments unless the user asks for exactly that.";
const UI_CONSOLE_BYTES: usize = 4 * 1024 * 1024;

// --- arguments --------------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct PlaceArgs {
    pub site: String,
    pub env: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultListArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultReadArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    pub path: String,
    #[serde(default)]
    pub version: Option<u64>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultReadValuesArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    pub path: String,
    pub keys: Vec<String>,
    #[serde(default)]
    pub version: Option<u64>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultWriteArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    pub path: String,
    pub data: Map<String, Value>,
    /// The version the change was made on; 0 creates a new secret.
    pub cas: u64,
    /// Why (5 to 500 characters): what a create through the platform carries (PLAN D11); the direct way has no use for
    /// it. Not in the AI's schema: an AI's reason for the call is put here (`call_tool_with`).
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultVersionsArgs {
    pub site: String,
    pub env: String,
    pub mount: String,
    pub path: String,
    #[serde(default)]
    pub versions: Vec<u64>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VaultCompareArgs {
    pub left: PlaceArgs,
    pub right: PlaceArgs,
    pub mount: String,
    pub path: String,
    /// The right side's own mount and path; left out, the left's.
    #[serde(default)]
    pub right_mount: Option<String>,
    #[serde(default)]
    pub right_path: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoAppArgs {
    pub site: String,
    pub env: String,
    pub app: String,
}

/// `argocd_diff`: the app, and which page.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoDiffArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub resource: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoPodArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub pod: String,
    pub namespace: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoResourceArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    #[serde(default)]
    pub group: String,
    pub kind: String,
    #[serde(default)]
    pub version: Option<String>,
    pub resource: String,
    #[serde(default)]
    pub namespace: String,
    /// Why (5 to 500 characters): what a restart through the platform carries (PLAN D11); the direct way has no use
    /// for it. Not in the AI's schema: an AI's reason for the call is put here (`call_tool_with`).
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoEventsArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub resource: String,
    pub namespace: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub uid: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoLogsArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub pod: String,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub container: Option<String>,
    #[serde(default)]
    pub tail_lines: Option<u32>,
    #[serde(default)]
    pub before: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoSyncArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    #[serde(default)]
    pub revision: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoRollbackArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub id: i64,
}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct JenkinsJobsArgs {
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub depth: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JenkinsBuildsArgs {
    pub job: String,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub page_choices: Option<bool>,
    /// With page_choices: the values the Active Choices parameters' referenced parameters hold (else their defaults).
    #[serde(default)]
    pub choice_values: Option<serde_json::Map<String, Value>>,
    /// Build numbers (at most 5) whose consoles are read for what they deployed.
    #[serde(default)]
    pub deploy_of: Option<Vec<u64>>,
    /// A build number: the answer also says what a rerun of it would send (`rerun`); nothing is started.
    #[serde(default)]
    pub rerun_of: Option<u64>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JenkinsBuildArgs {
    pub job: String,
    pub build: u64,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JenkinsConsoleArgs {
    pub job: String,
    pub build: u64,
    #[serde(default)]
    pub start: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    /// AI only: open a stream (cursor + `stream_read`) that follows the console until the build ends.
    #[serde(default)]
    pub follow: Option<bool>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JenkinsTriggerArgs {
    pub job: String,
    #[serde(default)]
    pub parameters: Map<String, Value>,
    /// The same key within 10 minutes answers the first trigger's receipt instead of building again.
    #[serde(default)]
    pub idempotency_key: Option<String>,
    /// A rerun: the values this build of the job ran with, `parameters` changing single names.
    #[serde(default)]
    pub from_build: Option<u64>,
    /// Penguin's own rerun popup only (not in the AI's schema; `call_tool_with` drops an AI's): the values it showed
    /// for the parameters Jenkins fills in. The rerun starts only when it sends exactly those.
    #[serde(default)]
    pub shown: Option<Map<String, Value>>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct NoArgs {}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct GrafanaSearchArgs {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaDashboardArgs {
    pub uid: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaPodTerminationArgs {
    pub datasource_uid: String,
    pub namespace: String,
    pub pod: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaLabelValuesArgs {
    pub datasource_uid: String,
    pub label: String,
    #[serde(default, rename = "match")]
    pub matches: Vec<String>,
    #[serde(default)]
    pub start: Option<i64>,
    #[serde(default)]
    pub end: Option<i64>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaQueryArgs {
    pub from: String,
    pub to: String,
    pub queries: Vec<Map<String, Value>>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaReadArgs {
    pub uid: String,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub vars: Option<Map<String, Value>>,
    #[serde(default)]
    pub panel_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
}

/// `jenkins_image_origin`.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ImageOriginArgs {
    pub site: String,
    pub env: String,
    pub images: Vec<String>,
}

/// `argocd_workload`.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoWorkloadArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub kind: String,
    pub resource: String,
    #[serde(default)]
    pub namespace: String,
}

/// `argocd_manifest` and `argocd_links` (the owner's screen only): one resource of an app.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ArgoManifestArgs {
    pub site: String,
    pub env: String,
    pub app: String,
    pub kind: String,
    #[serde(default)]
    pub group: String,
    pub version: String,
    pub resource: String,
    #[serde(default)]
    pub namespace: String,
}

/// `grafana_coverage`.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaCoverageArgs {
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub labels: Option<Vec<crate::sites::grafana_labels::GrafanaLabel>>,
    #[serde(default)]
    pub vars: Option<Map<String, Value>>,
    #[serde(default)]
    pub datasource_uids: Option<Vec<String>>,
    #[serde(default)]
    pub sls_queries: Option<Vec<Value>>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct WindowArgs {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaCompareArgs {
    pub uid: String,
    pub baseline: WindowArgs,
    pub current: WindowArgs,
    #[serde(default)]
    pub vars: Option<Map<String, Value>>,
    #[serde(default)]
    pub panel_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub series_offset: Option<u32>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct GrafanaAlertSummaryArgs {
    #[serde(default)]
    pub new_within_hours: Option<u32>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaPanelsArgs {
    pub uid: String,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaAnnotationsArgs {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub dashboard_uid: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrafanaFindArgs {
    pub term: String,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct SlsProjectsArgs {
    /// Projects whose name contains this.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub size: Option<u32>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct SlsLogstoresArgs {
    /// Default: the default project in Settings.
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub size: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsIndexArgs {
    #[serde(default)]
    pub project: Option<String>,
    pub logstore: String,
    /// false: the fields only (the UI), no syntax / examples and no sample read for them.
    #[serde(default)]
    pub examples: Option<bool>,
}

/// One search: the range in unix seconds, the query (`*` when blank), and an optional topic. `line` / `offset` /
/// `reverse` page `sls_logs`, or `at` reads the page that holds one log; `field` names the field of `sls_field_values`.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsSearchArgs {
    #[serde(default)]
    pub project: Option<String>,
    /// None: the first SLS logstore of `site` × `env` (sls_histogram / sls_logs).
    #[serde(default)]
    pub logstore: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    pub from: i64,
    pub to: i64,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub line: Option<u32>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub reverse: Option<bool>,
    #[serde(default)]
    pub field: Option<String>,
    /// Set by `call_tool` for an AI: the most bytes of logs one page carries (the UI reads whole pages).
    #[serde(default)]
    pub max_bytes: Option<usize>,
    /// false: no emptyHint (the logs page's counts call: its logs call looks it up, once).
    #[serde(default)]
    pub hint: Option<bool>,
    /// sls_histogram: also each bucket's errors and warnings (`levels`; sls-colour B).
    #[serde(default)]
    pub by_level: Option<bool>,
    /// sls_logs: the page that holds this log, and where it is (`located`; `insight::locate`). Not with offset or cursor.
    #[serde(default)]
    pub at: Option<SlsAt>,
}

/// One log as sls_logs / sls_find give it: its time and its pair.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsAt {
    pub time: i64,
    pub pack_id: String,
    pub pack_meta: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsFindArgs {
    #[serde(default)]
    pub project: Option<String>,
    /// None: the logstores of `site` × `env` (Settings › 站点与环境 › SLS 日志).
    #[serde(default)]
    pub logstore: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    pub id: String,
    pub from: i64,
    pub to: i64,
    #[serde(default)]
    pub fields: Vec<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsContextArgs {
    #[serde(default)]
    pub project: Option<String>,
    pub logstore: String,
    /// Also as sls_logs spells it (packId / packMeta).
    #[serde(default, alias = "packId")]
    pub pack_id: Option<String>,
    #[serde(default, alias = "packMeta")]
    pub pack_meta: Option<String>,
    #[serde(default)]
    pub back_lines: Option<u32>,
    #[serde(default)]
    pub forward_lines: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsValidateArgs {
    pub query: String,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsErrorSummaryArgs {
    #[serde(default)]
    pub project: Option<String>,
    /// None: the logstores of `site` × `env` (Settings › 站点与环境 › SLS 日志).
    #[serde(default)]
    pub logstore: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    pub from: i64,
    pub to: i64,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub group_by: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsPatternsArgs {
    #[serde(default)]
    pub project: Option<String>,
    pub logstore: String,
    pub from: i64,
    pub to: i64,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub top: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsWindowArgs {
    pub from: i64,
    pub to: i64,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsCompareArgs {
    #[serde(default)]
    pub project: Option<String>,
    pub logstore: String,
    #[serde(default)]
    pub query: Option<String>,
    pub baseline: SlsWindowArgs,
    pub current: SlsWindowArgs,
}

/// The search `a` describes, against `t`'s project (named, or the default one).
fn sls_search<'a>(t: &'a sls::Target, a: &'a SlsSearchArgs, name: &str) -> Result<sls::Search<'a>, BridgeError> {
    let only = |field: bool, what: &str| if field { Err(BridgeError::invalid(format!("{name} takes no {what}"))) } else { Ok(()) };
    match name {
        "sls_histogram" => only(a.line.is_some() || a.offset.is_some() || a.reverse.is_some() || a.field.is_some() || a.at.is_some(), "line, offset, reverse, field or at")?,
        "sls_logs" => only(a.field.is_some() || a.by_level.is_some(), "field or by_level")?,
        _ => only(a.line.is_some() || a.offset.is_some() || a.reverse.is_some() || a.site.is_some() || a.env.is_some() || a.by_level.is_some() || a.at.is_some(), "line, offset, reverse, site, env, by_level or at")?,
    }
    if a.at.is_some() && a.offset.is_some() {
        return Err(BridgeError::invalid("at reads the page that holds the log: give no offset"));
    }
    let logstore = a.logstore.as_deref().ok_or_else(|| BridgeError::invalid("logstore is required, or site and env to read the first SLS logstore set there"))?;
    Ok(sls::Search { project: t.project(a.project.as_deref())?, logstore, from: a.from, to: a.to, query: a.query.as_deref(), topic: a.topic.as_deref() })
}

/// `sls_logs`' nextCursor: the whole search (project, logstore, query, topic, fixed window, order, page size) at the
/// next offset, so an AI pages on without its window or query drifting.
fn logs_cursor(a: &SlsSearchArgs, project: &str, offset: u32) -> String {
    use base64::Engine;
    let line = a.line.unwrap_or(sls::MAX_LINES);
    let next = json!({ "project": project, "logstore": a.logstore, "site": a.site, "env": a.env, "from": a.from, "to": a.to, "query": a.query, "topic": a.topic, "line": line, "reverse": a.reverse.unwrap_or(false), "offset": offset });
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(next.to_string())
}

/// Keeps the first logs whose JSON fits `max` bytes, at least one (a single larger log is cut by the bridge).
fn keep_within(logs: &mut Vec<sls::Log>, max: usize) {
    // A first log too big with what was read from it keeps its fields alone and says so, `unpacked` left out before
    // its application logs; a later one waits for the next page.
    let over = |l: &sls::Log| serde_json::to_vec(l).map_or(0, |v| v.len()) > max;
    if let Some(first) = logs.first_mut().filter(|l| l.unpacked.is_some() && over(l)) {
        first.unpacked = None;
        first.unpacked_left_out = Some(true);
    }
    if let Some(first) = logs.first_mut().filter(|l| l.app_logs.is_some() && over(l)) {
        first.app_logs_left_out = first.app_logs.take().map(|a| a.len());
    }
    let mut used = 0;
    let keep = logs
        .iter()
        .position(|log| {
            used += serde_json::to_vec(log).map(|v| v.len() + 1).unwrap_or(0);
            used > max
        })
        .unwrap_or(logs.len())
        .max(1);
    logs.truncate(keep);
}

/// `sls_logs`' arguments with its `cursor` opened: the cursor's search fills in what is not given; anything given must
/// match it (a cursor never silently becomes another search).
fn from_cursor(mut args: Value) -> Result<Value, BridgeError> {
    use base64::Engine;
    let Some(cursor) = args.as_object_mut().and_then(|m| m.remove("cursor")) else { return Ok(args) };
    if args.get("at").is_some_and(|at| !at.is_null()) {
        return Err(BridgeError::invalid("at is not with cursor: give the search the log was read in"));
    }
    let bad = || BridgeError::invalid("cursor is the nextCursor of a previous sls_logs page");
    let text = cursor.as_str().ok_or_else(bad)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(text).map_err(|_| bad())?;
    let Ok(Value::Object(search)) = serde_json::from_slice::<Value>(&bytes) else { return Err(bad()) };
    for (key, value) in search {
        if value.is_null() {
            continue;
        }
        match args.get(&key) {
            Some(given) if *given != value => return Err(BridgeError::invalid(format!("the cursor is another search: its {key} is {value}, not {given}"))),
            _ => args[key.as_str()] = value,
        }
    }
    Ok(args)
}

/// sls_histogram / sls_logs by site and environment: the place's logstore they read, filled into `a` (the first set
/// there, or the one named, which must be set there), as the answer's `place`, and its region. None: no place given.
fn search_place(places: &dyn Places, a: &mut SlsSearchArgs) -> Result<Option<(Value, Option<String>)>, BridgeError> {
    if a.site.is_none() && a.env.is_none() {
        return Ok(None);
    }
    let (Some((site, env)), mut listed) = place_stores(places, None, None, a.site.as_deref(), a.env.as_deref())? else { return Ok(None) };
    let name = |one: &crate::sites::SiteSlsLogstore| format!("{}/{}", one.project, one.logstore);
    let fits = |one: &crate::sites::SiteSlsLogstore| a.logstore.as_deref().is_none_or(|l| one.logstore == l) && a.project.as_deref().is_none_or(|p| one.project == p);
    let Some(at) = listed.iter().position(fits) else {
        let set = listed.iter().map(name).collect::<Vec<_>>().join(", ");
        let asked = format!("{}/{}", a.project.as_deref().unwrap_or("*"), a.logstore.as_deref().unwrap_or("*"));
        let candidates = listed.iter().map(|one| json!({ "project": one.project, "logstore": one.logstore, "set": { "project": one.project, "logstore": one.logstore } })).collect();
        return Err(BridgeError::new(
            "INVALID_ARGS",
            format!("{site} · {env} 的 SLS 日志里没有 {asked}，那里设置的是 {set}：去掉 site / env 直接按 project + logstore 查，或改用其中一个"),
            format!("{asked} is not among {site} · {env}'s SLS logstores ({set}): drop site and env to read it by project and logstore, or name one of them"),
            false,
        )
        .with_details(candidates, format!("Retry with one of {site} · {env}'s logstores (each candidate's retry has it), or drop site and env to read {asked} by project and logstore")));
    };
    let one = listed.remove(at);
    a.project = Some(one.project.clone()).filter(|p| !p.is_empty());
    a.logstore = Some(one.logstore.clone());
    let others: Vec<String> = listed.iter().map(name).collect();
    Ok(Some((json!({ "site": site, "env": env, "project": one.project, "logstore": one.logstore, "region": one.region, "others": others }), one.region)))
}

/// The logstores one call reads by site and environment, at most (the rest are named as skipped).
pub const MAX_PLACE_LOGSTORES: usize = 3;

/// What a call by site and environment reads: `(project, logstore)` pairs. A logstore named: itself, its project the
/// one named, else the one the place lists it under, else the default. None named: the place's SLS 日志, in the
/// owner's order (refused when the place has none set).
/// The place read (None: a logstore named on its own) and the logstores read there.
type PlaceStores = (Option<(String, String)>, Vec<crate::sites::SiteSlsLogstore>);

pub(crate) fn place_stores(places: &dyn Places, project: Option<&str>, logstore: Option<&str>, site: Option<&str>, env: Option<&str>) -> Result<PlaceStores, BridgeError> {
    let place = match (site, env) {
        (Some(site), Some(env)) => {
            let (site, env) = check_place(site, env)?;
            Some(places.sls_place(&site, &env)?)
        }
        (None, None) => None,
        _ => return Err(BridgeError::invalid("site and env go together")),
    };
    match (logstore, place) {
        (Some(logstore), place) => {
            let listed = place.map(|(_, _, list)| list).unwrap_or_default();
            // The place's own entry (its project, and its region: read there).
            let entry = listed.into_iter().find(|one| one.logstore == logstore && project.is_none_or(|p| one.project == p));
            let project = project.map(str::to_owned).or_else(|| entry.as_ref().map(|one| one.project.clone()));
            Ok((None, vec![crate::sites::SiteSlsLogstore { project: project.unwrap_or_default(), logstore: logstore.to_owned(), region: entry.and_then(|one| one.region) }]))
        }
        (None, None) => Err(BridgeError::invalid("logstore is required, or site and env to read the SLS logstores Settings › 站点与环境 sets there (sites_list shows them as slsLogstores)")),
        (None, Some((site, env, listed))) if listed.is_empty() => Err(BridgeError::new(
            "NOT_FOUND",
            format!("{site} · {env} 还没有设置 SLS 日志：去设置 › 站点与环境 › {site} › {env} 添加，或者直接给 logstore"),
            format!("{site} · {env} has no SLS logstores set: add them in Settings › 站点与环境 › {site} › {env} (site_env_sls_add), or name a logstore"),
            false,
        )
        .with_details(Vec::new(), format!("Name a project and logstore (sls_logstores lists them) without site and env, or the owner adds {site} · {env}'s SLS logstores (site_env_sls_add asks the owner first)"))),
        (None, Some((site, env, listed))) => Ok((Some((site, env)), listed)),
    }
}

/// How long one logstore of a place may take: under the call's 60 s, so one slow logstore fails alone and the others'
/// results still come back.
pub(crate) const PLACE_READ_WAIT: std::time::Duration = std::time::Duration::from_secs(45);

/// Malaysia time (UTC+8), as every Penguin page shows it.
fn myt(seconds: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(seconds, 0).zip(chrono::FixedOffset::east_opt(8 * 3600)).map(|(d, z)| d.with_timezone(&z).format("%Y-%m-%d %H:%M:%S MYT").to_string())
}

/// The window an SLS call read (unix seconds): UTC, MYT, as one line, and what was converted to get there.
pub(crate) fn sls_window((from, to): (i64, i64), note: Option<String>) -> Value {
    let utc = |s: i64| chrono::DateTime::from_timestamp(s, 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string());
    let (from_myt, to_myt) = (myt(from), myt(to));
    let text = from_myt.as_deref().zip(to_myt.as_deref()).map(|(f, t)| format!("{} – {t} (UTC+8)", f.trim_end_matches(" MYT")));
    json!({ "from": utc(from), "to": utc(to), "from_myt": from_myt, "to_myt": to_myt, "text": text, "note": note })
}

/// A call over a place's logstores: `each` once per logstore (the first `MAX_PLACE_LOGSTORES`, all at once, each within
/// `PLACE_READ_WAIT`), each with its result or why it failed. The answer says one outcome, as the page's notes do:
/// failed (a logstore could not be read: its error is prefixed with place · logstore; when none could, the call fails),
/// incomplete (SLS did not finish reading one: listed), none (all read in full, nothing matched: not an error) or
/// found; with the place and the window read in UTC and MYT.
pub(crate) async fn over_place<F, Fut>((site, env): (String, String), listed: Vec<crate::sites::SiteSlsLogstore>, span: (i64, i64), each: F) -> Result<Value, BridgeError>
where
    F: Fn(crate::sites::SiteSlsLogstore) -> Fut,
    Fut: std::future::Future<Output = Result<Value, BridgeError>>,
{
    let place = format!("{site} · {env}");
    let window = sls_window(span, None);
    let range = window["text"].as_str().unwrap_or_default().to_owned();
    let read = futures::future::join_all(listed.iter().take(MAX_PLACE_LOGSTORES).map(|one| {
        let each = &each;
        async move {
            let item = json!({ "project": one.project, "logstore": one.logstore, "region": one.region });
            (item, tokio::time::timeout(PLACE_READ_WAIT, each(one.clone())).await.unwrap_or_else(|_| Err(BridgeError::timeout(PLACE_READ_WAIT.as_secs()))))
        }
    }))
    .await;
    let (mut failures, mut incomplete, mut found) = (Vec::<(String, BridgeError)>::new(), Vec::<String>::new(), false);
    let mut items = Vec::new();
    for (mut item, answer) in read {
        let logstore = item["logstore"].as_str().unwrap_or_default().to_owned();
        match answer {
            Ok(result) => {
                // sls_find says `complete` and lists `logs`; sls_error_summary says `coverage.complete` and counts `total`.
                if !result.get("complete").or_else(|| result.pointer("/coverage/complete")).and_then(Value::as_bool).unwrap_or(true) {
                    incomplete.push(logstore);
                }
                found |= result.get("logs").and_then(Value::as_array).map(|l| !l.is_empty()).or_else(|| result.get("total").and_then(Value::as_u64).map(|n| n > 0)).unwrap_or(false);
                item["result"] = result;
            }
            Err(e) => {
                item["error"] = json!({ "code": e.code, "message": format!("{place} · {logstore}: {}", e.message_en), "retryable": e.retryable });
                failures.push((logstore, e));
            }
        }
        items.push(item);
    }
    if !items.is_empty() && failures.len() == items.len() {
        let zh = failures.iter().map(|(l, e)| format!("{place} · {l} 查询失败：{}", e.message_zh)).collect::<Vec<_>>().join("；");
        let en = failures.iter().map(|(l, e)| format!("{place} · {l}: {}", e.message_en)).collect::<Vec<_>>().join("; ");
        let first = &failures[0].1;
        return Err(BridgeError::new(&first.code, format!("{zh}（{range}）"), format!("{en} ({range})"), first.retryable));
    }
    let named = incomplete.iter().map(|l| format!("{place} · {l}")).collect::<Vec<_>>().join(", ");
    let (outcome, message) = if !failures.is_empty() {
        ("failed", format!("failed: {} of {} logstores of {place} could not be read in {range} (each error says why); the others' results are below", failures.len(), items.len()))
    } else if !incomplete.is_empty() {
        ("incomplete", format!("incomplete: SLS did not finish reading {named} in {range}; what is below is partial: ask again or shorten the window"))
    } else if found {
        ("found", format!("found: logs of {place} in {range}"))
    } else {
        ("none", format!("none: no matching logs in {place} in {range}; every logstore was read in full, so this is not an error"))
    };
    let skipped: Vec<Value> = listed.iter().skip(MAX_PLACE_LOGSTORES).map(|one| json!({ "project": one.project, "logstore": one.logstore })).collect();
    Ok(json!({
        "site": site, "env": env, "place": place, "window": window,
        "outcome": outcome, "message": message, "failed": failures.len(), "complete": failures.is_empty() && incomplete.is_empty(), "incomplete": incomplete,
        "logstores": items, "skipped": skipped,
        "note": format!("The SLS logstores Settings › 站点与环境 sets for {place}, in the owner's order (at most {MAX_PLACE_LOGSTORES} a call; name a logstore to read a skipped one)."),
    }))
}

pub(crate) fn parse<T: DeserializeOwned>(args: Value) -> Result<T, BridgeError> {
    serde_json::from_value(args).map_err(|e| BridgeError::invalid(crate::ai_bridge::redact::scrub_text(&e.to_string())))
}

/// Shown as nothing or as a blank although the dialog's `clean_text` keeps it: a filler, a line or paragraph
/// separator, a variation selector, a tag character.
fn unseen(c: char) -> bool {
    matches!(c, '\u{034F}' | '\u{115F}' | '\u{1160}' | '\u{180E}' | '\u{2028}' | '\u{2029}' | '\u{3164}' | '\u{FFA0}' | '\u{FE00}'..='\u{FE0F}' | '\u{E0000}'..='\u{E007F}' | '\u{E0100}'..='\u{E01EF}')
}

/// `vault_read_values`' arguments, checked before the owner is asked: what the dialog shows is exactly what is read.
/// Refused: no key; a mount, path or key with a character the dialog drops (`clean_text` itself is the test, so the
/// two cannot drift) or shows as nothing (`unseen`); a key with outer spaces; a mount or path that would be read in
/// another form than sent (`vault::read` trims outer spaces and slashes).
pub(crate) fn values_args(args: Value) -> Result<VaultReadValuesArgs, BridgeError> {
    let a: VaultReadValuesArgs = parse(args)?;
    if a.keys.is_empty() {
        return Err(BridgeError::invalid("keys: name at least one key"));
    }
    // `len()` counts bytes, never fewer than the characters: nothing is cut here, only hidden characters differ.
    if [&a.mount, &a.path].into_iter().chain(&a.keys).any(|text| text.chars().any(unseen) || crate::ai_bridge::clean_text(text, text.len(), false) != *text) {
        return Err(BridgeError::invalid("mount, path and keys must not hold control, zero-width, direction or other invisible characters"));
    }
    if a.keys.iter().any(|key| key.trim() != key.as_str()) {
        return Err(BridgeError::invalid("keys: a key name must not start or end with a space"));
    }
    // The dialog's count, the audit and the answer then name the same keys.
    if let Some(twice) = a.keys.iter().enumerate().find_map(|(i, key)| a.keys[..i].contains(key).then_some(key)) {
        return Err(BridgeError::invalid(format!("keys: {twice} is asked twice; name each key once")));
    }
    let (mount, path) = (vault::check_mount(mount_of(&a.mount)?)?, super::http::path_segments("path", &a.path, false)?.join("/"));
    if mount != a.mount || path != a.path {
        return Err(BridgeError::invalid("mount and path: send them without outer spaces or slashes"));
    }
    Ok(a)
}

/// The KV mount the caller named: nothing is assumed (`vault_mounts` lists a place's mounts).
pub(crate) fn mount_of(mount: &str) -> Result<&str, BridgeError> {
    Some(mount.trim()).filter(|m| !m.is_empty()).ok_or_else(|| BridgeError::invalid("mount is required: vault_mounts lists the mounts of a site and environment"))
}

pub(crate) fn to_value<T: serde::Serialize>(value: T) -> Result<Value, BridgeError> {
    serde_json::to_value(value).map_err(|e| BridgeError::internal(e.to_string()))
}

// --- the tool table -------------------------------------------------------------------------------

pub struct Spec {
    pub name: &'static str,
    pub cap: Capability,
    pub description: &'static str,
    pub schema: fn() -> Value,
    pub example: fn() -> Value,
    /// The console follow and logs may run longer.
    pub timeout_secs: u64,
}

/// `schema` with a description an AI reads before calling.
fn d(mut schema: Value, text: &str) -> Value {
    schema["description"] = json!(text);
    schema
}
const D_APP: &str = "Argo CD application name, as argocd_list_apps lists it";
const D_POD: &str = "pod name, from argocd_app's pods";
const D_NS: &str = "Kubernetes namespace of the resource, from argocd_app";
const D_PATH: &str = "secret path under the mount, e.g. auth/uat (vault_list lists them)";
const D_JOB: &str = "Jenkins job full path, folders joined by /, e.g. FPMS_NT/player-service-deploy (jenkins_list_jobs)";
const D_BUILD: &str = "build number, from jenkins_builds";
fn s_place() -> Value {
    json!({ "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$" })
}
fn s_text(max: u64) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": max })
}
fn s_mount() -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": 128, "description": "KV v2 mount, as vault_mounts lists it" })
}
fn s_uid() -> Value {
    json!({ "type": "string", "pattern": "^[A-Za-z0-9._-]{1,128}$", "description": "Grafana dashboard uid, from grafana_search or grafana_find_panels" })
}
fn s_project() -> Value {
    json!({ "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$", "description": "SLS project; default: the default project in Settings" })
}
fn s_logstore() -> Value {
    json!({ "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,61}[a-z0-9]$", "description": "SLS logstore name, as sls_logstores lists it" })
}
fn s_search(extra: Value) -> Value {
    let mut props = json!({
        "project": s_project(),
        "logstore": s_logstore(),
        "from": s_sls_time("start"),
        "to": s_sls_time("end, after from (any length)"),
        "query": { "type": "string", "maxLength": 8192, "description": "SLS search syntax (* when omitted); a | part must be a SELECT" },
        "topic": { "type": "string", "maxLength": 256, "description": "only logs of this SLS __topic__ (all topics when omitted)" },
    });
    props.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    object(&["logstore", "from", "to"], props)
}
/// An SLS tool's from / to (`run` makes it seconds).
fn s_sls_time(what: &str) -> Value {
    json!({ "type": ["integer", "string"], "minimum": 0, "minLength": 1, "maxLength": 40, "description": format!("{what}: unix seconds (a number below 1e11), epoch milliseconds or ISO 8601 with a zone; the answer's window gives the range read in UTC and MYT") })
}
fn s_grafana_time() -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": 64, "description": "now, now-3h (s, m, h, d, w), epoch milliseconds, epoch seconds (a number below 1e11, said so in the answer) or ISO 8601 with a zone; the answer shows the window queried (UTC and MYT)" })
}
fn s_grafana_vars() -> Value {
    json!({ "type": "object", "description": "dashboard variables by name: a value or a list of values (default: as the dashboard was saved)" })
}
fn s_panel_ids() -> Value {
    json!({ "type": "array", "maxItems": 40, "items": { "type": "integer" }, "description": "only these panels (ids from grafana_dashboard_read or grafana_find_panels)" })
}
fn object(required: &[&str], props: Value) -> Value {
    json!({ "type": "object", "required": required, "properties": props, "additionalProperties": false })
}
/// `sls_find` / `sls_error_summary`: logstore optional, site and env reading the place's SLS 日志 instead.
fn with_sls_place(schema: &mut Value) {
    schema["required"] = json!(schema["required"].as_array().unwrap().iter().filter(|k| *k != "logstore").cloned().collect::<Vec<_>>());
    let props = schema["properties"].as_object_mut().unwrap();
    props.insert("logstore".into(), d(s_logstore(), "SLS logstore name, as sls_logstores lists it; omit it and give site and env to read the logstores the owner set there"));
    props.insert("site".into(), d(s_place(), "site key, as sites_list lists it (e.g. CP); with env and no logstore: read that place's SLS logstores (sites_list's slsLogstores)"));
    props.insert("env".into(), d(s_place(), "environment of that site, as sites_list lists it (e.g. QAT); any environment"));
}
fn with_place(mut props: Value) -> Value {
    props["site"] = d(s_place(), "site key, as sites_list lists it (e.g. CP)");
    props["env"] = d(s_place(), "environment of that site, as sites_list lists it (e.g. UAT)");
    props
}

/// `vault_patch`'s arguments; the rules a schema cannot say are checked in `vault::patch` before any request.
fn patch_schema() -> Value {
    let id = json!({ "type": "string", "pattern": "^[a-z][a-z0-9_]{0,31}$" });
    let source = object(&["id"], json!({
        "id": d(id.clone(), "name ops use in `source`"),
        "generate": d(object(&[], json!({
            "bytes": { "type": "integer", "minimum": 16, "maximum": 64, "description": "random bytes before encoding (default 32)" },
            "encoding": { "type": "string", "enum": ["hex", "base64", "base64url"], "description": "hex = lowercase (32 bytes -> 64 chars, the signing-key format); base64 padded; base64url unpadded (default hex)" },
        })), "a new random value made by Penguin"),
        "copyFrom": d(object(&["path", "field"], json!({
            "mount": d(s_mount(), "source mount (default: mount)"),
            "path": d(s_text(1024), "source secret path, as vault_list lists it"),
            "field": d(s_text(512), "field path in that secret, e.g. A.b.keys[0]"),
            "version": { "type": "integer", "minimum": 1, "description": "read this version of the source instead of the latest (Penguin fills it in a repair call)" },
        })), "a text, number or true/false value already in Vault at this same site and environment"),
    }));
    let op = object(&["op", "path"], json!({
        "op": { "type": "string", "enum": ["add", "set", "append", "test"], "description": "add: new key in an object; set: change an existing text/number/true-false value (not text that holds JSON); append: new item at the end of a list; test: require the path to exist" },
        "path": d(s_text(512), "field path: A.b.c, list items as [n], keys with dots as [\"a.b\"]"),
        "value": { "description": "a literal non-null value for add/set/append; never a secret (use source)" },
        "source": d(id, "id from sources, instead of value"),
        "createParents": { "type": "boolean", "description": "add/append: create missing objects on the way, and the list itself for append (default false)" },
        "type": { "type": "string", "enum": ["object", "array", "string", "number", "boolean"], "description": "test only: the type the existing value must have (values are never compared)" },
    }));
    let target = object(&["path", "ops"], json!({
        "mount": d(s_mount(), "this target's mount (default: mount)"),
        "path": d(s_text(1024), "existing secret path under the mount"),
        "expectedVersion": { "type": "integer", "minimum": 1, "description": "optional: refuse before asking if the latest version is not this one" },
        "ops": { "type": "array", "maxItems": 32, "items": op, "description": "applied in order; none removes anything" },
    }));
    object(&["site", "env", "mount", "targets"], with_place(json!({
        "mount": d(s_mount(), "KV v2 mount, as vault_mounts lists it; the default for every target and copy source"),
        "sources": { "type": "array", "maxItems": 4, "items": source, "description": "secret values Penguin makes or reads itself; ops use them by id and the AI never sees them" },
        "targets": { "type": "array", "maxItems": 2, "items": target, "description": "1 or 2 existing secrets, written in this order under one confirmation" },
    })))
}

// Deleting in Vault (versions, or for good) and deleting an Argo CD app are the owner's alone, from the page: no AI
// tool does them (owner decision 2026-11-25); `run` still serves the page's own commands for them.
pub const TOOLS: &[Spec] = &[
    Spec {
        name: "vault_mounts",
        cap: VAULT_LIST,
        description: "List the Vault KV mounts of a site and environment. Names only; the other Vault tools take one as `mount`. The one the owner's Vault page opens on there is sites_list's vaultMount.",
        schema: || object(&["site", "env"], with_place(json!({}))),
        example: || json!({ "site": "CP", "env": "UAT" }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_list",
        cap: VAULT_LIST,
        description: "List the folders (ending with /) and secrets under a Vault path of a site and environment, e.g. path 'auth' lists its lanes (uat, uat-st, uat-swim-...). Names only, no values.",
        schema: || object(&["site", "env", "mount"], with_place(json!({ "mount": s_mount(), "path": { "type": "string", "maxLength": 1024, "description": "folder path under the mount, e.g. auth (the mount root when omitted)" } }))),
        example: || json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth" }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_read",
        cap: VAULT_READ,
        description: "Read one Vault secret's key names and version (never its values), latest or a given version, of a site and environment, e.g. path 'auth/uat'. For the values of chosen keys: vault_read_values, when the owner allows it; masked: true means the platform shows the values only as *******, so vault_read_values gives none (PLATFORM_MASKED).",
        schema: || object(&["site", "env", "mount", "path"], with_place(json!({ "mount": s_mount(), "path": d(s_text(1024), D_PATH), "version": { "type": "integer", "minimum": 1, "description": "secret version number from vault_versions (latest when omitted)" } }))),
        example: || json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat" }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_read_values",
        cap: VAULT_VALUES,
        description: "Read the values of chosen keys of one Vault secret, when the owner allows it for that site. Penguin may ask the owner first, every time. `keys`: 1 to 50 different top-level key names (vault_read lists them); `missing` lists the asked keys the secret does not hold; a deleted or destroyed version gives no values; null: no such secret or version (through the platform, also a deleted or destroyed one); a secret vault_read shows as masked gives no values (PLATFORM_MASKED). The answer holds real secret values: ask only for the keys the task needs, use them for that task only, and never put one in a reply, a file, a commit, a ticket, a log or another tool's arguments unless the user asks for exactly that. TOO_LARGE: nothing was returned; send details.retry (fewer keys).",
        schema: || object(&["site", "env", "mount", "path", "keys"], with_place(json!({
            "mount": s_mount(),
            "path": d(s_text(1024), D_PATH),
            "keys": { "type": "array", "maxItems": 50, "items": s_text(512), "description": "1 to 50 top-level key names of the secret, exactly as vault_read lists them" },
            "version": { "type": "integer", "minimum": 1, "description": "secret version number from vault_versions (latest when omitted)" },
        }))),
        example: || json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat", "keys": ["DB_HOST"] }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_versions",
        cap: VAULT_LIST,
        description: "The versions of one Vault secret (number, time, deleted or destroyed). No values.",
        schema: || object(&["site", "env", "mount", "path"], with_place(json!({ "mount": s_mount(), "path": d(s_text(1024), D_PATH) }))),
        example: || json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat" }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_write",
        cap: VAULT_WRITE,
        description: "Create a NEW Vault secret (cas 0): `data` is the whole secret. An AI may not overwrite an existing secret with it: change fields of an existing secret with vault_patch, which keeps everything else. The owner sees the values before it is written. Through the platform it needs `reason` (5 to 500 characters, kept in the platform's audit log).",
        schema: || object(&["site", "env", "mount", "path", "data", "cas"], with_place(json!({ "mount": s_mount(), "path": d(s_text(1024), D_PATH), "data": { "type": "object", "description": "the whole new secret: field name to value" }, "cas": { "type": "integer", "minimum": 0, "description": "0: create only (an existing secret is never overwritten; change one with vault_patch)" } }))),
        example: || json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat-new", "data": { "PASSKEY_ORIGIN": "https://cp-uat.example.invalid" }, "cas": 0 }),
        timeout_secs: 30,
    },
    Spec {
        name: "vault_patch",
        cap: VAULT_WRITE,
        description: "Add or change single fields inside existing Vault secrets without replacing them: nothing else changes and nothing can be removed. A field holding JSON as text is edited inside, keeping its layout. New secret values come from `sources` (generated by Penguin, or copied from another Vault field) and never pass through the AI. Up to 2 secrets under one confirmation, written in the order given: put the side that verifies or receives first. Based on the version Penguin reads; a change before the first write writes nothing. Returns paths, shapes and versions, never values.",
        schema: patch_schema,
        example: || json!({
            "site": "CP", "env": "UAT", "mount": "secret",
            "sources": [ { "id": "new_key", "generate": { "bytes": 32, "encoding": "hex" } } ],
            "targets": [
                { "path": "auth/uat-signing", "ops": [ { "op": "append", "path": "REQUEST_SIGNING.verify.requesters.ccms.keys", "source": "new_key", "createParents": true } ] },
                { "path": "ccms/uat-signing", "ops": [ { "op": "append", "path": "REQUEST_SIGNING.sign.receivers.player.keys", "source": "new_key" } ] }
            ]
        }),
        timeout_secs: 60,
    },
    Spec {
        name: "vault_compare_keys",
        cap: VAULT_LIST,
        description: "Compare two Vault secrets by field NAME only: left at `mount`/`path`, right at its own site x environment and `right_mount`/`right_path` (each defaults to the left's). `fields` gives every nested field path (A.b.c[0], aligned by name, lists by position) with its status: same, different, left_only or right_only. Values are never returned; a side the platform masks cannot be compared.",
        schema: || object(&["left", "right", "mount", "path"], json!({
            "left": d(object(&["site", "env"], with_place(json!({}))), "the reference site and environment"),
            "right": d(object(&["site", "env"], with_place(json!({}))), "the site and environment checked against left"),
            "mount": s_mount(),
            "path": d(s_text(1024), D_PATH),
            "right_mount": d(s_mount(), "the right side's mount; default: mount"),
            "right_path": d(s_text(1024), "the right side's secret path; default: path"),
        })),
        example: || json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "NP", "env": "UAT" }, "mount": "secret", "path": "auth/uat" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_list_apps",
        cap: ARGO_READ,
        description: "List the Argo CD apps of a site and environment, problems first, each with health, sync (as Argo CD gives it; empty = not fetched, never synced), namespace, revision (short sha; an Argo CD that does not list it has it read from each app, a few at once, kept 2 minutes; may be null when that read did not finish), and a one-sentence verdict; an app whose last sync failed is read in full so its verdict and operationMessage say why. Argo CD is read at most 3 times a second, so an older Argo CD or many failed apps can take 20 s.",
        schema: || object(&["site", "env"], with_place(json!({}))),
        example: || json!({ "site": "CP", "env": "QAT" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_app",
        cap: ARGO_READ,
        description: "One Argo CD app: verdict (health and sync each as Argo CD gives them: only Synced is synced), source, problem resources first, pods (each with its uid, for argocd_events), last operation (operationMessage), history, and nextStep: what to look at first (missing_resources before logs). blocking: while rolling out, each progressing workload's newest warning event (reason, count, last time; the verdict names them). revisions: per workload and revision, pods and ready pods (traffic share is not known from Argo CD). shared: resources other apps claim too (count one by its tree uid across apps; each app has its own sync status of it).",
        schema: || object(&["site", "env", "app"], with_place(json!({ "app": d(s_text(253), D_APP) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_diff",
        cap: ARGO_READ,
        description: "The resources of an Argo CD app that differ from Git, each as live vs target JSON (only the fields Git manages). A ConfigMap's and a Secret's values are never in it: each key shows ‹hidden: N chars, same (值相同) | differs (值不同), live / target | only on this side (另一边没有)› (a Secret's without N chars); say which keys differ, never guess their values. When the two are the same, `unexplained` says what Argo CD returned does not explain the OutOfSync, with `compare` (ignoreDifferences for that kind, compare options incl. server-side diff, sync options, the resource's status message, modified) and the whole states (rawLive / rawTarget: managed fields and last-applied left out, values hidden the same way). Many resources: an answer cut to fit says so in meta.omitted (droppedItems, kept); pass offset = how many were already read for the next ones, or resource = one name for that one alone. An empty answer says why (`why`, with zh / en): not_found (the app has no resource of that name), in_sync (no difference) or past_end (offset is past the last one; `total` how many differ).",
        schema: || object(&["site", "env", "app"], with_place(json!({ "app": d(s_text(253), D_APP), "offset": { "type": "integer", "minimum": 0, "maximum": 10000, "description": "skip this many out-of-sync resources (the ones already read): where a cut answer stopped" }, "resource": d(s_text(253), "only the out-of-sync resource of this name") }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_history",
        cap: ARGO_READ,
        description: "The deployment history of an Argo CD app, newest first; an id can be passed to argocd_rollback.",
        schema: || object(&["site", "env", "app"], with_place(json!({ "app": d(s_text(253), D_APP) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_logs",
        cap: ARGO_READ,
        description: "The last lines of one pod's log in an Argo CD app (pod names come from argocd_app): `lines` oldest first, ending at the newest (colour codes removed), with keptFrom / keptTo: the times of the oldest and newest line kept. Past 200 KiB the newest lines are kept (the oldest dropped) and `olderCursor` is given: pass it back as `before` (same tail_lines) for the lines just older. A wrong container name or a container not started yet is an error (CONTAINER_INVALID lists the pod's containers; CONTAINER_NOT_STARTED gives the waiting reason), never a log line.",
        schema: || object(&["site", "env", "app", "pod"], with_place(json!({ "app": d(s_text(253), D_APP), "pod": d(s_text(253), D_POD), "namespace": d(s_text(253), "pod namespace, from argocd_app (the app's default when omitted)"), "container": d(s_text(253), "container in the pod (the pod's default when omitted)"), "tail_lines": { "type": "integer", "minimum": 1, "maximum": 5000, "description": "last N log lines (default 500)" }, "before": d(s_text(100), "olderCursor of a previous answer: the lines just older than it gave") }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "pod": "ccms-rollout-7bc87f7656-abcde", "tail_lines": 200 }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_pod",
        cap: ARGO_READ,
        description: "One pod of an Argo CD app as it runs now (its logs in SLS: sls_pod_logs): phase, node, and each container's image, readiness, restarts, state and last end (last: reason, exitCode, finishedAt; null = unknown — never assume OOM unless the reason says OOMKilled) (pod names and namespaces come from argocd_app).",
        schema: || object(&["site", "env", "app", "pod", "namespace"], with_place(json!({ "app": d(s_text(253), D_APP), "pod": d(s_text(253), D_POD), "namespace": d(s_text(253), D_NS) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "pod": "ccms-rollout-7bc87f7656-abcde", "namespace": "fpms-nt" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_workload",
        cap: ARGO_READ,
        description: "How one Rollout, Deployment or StatefulSet of an Argo CD app stands now, so missing logs are explained, never guessed: state running (ready/desired; no logs then means the app wrote none), paused (the canary step, its traffic weight, since when; someone must press Resume), zero (scaled to 0: when, and inGit whether Git says 0), deleted (Argo CD shows it Missing and it was seen before; lastSeen), missing (Missing and never seen: maybe never created), progressing or degraded (Argo CD's own health counts, not only ready Pods: the ready ones may still be the old version), then with argoHealth, argoMessage and blocking (the newest warning or failed condition: reason, message, count, last). A plain zh / en sentence too. Without namespace it is taken from the app's resources. Read only; the manifest itself is not returned.",
        schema: || object(&["site", "env", "app", "kind", "resource"], with_place(json!({ "app": d(s_text(253), D_APP), "kind": { "type": "string", "enum": ["Rollout", "Deployment", "StatefulSet"], "description": "the workload's kind, as argocd_app's tree names it" }, "resource": d(s_text(253), "the workload's name, from argocd_app's tree or resources"), "namespace": d(s_text(253), D_NS) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "kind": "Rollout", "resource": "ccms-rollout", "namespace": "fpms-nt" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_events",
        cap: ARGO_READ,
        description: "Kubernetes events about one resource of an Argo CD app (a pod, a ReplicaSet, a Rollout…), newest first, at most 100. Without a uid the resource tree's is used: kind tells same-named resources apart (without one a pod or workload of that name is taken; several other kinds of that name are refused, naming them).",
        schema: || object(&["site", "env", "app", "resource", "namespace"], with_place(json!({ "app": d(s_text(253), D_APP), "resource": d(s_text(253), "resource name (a pod, a ReplicaSet…) from argocd_app's tree"), "namespace": d(s_text(253), D_NS), "kind": d(s_text(63), "Kubernetes kind of the resource (Pod, Rollout, Service…), to tell same-named ones apart (optional; needed where Argo CD is read through the platform: give it when known)"), "uid": d(s_text(64), "Kubernetes uid of the resource (optional: without it, the one the resource tree gives that kind and name; without a kind, a pod or workload of that name first)") }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "resource": "ccms-rollout-7bc87f7656-abcde", "namespace": "fpms-nt" }),
        timeout_secs: 30,
    },
    Spec {
        name: "argocd_sync",
        cap: ARGO_SYNC,
        description: "Sync an Argo CD app to Git (optionally to a revision). Never prunes resources.",
        schema: || object(&["site", "env", "app"], with_place(json!({ "app": d(s_text(253), D_APP), "revision": d(s_text(200), "Git revision (branch, tag or commit) to sync to; the app's target when omitted") }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_sync_resource",
        cap: ARGO_SYNC,
        description: "Sync one resource of an Argo CD app (a Deployment, a Rollout…; names, kinds and namespaces come from argocd_app's tree) to Git. Never prunes.",
        schema: || object(&["site", "env", "app", "kind", "resource"], with_place(json!({ "app": d(s_text(253), D_APP), "group": d(s_text(253), "API group, e.g. apps or argoproj.io (empty for core kinds)"), "kind": d(s_text(63), "Kubernetes kind, e.g. Deployment or Rollout"), "resource": d(s_text(253), "resource name, from argocd_app's tree"), "namespace": d(s_text(253), D_NS) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "group": "argoproj.io", "kind": "Rollout", "resource": "ccms-rollout", "namespace": "fpms-nt" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_restart",
        cap: ARGO_RESTART,
        description: "Rolling restart of one workload of an Argo CD app (Deployment, StatefulSet, DaemonSet or Rollout): its pods are replaced one by one; settings and version stay. Through the platform only a Deployment, and it needs `reason` (5 to 500 characters, kept in the platform's audit log).",
        schema: || object(&["site", "env", "app", "kind", "resource", "namespace"], with_place(json!({ "app": d(s_text(253), D_APP), "group": d(s_text(253), "API group, e.g. apps or argoproj.io (empty for core kinds)"), "kind": d(s_text(63), "workload kind: Deployment, StatefulSet, DaemonSet or Rollout"), "version": d(s_text(63), "API version of the kind, e.g. v1 or v1alpha1 (default v1)"), "resource": d(s_text(253), "workload name, from argocd_app's tree"), "namespace": d(s_text(253), D_NS) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "group": "argoproj.io", "kind": "Rollout", "version": "v1alpha1", "resource": "ccms-rollout", "namespace": "fpms-nt" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_restart_pod",
        cap: ARGO_RESTART,
        description: "Restart one pod of an Argo CD app by deleting it; its ReplicaSet starts a new one in its place.",
        schema: || object(&["site", "env", "app", "pod", "namespace"], with_place(json!({ "app": d(s_text(253), D_APP), "pod": d(s_text(253), D_POD), "namespace": d(s_text(253), D_NS) }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "pod": "ccms-rollout-7bc87f7656-abcde", "namespace": "fpms-nt" }),
        timeout_secs: 60,
    },
    Spec {
        name: "argocd_rollback",
        cap: ARGO_ROLLBACK,
        description: "Roll an Argo CD app back to a deployment `id` from argocd_history. Never prunes. Apps with auto-sync on refuse rollbacks.",
        schema: || object(&["site", "env", "app", "id"], with_place(json!({ "app": d(s_text(253), D_APP), "id": { "type": "integer", "minimum": 0, "description": "deployment history id, from argocd_history" } }))),
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt", "id": 4 }),
        timeout_secs: 60,
    },
    Spec {
        name: "jenkins_list_jobs",
        cap: JENKINS_READ,
        description: "List Jenkins folders and jobs (one shared Jenkins for every site) under `folder` (the top when omitted), `depth` levels down, with each job's last status. Jobs are named by full path, e.g. FPMS_NT/player-service-deploy.",
        schema: || object(&[], json!({ "folder": { "type": "string", "maxLength": 1024, "description": "folder full path, e.g. FPMS_NT (the top when omitted)" }, "depth": { "type": "integer", "minimum": 1, "maximum": 4, "description": "how many folder levels down to list (default 1)" } })),
        example: || json!({ "folder": "FPMS_NT", "depth": 1 }),
        timeout_secs: 30,
    },
    Spec {
        name: "jenkins_image_origin",
        cap: JENKINS_READ,
        description: "Where a Pod's images come from (images from argocd_pod or argocd_app's tree, up to 8): for each image whose tag is <branch>__<YYYYMMDD-HHMM-SS>[_suffix] (lane images: <branch>--<YYYYMMDD-HHMM-SS>), the Jenkins build that made it (found by start time and confirmed by the image its console built), its app repo and commit, the previous build of the same job that built this service, and plain GitHub web links (commit, compare with the previous deploy, the code at that commit). Only jobs named after the image, in a folder named after env, or with env as a word of their name (FPMS_NT_UAT_BRANCH_UPDATE) are read (each job's newest 100 builds; the whole job tree when none is). state: matched, none (no build in the window: Jenkins may have discarded it; only the branch and build time; searched.olderThanListed = the build is older than the newest 100 of each job read; searched.jobsUnread = jobs not read in time), denied (the account cannot see that environment's folder: a Jenkins permission), unknown_tag. zh / en say it in one sentence. Read only.",
        schema: || object(&["site", "env", "images"], with_place(json!({ "images": { "type": "array", "maxItems": 8, "items": d(s_text(512), "container image as the Pod runs it"), "description": "the Pod's container images" } }))),
        example: || json!({ "site": "CP", "env": "QAT", "images": ["registry.example.invalid/qat/payment-gateway:release-refund__20261125-1855-58"] }),
        timeout_secs: 120,
    },
    Spec {
        name: "jenkins_builds",
        cap: JENKINS_READ,
        description: "One Jenkins job: its parameters, the values the last build used, and recent builds (number, result, who, when). `limit` builds (25 when omitted, up to 200); deploy_of (up to 5 build numbers): `deploys` says per build what its console shows it deployed (images, manifest files, GitOps repo / branch / commit, app repo / commit), how each step went (steps: 服务清单更新 / Argo 刷新 / 构建收尾 and any other failed stage, each ok or failed with the reason line; use it to explain an UNSTABLE or FAILURE result) and which services it covered (services: the historical scope of that build, read from its console; compare builds to see what a later build left out), child jobs it asked for (children: number and result only when the console prints them, else zh 已请求调度，子任务结果未知; never the parent's result), the (full image name, Rollout) pairs it wrote (targets) and timing (总耗时 / 排队耗时 / 阶段耗时 apart, 未知 when Jenkins does not say). With 2+ builds, overwrites says per pair whether they overwrite each other: only the same full image name into the same Rollout counts, never time overlap or tag alone. Each parameter has control (how Jenkins' form shows it: text, password, toggle, select, checklist (several, sent comma-joined), hidden (Jenkins fills it in) or unknown). Hidden and password parameters are named but their values (default, lastParameters, each build's parameters) read 隐藏参数，值不给 AI: leave them out of jenkins_trigger and Penguin fills in the real values itself, required (its description says so) and default (Jenkins' own starting value). lastParameters and each build's parameters drop the trailing comma Jenkins' web form adds to Active Choices reference values; jenkins_trigger adds it back as the form does. With page_choices: true, Active Choices parameters' choices, labels and defaults are read the way Jenkins' build form reads them (the build page, then the plugin's choice calls), with the parameters they depend on (referenced) at choice_values, else at their defaults; read again with new choice_values when one of those changes. One whose list says there is nothing to pick has empty_text and no choices; one that cannot be read has control unknown, choices_note 选项未知：<why> and choices_why (HTTP status, timeout, unreachable, absent, unreadable), multiple null. Without page_choices, Active Choices parameters have control unknown and no choices or default, and the answer carries needsPageChoices { candidates: their names, fix, retry: this call's arguments with page_choices: true }: send retry to get them.",
        schema: || object(&["job"], json!({ "job": d(s_text(1024), D_JOB), "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "how many recent builds (default 25)" }, "page_choices": { "type": "boolean", "description": "true: also read Active Choices parameters' choices from the build page (slower; default false)" }, "choice_values": { "type": "object", "description": "with page_choices: parameter name to value for the parameters Active Choices lists depend on (e.g. the NAMESPACE picked); omitted ones take their defaults" }, "deploy_of": { "type": "array", "maxItems": 5, "items": { "type": "integer", "minimum": 1 }, "description": "build numbers whose consoles to read for what they deployed" }, "rerun_of": { "type": "integer", "minimum": 1, "description": "a build number: also answer rerun (jenkins_trigger from_build)" } })),
        example: || json!({ "job": "FPMS_NT/player-service-deploy" }),
        timeout_secs: 30,
    },
    Spec {
        name: "jenkins_console",
        cap: JENKINS_READ,
        description: "Read a Jenkins build's console from byte `start` (pass back `next`). `moreLog`: unread log remains past `next`; `running`: the build is still running and may write more; done when both are false (`more` is either). Pieces end on whole lines. With follow: true it returns a stream cursor to read with stream_read until done.",
        schema: || object(&["job", "build"], json!({ "job": d(s_text(1024), D_JOB), "build": { "type": "integer", "minimum": 1, "description": D_BUILD }, "start": { "type": "integer", "minimum": 0, "description": "byte offset to read from: 0, or the next of the previous read (default 0)" }, "max_bytes": { "type": "integer", "minimum": 1024, "maximum": 4194304, "description": "bytes to read at most (default and cap for the AI: 200 KiB a call)" }, "follow": { "type": "boolean", "description": "true: return a stream cursor for stream_read that follows the console until the build ends" } })),
        example: || json!({ "job": "FPMS_NT/player-service-deploy", "build": 241 }),
        timeout_secs: 60,
    },
    Spec {
        name: "jenkins_queue",
        cap: JENKINS_READ,
        description: "The Jenkins build queue: what waits and why.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        timeout_secs: 30,
    },
    Spec {
        name: "jenkins_trigger",
        cap: JENKINS_TRIGGER,
        description: "Start a Jenkins build of a job (full path), with parameters (name to value; omitted ones take the job's defaults). Returns the queue id. With from_build (a build number of this job) it reruns that build: Penguin copies its values itself (never copy them yourself), and parameters then change single names. Passwords are left out (Jenkins uses the job's default password), parameters added since take their defaults, removed ones are dropped, hidden ones are worked out again; a choice no longer offered, a file parameter, an empty required value or a value over 64 KiB refuses with RERUN_BLOCKED and triggers nothing. The answer lists notCopied, changed and unchecked; the new build is the one in jenkins_builds whose queueId matches (each build there has queueId, and rerunOf when it reran another build). To show first what would be sent: jenkins_builds with rerun_of (that build's number, no choice_values), which reads the Active Choices lists with that build's values and answers rerun {fromBuild, blocked, rows: name, state, old, send (when it differs from old), why, gone}. With idempotency_key, the same key within 10 minutes answers the first trigger's receipt (replayed: true) instead of building again; the same key for another job or parameters is refused. A trigger that failed frees its key; one that got no answer may still have queued a build, so check jenkins_queue / jenkins_builds before retrying.",
        schema: || object(&["job"], json!({ "job": d(s_text(1024), D_JOB), "parameters": { "type": "object", "description": "build parameters: name to value, as jenkins_builds lists them (omitted ones take the job's defaults)" }, "idempotency_key": { "type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$", "description": "your key for this one trigger (letters, digits, . _ : -): a retry with it within 10 minutes returns the first receipt instead of a second build" }, "from_build": { "type": "integer", "minimum": 1, "description": "rerun: copy the values build N of this job ran with (jenkins_builds rerun_of shows them first); parameters then change single names" } })),
        example: || json!({ "job": "FPMS_NT/player-service-deploy", "parameters": { "SITE": "CP", "ENV": "QAT", "BRANCH": "main" } }),
        // A rerun reads the build and the job's lists first (up to about 15 s).
        timeout_secs: 60,
    },
    Spec {
        name: "jenkins_abort",
        cap: JENKINS_ABORT,
        description: "Abort a running Jenkins build.",
        schema: || object(&["job", "build"], json!({ "job": d(s_text(1024), D_JOB), "build": { "type": "integer", "minimum": 1, "description": "number of the running build to abort, from jenkins_builds" } })),
        example: || json!({ "job": "FPMS_NT/player-service-deploy", "build": 241 }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_health",
        cap: GRAFANA_READ,
        description: "The shared Grafana's version and database health (one Grafana for every site).",
        schema: || object(&[], json!({})),
        example: || json!({}),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_alerts",
        cap: GRAFANA_READ,
        description: "The Grafana alerts firing now: rule name, folder, severity, summary, evaluation error, since when, silenced or not, and the dashboard / panel / rule they belong to.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_search",
        cap: GRAFANA_READ,
        description: "Search Grafana dashboards by title (all of them when query is omitted): uid, title, folder, tags and URL. limit up to 5000.",
        schema: || object(&[], json!({ "query": { "type": "string", "maxLength": 256, "description": "words in the dashboard title (every dashboard when omitted)" }, "limit": { "type": "integer", "minimum": 1, "maximum": 5000, "description": "dashboards to return at most (default 5000)" } })),
        example: || json!({ "query": "pods" }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_dashboard",
        cap: GRAFANA_READ,
        description: "One Grafana dashboard's JSON by uid (from grafana_search): its panels with their queries and data sources, its variables, and its folder.",
        schema: || object(&["uid"], json!({ "uid": s_uid() })),
        example: || json!({ "uid": "abc123" }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_datasources",
        cap: GRAFANA_READ,
        description: "The Grafana data sources: uid, name, type and whether it is the default. No settings or secrets.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_label_values",
        cap: GRAFANA_READ,
        description: "The values of one label in a Prometheus data source (as a dashboard variable label_values(metric{...}, label) lists them), optionally limited by match selectors and a time range (Unix seconds).",
        schema: || object(&["datasource_uid", "label"], json!({
            "datasource_uid": d(s_uid(), "Prometheus data source uid, from grafana_datasources"),
            "label": { "type": "string", "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,127}$", "description": "Prometheus label name, e.g. namespace" },
            "match": { "type": "array", "maxItems": 20, "items": d(s_text(4096), "series selector, e.g. kube_pod_info{namespace=\"fpms\"}"), "description": "series selectors limiting which series' values count (all when omitted)" },
            "start": { "type": "integer", "description": "range start, unix seconds (Prometheus default when omitted)" },
            "end": { "type": "integer", "description": "range end, unix seconds (now when omitted)" },
        })),
        example: || json!({ "datasource_uid": "prom-uid", "label": "namespace", "match": ["kube_pod_info"] }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_pod_termination",
        cap: GRAFANA_READ,
        description: "A pod's last termination per container, as kube-state-metrics in a Prometheus data source keeps it now: reason (e.g. Error, OOMKilled, Completed), exit code and finished at (MYT); each 未知 when the metrics do not have it (never guessed: Error is not OOM). Use beside argocd_pod for a CrashLoopBackOff pod: Argo CD says it is backing off now, this says how it ended last. none_found when the metrics hold nothing for that pod. Read only.",
        schema: || object(&["datasource_uid", "namespace", "pod"], json!({
            "datasource_uid": d(s_uid(), "Prometheus data source uid, from grafana_datasources (the one holding kube-state-metrics for that cluster)"),
            "namespace": { "type": "string", "pattern": "^[a-z0-9.-]{1,253}$", "description": "Kubernetes namespace" },
            "pod": { "type": "string", "pattern": "^[a-z0-9.-]{1,253}$", "description": "pod name" },
        })),
        example: || json!({ "datasource_uid": "prom-uid", "namespace": "cms-fpms", "pod": "auth-apiserver-695f5b5984-2b59b" }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_coverage",
        cap: GRAFANA_READ,
        description: "Whether Grafana data sources cover a site and environment, so an empty panel is told apart: covered (a Prometheus or Loki source has data with the place's Grafana labels from Settings), not_covered (it never receives that place's data: no data there proves nothing), down (cannot be reached, with Grafana's reason), by_logstore (an SLS source: matched by the place's SLS logstores), unknown (no labels set for the place, or a kind with no label lookup, e.g. Tempo, Elasticsearch, MySQL; never guessed). Name the place (site and env), or pass a dashboard's variables (vars) and the place whose labels they all match is used. labels: check these instead of the saved ones. datasource_uids limits the sources (all when omitted). Read only.",
        schema: || object(&[], json!({
            "site": d(s_place(), "site key, as sites_list lists it (with env)"), "env": d(s_place(), "environment of that site, as sites_list lists it (with site)"),
            "labels": { "type": "array", "maxItems": 10, "items": { "type": "object", "properties": { "name": d(s_text(128), "Grafana label name, e.g. Env"), "value": d(s_text(256), "its exact value, e.g. PROD") }, "required": ["name", "value"], "additionalProperties": false }, "description": "label = value pairs to check instead of the saved ones" },
            "vars": s_grafana_vars(),
            "datasource_uids": { "type": "array", "maxItems": 30, "items": d(s_uid(), "data source uid, from grafana_datasources"), "description": "the data sources to check (all when omitted)" },
            "sls_queries": { "type": "array", "maxItems": 60, "description": "SLS panel queries to judge by their logstore (slsQueries answers each: covered when the logstore is one of the place's SLS 日志)", "items": { "type": "object", "properties": { "uid": d(s_uid(), "the SLS data source uid"), "project": d(s_text(128), "SLS project the query reads, if it names one"), "logstore": d(s_text(128), "SLS logstore the query reads") }, "required": ["uid"], "additionalProperties": false } },
            "from": s_grafana_time(), "to": s_grafana_time(),
        })),
        example: || json!({ "vars": { "env": "PROD" }, "datasource_uids": ["prom-uid"] }),
        timeout_secs: 60,
    },
    Spec {
        name: "grafana_query",
        cap: GRAFANA_READ,
        description: "Low level: run up to 50 raw panel queries through Grafana (/api/ds/query) over a time range (from/to such as now-1h and now, or epoch ms) and get Grafana's raw frames per refId. Prefer grafana_dashboard_read (a dashboard's panels already read as verdicts) and grafana_compare; use this only for a query no dashboard holds. Each query names its data source by uid (Prometheus, Loki, Elasticsearch, Tempo or Aliyun Log Service; or __expr__ expressions).",
        schema: || object(&["from", "to", "queries"], json!({
            "from": d(s_text(64), "range start: now-1h style (s, m, h, d, w) or epoch milliseconds"),
            "to": d(s_text(64), "range end: now, now-5m style or epoch milliseconds"),
            "queries": { "type": "array", "maxItems": 50, "items": { "type": "object", "description": "one Grafana panel query: refId, datasource {uid, type} and the data source's own fields (expr, intervalMs, maxDataPoints…)" }, "description": "raw panel queries as Grafana /api/ds/query takes them, up to 50" },
        })),
        example: || json!({ "from": "now-1h", "to": "now", "queries": [{ "refId": "A", "datasource": { "uid": "prom-uid", "type": "prometheus" }, "expr": "up", "intervalMs": 60000, "maxDataPoints": 500 }] }),
        timeout_secs: 60,
    },
    Spec {
        name: "grafana_dashboard_read",
        cap: GRAFANA_READ,
        description: "Use first to see how a service is doing in Grafana: reads one dashboard (uid from grafana_search or grafana_find_panels) over a window (default now-3h to now) the way the Grafana page does: variables resolved (pass vars to choose values), every panel's queries run, and each panel returned as numbers and a verdict, never raw frames: what it measures, unit, limit, verdict (steady, spike, rising, near, over, nodata), typical, peak, peakAt, latest, one plain English sentence, error, and why a panel was not read. Also a summary (steady / watch / nodata / errors) and links. At most 40 panels and 50 queries (truncated says more exist; name panels with panel_ids). When the place is known (site + env, or the dashboard's variables match a place's Grafana labels), each panel with no data says coverage (covered: truly empty; not_covered: its data source never receives that place's data; down; unknown) and coverage says it once for the page, so no data is never read as healthy.",
        schema: || object(&["uid"], json!({ "uid": s_uid(), "from": s_grafana_time(), "to": s_grafana_time(), "vars": s_grafana_vars(), "panel_ids": s_panel_ids(), "env": d(s_text(64), "the environment the panels should show (e.g. UAT): each panel then lists the data source and label values it queries, and a diagnosis: other_environment (its query is fixed on another configured environment), datasource_error, or no_metrics") , "site": d(s_place(), "with env: the site of the place to check coverage for (the place's Grafana labels in Settings); omitted, the place whose labels all equal the dashboard's variables is used, if any") })),
        example: || json!({ "uid": "abc123", "from": "1700000000000", "to": "1700003600000", "vars": { "namespace": "fpms" } }),
        timeout_secs: 90,
    },
    Spec {
        name: "grafana_compare",
        cap: GRAFANA_READ,
        description: "Compare one Grafana dashboard over two windows (e.g. before and after a deploy, or today vs yesterday): per panel the verdict in each window and whether it changed (a state panel such as Ready: state_ok / state_recovered / state_bad over the whole window), and per matched series (10 a page; series_offset = next_series_offset for the next page) the baseline and current typical / peak / latest with absolute and % delta (null when the baseline is 0; latest is null and *_now says 无数据 with the last sample time when that window's last sample is stale). summary.zh says separately: panel verdict changes, series that came or went (series_came / series_went), series shown of all, panels read of all (completeness: 部分完成 with the skipped panel ids when the query budget ran out); 无变化 only when everything was read and shown. truncated is true whenever a series or panel was not shown. Variables are resolved once and used for both windows. At most 20 panels and 25 queries per window.",
        schema: || {
            let window = object(&["from", "to"], json!({ "from": s_grafana_time(), "to": s_grafana_time() }));
            object(&["uid", "baseline", "current"], json!({ "uid": s_uid(), "baseline": d(window.clone(), "the earlier window, e.g. before a deploy"), "current": d(window, "the window to compare with baseline, e.g. after a deploy"), "vars": s_grafana_vars(), "panel_ids": s_panel_ids(), "series_offset": { "type": "integer", "minimum": 0, "maximum": 10000, "description": "next_series_offset of the previous answer: the next 10 series of each panel" } }))
        },
        example: || json!({ "uid": "abc123", "baseline": { "from": "1699913600000", "to": "1699917200000" }, "current": { "from": "1700000000000", "to": "1700003600000" } }),
        timeout_secs: 150,
    },
    Spec {
        name: "grafana_alert_summary",
        cap: GRAFANA_READ,
        description: "Use to answer 'what is alerting now': the firing Grafana alerts folded by rule (instances counted), new (started within new_within_hours, default 24) vs ongoing, totals by severity (critical / warning / info / other), silenced ones listed apart, each with folder, dashboardUid / panelId (for grafana_dashboard_read), summary, error and one sentence. Grafana's own DatasourceError / DatasourceNoData groups are marked kind monitoring_broken: the monitoring is broken, not the service. 25 groups a page; pass next_cursor back as cursor.",
        schema: || object(&[], json!({ "new_within_hours": { "type": "integer", "minimum": 1, "maximum": 720, "description": "alerts that started within this many hours count as new (default 24)" }, "cursor": { "type": "string", "pattern": "^[0-9]{1,6}$", "description": "next_cursor of the previous page (first page when omitted)" } })),
        example: || json!({ "new_within_hours": 24 }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_find_panels",
        cap: GRAFANA_READ,
        description: "Find Grafana panels about something (a service, a metric word): the dashboards whose title has the term, and the panels whose title or query (expr, expression, query) mentions it, read from those dashboards first and then the others (50 dashboards at most), each with dashboard uid, panel id, why it matched and a link. dashboards_scanned / dashboards_failed say how many dashboards were read and could not be read, and searched says what was looked through (dashboards and panels scanned, fields matched, only_dashboard_names), so no panel found is not misread. Pass uid and panel_ids on to grafana_dashboard_read.",
        schema: || object(&["term"], json!({ "term": d(s_text(128), "a service name or metric word to look for in titles and queries"), "limit": { "type": "integer", "minimum": 1, "maximum": 20, "description": "panels to return at most (default 20)" } })),
        example: || json!({ "term": "pods" }),
        timeout_secs: 60,
    },
    Spec {
        name: "grafana_panels",
        cap: GRAFANA_READ,
        description: "The panel and variable catalog of one Grafana dashboard (uid from grafana_search), no query run: per panel id, title, type, data source uid / type and each target's refId, data source and expr / query (cut at 500 characters); the dashboard's variables with type, current (saved) value, query and options. 50 panels a page (limit up to 100); pass next_cursor back as cursor.",
        schema: || object(&["uid"], json!({ "uid": s_uid(), "cursor": { "type": "string", "pattern": "^[0-9]{1,6}$", "description": "next_cursor of the previous page (first page when omitted)" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "panels per page (default 50)" } })),
        example: || json!({ "uid": "abc123" }),
        timeout_secs: 30,
    },
    Spec {
        name: "grafana_annotations",
        cap: GRAFANA_READ,
        description: "Grafana annotations (deploy markers, incidents) over a window, of one dashboard and/or with all the given tags, newest first: id, time and timeEnd (ISO), dashboard uid, panel id, tags and text (cut at 500 characters). At most limit (default 100, up to 500). Read only (GET /api/annotations).",
        schema: || object(&["from", "to"], json!({
            "from": s_grafana_time(),
            "to": s_grafana_time(),
            "dashboard_uid": d(s_uid(), "only this dashboard's annotations (uid from grafana_search); every dashboard when omitted"),
            "tags": { "type": "array", "maxItems": 10, "items": d(s_text(100), "an annotation tag, e.g. deploy"), "description": "only annotations carrying all these tags" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "annotations to return at most (default 100)" },
        })),
        example: || json!({ "from": "now-24h", "to": "now", "tags": ["deploy"] }),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_projects",
        cap: SLS_READ,
        description: "List the Alibaba Cloud Log Service (SLS) projects of the account in Settings: name, description, region, status, and defaultProject (the owner's default, which a call without a project reads). Read only.",
        schema: || object(&[], json!({ "name": { "type": "string", "maxLength": 63, "description": "only names containing this text" }, "offset": { "type": "integer", "minimum": 0, "description": "items to skip, for paging (default 0)" }, "size": { "type": "integer", "minimum": 1, "maximum": 500, "description": "items per page (default 100)" } })),
        example: || json!({ "size": 50 }),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_regions",
        cap: SLS_READ,
        description: "Find which Alibaba Cloud regions the SLS AccessKey in Settings has projects in (tries every public SLS region at once): region, endpoint and project count, most first. Read only; the endpoint in Settings is not changed.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_logstores",
        cap: SLS_READ,
        description: "List the logstores of one SLS project (the default project in Settings when omitted), optionally filtered by name. Read only.",
        schema: || object(&[], json!({ "project": s_project(), "name": { "type": "string", "maxLength": 63, "description": "only names containing this text" }, "offset": { "type": "integer", "minimum": 0, "description": "items to skip, for paging (default 0)" }, "size": { "type": "integer", "minimum": 1, "maximum": 500, "description": "items per page (default 100)" } })),
        example: || json!({ "project": "demo-project" }),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_index",
        cap: SLS_READ,
        description: "Use before writing an SLS query: the indexed fields of one logstore (name, type text/long/double/json, alias, json sub-fields), whether full-text search is on, the query syntax in short (syntax) and six example queries built from this logstore's own field names (examples), preferring fields a sample of the last 15 minutes' logs shows values for (e.g. __tag__:_container_name_ when _container_name_ is always empty).",
        schema: || object(&["logstore"], json!({ "project": s_project(), "logstore": s_logstore(), "examples": { "type": "boolean", "description": "false: only the fields, without syntax and examples (default true)" } })),
        example: || json!({ "project": "demo-project", "logstore": "app-log" }),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_validate_query",
        cap: SLS_READ,
        description: "Check an SLS query before running it, under the same read-only rules the SLS tools run it with: ok, kind (search, or analytic when it has a | SELECT part) and the problems found. Calls nothing, so ok means only those rules passed (zh: 已通过只读规则检查，语法和字段尚未验证): an unknown column or a dangling WHERE fails only when run, and that error keeps SLS's line / column and request id.",
        schema: || object(&["query"], json!({ "query": { "type": "string", "maxLength": 16384, "description": "SLS query to check: a search, optionally with a | SELECT part" } })),
        example: || json!({ "query": "level: ERROR | select count(*) as n" }),
        timeout_secs: 10,
    },
    Spec {
        name: "sls_error_summary",
        cap: SLS_READ,
        description: "Use first when asked whether a service logs errors: over a time range (from / to: unix seconds, epoch ms or ISO 8601), how many logs match the error filter (default: the logstore's level / message fields: error, else full text), counted per group (group_by: an indexed field; default the pod field when indexed, else __source__) with first and last seen, plus the top 5 message patterns of the newest 100 matches, each with one sanitized sample. coverage: sql_complete (the counts) and sample_complete (the patterns' sample) each say whether SLS read everything; complete is both. Asked about a site and environment (e.g. CP QAT) without a logstore: give site and env instead, and it summarises the logstores the owner set there (sites_list's slsLogstores), in the owner's order, at most 3, each in its own region: { site, env, place, window (UTC and MYT), outcome (found | none: read in full, nothing matched, not an error | incomplete: SLS did not finish reading the logstores listed in incomplete, ask again or shorten the window | failed: failed logstores, each error prefixed with place · logstore), message, failed, complete, incomplete, logstores: [{ project, logstore, region, result | error }], skipped }; when every logstore fails the call fails with each reason. An unknown site or environment, or a place with no SLS logstores set, is NOT_FOUND listing what exists. counts_are says what the counts count: log lines, and requests only via an indexed request-id field (else 只能报告日志条数，受影响请求数未知). Read only (bounded SELECT ... GROUP BY ... LIMIT 20).",
        schema: || {
            let mut props = s_search(json!({ "filter": { "type": "string", "maxLength": 8192, "description": "SLS search (no | part); default built from the index" }, "group_by": { "type": "string", "minLength": 1, "maxLength": 256, "description": "indexed field to count per (default: the pod field when indexed, else __source__)" } }));
            props["properties"].as_object_mut().unwrap().remove("query");
            props["properties"].as_object_mut().unwrap().remove("topic");
            with_sls_place(&mut props);
            props
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600 }),
        timeout_secs: 60,
    },
    Spec {
        name: "sls_patterns",
        cap: SLS_READ,
        description: "The message patterns among the newest SLS logs a search matches (up to 2000 sampled, 100 a page): numbers, hex ids, uuids, IPs and quoted strings become placeholders, and the top signatures (top, up to 20; default 10) come back with count, first / last seen and one sanitized sample each, plus how many logs matched and were sampled.",
        schema: || {
            let mut props = s_search(json!({ "top": { "type": "integer", "minimum": 1, "maximum": 20, "description": "how many top patterns to return (default 10)" } }));
            props["properties"].as_object_mut().unwrap().remove("topic");
            props
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "level: ERROR", "top": 10 }),
        timeout_secs: 90,
    },
    Spec {
        name: "sls_compare",
        cap: SLS_READ,
        description: "Compare one SLS search over two time ranges (unix seconds, epoch ms or ISO 8601; e.g. before and after a deploy): the count and rate per minute of each, the delta (rate % null when the baseline is 0; delta.zh says it in words: 基线为零，无法计算百分比 with both counts, and a current count of 0 is never by itself proof of recovery), and the message patterns not seen in the baseline's sample (change not_seen_in_baseline_sample: absent from up to 500 sampled logs, not proof it never happened) or at least doubled in rate (increased), estimated from samples of up to 500 logs per range.",
        schema: || {
            let window = object(&["from", "to"], json!({ "from": s_sls_time("window start"), "to": s_sls_time("window end, after from") }));
            object(&["logstore", "baseline", "current"], json!({ "project": s_project(), "logstore": s_logstore(), "query": { "type": "string", "maxLength": 8192, "description": "SLS search syntax (* when omitted)" }, "baseline": d(window.clone(), "the earlier range, e.g. before a deploy"), "current": d(window, "the range to compare with baseline, e.g. after a deploy") }))
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "query": "level: ERROR", "baseline": { "from": 1_699_996_400, "to": 1_700_000_000 }, "current": { "from": 1_700_000_000, "to": 1_700_003_600 } }),
        timeout_secs: 90,
    },
    Spec {
        name: "sls_histogram",
        cap: SLS_READ,
        description: "How many SLS logs match a query over a time range (from / to: unix seconds, epoch ms or ISO 8601, any length): counts per time bucket, their total, and whether SLS read everything (complete; otherwise ask again). Counts are log lines, not requests: without a request-id field to dedupe by, say 只能报告日志条数，受影响请求数未知. A total of 0 for a query naming a `_name_` field (e.g. _container_name_) that is empty on this logstore carries emptyHint: the same search on the tag (__tag__:_name_), its count and query, and zh / en text to tell the owner. Asked about a site and environment (e.g. CP QAT) without a logstore: give site and env instead, and it reads the first SLS logstore the owner set there (sites_list's slsLogstores), in its own region, or the one named by logstore (and project) when it is set there; the answer's place says which (site, env, project, logstore, region, others: the place's other logstores). A logstore or project the place does not set is refused, naming what is set; to read it, give project and logstore without site and env. In IDaaS mode, a role that may read the logs but not the chart (GetLogStoreHistogram refused) still gets an answer: chartDenied is that refusal (the role, and in details.candidates the owner's other roles found able to read; only the owner switches), buckets is empty, and total is counted through GetLogs (null with complete false when that count could not be read).",
        schema: || {
            let mut schema = s_search(json!({ "by_level": { "type": "boolean", "description": "Also split each bucket by level: levels.buckets[i] = { bad, warn } (bad: ERROR / FATAL / PANIC / CRITICAL; warn: WARN / WARNING, not also an error), levels.by = level (a `level` field, preferred when it finds any) or words (the log text, full-text index; usually any case, so a lowercase error counts). Four more SLS histogram reads, at once. No levels in the answer: the level could not be told (no full-text index and no level field, or an analytic query)." } }));
            with_sls_place(&mut schema);
            schema
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "level: ERROR" }),
        timeout_secs: 60,
    },
    Spec {
        name: "sls_logs",
        cap: SLS_READ,
        description: "Read SLS logs matching a query over a time range: up to 100 per page (line, offset), newest first when reverse. Each log has time, source, topic, tags, fields (ANSI colours removed) and packId/packMeta for sls_context; a log with them also carries openInPenguin (Penguin at that log, placed in this search; to mark its key fields, call penguin_open with log + mark). Logs carry appLogs and unpacked as sls_find says. A full page answers nextCursor: pass it back alone as cursor for the next page of the same search (same project, logstore, query, fixed window and order), so pages never drift. An empty first page for a query naming a `_name_` field that is empty on this logstore carries emptyHint (as sls_histogram). Asked about a site and environment (e.g. CP QAT) without a logstore: give site and env instead, and it reads the first SLS logstore the owner set there (sites_list's slsLogstores), in its own region, or the one named by logstore (and project) when it is set there; the answer's place says which (site, env, project, logstore, region, others: the place's other logstores). A logstore or project the place does not set is refused, naming what is set; to read it, give project and logstore without site and env. With at: the page of line logs holding that log in this search, and located: {found: true, offset (0-based, in the search), page (1-based), row (0-based)}, or {found: false, why} with page 1; why: gone (no longer in SLS), not_in_search (query or window leaves it out), not_found (SLS could not say which), outside_window, analytic, too_many (more than read logs share its minute), too_deep (before logs come first), incomplete (ask again shortly) or timeout.",
        schema: || {
            let mut schema = s_search(json!({ "line": { "type": "integer", "minimum": 1, "maximum": 100, "description": "logs per page (default 100)" }, "offset": { "type": "integer", "minimum": 0, "description": "logs to skip, for paging (default 0)" }, "reverse": { "type": "boolean", "description": "true: newest first (default false: oldest first)" }, "cursor": { "type": "string", "maxLength": 12288, "description": "nextCursor of the previous page: the whole search to read on (logstore, from and to are then not needed; any other argument given must match it)" } }));
            with_sls_place(&mut schema);
            // A cursor carries the search: logstore, from and to are checked when it is absent.
            schema["required"] = json!([]);
            schema["properties"]["at"] = json!({ "type": "object", "required": ["time", "pack_id", "pack_meta"], "additionalProperties": false,
                "description": "A log to find, from sls_logs / sls_find. Not with offset or cursor; give its logstore",
                "properties": {
                    "time": { "type": "integer", "minimum": 0, "description": "unix seconds" },
                    "pack_id": { "type": "string", "maxLength": 512, "description": "its packId" },
                    "pack_meta": { "type": "string", "maxLength": 512, "description": "its packMeta" } } });
            schema
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "level: ERROR", "line": 20, "reverse": true }),
        timeout_secs: 60,
    },
    Spec {
        name: "sls_find",
        cap: SLS_READ,
        description: "Use first to look up one request or trace id in SLS: the logs carrying it over a time range (from / to: unix seconds, epoch ms or ISO 8601), newest first (limit, default 20, up to 100). It searches the id fields this logstore really indexes (fields when given, else any of requestId, request_id, traceId, trace_id, x-penguin-id, reqId / reqid, spanId found in sls_index), or full text when it indexes none. When those id fields find nothing and the logstore has full text, it searches the quoted id in full text in the same window: fallback: \"full_text\", field_query (what was tried first), query (the full-text search). The answer's top-level openInPenguin opens the newest log found (over every logstore read): pass it on as is. Nothing found: it opens the search itself (logs can reach SLS late: open it later, or call sls_find again with the same arguments; nothing is sent again). Each log has packId/packMeta for sls_context, and openInPenguin (Penguin at that log, placed among this id's logs; penguin_open with log + mark marks its key fields). A log whose field holds a pm2 batch (several application-log JSON lines in one SLS log, e.g. `HH:mm:ss N|app | {\"message\":\"<lines>\"}`) also carries appLogs, one per line: { field, line, timeMyt, level (as written), levelName (30 INFO, 40 WARN, 50 ERROR; 35 stays 35), traceId, spanId, text (msg, message or context), fields (the line's object) }; the fields stay as they were. appLogsLeftOut: N says they did not fit the answer's size (the fields still hold every line). `unpacked` holds fields whose strings were JSON or Node `util.inspect` text, read as JSON: { from (json or inspect), label (the text before it, when any), value }; values Node did not print (`[Object]`, `[Array]`, `... N more items`, `[Circular *1]`, `Symbol(x)`, `<Buffer …>`, dates) appear as that text; `undefined` is null; NaN/Infinity/bigint are strings; the fields keep the original text, and unpackedLeftOut: true says it did not fit. Also searched_fields and query say what was searched. Asked to find an id in a site and environment (e.g. CP QAT) without a logstore: give site and env instead, and it searches the logstores the owner set there (sites_list's slsLogstores), in the owner's order, at most 3, each in its own region: { site, env, place, window (UTC and MYT), outcome (found | none: read in full, nothing matched, not an error | incomplete: SLS did not finish reading the logstores listed in incomplete, ask again or shorten the window | failed: failed logstores, each error prefixed with place · logstore), message, failed, complete, incomplete, logstores: [{ project, logstore, region, result | error }], skipped }; when every logstore fails the call fails with each reason. An unknown site or environment, or a place with no SLS logstores set, is NOT_FOUND listing what exists.",
        schema: || {
            let mut schema = object(&["id", "from", "to"], json!({
            "project": s_project(),
            "logstore": s_logstore(),
            "id": { "type": "string", "pattern": "^[A-Za-z0-9_.:/+=@-]{1,256}$", "description": "the request / trace id to look up exactly (e.g. an x-penguin-id call_method returned)" },
            "from": s_sls_time("window start"),
            "to": s_sls_time("window end, after from"),
            "fields": { "type": "array", "maxItems": 10, "items": { "type": "string", "minLength": 1, "maxLength": 256, "description": "an indexed field name, from sls_index" }, "description": "only these indexed fields (default: the usual id field names this logstore indexes)" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "logs to return at most (default 20)" },
            }));
            with_sls_place(&mut schema);
            schema
        },
        example: || json!({ "project": "demo-project", "logstore": "app-log", "id": "9f1c2e7a-req-42", "from": 1_700_000_000, "to": 1_700_003_600 }),
        timeout_secs: 60,
    },
    Spec {
        name: "sls_field_values",
        cap: SLS_READ,
        description: "The 10 most frequent values of one field (with counts) among the SLS logs a search matches over a time range. The query is a search only (no | part).",
        schema: || s_search(json!({ "field": { "type": "string", "minLength": 1, "maxLength": 256, "description": "indexed field whose top values to count, from sls_index" } })),
        example: || json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "*", "field": "level" }),
        timeout_secs: 60,
    },
    Spec {
        name: "sls_context",
        cap: SLS_READ,
        description: "The SLS logs written just before (back_lines) and after (forward_lines, each up to 100) one log, by the packId and packMeta sls_logs gives it. index: negative before, 0 the log itself, positive after. A log whose field holds a pm2 batch (several application-log JSON lines in one SLS log, e.g. `HH:mm:ss N|app | {\"message\":\"<lines>\"}`) also carries appLogs, one per line: { field, line, timeMyt, level (as written), levelName (30 INFO, 40 WARN, 50 ERROR; 35 stays 35), traceId, spanId, text (msg, message or context), fields (the line's object) }; the fields stay as they were. appLogsLeftOut: N says they did not fit the answer's size (the fields still hold every line). `unpacked` holds fields whose strings were JSON or Node `util.inspect` text, read as JSON: { from (json or inspect), label (the text before it, when any), value }; values Node did not print (`[Object]`, `[Array]`, `... N more items`, `[Circular *1]`, `Symbol(x)`, `<Buffer …>`, dates) appear as that text; `undefined` is null; NaN/Infinity/bigint are strings; the fields keep the original text, and unpackedLeftOut: true says it did not fit.",
        // pack_id / pack_meta, or packId / packMeta as sls_logs spells them: one of each is required (checked when run).
        schema: || object(&["logstore"], json!({
            "project": s_project(),
            "logstore": s_logstore(),
            "pack_id": d(s_text(512), "the log's packId, from sls_logs (packId works too)"),
            "pack_meta": d(s_text(512), "the log's packMeta, from sls_logs (packMeta works too)"),
            "packId": d(s_text(512), "same as pack_id"),
            "packMeta": d(s_text(512), "same as pack_meta"),
            "back_lines": { "type": "integer", "minimum": 0, "maximum": 100, "description": "logs before it to return (default 10)" },
            "forward_lines": { "type": "integer", "minimum": 0, "maximum": 100, "description": "logs after it to return (default 10)" },
        })),
        example: || json!({ "project": "demo-project", "logstore": "app-log", "pack_id": "8F3B6A2C1D0E4F57-1", "pack_meta": "0|MTU1NTg4MjE5MzY4ODA0NjM2Mg==|2|1", "back_lines": 10, "forward_lines": 10 }),
        timeout_secs: 30,
    },
    Spec {
        name: "sls_pod_logs",
        cap: SLS_READ,
        description: "Where one Argo CD pod's logs are in SLS (the 「看日志（SLS）」 button of a pod): the place's first SLS logstore (sites_list's slsLogstores), the first field that really has this pod's logs in the window (pod fields such as __tag__:_pod_name_ first, then the service's container field, then the pod name as words; `field` and `query` say which, `hits` how many; null when SLS could not count in time — that field is kept), the window (from the pod's start, at most an hour back; a pod already gone: its life plus 5 minutes) and a penguin://open link that opens Ops › 日志 there. Only reads the index and counts. state no_logstore: the place has no logstore yet (zh says where to set one).",
        schema: || object(&["site", "env", "pod"], with_place(json!({ "pod": d(s_text(253), D_POD), "service": d(s_text(253), "the pod's workload (Deployment / Rollout name, from argocd_app's tree)"), "started_at": d(s_text(64), "when the pod started (RFC 3339, argocd_pod's startedAt)"), "gone": { "type": "boolean", "description": "the pod is no longer in the cluster" }, "last_seen": d(s_text(64), "when a gone pod was last seen (RFC 3339)") }))),
        example: || json!({ "site": "CP", "env": "QAT", "pod": "payment-gateway-86659d564-jsrx5", "service": "payment-gateway", "started_at": "2026-11-25T10:59:00Z", "gone": true, "last_seen": "2026-11-25T11:30:00Z" }),
        timeout_secs: 30,
    },
    Spec {
        name: "ops_investigate",
        cap: OPS_INVESTIGATE,
        description: "Use first when asked why a service misbehaved in a time window (unix seconds, epoch ms or ISO 8601): one bounded evidence bundle from the read tools, each called (and permission-checked and audited) on its own. Name any of the sources, together or alone, on any configured site and environment: grafana (grafana_dashboard_read of grafana_uid: its panels worth a look first), sls (sls_error_summary: without site and env, of the logstore named; with site and env, of the SLS logstores the owner set for that place, sites_list's slsLogstores: sls {} for them all, at most 3, or one of them by logstore; each item marked with its project/logstore), argocd (argo_app on site and env: deployments and unhealthy pods' events within the window) and jenkins (jenkins_job's builds within the window). The bundle has a section per source named, with its environment when it was read at a site and env; each section is ok (items, at most 10, truncated, links) or error (why). Read only; at most 60 s and 2 MB.",
        schema: || {
            object(&["service", "from", "to"], json!({
                "service": { "type": "string", "minLength": 1, "maxLength": 128, "description": "the service being investigated (a label for the bundle)" },
                "site": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$", "description": "the site of argo_app and sls, as sites_list names it (with env)" },
                "env": { "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$", "description": "the environment of argo_app and sls, as sites_list names it (with site)" },
                "from": s_sls_time("window start"),
                "to": s_sls_time("window end, after from (any length)"),
                "grafana_uid": { "type": "string", "pattern": "^[A-Za-z0-9._-]{1,128}$", "description": "the Grafana dashboard uid to read (grafana_search finds it)" },
                "grafana_vars": { "type": "object", "maxProperties": 20, "additionalProperties": { "type": ["string", "array"] }, "description": "dashboard variables that narrow it to the service, e.g. {\"container\": \"auth-apiserver\"} (grafana_dashboard finds the names). Without them the grafana section is the whole dashboard and says so (narrowed_to_service false)" },
                "sls": { "type": "object", "additionalProperties": false, "description": "without site and env: the SLS logstore whose errors to summarise (logstore required). With site and env: the SLS logstores the owner set for that place — {} for them all (at most 3), or one of them by logstore", "properties": { "project": s_project(), "logstore": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,61}[a-z0-9]$", "description": "SLS logstore, as sls_logstores (without site and env) or sites_list's slsLogstores (with them) list it" }, "filter": { "type": "string", "maxLength": 1000, "description": "the error summary's whole filter, narrowed to the service: it replaces the built-in error condition, so it must keep one, e.g. level: error and __tag__:_container_name_: auth-apiserver (sls_index shows which fields have values); one without the word error is refused. Without it the sls section is the whole logstore and says so (narrowed_to_service false)" } } },
                "argo_app": { "type": "string", "minLength": 1, "maxLength": 253, "description": "the Argo CD application on site/env" },
                "jenkins_job": { "type": "string", "minLength": 1, "maxLength": 1024, "description": "the Jenkins job's full name (folders joined by /)" },
            }))
        },
        example: || json!({ "service": "fpms-nt", "from": 1_700_000_000, "to": 1_700_003_600, "grafana_uid": "abc123", "sls": { "project": "demo-project", "logstore": "app-log" } }),
        timeout_secs: 90,
    },
];

pub fn spec(name: &str) -> Option<&'static Spec> {
    TOOLS.iter().find(|s| s.name == name)
}

// --- running (the UI and the AI both come here) -----------------------------------------------------

/// The word kept for an address after a call; `None` when the call says nothing about the address.
/// `record_word` for an address of `kind`: Argo CD answers 403 only after a login that worked (a right missing for
/// that one app), so it says nothing about the address (UAT 1.16.0: it stuck as credentials_rejected).
pub(crate) fn record_word_for(kind: Endpoint, result: &Result<Value, BridgeError>) -> Option<&'static str> {
    match result {
        Err(e) if kind == Endpoint::ArgoCd && e.code == "FORBIDDEN" => None,
        _ => record_word(result),
    }
}

fn record_word(result: &Result<Value, BridgeError>) -> Option<&'static str> {
    match result {
        Ok(_) => Some("ok"),
        Err(e) => match e.code.as_str() {
            "INVALID_ARGS" | "NOT_CONFIGURED" | "NO_CREDENTIALS" | "KEYCHAIN" | "INTERNAL" => None,
            // The server answered: it is there and the credential works.
            "NOT_FOUND" | "CONFLICT" => Some("ok"),
            _ => Some(super::http::status_word(&Err(e))),
        },
    }
}

pub(crate) async fn recorded<F>(places: &dyn Places, site: &str, env: &str, kind: Endpoint, run: F) -> Result<Value, BridgeError>
where
    F: std::future::Future<Output = Result<Value, BridgeError>>,
{
    let url = places.address(site, env, kind);
    let result = run.await;
    if let (Some(word), Some(url)) = (record_word_for(kind, &result), url) {
        places.record(site, env, kind, &url, word);
    }
    result
}

/// One SLS time as unix seconds: a number below 1e11 is seconds (SLS's own unit, as it is); epoch milliseconds and
/// ISO 8601 with a zone are converted, and what was converted is given back to be said.
fn sls_second(value: &Value) -> Result<(i64, Option<String>), BridgeError> {
    let text = match value {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.trim().to_owned(),
        _ => return Err(BridgeError::invalid("from and to are unix seconds, epoch milliseconds or ISO 8601 with a zone")),
    };
    let ms = grafana::insight::time_ms(&text, grafana::insight::now_ms())
        .map_err(|_| BridgeError::invalid(format!("{text:?} is not a time: use unix seconds, epoch milliseconds or ISO 8601 with a zone (e.g. 2026-11-28T21:45:00+08:00)")))?;
    let said = match text.parse::<i64>() {
        Ok(n) if n < 100_000_000_000 => None,
        Ok(_) => Some(format!("{text} read as epoch milliseconds")),
        Err(_) => Some(format!("{text} read as ISO 8601")),
    };
    Ok((ms.div_euclid(1000), said))
}

/// `from` / `to` of `at` (an SLS call's arguments, or sls_compare's baseline / current) made unix seconds; what was
/// converted, as one note.
pub(crate) fn sls_seconds(at: Option<&mut Value>) -> Result<Option<String>, BridgeError> {
    let Some(map) = at.and_then(Value::as_object_mut) else { return Ok(None) };
    let mut said = Vec::new();
    for key in ["from", "to"] {
        if let Some(value) = map.get(key) {
            let (seconds, note) = sls_second(value)?;
            said.extend(note);
            map.insert(key.into(), json!(seconds));
        }
    }
    Ok((!said.is_empty()).then(|| format!("{}: SLS takes unix seconds; the window is what was queried", said.join(", "))))
}

/// Runs one operation by name. The UI's commands call this directly; AI tools only after `authorize`.
/// For the page and the AI alike. An SLS call's from / to may be seconds, milliseconds or ISO 8601
/// (made seconds here), and its answer gives the window read in UTC and MYT (`window`; sls_compare: one per range).
/// One Jenkins job (the `jenkins_builds` tool). `for_form`: Penguin's own build form, which needs the hidden values
/// it sends; every other caller may be an AI and gets them left out.
pub async fn jenkins_builds(args: Value, places: &dyn Places, for_form: bool) -> Result<Value, BridgeError> {
    let asked = args.clone();
    let a: JenkinsBuildsArgs = parse(args)?;
    let t = places.jenkins()?;
    if a.rerun_of.is_some() && a.choice_values.is_some() {
        return Err(BridgeError::invalid("rerun_of reads the lists with that build's values; leave out choice_values"));
    }
    let values = a.choice_values.unwrap_or_default();
    jenkins::check_parameters(&values)?;
    // A rerun's preview: the job with its Active Choices read at that build's values, and what would be sent.
    let (mut detail, mut rerun) = match a.rerun_of {
        Some(from) => {
            let (detail, plan) = jenkins::rerun::plan(&t, &a.job, from, &Map::new(), a.limit).await?;
            (detail, Some(plan))
        }
        None => (jenkins::builds(&t, &a.job, a.limit, a.page_choices.unwrap_or(false), &values).await?, None),
    };
    jenkins::rerun::label(places, t.base.as_str(), &a.job, &mut detail.builds);
    // Every caller of `run` may be an AI (MCP, agent tasks): hidden and password values stay out.
    // Penguin's own form reads the job through `jenkins_builds_for_form`.
    if !for_form {
        jenkins::for_ai(&t, &a.job, &mut detail).await;
        if let Some(plan) = rerun.as_mut() {
            plan.mask();
        }
    }
    let unread: Vec<String> = detail.parameters.iter().filter(|p| p.control == "unknown" && p.choices_why.is_none()).map(|p| p.name.clone()).collect();
    let mut out = to_value(detail)?;
    if let Some(plan) = rerun {
        out["rerun"] = to_value(plan)?;
    }
    // Active Choices lists come only from the build page: said once, with the call that reads them.
    if !for_form && a.page_choices != Some(true) && a.rerun_of.is_none() && !unread.is_empty() {
        let mut retry = asked;
        retry["page_choices"] = json!(true);
        out["needsPageChoices"] = json!({
            "candidates": unread,
            "fix": "These Active Choices parameters have no choices or default until the build page is read: call jenkins_builds again with page_choices: true (retry).",
            "retry": retry,
        });
    }
    let wanted = a.deploy_of.unwrap_or_default();
    if wanted.len() > 5 {
        return Err(BridgeError::invalid("deploy_of names at most 5 builds"));
    }
    // What each named build deployed, from its console (the list has only its inputs).
    let mut deploys = serde_json::Map::new();
    let mut targets: Vec<(u64, Vec<jenkins::stages::Target>)> = Vec::new();
    for build in wanted {
        let value = match jenkins::origin::read_deploy(&t, &a.job, build).await {
            Ok((mut d, cut)) => {
                d.timing = Some(jenkins::timing(&t, &a.job, build).await);
                targets.push((build, d.targets.clone()));
                json!({ "deploy": d, "console_cut": cut })
            }
            Err(e) => {
                // Its console could not be read: it is named among the builds that cannot be judged.
                targets.push((build, Vec::new()));
                json!({ "error": e.message_en, "zh": format!("控制台未取得：{}", e.message_zh) })
            }
        };
        deploys.insert(build.to_string(), value);
    }
    if !deploys.is_empty() {
        out["deploys"] = Value::Object(deploys);
    }
    if targets.len() > 1 {
        let pairs: Vec<(u64, &[jenkins::stages::Target])> = targets.iter().map(|(n, t)| (*n, t.as_slice())).collect();
        out["overwrites"] = jenkins::stages::overlaps(&pairs);
    }
    Ok(out)
}

pub async fn run(name: &str, mut args: Value, places: &dyn Places) -> Result<Value, BridgeError> {
    if !name.starts_with("sls_") {
        // An Argo CD write (UI or AI) tells an open Argo page to read that app again; a Jenkins build, that job's page.
        let changed = super::argo_notice::changed(name, &args);
        let built = jenkins::notice::changed(name, &args);
        let out = run_one(name, args, places).await;
        if let (Ok(_), Some(app)) = (&out, changed) {
            super::argo_notice::emit(app);
        }
        if let (Ok(answer), Some(job)) = (&out, built) {
            jenkins::notice::emit(&job, answer);
        }
        return out;
    }
    let mut notes = Vec::new();
    for key in ["", "baseline", "current"] {
        let at = if key.is_empty() { Some(&mut args) } else { args.get_mut(key) };
        notes.push((key, sls_seconds(at)?));
    }
    // A cursor's own window counts as given.
    let args = if name == "sls_logs" { from_cursor(args)? } else { args };
    let span = |at: Option<&Value>| at.and_then(|v| Some((v.get("from")?.as_i64()?, v.get("to")?.as_i64()?)));
    let windows: Vec<(&str, Value)> = notes.into_iter().filter_map(|(key, note)| Some((key, sls_window(span(if key.is_empty() { Some(&args) } else { args.get(key) })?, note)))).collect();
    let mut out = run_one(name, args, places).await?;
    if let Some(map) = out.as_object_mut() {
        match windows.as_slice() {
            [("", window)] => {
                map.entry("window").or_insert_with(|| window.clone());
            }
            [] => {}
            more => {
                map.insert("window".into(), Value::Object(more.iter().map(|(k, w)| ((*k).to_owned(), w.clone())).collect()));
            }
        }
    }
    Ok(out)
}

/// `operation`, boxed where it is made: held inline, its future (the largest tool's) was copied into every frame of an
/// AI call above it, and ops_investigate's nested calls overflowed a 2 MiB thread stack in a debug build.
fn run_one<'a>(name: &'a str, args: Value, places: &'a dyn Places) -> futures::future::BoxFuture<'a, Result<Value, BridgeError>> {
    Box::pin(operation(name, args, places))
}

async fn operation(name: &str, args: Value, places: &dyn Places) -> Result<Value, BridgeError> {
    // A Vault or Argo CD call that does not go direct at its place (PLAN D7): through the platform, or why neither.
    if let Some(answer) = super::platform::route::try_run(name, &args, places).await {
        return answer;
    }
    match name {
        "vault_mounts" => {
            let a: PlaceArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async { to_value(vault::mounts(&places.vault(&site, &env)?).await?) }).await
        }
        "vault_list" => {
            let a: VaultListArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async {
                to_value(vault::list(&places.vault(&site, &env)?, mount_of(&a.mount)?, a.path.as_deref().unwrap_or("")).await?)
            })
            .await
        }
        "vault_read" => {
            let a: VaultReadArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async { to_value(vault::read(&places.vault(&site, &env)?, mount_of(&a.mount)?, &a.path, a.version).await?) }).await
        }
        "vault_read_values" => {
            let a = values_args(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            let secret = recorded(places, &site, &env, Endpoint::Vault, async { to_value(vault::read(&places.vault(&site, &env)?, mount_of(&a.mount)?, &a.path, a.version).await?) }).await?;
            // After `recorded`: an answer too large for an AI says nothing about the address.
            picked_values(&secret, &a.keys)
        }
        "vault_versions" => {
            let a: VaultVersionsArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async { to_value(vault::versions(&places.vault(&site, &env)?, mount_of(&a.mount)?, &a.path).await?) }).await
        }
        "vault_write" => {
            let a: VaultWriteArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async {
                let version = vault::write(&places.vault(&site, &env)?, mount_of(&a.mount)?, &a.path, &a.data, a.cas).await?;
                Ok(json!({ "version": version }))
            })
            .await
        }
        "vault_patch" => {
            // Plan and apply with no dialog in between: the owner's own call (the AI's goes through `patch_by_ai`).
            let a: vault::patch::PatchArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async {
                let t = places.vault(&site, &env)?;
                let plan = vault::patch::plan(&t, a).await?;
                vault::patch::apply(&t, &plan).await
            })
            .await
        }
        "vault_delete" | "vault_undelete" | "vault_destroy" => {
            let a: VaultVersionsArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::Vault, async {
                let t = places.vault(&site, &env)?;
                let mount = mount_of(&a.mount)?;
                match name {
                    "vault_delete" => vault::delete(&t, mount, &a.path, &a.versions).await?,
                    "vault_undelete" => vault::undelete(&t, mount, &a.path, &a.versions).await?,
                    _ => vault::destroy(&t, mount, &a.path, &a.versions).await?,
                }
                Ok(json!({ "done": true }))
            })
            .await
        }
        "vault_compare_keys" => {
            let a: VaultCompareArgs = parse(args)?;
            let (ls, le) = check_place(&a.left.site, &a.left.env)?;
            let (rs, re) = check_place(&a.right.site, &a.right.env)?;
            let (left, right) = (places.vault(&ls, &le)?, places.vault(&rs, &re)?);
            let (lm, rm) = (mount_of(&a.mount)?, mount_of(a.right_mount.as_deref().unwrap_or(&a.mount))?);
            to_value(vault::compare_keys((&left, lm, &a.path), (&right, rm, a.right_path.as_deref().unwrap_or(&a.path))).await?)
        }
        "argocd_list_apps" => {
            let a: PlaceArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async { to_value(argocd::list_apps(&places.argocd(&site, &env)?).await?) }).await
        }
        "argocd_diff" => {
            let a: ArgoDiffArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                let (all, resources) = argocd::diff_with_resources(&places.argocd(&site, &env)?, &a.app).await?;
                let listed = all.iter().filter(|d| a.resource.as_deref().is_none_or(|r| d.name == r)).count();
                let page = argocd::diff_page(all, a.offset.unwrap_or(0), a.resource.as_deref());
                // The Argo CD page asks without offset or resource and reads a list: only a narrowed empty page explains itself here.
                if page.is_empty() && (a.offset.is_some() || a.resource.is_some()) {
                    Ok(argocd::diff_empty(&resources, listed, a.offset.unwrap_or(0), a.resource.as_deref()))
                } else {
                    to_value(page)
                }
            })
            .await
        }
        "argocd_app" | "argocd_history" => {
            let a: ArgoAppArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                let t = places.argocd(&site, &env)?;
                match name {
                    "argocd_app" => to_value(argocd::app(&t, &a.app).await?),
                    _ => to_value(argocd::history(&t, &a.app).await?),
                }
            })
            .await
        }
        "argocd_pod" => {
            let a: ArgoPodArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async { to_value(argocd::pod(&places.argocd(&site, &env)?, &a.app, &a.pod, &a.namespace).await?) }).await
        }
        "argocd_workload" => {
            let a: ArgoWorkloadArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            let (group, version) = argocd::workload::api_of(&a.kind);
            recorded(places, &site, &env, Endpoint::ArgoCd, async { argocd::workload_state(&places.argocd(&site, &env)?, &a.app, &a.kind, group, version, &a.resource, &a.namespace).await }).await
        }
        "argocd_events" => {
            let a: ArgoEventsArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                to_value(argocd::events(&places.argocd(&site, &env)?, &a.app, &a.resource, &a.namespace, a.kind.as_deref(), a.uid.as_deref()).await?)
            })
            .await
        }
        "argocd_logs" => {
            let a: ArgoLogsArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                let t = places.argocd(&site, &env)?;
                let lines = argocd::logs(&t, &a.app, &a.pod, a.namespace.as_deref(), a.container.as_deref(), a.tail_lines.unwrap_or(500)).await?;
                to_value(argocd::newest_within(lines, a.before.as_deref(), argocd::LOG_BYTES)?)
            })
            .await
        }
        // The owner's screen only (no TOOLS entry: a manifest can hold secret values).
        "argocd_manifest" | "argocd_links" => {
            let a: ArgoManifestArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                let t = places.argocd(&site, &env)?;
                match name {
                    "argocd_manifest" => argocd::manifest(&t, &a.app, &a.kind, &a.group, &a.version, &a.resource, &a.namespace).await,
                    _ => to_value(argocd::links(&t, &a.app, &a.kind, &a.group, &a.version, &a.resource, &a.namespace).await?),
                }
            })
            .await
        }
        "argocd_sync" => {
            let a: ArgoSyncArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async { to_value(argocd::sync(&places.argocd(&site, &env)?, &a.app, a.revision.as_deref()).await?) }).await
        }
        "argocd_sync_resource" => {
            let a: ArgoResourceArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                to_value(argocd::sync_resource(&places.argocd(&site, &env)?, &a.app, &a.group, &a.kind, &a.resource, &a.namespace).await?)
            })
            .await
        }
        "argocd_restart" => {
            let a: ArgoResourceArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                argocd::restart(&places.argocd(&site, &env)?, &a.app, &a.group, &a.kind, a.version.as_deref().unwrap_or("v1"), &a.resource, &a.namespace).await?;
                Ok(json!({ "done": true }))
            })
            .await
        }
        "argocd_restart_pod" => {
            let a: ArgoPodArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async {
                argocd::restart_pod(&places.argocd(&site, &env)?, &a.app, &a.pod, &a.namespace).await?;
                Ok(json!({ "done": true }))
            })
            .await
        }
        "argocd_rollback" => {
            let a: ArgoRollbackArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            recorded(places, &site, &env, Endpoint::ArgoCd, async { to_value(argocd::rollback(&places.argocd(&site, &env)?, &a.app, a.id).await?) }).await
        }
        "jenkins_list_jobs" => {
            let a: JenkinsJobsArgs = parse(args)?;
            to_value(jenkins::list_jobs(&places.jenkins()?, a.folder.as_deref().unwrap_or(""), a.depth.unwrap_or(1)).await?)
        }
        "jenkins_image_origin" => {
            let a: ImageOriginArgs = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            super::pod_origin::run(places, &site, &env, &a.images).await
        }
        "jenkins_builds" => jenkins_builds(args, places, false).await,
        "jenkins_console" => {
            let a: JenkinsConsoleArgs = parse(args)?;
            let t = places.jenkins()?;
            if a.follow == Some(true) {
                return follow_console(t, a.job, a.build, a.start.unwrap_or(0)).await;
            }
            let max = a.max_bytes.unwrap_or(UI_CONSOLE_BYTES).min(UI_CONSOLE_BYTES);
            to_value(jenkins::console(&t, &a.job, a.build, a.start.unwrap_or(0), max).await?)
        }
        "jenkins_queue" => {
            let _: NoArgs = parse(args)?;
            to_value(jenkins::queue(&places.jenkins()?).await?)
        }
        "jenkins_trigger" => {
            let a: JenkinsTriggerArgs = parse(args)?;
            if let Some(from) = a.from_build {
                // A rerun (the page's 「用同样参数再跑」 and an AI alike): a key used already answers its receipt without
                // reading the build again; else checked, then started as it was planned.
                if let Some(receipt) = rerun_receipt(&a, places)? {
                    return Ok(receipt);
                }
                let t = places.jenkins()?;
                let (_, plan) = jenkins::rerun::plan(&t, &a.job, from, &a.parameters, Some(1)).await?;
                // The page's popup: a value Jenkins fills in is worked out again here and goes only as the popup
                // showed it; otherwise nothing starts and the popup checks again.
                if !plan.blocked && a.shown.as_ref().is_some_and(|shown| !plan.sends_as_shown(shown)) {
                    return Err(jenkins::rerun::not_as_shown());
                }
                return jenkins::rerun::start(places, &t, &a.job, &plan, &a.parameters, a.idempotency_key.as_deref()).await;
            }
            let start = async { to_value(jenkins::trigger(&places.jenkins()?, &a.job, &a.parameters).await?) };
            match a.idempotency_key.as_deref() {
                Some(key) => jenkins::ledger::trigger_once(places, key, &a.job, &a.parameters, None, start).await,
                None => start.await,
            }
        }
        "jenkins_abort" => {
            let a: JenkinsBuildArgs = parse(args)?;
            jenkins::abort(&places.jenkins()?, &a.job, a.build).await?;
            Ok(json!({ "done": true }))
        }
        "grafana_health" => {
            let _: NoArgs = parse(args)?;
            to_value(grafana::health(&places.grafana()?).await?)
        }
        "grafana_alerts" => {
            let _: NoArgs = parse(args)?;
            to_value(grafana::alerts(&places.grafana()?).await?)
        }
        "grafana_search" => {
            let a: GrafanaSearchArgs = parse(args)?;
            to_value(grafana::search(&places.grafana()?, a.query.as_deref(), a.limit).await?)
        }
        "grafana_dashboard" => {
            let a: GrafanaDashboardArgs = parse(args)?;
            grafana::check_uid("uid", &a.uid)?;
            grafana::dashboard(&places.grafana()?, &a.uid).await
        }
        "grafana_datasources" => {
            let _: NoArgs = parse(args)?;
            to_value(grafana::datasources(&places.grafana()?).await?)
        }
        "grafana_coverage" => {
            let a: GrafanaCoverageArgs = parse(args)?;
            grafana::coverage::run(places, &a).await
        }
        "grafana_label_values" => {
            let a: GrafanaLabelValuesArgs = parse(args)?;
            // Checked before the address and credential are read.
            grafana::label_params(&a.datasource_uid, &a.label, &a.matches, a.start, a.end)?;
            to_value(grafana::label_values(&places.grafana()?, &a.datasource_uid, &a.label, &a.matches, a.start, a.end).await?)
        }
        "grafana_pod_termination" => {
            let a: GrafanaPodTerminationArgs = parse(args)?;
            grafana::check_uid("datasource_uid", &a.datasource_uid)?;
            let t = places.grafana()?;
            let sources = grafana::datasources(&t).await?;
            grafana::termination::last_termination(&t, &sources, &a.datasource_uid, &a.namespace, &a.pod).await
        }
        "grafana_query" => {
            let a: GrafanaQueryArgs = parse(args)?;
            grafana::query(&places.grafana()?, &a.from, &a.to, &a.queries).await
        }
        "grafana_dashboard_read" => {
            let a: GrafanaReadArgs = parse(args)?;
            grafana::check_uid("uid", &a.uid)?;
            // Every environment name Settings knows, to spot a panel fixed on another one (none readable: none flagged).
            let envs: Vec<String> = places.db().ok().map(|c| crate::sites::list_sites(&c)).unwrap_or_default().into_iter().flat_map(|s| s.environments.into_iter().map(|e| e.env)).collect();
            let known = places.db().ok().map(|c| grafana::coverage::places(&c)).unwrap_or_default();
            let read = grafana::insight::ReadArgs { uid: &a.uid, from: a.from.as_deref(), to: a.to.as_deref(), vars: a.vars.as_ref(), panel_ids: a.panel_ids.as_deref(), env: a.env.as_deref(), other_envs: &envs, site: a.site.as_deref(), places: &known, limit: None };
            grafana::insight::window(read.from, read.to)?;
            grafana::insight::dashboard_read(&places.grafana()?, &read).await
        }
        "grafana_compare" => {
            let a: GrafanaCompareArgs = parse(args)?;
            grafana::check_uid("uid", &a.uid)?;
            let compare = grafana::insight::CompareArgs {
                uid: &a.uid,
                baseline: (&a.baseline.from, &a.baseline.to),
                current: (&a.current.from, &a.current.to),
                vars: a.vars.as_ref(),
                panel_ids: a.panel_ids.as_deref(),
                series_offset: a.series_offset.unwrap_or(0) as usize,
            };
            grafana::insight::window(Some(compare.baseline.0), Some(compare.baseline.1))?;
            grafana::insight::window(Some(compare.current.0), Some(compare.current.1))?;
            grafana::insight::compare(&places.grafana()?, &compare).await
        }
        "grafana_alert_summary" => {
            let a: GrafanaAlertSummaryArgs = parse(args)?;
            grafana::insight::alert_summary(&places.grafana()?, a.new_within_hours, a.cursor.as_deref()).await
        }
        "grafana_panels" => {
            let a: GrafanaPanelsArgs = parse(args)?;
            grafana::check_uid("uid", &a.uid)?;
            grafana::insight::panels(&places.grafana()?, &a.uid, a.cursor.as_deref(), a.limit).await
        }
        "grafana_annotations" => {
            let a: GrafanaAnnotationsArgs = parse(args)?;
            // Checked before the address and credential are read.
            let params = grafana::annotation_params(&a.from, &a.to, a.dashboard_uid.as_deref(), &a.tags, a.limit)?;
            grafana::annotations(&places.grafana()?, &params).await
        }
        "grafana_find_panels" => {
            let a: GrafanaFindArgs = parse(args)?;
            grafana::insight::find_panels(&places.grafana()?, &a.term, a.limit).await
        }
        "sls_projects" => {
            let a: SlsProjectsArgs = parse(args)?;
            to_value(sls::projects(&places.sls()?, a.name.as_deref(), a.offset, a.size).await?)
        }
        "sls_regions" => to_value(sls::regions(&places.sls()?).await?),
        "sls_logstores" => {
            let a: SlsLogstoresArgs = parse(args)?;
            let t = places.sls()?;
            to_value(sls::logstores(&t, t.project(a.project.as_deref())?, a.name.as_deref(), a.offset, a.size).await?)
        }
        "sls_index" => {
            let a: SlsIndexArgs = parse(args)?;
            let t = places.sls()?;
            let project = t.project(a.project.as_deref())?;
            let index = sls::index(&t, project, &a.logstore).await?;
            let mut out = to_value(&index)?;
            if a.examples != Some(false) {
                let (syntax, examples) = sls::insight::guide(&t, project, &a.logstore, &index).await;
                out["syntax"] = json!(syntax);
                out["examples"] = json!(examples);
            }
            Ok(out)
        }
        "sls_validate_query" => {
            let a: SlsValidateArgs = parse(args)?;
            Ok(sls::insight::validate(&a.query))
        }
        "sls_error_summary" => {
            let a: SlsErrorSummaryArgs = parse(args)?;
            let (place, stores) = place_stores(places, a.project.as_deref(), a.logstore.as_deref(), a.site.as_deref(), a.env.as_deref())?;
            sls::check_range(a.from, a.to)?;
            let t = places.sls()?;
            let summary = |one: crate::sites::SiteSlsLogstore| {
                let (t, a) = (&t, &a);
                async move {
                    // A logstore kept in another region is read at that region's SLS.
                    let away = t.elsewhere(one.region.as_deref());
                    let t = away.as_ref().unwrap_or(t);
                    let w = sls::insight::Where { project: t.project(Some(&one.project).filter(|p| !p.is_empty()).map(String::as_str))?, logstore: &one.logstore, from: a.from, to: a.to };
                    sls::insight::error_summary(t, &w, a.filter.as_deref(), a.group_by.as_deref()).await
                }
            };
            match place {
                Some(place) => over_place(place, stores, (a.from, a.to), summary).await,
                None => summary(stores[0].clone()).await,
            }
        }
        "sls_patterns" => {
            let a: SlsPatternsArgs = parse(args)?;
            let t = places.sls()?;
            let w = sls::insight::Where { project: t.project(a.project.as_deref())?, logstore: &a.logstore, from: a.from, to: a.to };
            sls::insight::patterns(&t, &w, a.query.as_deref(), a.top).await
        }
        "sls_compare" => {
            let a: SlsCompareArgs = parse(args)?;
            let t = places.sls()?;
            let project = t.project(a.project.as_deref())?;
            sls::insight::compare(&t, project, &a.logstore, a.query.as_deref(), (a.baseline.from, a.baseline.to), (a.current.from, a.current.to)).await
        }
        "sls_find" => {
            let a: SlsFindArgs = parse(args)?;
            let (place, stores) = place_stores(places, a.project.as_deref(), a.logstore.as_deref(), a.site.as_deref(), a.env.as_deref())?;
            sls::check_range(a.from, a.to)?;
            let t = places.sls()?;
            let find = |one: crate::sites::SiteSlsLogstore| {
                let (t, a) = (&t, &a);
                async move {
                    // A logstore kept in another region is read at that region's SLS.
                    let away = t.elsewhere(one.region.as_deref());
                    let t = away.as_ref().unwrap_or(t);
                    let w = sls::insight::Where { project: t.project(Some(&one.project).filter(|p| !p.is_empty()).map(String::as_str))?, logstore: &one.logstore, from: a.from, to: a.to };
                    sls::insight::find(t, &w, &a.id, &a.fields, a.limit).await
                }
            };
            match place {
                Some(place) => over_place(place, stores, (a.from, a.to), find).await,
                None => find(stores[0].clone()).await,
            }
        }
        "sls_histogram" | "sls_logs" | "sls_field_values" => {
            let args = if name == "sls_logs" { from_cursor(args)? } else { args };
            let mut a: SlsSearchArgs = parse(args)?;
            if name == "sls_logs" && a.at.is_some() && a.logstore.is_none() {
                // A place's first logstore may not be the one a place-wide sls_find found the log in: a miss there says gone.
                return Err(BridgeError::invalid("at needs the logstore the log came from"));
            }
            let place = if name == "sls_field_values" { None } else { search_place(places, &mut a)? };
            let t = places.sls()?;
            // A logstore kept in another region is read at that region's SLS.
            let t = place.as_ref().and_then(|(_, region)| t.elsewhere(region.as_deref())).unwrap_or(t);
            let search = sls_search(&t, &a, name)?;
            let mut out = match name {
                "sls_histogram" => {
                    // The level split is read beside the counts; when it cannot be told the answer has none.
                    let (counts, levels) = if a.by_level == Some(true) { tokio::join!(sls::histogram(&t, &search), sls::levels(&t, &search)) } else { (sls::histogram(&t, &search).await, None) };
                    let mut out = match counts {
                        Err(e) if e.code == "ROLE_DENIED" => {
                            let (total, complete) = match sls::count(&t, &search).await {
                                Ok((total, complete)) => (Some(total), complete),
                                // The logs are refused too: the search's refusal as it is, nothing to show beside it.
                                Err(count) if count.code == "ROLE_DENIED" => return Err(e),
                                // The count alone failed (for example, analytics is off): the logs may still read.
                                Err(_) => (None, false),
                            };
                            json!({ "buckets": [], "total": total, "complete": complete, "chartDenied": e })
                        }
                        other => {
                            let counts = other?;
                            let mut out = to_value(&counts)?;
                            if let Some(levels) = levels.filter(|l| l.buckets.len() == counts.buckets.len()) {
                                out["levels"] = to_value(&levels)?;
                            }
                            out
                        }
                    };
                    if out["total"].as_u64() == Some(0) && a.hint != Some(false) {
                        if let Some(hint) = sls::hint::empty_hint(&t, &search).await {
                            out["emptyHint"] = hint;
                        }
                    }
                    Ok(out)
                }
                "sls_logs" => {
                    let reverse = a.reverse.unwrap_or(false);
                    let (mut page, located) = match &a.at {
                        Some(at) => sls::insight::locate(&t, &search, (at.time, &at.pack_id, &at.pack_meta), a.line, reverse).await.map(|(page, located)| (page, Some(located)))?,
                        None => (sls::logs(&t, &search, a.line, a.offset, reverse).await?, None),
                    };
                    // Where this page starts: an `at` page where its log's page does (page 1 when not placed).
                    let first = located.as_ref().map_or(a.offset.unwrap_or(0), |l| (l["offset"].as_u64().unwrap_or(0) - l["row"].as_u64().unwrap_or(0)) as u32);
                    let fetched = page.logs.len();
                    if let Some(max) = a.max_bytes {
                        // An AI's page (only it sets max_bytes): a pm2 batch's lines as appLogs, and fields holding JSON or
                        // Node util.inspect text as unpacked, counted in the budget.
                        for log in &mut page.logs {
                            log.app_logs = sls::applog::app_logs_json(&log.fields);
                            log.unpacked = sls::applog::unpacked_json(&log.fields);
                        }
                        keep_within(&mut page.logs, max);
                    }
                    let dropped = fetched - page.logs.len();
                    let mut out = to_value(&page)?;
                    if let Some(located) = located {
                        out["located"] = located;
                    }
                    if dropped > 0 {
                        out["truncated"] = json!(true);
                        out["droppedLogs"] = json!(dropped);
                    }
                    // The next page starts right after the last log delivered, never after the last one fetched.
                    let pageable = sls::pages_by_offset(search.query.unwrap_or(""));
                    if pageable && (page.more || dropped > 0) {
                        out["nextCursor"] = json!(logs_cursor(&a, search.project, first + page.logs.len() as u32));
                    } else if dropped > 0 {
                        out["note"] = json!(format!("这个查询自带 LIMIT，不能翻页：有 {dropped} 条因为答案大小上限没有给出；请缩小 LIMIT 或时间窗口"));
                    } else if !pageable && !page.logs.is_empty() {
                        // SLS refuses an offset for SQL (CP UAT 2026-11-29 #39): the next page is the query's own LIMIT moved on.
                        let next = match sls::own_limit(search.query.unwrap_or("")) {
                            Some((from, n)) if page.logs.len() as u64 >= n => Some(format!("LIMIT {},{n}", from.saturating_add(n))),
                            Some(_) => None,
                            None => Some("LIMIT 起点,条数".to_owned()),
                        };
                        if let Some(next) = next {
                            out["note"] = json!(format!("这个查询自带 LIMIT，没有 nextCursor；要下一页请把查询末尾改成 {next} 再查"));
                        }
                    }
                    if page.logs.is_empty() && a.offset.unwrap_or(0) == 0 {
                        if let Some(hint) = sls::hint::empty_hint(&t, &search).await {
                            out["emptyHint"] = hint;
                        }
                    }
                    Ok(out)
                }
                _ => to_value(sls::field_values(&t, &search, a.field.as_deref().ok_or_else(|| BridgeError::invalid("field is required"))?).await?),
            }?;
            if let Some((read, _)) = place {
                out["place"] = read;
            }
            Ok(out)
        }
        "sls_context" => {
            let a: SlsContextArgs = parse(args)?;
            let t = places.sls()?;
            let need = |v: &Option<String>, name: &str| v.clone().filter(|v| !v.trim().is_empty()).ok_or_else(|| BridgeError::invalid(format!("{name} is required (from sls_logs)")));
            let (pack_id, pack_meta) = (need(&a.pack_id, "pack_id (or packId)")?, need(&a.pack_meta, "pack_meta (or packMeta)")?);
            to_value(sls::context(&t, t.project(a.project.as_deref())?, &a.logstore, &pack_id, &pack_meta, a.back_lines.unwrap_or(10), a.forward_lines.unwrap_or(10)).await?)
        }
        "ops_investigate" => investigate::investigate(args, &investigate::Ui(places), places).await,
        // The composites from the UI: each child as the UI's own command runs it (from the AI: composite::call).
        super::composite::POD_TRIAGE | super::composite::ENV_CHANGES => super::composite::run(name, args, &investigate::Ui(places), places).await,
        "sls_pod_logs" => {
            let a: super::pod_logs::Args = parse(args)?;
            let (site, env) = check_place(&a.site, &a.env)?;
            let place = places.sls_place(&site, &env)?;
            super::pod_logs::resolve(&investigate::Ui(places), place, &a, chrono::Utc::now().timestamp()).await
        }
        _ => Err(BridgeError::invalid(format!("unknown operation {name}"))),
    }
}

/// The console as a bridge stream: one item per new chunk, until the build stops writing.
async fn follow_console(t: jenkins::Target, job: String, build: u64, start: u64) -> Result<Value, BridgeError> {
    // Checked once up front, so a wrong job or build fails the call instead of the stream.
    let first = jenkins::console(&t, &job, build, start, AI_CONSOLE_BYTES).await?;
    let writer = crate::ai_bridge::streams::open()?;
    let cursor = writer.cursor().to_owned();
    tokio::spawn(async move {
        let stop = writer.cancelled();
        let mut chunk = first;
        loop {
            if !chunk.text.is_empty() && !writer.push(json!({ "text": chunk.text, "next": chunk.next })) {
                return;
            }
            if !chunk.more {
                writer.finish(None);
                return;
            }
            // A chunk cut at the size limit: the rest is there now. Otherwise wait for the build to write more.
            let wait = if chunk.cut { Duration::ZERO } else { Duration::from_secs(2) };
            tokio::select! {
                _ = stop.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
            }
            match jenkins::console(&t, &job, build, chunk.next, AI_CONSOLE_BYTES).await {
                Ok(next) => chunk = next,
                Err(error) => {
                    writer.finish(Some(error));
                    return;
                }
            }
        }
    });
    Ok(json!({ "cursor": cursor }))
}

// --- the AI side ----------------------------------------------------------------------------------

/// The check point an AI call passes before `run` (`ai_bridge::authorize` in the app; a fake in tests).
#[async_trait]
pub trait Gate: Send + Sync {
    async fn check(&self, cap: &Capability, site: Option<&str>, env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError>;
    /// Would `check` refuse outright (gate closed, Deny)? Asked before reading anything for the dialog. `tool` is the
    /// call's own name: the network check then reads the same row `check` will (the way that tool goes, PLAN D13).
    fn refuses(&self, tool: &str, cap: &Capability, site: Option<&str>, env: Option<&str>) -> bool;
    /// Did the owner set Deny for this row at this place (not the built-in default)? `vault_patch` asks it of
    /// `vault.read_value` before it reads a secret for the dialog.
    fn owner_denies(&self, cap: &Capability, site: Option<&str>, env: Option<&str>) -> bool {
        crate::ai_bridge::owner_denies(cap, site, env)
    }
    /// The AI's pace: an allowed call that would be one too many this minute is refused (RATE_LIMITED, retryable).
    fn pace(&self, _tool: &str) -> Result<(), BridgeError> {
        Ok(())
    }
    /// The reason the AI gave for this call (the MCP server takes a `reason` argument out as it): what a change
    /// through the platform carries (PLAN D11).
    fn reason(&self) -> Option<String> {
        None
    }
}

pub struct BridgeGate;

#[async_trait]
impl Gate for BridgeGate {
    async fn check(&self, cap: &Capability, site: Option<&str>, env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        crate::ai_bridge::authorize(cap, site, env, summary).await
    }
    fn refuses(&self, tool: &str, cap: &Capability, site: Option<&str>, env: Option<&str>) -> bool {
        crate::ai_bridge::refuses(Some(tool), cap, site, env)
    }
    fn pace(&self, tool: &str) -> Result<(), BridgeError> {
        sls::insight::family(tool).map_or(Ok(()), |family| sls::insight::RATE.take(family))
    }
    fn reason(&self) -> Option<String> {
        crate::ai_bridge::CALL.try_with(|call| call.reason.clone()).ok().flatten()
    }
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

/// What the owner is asked about (titles in Chinese, as the dialog shows them). A Vault or Argo CD call that goes
/// through the platform says so right after its place (the audit keeps only the start of a target).
/// `way`: `route::via_of` of the call, worked out once by the caller (what the dialog shows is what is checked after).
fn summary_of(name: &str, args: &Value, places: &dyn Places, way: Option<&super::platform::capability::Via>) -> ConfirmSummary {
    use super::platform::route;
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let place = format!("{} × {}{}", s("site"), s("env"), route::said(way));
    let path = format!("{}/{}", args.get("mount").and_then(Value::as_str).unwrap_or(""), s("path"));
    let (title, target, operation) = match name {
        "vault_mounts" => ("列出 Vault 挂载点".to_owned(), format!("{place} · Vault"), "list mounts".to_owned()),
        "vault_list" => ("列出 Vault 路径".to_owned(), format!("{place} · Vault · {path}"), "list".to_owned()),
        "vault_read" => ("读取 Vault 的键名".to_owned(), format!("{place} · Vault · {path}"), "read key names and version (no values)".to_owned()),
        "vault_read_values" => {
            let keys: Vec<&str> = args.get("keys").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
            let version = args.get("version").and_then(Value::as_u64).map(|v| format!(" (version {v})")).unwrap_or_default();
            // The audit's record of which keys: bare names joined by ", " (the scrubber eats what follows "name:" or "name=").
            ("读取 Vault 的值".to_owned(), format!("{place} · Vault · {path}"), format!("read values of {} key(s){version}: {}", keys.len(), keys.join(", ")))
        }
        "vault_versions" => ("查看 Vault 版本".to_owned(), format!("{place} · Vault · {path}"), "list versions".to_owned()),
        "vault_write" => ("修改 Vault 的值".to_owned(), format!("{place} · Vault · {path}"), format!("write a new version (based on version {})", args.get("cas").and_then(Value::as_u64).unwrap_or(0))),
        "vault_patch" => {
            let mount = s("mount");
            let paths: Vec<String> = args
                .get("targets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|t| format!("{}/{}", t.get("mount").and_then(Value::as_str).unwrap_or(&mount), t.get("path").and_then(Value::as_str).unwrap_or("")))
                .collect();
            ("局部修改 Vault 的值".to_owned(), format!("{place} · Vault · {}", paths.join(" + ")), format!("patch {} secret(s): add or change named fields only, nothing removed", paths.len()))
        }
        "vault_delete" => ("删除 Vault 版本".to_owned(), format!("{place} · Vault · {path}"), "soft delete".to_owned()),
        "vault_undelete" => ("恢复 Vault 版本".to_owned(), format!("{place} · Vault · {path}"), "undelete".to_owned()),
        "vault_destroy" => ("永久销毁 Vault 版本".to_owned(), format!("{place} · Vault · {path}"), "destroy permanently".to_owned()),
        "vault_compare_keys" => {
            let side = |k: &str| {
                let (site, env) = (args.pointer(&format!("/{k}/site")).and_then(Value::as_str).unwrap_or(""), args.pointer(&format!("/{k}/env")).and_then(Value::as_str).unwrap_or(""));
                // Each side goes its own way.
                let way = check_place(site, env).ok().and_then(|(site, env)| route::way_at(places, name, &site, &env, None, 0));
                format!("{site} × {env}{}", route::said(way.as_ref()))
            };
            let right = format!("{}/{}", args.get("right_mount").and_then(Value::as_str).unwrap_or(args.get("mount").and_then(Value::as_str).unwrap_or("")), args.get("right_path").and_then(Value::as_str).unwrap_or(&s("path")));
            ("对比 Vault 的 key".to_owned(), format!("{} · {path} ↔ {} · {right} · Vault", side("left"), side("right")), "compare field names".to_owned())
        }
        "argocd_sync" => ("同步 Argo CD 应用".to_owned(), format!("{place} · Argo CD · {}", s("app")), "sync (prune off)".to_owned()),
        "argocd_sync_resource" => ("同步 Argo CD 资源".to_owned(), format!("{place} · Argo CD · {} · {} {}", s("app"), s("kind"), s("resource")), "sync one resource (prune off)".to_owned()),
        "argocd_restart" => ("重启 Argo CD 里的部署".to_owned(), format!("{place} · Argo CD · {} · {} {}", s("app"), s("kind"), s("resource")), "rolling restart".to_owned()),
        "argocd_restart_pod" => ("重启 Pod".to_owned(), format!("{place} · Argo CD · {} · Pod {}", s("app"), s("pod")), "delete the pod (its ReplicaSet starts a new one)".to_owned()),
        "argocd_rollback" => ("回滚 Argo CD 应用".to_owned(), format!("{place} · Argo CD · {}", s("app")), format!("roll back to history id {}", args.get("id").and_then(Value::as_i64).unwrap_or(-1))),
        n if n.starts_with("argocd_") => ("查看 Argo CD".to_owned(), format!("{place} · Argo CD · {}", s("app")), n.trim_start_matches("argocd_").to_owned()),
        // A rerun has its own target, so an approval remembered for a plain trigger is not one for it.
        "jenkins_trigger" => match args.get("from_build").and_then(Value::as_u64) {
            Some(n) => (format!("照 #{n} 重跑 Jenkins 构建"), format!("Jenkins · {} · 重跑 #{n}", s("job")), format!("rerun #{n}")),
            None => ("触发 Jenkins 构建".to_owned(), format!("Jenkins · {}", s("job")), "build".to_owned()),
        },
        "jenkins_abort" => ("中止 Jenkins 构建".to_owned(), format!("Jenkins · {} #{}", s("job"), args.get("build").and_then(Value::as_u64).unwrap_or(0)), "abort".to_owned()),
        n if n.starts_with("grafana_") => {
            let what = [s("uid"), s("query"), s("datasource_uid"), s("label")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
            ("查看 Grafana".to_owned(), if what.is_empty() { "Grafana".to_owned() } else { format!("Grafana · {what}") }, n.trim_start_matches("grafana_").to_owned())
        }
        n if n.starts_with("sls_") => {
            let what = [s("project"), s("logstore"), s("query"), s("field")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
            ("查看 SLS 日志".to_owned(), if what.is_empty() { "SLS".to_owned() } else { format!("SLS · {what}") }, n.trim_start_matches("sls_").to_owned())
        }
        "ops_investigate" => {
            let what = [s("site"), s("env"), s("grafana_uid"), s("argo_app"), s("jenkins_job")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
            let read: Vec<&str> = [("grafana_uid", "Grafana"), ("sls", "SLS"), ("argo_app", "Argo CD"), ("jenkins_job", "Jenkins")].into_iter().filter(|(k, _)| args.get(k).is_some()).map(|(_, n)| n).collect();
            ("汇总排查证据".to_owned(), format!("{} · {what}", s("service")), format!("read {} (each checked on its own)", read.join(", ")))
        }
        n => ("查看 Jenkins".to_owned(), format!("Jenkins · {}", s("job")), n.trim_start_matches("jenkins_").to_owned()),
    };
    let readable = match name {
        "jenkins_trigger" => Some(readable::jenkins_trigger(args)),
        "jenkins_abort" => Some(readable::jenkins_abort(args)),
        "argocd_sync" | "argocd_sync_resource" | "argocd_restart" | "argocd_restart_pod" | "argocd_rollback" => Some(readable::argocd(name, args)),
        "vault_read_values" => Some(readable::vault_read_values(args, way)),
        _ => None,
    };
    // The dialog shows the arguments in full; the audit keeps only their shape.
    // vault_read_values asks every time: an approval is for these keys of this version, which the target does not hold.
    ConfirmSummary { title, target, operation, payload_preview: pretty(args), diff: None, ai_reason: None, never_remember: name == "vault_read_values", readable, facts: None }
}

/// The secret an AI's `vault_write` names already exists (any version the read shows: cas 0 could never land). Read
/// the way the write itself will go (its own row, PLAN D7: a read through the platform says nothing of a write that
/// goes direct), before asking; nothing of it is returned. Only "not found" says it does not exist: a read that failed
/// another way, or a write that can go neither way, is said, and the owner is not asked.
async fn secret_exists(args: &Value, places: &dyn Places) -> Result<bool, BridgeError> {
    use super::platform::{capability::Via, noted, route};
    let text = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default();
    let (site, env) = check_place(text("site"), text("env"))?;
    let (mount, path) = (mount_of(text("mount"))?, text("path"));
    let found = match route::via_of("vault_write", args, places) {
        Some(Via::Platform(link)) => {
            let t = places.platform()?;
            noted(places, &t, route::read(&t, &link, mount, path, None).await).map(|secret| secret.is_some())
        }
        Some(Via::None(why)) => Err(why),
        _ => recorded(places, &site, &env, Endpoint::Vault, async { to_value(vault::read(&places.vault(&site, &env)?, mount, path, None).await?) }).await.map(|secret| !secret.is_null()),
    };
    match found {
        Err(e) if e.code == "NOT_FOUND" => Ok(false),
        found => found,
    }
}

fn create_only() -> BridgeError {
    BridgeError::invalid("vault_write only creates a new secret (cas 0); change an existing secret with vault_patch")
        .with_details(Vec::new(), "use vault_patch to change an existing secret: it adds or changes the named fields and keeps everything else")
}

/// `vault_patch` for an AI: Penguin reads and merges first (nothing is written, and a refused call reads nothing), the
/// owner sees the exact change with its values, then Penguin rereads and writes. The answer carries no value.
async fn patch_by_ai(args: Value, mut summary: ConfirmSummary, gate: &dyn Gate, places: &dyn Places) -> Result<Value, BridgeError> {
    let (site, env) = (args.get("site").and_then(Value::as_str), args.get("env").and_then(Value::as_str));
    let mut planned = None;
    if !gate.refuses("vault_patch", &VAULT_WRITE, site, env) {
        // The plan reads the secrets (their layout, types and deletion state) before the dialog: the read rows must
        // allow that too, as for vault_copy_to_keychain.
        if gate.refuses("vault_patch", &VAULT_LIST, site, env) {
            return Err(BridgeError::denied(&VAULT_LIST));
        }
        if gate.owner_denies(&VAULT_READ, site, env) {
            return Err(BridgeError::denied(&VAULT_READ));
        }
        let a: vault::patch::PatchArgs = parse(args.clone())?;
        let (site, env) = check_place(&a.site, &a.env)?;
        // A patch stays direct: where only the platform is connected, that is said (not "Vault is not set").
        super::platform::route::refusal(places, "vault_patch", &site, &env)?;
        let t = places.vault(&site, &env)?;
        let plan = vault::patch::plan(&t, a).await?;
        vault::patch::describe(&plan, &mut summary);
        planned = Some((t, plan, site, env));
    }
    gate.check(&VAULT_WRITE, site, env, summary).await?;
    gate.pace("vault_patch")?;
    let (t, plan, site, env) = planned.ok_or_else(|| BridgeError::internal("vault_patch was allowed without a plan; nothing was written"))?;
    crate::ai_bridge::committing();
    recorded(places, &site, &env, Endpoint::Vault, vault::patch::apply(&t, &plan)).await
}

/// A rerun's idempotency key used already: its receipt (`replayed`), BUSY or CONFLICT; nothing when the key is free or
/// there is none. Asked before build #N is read.
fn rerun_receipt(a: &JenkinsTriggerArgs, places: &dyn Places) -> Result<Option<Value>, BridgeError> {
    match a.idempotency_key.as_deref() {
        Some(key) => jenkins::ledger::peek(places, key, &a.job, &a.parameters, a.from_build),
        None => Ok(None),
    }
}

/// `jenkins_trigger` with `from_build` for an AI: Penguin reads the build and the job first (a refused call reads
/// nothing), a rerun that cannot be copied is refused without asking, the owner sees what would be sent, and exactly
/// that is started (not checked again after the owner allowed it). A key used already reads nothing: the owner is
/// asked with the plain trigger card (and a line saying so), then the AI gets that first receipt.
async fn rerun_by_ai(args: Value, mut summary: ConfirmSummary, gate: &dyn Gate, places: &dyn Places) -> Result<Value, BridgeError> {
    let mut planned = None;
    if !gate.refuses("jenkins_trigger", &JENKINS_TRIGGER, None, None) {
        // The plan reads Jenkins before the dialog: the read row must allow that too.
        if gate.refuses("jenkins_trigger", &JENKINS_READ, None, None) {
            return Err(BridgeError::denied(&JENKINS_READ));
        }
        let a: JenkinsTriggerArgs = parse(args.clone())?;
        if let Some(receipt) = rerun_receipt(&a, places)? {
            let q = receipt.get("queueId").and_then(Value::as_u64).map_or_else(|| "?".to_owned(), |q| q.to_string());
            // Nothing starts: no deploy badge or warning, the line saying so on the first screen (注意), and its own
            // operation, so the popup's 动作 cell says 取回上次的结果, not 重新构建 (`readable::facts`).
            let mut card = readable::jenkins_trigger(&args);
            // The title says what allowing does, as the 动作 cell does (RECHECK-KP K10): no 运行 / Run.
            let short = a.job.rsplit('/').next().unwrap_or(&a.job);
            card.headline = readable::t(format!("取回 Jenkins 任务 {short} 上次的结果"), format!("Get the earlier result of Jenkins job {short}"));
            card.badge = None;
            card.warnings.retain(|w| w.level == readable::Level::Info);
            let card = card.warn(
                readable::Level::Warn,
                readable::t(format!("这个幂等键已经触发过一次（排队号 {q}）：允许后不会再触发，只把那次的结果给 AI。"), format!("This idempotency key already triggered once (queue item {q}): allowing triggers nothing and gives the AI that result.")),
            );
            summary.readable = Some(card);
            summary.operation = format!("receipt: {}", summary.operation);
            // No 「1 小时内不再问」: the remember key is the rerun's own target, so a tick here would let a real rerun of
            // #N through unasked for an hour (RECHECK-A A3).
            summary.never_remember = true;
            gate.check(&JENKINS_TRIGGER, None, None, summary).await?;
            return Ok(receipt);
        }
        let t = places.jenkins()?;
        let (_, plan) = jenkins::rerun::plan(&t, &a.job, a.from_build.unwrap_or(0), &a.parameters, Some(1)).await?;
        if plan.blocked {
            return Err(jenkins::rerun::refusal(&plan));
        }
        summary.readable = Some(readable::jenkins_rerun(&a.job, t.base.host_str().unwrap_or(t.base.as_str()), &plan));
        planned = Some((t, a, plan));
    }
    gate.check(&JENKINS_TRIGGER, None, None, summary).await?;
    gate.pace("jenkins_trigger")?;
    let (t, a, plan) = planned.ok_or_else(|| BridgeError::internal("jenkins_trigger was allowed without a plan; nothing was started"))?;
    crate::ai_bridge::committing();
    let out = jenkins::rerun::start(places, &t, &a.job, &plan, &a.parameters, a.idempotency_key.as_deref()).await?;
    // Not through `run`: the open Jenkins page is told here.
    if let Some(job) = jenkins::notice::changed("jenkins_trigger", &json!({ "job": a.job })) {
        jenkins::notice::emit(&job, &out);
    }
    Ok(out)
}

/// Children of an `ops_investigate` called straight through `call_tool` with the same gate (tests, and any caller
/// that is not a bridge call).
struct Direct<'a> {
    gate: &'a dyn Gate,
    places: &'a dyn Places,
}

#[async_trait]
impl investigate::Children for Direct<'_> {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        Box::pin(call_tool(tool, args, self.gate, self.places)).await
    }
}

/// An AI call: the check point (with the dialog's summary), then the same `run` the UI uses.
pub async fn call_tool(name: &str, args: Value, gate: &dyn Gate, places: &dyn Places) -> Result<Value, BridgeError> {
    call_tool_with(name, args, gate, places, &Direct { gate, places }).await
}

/// `call_tool`, with `ops_investigate`'s children called through `children`.
pub async fn call_tool_with(name: &str, mut args: Value, gate: &dyn Gate, places: &dyn Places, children: &dyn investigate::Children) -> Result<Value, BridgeError> {
    use super::platform::capability::Via;
    let spec = spec(name).ok_or_else(|| BridgeError::invalid(format!("unknown tool {name}")))?;
    if name == "jenkins_trigger" {
        // `shown` is the page popup's own check (not in the AI's schema): one an AI sends is dropped before anything reads it.
        if let Some(map) = args.as_object_mut() {
            map.remove("shown");
        }
    }
    let way = super::platform::route::via_of(name, &args, places);
    let mut summary = summary_of(name, &args, places, way.as_ref());
    if name == "vault_patch" {
        return patch_by_ai(args, summary, gate, places).await;
    }
    // vault_read_values: the way the dialog names (direct, or through the platform) is the way it is read (`still`
    // below); one that can go neither way now is said before the owner is asked, unless the check point refuses anyway.
    let read_way = if name == "vault_read_values" {
        // Refused before the owner is asked: the dialog never shows a mount, path or key that is not the one read.
        values_args(args.clone())?;
        if let Some(Via::None(why)) = &way {
            if !gate.refuses(name, &spec.cap, args.get("site").and_then(Value::as_str), args.get("env").and_then(Value::as_str)) {
                return Err(why.clone());
            }
        }
        way
    } else {
        None
    };
    if name == "jenkins_trigger" && args.get("from_build").is_some_and(|v| !v.is_null()) {
        return rerun_by_ai(args, summary, gate, places).await;
    }
    // Owner decision 2026-12-03 (Q1): an AI's whole-secret write only creates. Changing an existing secret goes through
    // vault_patch, which cannot remove a field. The owner's own save on the Vault page (`run`) is unchanged.
    if name == "vault_write" && args.get("cas").and_then(Value::as_u64).is_some_and(|cas| cas > 0) {
        return Err(create_only());
    }
    // A change the platform makes (PLAN D11): one that can go neither way is said before anything is read or asked; one
    // that goes through the platform carries the call's reason, checked first (also against the first reason of the same
    // change still unanswered) and shown as it is sent, and its dialog names the 平台环境. One the check point refuses
    // anyway (Deny, the network) is refused there, as it says.
    let change = super::platform::write::way_of_change(name, &args, places);
    let refused = change.is_some() && gate.refuses(name, &spec.cap, args.get("site").and_then(Value::as_str), args.get("env").and_then(Value::as_str));
    match &change {
        _ if refused => {}
        Some(Via::None(why)) => return Err(why.clone()),
        Some(Via::Platform(link)) => {
            let reason = super::platform::write::reason(gate.reason().as_deref())?;
            args["reason"] = json!(reason);
            super::platform::write::held_before(name, &args, places, link)?;
            summary.ai_reason = Some(reason);
        }
        _ => {}
    }
    if name == "vault_write" {
        // An existing secret is refused before the owner is asked to approve a write that cas 0 would refuse anyway.
        // Nothing is read with the owner's token for a write that is refused anyway (Deny is its default).
        let (site, env) = (args.get("site").and_then(Value::as_str), args.get("env").and_then(Value::as_str));
        if !gate.refuses(name, &spec.cap, site, env) && secret_exists(&args, places).await? {
            return Err(create_only());
        }
        // The secret does not exist (checked above, or cas 0 refuses the write): every key is new.
        summary.readable = Some(readable::vault_write(&args, "{}"));
        summary.diff = Some((String::new(), pretty(args.get("data").unwrap_or(&Value::Null))));
        summary.payload_preview = String::new();
    }
    if let Some(Via::Platform(link)) = &change {
        summary.readable = summary.readable.map(|card| card.through_platform(link));
    }
    let site_env = |v: &Value| (v.get("site").and_then(Value::as_str).map(str::to_owned), v.get("env").and_then(Value::as_str).map(str::to_owned));
    if name == "vault_compare_keys" {
        // Both sides are read: both must be allowed.
        for side in ["left", "right"] {
            let (site, env) = site_env(args.get(side).unwrap_or(&Value::Null));
            gate.check(&spec.cap, site.as_deref(), env.as_deref(), summary.clone()).await?;
        }
    } else {
        let (site, env) = if spec.cap.needs_site { site_env(&args) } else { (None, None) };
        gate.check(&spec.cap, site.as_deref(), env.as_deref(), summary).await?;
    }
    gate.pace(name)?;
    // The way moved while the owner was asked (Settings, the token's end, a `/me` read again): what was approved is not
    // sent another way.
    if let Some(approved) = &change {
        super::platform::write::still(approved, super::platform::write::way_of_change(name, &args, places))?;
    }
    if let Some(approved) = &read_way {
        super::platform::write::still(approved, super::platform::route::via_of(name, &args, places))?;
    }
    if name == "ops_investigate" {
        return investigate::investigate(args, children, places).await;
    }
    if name == "sls_logs" {
        // An AI reads logs in pages that fit its answer (the cursor goes on after the last log it got).
        args["max_bytes"] = json!(AI_SLS_LOG_BYTES);
    }
    if name == "jenkins_console" {
        // An AI reads the console in bounded chunks.
        let max = args.get("max_bytes").and_then(Value::as_u64).map(|m| m as usize).unwrap_or(AI_CONSOLE_BYTES).min(AI_CONSOLE_BYTES);
        args["max_bytes"] = json!(max);
    }
    let result = match cache_identity(name, &args, places) {
        // Only the upstream read is cached: the check above ran (and was audited) for this call.
        Some((identity, through_platform)) => {
            if through_platform {
                // An answer kept under this identity came through the platform: a hit says so too.
                crate::ai_bridge::mark_via(Some("platform"));
            }
            let answer = crate::ai_bridge::cache::through(name, &args, &identity, run(name, args.clone(), places)).await?;
            // The way changed in Settings while it was read (the dispatch asks it again): what was kept may be the
            // other way's answer, so it is not kept under this one's identity.
            if cache_identity(name, &args, places).is_none_or(|(now, _)| now != identity) {
                crate::ai_bridge::cache::forget(name, &args, &identity);
            }
            answer
        }
        // An AI's cas 0 that Vault refuses: the secret appeared since the check above (or could not be read there).
        None if name == "vault_write" => run(name, args, places).await.map_err(|e| if e.code == "CONFLICT" { create_only() } else { e })?,
        None => run(name, args, places).await?,
    };
    Ok(match name {
        "vault_read" => key_names_only(result),
        "sls_find" | "sls_context" => with_parsed(result),
        "argocd_diff" => {
            let mut result = result;
            // The whole app with nothing out of sync: said, so an AI never reads [] as "not found".
            if result.as_array().is_some_and(Vec::is_empty) {
                return Ok(argocd::diff_empty(&[], 0, 0, None));
            }
            argocd::hide_values_for_ai(&mut result);
            result
        }
        _ => result,
    })
}

/// An AI's `sls_find` / `sls_context` answer with each log's pm2 batch as `appLogs` and its fields holding JSON or Node
/// util.inspect text as `unpacked` (as `sls_logs`), while the whole answer stays within `AI_SLS_LOG_BYTES`; past it a
/// log goes without them and says `unpackedLeftOut` / `appLogsLeftOut` (`unpacked` is the one left out first).
fn with_parsed(mut result: Value) -> Value {
    let mut room = AI_SLS_LOG_BYTES.saturating_sub(result.to_string().len());
    let mut fits = |value: &Value, extra: usize| {
        let size = serde_json::to_vec(value).map_or(usize::MAX, |v| v.len() + extra);
        let ok = size <= room;
        if ok {
            room -= size;
        }
        ok
    };
    let mut add = |logs: Option<&mut Value>| {
        for log in logs.and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(fields) = log.get("fields").and_then(Value::as_object) else { continue };
            let (app, unpacked) = (sls::applog::app_logs_json(fields).map(Value::Array), sls::applog::unpacked_json(fields).map(Value::Object));
            if let Some(app) = app {
                if fits(&app, 12) {
                    log["appLogs"] = app;
                } else {
                    log["appLogsLeftOut"] = json!(app.as_array().map_or(0, Vec::len));
                }
            }
            if let Some(unpacked) = unpacked {
                if fits(&unpacked, 13) {
                    log["unpacked"] = unpacked;
                } else {
                    log["unpackedLeftOut"] = json!(true);
                }
            }
        }
    };
    add(result.get_mut("logs"));
    // sls_find over a site and env: one result a logstore.
    for store in result.get_mut("logstores").and_then(Value::as_array_mut).into_iter().flatten() {
        add(store.pointer_mut("/result/logs"));
    }
    result
}

/// Catalog reads an AI repeats while it finds its way (not secret, the same for anyone using this target).
const CACHED: &[&str] = &["sls_projects", "sls_logstores", "sls_index", "grafana_search", "grafana_datasources", "argocd_list_apps", "jenkins_list_jobs"];

/// The target a cached read goes to: address, user and credential (digested), so a change in Settings or the
/// keychain misses; for a read through the platform, that way's own (`route::cache_identity`), so no answer of one
/// way, 平台环境 or token is given for another; and whether it is that way. `None`: not cached (or the target cannot be
/// read; `run` then reports why).
fn cache_identity(name: &str, args: &Value, places: &dyn Places) -> Option<(String, bool)> {
    use super::platform::capability::Via;
    use crate::ai_bridge::cache::identity;
    if !CACHED.contains(&name) {
        return None;
    }
    let direct = |identity: Option<String>| identity.map(|identity| (identity, false));
    match name.split('_').next()? {
        "sls" => direct(places.sls().ok().map(|t| t.cache_identity())),
        "grafana" => direct(places.grafana().ok().map(|t| identity(&[t.base.as_str(), t.username.as_deref().unwrap_or_default(), &t.token]))),
        "jenkins" => direct(places.jenkins().ok().map(|t| identity(&[t.base.as_str(), &t.username, &t.secret]))),
        "argocd" => match super::platform::route::via_of(name, args, places)? {
            Via::Direct => {
                let (site, env) = check_place(args.get("site")?.as_str()?, args.get("env")?.as_str()?).ok()?;
                direct(places.argocd(&site, &env).ok().map(|t| identity(&[t.base.as_str(), &t.username, &t.password])))
            }
            Via::Platform(link) => super::platform::route::cache_identity(places, &link).map(|identity| (identity, true)),
            Via::None(_) => None,
        },
        _ => None,
    }
}

/// What an AI gets from `vault_read` (owner's decision 2026-11-26): the key names and the version, never a value.
/// The UI's own command (`run`) still returns the values: the owner sees secrets in full.
fn key_names_only(secret: Value) -> Value {
    if secret.is_null() {
        return secret;
    }
    let mut keys: Vec<&String> = secret["data"].as_object().map(|d| d.keys().collect()).unwrap_or_default();
    keys.sort();
    let mut names = json!({
        "path": secret["path"],
        "version": secret["version"],
        "createdTime": secret["createdTime"],
        "deleted": secret["deleted"],
        "destroyed": secret["destroyed"],
        "keys": keys,
    });
    // The platform shows this secret's values only as `*******`: vault_read_values gives none (PLATFORM_MASKED).
    if secret["masked"] == true {
        names["masked"] = json!(true);
    }
    names
}

/// What an AI gets from `vault_read_values` (owner's decision 2026-12-09): the asked top-level keys exactly as Vault
/// stores them and nothing else of the secret; `missing` names the asked keys it does not hold. It goes by the data
/// Vault returned, not by the deletion flag: a deleted or destroyed version has no data, so no value. An answer over
/// `AI_VAULT_VALUES_BYTES` is refused whole, with the keys that fit together as the ready retry; the refusal holds
/// key names only, never a value.
pub(crate) fn picked_values(secret: &Value, keys: &[String]) -> Result<Value, BridgeError> {
    if secret.is_null() {
        return Ok(Value::Null);
    }
    // Values the platform shows as `*******` (a 平台环境 it only lets be viewed) are not the secret's: never handed on
    // as values, and never read another way instead (PORT-NOTES §2.1).
    if secret.get("masked").and_then(Value::as_bool) == Some(true) {
        return Err(BridgeError::new(
            "PLATFORM_MASKED",
            "平台只给看：这里的密钥值显示为 *******，不是真正的值，不能给 AI。什么都没返回。",
            "The platform only lets this place be viewed: its secret values show as *******, not the real ones, so none is given to the AI. Nothing was returned.",
            false,
        ));
    }
    // Each key once: `values_args` refuses one asked twice.
    let asked: Vec<&str> = keys.iter().map(String::as_str).collect();
    let data = secret["data"].as_object();
    let answer = |picked: &[&str]| {
        let (mut values, mut missing) = (Map::new(), Vec::new());
        for &key in picked {
            match data.and_then(|d| d.get(key)) {
                Some(value) => {
                    values.insert(key.to_owned(), value.clone());
                }
                None => missing.push(key),
            }
        }
        json!({
            "path": secret["path"],
            "version": secret["version"],
            "createdTime": secret["createdTime"],
            "deleted": secret["deleted"],
            "destroyed": secret["destroyed"],
            "values": values,
            "missing": missing,
            "handling": VALUES_HANDLING,
        })
    };
    let fits = |picked: &[&str]| answer(picked).to_string().len() <= AI_VAULT_VALUES_BYTES;
    let whole = answer(&asked);
    if whole.to_string().len() <= AI_VAULT_VALUES_BYTES {
        return Ok(whole);
    }
    // In asked order: a key stays while the answer for the kept keys still fits.
    let (mut fit, mut alone): (Vec<&str>, Vec<&str>) = (Vec::new(), Vec::new());
    for &key in &asked {
        if !fits(&[key]) {
            alone.push(key);
            continue;
        }
        fit.push(key);
        if !fits(&fit) {
            fit.pop();
        }
    }
    let fix = if fit.is_empty() {
        "Each asked value is too large on its own for an AI answer: only the owner can read it, on Penguin's Vault page.".to_owned()
    } else if alone.is_empty() {
        "Ask again with fewer keys: details.retry asks for the ones that fit together.".to_owned()
    } else {
        format!("Ask again with fewer keys: details.retry asks for the ones that fit together. Too large on its own (only the owner can read it, on Penguin's Vault page): {}.", alone.join(", "))
    };
    let candidates = if fit.is_empty() { Vec::new() } else { vec![json!({ "set": { "keys": fit } })] };
    let kib = AI_VAULT_VALUES_BYTES / 1024;
    Err(BridgeError::new(
        "TOO_LARGE",
        format!("这些值太大，一次给不了 AI（最多 {kib} KiB）。什么都没返回。"),
        format!("These values are too large for one answer to an AI (at most {kib} KiB). Nothing was returned."),
        false,
    )
    .with_details(candidates, fix))
}

struct OpsTool(&'static Spec);

impl ToolHandler for OpsTool {
    fn call(&self, args: Value) -> ToolFuture {
        let name = self.0.name;
        Box::pin(async move {
            let places = super::app_places();
            match name {
                "ops_investigate" => call_tool_with(name, args, &BridgeGate, places.as_ref(), &investigate::Dispatched).await,
                _ => call_tool(name, args, &BridgeGate, places.as_ref()).await,
            }
        })
    }
    fn description(&self) -> &'static str {
        self.0.description
    }
    fn input_schema(&self) -> Value {
        (self.0.schema)()
    }
    fn ui_command(&self) -> &'static str {
        // vault_read_values has no window command of its own: the window's read of the same secret is `vault_read`.
        if self.0.name == "vault_read_values" { "vault_read" } else { self.0.name }
    }
    fn example_args(&self) -> Value {
        (self.0.example)()
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(self.0.timeout_secs)
    }
}

pub fn register() {
    for spec in TOOLS {
        crate::ai_bridge::register_tool(spec.name, spec.cap, OpsTool(spec));
    }
    super::composite::register();
    crate::config_structure::register();
}
