//! The Tauri commands: open a live session or a search (each answers its session id, and its
//! frames come through `on_frame`), say how many frames the page has read, and close one.
//! Everything is checked before a Reader opens; a refusal leaves no Reader and no place held.

use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, Semaphore};
use tokio_util::sync::CancellationToken;

use super::frames::{Frame, LiveCounts, LiveEnd, LiveView, StateError};
use super::pump::{see_out, Pump, PumpInput, Recheck};
use super::reader::{open_from, open_live, Feed, LiveFeed, ReaderLimits, ReconnectPolicy};
use super::search::{ScanStop, ScanTrack};
use super::search_run::{
    admin_call, checked_search, partition_count, plan_partition, state_of, SearchInput,
    SearchParts, SearchSession,
};
use super::sessions::{self, Kind, Permit};
use super::settings::{ReaderSettings, SearchSettings};
use crate::broker::adapters::pulsar::binary::BinaryClientConfig;
use crate::broker::commands::{
    admin_for_loaded_row, full_topic_name, load_row, opened_gate, resolve_secret,
};
use crate::broker::connection_extras;
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::store::ConnectionRow;
use crate::broker::topic_session::TopicSessionRegistry;

/// How a live session or a search is refused before it opens: `{code, message, retryable}`,
/// as the other Broker commands refuse, so the page words it by its code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LiveRefusal {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

fn refused(code: &'static str, message: impl Into<String>) -> LiveRefusal {
    LiveRefusal {
        code,
        message: message.into(),
        retryable: false,
    }
}

/// Invariant 9: a Reader loads its topic.
pub const NOT_OPENED: &str = "TOPIC_NOT_OPENED";

fn not_opened() -> LiveRefusal {
    refused(
        NOT_OPENED,
        "this topic was not opened in this session; open it first, then read",
    )
}

fn missing() -> LiveRefusal {
    refused(
        "TOPIC_MISSING",
        "this topic does not exist; reading creates nothing",
    )
}

/// What a Reader that could not open says, by its kind.
fn open_failed(error: StateError) -> LiveRefusal {
    match error {
        StateError::NotFound => missing(),
        StateError::Refused(reason) if reason.contains("credential") => {
            refused("AUTHENTICATION_FAILED", reason)
        }
        StateError::Refused(reason) => refused("REFUSED", reason),
        // A frame above the cap or an overrun while opening: the broker, not the request.
        error @ (StateError::ResponseCapped { .. } | StateError::Malformed(_)) => {
            refused("REFUSED", error.to_string())
        }
        StateError::Unavailable(reason) => LiveRefusal {
            code: "SOURCE_UNAVAILABLE",
            message: reason,
            retryable: true,
        },
    }
}

/// `persistent://tenant/namespace/topic` (or `non-persistent://`) as a topic ref.
pub fn parse_topic(name: &str) -> Result<TopicRef, String> {
    let shape = "topic must be persistent://tenant/namespace/topic";
    if name.chars().count() > 512
        || name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '*' | '?'))
    {
        return Err(
            "topic names one exact topic: at most 512 characters, no spaces or wildcards"
                .to_owned(),
        );
    }
    let (domain, rest) = name.split_once("://").ok_or_else(|| shape.to_owned())?;
    let persistent = match domain {
        "persistent" => true,
        "non-persistent" => false,
        _ => return Err("topic domain must be persistent or non-persistent".to_owned()),
    };
    let parts: Vec<&str> = rest.split('/').collect();
    let [tenant, namespace, topic] = parts[..] else {
        return Err(shape.to_owned());
    };
    if tenant.is_empty() || namespace.is_empty() || topic.is_empty() {
        return Err(shape.to_owned());
    }
    Ok(TopicRef {
        tenant: tenant.to_owned(),
        namespace: namespace.to_owned(),
        topic: topic.to_owned(),
        persistent,
    })
}

/// The connection a session opened under; any difference ends it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Binding {
    config_version: i64,
    read_token_sets: i64,
    archived: bool,
}

fn binding_now(connection_id: &str) -> Result<Binding, String> {
    let conn = crate::db::open_product_db_shared()?;
    let row = crate::broker::store::get_connection(&conn, connection_id)
        .map_err(|e| e.message)?
        .ok_or_else(|| "the connection is gone".to_owned())?;
    let extras = connection_extras::get(&conn, connection_id).map_err(|e| e.message)?;
    Ok(Binding {
        config_version: row.config_version,
        read_token_sets: extras.read_token_sets,
        archived: extras.archived_at.is_some(),
    })
}

/// Read again every recheck: a changed, archived, removed or unreadable connection ends it.
fn recheck_of(connection_id: String, opened: Binding) -> Recheck {
    Arc::new(move || {
        let connection_id = connection_id.clone();
        let opened = opened.clone();
        Box::pin(async move {
            let now = tokio::task::spawn_blocking(move || binding_now(&connection_id))
                .await
                .ok()
                .and_then(Result::ok);
            if now.as_ref() == Some(&opened) {
                Ok(())
            } else {
                Err(LiveEnd::ConnectionChanged)
            }
        })
    })
}

/// The stored connection, its masking rules and its Admin adapter, with the read token as the
/// Reader uses it, and the recheck that ends a session when the connection changes. An archived
/// connection is refused here.
pub(super) struct Opened {
    pub row: ConnectionRow,
    pub view: LiveView,
    pub admin: Arc<dyn BrokerAdmin>,
    pub reader: BinaryClientConfig,
    pub recheck: Recheck,
}

/// What a session's connection is loaded by: the stored one in the app, a given one in a test.
pub(super) type Load<'a> = &'a (dyn Fn(&ReaderSettings) -> Result<Opened, LiveRefusal> + Sync);

fn connection(connection_id: &str, limits: &ReaderSettings) -> Result<Opened, LiveRefusal> {
    let not_read = |message: String| refused("REFUSED", message);
    let row = load_row(connection_id).map_err(not_read)?;
    let admin = admin_for_loaded_row(&row).map_err(not_read)?;
    let token = resolve_secret(row.secret_handle_id.as_deref()).map_err(not_read)?;
    let extras = {
        let conn = crate::db::open_product_db_shared().map_err(not_read)?;
        connection_extras::get(&conn, &row.id).map_err(|e| not_read(e.message))?
    };
    let binding = Binding {
        config_version: row.config_version,
        read_token_sets: extras.read_token_sets,
        archived: false,
    };
    Ok(Opened {
        recheck: recheck_of(row.id.clone(), binding),
        view: LiveView {
            text_registered: false,
            rules: extras.mask_rules,
            max_message_bytes: limits.max_message_bytes,
        },
        admin: Arc::new(admin),
        reader: BinaryClientConfig {
            broker_url: row.broker_url.clone(),
            auth_type: row.auth_type.clone(),
            token,
            tls_verify: row.tls_verify,
            tls_ca_path: row.tls_ca_path.clone(),
            timeout_ms: row.timeout_ms.max(1) as u64,
        },
        row,
    })
}

/// Invariant 9, in Rust: the topic, or the partitioned topic this partition is of, was opened
/// in this session. Answers whether it was opened as a partitioned topic.
fn gate(
    registry: &TopicSessionRegistry,
    session_id: &str,
    row: &ConnectionRow,
    topic: &TopicRef,
) -> Result<bool, LiveRefusal> {
    opened_gate(
        registry,
        session_id,
        &row.id,
        row.config_version,
        &full_topic_name(topic),
    )
    .map_err(|_| not_opened())
}

/// A partition's parent topic and its index, when the name is one partition of a topic.
fn parent_and_index(topic: &TopicRef) -> Option<(TopicRef, u64)> {
    let (parent, index) = topic.topic.rsplit_once("-partition-")?;
    let index = (!index.is_empty() && index.bytes().all(|b| b.is_ascii_digit()))
        .then(|| index.parse::<u64>().ok())??;
    Some((
        TopicRef {
            topic: parent.to_owned(),
            ..topic.clone()
        },
        index,
    ))
}

/// The partitions a Reader opens on, after Admin says the topic is there: a subscribe on a
/// topic that is not could create it.
async fn partitions_of(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
    partitioned: bool,
    limits: &ReaderSettings,
) -> Result<(Vec<String>, u64), LiveRefusal> {
    let full = full_topic_name(topic);
    // One partition of a partitioned topic: it is one only below its parent's count. A name past it
    // is no partition, and a subscribe on it could create one.
    if let Some((parent, index)) = parent_and_index(topic).filter(|_| topic.persistent) {
        let count = partition_count(admin, &parent).await.map_err(open_failed)?;
        if count > 0 && index >= count {
            return Err(missing());
        }
    }
    let count = if topic.persistent {
        partition_count(admin, topic).await.map_err(open_failed)?
    } else if partitioned {
        return Err(refused(
            "REFUSED",
            "a partitioned non-persistent topic is not read live here",
        ));
    } else {
        0
    };
    if count > limits.max_partitions {
        return Err(refused(
            "REFUSED",
            format!(
                "this topic has {count} partitions; a reader reads at most {}",
                limits.max_partitions
            ),
        ));
    }
    if count == 0 {
        admin
            .get_topic_stats(topic)
            .await
            .map_err(|error| open_failed(state_of(error)))?;
        return Ok((vec![full], 1));
    }
    Ok((
        (0..count)
            .map(|index| format!("{full}-partition-{index}"))
            .collect(),
        count,
    ))
}

/// Runs an opened session to its end on its own task: the pump, then the last word, then the
/// place is given back. The Readers close as the feed drops, with the pump.
pub(super) fn start(
    permit: Permit,
    on_frame: Channel<Option<Frame>>,
    recheck: Recheck,
    view: LiveView,
    feed: Box<dyn LiveFeed>,
    limits: ReaderSettings,
    search: Option<Arc<SearchSession>>,
) -> String {
    let id = permit.id.clone();
    let (out, frames) = mpsc::channel::<Frame>(2);
    let said = CancellationToken::new();
    tauri::async_runtime::spawn(sessions::forward(
        frames,
        move |frame| on_frame.send(frame).map_err(|_| ()),
        permit.acks.clone(),
        permit.gone.clone(),
        said.clone(),
    ));
    let published = Arc::new(Mutex::new(LiveCounts::default()));
    let pump = Pump::new(PumpInput {
        recheck,
        view,
        feed,
        limits,
        out: out.clone(),
        gone: permit.gone.clone(),
        closing: permit.closing.clone(),
        request_id: id.clone(),
        published: published.clone(),
        search: search.clone(),
    });
    tauri::async_runtime::spawn(async move {
        let end = match tauri::async_runtime::spawn(pump.run()).await {
            Ok(end) => end,
            Err(_) => super::pump::reader_stopped(),
        };
        see_out(end, out, &published, search.as_deref()).await;
        said.cancel();
        drop(permit);
    });
    id
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LiveInput {
    pub connection_id: String,
    pub session_id: String,
    pub topic: String,
}

pub(crate) async fn open_live_session(
    window: &str,
    input: LiveInput,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    let load = |limits: &ReaderSettings| connection(&input.connection_id, limits);
    open_live_with(
        window,
        &input,
        &load,
        TopicSessionRegistry::global(),
        ReaderSettings::default(),
        on_frame,
    )
    .await
}

/// `broker_live_open`'s body over a given connection loader, session registry and limits.
pub(super) async fn open_live_with(
    window: &str,
    input: &LiveInput,
    load: Load<'_>,
    registry: &TopicSessionRegistry,
    limits: ReaderSettings,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    let topic = parse_topic(&input.topic).map_err(|reason| refused("REFUSED", reason))?;
    let opened = load(&limits)?;
    let partitioned = gate(registry, &input.session_id, &opened.row, &topic)?;
    let permit =
        sessions::admit(Kind::Live, window, limits.max_sessions).ok_or_else(|| LiveRefusal {
            code: "TOO_MANY_READERS",
            message: "you already have as many live readers open as one person may".to_owned(),
            retryable: true,
        })?;
    let (partitions, _) =
        partitions_of(opened.admin.as_ref(), &topic, partitioned, &limits).await?;
    let feed = open_live(
        &opened.reader,
        &partitions,
        &ReaderLimits::with_credit(limits.flow_credit),
        ReconnectPolicy::default(),
        limits.open_timeout,
    )
    .await
    .map_err(open_failed)?;
    Ok(start(
        permit,
        on_frame,
        opened.recheck,
        opened.view,
        Box::new(feed),
        limits,
        None,
    ))
}

pub(crate) async fn open_search_session(
    window: &str,
    input: SearchInput,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    let load = |limits: &ReaderSettings| connection(&input.connection_id, limits);
    open_search_with(
        window,
        &input,
        &load,
        TopicSessionRegistry::global(),
        ReaderSettings::default(),
        SearchSettings::default(),
        on_frame,
    )
    .await
}

/// `broker_search_open`'s body over a given connection loader, session registry and limits.
pub(super) async fn open_search_with(
    window: &str,
    input: &SearchInput,
    load: Load<'_>,
    registry: &TopicSessionRegistry,
    reader_limits: ReaderSettings,
    limits: SearchSettings,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    let value = checked_search(input, &limits).map_err(|reason| refused("INVALID", reason))?;
    let opened = load(&reader_limits)?;
    let topics: Vec<TopicRef> = input
        .topics
        .iter()
        .map(|topic| parse_topic(topic).map_err(|reason| refused("INVALID", reason)))
        .collect::<Result<_, _>>()?;
    // Every topic is checked before anything is read from any.
    let mut opened_as = Vec::with_capacity(topics.len());
    for topic in &topics {
        opened_as.push(gate(registry, &input.session_id, &opened.row, topic)?);
    }
    let permit = sessions::admit(Kind::Search, window, limits.max_running)
        .ok_or_else(|| refused("TOO_MANY_SEARCHES", "you already have a search running"))?;
    let slots = Arc::new(Semaphore::new(limits.admin_concurrency));
    let admin = opened.admin.clone();
    let mut partitions: Vec<TopicRef> = Vec::new();
    let mut counted = Vec::with_capacity(topics.len());
    for (topic, partitioned) in topics.iter().zip(opened_as) {
        let (names, count) = admin_call(&slots, limits.admin_timeout, async {
            Ok(partitions_of(admin.as_ref(), topic, partitioned, &reader_limits).await)
        })
        .await
        .map_err(open_failed)??;
        for name in names {
            partitions.push(parse_topic(&name).map_err(|reason| refused("INVALID", reason))?);
        }
        counted.push((topic.clone(), count.max(1)));
    }
    let names: Vec<String> = partitions.iter().map(full_topic_name).collect();
    let mut unique = names.clone();
    unique.sort();
    unique.dedup();
    if unique.len() != names.len() {
        return Err(refused(
            "INVALID",
            "a topic and its own partition are named together",
        ));
    }

    let plans = futures::future::join_all(partitions.iter().map(|partition| {
        plan_partition(
            admin.as_ref(),
            &slots,
            limits.admin_timeout,
            partition,
            input.from_ms,
            input.to_ms,
        )
    }))
    .await;
    let mut tracks: Vec<ScanTrack> = Vec::with_capacity(names.len());
    let mut opening = Vec::new();
    for (name, plan) in names.iter().zip(plans) {
        let track = match plan {
            Ok(plan) => ScanTrack::new(name.clone(), plan),
            Err(_) => ScanTrack::not_read(name.clone(), ScanStop::PositionUnknown),
        };
        if let Some(start) = track.reader_start() {
            opening.push((name.clone(), start));
        }
        tracks.push(track);
    }

    // Each topic its share, so the whole costs what the budget says however it is split.
    let rate = limits
        .reader_bytes_per_second
        .saturating_mul(topics.len() as u64)
        / opening.len().max(1) as u64;
    let readers = open_from(
        &opened.reader,
        &opening,
        &ReaderLimits::with_credit(reader_limits.flow_credit),
        rate.max(1),
        reader_limits.open_timeout,
    )
    .await
    .map_err(open_failed)?;
    let mut parts = Vec::with_capacity(readers.len());
    for (name, reader) in readers {
        match reader {
            Ok(events) => parts.push((name, events)),
            Err(error @ StateError::Refused(_)) => return Err(open_failed(error)),
            Err(_) => {
                if let Some(track) = tracks.iter_mut().find(|track| track.topic() == name) {
                    *track = ScanTrack::not_read(name, ScanStop::NotOpened);
                }
            }
        }
    }
    let session = Arc::new(SearchSession::new(SearchParts {
        value,
        from_ms: input.from_ms,
        to_ms: input.to_ms,
        topics: counted,
        limits,
        view: opened.view.clone(),
        tracks,
        order: names,
        admin,
        slots,
    }));
    let feed = Feed::new(parts, false);
    Ok(start(
        permit,
        on_frame,
        opened.recheck,
        opened.view,
        Box::new(feed),
        reader_limits,
        Some(session),
    ))
}

/// Opens a live session on a topic opened in this session. Answers the session's id; its
/// frames, `opened` first, come through `on_frame`.
#[tauri::command]
pub async fn broker_live_open(
    window: tauri::Window,
    input: LiveInput,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    open_live_session(window.label(), input, on_frame).await
}

/// Opens a search over up to three topics opened in this session. `body_text` is the request as
/// JSON text, so the value is never a command argument a log could name.
#[tauri::command]
pub async fn broker_search_open(
    window: tauri::Window,
    body_text: String,
    on_frame: Channel<Option<Frame>>,
) -> Result<String, LiveRefusal> {
    let input: SearchInput = serde_json::from_str(&body_text)
        .map_err(|_| refused("INVALID", "the search request is not valid"))?;
    open_search_session(window.label(), input, on_frame).await
}

/// The page has read `read` frames of this session.
#[tauri::command]
pub fn broker_live_ack(id: String, read: u64) {
    sessions::ack(&id, read);
}

/// Stop, or the page left: the session ends and its Readers close. Nothing comes after.
#[tauri::command]
pub fn broker_live_close(id: String) {
    sessions::close(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_topic_is_one_exact_full_name() {
        let parsed = parse_topic("persistent://t/ns/orders").unwrap();
        assert_eq!(
            (
                parsed.tenant.as_str(),
                parsed.namespace.as_str(),
                parsed.topic.as_str(),
                parsed.persistent
            ),
            ("t", "ns", "orders", true)
        );
        assert!(!parse_topic("non-persistent://t/ns/x").unwrap().persistent);
        for bad in [
            "orders",
            "t/ns/orders",
            "persistent://t/ns",
            "persistent://t/ns/a b",
            "persistent://t/ns/*",
            "http://t/ns/x",
            "persistent://t//x",
        ] {
            assert!(parse_topic(bad).is_err(), "{bad}");
        }
    }

    fn row(id: &str, config_version: i64) -> ConnectionRow {
        ConnectionRow {
            id: id.into(),
            kind: "pulsar".into(),
            environment_kind: "local".into(),
            config_version,
            name: "n".into(),
            color: String::new(),
            admin_url: String::new(),
            broker_url: String::new(),
            auth_type: "none".into(),
            secret_handle_id: None,
            default_tenant: String::new(),
            default_namespace: String::new(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 1000,
            last_status: String::new(),
            last_checked_at: None,
            broker_version: None,
            capabilities_json: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn a_topic_not_opened_in_this_session_is_refused_by_its_code() {
        let registry = TopicSessionRegistry::new();
        let row = row("c1", 3);
        let topic = parse_topic("persistent://t/ns/orders").unwrap();
        let refusal = gate(&registry, "no-session", &row, &topic).unwrap_err();
        assert_eq!(refusal.code, NOT_OPENED);
        let session = registry.begin("c1", 3);
        assert_eq!(
            gate(&registry, &session, &row, &topic).unwrap_err().code,
            NOT_OPENED
        );
        registry
            .mark_opened(&session, "c1", 3, "persistent://t/ns/orders", true)
            .unwrap();
        assert_eq!(gate(&registry, &session, &row, &topic), Ok(true));
        let partition = parse_topic("persistent://t/ns/orders-partition-2").unwrap();
        assert_eq!(
            gate(&registry, &session, &row, &partition),
            Ok(false),
            "a partition of an opened topic"
        );
        let mut newer = row.clone();
        newer.config_version = 4;
        assert_eq!(
            gate(&registry, &session, &newer, &topic).unwrap_err().code,
            NOT_OPENED,
            "a changed connection"
        );
    }

    #[test]
    fn a_partition_name_says_its_parent_and_index() {
        let topic = |name: &str| TopicRef {
            tenant: "public".into(),
            namespace: "p".into(),
            topic: name.into(),
            persistent: true,
        };
        let (parent, index) = parent_and_index(&topic("orders-partition-12")).unwrap();
        assert_eq!((parent.topic.as_str(), index), ("orders", 12));
        assert_eq!(parent.tenant, "public");
        assert!(parent_and_index(&topic("orders")).is_none());
        assert!(parent_and_index(&topic("orders-partition-")).is_none());
        assert!(parent_and_index(&topic("orders-partition-x1")).is_none());
        assert!(parent_and_index(&topic("orders-partition-99999999999999999999999")).is_none());
    }

    #[test]
    fn a_reader_that_could_not_open_is_named_by_its_kind() {
        assert_eq!(open_failed(StateError::NotFound).code, "TOPIC_MISSING");
        assert_eq!(
            open_failed(StateError::Refused(
                "the broker refused the read credential".into()
            ))
            .code,
            "AUTHENTICATION_FAILED"
        );
        let down = open_failed(StateError::Unavailable("x".into()));
        assert_eq!((down.code, down.retryable), ("SOURCE_UNAVAILABLE", true));
    }
}
