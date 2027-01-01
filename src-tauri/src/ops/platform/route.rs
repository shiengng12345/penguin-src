//! The platform's way of the Vault and Argo CD operations (PLAN D7, D8). `try_run` is the ONE statement at the top of
//! `ops::tools::operation`: it asks the capability table which way a call goes at its place and answers the calls
//! that go through the platform, by turning the platform's JSON into the shape the direct parsers already read
//! (`argocd::row_with`, `detail_of`, `pod_detail`, `events_of`, `workload_answer`), so both ways answer one type.
//! What the platform does not give stays empty; nothing is guessed.
//!
//! No call here is `tools::recorded`: that keeps a word for a place's DIRECT address, which a platform call says
//! nothing about.
use chrono::Utc;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::capability::{self, Via};
use super::{client, error, Link, Route, Target};
use crate::ai_bridge::BridgeError;
use crate::ops::argocd::{self, check_name, kube_word};
use crate::ops::http::path_segments;
use crate::ops::tools::{
    mount_of, parse, to_value, ArgoAppArgs, ArgoDiffArgs, ArgoEventsArgs, ArgoLogsArgs, ArgoManifestArgs, ArgoPodArgs, ArgoResourceArgs, ArgoRollbackArgs, ArgoSyncArgs, ArgoWorkloadArgs,
    PlaceArgs, VaultCompareArgs, VaultListArgs, VaultReadArgs, VaultVersionsArgs, VaultWriteArgs,
};
use crate::ops::{check_place, vault, Places};
use crate::sites::Endpoint;

// --- which way ----------------------------------------------------------------------------------------------

/// Which way `op` goes at `site` × `env` (both checked already): the table's row for `kind` and `cas`, the place's
/// route and what the token may do now. None: not a Vault or Argo CD operation. Reads Settings only: no request.
pub(crate) fn way_at(places: &dyn Places, op: &str, site: &str, env: &str, kind: Option<&str>, cas: u64) -> Option<Via> {
    let row = capability::row_of(op, kind, cas)?;
    Some(match places.route(site, env, row.system()) {
        Ok(Route::Direct) => Via::Direct,
        Ok(route) => {
            let direct = match row.system() {
                Endpoint::Vault => places.vault(site, env).map(|_| ()),
                Endpoint::ArgoCd => places.argocd(site, env).map(|_| ()),
            };
            let now = Utc::now();
            capability::via(row, &route, &super::standing(places, now), &direct, now)
        }
        // A route that cannot be read is said: never taken as direct.
        Err(e) => Via::None(e),
    })
}

/// The place a call names, checked as its arm checks it.
fn place_of(args: &Value) -> Option<(String, String)> {
    check_place(args.get("site")?.as_str()?, args.get("env")?.as_str()?).ok()
}

/// `way_at` for a call's own arguments: its place, and `kind` / `cas` where the table asks them. None: not a Vault
/// or Argo CD operation, or no place in the arguments (`vault_compare_keys` names two: `compare`).
pub(crate) fn via_of(name: &str, args: &Value, places: &dyn Places) -> Option<Via> {
    let (site, env) = place_of(args)?;
    // No kind given is as an empty one: the operation itself says what it needs.
    let kind = args.get("kind").and_then(Value::as_str).filter(|kind| !kind.is_empty());
    way_at(places, name, &site, &env, kind, args.get("cas").and_then(Value::as_u64).unwrap_or(0))
}

/// Why `op` cannot run at this place, when it can go neither way. For what reaches a system beside the dispatch
/// (the Vault page's patch preview and apply, the AI's `vault_patch`): they stay direct, and say this instead of
/// "not set" where only the platform is connected.
pub(crate) fn refusal(places: &dyn Places, op: &str, site: &str, env: &str) -> Result<(), BridgeError> {
    match way_at(places, op, site, env, None, 0) {
        Some(Via::None(why)) => Err(why),
        _ => Ok(()),
    }
}

/// The network check's row that says whether `module`'s calls at a place get out (PLAN D13): the app-wide platform
/// row for a call that goes through the platform, the module's own for one that goes direct (at a place routed through
/// the platform, what the platform does not do still goes direct). With no `tool`, or one that can go neither way: the
/// place's route decides.
pub(crate) fn network_module<'a>(places: &dyn Places, tool: Option<&str>, module: &'a str, site: Option<&str>, env: Option<&str>) -> &'a str {
    let kind = match module {
        "vault" => Endpoint::Vault,
        "argocd" => Endpoint::ArgoCd,
        _ => return module,
    };
    let Some((site, env)) = site.zip(env).and_then(|(site, env)| check_place(site, env).ok()) else { return module };
    // shortcut: the check knows the tool, not its arguments: a manifest or events of a kind the platform does not show
    // are judged as those it shows (the platform's row); pass the kind here if that ever refuses a call it should not.
    // Copying a Vault value into Penguin reads it the way `vault_read` goes (RECHECK-2 R2): judged by that row.
    let tool = tool.map(|tool| if tool == "vault_copy_to_keychain" { "vault_read" } else { tool });
    match tool.and_then(|tool| way_at(places, tool, &site, &env, None, 0)) {
        Some(Via::Platform(_)) => "platform",
        Some(Via::Direct) => module,
        _ if matches!(places.route(&site, &env, kind), Ok(Route::Platform(_))) => "platform",
        _ => module,
    }
}

/// ` · 经过平台 · <site> / <project> / <env>` for a call that goes through the platform, else nothing: what the
/// confirm dialog and the audit say right after the place (the audit keeps only the start of a target).
pub(crate) fn said(way: Option<&Via>) -> String {
    match way {
        Some(Via::Platform(link)) => format!(" · 经过平台 · {} / {} / {}", link.site, link.project, link.env),
        _ => String::new(),
    }
}

/// What an answer kept for an AI is kept under when it came through the platform: this way, the platform's address,
/// the token (digested) and the 平台环境, so no other way, address, token or 平台环境 is answered from it.
pub(crate) fn cache_identity(places: &dyn Places, link: &Link) -> Option<String> {
    let t = places.platform().ok()?;
    Some(crate::ai_bridge::cache::identity(&["platform", &t.address, &super::key_of(&t.address, &t.token), &link.site, &link.project, &link.env]))
}

// --- the dispatch -------------------------------------------------------------------------------------------

/// The answer of a call that does not go direct: through the platform, or why neither way. None: the call is its
/// arm's (it goes direct, it is no Vault or Argo CD operation, or its arguments are ones the arm refuses, PLAN D7).
pub(crate) async fn try_run(name: &str, args: &Value, places: &dyn Places) -> Option<Result<Value, BridgeError>> {
    if name == "vault_compare_keys" {
        return Box::pin(compare(args, places)).await;
    }
    let (site, env) = place_of(args)?;
    let link = match via_of(name, args, places)? {
        Via::Direct => {
            // An answer says the way of the call's last operation: an AI's write reads first, each its own way.
            crate::ai_bridge::mark_via(None);
            return None;
        }
        // Bad arguments are the arm's to refuse, in its own words, whatever the way.
        _ if !taken(name, args) => return None,
        Via::None(why) => return Some(Err(why)),
        Via::Platform(link) => link,
    };
    crate::ai_bridge::mark_via(Some("platform"));
    // Boxed where it is made, as `tools::run_one` boxes `operation`: its future is not copied into every frame above.
    Some(Box::pin(routed(name, args.clone(), places, &link, &site, &env)).await)
}

/// Whether `name`'s arm takes `args` (its own argument type, unknown names refused).
fn taken(name: &str, args: &Value) -> bool {
    fn is<T: DeserializeOwned>(args: &Value) -> bool {
        T::deserialize(args).is_ok()
    }
    match name {
        "vault_mounts" | "argocd_list_apps" => is::<PlaceArgs>(args),
        "vault_list" => is::<VaultListArgs>(args),
        "vault_read" => is::<VaultReadArgs>(args),
        // Its own stricter check, the one the owner's dialog was shown for.
        "vault_read_values" => crate::ops::tools::values_args(args.clone()).is_ok(),
        "vault_versions" | "vault_delete" | "vault_undelete" | "vault_destroy" => is::<VaultVersionsArgs>(args),
        "vault_write" => is::<VaultWriteArgs>(args),
        "vault_patch" => is::<vault::patch::PatchArgs>(args),
        "argocd_app" | "argocd_history" => is::<ArgoAppArgs>(args),
        "argocd_diff" => is::<ArgoDiffArgs>(args),
        "argocd_pod" | "argocd_restart_pod" => is::<ArgoPodArgs>(args),
        "argocd_workload" => is::<ArgoWorkloadArgs>(args),
        "argocd_events" => is::<ArgoEventsArgs>(args),
        "argocd_logs" => is::<ArgoLogsArgs>(args),
        "argocd_sync" => is::<ArgoSyncArgs>(args),
        "argocd_sync_resource" | "argocd_restart" => is::<ArgoResourceArgs>(args),
        "argocd_rollback" => is::<ArgoRollbackArgs>(args),
        "argocd_manifest" | "argocd_links" => is::<ArgoManifestArgs>(args),
        _ => false,
    }
}

/// One operation through the platform at the 平台环境 `link` (the place `site` × `env` is linked to it).
async fn routed(name: &str, args: Value, places: &dyn Places, link: &Link, site: &str, env: &str) -> Result<Value, BridgeError> {
    let t = &places.platform()?;
    // A workload's events have their own feature: read through the platform only where the token has it here.
    let events_too = || matches!(way_at(places, "argocd_events", site, env, None, 0), Some(Via::Platform(_)));
    let answer = async move { match name {
        "vault_mounts" => to_value(mounts(t, link).await?),
        "vault_list" => {
            let a: VaultListArgs = parse(args)?;
            to_value(list(t, link, mount_of(&a.mount)?, a.path.as_deref().unwrap_or("")).await?)
        }
        "vault_read" => {
            let a: VaultReadArgs = parse(args)?;
            to_value(read(t, link, mount_of(&a.mount)?, &a.path, a.version).await?)
        }
        "vault_versions" => {
            let a: VaultVersionsArgs = parse(args)?;
            to_value(versions(t, link, mount_of(&a.mount)?, &a.path).await?)
        }
        "vault_read_values" => {
            let a = crate::ops::tools::values_args(args)?;
            let secret = to_value(read(t, link, mount_of(&a.mount)?, &a.path, a.version).await?)?;
            crate::ops::tools::picked_values(&secret, &a.keys)
        }
        "argocd_list_apps" => to_value(list_apps(t, link).await?),
        "argocd_app" => {
            let a: ArgoAppArgs = parse(args)?;
            to_value(app(t, link, &a.app, events_too()).await?)
        }
        "argocd_history" => {
            let a: ArgoAppArgs = parse(args)?;
            to_value(history(t, link, &a.app).await?)
        }
        "argocd_pod" => {
            let a: ArgoPodArgs = parse(args)?;
            to_value(pod(t, link, &a.app, &a.pod, &a.namespace).await?)
        }
        "argocd_workload" => {
            let a: ArgoWorkloadArgs = parse(args)?;
            workload(t, link, &a.app, &a.kind, &a.resource, &a.namespace, events_too()).await
        }
        "argocd_events" => {
            let a: ArgoEventsArgs = parse(args)?;
            to_value(events(t, link, &a.app, &a.resource, &a.namespace, a.kind.as_deref(), a.uid.as_deref()).await?)
        }
        "argocd_logs" => {
            let a: ArgoLogsArgs = parse(args)?;
            let lines = logs(t, link, &a.app, &a.pod, a.namespace.as_deref(), a.container.as_deref(), a.tail_lines.unwrap_or(500)).await?;
            to_value(argocd::newest_within(lines, a.before.as_deref(), argocd::LOG_BYTES)?)
        }
        "argocd_manifest" => {
            let a: ArgoManifestArgs = parse(args)?;
            manifest(t, link, &a).await
        }
        "argocd_restart" => super::write::restart(t, link, args).await,
        "vault_write" => super::write::create(t, link, places, site, env, args).await,
        // A row the table sends through the platform with no way here: said, never taken direct.
        _ => Err(BridgeError::internal(format!("{name} has no way through the platform"))),
    } }
    .await;
    super::noted(places, t, answer)
}

/// `vault_compare_keys`: each side is read the way a read goes at its own place; a side the platform masked is refused.
/// None: both direct (its arm).
async fn compare(args: &Value, places: &dyn Places) -> Option<Result<Value, BridgeError>> {
    let a: VaultCompareArgs = parse(args.clone()).ok()?;
    let (ls, le) = check_place(&a.left.site, &a.left.env).ok()?;
    let (rs, re) = check_place(&a.right.site, &a.right.env).ok()?;
    let (left, right) = (way_at(places, "vault_compare_keys", &ls, &le, None, 0)?, way_at(places, "vault_compare_keys", &rs, &re, None, 0)?);
    if left == Via::Direct && right == Via::Direct {
        return None;
    }
    if [&left, &right].iter().any(|way| matches!(way, Via::Platform(_))) {
        crate::ai_bridge::mark_via(Some("platform"));
    }
    Some(
        async {
            let (lm, rm) = (mount_of(&a.mount)?, mount_of(a.right_mount.as_deref().unwrap_or(&a.mount))?);
            let right_path = a.right_path.as_deref().unwrap_or(&a.path);
            let (said_left, said_right) = vault::compare_paths(&a.path, right_path)?;
            let (l, r) = tokio::join!(side(places, &left, &ls, &le, lm, &a.path), side(places, &right, &rs, &re, rm, right_path));
            let (l, r) = (l?, r?);
            // `*******` on a side says nothing of its values: no comparison is made of it (PLAN D7).
            if let Some((site, env)) = [(&l, &ls, &le), (&r, &rs, &re)].into_iter().find(|(s, ..)| s.as_ref().is_some_and(|s| s.masked)).map(|(_, site, env)| (site, env)) {
                return Err(masked_side(site, env));
            }
            to_value(vault::compared(said_left, said_right, l, r))
        }
        .await,
    )
}

/// A compare side whose values the platform showed as `*******` (a 平台环境 that only lets them be viewed).
fn masked_side(site: &str, env: &str) -> BridgeError {
    BridgeError::new(
        "PLATFORM_MASKED",
        format!("平台只给看：{site} × {env} 的密钥值显示为 *******，不是真正的值，不能对比"),
        format!("The platform only lets {site} × {env} be viewed: its secret values show as *******, not the real ones, so they cannot be compared"),
        false,
    )
}

/// One side of a compare, read the way it goes.
async fn side(places: &dyn Places, way: &Via, site: &str, env: &str, mount: &str, path: &str) -> Result<Option<vault::Secret>, BridgeError> {
    match way {
        Via::Direct => vault::read(&places.vault(site, env)?, mount, path, None).await,
        Via::Platform(link) => {
            let t = places.platform()?;
            super::noted(places, &t, read(&t, link, mount, path, None).await)
        }
        Via::None(why) => Err(why.clone()),
    }
}

// --- the platform's JSON ------------------------------------------------------------------------------------

fn text(v: &Value, pointer: &str) -> String {
    v.pointer(pointer).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// The list at `key`. The platform writes an empty one as `[]`, as null or not at all; anything else there is not
/// its answer.
pub(super) fn rows<'a>(answer: &'a Value, key: &str) -> Result<&'a [Value], BridgeError> {
    match answer.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(list)) => Ok(list),
        Some(_) => Err(error::bad_response(key, key)),
    }
}

// --- Vault --------------------------------------------------------------------------------------------------

/// The KV engine the platform is told for every Vault call: Penguin works on version 2 mounts. (A secret's own
/// version is `vault_version`.)
const KV: (&str, &str) = ("version", "2");

/// The 平台环境's mounts, with the folders its token is limited to there (`prefixes`; none: nothing is limited).
async fn mounts_answer(t: &Target, link: &Link) -> Result<Value, BridgeError> {
    client::get(t, link, &["vault", "mounts"], &[]).await
}

async fn mounts(t: &Target, link: &Link) -> Result<Vec<vault::Mount>, BridgeError> {
    let answer = mounts_answer(t, link).await?;
    let mut out: Vec<vault::Mount> = rows(&answer, "mounts")?
        .iter()
        .map(|m| vault::Mount {
            path: text(m, "/mount").trim_end_matches('/').to_owned(),
            // A number from the platform, text in Penguin; a mount without one is version 1, as Vault's own.
            version: match m.get("version") {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(text)) => text.clone(),
                _ => "1".to_owned(),
            },
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// The names under a folder, sub-folders ending with `/`, as `vault::list` gives them.
async fn list(t: &Target, link: &Link, mount: &str, path: &str) -> Result<Vec<String>, BridgeError> {
    let mount = vault::check_mount(mount)?;
    let parts = path_segments("path", path, true)?;
    let folder = |name: &str| if name.ends_with('/') { name.to_owned() } else { format!("{name}/") };
    let mut names: Vec<String> = Vec::new();
    if parts.is_empty() {
        // The root of a 平台环境 limited to some folders: the platform refuses to list it, and those folders are all
        // that is there.
        names = rows(&mounts_answer(t, link).await?, "prefixes")?.iter().filter_map(Value::as_str).map(folder).collect();
    }
    if names.is_empty() {
        // A folder is asked with a slash after each part; the root is nothing.
        let asked: String = parts.iter().map(|part| format!("{part}/")).collect();
        let answer = client::get(t, link, &["vault", "list"], &[("mount", mount.as_str()), KV, ("path", asked.as_str())]).await?;
        names = rows(&answer, "dirs")?.iter().filter_map(Value::as_str).map(folder).collect();
        names.extend(rows(&answer, "keys")?.iter().filter_map(Value::as_str).map(str::to_owned));
    }
    // Folders first, then secrets, each by name.
    names.sort_by_key(|name| (!name.ends_with('/'), name.to_ascii_lowercase()));
    Ok(names)
}

/// One secret (latest, or `version`). `masked` says the values are `*******`, not the secret's own. None: no such
/// secret or version, or a deleted one (the platform answers them alike).
pub(crate) async fn read(t: &Target, link: &Link, mount: &str, path: &str, version: Option<u64>) -> Result<Option<vault::Secret>, BridgeError> {
    let mount = vault::check_mount(mount)?;
    let path = path_segments("path", path, false)?.join("/");
    let version = version.map(|v| v.to_string());
    let mut query = vec![("mount", mount.as_str()), KV, ("path", path.as_str())];
    if let Some(version) = &version {
        query.push(("vault_version", version.as_str()));
    }
    let answer = match client::get(t, link, &["vault", "read"], &query).await {
        Ok(answer) => answer,
        Err(e) if e.code == "NOT_FOUND" => return Ok(None),
        Err(e) => return Err(e),
    };
    let Some(Value::Object(data)) = answer.get("data") else { return Err(error::bad_response("data", "data")) };
    Ok(Some(vault::Secret {
        data: Some(data.clone()),
        version: answer.get("version").and_then(Value::as_u64).unwrap_or(0),
        // The platform gives neither; a deleted version is not read at all (above).
        created_time: None,
        deleted: false,
        destroyed: false,
        masked: flag(&answer, "masked"),
        path,
    }))
}

/// The secret's versions, newest first. None: no such secret (the platform lists no version).
async fn versions(t: &Target, link: &Link, mount: &str, path: &str) -> Result<Option<vault::Versions>, BridgeError> {
    let mount = vault::check_mount(mount)?;
    let path = path_segments("path", path, false)?.join("/");
    let answer = client::get(t, link, &["vault", "versions"], &[("mount", mount.as_str()), KV, ("path", path.as_str())]).await?;
    let mut versions: Vec<vault::VersionInfo> = rows(&answer, "versions")?
        .iter()
        .map(|v| vault::VersionInfo {
            version: v.get("version").and_then(Value::as_u64).unwrap_or(0),
            created_time: v.get("created_at").and_then(Value::as_str).filter(|at| !at.is_empty()).map(str::to_owned),
            // The platform says a version is deleted, not when.
            deletion_time: None,
            destroyed: flag(v, "destroyed"),
            deleted: flag(v, "deleted"),
        })
        .collect();
    versions.sort_by_key(|v| std::cmp::Reverse(v.version));
    let Some(newest) = versions.first() else { return Ok(None) };
    Ok(Some(vault::Versions { path, current_version: newest.version, updated_time: None, versions }))
}

// --- Argo CD ------------------------------------------------------------------------------------------------

/// The platform's app (a row of its list, or `app` of its detail) with its resources, in Argo CD's own shape, which
/// `argocd::row_with` and `detail_of` read. What the platform does not give is not there (read as empty).
fn app_shape(app: &Value, resources: Vec<Value>) -> Value {
    // The list gives the last operation's phase alone, the detail the operation.
    let operation = match app.get("operation").filter(|op| op.is_object()) {
        Some(op) => json!({ "phase": op.get("phase"), "message": op.get("message"), "finishedAt": op.get("finished_at") }),
        None => json!({ "phase": app.get("operation_phase") }),
    };
    let mut out = json!({
        "metadata": { "name": app.get("name") },
        "spec": {
            "destination": { "namespace": app.get("namespace") },
            "source": { "repoURL": app.pointer("/source/repo_url"), "path": app.pointer("/source/path"), "targetRevision": app.pointer("/source/target_revision") },
        },
        "status": {
            "health": { "status": app.get("health") },
            "sync": { "status": app.get("sync"), "revision": app.get("sync_revision") },
            "operationState": operation,
            "conditions": app.get("conditions"),
            "resources": resources,
        },
    });
    if flag(app, "auto_sync") {
        out["spec"]["syncPolicy"] = json!({ "automated": {} });
    }
    out
}

/// The platform's resource rows as Argo CD's `status.resources`. A row has no group and no health message: both come
/// from the tree's node of that kind, name and namespace, when the tree was read and has it; the message only while
/// the node says the same health as the row (the two are read apart: a message of another state explains nothing).
fn resource_shapes(resources: &[Value], tree: &Value) -> Vec<Value> {
    let nodes = tree.get("nodes").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    resources
        .iter()
        .map(|r| {
            let node = nodes.iter().find(|n| ["/kind", "/name", "/namespace"].iter().all(|key| text(n, key) == text(r, key)));
            let message = node.filter(|n| text(n, "/health/status") == text(r, "/health")).and_then(|n| n.pointer("/health/message"));
            json!({
                "group": node.and_then(|n| n.get("group")),
                "kind": r.get("kind"),
                "namespace": r.get("namespace"),
                "name": r.get("name"),
                "health": { "status": r.get("health"), "message": message },
                "status": r.get("sync"),
            })
        })
        .collect()
}

/// `app` of the platform's detail answer.
fn about(detail: &Value) -> Result<&Value, BridgeError> {
    detail.get("app").filter(|app| app.is_object()).ok_or_else(|| error::bad_response("app", "app"))
}

/// Every app of the 平台环境, problems first, from ONE read: the platform's list has each app's revision and no
/// resources, and nothing is read app by app (PLAN D9), so a sentence has no counts and a failed sync no reason.
async fn list_apps(t: &Target, link: &Link) -> Result<Vec<argocd::AppRow>, BridgeError> {
    let answer = client::get(t, link, &["argocd", "apps"], &[]).await?;
    let mut out: Vec<argocd::AppRow> = rows(&answer, "apps")?.iter().map(|app| argocd::row_with(&app_shape(app, Vec::new()), false)).collect();
    out.sort_by(|a, b| (argocd::level_rank(a.verdict.level), &a.name).cmp(&(argocd::level_rank(b.verdict.level), &b.name)));
    Ok(out)
}

/// One app: its detail, tree and history (three reads at once), and while it rolls out, what blocks its workloads
/// (`events_too`: their events may be read here).
async fn app(t: &Target, link: &Link, name: &str, events_too: bool) -> Result<argocd::AppDetail, BridgeError> {
    let name = check_name("app", name)?;
    let (at, tree_at) = (["argocd", "apps", name.as_str()], ["argocd", "apps", name.as_str(), "resource-tree"]);
    let (detail, tree, history) = tokio::join!(client::get(t, link, &at, &[]), client::get(t, link, &tree_at, &[]), history(t, link, &name));
    let detail = detail?;
    // As the direct way: the tree adds the pods and the relationship view; an app without one still shows.
    let tree = tree.unwrap_or(Value::Null);
    // The platform lists only the kinds it shows: not the whole app (`argocd::verdict`).
    let shape = app_shape(about(&detail)?, resource_shapes(rows(&detail, "resources")?, &tree));
    let mut out = argocd::detail_of(&shape, &tree, &name, history?, false);
    let moving = if events_too { argocd::moving(&out) } else { Vec::new() };
    let read = futures::future::join_all(moving.iter().map(|r| {
        let name = &name;
        // Its own short limit, the wait for a turn included: a slow read leaves the plain verdict.
        async move { tokio::time::timeout(argocd::SIDE_READ, events(t, link, name, &r.name, &r.namespace, Some(&r.kind), None)).await.unwrap_or_else(|_| Ok(Vec::new())) }
    }))
    .await;
    argocd::block(&mut out, &moving, read);
    Ok(out)
}

/// The app's deployments, newest first as the platform lists them: not turned around (Argo CD's own list is oldest
/// first).
pub(crate) async fn history(t: &Target, link: &Link, name: &str) -> Result<Vec<argocd::HistoryEntry>, BridgeError> {
    let name = check_name("app", name)?;
    let answer = client::get(t, link, &["argocd", "apps", name.as_str(), "history"], &[]).await?;
    Ok(rows(&answer, "history")?
        .iter()
        .map(|h| argocd::history_entry(&json!({ "id": h.get("id"), "revision": h.get("revision"), "deployedAt": h.get("deployed_at"), "source": { "repoURL": h.pointer("/source/repo"), "path": h.pointer("/source/path") } })))
        .collect())
}

/// One resource as it runs now: the platform's `manifest` (a JSON object), and whether it masked values in it
/// (`masked`) or left environment values out (`env_hidden`).
async fn live(t: &Target, link: &Link, app: &str, query: &[(&str, &str)]) -> Result<(Value, bool, bool), BridgeError> {
    let answer = client::get(t, link, &["argocd", "apps", app, "resource"], query).await?;
    match answer.get("manifest") {
        Some(manifest) if manifest.is_object() => Ok((manifest.clone(), flag(&answer, "masked"), flag(&answer, "env_hidden"))),
        _ => Err(error::bad_response("manifest", "manifest")),
    }
}

async fn pod(t: &Target, link: &Link, name: &str, pod: &str, namespace: &str) -> Result<argocd::PodDetail, BridgeError> {
    let (name, pod, namespace) = (check_name("app", name)?, check_name("pod", pod)?, check_name("namespace", namespace)?);
    // A Pod is of the core group: the platform takes its version and no group.
    let (manifest, ..) = live(t, link, &name, &[("kind", "Pod"), ("version", "v1"), ("name", pod.as_str()), ("namespace", namespace.as_str())]).await?;
    Ok(argocd::pod_detail(&manifest, &pod, &namespace))
}

/// A resource's live manifest for the owner's screen, as `argocd::manifest` shows it. What the platform hid is said
/// beside the manifest's own keys, and only when it did: `masked: true`, `envHidden: true`.
async fn manifest(t: &Target, link: &Link, a: &ArgoManifestArgs) -> Result<Value, BridgeError> {
    let (name, resource) = (check_name("app", &a.app)?, check_name("resource", &a.resource)?);
    let (kind, group, version) = (kube_word("kind", &a.kind, &[])?, kube_word("group", &a.group, &['.', '-'])?, kube_word("version", &a.version, &[])?);
    let namespace = if a.namespace.is_empty() { String::new() } else { check_name("namespace", &a.namespace)? };
    let mut query = vec![("kind", kind.as_str()), ("version", version.as_str()), ("name", resource.as_str())];
    // The core group is no group to the platform; a resource of no namespace has none.
    for (key, value) in [("group", &group), ("namespace", &namespace)] {
        if !value.is_empty() {
            query.push((key, value.as_str()));
        }
    }
    let (live, masked, env_hidden) = live(t, link, &name, &query).await?;
    let mut shown = argocd::shown(live, &kind);
    if masked {
        shown["masked"] = json!(true);
    }
    if env_hidden {
        shown["envHidden"] = json!(true);
    }
    Ok(shown)
}

/// Kubernetes events about one resource of the app, newest first. The platform asks the resource's kind (Argo CD
/// finds it by name in the tree): a call without one is refused here.
async fn events(t: &Target, link: &Link, name: &str, resource: &str, namespace: &str, kind: Option<&str>, uid: Option<&str>) -> Result<Vec<argocd::Event>, BridgeError> {
    let (name, resource, namespace) = (check_name("app", name)?, check_name("resource", resource)?, check_name("namespace", namespace)?);
    let uid = argocd::check_uid(uid)?;
    let Some(kind) = kind.filter(|kind| !kind.is_empty()) else {
        return Err(BridgeError::new(
            "INVALID_ARGS",
            "参数不对：这里的事件经过平台读取，要给出资源的种类（kind，如 Pod、Deployment、ReplicaSet）",
            "invalid arguments: kind is required here: events are read through the platform, which asks the resource's kind (Pod, Deployment, ReplicaSet…)",
            false,
        ));
    };
    let kind = kube_word("kind", kind, &[])?;
    let mut query = vec![("namespace", namespace.as_str()), ("name", resource.as_str()), ("kind", kind.as_str())];
    if let Some(uid) = uid {
        query.push(("uid", uid));
    }
    let answer = client::get(t, link, &["argocd", "apps", name.as_str(), "events"], &query).await?;
    let items: Vec<Value> = rows(&answer, "events")?
        .iter()
        .map(|e| json!({ "type": e.get("type"), "reason": e.get("reason"), "message": e.get("message"), "count": e.get("count"), "firstTimestamp": e.get("first_ts"), "lastTimestamp": e.get("last_ts") }))
        .collect();
    Ok(argocd::events_of(&json!({ "items": items })))
}

/// The time the platform gives an entry that is not a log line.
const NO_TIME: &str = "0001-01-01T00:00:00Z";

/// The last `tail` lines of one pod (and container) of the app.
async fn logs(t: &Target, link: &Link, name: &str, pod_name: &str, namespace: Option<&str>, container: Option<&str>, tail: u32) -> Result<Vec<argocd::LogLine>, BridgeError> {
    let (name, pod_name) = (check_name("app", name)?, check_name("pod", pod_name)?);
    let container = container.filter(|c| !c.is_empty()).map(|c| check_name("container", c)).transpose()?;
    // The platform asks the pod's namespace; none given means the app's own (one more read, kept a few seconds).
    let namespace = match namespace.filter(|ns| !ns.is_empty()) {
        Some(ns) => check_name("namespace", ns)?,
        None => text(&client::get(t, link, &["argocd", "apps", name.as_str()], &[]).await?, "/app/namespace"),
    };
    let tail = tail.clamp(1, argocd::MAX_LOG_LINES).to_string();
    let mut query = vec![("app", name.as_str()), ("namespace", namespace.as_str()), ("pod", pod_name.as_str()), ("tail_lines", tail.as_str())];
    if let Some(container) = &container {
        query.push(("container", container.as_str()));
    }
    let answer = client::get(t, link, &["argocd", "logs"], &query).await?;
    let entries = rows(&answer, "entries")?;
    // In place of logs the platform passes Kubernetes' own answer on as ONE entry at the zero time: an error, never a
    // log line (PLAN D8).
    if let [only] = entries {
        if text(only, "/time") == NO_TIME {
            let said = text(only, "/text");
            if argocd::not_logs(container.as_deref(), &said, None).is_some() {
                // Penguin's own two outcomes (a wrong container name, one not started), with the pod's containers
                // when they read.
                let detail = pod(t, link, &name, &pod_name, &namespace).await.ok();
                if let Some(e) = argocd::not_logs(container.as_deref(), &said, detail.as_ref()) {
                    return Err(e);
                }
            }
            return Err(BridgeError::new("NO_LOGS", format!("平台没有给出日志，只说：{said}"), format!("The platform gave no log lines, only this: {said}"), false));
        }
    }
    Ok(entries.iter().map(|e| argocd::LogLine { content: argocd::plain_line(&text(e, "/text")), time: text(e, "/time") }).collect())
}

/// `argocd_workload`: how a Rollout / Deployment / StatefulSet stands now, from the app's own rows, the workload's
/// live manifest (read, never returned) and its events (`events_too`: they may be read here).
async fn workload(t: &Target, link: &Link, app: &str, kind: &str, resource: &str, namespace: &str, events_too: bool) -> Result<Value, BridgeError> {
    argocd::check_workload_kind(kind)?;
    let (name, resource) = (check_name("app", app)?, check_name("resource", resource)?);
    let detail = client::get(t, link, &["argocd", "apps", name.as_str()], &[]).await?;
    // No tree is read for it: a row's health message stays empty.
    let shape = app_shape(about(&detail)?, resource_shapes(rows(&detail, "resources")?, &Value::Null));
    let (managed, namespace) = argocd::workload_row(&shape, &name, kind, &resource, namespace)?;
    let namespace = check_name("namespace", &namespace)?;
    let (group, version) = argocd::workload::api_of(kind);
    let live = if managed.as_ref().is_some_and(|r| r.health == "Missing") {
        None
    } else {
        // A read the platform could not make is an error, not "deleted": only "not found" says the workload is gone.
        match live(t, link, &name, &[("kind", kind), ("group", group), ("version", version), ("name", resource.as_str()), ("namespace", namespace.as_str())]).await {
            Ok((live, ..)) => Some(live),
            Err(e) if e.code == "NOT_FOUND" => None,
            Err(e) => return Err(e),
        }
    };
    let seen = if events_too { events(t, link, &name, &resource, &namespace, Some(kind), None).await.unwrap_or_default() } else { Vec::new() };
    Ok(argocd::workload_answer(kind, &resource, &namespace, managed.as_ref(), live.as_ref(), &seen))
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
