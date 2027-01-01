//! Broker (Pulsar): connections, topics, reading messages (one page, live and
//! search as streams read with `stream_read`), and sending.
//!
//! - A connection is added or changed WITHOUT its token: the owner types tokens
//!   in the app (`broker_set_connection_token` is UI only). The AI may not point
//!   a connection that holds a token at another address.
//! - Sending is prepare (freeze the exact bytes, idempotency key = ledger key)
//!   then execute, always asked (even under Allow), on a card that shows the
//!   frozen body. The confirmation token stays in the app. A send whose
//!   outcome is unknown is never retried here: read it with broker_get_send and
//!   settle it with broker_resolve_send.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

use super::{add, object, parse, str_arg, summary, text, to_json, Spec};
use crate::ai_bridge::{authorize, streams, BridgeError, Capability};
use crate::broker::commands::{self as cmd, CommandError};
use crate::broker::topic_session::SessionOwner;

pub(crate) const READ: Capability = crate::capability!(broker, read, Allow);
pub(crate) const READ_MESSAGES: Capability = crate::capability!(broker, read_messages, Allow);
/// Opening an idle topic Pulsar may delete when inactive (the open rule's confirm).
pub(crate) const OPEN_IDLE: Capability = crate::capability!(broker, open_idle_topic, Ask);
pub(crate) const CONNECTIONS: Capability = crate::capability!(broker, manage_connections, Ask);
pub(crate) const SWITCH_SENDING: Capability = crate::capability!(broker, stop_resume, Ask);
pub(crate) const CREATE_TOPIC: Capability = crate::capability!(broker, create_topic, Ask);
pub(crate) const PREPARE: Capability = crate::capability!(broker, send_prepare, Allow);
pub(crate) const SEND: Capability = crate::capability!(broker, send, Ask);
pub(crate) const RESOLVE: Capability = crate::capability!(broker, resolve_send, Ask);

/// The window label AI live sessions and searches are counted under.
const AI_WINDOW: &str = "ai-bridge";

fn cmd_failed(error: CommandError) -> BridgeError {
    match error {
        CommandError::Broker(e) => {
            let code = serde_json::to_value(e.code).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_else(|| "FAILED".into());
            BridgeError::new(&code, zh_for(&code, &e.message), e.message, e.retryable)
        }
        CommandError::Other(message) => BridgeError::failed(message),
    }
}

fn s(args: &Value, key: &str) -> String {
    str_arg(args, key).unwrap_or_default().to_string()
}

fn b(args: &Value, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn topic_name(args: &Value) -> String {
    let domain = if args.get("persistent").and_then(Value::as_bool).unwrap_or(true) { "persistent" } else { "non-persistent" };
    format!("{domain}://{}/{}/{}", s(args, "tenant"), s(args, "namespace"), s(args, "topic"))
}

fn read_summary(what: &str, args: &Value) -> crate::ai_bridge::ConfirmSummary {
    summary(format!("Broker：{what}"), s(args, "connectionId"), what, args.to_string())
}

macro_rules! envelope {
    ($call:expr) => {
        to_json($call.await.map_err(BridgeError::failed)?)
    };
}

// --- connections ----------------------------------------------------------------------------

async fn list_connections(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list connections", &args)).await?;
    envelope!(cmd::broker_list_connections())
}

async fn test_connection(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("test a connection", &args)).await?;
    envelope!(cmd::broker_test_connection(s(&args, "connectionId")))
}

/// Only this computer's 127.0.0.1:6650 / :8080, without a token: never another host.
async fn find_local(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("look for a Pulsar on this computer", &args)).await?;
    to_json(cmd::broker_find_local().await.map_err(BridgeError::failed)?)
}

async fn connection_extras(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("connection states", &args)).await?;
    to_json(cmd::broker_list_connection_extras().await.map_err(cmd_failed)?)
}

/// Address, auth and TLS of a connection that holds a token are the owner's to change.
const TOKEN_BOUND: [&str; 5] = ["admin_url", "broker_url", "auth_type", "tls_verify", "tls_ca_path"];

async fn upsert_connection(args: Value) -> Result<Value, BridgeError> {
    let draft: cmd::ConnectionDto = parse(args["connection"].clone())?;
    if draft.id.trim().is_empty() || draft.name.trim().is_empty() {
        return Err(BridgeError::invalid("connection.id and connection.name are required"));
    }
    let target = format!("{} ({} / {})", draft.name, draft.admin_url, draft.broker_url);
    let ask = summary(format!("保存 Pulsar 连接 {}", draft.name), target, "add or change a Pulsar connection (no token: the owner enters it in Penguin)", args["connection"].to_string());
    authorize(&CONNECTIONS, None, None, ask).await?;
    let id = draft.id.clone();
    let existing = tokio::task::spawn_blocking(move || {
        let conn = crate::db::open_product_db_shared()?;
        crate::broker::store::get_connection(&conn, &id).map_err(|e| e.message)
    })
    .await
    .map_err(|e| BridgeError::internal(e.to_string()))?
    .map_err(BridgeError::failed)?;
    if let Some(row) = existing.filter(|row| row.secret_handle_id.is_some()) {
        let before = json!({ "admin_url": row.admin_url, "broker_url": row.broker_url, "auth_type": row.auth_type, "tls_verify": row.tls_verify, "tls_ca_path": row.tls_ca_path });
        let after = json!({ "admin_url": draft.admin_url, "broker_url": draft.broker_url, "auth_type": draft.auth_type, "tls_verify": draft.tls_verify, "tls_ca_path": draft.tls_ca_path });
        if let Some(field) = TOKEN_BOUND.iter().find(|f| before[**f] != after[**f]) {
            return Err(BridgeError::new(
                "TOKEN_BOUND",
                format!("这个连接保存了 token，{field} 只能由负责人在 Penguin 里修改"),
                format!("This connection holds a token: only the owner can change its {field} in Penguin"),
                false,
            ));
        }
    }
    // No token from the AI, ever: the owner types it in the app.
    to_json(cmd::broker_upsert_connection(draft, None, None).await.map_err(BridgeError::failed)?)
}

async fn archive_connection(args: Value) -> Result<Value, BridgeError> {
    let id = s(&args, "connectionId");
    let version = args["expectedConfigVersion"].as_i64().unwrap_or(0);
    authorize(&CONNECTIONS, None, None, summary("归档 Pulsar 连接".into(), id.clone(), "archive a connection (no more reads or sends)", String::new())).await?;
    to_json(cmd::broker_archive_connection(id, version).await.map_err(cmd_failed)?)
}

async fn set_masks(args: Value) -> Result<Value, BridgeError> {
    let id = s(&args, "connectionId");
    let rules: Vec<crate::broker::connection_extras::MaskRule> = parse(args["rules"].clone())?;
    authorize(&CONNECTIONS, None, None, summary("修改 Pulsar 脱敏规则".into(), id.clone(), "replace the masking rules", args["rules"].to_string())).await?;
    to_json(cmd::broker_set_connection_masks(id, rules).await.map_err(cmd_failed)?)
}

async fn stop_sending(args: Value) -> Result<Value, BridgeError> {
    let id = s(&args, "connectionId");
    authorize(&SWITCH_SENDING, None, None, summary("停止 Pulsar 发送".into(), id.clone(), "stop sending through this connection", String::new())).await?;
    to_json(cmd::broker_stop_connection(id).await.map_err(cmd_failed)?)
}

async fn resume_sending(args: Value) -> Result<Value, BridgeError> {
    let id = s(&args, "connectionId");
    authorize(&SWITCH_SENDING, None, None, summary("恢复 Pulsar 发送".into(), id.clone(), "resume sending through this connection", String::new())).await?;
    to_json(cmd::broker_resume_connection(id).await.map_err(cmd_failed)?)
}

// --- topology and topics --------------------------------------------------------------------

async fn tenants(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list tenants", &args)).await?;
    let mut out = envelope!(cmd::broker_list_tenants(s(&args, "connectionId"), b(&args, "refresh")))?;
    if stale(&out) {
        // Past its freshness window: read Pulsar again (failing, the cached list comes back with its age).
        out = envelope!(cmd::broker_list_tenants(s(&args, "connectionId"), true))?;
    }
    cache_note(&mut out);
    Ok(out)
}

async fn namespaces(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list namespaces", &args)).await?;
    let mut out = envelope!(cmd::broker_list_namespaces(s(&args, "connectionId"), s(&args, "tenant"), b(&args, "refresh")))?;
    if stale(&out) {
        out = envelope!(cmd::broker_list_namespaces(s(&args, "connectionId"), s(&args, "tenant"), true))?;
    }
    cache_note(&mut out);
    Ok(out)
}

/// A cached answer past its freshness window (or stamped ahead of the clock).
fn stale(out: &Value) -> bool {
    out["source"] == "cache" && out.pointer("/cacheObservation/freshness").and_then(Value::as_str) != Some("fresh")
}

/// A cached answer says how old it is, in Chinese (UAT 2026-11-29: a 95-minute-old tenant list, said only in ms).
fn cache_note(out: &mut Value) {
    if out["source"] != "cache" {
        return;
    }
    let age = match out.pointer("/cacheObservation/ageMs").and_then(Value::as_u64) {
        Some(ms) if ms >= 60_000 => format!("{} 分钟前", ms / 60_000),
        Some(ms) => format!("{} 秒前", ms / 1000),
        None => "不知多久以前（缓存时间比本机时钟还晚）".to_owned(),
    };
    let fresh = out.pointer("/cacheObservation/freshness").and_then(Value::as_str) == Some("fresh");
    out["zh"] = json!(format!("这是 {age}缓存的列表{}；要最新的传 refresh: true", if fresh { "" } else { "，重新读 Pulsar 没成功，用的是上次的结果" }));
}

async fn topics(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list topics", &args)).await?;
    let query = crate::broker::topic_folding::PageQueryDto {
        offset: args["offset"].as_u64().unwrap_or(0) as usize,
        limit: args["limit"].as_u64().unwrap_or(50).clamp(1, 500) as usize,
        search: str_arg(&args, "search").map(str::to_owned),
        sort_by: str_arg(&args, "sortBy").map(str::to_owned),
        sort_dir: str_arg(&args, "sortDir").map(str::to_owned),
    };
    let out = envelope!(cmd::broker_list_topics(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace"), query, b(&args, "refresh")))?;
    let (offset, total) = (out["data"]["offset"].as_u64().unwrap_or(0) as usize, out["data"]["total"].as_u64().unwrap_or(0) as usize);
    Ok(fit_page(out, "/data/items", "broker_list_topics", &args, offset, total))
}

async fn non_persistent(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list non-persistent topics", &args)).await?;
    envelope!(cmd::broker_list_non_persistent_topics(
        s(&args, "connectionId"),
        s(&args, "tenant"),
        s(&args, "namespace"),
        b(&args, "capabilityKnown"),
        str_arg(&args, "brokerVersion").map(str::to_owned)
    ))
}

async fn summaries(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("topic summaries", &args)).await?;
    let out = envelope!(cmd::broker_get_topic_summaries(
        s(&args, "connectionId"),
        s(&args, "tenant"),
        s(&args, "namespace"),
        b(&args, "includeNonPersistent"),
        args.get("includeSnapshot").and_then(Value::as_bool)
    ))?;
    Ok(page(out, "/data/rows", "broker_topic_summaries", &args))
}

async fn find_topic(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("find a topic", &args)).await?;
    envelope!(cmd::broker_find_topic(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace"), s(&args, "topic"), b(&args, "persistent")))
}

async fn topic_names(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list topic names", &args)).await?;
    let out = envelope!(cmd::broker_list_topic_names(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace"), b(&args, "includeNonPersistent")))?;
    Ok(page(out, "/data", "broker_list_topic_names", &args))
}

/// One page of a long list, as much as fits the answer from `offset` (at most `limit`), with the total and the exact
/// next call (UAT 2026-11-29: 4,543 topic names, the answer kept 1,319 and named no way to the rest).
fn page(mut out: Value, pointer: &str, tool: &str, args: &Value) -> Value {
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = args.get("limit").and_then(Value::as_u64).map_or(usize::MAX, |l| l as usize);
    let Some(list) = out.pointer_mut(pointer).and_then(Value::as_array_mut) else { return out };
    let total = list.len();
    *list = std::mem::take(list).into_iter().skip(offset).take(limit).collect();
    fit_page(out, pointer, tool, args, offset, total)
}

/// `page` for items already from `offset` of `total`: as many as fit, and the page note.
fn fit_page(mut out: Value, pointer: &str, tool: &str, args: &Value, offset: usize, total: usize) -> Value {
    let Some(list) = out.pointer_mut(pointer).and_then(Value::as_array_mut) else { return out };
    let mut items = std::mem::take(list);
    // Room for the rest of the answer and this page's own note.
    let size = crate::ai_bridge::envelope::size;
    let budget = crate::ai_bridge::catalog::result_cap(tool).saturating_sub(size(&out) + 2048);
    let mut used = 2;
    let fits = items.iter().position(|item| {
        used += size(item) + 1;
        used > budget
    });
    items.truncate(fits.unwrap_or(items.len()).max(1));
    let returned = items.len();
    if let Some(list) = out.pointer_mut(pointer) {
        *list = Value::Array(items);
    }
    let next = offset + returned;
    let mut page = json!({ "total": total, "offset": offset, "returned": returned, "truncated": next < total });
    if next < total {
        let mut call = args.clone();
        call["offset"] = json!(next);
        page["next"] = json!({ "tool": tool, "args": call });
        page["zh"] = json!(format!("共 {total} 项，这一页是第 {}–{next} 项，没有全部列出：用 next 里的调用（{tool}，offset {next}）继续取", offset + 1));
        page["en"] = json!(format!("{total} in all; this page holds {}–{next}, not all of them: make the call in next ({tool}, offset {next}) for the rest", offset + 1));
    }
    out["page"] = page;
    out
}

async fn topic_detail(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("topic detail", &args)).await?;
    envelope!(cmd::broker_get_topic_detail(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace"), s(&args, "topic"), b(&args, "persistent")))
}

async fn topic_observe(args: Value) -> Result<Value, BridgeError> {
    let request: cmd::TopicObserveRequestDto = parse(args.get("observe").cloned().unwrap_or(json!({})))?;
    authorize(&READ, None, None, read_summary("topic detail with observations", &args)).await?;
    envelope!(cmd::broker_get_topic_detail_observe(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace"), s(&args, "topic"), b(&args, "persistent"), request))
}

async fn overview(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("Pulsar overview", &args)).await?;
    envelope!(cmd::broker_get_overview(s(&args, "connectionId")))
}

async fn create_topic_policy(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("inactive-topic policy", &args)).await?;
    envelope!(cmd::broker_get_create_topic_policy(s(&args, "connectionId"), s(&args, "tenant"), s(&args, "namespace")))
}

async fn create_topic(args: Value) -> Result<Value, BridgeError> {
    let request: cmd::CreateTopicRequestDto = parse(args["request"].clone())?;
    let domain = if request.persistent { "persistent" } else { "non-persistent" };
    let target = format!("{domain}://{}/{}/{} ({} partitions)", request.tenant, request.namespace, request.name, request.partitions);
    authorize(&CREATE_TOPIC, None, None, summary("创建 Pulsar topic".into(), target, "create a topic", args["request"].to_string())).await?;
    envelope!(cmd::broker_create_topic(s(&args, "connectionId"), request))
}

// --- topic sessions (the open rule) ---------------------------------------------------------

/// The topic sessions the AI began (`broker_sessions` lists those still alive).
fn ai_sessions() -> &'static Mutex<Vec<String>> {
    static SESSIONS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    SESSIONS.get_or_init(Mutex::default)
}

/// An AI session: it ends the AI's older session of the connection, never the Broker page's.
async fn new_session(connection_id: String) -> Result<String, BridgeError> {
    let id = cmd::begin_topic_session_for(connection_id, SessionOwner::Ai).await.map_err(BridgeError::failed)?;
    let registry = crate::broker::topic_session::TopicSessionRegistry::global();
    let mut mine = ai_sessions().lock().unwrap_or_else(|e| e.into_inner());
    mine.retain(|s| registry.connection_of(s).is_some());
    mine.push(id.clone());
    Ok(id)
}

async fn begin_session(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("begin a topic session", &args)).await?;
    Ok(json!({ "sessionId": new_session(s(&args, "connectionId")).await? }))
}

/// `broker_sessions`: the topic sessions the AI began that are still alive (with their opened topics), and the AI's
/// open stream cursors (live views, searches, console follows).
async fn sessions(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("list the AI's sessions", &args)).await?;
    let registry = crate::broker::topic_session::TopicSessionRegistry::global();
    let mut mine = ai_sessions().lock().unwrap_or_else(|e| e.into_inner());
    mine.retain(|s| registry.connection_of(s).is_some());
    let sessions: Vec<Value> = mine
        .iter()
        .map(|id| {
            let opened = registry.opened(id);
            let mut one = json!({ "sessionId": id, "connectionId": registry.connection_of(id), "openedTopics": opened });
            // Empty but kept: the AI may open another topic in it (UAT 2026-11-29 asked why it stays).
            if opened.is_empty() {
                one["zh"] = json!("没有打开的 topic 了，但会话还在：可以继续用它打开别的 topic；下次在这个连接上 broker_begin_topic_session 时它会自动结束，不占用 Pulsar 资源");
                one["en"] = json!("No topic open any more; the session stays so another topic can be opened in it. It ends by itself at the next broker_begin_topic_session on this connection and holds nothing on Pulsar");
            }
            one
        })
        .collect();
    Ok(json!({ "sessions": sessions, "streams": streams::list_ai(), "note": "a new AI session on a connection ends the AI's older one there (never the Broker page's); streams expire after 10 idle minutes" }))
}

const MAX_TAIL: u64 = 20;

/// `broker_topic_tail`: open the topic (in the given session, or one of this call's own that ends with it and ends no
/// other session), read its last `count` entries from the latest (masks applied, as broker_view_messages), and close it
/// again if this call opened it. Read only.
async fn topic_tail(args: Value) -> Result<Value, BridgeError> {
    let count = args.get("count").and_then(Value::as_u64).unwrap_or(5);
    if !(1..=MAX_TAIL).contains(&count) {
        return Err(BridgeError::invalid("count is 1-20"));
    }
    authorize(&READ_MESSAGES, None, None, summary("Broker：读取最新消息".into(), topic_name(&args), "read the latest messages (open, read, close)", args.to_string())).await?;
    let connection = s(&args, "connectionId");
    let (session, own) = match str_arg(&args, "sessionId") {
        Some(id) => (id.to_owned(), None),
        None => {
            let id = cmd::begin_topic_session_for(connection.clone(), SessionOwner::Call).await.map_err(BridgeError::failed)?;
            (id.clone(), Some(EndSession(id)))
        }
    };
    let shown_session = own.is_none().then(|| session.clone());
    let full_name = topic_name(&args);
    let registry = crate::broker::topic_session::TopicSessionRegistry::global();
    let was_open = registry.opened(&session).contains(&full_name);
    if !was_open {
        let open = to_json(
            cmd::broker_open_topic(connection.clone(), session.clone(), s(&args, "tenant"), s(&args, "namespace"), s(&args, "topic"), b(&args, "persistent"), false)
                .await
                .map_err(BridgeError::failed)?,
        )?;
        if open.pointer("/data/state").and_then(Value::as_str) != Some("opened") {
            // Not opened (an idle topic Pulsar may delete, a missing topic, or a failure): nothing was read.
            return Ok(json!({ "sessionId": shown_session, "topic": full_name, "opened": false, "open": open, "hint": not_opened(&open).2 }));
        }
    }
    let mut entries = Vec::new();
    let mut stopped = None;
    let mut guidance = None;
    for position in 1..=count {
        let request = json!({ "connection_id": connection, "session_id": session, "tenant": s(&args, "tenant"), "namespace": s(&args, "namespace"), "topic": s(&args, "topic"), "persistent": b(&args, "persistent"), "read": { "kind": "examine", "from": "latest", "position": position } });
        match cmd::broker_view_messages(request.to_string()).await {
            Ok(text) => {
                let answer = serde_json::from_str(&text).unwrap_or(Value::String(text));
                (entries, guidance) = tail_step(entries, answer);
                if guidance.is_some() {
                    break;
                }
            }
            Err(e) => {
                // Fewer entries than asked (a short topic) ends the tail here.
                stopped = Some(cmd_failed(e));
                break;
            }
        }
    }
    if !was_open {
        cmd::broker_close_topic(session.clone(), full_name.clone()).await.map_err(BridgeError::failed)?;
    }
    if entries.is_empty() {
        if let Some(error) = stopped {
            return Err(error);
        }
    }
    let mut out = json!({ "sessionId": shown_session, "topic": full_name, "opened": true, "closed": !was_open, "entries": entries, "read": entries.len(), "stoppedBy": stopped });
    if let Some(g) = guidance {
        if g["result"] == "EXPAND_BY_PARTITION" {
            out["zh"] = json!("这是分区 topic，不能整体读最新消息：用 guidance.partitions 里的分区名（topic 写成 名字-partition-N）逐个分区再调 broker_topic_tail");
            out["en"] = json!("A partitioned topic is not read as one: call broker_topic_tail again per partition (topic NAME-partition-N, see guidance.partitions)");
        }
        out["guidance"] = g;
    }
    Ok(out)
}

/// One examine answer of a tail: an entry is kept; anything else (a partitioned topic, fewer entries than asked) is
/// the tail's one guidance and ends it (UAT 2026-11-29: `count` identical EXPAND_BY_PARTITION placeholders).
fn tail_step(mut entries: Vec<Value>, answer: Value) -> (Vec<Value>, Option<Value>) {
    if answer.get("result").and_then(Value::as_str).is_some_and(|r| r != "ENTRY") {
        return (entries, Some(answer));
    }
    entries.push(answer);
    (entries, None)
}

/// The queue tools' shared path: the topic opened in the given session (or in one of this call's own that ends
/// with it and ends no other session, like broker_topic_tail), one `queue_snapshot_in_session` read, then closed
/// again if this call opened it. An idle topic Pulsar may delete is not opened here.
async fn queue_read(args: &Value, cursors: bool, message_ids: Vec<crate::broker::queue::FollowedMessage>) -> Result<Value, BridgeError> {
    let connection = s(args, "connectionId");
    let (session, own) = match str_arg(args, "sessionId") {
        Some(id) => (id.to_owned(), None),
        None => {
            let id = cmd::begin_topic_session_for(connection.clone(), SessionOwner::Call).await.map_err(BridgeError::failed)?;
            (id.clone(), Some(EndSession(id)))
        }
    };
    let shown_session = own.is_none().then(|| session.clone());
    let full_name = topic_name(args);
    let registry = crate::broker::topic_session::TopicSessionRegistry::global();
    let was_open = registry.opened(&session).contains(&full_name);
    if !was_open {
        let open = to_json(
            cmd::broker_open_topic(connection.clone(), session.clone(), s(args, "tenant"), s(args, "namespace"), s(args, "topic"), b(args, "persistent"), false)
                .await
                .map_err(BridgeError::failed)?,
        )?;
        if open.pointer("/data/state").and_then(Value::as_str) != Some("opened") {
            let (reason, _, hint) = not_opened(&open);
            // An ended session is not handed back as if it could be used again.
            let shown_session = shown_session.filter(|_| reason != "sessionEnded");
            return Ok(json!({ "sessionId": shown_session, "topic": full_name, "opened": false, "open": open, "hint": hint }));
        }
    }
    let topic = crate::broker::ports::TopicRef { tenant: s(args, "tenant"), namespace: s(args, "namespace"), topic: s(args, "topic"), persistent: b(args, "persistent") };
    let read = cmd::queue_snapshot_in_session(&connection, &session, topic, None, cursors, &message_ids).await.map_err(BridgeError::failed);
    if !was_open {
        cmd::broker_close_topic(session.clone(), full_name.clone()).await.map_err(BridgeError::failed)?;
    }
    let envelope = to_json(read?)?;
    Ok(json!({ "sessionId": shown_session, "topic": full_name, "opened": true, "closed": !was_open, "snapshot": envelope }))
}

const QUEUE_NOTE: &str = "backlog, rates and consumers are the broker's numbers, for the topic's own subscriptions only (Readers' temporary cursors and __compaction are listed under others and never judged; a partition's msgRateOut adds up its subscriptions' own); read (proven) only when the subscription's acknowledged cursor (markDeletePosition) is at or past the message and Penguin's own earlier read saw that cursor behind it, then the message in a consumer's hands (handed out then, or the read cursor moving over no more entries than were dispatched since) and an acknowledgement moving the cursor (lastMarkDeleteAdvancedTimestamp went up, totalMsgExpired did not); at or past it without that is passed, not proven (skip, clear-backlog, reset-cursor, TTL and a subscription created later move that cursor too); Pulsar records no acknowledgement per message, so a message already handed to a consumer, then skipped or cleared while another acknowledgement lands, still reads as read; delivered (proven) when its read cursor is past the message while a consumer is attached, the subscription is not Key_Shared and Pulsar reports nothing waiting for redelivery; waiting.aheadEstimate is an estimate (entries counted across the partition's ledgers, none when one between is not listed, at most the backlog); msgBacklog and aheadEstimate count entries, and a producer's batch is one entry, so they can be far fewer than the messages (msgInCounter counts messages; entriesAddedCounter, given when the cursors were read, counts entries); an id outside its partition's ledgers is unknown";

/// The queue tools read persistent topics only: refused before anything is opened or read.
fn queue_topic_only(args: &Value) -> Result<(), BridgeError> {
    if b(args, "persistent") {
        Ok(())
    } else {
        Err(BridgeError::invalid("persistent: the queue view is for persistent topics (a non-persistent topic keeps no backlog or cursors)"))
    }
}

/// `broker_queue_snapshot`: per partition, per subscription backlog, rates and consumers (and cursors when asked).
async fn queue_snapshot(args: Value) -> Result<Value, BridgeError> {
    queue_topic_only(&args)?;
    authorize(&READ, None, None, read_summary("queue snapshot", &args)).await?;
    let mut answer = queue_read(&args, b(&args, "cursors"), Vec::new()).await?;
    answer["note"] = json!(QUEUE_NOTE);
    Ok(answer)
}

/// `broker_message_progress`: whether each subscription has read the given sent messages, proven or estimated.
async fn message_progress(args: Value) -> Result<Value, BridgeError> {
    let ids: Vec<crate::broker::queue::FollowedMessage> = parse(args.get("messages").cloned().unwrap_or(json!([])))?;
    if ids.is_empty() || ids.len() > crate::broker::queue::MAX_FOLLOWED_MESSAGES {
        return Err(BridgeError::invalid("messages: 1-20 sent messages"));
    }
    queue_topic_only(&args)?;
    authorize(&READ, None, None, read_summary("message progress", &args)).await?;
    let answer = queue_read(&args, true, ids.clone()).await?;
    let receipts = receipts(&args, &ids).await?;
    let Some(snapshot) = answer.get("snapshot") else { return Ok(progress_unconfirmed(&answer, &ids, receipts)) };
    // Only what the question needs: where each message is, and whether the cursors could be read at all.
    let data = snapshot.get("data");
    Ok(json!({
        "sessionId": answer["sessionId"], "topic": answer["topic"], "opened": true, "closed": answer["closed"], "receipts": receipts,
        "progress": data.and_then(|d| d.get("progress")).cloned().map_or(Value::Null, progress_in_words),
        "cursors": data.and_then(|d| d.get("cursors")).cloned().unwrap_or(Value::Null),
        "cursorError": data.and_then(|d| d.get("cursorError")).cloned().unwrap_or(Value::Null),
        "error": snapshot.get("error").cloned().unwrap_or(Value::Null),
        "note": QUEUE_NOTE,
    }))
}

/// Each progress row (message or subscription) that carries a `reason` also says it in plain words: `label`, `why`.
fn progress_in_words(mut progress: Value) -> Value {
    let words = |reason: &str| -> Option<(&str, &str)> {
        Some(match reason {
            "ledgerTrimmed" => ("无法判断", "消息所在的 ledger 已不在当前分区里（可能已被裁剪，也可能分区填错了），没法用位置比较判断有没有被消费"),
            "notInPartition" => ("无法判断", "这个位置不在该分区现有的消息里（分区号或 messageId 可能填错了），没法判断有没有被消费"),
            "partitionUnknown" => ("无法判断", "这是分区 topic，但没给分区号（或分区号不存在），也没在任何分区现有的 ledger 里找到这条消息（可能已被裁剪），没法判断有没有被消费"),
            "cursorsUnread" => ("无法判断", "这个分区的订阅游标没读到，没法判断有没有被消费"),
            "badMessageId" => ("无法判断", "messageId 格式认不出来，没法定位这条消息"),
            "noCursor" => ("无法判断", "这个订阅的游标没读到，没法判断有没有被消费"),
            "noBaseline" => ("已越过，未证实消费", "订阅的确认位置已经越过这条消息，但 Penguin 之前没看到过它在消息前面的位置（没有基准），所以证明不了是被消费了，还是被跳过、清空或过期"),
            _ => return None,
        })
    };
    let say = |row: &mut Value| {
        if let Some((label, why)) = row.get("reason").and_then(Value::as_str).and_then(words) {
            row["label"] = json!(label);
            row["why"] = json!(why);
        }
    };
    for message in progress.as_array_mut().into_iter().flatten() {
        say(message);
        for sub in message.get_mut("subscriptions").and_then(Value::as_array_mut).into_iter().flatten() {
            say(sub);
        }
    }
    progress
}

/// Why a queue read did not open the topic, from the open answer itself: (reason, why, next step).
fn not_opened(open: &Value) -> (&'static str, &'static str, &'static str) {
    let stale = crate::broker::topic_session::stale_session_error().message;
    match (open.pointer("/data/state").and_then(Value::as_str), open.pointer("/error/message").and_then(Value::as_str)) {
        (Some("confirmRequired"), _) => (
            "topicNotLoaded",
            "the topic is not loaded on the broker Penguin asked, and loading it needs the owner's confirmation (Pulsar may delete an inactive topic)",
            "only the owner can open it: broker_open_idle_topic (the owner confirms; in a session from broker_begin_topic_session), then pass that sessionId here",
        ),
        (Some("notFound"), _) => ("topicNotFound", "the topic does not exist on this connection", "check the tenant, namespace and name (broker_find_topic)"),
        (_, Some(message)) if message == stale => (
            "sessionEnded",
            "the sessionId given is not a live session of this connection (it ended, or never was)",
            "call again without sessionId, or with a new one from broker_begin_topic_session",
        ),
        _ => ("openFailed", "the topic could not be opened (see open.error)", "see open.error, then call again"),
    }
}

/// Penguin's own receipt of each followed message (its ACKED send to this topic), or null: Penguin did not send it.
async fn receipts(args: &Value, ids: &[crate::broker::queue::FollowedMessage]) -> Result<Value, BridgeError> {
    use crate::broker::send_ledger::{receipts_for, SendLedgerQuery, MAX_PAGE};
    // shortcut: latest 200 ACKED sends of the topic, page when a topic sends more
    let query = SendLedgerQuery { state: Some("ACKED".into()), connection_id: Some(s(args, "connectionId")), topic: Some(topic_name(args)), limit: Some(MAX_PAGE), ..Default::default() };
    let page = cmd::broker_list_sends(query).await.map_err(cmd_failed)?;
    let receipt = |r: &crate::broker::send_ledger::SendLedgerRow| {
        json!({ "requestId": r.request_id, "messageId": r.message_id, "partition": r.partition, "state": r.state, "ackedAt": r.updated_at, "createdAt": r.created_at })
    };
    Ok(receipts_for(&page.items, ids).into_iter().map(|r| r.map_or(Value::Null, receipt)).collect())
}

/// broker_message_progress when the topic was not opened: the receipts stand, and each message's consumption is
/// unconfirmed, with the true reason and what would confirm it. Nothing is opened or read here.
fn progress_unconfirmed(answer: &Value, ids: &[crate::broker::queue::FollowedMessage], receipts: Value) -> Value {
    let (reason, why, next) = not_opened(&answer["open"]);
    let progress: Vec<Value> = ids
        .iter()
        .map(|m| json!({ "messageId": m.message_id, "partition": m.partition, "consumption": "unconfirmed", "label": "未确认", "reason": reason, "why": why, "nextStep": next }))
        .collect();
    json!({
        "sessionId": answer["sessionId"], "topic": answer["topic"], "opened": false, "receipts": receipts, "progress": progress, "open": answer["open"],
        "note": "receipts are Penguin's own record that the broker acknowledged each send (null: Penguin did not send that message); consumption was not read, so it is unconfirmed",
    })
}

/// Ends a call's own session however the call ends (an error or a cancelled call included).
struct EndSession(String);

impl Drop for EndSession {
    fn drop(&mut self) {
        crate::broker::topic_session::TopicSessionRegistry::global().end(&self.0);
    }
}

async fn open_topic(args: Value, confirmed: bool) -> Result<Value, BridgeError> {
    if confirmed {
        let ask = summary("打开可能被删除的空闲 topic".into(), topic_name(&args), "open an idle topic Pulsar may delete when inactive (opening loads it)", String::new());
        authorize(&OPEN_IDLE, None, None, ask).await?;
    } else {
        authorize(&READ, None, None, read_summary("open a topic", &args)).await?;
    }
    envelope!(cmd::broker_open_topic(
        s(&args, "connectionId"),
        s(&args, "sessionId"),
        s(&args, "tenant"),
        s(&args, "namespace"),
        s(&args, "topic"),
        b(&args, "persistent"),
        confirmed
    ))
}

async fn close_topic(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("close a topic", &args)).await?;
    cmd::broker_close_topic(s(&args, "sessionId"), s(&args, "fullName")).await.map_err(BridgeError::failed)?;
    Ok(json!({ "closed": true }))
}

async fn workspace(args: Value) -> Result<Value, BridgeError> {
    let request: cmd::WorkspaceRequestDto = parse(args.get("request").cloned().unwrap_or(json!({ "ageScope": "notMeasured" })))?;
    authorize(&READ, None, None, read_summary("topic workspace", &args)).await?;
    envelope!(cmd::broker_get_topic_workspace(
        s(&args, "connectionId"),
        s(&args, "sessionId"),
        s(&args, "tenant"),
        s(&args, "namespace"),
        s(&args, "topic"),
        b(&args, "persistent"),
        b(&args, "partitioned"),
        request
    ))
}

// --- messages -------------------------------------------------------------------------------

async fn view_messages(args: Value) -> Result<Value, BridgeError> {
    let body = args["request"].to_string();
    authorize(&READ_MESSAGES, None, None, read_summary("view messages", &args)).await?;
    let text = cmd::broker_view_messages(body).await.map_err(cmd_failed)?;
    Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

fn refusal(r: crate::broker::live::LiveRefusal) -> BridgeError {
    BridgeError::new(r.code, zh_for(r.code, &r.message), r.message, r.retryable)
}

/// A Broker error in Chinese: one sentence per code, Pulsar's own words after it (UAT 2026-11-29: live_open,
/// search_open and send_journey put the English text in message_zh).
fn zh_for(code: &str, en: &str) -> String {
    let said = match code {
        "TOPIC_NOT_OPENED" => "这个 topic 还没在本会话里打开：先用 broker_open_topic 打开再读",
        "TOPIC_MISSING" => "这个 topic 不存在；读取不会创建它",
        "TOO_MANY_SEARCHES" => "你已经有一个搜索在进行：先用 broker_live_close 关掉它",
        "TOO_MANY_READERS" => "同时读取的数量已到上限：先关掉不用的实时查看",
        "INVALID" | "INVALID_ARGS" => "请求不对",
        "AUTHENTICATION_FAILED" => "认证失败：检查这个 Pulsar 连接的凭据",
        "FORBIDDEN" => "被拒绝：这个 Pulsar 连接没有权限",
        "NOT_FOUND" => "没找到",
        "SOURCE_UNAVAILABLE" => "连不上 Pulsar：稍后再试",
        "TIMEOUT" => "Pulsar 没有及时应答：稍后再试",
        "TLS_ERROR" => "证书（TLS）校验失败",
        "RATE_LIMITED" => "请求太频繁，被限流了：稍后再试",
        "CONFLICT" => "和当前状态冲突",
        "READ_ONLY_BLOCKED" => "这个连接是只读的",
        "NOT_SUPPORTED_HERE" => "这个 Pulsar 不支持这样做",
        "MALFORMED_RESPONSE" => "看不懂 Pulsar 的应答",
        "SCHEMA_INCOMPATIBLE" => "消息和 topic 的 schema 不兼容",
        _ => "没有完成这个 Broker 操作",
    };
    format!("{said}（Pulsar 原话：{en}）")
}

/// A live session or search feeding a bridge stream: every frame is pushed and
/// acknowledged at once (the stream keeps the newest 10 000 and counts what it
/// dropped); closing the stream, or its expiry, ends the session.
fn frame_sink<T>(writer: streams::StreamWriter) -> (tauri::ipc::Channel<T>, Arc<OnceLock<String>>, Arc<AtomicU64>) {
    let id: Arc<OnceLock<String>> = Arc::default();
    let pushed: Arc<AtomicU64> = Arc::default();
    let (sink_id, sink_pushed) = (id.clone(), pushed.clone());
    let channel = tauri::ipc::Channel::new(move |body| {
        let text = match body {
            tauri::ipc::InvokeResponseBody::Json(text) => text,
            tauri::ipc::InvokeResponseBody::Raw(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        };
        let frame: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if frame.is_null() {
            writer.finish(None);
            return Ok(());
        }
        let data = frame["data"].as_str().and_then(|d| serde_json::from_str::<Value>(d).ok()).unwrap_or_else(|| frame["data"].clone());
        let alive = writer.push(json!({ "event": frame["event"], "data": data }));
        let n = sink_pushed.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(id) = sink_id.get() {
            if alive {
                crate::broker::live::broker_live_ack(id.clone(), n);
            } else {
                crate::broker::live::broker_live_close(id.clone());
            }
        }
        Ok(())
    });
    (channel, id, pushed)
}

fn follow(writer: &streams::StreamWriter, session: String, id: &OnceLock<String>, pushed: &AtomicU64) {
    let _ = id.set(session.clone());
    crate::broker::live::broker_live_ack(session.clone(), pushed.load(Ordering::SeqCst));
    let gone = writer.cancelled();
    tokio::spawn(async move {
        gone.cancelled().await;
        crate::broker::live::broker_live_close(session);
    });
}

async fn live_open(args: Value) -> Result<Value, BridgeError> {
    let input: crate::broker::live::LiveInput = parse(json!({ "connection_id": args["connectionId"], "session_id": args["sessionId"], "topic": args["topic"] }))?;
    authorize(&READ_MESSAGES, None, None, read_summary("watch a topic live", &args)).await?;
    let writer = streams::open()?;
    let (channel, id, pushed) = frame_sink(writer.clone());
    let session = crate::broker::live::open_live_session(AI_WINDOW, input, channel).await.map_err(|r| {
        writer.finish(None);
        streams::close(writer.cursor());
        refusal(r)
    })?;
    follow(&writer, session, &id, &pushed);
    Ok(json!({ "cursor": writer.cursor(), "hint": "read frames with stream_read; close with broker_live_close" }))
}

async fn search_open(args: Value) -> Result<Value, BridgeError> {
    // The live module's own input type (deny_unknown_fields), inferred from the call below.
    let input = parse(json!({
        "connection_id": args["connectionId"],
        "session_id": args["sessionId"],
        "topics": args["topics"],
        "from_ms": args["fromMs"],
        "to_ms": args["toMs"],
        "kind": args["kind"],
        "value": args["value"],
    }))?;
    authorize(&READ_MESSAGES, None, None, summary("Broker：搜索消息".into(), s(&args, "connectionId"), "search messages", args["topics"].to_string())).await?;
    let writer = streams::open()?;
    let (channel, id, pushed) = frame_sink(writer.clone());
    let session = crate::broker::live::open_search_session(AI_WINDOW, input, channel).await.map_err(|r| {
        writer.finish(None);
        streams::close(writer.cursor());
        refusal(r)
    })?;
    follow(&writer, session, &id, &pushed);
    Ok(json!({ "cursor": writer.cursor(), "hint": "read frames with stream_read; close with broker_live_close" }))
}

async fn live_close(args: Value) -> Result<Value, BridgeError> {
    let cursor = s(&args, "cursor");
    authorize(&READ_MESSAGES, None, None, summary("Broker：停止实时查看".into(), cursor.clone(), "stop a live view or search", String::new())).await?;
    // Another MCP session's stream is refused and left open (STREAM_OTHER_SESSION).
    Ok(json!({ "closed": streams::close_checked(&cursor)? }))
}

// --- sending --------------------------------------------------------------------------------

pub(super) struct Prepared {
    pub(super) token: String,
    pub(super) preview: Value,
    /// Its confirmation's end (the prepare's `expiresAt`): the next insert after it drops the entry.
    pub(super) expires_at: i64,
}

/// Confirmation tokens of prepared sends, by request id: they never leave the app.
pub(super) fn prepared() -> &'static Mutex<HashMap<String, Prepared>> {
    static MAP: OnceLock<Mutex<HashMap<String, Prepared>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// At most this many prepared sends wait here for their execute.
const PREPARED_MAX: usize = 64;

/// Keeps a prepared send's token: what expired goes, then the oldest others past `PREPARED_MAX`.
pub(super) fn keep_prepared(request_id: String, entry: Prepared) {
    let now = crate::ai_bridge::store::now_ms();
    let mut map = prepared().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, kept| kept.expires_at > now);
    map.insert(request_id.clone(), entry);
    while map.len() > PREPARED_MAX {
        let Some(oldest) = map.iter().filter(|(id, _)| **id != request_id).min_by_key(|(_, kept)| kept.expires_at).map(|(id, _)| id.clone()) else {
            break;
        };
        map.remove(&oldest);
    }
}

async fn send_prepare(args: Value) -> Result<Value, BridgeError> {
    let key = s(&args, "idempotencyKey");
    let mut request = args.clone();
    let map = request.as_object_mut().ok_or_else(|| BridgeError::invalid("arguments must be an object"))?;
    map.remove("idempotencyKey");
    map.entry("keyEncoding").or_insert(json!("utf8"));
    map.entry("properties").or_insert(json!([]));
    map.entry("key").or_insert(Value::Null);
    map.entry("eventTimeMs").or_insert(Value::Null);
    let request: crate::broker::send::SendPrepareRequest = parse(request)?;
    let target = format!("{} -> {}/{}/{}", request.connection_id, request.topic.tenant, request.topic.namespace, request.topic.topic);
    authorize(&PREPARE, None, None, summary("冻结一次 Pulsar 发送".into(), target, "prepare (freeze) a send; nothing is sent yet", request.payload.clone())).await?;
    let mut response = cmd::send_prepare_for_ai(request, key).await.map_err(BridgeError::failed)?;
    if let Some(token) = response.confirmation_token.take() {
        let preview = to_json(&response.preview)?;
        keep_prepared(response.request_id.clone(), Prepared { token, preview, expires_at: response.expires_at.unwrap_or_default() });
    }
    // Only the owner's press in Penguin can name the go-on digest: the AI has no use for it.
    let warned = response.check.as_mut().is_some_and(|check| {
        check.ack_digest = None;
        !check.warnings.is_empty()
    });
    let blocked = response.error.as_ref().is_some_and(|error| error.code == "SEND_CHECK_BLOCKED");
    let mut out = to_json(&response)?;
    out["next"] = json!(if blocked {
        "Nothing was frozen. Fix the fields in check.blocking and prepare again; Penguin never fills a placeholder. Only the owner can send it as it is."
    } else if out["status"] != "awaitingConfirmation" {
        "nothing to execute"
    } else if warned {
        // The frozen send holds its key: a fixed body under it would be refused (KEY_CONTENT_CONFLICT).
        "Frozen; the owner sees these warnings on the confirm card. To fix them, cancel this one (broker_send_cancel) and prepare the fixed message under a new idempotencyKey; otherwise call broker_send_execute."
    } else {
        "call broker_send_execute with this requestId"
    });
    Ok(out)
}

fn take_token(request_id: &str, keep: bool) -> Result<(String, Value), BridgeError> {
    let mut map = prepared().lock().unwrap_or_else(|e| e.into_inner());
    let found = map.get(request_id).map(|p| (p.token.clone(), p.preview.clone()));
    if !keep {
        map.remove(request_id);
    }
    found.ok_or_else(|| {
        BridgeError::new(
            "NOT_PREPARED",
            "这个发送没有在本次 Penguin 运行中冻结（或已执行、已取消）：用 broker_get_send 查看它，或用新的幂等键重新 prepare",
            "This send was not prepared in this run of Penguin (or was executed or cancelled already): read it with broker_get_send, or prepare again with a new idempotency key",
            false,
        )
    })
}

async fn send_execute(args: Value) -> Result<Value, BridgeError> {
    let request_id = s(&args, "requestId");
    // The owner confirms what was frozen; an unknown id is refused after the check point. The token is copied once,
    // before the card: the approval goes with the confirmation the card was built for, never a later one.
    let frozen = take_token(&request_id, true);
    let preview = frozen.as_ref().map_or(Value::Null, |(_, preview)| preview.clone());
    let connection = preview["connectionId"].as_str().or(preview["connection_id"].as_str()).unwrap_or("?");
    let target = format!(
        "connection {connection}: {}://{}/{}/{}",
        if preview["topic"]["persistent"] == false { "non-persistent" } else { "persistent" },
        preview["topic"]["tenant"].as_str().unwrap_or("?"),
        preview["topic"]["namespace"].as_str().unwrap_or("?"),
        preview["topic"]["topic"].as_str().unwrap_or("?")
    );
    // Built in Rust from the bytes Penguin froze (the bridge keeps no body); none for a send this bridge never prepared.
    let card = frozen.as_ref().ok().and_then(|_| cmd::send_card_text(&request_id)).unwrap_or_default();
    let mut ask = summary(format!("发送到 Pulsar {target}"), target, "send the frozen message once (never retried automatically)", card);
    ask.readable = frozen.as_ref().ok().and_then(|_| cmd::send_readable(&request_id));
    authorize(&SEND, None, None, ask).await?;
    let (token, _) = frozen?;
    // Taken only now (a refused card leaves the send prepared), and only while it is still this confirmation's.
    {
        let mut map = prepared().lock().unwrap_or_else(|e| e.into_inner());
        if map.get(&request_id).is_some_and(|kept| kept.token == token) {
            map.remove(&request_id);
        }
    }
    to_json(cmd::broker_send_execute(cmd::SendExecuteRequest { request_id, confirmation_token: token }).await.map_err(BridgeError::failed)?)
}

async fn send_cancel(args: Value) -> Result<Value, BridgeError> {
    let request_id = s(&args, "requestId");
    authorize(&PREPARE, None, None, summary("取消冻结的 Pulsar 发送".into(), request_id.clone(), "cancel a prepared send", String::new())).await?;
    let (token, _) = take_token(&request_id, false)?;
    to_json(cmd::broker_cancel_send(cmd::SendExecuteRequest { request_id, confirmation_token: token }).await.map_err(BridgeError::failed)?)
}

async fn send_history(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("send history", &args)).await?;
    envelope!(cmd::broker_list_send_history(s(&args, "connectionId"), args["limit"].as_u64().map(|n| n as usize)))
}

async fn list_sends(args: Value) -> Result<Value, BridgeError> {
    let query: crate::broker::send_ledger::SendLedgerQuery = parse(args.clone())?;
    authorize(&READ, None, None, read_summary("list sends", &args)).await?;
    to_json(cmd::broker_list_sends(query).await.map_err(cmd_failed)?)
}

async fn get_send(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, read_summary("read one send", &args)).await?;
    let id = s(&args, "requestId");
    match cmd::broker_get_send(id.clone()).await.map_err(cmd_failed)? {
        Some(row) => to_json(row),
        // Like broker_send_journey: an id never prepared is NOT_FOUND, not null (UAT 2026-11-29).
        None => Err(BridgeError::new("NOT_FOUND", format!("没有这个发送记录：{id}（用 broker_list_sends 查看）"), format!("no send with request id {id} (broker_list_sends lists them)"), false)),
    }
}

/// `broker_send_journey`: the same 讯息去向 the send's page shows (one Rust function, `cmd::send_journey`).
async fn send_journey(args: Value) -> Result<Value, BridgeError> {
    let ask: crate::broker::journey::JourneyAsk = parse(args.clone())?;
    authorize(&READ, None, None, read_summary("send journey", &args)).await?;
    to_json(cmd::send_journey(ask).await.map_err(cmd_failed)?)
}

async fn resolve_send(args: Value) -> Result<Value, BridgeError> {
    let resolution: crate::broker::send_ledger::Resolution = parse(args["resolution"].clone())?;
    let id = s(&args, "requestId");
    authorize(&RESOLVE, None, None, summary("处理结果未知的 Pulsar 发送".into(), id.clone(), "settle a send whose outcome is unknown (confirmed sent / abandoned)", args["resolution"].to_string())).await?;
    to_json(cmd::broker_resolve_send(id, resolution).await.map_err(cmd_failed)?)
}

// --- registration ---------------------------------------------------------------------------

/// `schema` with a description (every input property carries one).
fn d(mut schema: Value, description: &str) -> Value {
    schema["description"] = json!(description);
    schema
}

fn flag(description: &str) -> Value {
    d(json!({ "type": "boolean" }), description)
}

fn conn_id() -> Value {
    d(text(128), "Pulsar connection id, from broker_list_connections")
}

fn session_id() -> Value {
    d(text(128), "Topic session id, from broker_begin_topic_session")
}

fn tenant() -> Value {
    d(text(256), "Pulsar tenant, e.g. public (from broker_list_tenants)")
}

fn namespace() -> Value {
    d(text(256), "Namespace name inside the tenant, without the tenant prefix, e.g. default (from broker_list_namespaces)")
}

fn ns_props() -> serde_json::Map<String, Value> {
    let mut m = serde_json::Map::new();
    m.insert("connectionId".into(), conn_id());
    m.insert("tenant".into(), tenant());
    m.insert("namespace".into(), namespace());
    m
}

fn with(mut base: serde_json::Map<String, Value>, extra: Value) -> Value {
    if let Value::Object(extra) = extra {
        base.extend(extra);
    }
    Value::Object(base)
}

fn topic_props() -> serde_json::Map<String, Value> {
    let mut m = ns_props();
    m.insert("topic".into(), d(text(512), "Short topic name only (no persistent://tenant/namespace/ prefix), e.g. orders"));
    m.insert("persistent".into(), flag("true for a persistent:// topic, false for non-persistent://"));
    m
}

fn session_topic_props() -> serde_json::Map<String, Value> {
    let mut m = topic_props();
    m.insert("sessionId".into(), session_id());
    m
}

/// `TopicObserveRequestDto`: every flag defaults to false; nothing is read unless asked.
fn observe_schema(description: &str) -> Value {
    d(
        json!({
            "type": "object",
            "properties": {
                "nonPersistentTopics": flag("Also list the namespace's non-persistent topics (needs nonPersistentCapabilityKnown)"),
                "nonPersistentCapabilityKnown": flag("true when broker_test_connection reported the broker can list non-persistent topics; otherwise that observation answers unknown"),
                "partitionMetadata": flag("Read the topic's partition metadata (partition count)"),
                "partitionedStatsMode": d(json!({ "type": ["string", "null"], "enum": ["aggregate", "perPartition", null] }), "Partitioned-topic stats: aggregate or perPartition; omit or null to skip"),
                "schemaCapabilityKnown": flag("true when the connection's capabilities include the schema API; latestSchema / schemaVersion need it"),
                "latestSchema": flag("Read the topic's latest registered schema"),
                "schemaVersion": d(json!({ "type": ["string", "integer", "null"], "pattern": "^[0-9]{1,20}$", "minimum": 0 }), "Read this schema version (decimal string, or integer); omit to skip"),
                "namespacePolicies": flag("Read the namespace's policies (retention, TTL, inactive-topic, ...)")
            }
        }),
        description,
    )
}

const TOPIC_REQ: &[&str] = &["connectionId", "tenant", "namespace", "topic", "persistent"];
const SESSION_TOPIC_REQ: &[&str] = &["connectionId", "sessionId", "tenant", "namespace", "topic", "persistent"];

/// `ConnectionDto` (Option fields and `#[serde(default)]` fields are optional).
fn connection_schema() -> Value {
    let nullable_text = |max: u64, description: &str| d(json!({ "type": ["string", "null"], "maxLength": max }), description);
    let ms = |description: &str| d(json!({ "type": "integer" }), description);
    let names = |description: &str| d(json!({ "type": "array", "maxItems": 500, "items": { "type": "string", "maxLength": 1024 } }), description);
    d(
        json!({
            "type": "object",
            "required": ["id", "kind", "name", "color", "adminUrl", "brokerUrl", "authType", "defaultTenant", "defaultNamespace", "readOnly", "tlsVerify", "timeoutMs", "lastStatus", "createdAt", "updatedAt"],
            "properties": {
                "id": d(text(128), "Connection id: a new unique id to add one, or an id from broker_list_connections to change it"),
                "kind": d(text(32), "Broker kind: always \"pulsar\""),
                "environmentKind": d(json!({ "type": "string", "enum": ["local", "fixture", "development", "qat", "uat", "staging", "production", "external", "unknown"] }), "Which environment this broker is (label only); default unknown"),
                "environmentFingerprint": d(json!({ "type": "string", "maxLength": 512 }), "Fingerprint Penguin keeps for the environment: send the listed value back, or omit"),
                "configVersion": d(json!({ "type": "integer", "minimum": 0 }), "The connection's config version as listed (default 1); Penguin bumps it on save"),
                "name": d(text(256), "Display name of the connection"),
                "color": d(json!({ "type": "string", "maxLength": 64 }), "UI colour tag, e.g. #3b82f6, or empty"),
                "adminUrl": d(text(2048), "Pulsar Admin REST base URL, e.g. http://host:8080"),
                "brokerUrl": d(text(2048), "Pulsar binary protocol URL, e.g. pulsar://host:6650 or pulsar+ssl://host:6651"),
                "authType": d(text(32), "none or jwt; the token itself is entered by the owner in Penguin, never here"),
                "secretHandleId": nullable_text(512, "Opaque keychain reference of the read token (not the token): send the listed value, or null"),
                "produceSecretHandleId": nullable_text(512, "Opaque keychain reference of the send token (not the token): send the listed value, or null"),
                "produceNamespaceAllowlist": names("Namespaces (tenant/namespace) sends may target; empty means none beyond the topic list"),
                "produceTopicAllowlist": names("Full topic names sends may target, e.g. persistent://public/default/orders"),
                "defaultTenant": d(json!({ "type": "string", "maxLength": 256 }), "Tenant the Broker pages open first, e.g. public"),
                "defaultNamespace": d(json!({ "type": "string", "maxLength": 256 }), "Namespace the Broker pages open first, e.g. default"),
                "readOnly": flag("true: nothing is ever sent through this connection"),
                "tlsVerify": flag("Verify the broker's TLS certificate (keep true unless the owner says otherwise)"),
                "tlsCaPath": nullable_text(4096, "Path of a custom CA certificate (PEM) for TLS, or null for the system roots"),
                "timeoutMs": d(json!({ "type": "integer", "minimum": 1 }), "Request timeout in milliseconds, e.g. 10000"),
                "lastStatus": d(json!({ "type": "string", "maxLength": 64 }), "Last probe status, kept by Penguin: send the listed value or \"\""),
                "lastCheckedAt": d(json!({ "type": ["integer", "null"] }), "Last probe time (unix ms), kept by Penguin: send the listed value or null"),
                "brokerVersion": nullable_text(128, "Broker version from the last probe, kept by Penguin: send the listed value or null"),
                "capabilities": d(json!({ "type": ["object", "null"] }), "Capability snapshot from the last probe, kept by Penguin: send the listed value or null"),
                "createdAt": ms("Creation time (unix ms); 0 for a new connection"),
                "updatedAt": ms("Last change time (unix ms); 0 for a new connection"),
                "sendAnyTopic": flag("Read only when the connection is created: any topic may be sent to unless it holds a read token without a send token (a Pulsar that needs no token sends with none); every send is still prepared and confirmed; ignored on later saves")
            }
        }),
        "The Broker connection object, as broker_list_connections lists it (no token fields)",
    )
}

/// `ViewInput` (snake_case, unknown fields refused) and its `read` (tagged by `kind`).
fn view_request_schema() -> Value {
    let position = || d(json!({ "type": "integer", "minimum": 1, "maximum": 100_000 }), "1-based position: the nth message from `from` (examine) or the nth unacknowledged one (peek); at most 100000");
    d(
        json!({
            "type": "object",
            "required": ["connection_id", "session_id", "tenant", "namespace", "topic", "persistent", "read"],
            "additionalProperties": false,
            "properties": {
                "connection_id": conn_id(),
                "session_id": d(text(128), "Topic session id from broker_begin_topic_session; the topic must be opened in it with broker_open_topic"),
                "tenant": tenant(),
                "namespace": namespace(),
                "topic": d(text(512), "Short topic name only (no persistent://tenant/namespace/ prefix), e.g. orders"),
                "persistent": flag("true for a persistent:// topic, false for non-persistent://"),
                "read": d(
                    json!({
                        "type": "object",
                        "required": ["kind"],
                        "additionalProperties": false,
                        "properties": {
                            "kind": d(json!({ "type": "string", "enum": ["examine", "ledger_entry", "peek"] }), "examine (needs from, position), ledger_entry (needs ledger_id, entry_id) or peek (needs subscription, position)"),
                            "from": d(json!({ "type": "string", "enum": ["earliest", "latest"] }), "examine only: count positions from the earliest or the latest message"),
                            "position": position(),
                            "ledger_id": d(json!({ "type": "integer", "minimum": 0 }), "ledger_entry only: ledger id of the message id (ledgerId:entryId)"),
                            "entry_id": d(json!({ "type": "integer", "minimum": 0 }), "ledger_entry only: entry id of the message id (ledgerId:entryId)"),
                            "subscription": d(text(1024), "peek only: an existing subscription name (from broker_topic_detail); peeking does not acknowledge")
                        }
                    }),
                    "Which message to read: one stored entry (a batch shows up to 1000 of its messages)",
                ),
                "reveal_opaque": flag("Show a non-JSON body as hex (default false: only its size); bodies holding credential words are never shown")
            }
        }),
        "The view request (snake_case fields): which topic, in which session, and which entry to read",
    )
}

fn ex_conn() -> Value {
    json!({ "connectionId": "conn-example" })
}

fn ex_topic() -> Value {
    json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true })
}

fn ex_session_topic() -> Value {
    json!({ "connectionId": "conn-example", "sessionId": "s-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true })
}

pub(crate) fn register() {
    let specs = [
        Spec { name: "broker_list_connections", cap: READ, ui: "broker_list_connections", description: "List the Pulsar connections (no tokens: only whether one is stored).", schema: || object(&[], json!({})), example: || json!({}), seconds: 20, run: |a| Box::pin(list_connections(a)) },
        Spec { name: "broker_test_connection", cap: READ, ui: "broker_test_connection", description: "Probe one Pulsar connection: reachability, version and capabilities.", schema: || object(&["connectionId"], json!({ "connectionId": conn_id() })), example: ex_conn, seconds: 60, run: |a| Box::pin(test_connection(a)) },
        Spec { name: "broker_find_local", cap: READ, ui: "broker_find_local", description: "Look for a Pulsar running on this computer (127.0.0.1:6650 and its admin API on :8080). Answers the addresses that answered, the broker version, and what was tried; no token is used.", schema: || object(&[], json!({})), example: || json!({}), seconds: 20, run: |a| Box::pin(find_local(a)) },
        Spec { name: "broker_connection_states", cap: READ, ui: "broker_list_connection_extras", description: "Every connection's stop / archive state, masking rules and token versions.", schema: || object(&[], json!({})), example: || json!({}), seconds: 20, run: |a| Box::pin(connection_extras(a)) },
        Spec {
            name: "broker_save_connection",
            cap: CONNECTIONS,
            ui: "broker_upsert_connection",
            description: "Add or change a Pulsar connection WITHOUT a token: the owner enters tokens in Penguin. connection is the Broker's connection object (id, kind \"pulsar\", name, color, adminUrl, brokerUrl, authType none|jwt, defaultTenant, defaultNamespace, readOnly, tlsVerify, timeoutMs, ...). The address, auth and TLS of a connection that holds a token cannot be changed here.",
            schema: || object(&["connection"], json!({ "connection": connection_schema() })),
            example: || json!({ "connection": { "id": "conn-example", "kind": "pulsar", "name": "Example", "color": "", "adminUrl": "http://127.0.0.1:8080", "brokerUrl": "pulsar://127.0.0.1:6650", "authType": "none", "secretHandleId": null, "defaultTenant": "public", "defaultNamespace": "default", "readOnly": true, "tlsVerify": true, "timeoutMs": 10000, "lastStatus": "", "lastCheckedAt": null, "brokerVersion": null, "capabilities": null, "createdAt": 0, "updatedAt": 0 } }),
            seconds: 30,
            run: |a| Box::pin(upsert_connection(a)),
        },
        Spec { name: "broker_archive_connection", cap: CONNECTIONS, ui: "broker_archive_connection", description: "Archive a Pulsar connection: nothing is read or sent through it any more. expectedConfigVersion is the connection's current configVersion.", schema: || object(&["connectionId", "expectedConfigVersion"], json!({ "connectionId": conn_id(), "expectedConfigVersion": d(json!({ "type": "integer", "minimum": 0 }), "The connection's current configVersion, from broker_list_connections (refused if it changed since)") })), example: || json!({ "connectionId": "conn-example", "expectedConfigVersion": 1 }), seconds: 30, run: |a| Box::pin(archive_connection(a)) },
        Spec { name: "broker_set_masks", cap: CONNECTIONS, ui: "broker_set_connection_masks", description: "Replace a connection's masking rules: [{exact}] or [{contains}] property / JSON key names shown as *** in viewed messages.", schema: || object(&["connectionId", "rules"], json!({ "connectionId": conn_id(), "rules": d(json!({ "type": "array", "maxItems": 200, "items": { "type": "object", "description": "One rule: {exact: name} or {contains: text} (give exactly one; case-insensitive, at most 128 chars)", "properties": { "exact": d(json!({ "type": "string", "minLength": 1, "maxLength": 128 }), "Mask a property or JSON key named exactly this"), "contains": d(json!({ "type": "string", "minLength": 1, "maxLength": 128 }), "Mask every property or JSON key containing this text") } } }), "The full new rule list (replaces the old one; at most 64 rules kept)") })), example: || json!({ "connectionId": "conn-example", "rules": [{ "contains": "password" }] }), seconds: 30, run: |a| Box::pin(set_masks(a)) },
        Spec { name: "broker_stop_sending", cap: SWITCH_SENDING, ui: "broker_stop_connection", description: "Stop sending through a connection (reads continue).", schema: || object(&["connectionId"], json!({ "connectionId": conn_id() })), example: ex_conn, seconds: 30, run: |a| Box::pin(stop_sending(a)) },
        Spec { name: "broker_resume_sending", cap: SWITCH_SENDING, ui: "broker_resume_connection", description: "Resume sending through a stopped connection.", schema: || object(&["connectionId"], json!({ "connectionId": conn_id() })), example: ex_conn, seconds: 30, run: |a| Box::pin(resume_sending(a)) },
        Spec { name: "broker_list_tenants", cap: READ, ui: "broker_list_tenants", description: "List a Pulsar's tenants.", schema: || object(&["connectionId"], json!({ "connectionId": conn_id(), "refresh": flag("true: read Pulsar again instead of Penguin's short-lived cache (default false)") })), example: ex_conn, seconds: 60, run: |a| Box::pin(tenants(a)) },
        Spec { name: "broker_list_namespaces", cap: READ, ui: "broker_list_namespaces", description: "List a tenant's namespaces.", schema: || object(&["connectionId", "tenant"], json!({ "connectionId": conn_id(), "tenant": tenant(), "refresh": flag("true: read Pulsar again instead of Penguin's short-lived cache (default false)") })), example: || json!({ "connectionId": "conn-example", "tenant": "public" }), seconds: 60, run: |a| Box::pin(namespaces(a)) },
        Spec {
            name: "broker_list_topics",
            cap: READ,
            ui: "broker_list_topics",
            description: "Page through a namespace's topics with their stats (search, sortBy, sortDir).",
            schema: || object(&["connectionId", "tenant", "namespace"], with(ns_props(), json!({ "offset": d(json!({ "type": "integer", "minimum": 0 }), "Rows to skip (default 0)"), "limit": d(json!({ "type": "integer", "minimum": 1, "maximum": 500 }), "Page size, 1-500 (default 50)"), "search": d(text(256), "Only topics whose name contains this text"), "sortBy": d(text(64), "shortName, tenant, namespace, partitions or fullName (default and fallback: fullName)"), "sortDir": d(json!({ "type": "string", "enum": ["asc", "desc"] }), "Sort direction (default asc)"), "refresh": flag("true: read Pulsar again instead of Penguin's short-lived cache (default false)") }))),
            example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default" }),
            seconds: 60,
            run: |a| Box::pin(topics(a)),
        },
        Spec { name: "broker_list_non_persistent_topics", cap: READ, ui: "broker_list_non_persistent_topics", description: "List a namespace's non-persistent topics.", schema: || object(&["connectionId", "tenant", "namespace"], with(ns_props(), json!({ "capabilityKnown": flag("true when broker_test_connection reported the broker can list non-persistent topics; otherwise the answer is unknown"), "brokerVersion": d(text(64), "Broker version from broker_test_connection, quoted in the answer when the capability is missing") }))), example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default" }), seconds: 60, run: |a| Box::pin(non_persistent(a)) },
        Spec { name: "broker_topic_summaries", cap: READ, ui: "broker_get_topic_summaries", description: "Summaries (backlog, rates, subscriptions) of every topic of a namespace, in pages: page says the total and, when there are more, the exact next call (page.next).", schema: || object(&["connectionId", "tenant", "namespace"], with(ns_props(), json!({ "offset": d(json!({ "type": "integer", "minimum": 0 }), "Items to skip (default 0): the answer's page.next gives the next call"), "limit": d(json!({ "type": "integer", "minimum": 1, "maximum": 10000 }), "At most this many (default: as many as fit the answer; page says the total)"), "includeNonPersistent": flag("Also include non-persistent topics (default false)"), "includeSnapshot": flag("Read the broker-stats snapshot for rates and backlog (default true; false after a 401/403 on it)") }))), example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default" }), seconds: 60, run: |a| Box::pin(summaries(a)) },
        Spec { name: "broker_find_topic", cap: READ, ui: "broker_find_topic", description: "Whether one exact topic exists, and whether it is partitioned.", schema: || object(TOPIC_REQ, Value::Object(topic_props())), example: ex_topic, seconds: 60, run: |a| Box::pin(find_topic(a)) },
        Spec { name: "broker_list_topic_names", cap: READ, ui: "broker_list_topic_names", description: "Only the topic names of a namespace (fast), in pages: page says the total and, when there are more, the exact next call (page.next).", schema: || object(&["connectionId", "tenant", "namespace"], with(ns_props(), json!({ "offset": d(json!({ "type": "integer", "minimum": 0 }), "Items to skip (default 0): the answer's page.next gives the next call"), "limit": d(json!({ "type": "integer", "minimum": 1, "maximum": 10000 }), "At most this many (default: as many as fit the answer; page says the total)"), "includeNonPersistent": flag("Also include non-persistent topics (default false)") }))), example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default" }), seconds: 60, run: |a| Box::pin(topic_names(a)) },
        Spec { name: "broker_topic_detail", cap: READ, ui: "broker_get_topic_detail", description: "One topic's detail: partitions, producers, subscriptions and stats.", schema: || object(TOPIC_REQ, Value::Object(topic_props())), example: ex_topic, seconds: 60, run: |a| Box::pin(topic_detail(a)) },
        Spec { name: "broker_topic_detail_observe", cap: READ, ui: "broker_get_topic_detail_observe", description: "One topic's detail plus optional observations (observe: partitionMetadata, latestSchema, namespacePolicies, ...).", schema: || object(TOPIC_REQ, with(topic_props(), json!({ "observe": observe_schema("Extra observations to read; omit for none") }))), example: ex_topic, seconds: 60, run: |a| Box::pin(topic_observe(a)) },
        Spec { name: "broker_overview", cap: READ, ui: "broker_get_overview", description: "The Pulsar overview report of one connection.", schema: || object(&["connectionId"], json!({ "connectionId": conn_id() })), example: ex_conn, seconds: 120, run: |a| Box::pin(overview(a)) },
        Spec { name: "broker_create_topic_policy", cap: READ, ui: "broker_get_create_topic_policy", description: "The inactive-topic policy a new topic in this namespace would get (whether Pulsar deletes it when idle).", schema: || object(&["connectionId", "tenant", "namespace"], Value::Object(ns_props())), example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default" }), seconds: 60, run: |a| Box::pin(create_topic_policy(a)) },
        Spec {
            name: "broker_create_topic",
            cap: CREATE_TOPIC,
            ui: "broker_create_topic",
            description: "Create a topic: request {tenant, namespace, name, persistent, partitions}.",
            schema: || object(&["connectionId", "request"], json!({ "connectionId": conn_id(), "request": d(json!({ "type": "object", "required": ["tenant", "namespace", "name", "persistent", "partitions"], "additionalProperties": false, "properties": { "tenant": tenant(), "namespace": namespace(), "name": d(text(256), "Short name of the new topic, e.g. orders-retry"), "persistent": flag("true for a persistent:// topic, false for non-persistent://"), "partitions": d(json!({ "type": "integer", "minimum": 0, "maximum": 1000 }), "Partition count; 0 makes a non-partitioned topic") } }), "The topic to create (check broker_create_topic_policy first)") })),
            example: || json!({ "connectionId": "conn-example", "request": { "tenant": "public", "namespace": "default", "name": "ai-example", "persistent": true, "partitions": 0 } }),
            seconds: 60,
            run: |a| Box::pin(create_topic(a)),
        },
        Spec { name: "broker_begin_topic_session", cap: READ, ui: "broker_begin_topic_session", description: "Begin a topic session on a connection: topics are opened in it (broker_open_topic) before their messages are read. It ends the AI's older session on that connection, never the Broker page's.", schema: || object(&["connectionId"], json!({ "connectionId": conn_id() })), example: ex_conn, seconds: 20, run: |a| Box::pin(begin_session(a)) },
        Spec {
            name: "broker_topic_tail",
            cap: READ_MESSAGES,
            ui: "broker_view_messages",
            description: "Read the latest messages of one topic in one call: opens it in a topic session (sessionId, or one of this call's own that ends with the call and ends no other session), reads the last count stored entries newest first (default 5, at most 20; a batch entry shows up to 1000 of its messages; masking rules apply), then closes it again if this call opened it. Read only. An idle topic Pulsar may delete is not opened (opened: false); use broker_open_idle_topic for it.",
            schema: || object(TOPIC_REQ, with(topic_props(), json!({ "sessionId": d(text(128), "Topic session to use, from broker_begin_topic_session (omitted: the call uses a session of its own and ends it)"), "count": d(json!({ "type": "integer", "minimum": 1, "maximum": 20 }), "How many of the latest stored entries to read, 1-20 (default 5)") }))),
            example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "count": 5 }),
            seconds: 120,
            run: |a| Box::pin(topic_tail(a)),
        },
        Spec {
            name: "broker_queue_snapshot",
            cap: READ,
            ui: "broker_queue_snapshot",
            description: "The queue view of one persistent topic: per partition, every subscription's backlog (msgBacklog), rates in/out and consumer count; Readers' temporary cursors and __compaction are listed apart (others), never as subscriptions. With cursors: true also each subscription's cursor (acknowledged and read positions) per partition (the first read of a topic reads them anyway). Penguin keeps what its own reads saw of the cursors: call this with cursors: true just before you send, so broker_message_progress can prove a read. Opens the topic in a session (sessionId, or one of this call's own that ends with the call) and closes it again if this call opened it. Read only; nothing is consumed.",
            schema: || object(TOPIC_REQ, with(topic_props(), json!({ "sessionId": d(text(128), "Topic session to use, from broker_begin_topic_session (omitted: the call uses a session of its own and ends it)"), "cursors": flag("Also read every partition's subscription cursors (default false)") }))),
            example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "cursors": true }),
            seconds: 60,
            run: |a| Box::pin(queue_snapshot(a)),
        },
        Spec {
            name: "broker_message_progress",
            cap: READ,
            ui: "broker_queue_snapshot",
            description: "For messages you sent (messageId and partition from broker_send_execute or broker_get_send), where each subscription of the message's partition stands: read (proven: its acknowledged cursor is at or past it, and Penguin's own earlier read saw that cursor behind it, then a consumer have it and an acknowledgement move the cursor there), passed (its acknowledged cursor is at or past it with nothing to show that: a skip, clear-backlog, reset, TTL or a subscription created later move it too, or no read of Penguin's saw the cursor behind it; not proven), delivered (proven: handed to an attached consumer, not acknowledged; never claimed for Key_Shared), waiting (aheadEstimate = entries still ahead, an estimate counted across the partition's ledgers, none when one between is not listed) or unknown (also for an id outside that partition's ledgers). For a proven read: broker_queue_snapshot with cursors: true just before you send, then ask here, again until every subscription is read or passed. Read and passed are final. Never claims a read the cursors do not show. Read only.",
            schema: || object(&["connectionId", "tenant", "namespace", "topic", "persistent", "messages"], with(topic_props(), json!({ "sessionId": d(text(128), "Topic session to use (omitted: the call uses a session of its own and ends it)"), "messages": d(json!({ "type": "array", "maxItems": 20, "items": { "type": "object", "required": ["messageId"], "additionalProperties": false, "properties": { "messageId": d(text(512), "The receipt message id as broker_send_execute answers it (ledger=..;entry=..;...), or ledgerId:entryId"), "partition": d(json!({ "type": ["integer", "null"], "minimum": 0, "maximum": 100000 }), "The partition broker_send_execute answered (needed for a partitioned topic: the receipt id itself may say -1)") } } }), "1-20 sent messages on this topic") }))),
            example: || json!({ "connectionId": "conn-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "messages": [{ "messageId": "ledger=12;entry=3;partition=-1;batchIndex=-1", "partition": 0 }] }),
            seconds: 60,
            run: |a| Box::pin(message_progress(a)),
        },
        Spec { name: "broker_sessions", cap: READ, ui: "broker_begin_topic_session", description: "The AI's open reading state: topic sessions it began that are still alive (connection, opened topics) and its open stream cursors (live views, searches, console follows: items waiting, done, idle seconds). Read only; close a stream with broker_live_close.", schema: || object(&[], json!({})), example: || json!({}), seconds: 10, run: |a| Box::pin(sessions(a)) },
        Spec { name: "broker_open_topic", cap: READ, ui: "broker_open_topic", description: "Open a topic in a topic session so its messages can be read. Answers confirmRequired for an idle topic Pulsar may delete: open that one with broker_open_idle_topic.", schema: || object(SESSION_TOPIC_REQ, Value::Object(session_topic_props())), example: ex_session_topic, seconds: 60, run: |a| Box::pin(open_topic(a, false)) },
        Spec { name: "broker_open_idle_topic", cap: OPEN_IDLE, ui: "broker_open_topic", description: "Open a topic that broker_open_topic answered confirmRequired for (idle, and Pulsar may delete it when inactive; opening loads it).", schema: || object(SESSION_TOPIC_REQ, Value::Object(session_topic_props())), example: ex_session_topic, seconds: 60, run: |a| Box::pin(open_topic(a, true)) },
        Spec { name: "broker_close_topic", cap: READ, ui: "broker_close_topic", description: "Close a topic opened in a topic session (fullName as broker_open_topic answered it).", schema: || object(&["sessionId", "fullName"], json!({ "sessionId": session_id(), "fullName": d(text(1024), "Full topic name as broker_open_topic answered it, e.g. persistent://public/default/orders") })), example: || json!({ "sessionId": "s-example", "fullName": "persistent://public/default/orders" }), seconds: 20, run: |a| Box::pin(close_topic(a)) },
        Spec { name: "broker_topic_workspace", cap: READ, ui: "broker_get_topic_workspace", description: "An opened topic's workspace (detail, subscriptions, internal stats, inactive policy). request: {ageScope: measured|notMeasured, internalStats, inactivePolicy, observe}.", schema: || object(SESSION_TOPIC_REQ, with(session_topic_props(), json!({ "partitioned": flag("true when the topic is partitioned (broker_find_topic tells; default false)"), "request": d(json!({ "type": "object", "required": ["ageScope"], "additionalProperties": false, "properties": { "ageScope": d(json!({ "type": "string", "enum": ["measured", "notMeasured"] }), "measured: also read each subscription's backlog age (slower); notMeasured skips it"), "internalStats": flag("Also read the topic's internal stats (ledgers, cursors); default false"), "inactivePolicy": flag("Also read the effective inactive-topic policy; default false"), "observe": observe_schema("Extra observations to read; omit for none") } }), "What to read; omit for {ageScope: notMeasured}") }))), example: ex_session_topic, seconds: 60, run: |a| Box::pin(workspace(a)) },
        Spec { name: "broker_view_messages", cap: READ_MESSAGES, ui: "broker_view_messages", description: "Read one page of messages of a topic opened in a topic session. request is the Broker page's view request (connection, session, topic, where to start, how many); masking rules apply.", schema: || object(&["request"], json!({ "request": view_request_schema() })), example: || json!({ "request": { "connection_id": "conn-example", "session_id": "s-example", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "read": { "kind": "examine", "from": "latest", "position": 1 } } }), seconds: 120, run: |a| Box::pin(view_messages(a)) },
        Spec { name: "broker_live_open", cap: READ_MESSAGES, ui: "broker_live_open", description: "Watch a topic opened in a topic session as messages arrive. Answers a cursor: read frames (opened, message, stats, gap, heartbeat, closing) with stream_read; stop with broker_live_close.", schema: || object(&["connectionId", "sessionId", "topic"], json!({ "connectionId": conn_id(), "sessionId": session_id(), "topic": d(text(512), "Full topic name opened in the session, e.g. persistent://public/default/orders") })), example: || json!({ "connectionId": "conn-example", "sessionId": "s-example", "topic": "persistent://public/default/orders" }), seconds: 60, run: |a| Box::pin(live_open(a)) },
        Spec {
            name: "broker_search_open",
            cap: READ_MESSAGES,
            ui: "broker_search_open",
            description: "Search up to three topics opened in a topic session for a business id, request id or traceparent within a time window. Answers a cursor: read frames (found, search_progress, search_end) with stream_read.",
            schema: || object(&["connectionId", "sessionId", "topics", "fromMs", "toMs", "kind", "value"], json!({ "connectionId": conn_id(), "sessionId": session_id(), "topics": d(json!({ "type": "array", "maxItems": 3, "items": d(text(512), "Full topic name opened in the session, e.g. persistent://public/default/orders") }), "1 to 3 distinct full topic names, each opened in the session"), "fromMs": d(json!({ "type": "integer", "minimum": 0 }), "Window start, unix milliseconds (publish time)"), "toMs": d(json!({ "type": "integer", "minimum": 0 }), "Window end, unix milliseconds (publish time)"), "kind": d(json!({ "type": "string", "enum": ["BUSINESS_ID", "REQUEST_ID", "TRACEPARENT"] }), "What value is: a business id, a request id, or a W3C traceparent (also matches other spans of the trace)"), "value": d(json!({ "type": "string", "minLength": 4, "maxLength": 4096 }), "The id to look for (a traceparent must be 00-<32 hex>-<16 hex>-<2 hex>)") })),
            example: || json!({ "connectionId": "conn-example", "sessionId": "s-example", "topics": ["persistent://public/default/orders"], "fromMs": 0, "toMs": 1, "kind": "REQUEST_ID", "value": "req-1" }),
            seconds: 60,
            run: |a| Box::pin(search_open(a)),
        },
        Spec { name: "broker_live_close", cap: READ_MESSAGES, ui: "broker_live_close", description: "Stop a live view or search opened by broker_live_open / broker_search_open (by its cursor).", schema: || object(&["cursor"], json!({ "cursor": d(json!({ "type": "string", "pattern": "^s-[0-9a-f-]{36}$" }), "Stream cursor answered by broker_live_open or broker_search_open") })), example: || json!({ "cursor": "s-00000000-0000-0000-0000-000000000000" }), seconds: 10, run: |a| Box::pin(live_close(a)) },
        Spec {
            name: "broker_send_prepare",
            cap: PREPARE,
            ui: "broker_send_prepare",
            description: "Freeze one Pulsar send (nothing is sent): the exact payload bytes, key and properties, under your idempotencyKey (the ledger key: the same key again answers the same send, never a second one). Penguin first checks the decoded body (every JSON string value), the key and the property values: an unfilled placeholder such as <新 UUID>, <YOUR_TOKEN> or REPLACE_ME is refused with SEND_CHECK_BLOCKED, nothing frozen and check.blocking naming each place; softer markers (${…}, {{…}}, TODO, <uuid>) are frozen as check.warnings, shown to the owner on the confirm card. Then broker_send_execute with the answered requestId.",
            schema: || {
                object(
                    &["connectionId", "topic", "payload", "payloadEncoding", "idempotencyKey"],
                    json!({
                        "connectionId": conn_id(),
                        "topic": d(json!({ "type": "object", "required": ["tenant", "namespace", "topic", "persistent"], "additionalProperties": false, "properties": { "tenant": tenant(), "namespace": namespace(), "topic": d(text(512), "Short topic name only (no persistent://tenant/namespace/ prefix), e.g. orders"), "persistent": flag("true for a persistent:// topic, false for non-persistent://") } }), "The topic to send to"),
                        "payload": d(json!({ "type": "string", "maxLength": 5_242_880 }), "Message body as text, encoded as payloadEncoding says (at most 5 MiB of text)"),
                        "payloadEncoding": d(json!({ "type": "string", "enum": ["utf8", "json", "base64"] }), "utf8 text, json (validated, sent as written) or base64 bytes"),
                        "key": d(json!({ "type": ["string", "null"], "maxLength": 4096 }), "Message key (routing / compaction key); omit or null for none"),
                        "keyEncoding": d(json!({ "type": "string", "enum": ["utf8", "base64"] }), "How key is encoded: utf8 (default) or base64"),
                        "properties": d(json!({ "type": "array", "maxItems": 200, "items": { "type": "object", "required": ["key", "value"], "additionalProperties": false, "properties": { "key": d(text(1024), "Property name"), "value": d(json!({ "type": "string", "maxLength": 16384 }), "Property value (text)") } } }), "Message properties, in order (default none)"),
                        "eventTimeMs": d(json!({ "type": ["integer", "null"], "minimum": 0 }), "Event time, unix milliseconds; omit or null for none"),
                        "idempotencyKey": d(json!({ "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^\\S+$" }), "Your unique key for this send, no spaces; it becomes the requestId, and reusing it answers the same send")
                    }),
                )
            },
            example: || json!({ "connectionId": "conn-example", "topic": { "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true }, "payload": "{\"a\":1}", "payloadEncoding": "json", "idempotencyKey": "ai-example-1" }),
            seconds: 60,
            run: |a| Box::pin(send_prepare(a)),
        },
        Spec { name: "broker_send_execute", cap: SEND, ui: "broker_send_execute", description: "Send a prepared message once. An unknownOutcome answer is never retried: check it with broker_get_send and settle it with broker_resolve_send.", schema: || object(&["requestId"], json!({ "requestId": d(text(128), "requestId answered by broker_send_prepare (= your idempotencyKey)") })), example: || json!({ "requestId": "ai-example-1" }), seconds: 120, run: |a| Box::pin(send_execute(a)) },
        Spec { name: "broker_send_cancel", cap: PREPARE, ui: "broker_cancel_send", description: "Cancel a prepared send that was not executed.", schema: || object(&["requestId"], json!({ "requestId": d(text(128), "requestId answered by broker_send_prepare (= your idempotencyKey)") })), example: || json!({ "requestId": "ai-example-1" }), seconds: 30, run: |a| Box::pin(send_cancel(a)) },
        Spec { name: "broker_send_history", cap: READ, ui: "broker_list_send_history", description: "Recent sends of one connection (payload hash and size, never the payload).", schema: || object(&["connectionId"], json!({ "connectionId": conn_id(), "limit": d(json!({ "type": "integer", "minimum": 1, "maximum": 500 }), "Most recent sends to return, 1-500 (default 100)") })), example: ex_conn, seconds: 20, run: |a| Box::pin(send_history(a)) },
        Spec { name: "broker_list_sends", cap: READ, ui: "broker_list_sends", description: "Page through the send ledger (state, undecided, connectionId, topic, after, limit).", schema: || object(&[], json!({ "state": d(text(64), "Only rows in this state: ACKED, SENDING, UNKNOWN or NOT_SENT"), "undecided": flag("true: only UNKNOWN sends nobody has resolved yet"), "connectionId": conn_id(), "topic": d(text(1024), "Only sends to this full topic name, e.g. persistent://public/default/orders"), "after": d(text(256), "requestId of the last row of the previous page (nextAfter)"), "limit": d(json!({ "type": "integer", "minimum": 1, "maximum": 500 }), "Page size (default 50, capped at 200)") })), example: || json!({ "limit": 20 }), seconds: 20, run: |a| Box::pin(list_sends(a)) },
        Spec { name: "broker_get_send", cap: READ, ui: "broker_get_send", description: "One send's ledger row by its request id (idempotency key). Where it went after that (subscriptions, dead-letter topic): broker_send_journey.", schema: || object(&["requestId"], json!({ "requestId": d(text(128), "requestId answered by broker_send_prepare (= your idempotencyKey)") })), example: || json!({ "requestId": "ai-example-1" }), seconds: 20, run: |a| Box::pin(get_send(a)) },
        Spec { name: "broker_send_journey", cap: READ, ui: "broker_send_journey", description: "Where one send went, as its page shows it (讯息去向), ending at the dead-letter topic: check (Penguin's check before it left) -> brokerAck (receipt: messageId, ledger, entry, partition; partitionRecorded false on an older row means the partition was not kept, never 0) -> subscriptions (each subscription's cursor for that message: read, delivered, waiting = verified; passed or unknown = unconfirmed) -> deadLetter (copies of it in the topic's dead-letter topics, matched by ORIGIN_MESSAGE_ID; dead-letter topics are looked for in its own namespace, then, with findInDeadLetter, in the tenant's other namespaces (at most 20; one that has its own topic of that name is skipped), only when this connection may list them: reason noDeadLetterTopicOwnOnlyForbidden says it may not; other tenants are never looked in). Each step is verified (source, at, atText in MYT), unconfirmed (reason) or notApplicable. verify: an UNKNOWN is looked for among the topic's newest entries (up to 1000, at most 20 s; facts.read says how many were read) by its own producer (found or not, it stays UNKNOWN; only the owner decides, with broker_resolve_send); findInDeadLetter: read the dead-letter topics (an idle one is never opened: the owner opens it in Penguin). No consumer logs are read. Nothing is sent or resent; it writes only what it read (the send's own evidence).", schema: || object(&["requestId"], json!({ "requestId": d(text(128), "The send's requestId (its idempotency key), from broker_list_sends"), "sessionId": d(text(128), "Optional topic session from broker_begin_topic_session; without it the call uses one of its own"), "verify": flag("true: for an UNKNOWN, look for it among the topic's newest entries (read only)"), "findInDeadLetter": flag("true: look for it in the topic's dead-letter topics that are already loaded (read only)") })), example: || json!({ "requestId": "ai-example-1" }), seconds: 60, run: |a| Box::pin(send_journey(a)) },
        Spec { name: "broker_resolve_send", cap: RESOLVE, ui: "broker_resolve_send", description: "Settle a send whose outcome is unknown, after checking the topic: CONFIRMED_SENT or ABANDONED. Nothing is sent.", schema: || object(&["requestId", "resolution"], json!({ "requestId": d(text(128), "The send's requestId (its idempotency key), from broker_list_sends"), "resolution": d(json!({ "type": "string", "enum": ["CONFIRMED_SENT", "ABANDONED"] }), "CONFIRMED_SENT if you found the message on the topic, otherwise ABANDONED") })), example: || json!({ "requestId": "ai-example-1", "resolution": "ABANDONED" }), seconds: 20, run: |a| Box::pin(resolve_send(a)) },
    ];
    for spec in specs {
        add(spec);
    }
}

#[cfg(test)]
mod page_tests {
    use serde_json::json;

    /// UAT 2026-11-29: broker_list_tenants served a 95-minute-old cached list. A stale cache is read again; what is
    /// still from the cache says how old it is.
    #[test]
    fn a_stale_cached_list_is_read_again_and_its_age_said() {
        let cached = |freshness: &str, age: u64| json!({ "source": "cache", "data": [], "cacheObservation": { "freshness": freshness, "ageMs": age } });
        assert!(super::stale(&cached("stale", 5_686_319)) && super::stale(&cached("skewed", 0)));
        assert!(!super::stale(&cached("fresh", 1_000)) && !super::stale(&json!({ "source": "pulsar-admin-rest", "data": [] })));
        let mut out = cached("stale", 5_686_319);
        super::cache_note(&mut out);
        assert!(out["zh"].as_str().unwrap().contains("94 分钟前"), "{out}");
        let mut live = json!({ "source": "pulsar-admin-rest", "data": [] });
        super::cache_note(&mut live);
        assert_eq!(live.get("zh"), None);
    }

    /// UAT 2026-11-29: message_zh carried English. Every Broker error leads with Chinese.
    #[test]
    fn broker_errors_are_said_in_chinese() {
        for code in ["TOPIC_NOT_OPENED", "TOO_MANY_SEARCHES", "NOT_FOUND", "SOMETHING_NEW"] {
            let zh = super::zh_for(code, "this topic was not opened in this session");
            assert!(zh.chars().next().is_some_and(|c| !c.is_ascii()), "{code}: {zh}");
        }
        let e = super::refusal(crate::broker::live::LiveRefusal { code: "TOPIC_NOT_OPENED", message: "this topic was not opened in this session; open it first, then read".into(), retryable: false });
        assert!(e.message_zh.starts_with("这个 topic 还没在本会话里打开") && e.message_en.contains("not opened"), "{e:?}");
    }

    /// UAT 2026-11-29: a tail of a partitioned topic gave `count` identical EXPAND_BY_PARTITION placeholders and
    /// read: count. One guidance answer, nothing read.
    #[test]
    fn a_tail_stops_at_the_first_answer_that_is_no_entry() {
        let expand = json!({ "result": "EXPAND_BY_PARTITION", "partitions": ["persistent://p/n/t-partition-0"], "partitionsTotal": 2 });
        let entry = |i: u64| json!({ "result": "ENTRY", "entry": { "position": i } });
        let (entries, guidance) = super::tail_step(Vec::new(), expand.clone());
        assert_eq!((entries.len(), guidance.unwrap()["result"].clone()), (0, json!("EXPAND_BY_PARTITION")));
        let (entries, guidance) = super::tail_step(vec![entry(1)], entry(2));
        assert_eq!((entries.len(), guidance), (2, None));
        let (entries, guidance) = super::tail_step(vec![entry(1)], json!({ "result": "NOT_FOUND" }));
        assert_eq!((entries.len(), guidance.unwrap()["result"].clone()), (1, json!("NOT_FOUND")));
    }

    /// UAT 2026-11-29: 4,543 topic names, the answer kept 1,319 and named no way to the rest. Every page fits, says
    /// the total, and names the exact next call; the pages together hold every name once.
    #[test]
    fn a_long_list_comes_in_pages_that_cover_it_all() {
        let names: Vec<_> = (0..4543).map(|i| json!({ "name": format!("persistent://fpms/uat/topic-with-a-longish-name-{i:05}") })).collect();
        let args = json!({ "connectionId": "c", "tenant": "fpms", "namespace": "uat" });
        let mut seen = Vec::new();
        let mut call = args.clone();
        for _ in 0..100 {
            let out = super::page(json!({ "data": names.clone(), "warnings": [] }), "/data", "broker_list_topic_names", &call);
            assert!(crate::ai_bridge::envelope::size(&out) <= crate::ai_bridge::catalog::result_cap("broker_list_topic_names"));
            assert_eq!(out["page"]["total"], 4543);
            seen.extend(out["data"].as_array().unwrap().iter().map(|n| n["name"].as_str().unwrap().to_owned()));
            match out["page"]["next"].as_object() {
                Some(next) => {
                    assert_eq!((next["tool"].clone(), out["page"]["truncated"].clone()), (json!("broker_list_topic_names"), json!(true)));
                    assert!(out["page"]["zh"].as_str().unwrap().contains("4543"));
                    call = next["args"].clone();
                    assert_eq!(call["tenant"], "fpms");
                }
                None => break,
            }
        }
        assert_eq!(seen, names.iter().map(|n| n["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>());
        // A limit is kept; an offset past the end is an empty last page.
        let small = super::page(json!({ "data": names.clone() }), "/data", "broker_list_topic_names", &json!({ "offset": 4000, "limit": 10 }));
        assert_eq!((small["data"].as_array().unwrap().len(), small["page"]["next"]["args"]["offset"].clone()), (10, json!(4010)));
        let past = super::page(json!({ "data": names.clone() }), "/data", "broker_list_topic_names", &json!({ "offset": 9000 }));
        assert_eq!((past["data"].as_array().unwrap().len(), past["page"]["next"].clone()), (0, json!(null)));
    }
}
