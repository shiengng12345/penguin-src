//! Which way each Vault and Argo CD operation goes at a place (PLAN D6): ONE table (`TABLE`) and ONE rule over it
//! (`via`). The dispatch, the pages (`ops_capabilities`) and the AI read it; nothing else decides.
//!
//! - A 直连 system: every operation goes direct, as before.
//! - A system 经过平台: an operation the platform does goes through it when the linked 平台环境 gives the token that
//!   feature (a change also needs the token's 允许修改); one it does not do, or does not allow, goes direct when a
//!   direct connection is saved there, else it is refused saying why. This is the table's decision, never a fallback
//!   after a failed call.
//! - An expired or refused token stops every operation the platform would do: never silently direct.
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use super::{Link, Me, Route, TokenState};
use crate::ai_bridge::BridgeError;
use crate::ops::{check_place, Places};
use crate::sites::Endpoint;

/// The kinds whose manifest and events the platform shows.
pub const SHOWN_KINDS: [&str; 8] = ["Pod", "Deployment", "ReplicaSet", "Rollout", "RestateDeployment", "StatefulSet", "Job", "CronJob"];
/// The kinds the platform restarts (widening it is this line, after a live check).
pub const RESTART_KINDS: [&str; 1] = ["Deployment"];
/// A change through the platform carries a reason this many Unicode scalar values long, at least and at most (D11).
pub const REASON_CHARS: (usize, usize) = (5, 500);

/// Which calls of an operation a row is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Of {
    Any,
    /// A resource of one of these kinds (a call that names none counts here: the operation itself refuses it).
    Kinds(&'static [&'static str]),
    /// A resource of any other kind.
    OtherKinds(&'static [&'static str]),
    /// `vault_write` creating a secret (`cas` 0).
    New,
    /// `vault_write` replacing one (`cas` above 0): a whole overwrite, not verified through the platform.
    Existing,
}

impl Of {
    fn covers(self, kind: Option<&str>, cas: u64) -> bool {
        match self {
            Of::Any => true,
            Of::Kinds(kinds) => kind.is_none_or(|kind| kinds.contains(&kind)),
            Of::OtherKinds(kinds) => kind.is_some_and(|kind| !kinds.contains(&kind)),
            Of::New => cas == 0,
            Of::Existing => cas > 0,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Of::Any => "any",
            Of::Kinds(_) => "kinds",
            Of::OtherKinds(_) => "otherKinds",
            Of::New => "new",
            Of::Existing => "existing",
        }
    }
}

/// What the platform does for a row: a read or a change, each allowed by one `/me` feature, or nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    Read(&'static str),
    Change(&'static str),
    DirectOnly,
}

#[derive(Debug)]
pub struct Row {
    pub op: &'static str,
    pub of: Of,
    pub by: By,
}

const fn row(op: &'static str, of: Of, by: By) -> Row {
    Row { op, of, by }
}

use By::{Change, DirectOnly, Read};
use Of::{Any, Existing, Kinds, New, OtherKinds};

pub const TABLE: &[Row] = &[
    row("argocd_list_apps", Any, Read("argocd_read")),
    row("argocd_app", Any, Read("argocd_read")),
    row("argocd_pod", Any, Read("argocd_read")),
    row("argocd_workload", Any, Read("argocd_read")),
    row("argocd_history", Any, Read("argocd_read")),
    row("argocd_manifest", Kinds(&SHOWN_KINDS), Read("argocd_read")),
    row("argocd_manifest", OtherKinds(&SHOWN_KINDS), DirectOnly),
    row("argocd_events", Kinds(&SHOWN_KINDS), Read("argocd_events")),
    row("argocd_events", OtherKinds(&SHOWN_KINDS), DirectOnly),
    row("argocd_logs", Any, Read("argocd_logs")),
    row("argocd_restart", Kinds(&RESTART_KINDS), Change("argocd_restart")),
    row("argocd_restart", OtherKinds(&RESTART_KINDS), DirectOnly),
    row("argocd_diff", Any, DirectOnly),
    row("argocd_links", Any, DirectOnly),
    row("argocd_sync", Any, DirectOnly),
    row("argocd_sync_resource", Any, DirectOnly),
    row("argocd_rollback", Any, DirectOnly),
    row("argocd_restart_pod", Any, DirectOnly),
    row("vault_mounts", Any, Read("vault_read")),
    row("vault_list", Any, Read("vault_read")),
    row("vault_read", Any, Read("vault_read")),
    // The AI's values of chosen keys go the way vault_read goes, so the keys it lists are the keys it can ask for
    // (PORT-NOTES §2.2); a value the platform masks is refused, never handed on (`tools::picked_values`).
    row("vault_read_values", Any, Read("vault_read")),
    row("vault_versions", Any, Read("vault_read")),
    // Each side is read as vault_read reads it (a side the platform masks is refused: `route::compare`).
    row("vault_compare_keys", Any, Read("vault_read")),
    row("vault_write", New, Change("vault_edit")),
    row("vault_write", Existing, DirectOnly),
    row("vault_patch", Any, DirectOnly),
    row("vault_delete", Any, DirectOnly),
    row("vault_undelete", Any, DirectOnly),
    row("vault_destroy", Any, DirectOnly),
];

impl Row {
    pub fn system(&self) -> Endpoint {
        if self.op.starts_with("vault_") {
            Endpoint::Vault
        } else {
            Endpoint::ArgoCd
        }
    }
}

/// The row of one call: `kind` the resource kind it acts on (none given: as a kind the platform shows), `cas`
/// vault_write's (0 for any other operation). None: not a Vault or Argo CD operation.
pub fn row_of(op: &str, kind: Option<&str>, cas: u64) -> Option<&'static Row> {
    TABLE.iter().find(|row| row.op == op && row.of.covers(kind, cas))
}

/// Which way a call goes.
#[derive(Debug, Clone, PartialEq)]
pub enum Via {
    Platform(Link),
    Direct,
    /// Neither: why (zh + en).
    None(BridgeError),
}

impl Via {
    pub fn word(&self) -> &'static str {
        match self {
            Via::Platform(_) => "platform",
            Via::Direct => "direct",
            Via::None(_) => "none",
        }
    }
}

/// The way `row` goes at a place whose system takes `route`. `me`: what the token may do now (`super::standing`);
/// `direct`: whether the place's direct connection is saved (its address and credential, no call made).
pub fn via(row: &Row, route: &Route, me: &Result<Me, BridgeError>, direct: &Result<(), BridgeError>, now: DateTime<Utc>) -> Via {
    let Route::Platform(link) = route else { return Via::Direct };
    let (feature, change) = match row.by {
        By::DirectOnly => return direct_or(direct, not_done()),
        By::Read(feature) => (feature, false),
        By::Change(feature) => (feature, true),
    };
    let me = match me {
        Ok(me) => me,
        Err(e) => return Via::None(e.clone()),
    };
    if super::TokenState::ended(me.expires(), now) {
        return Via::None(super::error::token_expired());
    }
    if !me.scopes.iter().any(|scope| link.is(scope) && scope.features.iter().any(|f| f == feature)) {
        return direct_or(direct, not_allowed());
    }
    if change && !me.token.can_write {
        return direct_or(direct, view_only());
    }
    Via::Platform(link.clone())
}

/// Direct when the place's direct connection is saved; `otherwise` when it is not (NOT_CONFIGURED, NO_CREDENTIALS);
/// any other reason it cannot be used is said as it is.
fn direct_or(direct: &Result<(), BridgeError>, otherwise: BridgeError) -> Via {
    match direct {
        Ok(()) => Via::Direct,
        Err(e) if matches!(e.code.as_str(), "NOT_CONFIGURED" | "NO_CREDENTIALS") => Via::None(otherwise),
        Err(e) => Via::None(e.clone()),
    }
}

fn not_done() -> BridgeError {
    BridgeError::new(
        "NO_DIRECT",
        "平台不做这件事，而这里未添加直连：要做它，请到 设置 › 连接与凭据 给这个地方添加直连",
        "The platform does not do this, and no direct connection is added here: to do it, add this place's direct connection in Settings › Connections and credentials",
        false,
    )
}

fn not_allowed() -> BridgeError {
    BridgeError::new(
        "PLATFORM_NOT_ALLOWED",
        "平台不允许这个令牌在这个平台环境做这件事，而这里未添加直连",
        "The platform does not allow this token to do this in this platform environment, and no direct connection is added here",
        false,
    )
}

fn view_only() -> BridgeError {
    BridgeError::new(
        "PLATFORM_NOT_ALLOWED",
        "这个平台令牌只能查看（做令牌时没有选「允许修改」），而这里未添加直连",
        "This platform token may only view (it was made without Allow changes), and no direct connection is added here",
        false,
    )
}

/// `ops_capabilities` at `places`. A system 经过平台 reads `/me` again first when it is stale (behind the app gate); a
/// token expired or refused is not read again (`super::stale`).
pub(crate) async fn capabilities_at(places: &dyn Places, site: &str, env: &str, now: DateTime<Utc>) -> Result<Value, BridgeError> {
    let (site, env) = check_place(site, env)?;
    let vault_route = places.route(&site, &env, Endpoint::Vault)?;
    let argo_route = places.route(&site, &env, Endpoint::ArgoCd)?;
    let through = [&vault_route, &argo_route].iter().any(|r| matches!(r, Route::Platform(_)));
    if through && crate::sase_gate::ensure_open().await.is_ok() {
        super::refresh_if_stale(places, now).await?;
    }
    let me = super::standing(places, now);
    let token = super::token_state(&places.db()?, now)?;
    let vault = (&vault_route, places.vault(&site, &env).map(|_| ()));
    let argocd = (&argo_route, places.argocd(&site, &env).map(|_| ()));
    let mut out = answer(&site, &env, vault, argocd, (&me, token), now);
    if let Some(why) = super::link_refused(places, &site, &env) {
        out["linkRefused"] = json!(why);
    }
    Ok(out)
}

/// A system's way at a place, and whether its direct connection is saved there.
type Stands<'a> = (&'a Route, Result<(), BridgeError>);

/// `ops_capabilities`' answer from what was read: how Vault and Argo CD stand at the place, what the token may do
/// (`super::standing`) and its state (`super::token_state`).
fn answer(site: &str, env: &str, vault: Stands<'_>, argocd: Stands<'_>, (me, token): (&Result<Me, BridgeError>, TokenState), now: DateTime<Utc>) -> Value {
    // 要处理的 (PLAN D17): a system goes through the platform here, and the token no longer works.
    let stopped = token.stopped() && [vault.0, argocd.0].iter().any(|r| matches!(r, Route::Platform(_)));
    let system = |kind: Endpoint, (route, direct): Stands<'_>| {
        let own = || TABLE.iter().filter(move |row| row.system() == kind);
        let rows: Vec<Value> = own()
            .map(|row| {
                let via = via(row, route, me, &direct, now);
                let mut out = json!({ "op": row.op, "of": row.of.word(), "platform": row.by != By::DirectOnly, "via": via.word() });
                if let Of::Kinds(kinds) | Of::OtherKinds(kinds) = row.of {
                    out["kinds"] = json!(kinds);
                }
                if let Via::None(why) = via {
                    out["why"] = json!(why);
                }
                out
            })
            .collect();
        let through = matches!(route, Route::Platform(_));
        // 平台只给看: the system goes through the platform, and every change the platform does is refused this token
        // here (with no direct connection to take it instead).
        let view_only = through
            && own().filter(|row| matches!(row.by, By::Change(_))).all(|row| matches!(via(row, route, me, &direct, now), Via::None(why) if why.code == "PLATFORM_NOT_ALLOWED"));
        json!({ "route": if through { "platform" } else { "direct" }, "viewOnly": view_only, "rows": rows })
    };
    json!({
        "site": site,
        "env": env,
        "vault": system(Endpoint::Vault, vault),
        "argocd": system(Endpoint::ArgoCd, argocd),
        "reason": { "min": REASON_CHARS.0, "max": REASON_CHARS.1 },
        "restartKinds": { "direct": crate::ops::argocd::RESTARTABLE, "platform": RESTART_KINDS },
        "token": token,
        "stopped": stopped,
    })
}

/// The Ops pages and Settings › 连接与凭据: the way every Vault and Argo CD operation goes at `site` × `env` (`via`:
/// platform / direct / none, with `why` when none), whether the platform only lets a system be viewed there
/// (`viewOnly`), the reason's length limits, the kinds each way restarts, and at a linked place why a system could not
/// newly be sent 经过平台 there (`linkRefused`, `set_route`'s own answer), the token's state (`token`) and whether the
/// place's platform part stopped because of it (`stopped`: what Settings' 要处理的 counts). Read once per place, again
/// when the token's state changes (`watch::EVENT`); every button, tab and automatic read asks it (a refused one is
/// hidden). UI only: what the AI may do is its permissions.
#[tauri::command]
pub async fn ops_capabilities(site: String, env: String) -> Result<Value, BridgeError> {
    capabilities_at(&crate::ops::AppPlaces, &site, &env, Utc::now()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn link() -> Link {
        Link { site: "alpha".into(), project: "alpha-shop".into(), env: "qat".into() }
    }

    /// A token that may do everything at `link()`, ending in 30 days from `now`.
    fn me_with(now: DateTime<Utc>, features: &[&str], can_write: bool) -> Me {
        let end = (now + chrono::Duration::days(30)).to_rfc3339();
        super::super::me::parse(json!({
            "token": { "name": "demo-token", "expires_at": end, "can_write": can_write, "features": ["argocd", "vault"] },
            "scopes": [
                { "site": "alpha", "project": "alpha-shop", "env": "qat", "features": features },
                { "site": "beta", "project": "beta-shop", "env": "qat", "features": ALL },
            ],
        }))
        .unwrap()
    }

    const ALL: [&str; 6] = ["argocd_read", "argocd_events", "argocd_logs", "argocd_restart", "vault_read", "vault_edit"];

    fn feature(row: &Row) -> Option<&'static str> {
        match row.by {
            By::Read(f) | By::Change(f) => Some(f),
            By::DirectOnly => None,
        }
    }

    fn code(via: &Via) -> &str {
        match via {
            Via::None(e) => &e.code,
            _ => "",
        }
    }

    /// The `vault_*` / `argocd_*` names the dispatch (`ops::tools::operation`) has an arm for.
    fn dispatched() -> Vec<String> {
        let source = include_str!("../tools.rs");
        let start = source.find("\nasync fn operation(").expect("ops::tools::operation");
        let body = &source[start..start + source[start..].find("\n}\n").expect("its end")];
        let mut names: Vec<String> = body
            .split('"')
            .skip(1)
            .step_by(2)
            .filter(|text| (text.starts_with("vault_") || text.starts_with("argocd_")) && text.chars().all(|c| c.is_ascii_lowercase() || c == '_'))
            .map(str::to_owned)
            .collect();
        names.sort();
        names.dedup();
        names
    }

    #[test]
    fn every_vault_and_argocd_operation_has_a_row_and_every_row_an_operation() {
        let names = dispatched();
        assert!(names.len() >= 20, "the scan found the dispatch: {names:?}");
        for name in &names {
            assert!(TABLE.iter().any(|row| row.op == name), "{name}: add its row to ops/platform/capability.rs (PLAN D6)");
        }
        for row in TABLE {
            assert!(names.iter().any(|n| n == row.op), "{}: no such operation", row.op);
        }
    }

    #[test]
    fn each_call_finds_exactly_one_row() {
        let kinds = [None, Some("Pod"), Some("Deployment"), Some("CronJob"), Some("StatefulSet"), Some("DaemonSet"), Some("Service")];
        for op in TABLE.iter().map(|r| r.op) {
            for kind in kinds {
                for cas in [0, 1, 7] {
                    let found = TABLE.iter().filter(|r| r.op == op && r.of.covers(kind, cas)).count();
                    assert_eq!(found, 1, "{op} {kind:?} cas {cas}");
                }
            }
        }
        let by = |op, kind, cas| row_of(op, kind, cas).map(|r| r.by);
        assert_eq!(by("argocd_manifest", Some("RestateDeployment"), 0), Some(By::Read("argocd_read")));
        assert_eq!(by("argocd_manifest", Some("ConfigMap"), 0), Some(By::DirectOnly));
        assert_eq!(by("argocd_events", None, 0), Some(By::Read("argocd_events")));
        assert_eq!(by("argocd_events", Some("Service"), 0), Some(By::DirectOnly));
        assert_eq!(by("argocd_restart", Some("Deployment"), 0), Some(By::Change("argocd_restart")));
        for other in ["StatefulSet", "DaemonSet", "Rollout"] {
            assert_eq!(by("argocd_restart", Some(other), 0), Some(By::DirectOnly), "{other}");
        }
        assert_eq!(by("vault_write", None, 0), Some(By::Change("vault_edit")));
        assert_eq!(by("vault_write", None, 3), Some(By::DirectOnly));
        assert_eq!(by("jenkins_trigger", None, 0), None);
        assert_eq!(SHOWN_KINDS.len(), 8);
        assert_eq!(REASON_CHARS, (5, 500));
    }

    #[test]
    fn a_direct_system_takes_every_operation_direct_whatever_the_token_says() {
        let now = Utc::now();
        let refused: Result<Me, BridgeError> = Err(BridgeError::new("PLATFORM_TOKEN_REJECTED", "x", "x", false));
        for row in TABLE {
            for direct in [Ok(()), Err(crate::ops::http::not_configured("x", "x"))] {
                assert_eq!(via(row, &Route::Direct, &refused, &direct, now), Via::Direct, "{}", row.op);
            }
        }
    }

    /// Every row against every rule of D6, the place's system 经过平台.
    #[test]
    fn every_row_follows_every_rule_through_the_platform() {
        let now = Utc::now();
        let route = Route::Platform(link());
        let saved: Result<(), BridgeError> = Ok(());
        let unsaved = [crate::ops::http::not_configured("x", "x"), BridgeError::new("NO_CREDENTIALS", "x", "x", false)];
        let moved = BridgeError::new("CREDENTIAL_ADDRESS_CHANGED", "x", "x", false);
        let good = Ok(me_with(now, &ALL, true));
        for row in TABLE {
            let op = row.op;
            let Some(feature) = feature(row) else {
                // Direct only: direct when saved, else 未添加直连; another reason is passed on; the token plays no part.
                for me in [&good, &Err(BridgeError::new("PLATFORM_TOKEN_EXPIRED", "x", "x", false))] {
                    assert_eq!(via(row, &route, me, &saved, now), Via::Direct, "{op}");
                    for not in &unsaved {
                        let v = via(row, &route, me, &Err(not.clone()), now);
                        assert_eq!(code(&v), "NO_DIRECT", "{op}");
                        assert!(matches!(&v, Via::None(e) if e.message_zh.contains("未添加直连")), "{op}");
                    }
                    assert_eq!(via(row, &route, me, &Err(moved.clone()), now), Via::None(moved.clone()), "{op}");
                }
                continue;
            };
            // Allowed (a change with the token's 允许修改): through the platform, to the linked 平台环境, saved direct
            // connection or not.
            for direct in [saved.clone(), Err(unsaved[0].clone()), Err(unsaved[1].clone())] {
                assert_eq!(via(row, &route, &good, &direct, now), Via::Platform(link()), "{op}");
            }
            // The feature missing at the linked 平台环境 (another one having it does not count), or the 平台环境 no
            // longer listed: direct when saved, else 平台不允许; another reason passed on.
            let without: Vec<&str> = ALL.iter().copied().filter(|f| *f != feature).collect();
            let unlisted = Route::Platform(Link { env: "uat".into(), ..link() });
            for (me, route) in [(Ok(me_with(now, &without, true)), &route), (good.clone(), &unlisted)] {
                assert_eq!(via(row, route, &me, &saved, now), Via::Direct, "{op}");
                for not in &unsaved {
                    assert_eq!(code(&via(row, route, &me, &Err(not.clone()), now)), "PLATFORM_NOT_ALLOWED", "{op}");
                }
                assert_eq!(via(row, route, &me, &Err(moved.clone()), now), Via::None(moved.clone()), "{op}");
            }
            // A view-only token: reads still go through; a change goes direct when saved, else is refused as view-only.
            let viewing = Ok(me_with(now, &ALL, false));
            if matches!(row.by, By::Change(_)) {
                assert_eq!(via(row, &route, &viewing, &saved, now), Via::Direct, "{op}");
                let v = via(row, &route, &viewing, &Err(unsaved[1].clone()), now);
                assert!(matches!(&v, Via::None(e) if e.code == "PLATFORM_NOT_ALLOWED" && e.message_zh.contains("只能查看")), "{op}: {v:?}");
                assert_eq!(via(row, &route, &viewing, &Err(moved.clone()), now), Via::None(moved.clone()), "{op}");
            } else {
                assert_eq!(via(row, &route, &viewing, &Err(unsaved[0].clone()), now), Via::Platform(link()), "{op}");
            }
            // Expired by the clock, or refused by the platform: refused, never direct.
            for after in [now + chrono::Duration::days(30), now + chrono::Duration::days(31)] {
                let v = via(row, &route, &good, &saved, after);
                assert!(matches!(&v, Via::None(e) if e.code == "PLATFORM_TOKEN_EXPIRED" && e.message_zh.contains("换令牌")), "{op}: {v:?}");
            }
            let rejected = BridgeError::new("PLATFORM_TOKEN_REJECTED", "x", "x", false);
            assert_eq!(via(row, &route, &Err(rejected.clone()), &saved, now), Via::None(rejected), "{op}");
        }
    }

    /// `ops_capabilities`' answer for each kind of place there is. The UI's tests and its screenshot harness read
    /// these from `tests/fixtures/platform/capabilities/places.json`, so what they draw is what Rust answers.
    fn places(now: DateTime<Utc>) -> Value {
        let (direct, through) = (Route::Direct, Route::Platform(link()));
        let saved = || -> Result<(), BridgeError> { Ok(()) };
        let unsaved = || -> Result<(), BridgeError> { Err(crate::ops::http::not_configured("x", "x")) };
        let full = Ok(me_with(now, &ALL, true));
        let viewing = Ok(me_with(now, &["argocd_read", "argocd_events", "argocd_logs", "vault_read"], true));
        let at = |vault: Stands<'_>, argocd: Stands<'_>, me: &Result<Me, BridgeError>, now| {
            let token = if super::super::TokenState::ended(me.as_ref().ok().and_then(Me::expires), now) { TokenState::Expired } else { TokenState::Valid };
            answer("alpha", "qat", vault, argocd, (me, token), now)
        };
        let later = now + chrono::Duration::days(31);
        let rejected = Err(super::super::error::token_rejected());
        // Each system is decided by itself: a place set up any other way is two of these, one system from each.
        json!({
            "direct": at((&direct, saved()), (&direct, saved()), &full, now),
            "both": at((&through, saved()), (&through, saved()), &full, now),
            "platformOnly": at((&through, unsaved()), (&through, unsaved()), &full, now),
            "viewOnly": at((&through, unsaved()), (&through, unsaved()), &viewing, now),
            "expired": at((&through, saved()), (&through, saved()), &full, later),
            "expiredOnly": at((&through, unsaved()), (&through, unsaved()), &full, later),
            "rejected": answer("alpha", "qat", (&through, saved()), (&through, saved()), (&rejected, TokenState::Rejected), now),
            "rejectedOnly": answer("alpha", "qat", (&through, unsaved()), (&through, unsaved()), (&rejected, TokenState::Rejected), now),
        })
    }

    #[test]
    fn the_platform_only_lets_a_system_be_viewed_where_it_refuses_every_change_and_nothing_direct_takes_them() {
        let now = Utc::now();
        let places = places(now);
        let view_only = |place: &str| (places[place]["vault"]["viewOnly"].clone(), places[place]["argocd"]["viewOnly"].clone());
        assert_eq!(view_only("viewOnly"), (json!(true), json!(true)));
        // Not through the platform; a token that may change things (they go through the platform); an expired token
        // (nothing is known to be refused: everything stopped).
        for place in ["direct", "both", "platformOnly", "expired", "expiredOnly", "rejected", "rejectedOnly"] {
            assert_eq!(view_only(place), (json!(false), json!(false)), "{place}");
        }
        // The same view-only token where a direct connection is saved: the changes go direct, nothing is refused.
        let viewing = Ok(me_with(now, &["argocd_read", "vault_read"], true));
        let through = Route::Platform(link());
        let with_direct = answer("alpha", "qat", (&through, Ok(())), (&through, Ok(())), (&viewing, TokenState::Valid), now);
        assert_eq!((with_direct["vault"]["viewOnly"].clone(), with_direct["argocd"]["viewOnly"].clone()), (json!(false), json!(false)));
        // A token made without 允许修改 is refused every change too.
        let no_write = Ok(me_with(now, &ALL, false));
        let unsaved = || -> Result<(), BridgeError> { Err(BridgeError::new("NO_CREDENTIALS", "x", "x", false)) };
        let refused = answer("alpha", "qat", (&through, unsaved()), (&Route::Direct, unsaved()), (&no_write, TokenState::Valid), now);
        assert_eq!((refused["vault"]["viewOnly"].clone(), refused["argocd"]["viewOnly"].clone()), (json!(true), json!(false)));
    }

    /// PLAN D17: Settings' 要处理的 counts a place whose platform part stopped (`stopped`), said by Rust.
    #[test]
    fn a_place_counts_as_stopped_only_where_something_goes_through_the_platform_and_the_token_no_longer_works() {
        let now = Utc::now();
        let places = places(now);
        let said = |place: &str| (places[place]["token"].clone(), places[place]["stopped"].clone());
        for (place, token, stopped) in [
            ("direct", "valid", false),
            ("both", "valid", false),
            ("viewOnly", "valid", false),
            ("expired", "expired", true),
            ("expiredOnly", "expired", true),
            ("rejected", "rejected", true),
            ("rejectedOnly", "rejected", true),
        ] {
            assert_eq!(said(place), (json!(token), json!(stopped)), "{place}");
        }
        // One system through the platform is enough; neither is not, whatever the token's state.
        let (direct, through) = (Route::Direct, Route::Platform(link()));
        let gone: Result<Me, BridgeError> = Err(super::super::error::token_expired());
        for token in [TokenState::Expired, TokenState::Rejected] {
            let one = answer("alpha", "qat", (&direct, Ok(())), (&through, Ok(())), (&gone, token), now);
            assert_eq!(one["stopped"], true, "{token:?}");
            let none = answer("alpha", "qat", (&direct, Ok(())), (&direct, Ok(())), (&gone, token), now);
            assert_eq!(none["stopped"], false, "{token:?}");
        }
        for token in [TokenState::None, TokenState::Unread, TokenState::Valid, TokenState::Expiring] {
            assert_eq!(answer("alpha", "qat", (&through, Ok(())), (&through, Ok(())), (&gone, token), now)["stopped"], false, "{token:?}");
        }
    }

    #[test]
    fn the_fixture_the_pages_are_tested_against_is_what_ops_capabilities_answers() {
        let text = format!("{}\n", serde_json::to_string_pretty(&places(Utc::now())).unwrap());
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/platform/capabilities/places.json");
        if std::env::var_os("UPDATE_CAPABILITY_FIXTURE").is_some() {
            std::fs::write(&path, &text).unwrap();
        }
        let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
        assert_eq!(on_disk, text, "tests/fixtures/platform/capabilities/places.json is stale: run UPDATE_CAPABILITY_FIXTURE=1 cargo test --lib the_fixture_the_pages_are_tested_against");
    }

    #[test]
    fn every_reason_is_said_in_both_languages() {
        for e in [not_done(), not_allowed(), view_only()] {
            assert!(!e.message_zh.chars().any(|c| c.is_ascii_alphabetic()), "{e:?}");
            assert!(!e.message_en.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)), "{e:?}");
            assert!(!e.retryable);
        }
    }
}
