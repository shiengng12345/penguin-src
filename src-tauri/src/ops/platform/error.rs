//! Every platform answer that is not a success, in the owner's words (zh + en), classified by HTTP status and the
//! platform's `error` word (R2b §2.2). Rules the platform forces:
//! - Only 401 means the token no longer works. The platform says `invalid_token` for wrong, expired, revoked and
//!   unused-14-days alike, so 已过期 is told apart by the `expires_at` Penguin kept against the clock.
//! - 403 is never a dead token: it means "not here, or not this" (and was also seen while Argo CD was down).
//! - 503 `api_tokens_disabled` stops every token, but it is not this token's expiry.
//! - An unknown endpoint answers an HTML 404 page: the address is not the platform's (or lacks that endpoint).
//!
//! Messages pass `BridgeError::new`'s scrubber, and the caller also takes the token itself out (`client::send`).
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use url::Url;

use super::TokenState;
use crate::ai_bridge::BridgeError;

/// Where the owner replaces the token, in both languages.
const WHERE_ZH: &str = "设置 › 连接与凭据 › 平台";
const WHERE_EN: &str = "Settings › Connections and credentials › Platform";

/// `what` in each language (a field name is the same in both).
pub(super) fn bad_response(what_zh: &str, what_en: &str) -> BridgeError {
    BridgeError::new("BAD_RESPONSE", format!("平台的回答看不懂（{what_zh}）"), format!("The platform answered in an unexpected shape ({what_en})"), false)
}

/// `http::body_text`'s two refusals (said with the system's name in both languages), in the platform's words.
pub(super) fn body_failed(error: BridgeError) -> BridgeError {
    if error.code == "TOO_LARGE" {
        return BridgeError::new("TOO_LARGE", "平台的回答太大", "The platform's answer is too large", false);
    }
    bad_response("回答被截断了", "the answer was cut off")
}

/// The request never got an answer.
pub(super) fn send_error(url: &Url, error: &reqwest::Error) -> BridgeError {
    if !crate::sase_gate::is_open() {
        return BridgeError::gate_blocked();
    }
    let host = url.host_str().unwrap_or("?");
    if crate::ops::grafana::untrusted_certificate(error) {
        return BridgeError::new(
            "CERTIFICATE_UNTRUSTED",
            format!("平台（{host}）的证书不受信任：Penguin 只信任公开的证书机构，这个地址的证书不是它们签发的。请确认地址没有填错"),
            format!("The platform's certificate ({host}) is not trusted: Penguin trusts the public certificate authorities only, and none of them issued it. Check the address"),
            false,
        );
    }
    if error.is_timeout() {
        // No answer in time: the platform, or what is behind it, is overloaded (a sign Argo CD may be down: `limit`).
        return BridgeError::new(
            "TIMEOUT",
            format!("平台（{host}）没有及时应答，稍后再试"),
            format!("The platform ({host}) did not answer in time; retry later"),
            true,
        );
    }
    if error.is_connect() {
        return BridgeError::new(
            "UNREACHABLE",
            format!("连不上平台（{host}）：请确认连着公司网络后重试"),
            format!("Cannot reach the platform ({host}): check you are on the company network, then retry"),
            true,
        );
    }
    BridgeError::new("UNREACHABLE", format!("平台（{host}）没有正常应答，请稍后重试"), format!("The platform ({host}) did not answer properly; retry later"), true)
}

/// A non-success answer. `expires_at`: what the kept `/me` says the token's end is (none: never read).
pub(super) fn status_error(expires_at: Option<DateTime<Utc>>, now: DateTime<Utc>, status: u16, retry_after: Option<&str>, body: &str) -> BridgeError {
    let json: Option<Value> = serde_json::from_str(body).ok().filter(Value::is_object);
    let word = json.as_ref().and_then(|v| v.get("error")).and_then(Value::as_str).unwrap_or("");
    // Shown only in a wrong-request sentence, cut like the detail (upstream text is never shown whole).
    let shown: String = word.chars().take(64).collect();
    let detail: String = json.as_ref().and_then(|v| v.get("detail")).and_then(Value::as_str).unwrap_or("").chars().take(300).collect();
    let (detail_zh, detail_en) = if detail.is_empty() { (String::new(), String::new()) } else { (format!("：{detail}"), format!(": {detail}")) };
    match (status, word) {
        (401, _) if TokenState::ended(expires_at, now) => token_expired(),
        (401, _) => token_rejected(),
        (403, "write_not_allowed") => BridgeError::new(
            "PLATFORM_NOT_ALLOWED",
            "这个平台令牌只能查看：做令牌时没有选「允许修改」",
            "This platform token may only view: it was made without Allow changes",
            false,
        ),
        (403, "prod_read_only") => BridgeError::new(
            "PLATFORM_NOT_ALLOWED",
            "平台在这个平台环境只让查看，任何令牌都不能在这里修改",
            "The platform lets every token only view this platform environment; nothing can be changed here",
            false,
        ),
        (403, "not_enabled_here") => BridgeError::new("PLATFORM_NOT_ALLOWED", "平台没有在这里开放这项修改", "The platform has not enabled this change here", false),
        (403, _) => BridgeError::new(
            "PLATFORM_NOT_ALLOWED",
            "平台不让这个令牌做这件事：没有这个平台环境、这个对象或这项权限。如果刚才还可以，可能是后面的 Argo CD 暂时连不上，稍后再试",
            "The platform does not let this token do this: no such platform environment, object or permission. If it worked a moment ago, Argo CD behind it may be down for now; retry later",
            false,
        ),
        (400, "reason_required") => BridgeError::new("REASON_REQUIRED", "平台要求写明原因（5 到 500 个字）", "The platform needs a reason (5 to 500 characters)", false),
        (409, "idempotency_conflict") => BridgeError::new(
            "IDEMPOTENCY_CONFLICT",
            "平台说这次修改的编号已经用在另一个内容不同的修改上，这次什么都没做；再按一次会用新的编号",
            "The platform says this change's key was already used for a different change, so nothing was done; pressing again uses a new key",
            false,
        ),
        (400, "scope_required") | (405, _) => BridgeError::new(
            "INTERNAL",
            format!("Penguin 发给平台的请求不对（HTTP {status} {shown}）{detail_zh}"),
            format!("Penguin sent the platform a wrong request (HTTP {status} {shown}){detail_en}"),
            false,
        ),
        (400, _) => BridgeError::new("INVALID_ARGS", format!("平台说这个请求不对{detail_zh}"), format!("The platform refused the request as invalid{detail_en}"), false),
        // A redirect is never followed (it could carry the token elsewhere): the address is not the API's.
        (300..=399, _) => address_wrong(status),
        (404, _) if json.is_none() => address_wrong(status),
        (404, _) => BridgeError::new("NOT_FOUND", "平台上没有这个对象", "Not found on the platform", false),
        (409, "in_progress") => BridgeError::new("BUSY", "同一个修改还在平台上进行，稍后再看结果", "The same change is still running on the platform; check again later", true),
        (409, "version_deleted") => BridgeError::new("NOT_FOUND", "这个版本已经删除或销毁", "That version was deleted or destroyed", false),
        (409, _) => {
            let mut e = BridgeError::new("CONFLICT", "平台报告冲突：刚刚有人改过它", "The platform reported a conflict: it was changed just now", false);
            // A Vault write's: the version there now.
            if let Some(current) = json.as_ref().and_then(|v| v.get("current_version")).and_then(Value::as_u64) {
                e.details = Some(Box::new(json!({ "currentVersion": current })));
            }
            e
        }
        (429, _) => rate_limited(limit_of(word), retry_after.and_then(|v| v.trim().parse().ok())),
        (502, "argocd_unavailable") => BridgeError::new("ARGOCD_UNAVAILABLE", "平台暂时连不上 Argo CD，稍后再试", "The platform cannot reach Argo CD for now; retry later", true),
        (502, _) => BridgeError::new("PLATFORM_UPSTREAM", "平台后面的 Argo CD 或 Vault 回答出错，稍后再试", "Argo CD or Vault behind the platform answered with an error; retry later", true),
        (503, "api_tokens_disabled") => BridgeError::new(
            "PLATFORM_OFF",
            "平台的管理员暂时关掉了所有平台令牌（不是你的令牌过期了），等平台重新打开后再试",
            "The platform's administrators have switched every platform token off for now (your token has not expired); retry once they switch it back on",
            false,
        ),
        (503, "unavailable") => {
            let mut e = BridgeError::new("PLATFORM_UPSTREAM", "平台暂时发不出这个请求，什么都没有改，稍后再试", "The platform could not send this on for now; nothing was changed. Retry later", true);
            // Unlike the 502 and 504 of the same code: the platform says it sent nothing on (`write::change`).
            e.details = Some(Box::new(json!({ "nothingRan": true })));
            e
        }
        // The gateway in front gave up waiting: what is behind it is overloaded or down.
        (504, _) => BridgeError::new("PLATFORM_UPSTREAM", "平台等后面的 Argo CD 或 Vault 回答超时了，稍后再试", "The platform timed out waiting for Argo CD or Vault behind it; retry later", true),
        (500..=599, _) => BridgeError::new("SERVER_ERROR", format!("平台出错了（HTTP {status}）"), format!("The platform failed (HTTP {status})"), true),
        _ => BridgeError::new("FAILED", format!("平台返回 HTTP {status}{detail_zh}"), format!("The platform answered HTTP {status}{detail_en}"), false),
    }
}

/// What an AI does about a token that no longer works: only the person can bring it back, in Penguin.
const REPLACE_IT: &str = "tell the user to replace it in Penguin: Settings › Connections and credentials › Platform › Replace token (换令牌). Do not retry: nothing goes through the platform until then";

/// The token's state in plain words for an AI (`platform_status`, and the refusals' `fix`): what it means and what the
/// user does about it. `expires_at`: the token's end as the platform sent it.
pub(super) fn token_said(state: TokenState, expires_at: Option<&str>) -> String {
    let end = expires_at.map(|at| format!(" (at {at})")).unwrap_or_default();
    match state {
        TokenState::None => "No platform token is saved: the user adds the platform address and token in Penguin, Settings › Connections and credentials › Platform.".to_owned(),
        TokenState::Unread => "Penguin has not read yet what the platform token may do: tell the user to press Test connection in Penguin, Settings › Connections and credentials › Platform.".to_owned(),
        TokenState::Valid => format!("The platform token works; it ends in more than 7 days{end}."),
        TokenState::Expiring => format!("The platform token expires within 7 days{end}: tell the user to replace it in Penguin before then, Settings › Connections and credentials › Platform › Replace token (换令牌)."),
        TokenState::Expired => format!("The platform token has expired: {REPLACE_IT}."),
        TokenState::Rejected => format!("The platform refused the platform token (revoked, unused for 14 days, or mistyped): {REPLACE_IT}."),
    }
}

/// The token's `expires_at` has come (PLAN D4): Penguin says so before anything is sent, and never goes another way.
pub(super) fn token_expired() -> BridgeError {
    BridgeError::new(
        "PLATFORM_TOKEN_EXPIRED",
        format!("平台令牌已经过期，经过平台的操作都停了：请到 {WHERE_ZH} 点「换令牌」"),
        format!("The platform token has expired, so everything through the platform has stopped: press Replace token in {WHERE_EN}"),
        false,
    )
    .with_details(Vec::new(), token_said(TokenState::Expired, None))
}

/// A 401 before the token's `expires_at`: the platform no longer takes it (it says `invalid_token` for every cause).
pub(super) fn token_rejected() -> BridgeError {
    BridgeError::new(
        "PLATFORM_TOKEN_REJECTED",
        format!("平台不认这个平台令牌：可能被撤销了、14 天没用自动停了，或者填错了。请到 {WHERE_ZH} 换令牌"),
        // Not "token: it …": the scrubber would read that as a key and its value.
        format!("The platform does not accept this platform token. It may have been revoked, stopped after 14 days unused, or been mistyped. Replace it in {WHERE_EN}"),
        false,
    )
    .with_details(Vec::new(), token_said(TokenState::Rejected, None))
}

fn address_wrong(status: u16) -> BridgeError {
    BridgeError::new(
        "PLATFORM_ADDRESS_WRONG",
        format!("这个地址上没有平台的接口（HTTP {status}）：请到 {WHERE_ZH} 确认填的是平台的地址"),
        format!("There is no platform API at this address (HTTP {status}): check the address in {WHERE_EN}"),
        false,
    )
}

/// Which of the platform's limits a 429's `error` word names.
fn limit_of(word: &str) -> &'static str {
    match word {
        "write_rate_limited" => "writes",
        "vault_quota_exceeded" => "vault",
        _ => "reads",
    }
}

/// 429 of `limit` (`limit_of`), with the seconds to wait when known (`details.retryAfterSeconds`, `details.limit`).
pub(super) fn rate_limited(limit: &str, seconds: Option<u64>) -> BridgeError {
    let (limit, what_zh, what_en) = match limit {
        "writes" => ("writes", "这一分钟在平台修改的次数用完了", "This minute's changes through the platform are used up"),
        "vault" => ("vault", "这一小时在平台读 Vault 密钥的次数用完了（两个令牌合计）", "This hour's Vault secret reads through the platform are used up (both of your tokens together)"),
        _ => ("reads", "这一分钟在平台调用的次数用完了", "This minute's calls to the platform are used up"),
    };
    let (when_zh, when_en) = match seconds {
        Some(s) if s >= 120 => (format!("约 {} 分钟后再试", s.div_ceil(60)), format!("retry in about {} minutes", s.div_ceil(60))),
        Some(s) => (format!("{s} 秒后再试"), format!("retry in {s} s")),
        None => ("稍后再试".to_owned(), "retry later".to_owned()),
    };
    let mut error = BridgeError::new("RATE_LIMITED", format!("{what_zh}，{when_zh}"), format!("{what_en}; {when_en}"), true);
    error.details = Some(Box::new(json!({ "limit": limit, "retryAfterSeconds": seconds })));
    error
}
