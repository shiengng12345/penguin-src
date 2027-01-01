//! HashiCorp Vault, KV version 2 (the mount is always the caller's: none is assumed): list, read, versions, write with
//! check-and-set, delete / undelete / destroy versions, and a keys-only compare of one secret on two
//! site × environments. Token auth (`X-Vault-Token`). The UI commands and the AI tools both call these.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use url::Url;
use zeroize::Zeroizing;

use super::http::{self, base_url, client, json_or_error, path_segments};
use crate::ai_bridge::BridgeError;

pub mod patch;

const SYSTEM: &str = "Vault";
/// Versions a single delete / undelete / destroy may name.
const MAX_VERSIONS: usize = 100;
/// A secret Penguin writes: at most this many fields and bytes.
const MAX_FIELDS: usize = 2000;
const MAX_SECRET_BYTES: usize = 1024 * 1024;

pub struct Target {
    pub base: Url,
    pub token: Zeroizing<String>,
}

impl Target {
    pub fn new(address: &str, token: Zeroizing<String>) -> Result<Target, BridgeError> {
        Ok(Target { base: base_url("Vault 地址 / Vault address", address)?, token })
    }
}

pub fn check_mount(mount: &str) -> Result<String, BridgeError> {
    let mount = mount.trim().trim_matches('/');
    // One path segment only, and never one of Vault's own API roots (sys/, auth/, identity/).
    let reserved = ["sys", "auth", "identity"].iter().any(|r| mount.eq_ignore_ascii_case(r));
    let ok = !mount.is_empty() && mount.len() <= 128 && mount.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && mount != "." && mount != ".." && !reserved;
    if ok {
        Ok(mount.to_owned())
    } else {
        Err(BridgeError::invalid("mount must be one name of letters, digits, '-', '_' or '.'"))
    }
}

fn url(t: &Target, mount: &str, kind: &str, path: &[String]) -> Url {
    let mut segments: Vec<&str> = vec!["v1", mount, kind];
    segments.extend(path.iter().map(String::as_str));
    http::join(&t.base, &segments)
}

async fn send(t: &Target, builder: reqwest::RequestBuilder, at: &Url) -> Result<reqwest::Response, BridgeError> {
    http::send(builder.header("X-Vault-Token", t.token.as_str()).header("X-Vault-Request", "true"))
        .await
        .map_err(|e| http::send_error(SYSTEM, at, &e))
}

fn forbidden_as_rejected(error: BridgeError) -> BridgeError {
    // Vault answers 403 both for a bad / expired token and for a missing policy.
    if error.code == "FORBIDDEN" {
        return BridgeError::new(
            "CREDENTIALS_REJECTED",
            "Vault 拒绝了：token 无效、已过期，或没有这个路径的权限。请到 设置 › 连接与凭据 检查 token",
            "Vault refused: the token is invalid or expired, or has no access to this path. Check the token in Settings › Connections and credentials",
            false,
        );
    }
    error
}

/// The KV version 2 mounts the token can see (`sys/internal/ui/mounts` works for any token).
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Mount {
    pub path: String,
    pub version: String,
}

pub async fn mounts(t: &Target) -> Result<Vec<Mount>, BridgeError> {
    let at = http::join(&t.base, &["v1", "sys", "internal", "ui", "mounts"]);
    let answer = json_or_error(SYSTEM, send(t, client().get(at.clone()), &at).await?).await.map_err(forbidden_as_rejected)?;
    let secret = answer.pointer("/data/secret").and_then(Value::as_object).ok_or_else(|| http::bad_response(SYSTEM, "mounts"))?;
    let mut out: Vec<Mount> = secret
        .iter()
        .filter(|(_, m)| m.get("type").and_then(Value::as_str) == Some("kv"))
        .map(|(path, m)| Mount {
            path: path.trim_end_matches('/').to_owned(),
            version: m.pointer("/options/version").and_then(Value::as_str).unwrap_or("1").to_owned(),
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// A token check for Settings (`auth/token/lookup-self`).
pub async fn check(t: &Target) -> Result<(), BridgeError> {
    let at = http::join(&t.base, &["v1", "auth", "token", "lookup-self"]);
    json_or_error(SYSTEM, send(t, client().get(at.clone()), &at).await?).await.map_err(forbidden_as_rejected)?;
    Ok(())
}

/// The names under a folder: sub-folders end with `/`. A folder that does not exist lists nothing.
pub async fn list(t: &Target, mount: &str, path: &str) -> Result<Vec<String>, BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, true)?;
    let mut at = url(t, &mount, "metadata", &parts);
    // A folder is listed with a trailing slash (`vault kv list` does the same).
    at.path_segments_mut().expect("path").push("");
    at.query_pairs_mut().append_pair("list", "true");
    let response = send(t, client().get(at.clone()), &at).await?;
    if response.status().as_u16() == 404 {
        return Ok(Vec::new());
    }
    let answer = json_or_error(SYSTEM, response).await.map_err(forbidden_as_rejected)?;
    let keys = answer.pointer("/data/keys").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "list"))?;
    let mut names: Vec<String> = keys.iter().filter_map(Value::as_str).map(str::to_owned).collect();
    // Folders first, then secrets, each by name.
    names.sort_by_key(|name| (!name.ends_with('/'), name.to_ascii_lowercase()));
    Ok(names)
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Secret {
    pub path: String,
    /// `None`: this version is deleted or destroyed.
    pub data: Option<Map<String, Value>>,
    pub version: u64,
    pub created_time: Option<String>,
    pub deleted: bool,
    pub destroyed: bool,
    /// The platform put `*******` in place of every value (a 平台环境 it only lets be viewed): the names are real,
    /// the values are not the secret's.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub masked: bool,
}

/// A data answer: `data.data` kept as Vault sent it (`read_raw`).
#[derive(Deserialize)]
struct Answer {
    data: Option<AnswerData>,
}

#[derive(Deserialize)]
struct AnswerData {
    #[serde(default)]
    data: Option<Box<RawValue>>,
    metadata: Option<Value>,
}

fn secret_of(path: &str, text: &str) -> Option<(Secret, Option<Box<RawValue>>)> {
    let answer: AnswerData = serde_json::from_str::<Answer>(text).ok()?.data?;
    let meta = answer.metadata?;
    let deletion = meta.get("deletion_time").and_then(Value::as_str).unwrap_or("");
    let data = answer.data.as_ref().and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok()).and_then(|v| match v {
        Value::Object(map) => Some(map),
        _ => None,
    });
    let secret = Secret {
        path: path.to_owned(),
        data,
        version: meta.get("version").and_then(Value::as_u64).unwrap_or(0),
        created_time: meta.get("created_time").and_then(Value::as_str).map(str::to_owned),
        deleted: !deletion.is_empty(),
        destroyed: meta.get("destroyed").and_then(Value::as_bool).unwrap_or(false),
        masked: false,
    };
    Some((secret, answer.data))
}

/// One secret (latest, or `version`). Values come back in full: the person sees them as they are.
pub async fn read(t: &Target, mount: &str, path: &str, version: Option<u64>) -> Result<Option<Secret>, BridgeError> {
    Ok(read_raw(t, mount, path, version).await?.map(|(secret, _)| secret))
}

/// `read`, with `data.data` also exactly as Vault sent it (`None` when it is null: deleted or destroyed), so a patch
/// can send every untouched byte back unchanged.
pub async fn read_raw(t: &Target, mount: &str, path: &str, version: Option<u64>) -> Result<Option<(Secret, Option<Box<RawValue>>)>, BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    let mut at = url(t, &mount, "data", &parts);
    if let Some(v) = version {
        at.query_pairs_mut().append_pair("version", &v.to_string());
    }
    let response = send(t, client().get(at.clone()), &at).await?;
    let status = response.status().as_u16();
    if status == 404 {
        // A deleted version still answers with its metadata; a path that never existed has none.
        let text = http::body_text(SYSTEM, response).await?;
        return Ok(secret_of(&parts.join("/"), &text));
    }
    let text = http::body_text(SYSTEM, response).await?;
    if !(200..300).contains(&status) {
        return Err(forbidden_as_rejected(http::status_error(SYSTEM, status, &text)));
    }
    secret_of(&parts.join("/"), &text).map(Some).ok_or_else(|| http::bad_response(SYSTEM, "read"))
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    pub version: u64,
    pub created_time: Option<String>,
    pub deletion_time: Option<String>,
    pub destroyed: bool,
    /// Deleted (it can be restored). The platform says so without a time, so `deletion_time` alone cannot.
    pub deleted: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Versions {
    pub path: String,
    pub current_version: u64,
    pub updated_time: Option<String>,
    /// Newest first.
    pub versions: Vec<VersionInfo>,
}

/// The secret's versions (metadata only, no value). `None`: no such secret.
pub async fn versions(t: &Target, mount: &str, path: &str) -> Result<Option<Versions>, BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    let at = url(t, &mount, "metadata", &parts);
    let response = send(t, client().get(at.clone()), &at).await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    let answer = json_or_error(SYSTEM, response).await.map_err(forbidden_as_rejected)?;
    let data = answer.get("data").ok_or_else(|| http::bad_response(SYSTEM, "metadata"))?;
    let text = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    let mut list: Vec<VersionInfo> = data
        .get("versions")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let deletion_time = text(v.get("deletion_time"));
                    Some(VersionInfo {
                        version: k.parse().ok()?,
                        created_time: text(v.get("created_time")),
                        deleted: deletion_time.is_some(),
                        deletion_time,
                        destroyed: v.get("destroyed").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    list.sort_by_key(|v| std::cmp::Reverse(v.version));
    Ok(Some(Versions {
        path: parts.join("/"),
        current_version: data.get("current_version").and_then(Value::as_u64).unwrap_or(0),
        updated_time: text(data.get("updated_time")),
        versions: list,
    }))
}

pub fn check_data(data: &Map<String, Value>) -> Result<(), BridgeError> {
    if data.len() > MAX_FIELDS {
        return Err(BridgeError::invalid(format!("a secret may hold at most {MAX_FIELDS} fields")));
    }
    if serde_json::to_vec(data).map(|v| v.len()).unwrap_or(usize::MAX) > MAX_SECRET_BYTES {
        return Err(BridgeError::invalid("the secret is larger than 1 MiB"));
    }
    if data.keys().any(|k| k.is_empty() || k.chars().any(char::is_control)) {
        return Err(BridgeError::invalid("a field name is empty or has a control character"));
    }
    Ok(())
}

/// Writes a new version with check-and-set: `cas` is the version the change was made on (0 = the secret
/// must not exist yet). Someone else's newer version is never overwritten. Returns the new version.
pub async fn write(t: &Target, mount: &str, path: &str, data: &Map<String, Value>, cas: u64) -> Result<u64, BridgeError> {
    check_data(data)?;
    let data = serde_json::to_string(data).map_err(|e| BridgeError::internal(e.to_string()))?;
    write_raw(t, mount, path, &data, cas).await
}

/// `write` with the data as JSON text, sent exactly as given (a patch keeps untouched bytes as Vault returned them).
pub async fn write_raw(t: &Target, mount: &str, path: &str, data: &str, cas: u64) -> Result<u64, BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    let at = url(t, &mount, "data", &parts);
    let body = format!(r#"{{"options":{{"cas":{cas}}},"data":{data}}}"#);
    let builder = client().post(at.clone()).header(reqwest::header::CONTENT_TYPE, "application/json").body(body);
    let response = send(t, builder, &at).await?;
    let status = response.status().as_u16();
    let text = http::body_text(SYSTEM, response).await?;
    if status == 400 && text.contains("check-and-set") {
        return Err(BridgeError::new(
            "CONFLICT",
            format!("期间别人改过这个 secret（不再是第 {cas} 版），没有覆盖。请重新读取、对比后再保存"),
            format!("Someone changed this secret meanwhile (it is no longer version {cas}); nothing was overwritten. Read it again, review and save"),
            false,
        ));
    }
    if !(200..300).contains(&status) {
        return Err(forbidden_as_rejected(http::status_error(SYSTEM, status, &text)));
    }
    let answer: Value = serde_json::from_str(&text).map_err(|_| http::bad_response(SYSTEM, "write"))?;
    answer.pointer("/data/version").and_then(Value::as_u64).ok_or_else(|| http::bad_response(SYSTEM, "write"))
}

pub fn check_versions(versions: &[u64], required: bool) -> Result<(), BridgeError> {
    if required && versions.is_empty() {
        return Err(BridgeError::invalid("name at least one version"));
    }
    if versions.len() > MAX_VERSIONS || versions.contains(&0) {
        return Err(BridgeError::invalid("versions are numbers from 1, at most 100 of them"));
    }
    Ok(())
}

/// Soft delete: the latest version (no `versions`) or the named ones. Undelete brings them back.
pub async fn delete(t: &Target, mount: &str, path: &str, versions: &[u64]) -> Result<(), BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    check_versions(versions, false)?;
    let (at, builder) = if versions.is_empty() {
        let at = url(t, &mount, "data", &parts);
        (at.clone(), client().delete(at))
    } else {
        let at = url(t, &mount, "delete", &parts);
        (at.clone(), client().post(at).json(&json!({ "versions": versions })))
    };
    json_or_error(SYSTEM, send(t, builder, &at).await?).await.map_err(forbidden_as_rejected)?;
    Ok(())
}

pub async fn undelete(t: &Target, mount: &str, path: &str, versions: &[u64]) -> Result<(), BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    check_versions(versions, true)?;
    let at = url(t, &mount, "undelete", &parts);
    json_or_error(SYSTEM, send(t, client().post(at.clone()).json(&json!({ "versions": versions })), &at).await?)
        .await
        .map_err(forbidden_as_rejected)?;
    Ok(())
}

/// Permanent: the named versions' data is gone and cannot be brought back.
pub async fn destroy(t: &Target, mount: &str, path: &str, versions: &[u64]) -> Result<(), BridgeError> {
    let mount = check_mount(mount)?;
    let parts = path_segments("path", path, false)?;
    check_versions(versions, true)?;
    let at = url(t, &mount, "destroy", &parts);
    json_or_error(SYSTEM, send(t, client().put(at.clone()).json(&json!({ "versions": versions })), &at).await?)
        .await
        .map_err(forbidden_as_rejected)?;
    Ok(())
}

/// One secret on each side (each its own site × environment, mount and path), by field name only: values are
/// dropped here, in Rust.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyCompare {
    /// The left side's path; `right_path` the right's.
    pub path: String,
    pub right_path: String,
    pub left_exists: bool,
    pub right_exists: bool,
    /// Top-level fields the right side lacks.
    pub missing_on_right: Vec<String>,
    /// Top-level fields only the right side has.
    pub only_on_right: Vec<String>,
    pub in_both: Vec<String>,
    /// Every field down to its leaves (`A.b.c[0]`), aligned by name, arrays by position. A block only one side has is
    /// one entry at its top.
    pub fields: Vec<FieldStatus>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct FieldStatus {
    pub path: String,
    /// `same`, `different`, `left_only` or `right_only`.
    pub status: &'static str,
}

/// Where one side of a compare reads: the place's Vault, a mount, a path.
pub type Side<'a> = (&'a Target, &'a str, &'a str);

fn keys_of(secret: &Option<Secret>) -> Option<BTreeSet<String>> {
    secret.as_ref().and_then(|s| s.data.as_ref()).map(|data| data.keys().cloned().collect())
}

fn child(path: &str, key: &str) -> String {
    if path.is_empty() { key.to_owned() } else { format!("{path}.{key}") }
}

fn field_statuses(path: &str, l: Option<&Value>, r: Option<&Value>, out: &mut Vec<FieldStatus>) {
    let status = match (l, r) {
        (None, None) => return,
        (Some(_), None) => "left_only",
        (None, Some(_)) => "right_only",
        (Some(Value::Object(a)), Some(Value::Object(b))) if !a.is_empty() || !b.is_empty() => {
            let names: BTreeSet<&String> = a.keys().chain(b.keys()).collect();
            for name in names {
                field_statuses(&child(path, name), a.get(name), b.get(name), out);
            }
            return;
        }
        (Some(Value::Array(a)), Some(Value::Array(b))) if !a.is_empty() || !b.is_empty() => {
            for i in 0..a.len().max(b.len()) {
                field_statuses(&format!("{path}[{i}]"), a.get(i), b.get(i), out);
            }
            return;
        }
        (Some(a), Some(b)) => if a == b { "same" } else { "different" },
    };
    // The secret itself (both sides empty or missing) is no field.
    if !path.is_empty() {
        out.push(FieldStatus { path: path.to_owned(), status });
    }
}

pub async fn compare_keys(left: Side<'_>, right: Side<'_>) -> Result<KeyCompare, BridgeError> {
    let (left_path, right_path) = compare_paths(left.2, right.2)?;
    let (l, r) = tokio::join!(read(left.0, left.1, left.2, None), read(right.0, right.1, right.2, None));
    Ok(compared(left_path, right_path, l?, r?))
}

/// Both paths of a compare, as its answer names them.
pub(crate) fn compare_paths(left: &str, right: &str) -> Result<(String, String), BridgeError> {
    Ok((path_segments("path", left, false)?.join("/"), path_segments("right_path", right, false)?.join("/")))
}

/// The comparison of the two secrets as read (none: no such secret), by field name only.
pub(crate) fn compared(left_path: String, right_path: String, l: Option<Secret>, r: Option<Secret>) -> KeyCompare {
    let (lk, rk) = (keys_of(&l), keys_of(&r));
    let empty = BTreeSet::new();
    let (lks, rks) = (lk.as_ref().unwrap_or(&empty), rk.as_ref().unwrap_or(&empty));
    let data = |s: &Option<Secret>| s.as_ref().and_then(|s| s.data.clone()).map(Value::Object).unwrap_or_else(|| Value::Object(Map::new()));
    let mut fields = Vec::new();
    field_statuses("", Some(&data(&l)), Some(&data(&r)), &mut fields);
    KeyCompare {
        path: left_path,
        right_path,
        left_exists: lk.is_some(),
        right_exists: rk.is_some(),
        missing_on_right: lks.difference(rks).cloned().collect(),
        only_on_right: rks.difference(lks).cloned().collect(),
        in_both: lks.intersection(rks).cloned().collect(),
        fields,
    }
}

/// One step of a field path: a name, or `[n]` in a list.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Step {
    Name(String),
    Index(usize),
}

/// `A.b-c.d[0]`: names split by `.`, each with any number of `[n]` after it.
fn steps(field: &str) -> Option<Vec<Step>> {
    let mut steps = Vec::new();
    for part in field.split('.') {
        let (name, mut rest) = part.split_at(part.find('[').unwrap_or(part.len()));
        if name.is_empty() && (steps.is_empty() || rest.is_empty()) {
            return None;
        }
        if !name.is_empty() {
            steps.push(Step::Name(name.to_owned()));
        }
        while !rest.is_empty() {
            let close = rest.find(']')?;
            steps.push(Step::Index(rest.strip_prefix('[')?[..close - 1].parse().ok()?));
            rest = &rest[close + 1..];
        }
    }
    Some(steps)
}

/// The text at `field` in a secret's values. A step into a value that is JSON written as text reads that JSON.
/// The error names the path only, never a value.
pub fn text_at(data: &Map<String, Value>, field: &str) -> Result<Zeroizing<String>, BridgeError> {
    let steps = steps(field).ok_or_else(|| BridgeError::invalid(format!("field {field:?} is not a path like A.b.c[0]")))?;
    let missing = || BridgeError::failed(format!("the secret has nothing at {field}"));
    let mut at = Value::Object(data.clone());
    for step in &steps {
        if let Value::String(text) = &at {
            if let Ok(inner @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(text) {
                at = inner;
            }
        }
        at = match step {
            Step::Name(name) => at.get(name.as_str()),
            Step::Index(i) => at.get(*i),
        }
        .cloned()
        .ok_or_else(missing)?;
    }
    match at {
        Value::String(text) => Ok(Zeroizing::new(text)),
        _ => Err(BridgeError::failed(format!("the value at {field} is not text"))),
    }
}

#[cfg(test)]
mod tests;
