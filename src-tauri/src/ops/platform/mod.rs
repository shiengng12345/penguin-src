//! The platform (平台): one address, and one bearer token (平台令牌, `pa_…`) a person makes there, that reach Argo CD
//! and Vault for the 平台环境 the platform lets them into. This part keeps the connection itself:
//!
//! - the address (`sites::platform_url`, set by the owner only) and the token (`creds`, `System::Platform`, bound to
//!   the address like every other credential);
//! - `client`: the one way a call goes out; `me`: `GET /me` read tolerantly; `error`: every answer in the owner's words;
//! - the last good `/me`, kept in `app_kv` WITHOUT the token, under a digest of (address, token) so a new token or
//!   address never shows an old answer (`remembered`), together with why the last read after it failed;
//! - what Settings reads (`platform_state`, which may refresh a `/me` older than 10 minutes) and what the AI reads
//!   (`status_for_ai`, behind the `platform_status` tool: no network call, never the token, the host alone);
//! - each place's link to a 平台环境 and the way (`Way`) its Vault and Argo CD go (`set_route`, PLAN D5), and which way
//!   each operation takes there (`capability`, PLAN D6);
//! - `limit`: the platform's limits, inside `client`'s one send (PLAN D9);
//! - `route`: the dispatch's one question (`try_run`) and the platform's way of each operation (PLAN D7, D8).
//! - `write`: the changes the platform makes, each with its reason and idempotency key (PLAN D11).
//! - the token's state (`token_state`, PLAN D4), and `watch`: the windows told once each time it changes.
pub mod capability;
pub mod client;
mod error;
mod limit;
pub mod me;
pub(crate) mod route;
pub(crate) mod watch;
pub(crate) mod write;
#[cfg(test)]
pub(crate) mod fake;
#[cfg(test)]
mod tests;

use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;
use zeroize::Zeroizing;

use super::http::creds::{self, System};
use super::Places;
use crate::ai_bridge::BridgeError;
pub use me::{Me, MeView, TokenState};

/// The last good `/me` (`Kept`) in `app_kv`.
const ME_KEY: &str = "sites.platform_me";
/// A `/me` this old is read again when Settings opens (each read costs one of the token's 600 a minute, PLAN D3).
const FRESH_FOR_MS: i64 = 10 * 60 * 1000;
/// A failed read this old is tried again when a page opens; a younger one stands (the card shows why).
const RETRY_FAILED_AFTER_MS: i64 = 60 * 1000;

/// How one system is reached at a place: 直连 (its own address and credential) or 经过平台. Stored as its word in
/// `site_envs.vault_route` / `argo_route`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Way {
    #[default]
    Direct,
    Platform,
}

impl Way {
    pub fn word(self) -> &'static str {
        match self {
            Way::Direct => "direct",
            Way::Platform => "platform",
        }
    }

    /// A stored word: anything but `platform` is 直连.
    pub fn of(word: &str) -> Way {
        if word == "platform" {
            Way::Platform
        } else {
            Way::Direct
        }
    }

    pub fn is_direct(&self) -> bool {
        *self == Way::Direct
    }
}

/// The 平台环境 a place is linked to: the three values `/me` lists it by (`scopes`) and every platform call takes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    pub site: String,
    pub project: String,
    pub env: String,
}

impl Link {
    /// A link a file brings: each value plain text, as the platform's own (1 to 64 characters, no spaces around, no
    /// control characters).
    pub fn checked(&self) -> Result<(), String> {
        for (name, value) in [("site", &self.site), ("project", &self.project), ("env", &self.env)] {
            let n = value.chars().count();
            if n == 0 || n > 64 || value.trim() != value || value.chars().any(char::is_control) {
                // English, as every other field refusal of an import (the page's sentence is in the UI's language).
                return Err(format!("platform.{name} must be 1 to 64 characters of plain text"));
            }
        }
        Ok(())
    }

    fn is(&self, scope: &me::Scope) -> bool {
        scope.site == self.site && scope.project == self.project && scope.env == self.env
    }
}

/// Where one system's calls at a place go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Direct,
    Platform(Link),
}

/// Where a platform call goes, with the token. No `Debug`: it holds the token.
pub struct Target {
    pub base: Url,
    /// The address as saved: with the token it names the kept `/me`.
    address: String,
    token: Zeroizing<String>,
    /// `token.expires_at` of the kept `/me` for this token: a refusal after it is 已过期, before it 被拒 (PLAN D4).
    expires_at: Option<DateTime<Utc>>,
}

impl Target {
    pub fn new(address: &str, token: Zeroizing<String>, expires_at: Option<DateTime<Utc>>) -> Result<Target, BridgeError> {
        Ok(Target { base: super::http::base_url("平台地址 / Platform address", address)?, address: address.to_owned(), token, expires_at })
    }
}

/// The saved address and token in `conn` (the token only if it was entered for this address), with the expiry its
/// kept `/me` gives.
pub(crate) fn target_in(conn: &Connection) -> Result<Target, BridgeError> {
    let address = crate::sites::platform_url(conn).ok_or_else(|| super::http::not_configured("平台地址", "The platform address"))?;
    let token = creds::require(System::Platform, None, None, &address).map_err(worded)?.secret;
    let expires_at = remembered(conn, &address, &token).and_then(|(_, me)| me.expires());
    Target::new(&address, token, expires_at)
}

/// `creds::require`'s refusals, said with the platform's own words (平台令牌, the 平台 card).
fn worded(error: BridgeError) -> BridgeError {
    match error.code.as_str() {
        "NO_CREDENTIALS" => BridgeError::new(
            "NO_CREDENTIALS",
            "还没有填平台令牌，请到 设置 › 连接与凭据 › 平台 填写",
            "No platform token yet; add it in Settings › Connections and credentials › Platform",
            false,
        ),
        "CREDENTIAL_ADDRESS_CHANGED" => BridgeError::new(
            "CREDENTIAL_ADDRESS_CHANGED",
            "平台地址变了，而平台令牌是为原来的地址填写的：令牌不会发往新地址。请到 设置 › 连接与凭据 › 平台 保存这个地址，或重新输入令牌",
            "The platform address changed, but the platform token was entered for the old one: it is not sent to the new address. Save the address in Settings › Connections and credentials › Platform, or enter the token again",
            false,
        ),
        _ => error,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    /// `key_of(address, token)`: a one-way digest, never the token.
    key: String,
    /// When `me` was read (ms since 1970); none: never read with this token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checked_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    me: Option<Value>,
    /// The last read after `me` that failed (when, and why: already scrubbed, the token taken out); none once a read
    /// succeeds. Kept so the card says it on every read, not only on the one that refreshed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failed: Option<(i64, BridgeError)>,
}

fn key_of(address: &str, token: &str) -> String {
    crate::ai_bridge::cache::identity(&["platform /me", address, token])
}

/// What is kept under `key`; none for any other key.
fn kept(conn: &Connection, key: &str) -> Option<Kept> {
    serde_json::from_str(&crate::sites::kv_text(conn, ME_KEY)?).ok().filter(|kept: &Kept| kept.key == key)
}

/// The last good `/me` read with this token at this address, and when (ms since 1970); none for any other.
pub(crate) fn remembered(conn: &Connection, address: &str, token: &str) -> Option<(i64, Me)> {
    let kept = kept(conn, &key_of(address, token))?;
    Some((kept.checked_at?, me::parse(kept.me?).ok()?))
}

/// Keeps what a read under `key` gave at `at`: a new `/me` (and no failure), or why it failed (the last good `/me`
/// stays). The platform's refusal of the token stands until a `/me` reads well or the token or the address changes
/// (`forget`): a later failure that is not another refusal (the network, the platform down, every token switched off,
/// the clock's end) says nothing of it, and with the refusal gone the token would be sent again (PLAN D4).
fn remember(conn: &Connection, key: String, at: i64, read: Result<&Me, &BridgeError>) -> Result<(), String> {
    let mut kept = kept(conn, &key).unwrap_or(Kept { key, checked_at: None, me: None, failed: None });
    let refused = |e: &BridgeError| e.code == "PLATFORM_TOKEN_REJECTED";
    match read {
        Ok(me) => (kept.checked_at, kept.me, kept.failed) = (Some(at), Some(serde_json::to_value(me).map_err(|e| e.to_string())?), None),
        Err(error) if !refused(error) && kept.failed.as_ref().is_some_and(|(_, e)| refused(e)) => {}
        Err(error) => kept.failed = Some((at, error.clone())),
    }
    crate::sites::set_kv_text(conn, ME_KEY, Some(&serde_json::to_string(&kept).map_err(|e| e.to_string())?))
}

/// Tests elsewhere (the AI contract): `me` kept for this address and token, read at `checked_at`.
#[cfg(test)]
pub(crate) fn keep_for_tests(conn: &Connection, address: &str, token: &str, checked_at: i64, me: &Me) {
    remember(conn, key_of(address, token), checked_at, Ok(me)).unwrap();
}

/// The token or the address was set or cleared: what the last `/me` said was about the old one, and so was every
/// approval the owner let Penguin remember for a while (a new token may do more).
pub(crate) fn forget(conn: &Connection) -> Result<(), String> {
    crate::ai_bridge::confirm::forget_all();
    crate::sites::set_kv_text(conn, ME_KEY, None)
}

/// The owner saved the platform address `url` (the token follows it). A new address forgets what `/me` said of the old
/// one; the same address saved again keeps it, so a token that ended stays 已过期 and a refused one 被拒 (nothing is
/// sent to learn it again), and lets go only of another failure, which this save may have mended (a token entered for
/// another address is bound to this one now): the next page read finds out.
pub(crate) fn set_address(conn: &Connection, url: Option<&str>) -> Result<Option<String>, String> {
    let before = crate::sites::platform_url(conn);
    let saved = crate::sites::set_platform_url(conn, url)?;
    crate::sites::rebind_credentials(None, None, &[(System::Platform, saved.as_deref())]);
    if saved != before {
        forget(conn)?;
    } else if let Some(mut kept) = crate::sites::kv_text(conn, ME_KEY).and_then(|text| serde_json::from_str::<Kept>(&text).ok()) {
        if kept.failed.as_ref().is_some_and(|(_, e)| e.code != "PLATFORM_TOKEN_REJECTED") {
            kept.failed = None;
            crate::sites::set_kv_text(conn, ME_KEY, Some(&serde_json::to_string(&kept).map_err(|e| e.to_string())?))?;
        }
    }
    Ok(saved)
}

/// Reads `/me` with the saved address and token and keeps what came of it for the Settings card: the answer, or why
/// there is none (a keeping failure is only logged: the answer stands). Kept only while that token at that address is
/// still the one saved: a late answer for a token replaced meanwhile never overwrites what the new one read.
async fn refresh(places: &dyn Places, now: DateTime<Utc>) -> Result<Me, BridgeError> {
    let (sent, read) = match places.platform() {
        Ok(t) => (Some(key_of(&t.address, &t.token)), client::me(&t).await),
        // Nothing went out (the token was entered for another address, …): said for the saved pair all the same.
        Err(e) => (None, Err(e)),
    };
    keep_if_saved(places, sent.as_deref(), now, read.as_ref());
    read
}

/// Keeps what a read with the pair whose digest is `sent` gave (none: no pair was sent, said for the saved one), only
/// while that pair is still the one saved. A keeping failure is only logged: the answer stands.
fn keep_if_saved(places: &dyn Places, sent: Option<&str>, now: DateTime<Utc>, read: Result<&Me, &BridgeError>) {
    let kept = places.db().map_err(|e| e.message_en).and_then(|conn| match saved(&conn).map_err(|e| e.message_en)? {
        (Some(address), Some(token), _) if sent.is_none_or(|sent| sent == key_of(&address, &token)) => remember(&conn, key_of(&address, &token), now.timestamp_millis(), read),
        _ => Ok(()),
    });
    if let Err(e) = kept {
        eprintln!("platform: could not keep the /me answer: {}", crate::ai_bridge::redact::scrub_text(&e));
    }
    watch::announce(places, now);
}

/// `answer` of a platform read sent with `t`. One saying the token no longer works (expired or refused) is kept as
/// the last read's failure, as a `/me` read keeps it: `standing` then says it and nothing more is sent with that token
/// until a `/me` reads well again (a page opened a minute later, 测试连接, a new token).
pub(crate) fn noted<T>(places: &dyn Places, t: &Target, answer: Result<T, BridgeError>) -> Result<T, BridgeError> {
    if let Err(error) = &answer {
        if matches!(error.code.as_str(), "PLATFORM_TOKEN_EXPIRED" | "PLATFORM_TOKEN_REJECTED") {
            keep_if_saved(places, Some(&key_of(&t.address, &t.token)), Utc::now(), Err(error));
        }
    }
    answer
}

/// 测试连接 (`ops_check` with system `platform`): `GET /me` with the saved token.
pub async fn check(places: &dyn Places) -> Result<(), BridgeError> {
    refresh(places, Utc::now()).await.map(|_| ())
}

/// The 平台 card in Settings › 连接与凭据. No token in it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// The saved address; none: not set.
    pub address: Option<String>,
    pub token_saved: bool,
    /// What the saved token's state is now (`token_state`): the ring's words and the strip follow it.
    pub token: TokenState,
    /// Some place sends its Vault or its Argo CD through the platform: only then does a token that stopped stop
    /// something (the strip says so).
    pub routed: bool,
    /// The last good `/me` for this address and token, as of now; none: never read with this token.
    pub me: Option<MeView>,
    /// When `me` was read (ms since 1970).
    pub checked_at: Option<i64>,
    /// Why the last read after `me` failed (a refresh or a 测试连接): kept until a read succeeds or the token changes.
    pub error: Option<BridgeError>,
    /// The last read as the panel says it (`ok`, or `http::status_word` of `error`), with its time; none: never read.
    pub status: Option<crate::sites::EndpointStatus>,
}

/// Saved address, saved token, and the `/me` kept for both.
type Saved = (Option<String>, Option<Zeroizing<String>>, Option<(i64, Me)>);

fn saved(conn: &Connection) -> Result<Saved, BridgeError> {
    let address = crate::sites::platform_url(conn);
    let token = creds::get(System::Platform, None, None)?.map(|c| c.secret);
    let kept = match (&address, &token) {
        (Some(address), Some(token)) => remembered(conn, address, token),
        _ => None,
    };
    Ok((address, token, kept))
}

/// Why the last read with the saved pair failed, and when.
fn last_failure(conn: &Connection, address: Option<&str>, token: Option<&str>) -> Option<(i64, BridgeError)> {
    kept(conn, &key_of(address?, token?))?.failed
}

/// The saved token's state at `now` (PLAN D4), and the end its kept `/me` gives: 已过期 once that end has come, by the
/// clock alone (every PLATFORM_TOKEN_EXPIRED kept was Penguin's own clock at that moment, so a clock set back since is
/// believed), 被拒 when the platform refused it before, else what the end says; none or unread where there is nothing
/// to judge yet. Nothing is sent: every caller (the card, the strip, the 要处理的 count, the dispatch, the AI) reads this.
fn judged(conn: &Connection, now: DateTime<Utc>) -> Result<(TokenState, Option<DateTime<Utc>>), BridgeError> {
    let (address, token, kept) = saved(conn)?;
    let (Some(address), Some(token)) = (address, token) else { return Ok((TokenState::None, None)) };
    let end = kept.and_then(|(_, me)| me.expires());
    let refused = last_failure(conn, Some(&address), Some(&token)).map(|(_, e)| e.code);
    let state = match (end.map(|end| TokenState::at(end, now)), refused.as_deref()) {
        (Some(TokenState::Expired), _) => TokenState::Expired,
        (_, Some("PLATFORM_TOKEN_REJECTED")) => TokenState::Rejected,
        (Some(by_clock), _) => by_clock,
        (None, _) => TokenState::Unread,
    };
    Ok((state, end))
}

/// `judged`'s state.
pub(crate) fn token_state(conn: &Connection, now: DateTime<Utc>) -> Result<TokenState, BridgeError> {
    Ok(judged(conn, now)?.0)
}

/// Whether opening a page reads `/me` again: never read with the saved pair, last read 10 minutes ago or more, or the
/// last read failed a minute ago or more (a younger failure stands: the card shows why). Nothing saved: nothing to read.
/// A token expired or refused is never read again by itself: only 测试连接 or a new token reads it (PLAN D4).
fn stale(conn: &Connection, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    if token_state(conn, now)?.stopped() {
        return Ok(false);
    }
    let (Some(address), Some(token), kept) = saved(conn)? else { return Ok(false) };
    let now = now.timestamp_millis();
    Ok(match last_failure(conn, Some(&address), Some(&token)) {
        Some((at, _)) => now - at >= RETRY_FAILED_AFTER_MS,
        None => kept.is_none_or(|(at, _)| now - at >= FRESH_FOR_MS),
    })
}

/// Reads `/me` again when it is `stale`, one refresh at a time (what came of it is kept, `refresh`).
pub(crate) async fn refresh_if_stale(places: &dyn Places, now: DateTime<Utc>) -> Result<(), BridgeError> {
    static REFRESHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let conn = places.db()?;
    if stale(&conn, now)? {
        let _one = REFRESHING.lock().await;
        // Another window's refresh may have read it while this one waited.
        if stale(&conn, now)? {
            let _ = refresh(places, now).await;
        }
    }
    Ok(())
}

/// `platform_state` at `places`: with `refresh`, `/me` is read again first when it is `stale`.
pub(crate) async fn state_at(places: &dyn Places, refresh_asked: bool, now: DateTime<Utc>) -> Result<State, BridgeError> {
    if refresh_asked {
        refresh_if_stale(places, now).await?;
    }
    let conn = places.db()?;
    let (address, token, kept) = saved(&conn)?;
    let failed = last_failure(&conn, address.as_deref(), token.as_deref().map(String::as_str));
    let status = match (&failed, &kept) {
        (Some((at, e)), _) => Some(crate::sites::EndpointStatus { status: super::http::status_word(&Err(e)).into(), checked_at: *at }),
        (None, Some((at, _))) => Some(crate::sites::EndpointStatus { status: "ok".into(), checked_at: *at }),
        (None, None) => None,
    };
    Ok(State {
        token: token_state(&conn, now)?,
        routed: crate::sites::any_platform_route(&conn).map_err(BridgeError::internal)?,
        address,
        token_saved: token.is_some(),
        checked_at: kept.as_ref().map(|(at, _)| *at),
        me: kept.map(|(_, me)| me.view(now)),
        error: failed.map(|(_, e)| e),
        status,
    })
}

/// A page opened: `state_at`, refreshing only behind the app gate (sign-in, terms), as every call out is; closed, the
/// card shows what is kept.
async fn state_opened(places: &dyn Places, refresh: bool, now: DateTime<Utc>) -> Result<State, BridgeError> {
    let refresh = refresh && crate::sase_gate::ensure_open().await.is_ok();
    state_at(places, refresh, now).await
}

/// Settings › 连接与凭据 › 平台. `refresh`: read `/me` again when it is `stale` (the card asks it when it opens; after
/// 保存 or 测试连接 the new answer is already kept). Owner only. Never the token.
#[tauri::command]
pub async fn platform_state(refresh: Option<bool>) -> Result<State, BridgeError> {
    super::commands::owner_only()?;
    state_opened(&super::AppPlaces, refresh.unwrap_or(false), Utc::now()).await
}

/// What the token may do at `now`, for `capability::via`: the kept `/me` of the saved pair. A token expired or refused
/// (`token_state`) is that refusal, whatever `/me` said before; any other failed read (the network, the platform down)
/// leaves the last good `/me` standing; none read yet is PLATFORM_UNREAD.
pub(crate) fn standing(places: &dyn Places, now: DateTime<Utc>) -> Result<Me, BridgeError> {
    let t = places.platform()?;
    let conn = places.db()?;
    match token_state(&conn, now)? {
        TokenState::Expired => return Err(error::token_expired()),
        TokenState::Rejected => return Err(error::token_rejected()),
        _ => {}
    }
    match (remembered(&conn, &t.address, &t.token), last_failure(&conn, Some(&t.address), Some(&t.token))) {
        (Some((_, me)), _) => Ok(me),
        (None, Some((_, e))) => Err(e),
        (None, None) => Err(unread()),
    }
}

fn unread() -> BridgeError {
    BridgeError::new(
        "PLATFORM_UNREAD",
        "还没有读到这个平台令牌能做什么：请到 设置 › 连接与凭据 › 平台 点 测试连接",
        "Penguin has not read yet what this platform token may do: press Test connection in Settings › Connections and credentials › Platform",
        true,
    )
}

/// Links `site` × `env` to a 平台环境 (none: unlinked) and sets the way its Vault and Argo CD go. 经过平台 needs a
/// link; a new link, or a system newly sent through the platform, must be one the kept `/me` of the saved token lists
/// (what stays as it is, or goes back to 直连, is not asked again, so going back always works). What the owner said yes
/// to before was about the old way: it is asked again.
pub fn set_route(conn: &Connection, site: &str, env: &str, link: Option<&Link>, vault: Way, argo: Way) -> Result<(), BridgeError> {
    let (site, env) = crate::sites::stored_place(conn, site, env).map_err(|_| {
        BridgeError::new("NOT_FOUND", format!("没有 {} × {} 这个站点环境", site.trim(), env.trim()), format!("There is no site environment {} × {}", site.trim(), env.trim()), false)
    })?;
    if link.is_none() && !(vault.is_direct() && argo.is_direct()) {
        return Err(BridgeError::new(
            "PLATFORM_LINK_NEEDED",
            "选经过平台之前，先给这个地方选一个平台环境",
            "Pick a platform environment for this place before choosing Through the platform",
            false,
        ));
    }
    // A system that goes through the platform already, to the 平台环境 it is linked to, is not asked again: one of the
    // two can always go back to 直连 while the other stays.
    let stays = |kind, way: Way| way.is_direct() || matches!(crate::sites::route(conn, &site, &env, kind), Ok(Route::Platform(now)) if Some(&now) == link);
    let same_link = crate::sites::platform_link(conn, &site, &env).ok().flatten().as_ref() == link;
    let asked = !(same_link && stays(crate::sites::Endpoint::Vault, vault) && stays(crate::sites::Endpoint::ArgoCd, argo));
    if let Some(link) = link.filter(|_| asked) {
        listed(conn, link)?;
    }
    crate::sites::set_platform_route(conn, &site, &env, link, vault, argo).map_err(BridgeError::internal)?;
    crate::ai_bridge::confirm::forget_all();
    Ok(())
}

/// Why `set_route` refuses a system of the linked place `site` × `env` newly sent 经过平台 (what `listed` answers);
/// none where the place is not linked or its 平台环境 is listed. Said beside each switch it replaces, so a 平台环境 not
/// listed is said short, pointing to the place's picker; the whole list is the AI's (`set_route`).
pub(crate) fn link_refused(places: &dyn Places, site: &str, env: &str) -> Option<BridgeError> {
    let conn = places.db().ok()?;
    let (site, env) = crate::sites::stored_place(&conn, site, env).ok()?;
    let link = crate::sites::platform_link(&conn, &site, &env).ok().flatten()?;
    let why = listed(&conn, &link).err()?;
    if why.code != "PLATFORM_ENV_UNLISTED" {
        return Some(why);
    }
    let named = format!("{} / {} / {}", link.site, link.project, link.env);
    Some(BridgeError::new(
        "PLATFORM_ENV_UNLISTED",
        format!("这个平台令牌没有列出 {named}：点这个环境右上角的平台环境，换一个"),
        format!("This platform token does not list {named}: pick another platform environment at the top right of this environment"),
        false,
    ))
}

/// `link` is a 平台环境 the kept `/me` of the saved address and token lists.
fn listed(conn: &Connection, link: &Link) -> Result<(), BridgeError> {
    let t = target_in(conn)?;
    let (_, me) = remembered(conn, &t.address, &t.token).ok_or_else(unread)?;
    if me.scopes.iter().any(|scope| link.is(scope)) {
        return Ok(());
    }
    let names: Vec<String> = me.scopes.iter().map(|s| format!("{} / {} / {}", s.site, s.project, s.env)).collect();
    let (shown_zh, shown_en) = if names.is_empty() { ("平台没有给这个令牌列出任何平台环境".to_owned(), "the platform lists none for this token".to_owned()) } else { (format!("可选的有：{}", names.join("、")), format!("it lists: {}", names.join(", "))) };
    Err(BridgeError::new(
        "PLATFORM_ENV_UNLISTED",
        format!("平台没有给这个令牌列出平台环境 {} / {} / {}；{shown_zh}", link.site, link.project, link.env),
        format!("The platform does not list the platform environment {} / {} / {} for this token; {shown_en}", link.site, link.project, link.env),
        false,
    ))
}

/// 清除凭据 on the 平台 card: first every place goes back to 直连 and unlinked (one statement), then the token goes.
pub(crate) fn unlink_all(conn: &Connection) -> Result<(), String> {
    crate::sites::unlink_platform(conn)?;
    crate::ai_bridge::confirm::forget_all();
    Ok(())
}

/// The AI's `platform_status` (and its Tauri command): whether an address and a token are saved, the address's host
/// alone, and the kept `/me` as of now. No network call; the token and the address never in it.
pub fn status_for_ai(conn: &Connection, now: DateTime<Utc>) -> Result<Value, BridgeError> {
    let (address, token, kept) = saved(conn)?;
    let host = address.as_deref().and_then(|a| Url::parse(a).ok()).and_then(|u| u.host_str().map(str::to_owned));
    let state = token_state(conn, now)?;
    Ok(json!({
        "addressSet": address.is_some(),
        "host": host,
        "tokenSaved": token.is_some(),
        "token": state,
        "says": error::token_said(state, kept.as_ref().map(|(_, me)| me.token.expires_at.as_str())),
        "checkedAt": kept.as_ref().map(|(at, _)| *at),
        "me": kept.map(|(_, me)| me.view(now)),
    }))
}
