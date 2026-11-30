//! The Lark / Feishu open platform over HTTP: the tenant token, the bot's profile, its chats, and posting a message
//! (an app bot's `im/v1/messages`, or a group webhook). Every Lark answer carries a numeric `code`; `code_error` puts
//! the ones the owner can act on in their words. No URL (a webhook's holds its token), token or secret ever goes
//! into an error: only the host.
use std::time::Duration;

use serde_json::{json, Value};
use url::Url;

use crate::ai_bridge::BridgeError;

/// Reads (token, profile, chats) give up after this long.
const READ_TIMEOUT: Duration = Duration::from_secs(15);

fn host_of(url: &str) -> String {
    Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_else(|| "?".into())
}

/// Never reached Lark: the network, or SASE.
pub fn unreachable(host: &str) -> BridgeError {
    if !crate::sase_gate::is_open() {
        return BridgeError::gate_blocked();
    }
    BridgeError::new(
        "UNREACHABLE",
        format!("连不上 Lark/飞书（{host}）。请检查网络；如果在用 SASE，确认它已连上，然后重试"),
        format!("Cannot reach Lark/Feishu ({host}). Check the network; if you use SASE, make sure it is connected, then retry"),
        true,
    )
}

/// The send may or may not have arrived: never retried, the owner decides.
pub fn unknown(host: &str) -> BridgeError {
    BridgeError::new(
        "UNKNOWN_RESULT",
        format!("发送结果未知：消息已经发给 Lark/飞书（{host}），但没等到回答，不知道群里收到没有。Penguin 不会自动重发，请到群里看一眼再决定要不要重发"),
        format!("Send result unknown: the message went to Lark/Feishu ({host}) but no answer came back, so it may or may not have arrived. Penguin does not resend on its own; check the chat before sending again"),
        false,
    )
}

pub fn rate_limited() -> BridgeError {
    BridgeError::new("RATE_LIMITED", "发送太频繁，请稍等一会再发", "Sending too often; wait a moment and send again", true)
}

/// A Lark `code` other than 0, in the owner's words (`msg`: Lark's own reason, scrubbed and cut short).
pub fn code_error(code: i64, msg: &str) -> BridgeError {
    let reason: String = msg.chars().take(200).collect();
    let (id, zh, en, retry) = match code {
        19021 => ("SIGN_MISMATCH", "签名不对：签名密钥和 Lark/飞书 群机器人设置里的不一致，或电脑时间不准".to_owned(), "Signature rejected: the signing secret differs from the group bot's, or this computer's clock is off".to_owned(), false),
        19024 => ("KEYWORD_MISMATCH", "关键词不匹配：消息里没有群机器人设置的关键词".to_owned(), "Keyword mismatch: the message does not contain the group bot's keyword".to_owned(), false),
        19022 => ("IP_NOT_ALLOWED", "Lark/飞书 不接受从这台电脑的 IP 发的消息（群机器人设置了 IP 白名单）".to_owned(), "Lark/Feishu refused this computer's IP (the group bot has an IP allow list)".to_owned(), false),
        19001 | 19002 => ("NOT_LARK_WEBHOOK", "地址不是 Lark/飞书 群机器人地址，或这个群机器人已被删除".to_owned(), "This is not a Lark/Feishu group bot address, or the group bot was removed".to_owned(), false),
        9499 | 11232 | 99991400 | 230020 => return rate_limited(),
        10003 | 10014 | 10012 | 99991665 => ("CREDENTIALS_REJECTED", "App ID 或 App Secret 不对，请检查后重新填".to_owned(), "The App ID or App Secret is wrong; check them and enter them again".to_owned(), false),
        99991663 | 99991661 | 99991664 | 99991668 => ("TOKEN_INVALID", "Lark/飞书 不认机器人的授权（已过期或失效）。Penguin 已清掉它，下次会重新取，请再试一次".to_owned(), "Lark/Feishu rejected the bot's access token (expired or invalid). Penguin dropped it and fetches a new one next time; try again".to_owned(), true),
        230002 | 230006 | 230013 | 230027 | 99991672 | 99991679 | 230001 => ("BOT_NOT_ALLOWED", format!("机器人不在这个群，或没有权限（{reason}）"), format!("The bot is not in this chat or lacks the permission ({reason})"), false),
        _ => ("LARK_ERROR", format!("Lark/飞书 拒绝了这次请求（{code}：{reason}）"), format!("Lark/Feishu refused the request ({code}: {reason})"), false),
    };
    BridgeError::new(id, zh, en, retry)
}

/// What a request came back with: the HTTP status and the JSON body (none when it was not JSON).
struct Answer {
    status: u16,
    body: Option<Value>,
}

impl Answer {
    /// Lark's `code` (the webhook's old answers say `StatusCode`); 0 when there is none on a success.
    fn code(&self) -> Option<i64> {
        let body = self.body.as_ref()?;
        body.get("code").or_else(|| body.get("StatusCode")).and_then(Value::as_i64)
    }
    fn msg(&self) -> String {
        let body = self.body.as_ref();
        body.and_then(|b| b.get("msg").or_else(|| b.get("StatusMessage"))).and_then(Value::as_str).unwrap_or_default().to_owned()
    }
    /// The body of a success, or the error it says.
    fn ok(self, host: &str) -> Result<Value, BridgeError> {
        match self.code() {
            Some(0) => Ok(self.body.unwrap_or(Value::Null)),
            Some(code) => Err(code_error(code, &self.msg())),
            None if (200..300).contains(&self.status) && self.body.is_some() => Ok(self.body.unwrap_or(Value::Null)),
            None => Err(crate::ops::http::status_error(&format!("Lark/飞书（{host}）"), self.status, "")),
        }
    }
}

async fn answer(response: reqwest::Response) -> Result<Answer, BridgeError> {
    let status = response.status().as_u16();
    let text = crate::ops::http::body_text("Lark", response).await?;
    Ok(Answer { status, body: serde_json::from_str(&text).ok() })
}

async fn read(request: reqwest::RequestBuilder, url: &str) -> Result<Value, BridgeError> {
    let host = host_of(url);
    let response = crate::ops::http::send(request.timeout(READ_TIMEOUT)).await.map_err(|_| unreachable(&host))?;
    answer(response).await?.ok(&host)
}

/// `(token, seconds it lives)`.
pub async fn tenant_token(base: &str, app_id: &str, app_secret: &str) -> Result<(String, u64), BridgeError> {
    let url = format!("{base}/open-apis/auth/v3/tenant_access_token/internal");
    let body = read(crate::ops::http::client().post(&url).json(&json!({ "app_id": app_id, "app_secret": app_secret })), &url).await?;
    let token = body.get("tenant_access_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let expire = body.get("expire").and_then(Value::as_u64).unwrap_or(0);
    match token {
        Some(token) => Ok((token.to_owned(), expire)),
        None => Err(crate::ops::http::bad_response("Lark", "no tenant_access_token")),
    }
}

pub async fn bot_info(base: &str, token: &str) -> Result<Value, BridgeError> {
    let url = format!("{base}/open-apis/bot/v3/info");
    let body = read(crate::ops::http::client().get(&url).bearer_auth(token), &url).await?;
    body.get("bot").cloned().ok_or_else(|| crate::ops::http::bad_response("Lark", "no bot"))
}

pub async fn chats(base: &str, token: &str, page_token: Option<&str>) -> Result<Value, BridgeError> {
    let mut url = Url::parse(&format!("{base}/open-apis/im/v1/chats")).map_err(|e| BridgeError::internal(e.to_string()))?;
    url.query_pairs_mut().append_pair("page_size", "100");
    if let Some(page) = page_token {
        url.query_pairs_mut().append_pair("page_token", page);
    }
    let text = url.to_string();
    let body = read(crate::ops::http::client().get(url).bearer_auth(token), &text).await?;
    Ok(body.get("data").cloned().unwrap_or(Value::Null))
}

/// One page of a chat's members: `(open_id, name)` and the next page's token.
pub async fn chat_members(base: &str, token: &str, chat_id: &str, page_token: Option<&str>) -> Result<Value, BridgeError> {
    let mut url = Url::parse(&format!("{base}/open-apis/im/v1/chats")).map_err(|e| BridgeError::internal(e.to_string()))?;
    url.path_segments_mut().map_err(|_| BridgeError::internal("chat members url"))?.push(chat_id).push("members");
    url.query_pairs_mut().append_pair("member_id_type", "open_id").append_pair("page_size", "100");
    if let Some(page) = page_token {
        url.query_pairs_mut().append_pair("page_token", page);
    }
    let text = url.to_string();
    let body = read(crate::ops::http::client().get(url).bearer_auth(token), &text).await?;
    Ok(body.get("data").cloned().unwrap_or(Value::Null))
}

/// How a send ended.
#[derive(Debug)]
pub enum Outcome {
    Sent(Option<String>),
    Failed(BridgeError),
    Unknown(BridgeError),
}

/// Changes a card Penguin sent (`PATCH im/v1/messages/{id}`): the confirmation card becoming its result.
pub async fn patch(url: &str, token: &str, body: &Value, timeout: Duration) -> Outcome {
    let host = host_of(url);
    let request = crate::ops::http::client().patch(url).json(body).timeout(timeout).bearer_auth(token);
    let response = match request.send().await {
        Ok(response) => response,
        Err(e) if e.is_connect() => return Outcome::Failed(unreachable(&host)),
        Err(_) => return Outcome::Unknown(unknown(&host)),
    };
    match answer(response).await {
        Ok(answer) if answer.code().is_none() && answer.status >= 500 => Outcome::Unknown(unknown(&host)),
        Ok(answer) => match answer.ok(&host) {
            Ok(_) => Outcome::Sent(None),
            Err(e) => Outcome::Failed(e),
        },
        Err(_) => Outcome::Unknown(unknown(&host)),
    }
}

/// Posts one message. A request that never connected failed; one that went out and got no answer (a timeout, a
/// dropped connection, a gateway error) has an unknown result. Never retried.
pub async fn post(url: &str, token: Option<&str>, body: &Value, timeout: Duration) -> Outcome {
    let host = host_of(url);
    let mut request = crate::ops::http::client().post(url).json(body).timeout(timeout);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(e) if e.is_connect() => return Outcome::Failed(unreachable(&host)),
        Err(_) => return Outcome::Unknown(unknown(&host)),
    };
    let answer = match answer(response).await {
        Ok(answer) => answer,
        Err(_) => return Outcome::Unknown(unknown(&host)),
    };
    if answer.code().is_none() && answer.status >= 500 {
        return Outcome::Unknown(unknown(&host));
    }
    match answer.ok(&host) {
        Ok(body) => Outcome::Sent(body.pointer("/data/message_id").and_then(Value::as_str).map(str::to_owned)),
        Err(e) => Outcome::Failed(e),
    }
}
