//! The platform's one way out: every call goes through `send`, on the shared Ops client (`http::builder`: no redirect
//! is followed, no proxy, the bundled public certificate authorities), with the token as a bearer header and never in
//! the address, and every Argo CD and Vault read within the platform's limits (`limit`); an expired token is refused
//! there before anything goes out. Every failure is said in the owner's words (`error`) with the token taken out of it.
use reqwest::header::{ACCEPT, CONTENT_TYPE, RETRY_AFTER};
use serde_json::Value;
use url::Url;

use super::limit::{self, Limits};
use super::{me, Link, Me, Target};
use crate::ai_bridge::{redact, BridgeError};
use crate::ops::http;

/// The platform's API root under its address.
const API: [&str; 2] = ["api", "v1"];

/// `GET <address>/api/v1/<segments>` at the 平台环境 `link` (its site, project and env lead the query, then `query`):
/// the JSON answer, or the error.
pub async fn get(t: &Target, link: &Link, segments: &[&str], query: &[(&str, &str)]) -> Result<Value, BridgeError> {
    get_in(&limit::LIMITS, t, Some(link), segments, query).await
}

/// `GET /me`.
pub async fn me(t: &Target) -> Result<Me, BridgeError> {
    me::parse(get_in(&limit::LIMITS, t, None, &["me"], &[]).await?)
}

/// `POST <address>/api/v1/<segments>` at the 平台环境 `link` with the JSON `body`: a change, outside the read limits and
/// sent once (PLAN D9). What the limits kept of that environment's reads is let go: it may no longer be what is there.
pub(super) async fn post(t: &Target, link: &Link, segments: &[&str], body: &Value) -> Result<Value, BridgeError> {
    let mut url = http::join(&t.base, &[&API[..], segments].concat());
    url.query_pairs_mut().extend_pairs([("site", link.site.as_str()), ("project", &link.project), ("env", &link.env)]);
    let request = http::client().post(url.clone()).header(CONTENT_TYPE, "application/json").body(body.to_string());
    let answer = send(&limit::LIMITS, t, None, segments, request, &url).await;
    limit::LIMITS.changed(&super::key_of(&t.address, &t.token), link);
    answer
}

async fn get_in(limits: &Limits, t: &Target, link: Option<&Link>, segments: &[&str], query: &[(&str, &str)]) -> Result<Value, BridgeError> {
    let mut url = http::join(&t.base, &[&API[..], segments].concat());
    if let Some(link) = link {
        url.query_pairs_mut().extend_pairs([("site", link.site.as_str()), ("project", &link.project), ("env", &link.env)]).extend_pairs(query);
    }
    send(limits, t, link, segments, http::client().get(url.clone()), &url).await
}

async fn send(limits: &Limits, t: &Target, link: Option<&Link>, segments: &[&str], request: reqwest::RequestBuilder, url: &Url) -> Result<Value, BridgeError> {
    // An expired token goes nowhere: not sent, and not answered from what the limits kept for it (PLAN D4).
    if super::TokenState::ended(t.expires_at, chrono::Utc::now()) {
        return Err(super::error::token_expired());
    }
    // Its base64 too: an answer may echo the token encoded inside a longer text.
    let secrets = redact::with_base64(redact::known_secrets([t.token.as_str()]));
    // Boxed where it is made: the limits hand it on by value, and held inline it made every read's future 12 KB, which
    // a debug build copies into each frame above (ops_investigate's nested reads overflowed a 2 MiB thread stack).
    let call = Box::pin(async {
        // Taken out of the answer as well as the error: the platform may echo the token in either.
        let mut value = answer(t, request.bearer_auth(t.token.as_str()).header(ACCEPT, "application/json"), url).await.map_err(|e| redact::remove_known_error(e, &secrets))?;
        redact::remove_known(&mut value, &secrets);
        Ok(value)
    });
    match link.and_then(|link| limit::Read::of(link, segments)) {
        Some(read) => limits.read(super::key_of(&t.address, &t.token), read, url.as_str(), call).await,
        None => call.await,
    }
}

async fn answer(t: &Target, request: reqwest::RequestBuilder, url: &Url) -> Result<Value, BridgeError> {
    // Sent once, never `http::send`'s retry: that second request would reach the platform outside its turn (`limit`).
    let response = request.send().await.map_err(|e| super::error::send_error(url, &e))?;
    let status = response.status().as_u16();
    let retry_after = response.headers().get(RETRY_AFTER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let text = http::body_text("Platform", response).await.map_err(super::error::body_failed)?;
    if !(200..300).contains(&status) {
        return Err(super::error::status_error(t.expires_at, chrono::Utc::now(), status, retry_after.as_deref(), &text));
    }
    serde_json::from_str(&text).map_err(|_| super::error::bad_response("不是 JSON", "not JSON"))
}

#[cfg(test)]
#[path = "limit_tests.rs"]
mod limit_tests;
