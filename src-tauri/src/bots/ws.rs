//! Lark / Feishu's long connection ("事件与回调 › 使用长连接接收事件"): how an app bot hears @mentions and card button
//! clicks without a public address. Written from Lark's open protocol as its maintained SDKs speak it
//! (larksuite-oapi-sdk-rs `ws`, MIT; the Go and Node SDKs), not with the SDK itself: that one needs `protoc` at build
//! time and brings its own HTTP stack, which would bypass Penguin's (no proxy, no redirects, SASE errors).
//!
//! 1. `POST {origin}/callback/ws/endpoint` with the App ID and Secret gives a `wss://` address (its `service_id` query
//!    is echoed in pings) and the ping interval.
//! 2. Every WebSocket message is a protobuf `Frame`. `method` 0 is control (ping / pong), 1 is data. A data frame of
//!    type `event` carries one event's JSON (`sum` > 1: in parts, joined by `message_id` and `seq`). Every event is
//!    answered with the same frame and payload `{"code":200,"data":base64(answer)}`: a card click's answer (a toast and
//!    the card to show) rides back that way, within Lark's 3 seconds.
//! 3. Penguin pings every interval; nothing heard for two intervals and a bit means the connection is gone.
//!
//! The secret goes only into the endpoint request's body; no error carries it, the token, or the `wss://` address
//! (its query holds a ticket).
use std::collections::HashMap;
use std::time::{Duration, Instant};

use base64::Engine;
use futures::{SinkExt, StreamExt};
use prost::Message as _;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_util::sync::CancellationToken;

use crate::ai_bridge::BridgeError;

pub const METHOD_CONTROL: i32 = 0;
pub const METHOD_DATA: i32 = 1;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Lark's default until its `ClientConfig` says otherwise.
const DEFAULT_PING: Duration = Duration::from_secs(120);
/// Parts of one event that never all arrive are dropped after this long.
const PARTS_LIVE: Duration = Duration::from_secs(5);

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct Header {
    #[prost(string, required, tag = "1")]
    pub key: String,
    #[prost(string, required, tag = "2")]
    pub value: String,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct Frame {
    #[prost(uint64, required, tag = "1")]
    pub seq_id: u64,
    #[prost(uint64, required, tag = "2")]
    pub log_id: u64,
    #[prost(int32, required, tag = "3")]
    pub service: i32,
    #[prost(int32, required, tag = "4")]
    pub method: i32,
    #[prost(message, repeated, tag = "5")]
    pub headers: Vec<Header>,
    #[prost(string, optional, tag = "6")]
    pub payload_encoding: Option<String>,
    #[prost(string, optional, tag = "7")]
    pub payload_type: Option<String>,
    #[prost(bytes = "vec", optional, tag = "8")]
    pub payload: Option<Vec<u8>>,
    #[prost(string, optional, tag = "9")]
    pub log_id_new: Option<String>,
}

impl Frame {
    pub fn header(&self, key: &str) -> Option<&str> {
        self.headers.iter().find(|h| h.key == key).map(|h| h.value.as_str())
    }
}

fn header(key: &str, value: &str) -> Header {
    Header { key: key.into(), value: value.into() }
}

pub fn ping(service: i32) -> Frame {
    Frame { method: METHOD_CONTROL, service, headers: vec![header("type", "ping")], ..Default::default() }
}

fn pong(to: &Frame) -> Frame {
    Frame { method: METHOD_CONTROL, service: to.service, seq_id: to.seq_id, log_id: to.log_id, headers: vec![header("type", "pong")], ..Default::default() }
}

/// The answer to a data frame: the same frame, its payload `{"code":200,"data":base64(answer)}` (no `data` without one).
pub fn ack(to: &Frame, answer: Option<&Value>, took: Duration) -> Frame {
    let mut payload = json!({ "code": 200 });
    if let Some(answer) = answer {
        payload["data"] = json!(base64::engine::general_purpose::STANDARD.encode(answer.to_string()));
    }
    let mut headers = to.headers.clone();
    headers.push(header("biz_rt", &took.as_millis().to_string()));
    Frame { headers, payload: Some(payload.to_string().into_bytes()), ..to.clone() }
}

/// Joins an event sent in parts (`sum` > 1); one in one frame comes back at once.
#[derive(Default)]
pub struct Parts(HashMap<String, Pending>);

/// When the first part came, and the parts so far.
type Pending = (Instant, Vec<Option<Vec<u8>>>);

impl Parts {
    pub fn take(&mut self, frame: &Frame) -> Option<Vec<u8>> {
        let sum: usize = frame.header("sum").and_then(|s| s.parse().ok()).unwrap_or(1);
        let payload = frame.payload.clone().unwrap_or_default();
        if sum <= 1 {
            return Some(payload);
        }
        if sum > 64 {
            return None;
        }
        self.0.retain(|_, (at, _)| at.elapsed() < PARTS_LIVE);
        let id = frame.header("message_id").unwrap_or_default().to_owned();
        let seq: usize = frame.header("seq").and_then(|s| s.parse().ok()).unwrap_or(usize::MAX);
        let (_, parts) = self.0.entry(id.clone()).or_insert_with(|| (Instant::now(), vec![None; sum]));
        if parts.len() != sum || seq >= sum {
            return None;
        }
        parts[seq] = Some(payload);
        if parts.iter().all(Option::is_some) {
            let (_, parts) = self.0.remove(&id)?;
            return Some(parts.into_iter().flatten().flatten().collect());
        }
        None
    }
}

/// Where to connect and how often to ping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub url: String,
    pub service: i32,
    pub ping: Duration,
}

/// Lark's answer to the endpoint request.
pub fn endpoint_of(body: &Value) -> Result<Endpoint, BridgeError> {
    match body.get("code").and_then(Value::as_i64) {
        Some(0) => {}
        Some(code) => return Err(super::lark::code_error(code, body.get("msg").and_then(Value::as_str).unwrap_or(""))),
        None => return Err(crate::ops::http::bad_response("Lark", "no code in the long-connection answer")),
    }
    let url = body.pointer("/data/URL").and_then(Value::as_str).filter(|u| u.starts_with("wss://")).ok_or_else(|| crate::ops::http::bad_response("Lark", "no wss address"))?;
    let service = url::Url::parse(url).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == "service_id").and_then(|(_, v)| v.parse().ok())).unwrap_or(0);
    let ping = body.pointer("/data/ClientConfig/PingInterval").and_then(Value::as_u64).filter(|s| (5..=600).contains(s)).map_or(DEFAULT_PING, Duration::from_secs);
    Ok(Endpoint { url: url.to_owned(), service, ping })
}

pub async fn endpoint(origin: &str, app_id: &str, app_secret: &str) -> Result<Endpoint, BridgeError> {
    let url = format!("{origin}/callback/ws/endpoint");
    let host = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let response = crate::ops::http::client()
        .post(&url)
        .header("locale", "zh")
        .json(&json!({ "AppID": app_id, "AppSecret": app_secret }))
        .timeout(CONNECT_TIMEOUT)
        .send()
        .await
        .map_err(|_| super::lark::unreachable(&host))?;
    let text = crate::ops::http::body_text("Lark", response).await?;
    endpoint_of(&serde_json::from_str(&text).map_err(|_| crate::ops::http::bad_response("Lark", "the long-connection answer is not JSON"))?)
}

fn lost(why: &str) -> BridgeError {
    BridgeError::new("LISTEN_LOST", format!("和 Lark/飞书 的长连接断了（{why}），Penguin 会自己重连"), format!("The long connection to Lark/Feishu dropped ({why}); Penguin reconnects by itself"), true)
}

/// What one event's handler answers: the reply to put in the ack (a card click's toast and card), if any.
pub type Answer = futures::future::BoxFuture<'static, Option<Value>>;

/// One connection: connects to `endpoint`, calls `ready`, then hands every event's JSON to `on_event` and acks it with
/// what that answers, until the connection ends (`Ok`: Lark closed it, or `stop`), a ping goes unanswered, or it
/// fails. Handlers answer quickly (a card click within 3 s): slow work is theirs to spawn.
pub async fn session(endpoint: &Endpoint, stop: &CancellationToken, ready: &(dyn Fn() + Send + Sync), on_event: &(dyn Fn(Value) -> Answer + Send + Sync)) -> Result<(), BridgeError> {
    let connect = tokio_tungstenite::connect_async(endpoint.url.as_str());
    let (stream, _) = tokio::select! {
        _ = stop.cancelled() => return Ok(()),
        r = tokio::time::timeout(CONNECT_TIMEOUT, connect) => match r {
            Ok(Ok(pair)) => pair,
            Ok(Err(_)) | Err(_) => return Err(super::lark::unreachable("Lark long connection")),
        },
    };
    ready();
    let (mut write, mut read) = stream.split();
    let mut parts = Parts::default();
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + endpoint.ping, endpoint.ping);
    let quiet = endpoint.ping * 2 + Duration::from_secs(5);
    let mut heard = tokio::time::Instant::now();
    loop {
        let next = tokio::select! {
            _ = stop.cancelled() => {
                let _ = write.send(WsMessage::Close(None)).await;
                return Ok(());
            }
            _ = ping.tick() => {
                if heard.elapsed() > quiet {
                    return Err(lost("没有回应"));
                }
                write.send(WsMessage::Binary(ping_frame(endpoint.service).into())).await.map_err(|_| lost("发不出去"))?;
                continue;
            }
            next = read.next() => next,
        };
        let data = match next {
            None => return Ok(()),
            Some(Err(_)) => return Err(lost("读不到")),
            Some(Ok(WsMessage::Close(_))) => return Ok(()),
            Some(Ok(WsMessage::Binary(data))) => data,
            Some(Ok(_)) => continue,
        };
        heard = tokio::time::Instant::now();
        let Ok(frame) = Frame::decode(data.as_ref()) else { continue };
        let reply = match (frame.method, frame.header("type")) {
            (METHOD_CONTROL, Some("ping")) => Some(pong(&frame)),
            (METHOD_DATA, Some("event")) => match parts.take(&frame) {
                Some(payload) => {
                    let started = Instant::now();
                    let answer = match serde_json::from_slice::<Value>(&payload) {
                        Ok(event) => on_event(event).await,
                        Err(_) => None,
                    };
                    Some(ack(&frame, answer.as_ref(), started.elapsed()))
                }
                None => None,
            },
            _ => None,
        };
        if let Some(reply) = reply {
            write.send(WsMessage::Binary(reply.encode_to_vec().into())).await.map_err(|_| lost("发不出去"))?;
        }
    }
}

fn ping_frame(service: i32) -> Vec<u8> {
    ping(service).encode_to_vec()
}
