//! The changes the platform makes (PLAN D11): a Deployment's restart and a new Vault secret. Each carries the reason
//! the owner or the AI gave (`reason`, checked here before anything is sent) and an idempotency key; it is sent once,
//! outside the read limits (`client::post`). The same change pressed again while its last answer is not known (no
//! answer at all or none in time, an answer that could not be read, `status` unknown, the platform busy, a server error
//! that does not say nothing ran) is sent again as it was first sent, its key and its first reason included, so the
//! platform gives that first answer instead of making it twice; with another reason it is not sent, and the answer says
//! the first one. Once an answer is known (any other HTTP 200 or 4xx, or a 503 saying nothing ran), the next press is a
//! new change with a new key.
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::capability::{By, Via, REASON_CHARS, RESTART_KINDS, TABLE};
use super::{client, error, route, Link, Target};
use crate::ai_bridge::BridgeError;
use crate::ops::argocd::check_name;
use crate::ops::http::path_segments;
use crate::ops::tools::{mount_of, parse, ArgoResourceArgs, VaultWriteArgs};
use crate::ops::{vault, Places};

/// The reason a change through the platform carries: hidden characters dropped, spaces around trimmed, then 5 to 500
/// Unicode scalar values (the platform's own count), and nothing that reads as a credential (the platform keeps the
/// reason in its audit log).
pub(crate) fn reason(given: Option<&str>) -> Result<String, BridgeError> {
    let cleaned = crate::ai_bridge::clean_prose(given.unwrap_or_default(), usize::MAX);
    let text = cleaned.trim();
    let (min, max, length) = (REASON_CHARS.0, REASON_CHARS.1, text.chars().count());
    if !(min..=max).contains(&length) {
        let mut e = BridgeError::new(
            "REASON_REQUIRED",
            format!("经过平台的修改要写明原因：{min} 到 {max} 个字，现在是 {length} 个。什么都没有发出"),
            format!("A change through the platform needs a reason of {min} to {max} characters; this one has {length}. Nothing was sent"),
            false,
        );
        e.details = Some(Box::new(json!({ "min": min, "max": max, "length": length })));
        return Err(e);
    }
    if crate::ai_bridge::redact::secret_in_prose(text) {
        return Err(BridgeError::new(
            "REASON_HAS_SECRET",
            "原因里像有密码、令牌或密钥：平台会把原因存进它的审计记录，请去掉后再写。什么都没有发出",
            "The reason seems to hold a password, token or key: the platform keeps the reason in its audit log, so leave it out. Nothing was sent",
            false,
        ));
    }
    Ok(text.to_owned())
}

/// The way `name` goes with `args` when it is a change the platform makes (a row of it is `By::Change`): asked before
/// an AI's dialog and again after it. None for any other operation.
pub(crate) fn way_of_change(name: &str, args: &Value, places: &dyn Places) -> Option<Via> {
    TABLE.iter().any(|row| row.op == name && matches!(row.by, By::Change(_))).then(|| route::via_of(name, args, places)).flatten()
}

/// The way a change (or an AI's `vault_read_values`) goes now, asked again after the owner approved it going
/// `approved`: the same, or why it is not sent. A way that can go nowhere now says why (the token expired meanwhile, say); another way is WAY_CHANGED, which
/// names no cause: Settings, a token that expired or a `/me` read again can each move it.
pub(crate) fn still(approved: &Via, now: Option<Via>) -> Result<(), BridgeError> {
    match now {
        Some(now) if &now == approved => Ok(()),
        Some(Via::None(why)) => Err(why),
        _ => Err(BridgeError::new(
            "WAY_CHANGED",
            "确认之后，这次操作要走的路变了（直连或经过平台）：什么都没有发出，请重新发起",
            "After you confirmed, the way this call goes (direct or through the platform) changed: nothing was sent; start again",
            false,
        )),
    }
}

/// How long the platform remembers a key.
const KEY_KEPT: Duration = Duration::from_secs(600);

/// The change (token, 平台环境, endpoint and body without its reason, digested) → the body first sent for it, its key
/// in it, and when, while its answer is not known.
static KEYS: LazyLock<Mutex<HashMap<String, (Value, Instant)>>> = LazyLock::new(Mutex::default);

fn keys() -> std::sync::MutexGuard<'static, HashMap<String, (Value, Instant)>> {
    KEYS.lock().unwrap_or_else(|e| e.into_inner())
}

/// What says nothing of whether a change ran: no answer (in time), an answer that could not be read, `status` unknown,
/// the same key still running (409 `in_progress`), and the 5xx that do not say nothing ran. Any other HTTP 200 (done,
/// failed, partial) and any other 4xx is a known answer, which the platform would give again for the same key; so is a
/// 503 refused before anything ran (every token switched off, PLATFORM_OFF, or `unavailable`'s `nothingRan`), as a 429.
const NOT_KNOWN: [&str; 9] = ["TIMEOUT", "UNREACHABLE", "BAD_RESPONSE", "TOO_LARGE", "UNKNOWN_RESULT", "BUSY", "ARGOCD_UNAVAILABLE", "PLATFORM_UPSTREAM", "SERVER_ERROR"];

/// Whether `e` says nothing of whether the change ran (`NOT_KNOWN`): its key is kept for the next press.
fn not_known(e: &BridgeError) -> bool {
    NOT_KNOWN.contains(&e.code.as_str()) && e.details.as_ref().is_none_or(|d| d["nothingRan"] != true)
}

/// The change `body` makes at `link` through `segments` with this token, whatever its reason: what its key is kept under.
fn identity(t: &Target, link: &Link, segments: &[&str], body: &Value) -> String {
    let mut same = body.clone();
    if let Some(fields) = same.as_object_mut() {
        fields.remove("reason");
    }
    crate::ai_bridge::cache::identity(&["platform change", &super::key_of(&t.address, &t.token), &link.site, &link.project, &link.env, &segments.join("/"), &same.to_string()])
}

/// The body first sent for the change `which` while its answer is not known; `held` when `body` gives another reason.
fn first_sent(keys: &mut HashMap<String, (Value, Instant)>, which: &str, body: &Value) -> Result<Option<Value>, BridgeError> {
    keys.retain(|_, (_, at)| at.elapsed() < KEY_KEPT);
    match keys.get(which) {
        Some((first, _)) if first["reason"] != body["reason"] => Err(held(&first["reason"])),
        first => Ok(first.map(|(first, _)| first.clone())),
    }
}

/// Before an AI's dialog (P4 RECHECK nit): a change `change` would refuse as `held` is refused here, so the owner is
/// never asked to approve what is then not sent. Arguments or a token that make no request are left to the call.
pub(crate) fn held_before(name: &str, args: &Value, places: &dyn Places, link: &Link) -> Result<(), BridgeError> {
    let (Ok(t), Ok((segments, body))) = (places.platform(), request(name, args.clone())) else { return Ok(()) };
    first_sent(&mut keys(), &identity(&t, link, segments, &body), &body).map(drop)
}

/// `body` POSTed to `segments` at `link` with its idempotency key, and the answer's `status` read (`outcome`). While
/// an answer to the same change (whatever its reason) is not known, the body first sent is sent again as it was: a
/// new key, or the same key with another body (409 `idempotency_conflict`), could make the change twice. Such an
/// answer says so, and with which reason (`details.resendsFirst`, `details.reason`); one given another reason then is
/// not sent (`held`): the platform's audit log would keep the first, not the one shown.
async fn change(t: &Target, link: &Link, segments: &[&str], body: Value) -> Result<Value, BridgeError> {
    let which = identity(t, link, segments, &body);
    let sent = {
        let mut keys = keys();
        match first_sent(&mut keys, &which, &body)? {
            Some(first) => first,
            None => {
                let mut body = body;
                body["idempotency_key"] = json!(uuid::Uuid::new_v4().to_string());
                keys.insert(which.clone(), (body.clone(), Instant::now()));
                body
            }
        }
    };
    match client::post(t, link, segments, &sent).await.and_then(|answer| outcome(answer, &sent)) {
        Err(mut e) if not_known(&e) => {
            // The next press sends this first body again, its reason included: the page holds it in the 原因.
            if let Some(details) = e.details.get_or_insert_with(|| Box::new(json!({}))).as_object_mut() {
                details.insert("resendsFirst".into(), json!(true));
                details.insert("reason".into(), sent["reason"].clone());
            }
            Err(e)
        }
        answer => {
            keys().remove(&which);
            answer
        }
    }
}

/// The same change given another reason while the answer to the first is not known: nothing is sent. Sent again with
/// the first reason (`details.reason`, which the page then holds in the 原因 field) it goes as it was first sent.
fn held(first: &Value) -> BridgeError {
    let reason = first.as_str().unwrap_or_default();
    let mut e = BridgeError::new(
        "FIRST_REASON_HELD",
        format!("这项修改上一次的结果还不知道：10 分钟内只能照第一次的样子再发，原因也是第一次写的「{reason}」，这样平台不会做两遍。这次什么都没有发出，再按一次就照第一次的样子发出"),
        format!("The answer to this change last time is not known yet: within 10 minutes it is sent again only as it was first sent, with its first reason, \"{reason}\", so the platform does not make it twice. Nothing was sent this time; send it again with that reason to have it sent as the first time"),
        true,
    );
    e.details = Some(Box::new(json!({ "resendsFirst": true, "reason": reason })));
    e
}

/// What became of one target of a change.
#[derive(Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Done,
    Refused,
    Unknown,
}

/// One target of a change and what the platform made of it: the page's row and the AI's, in one list
/// (`details.targets` of PARTIAL, FAILED and UNKNOWN_RESULT). `code` is the platform's word for a refusal (`reason`,
/// else `error`); `zh` / `en` say the outcome, a refusal's why in plain words.
#[derive(serde::Serialize)]
struct PerTarget {
    name: String,
    kind: Option<String>,
    outcome: Outcome,
    code: Option<String>,
    zh: &'static str,
    en: &'static str,
}

/// The targets the change `body` names: a restart's `targets`, a Vault write's path.
fn sent_targets(body: &Value) -> Vec<Value> {
    match body.get("targets").and_then(Value::as_array) {
        Some(targets) => targets.clone(),
        None => vec![json!({ "path": body["path"] })],
    }
}

/// Every target an answer of `status` says of (`results`), then each one `sent` that none of them names, with what
/// became of it. A row without `ok` (a Vault result) is what `status` says of all; so is a sent target none names when
/// the answer names none at all, while next to rows naming others it is not known. A row naming nothing, when one
/// target was sent, is that target.
fn per_target(status: &str, results: &[Value], sent: &[Value]) -> Vec<PerTarget> {
    let named = |r: &Value| ["name", "path"].iter().any(|k| r.get(*k).and_then(Value::as_str).is_some_and(|t| !t.is_empty()));
    let results: Vec<Cow<Value>> = results
        .iter()
        .map(|r| match (sent, r.as_object()) {
            ([one], Some(fields)) if !named(r) => {
                let mut fields = fields.clone();
                fields.extend(one.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())));
                Cow::Owned(Value::Object(fields))
            }
            _ => Cow::Borrowed(r),
        })
        .collect();
    // A result names a sent target when every field the change named it by is the same.
    let names = |r: &Value, s: &Value| s.as_object().is_some_and(|s| s.iter().all(|(k, v)| r.get(k) == Some(v)));
    let unnamed = if results.is_empty() { status } else { "unknown" };
    let row = |r: &Value, status: &str| {
        let text = |key: &str| r.get(key).and_then(Value::as_str).filter(|t| !t.is_empty()).map(crate::ai_bridge::redact::scrub_text);
        let outcome = match (r.get("ok").and_then(Value::as_bool), status) {
            (Some(true), _) | (None, "done") => Outcome::Done,
            (Some(false), _) | (None, "failed") => Outcome::Refused,
            _ => Outcome::Unknown,
        };
        let code = (outcome == Outcome::Refused).then(|| text("reason").or_else(|| text("error"))).flatten();
        let (zh, en) = match outcome {
            Outcome::Done => ("做成了", "done"),
            Outcome::Unknown => ("平台没有说它做成了没有", "the platform did not say whether it happened"),
            Outcome::Refused => why(code.as_deref().unwrap_or_default()),
        };
        PerTarget { name: text("name").or_else(|| text("path")).unwrap_or_default(), kind: text("kind"), outcome, code, zh, en }
    };
    let missing = sent.iter().filter(|s| !results.iter().any(|r| names(r, s)));
    results.iter().map(|r| row(r, status)).chain(missing.map(|s| row(s, unnamed))).collect()
}

/// A 200's answer to the change `sent`. Done (every target done, as `status` says) is the answer. Otherwise each
/// target with what became of it (`per_target`) under PARTIAL (one refused, another done or not known), FAILED (all
/// refused) or UNKNOWN_RESULT (`status` unknown, a target not known, or a `status` its targets do not bear out): look
/// at the state first; pressing again sends the same change (`change`). Never done while a target was refused or is
/// not known. The sentence only counts: the list says each target.
fn outcome(answer: Value, sent: &Value) -> Result<Value, BridgeError> {
    let status = match answer.get("status").and_then(Value::as_str) {
        Some(status @ ("done" | "partial" | "failed" | "unknown")) => status.to_owned(),
        _ => return Err(error::bad_response("status", "status")),
    };
    let rows = per_target(&status, route::rows(&answer, "results")?, &sent_targets(sent));
    let count = |outcome| rows.iter().filter(|r| r.outcome == outcome).count();
    let (done, refused, unknown) = (count(Outcome::Done), count(Outcome::Refused), count(Outcome::Unknown));
    let mut e = match status.as_str() {
        "done" if refused + unknown == 0 => return Ok(answer),
        _ if status == "unknown" || refused == 0 => unknown_result(),
        _ => {
            // Only "unavailable" is worth pressing again later: nothing was done, and it may be reachable then.
            let retryable = rows.iter().filter(|r| r.outcome == Outcome::Refused).all(|r| r.code.as_deref() == Some("unavailable"));
            if refused == rows.len() {
                BridgeError::new("FAILED", "平台没有做成这项修改", "The platform did not make the change", retryable)
            } else {
                let (zh, en) = if unknown > 0 { (format!("，{unknown} 个不知道做成了没有"), format!(", {unknown} not known")) } else { Default::default() };
                // None done: the head line does not say a part was made.
                let (zh, en) = if done == 0 {
                    (format!("平台没有做成这项修改：{refused} 个没有做成{zh}"), format!("The platform did not make the change: {refused} not done{en}"))
                } else {
                    (format!("平台只做成了一部分：{done} 个做成了，{refused} 个没有做成{zh}"), format!("The platform made only part of the change: {done} done, {refused} not done{en}"))
                };
                BridgeError::new("PARTIAL", zh, en, retryable)
            }
        }
    };
    e.details = Some(Box::new(json!({ "targets": rows })));
    Err(e)
}

/// The platform cannot tell whether the change happened.
fn unknown_result() -> BridgeError {
    BridgeError::new(
        "UNKNOWN_RESULT",
        "平台说不清这次修改做成了没有：请先看一下现在的状态。确实没有做成再按一次：10 分钟内 Penguin 会照第一次的样子再发（同一个编号、同一个原因），平台不会做两遍",
        "The platform cannot tell whether the change happened: look at the current state first. If it did not happen, press again: within 10 minutes Penguin sends it exactly as the first time (the same key and reason), so the platform does not make it twice",
        true,
    )
}

/// What a refused target's word (`reason`, else `error`) means.
fn why(word: &str) -> (&'static str, &'static str) {
    match word {
        "not_in_app" => ("Argo CD 的这个应用里没有它，请核对应用、类型、名字和命名空间", "Argo CD has no such resource in this app; check the app, kind, name and namespace"),
        "not_restartable" => ("这种类型不能重启", "this kind cannot be restarted"),
        "not_found" => ("它不存在", "it does not exist"),
        "argocd_forbidden" => ("Argo CD 拒绝了平台的账号", "Argo CD refused the platform's account"),
        "unavailable" => ("平台连不上 Argo CD，或者它的代理不在线、没有执行，什么都没做", "the platform could not reach Argo CD, or its agent is offline or did not run it; nothing was done"),
        "not_enabled_here" => ("平台没有在这里开放这项修改", "the platform has not enabled this change here"),
        "no_access" => ("平台不让这个令牌做这件事", "the platform does not let this token do this"),
        "not_attempted" => ("平台没有去做它", "the platform did not attempt it"),
        _ => ("没有做成", "it failed"),
    }
}

const RESTART: &[&str] = &["argocd", "restart"];
const WRITE: &[&str] = &["vault", "write"];

/// The endpoint and the body a change `name` sends through the platform for `args`, each part checked.
fn request(name: &str, args: Value) -> Result<(&'static [&'static str], Value), BridgeError> {
    if name == "vault_write" {
        let a: VaultWriteArgs = parse(args)?;
        let reason = reason(a.reason.as_deref())?;
        vault::check_data(&a.data)?;
        let mount = vault::check_mount(mount_of(&a.mount)?)?;
        let path = path_segments("path", &a.path, false)?.join("/");
        // `version` is the KV engine's, as every Vault call through the platform says (`route::KV`).
        return Ok((WRITE, json!({ "cas": 0, "data": a.data, "mount": mount, "path": path, "reason": reason, "version": 2 })));
    }
    if name != "argocd_restart" {
        return Err(BridgeError::internal(format!("{name} is no change the platform makes")));
    }
    let a: ArgoResourceArgs = parse(args)?;
    let reason = reason(a.reason.as_deref())?;
    if !RESTART_KINDS.contains(&a.kind.as_str()) {
        return Err(BridgeError::invalid(format!("the platform restarts only these kinds: {}", RESTART_KINDS.join(", "))));
    }
    let (app, name, namespace) = (check_name("app", &a.app)?, check_name("resource", &a.resource)?, check_name("namespace", &a.namespace)?);
    // A Deployment's group and version are the platform's own: it is named by app, kind, name and namespace.
    Ok((RESTART, json!({ "targets": [{ "app": app, "kind": a.kind, "name": name, "namespace": namespace }], "reason": reason })))
}

/// `argocd_restart` of a Deployment through the platform: `{ "done": true }`, as the direct way answers.
pub(super) async fn restart(t: &Target, link: &Link, args: Value) -> Result<Value, BridgeError> {
    let (segments, body) = request("argocd_restart", args)?;
    change(t, link, segments, body).await?;
    Ok(json!({ "done": true }))
}

/// `vault_write` creating a secret (cas 0) through the platform: `{ "version": n }`, as the direct way answers. One
/// that is there already is CONFLICT, as a direct create of it; where it could not then be changed (that goes direct,
/// and no direct connection is saved) it is refused saying so instead.
pub(super) async fn create(t: &Target, link: &Link, places: &dyn Places, site: &str, env: &str, args: Value) -> Result<Value, BridgeError> {
    let (segments, body) = request("vault_write", args)?;
    match change(t, link, segments, body).await {
        Ok(answer) => answer.pointer("/results/0/version").and_then(Value::as_u64).map(|version| json!({ "version": version })).ok_or_else(|| error::bad_response("results", "results")),
        Err(e) if e.code == "CONFLICT" => Err(exists(places, site, env, e.details.as_ref().and_then(|d| d["currentVersion"].as_u64()))),
        Err(e) => Err(e),
    }
}

/// The secret a create named is there already (version `current` when the platform said it).
fn exists(places: &dyn Places, site: &str, env: &str, current: Option<u64>) -> BridgeError {
    let (zh, en) = current.map(|v| (format!("（第 {v} 版）"), format!(" (version {v})"))).unwrap_or_default();
    match route::way_at(places, "vault_write", site, env, None, current.unwrap_or(1).max(1)) {
        Some(Via::None(why)) if why.code == "NO_DIRECT" => BridgeError::new(
            "NO_DIRECT",
            format!("这个路径上已经有密钥了{zh}，什么都没写：经过平台只能新建，改已有的密钥要直连，而这里未添加直连"),
            format!("A secret is already at this path{en}; nothing was written. Through the platform Penguin only creates secrets, changing one needs a direct connection, and no direct connection is added here"),
            false,
        ),
        // The direct connection is added but cannot be used now: why, after what happened.
        Some(Via::None(mut why)) => {
            why.message_zh = format!("这个路径上已经有密钥了{zh}，什么都没写，改它要直连：{}", why.message_zh);
            why.message_en = format!("A secret is already at this path{en}; nothing was written, and changing it needs the direct connection: {}", why.message_en);
            why
        }
        _ => BridgeError::new(
            "CONFLICT",
            format!("这个路径上已经有密钥了{zh}，什么都没写。请重新读取、对比后再保存"),
            format!("A secret is already at this path{en}; nothing was written. Read it again, review and save"),
            false,
        ),
    }
}

#[cfg(test)]
#[path = "write_tests.rs"]
mod tests;
