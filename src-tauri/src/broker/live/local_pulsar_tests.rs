//! Against the local Pulsar (http://localhost:8080, pulsar://localhost:6650), only in the
//! namespace `public/penguin-day5-s1` (named for the run that last owned the broker), which these
//! tests create and delete. Ignored by default:
//! `cargo test --lib broker::live::local_pulsar -- --ignored --test-threads=1`.
//!
//! What they prove, as Phase 0 P0-5 did for a bare Reader: the live view and search read what
//! was written, a closed session (Stop, a closed window, quitting, the time limit) leaves no
//! subscription behind, and a durable subscription's cursor and backlog are the same before
//! and after, byte for byte.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::FutureExt;
use pulsar::{producer, ConsumerOptions, Pulsar, SubType, TokioExecutor};
use serde_json::Value;
use tauri::ipc::{Channel, InvokeResponseBody};

use super::commands::{open_live_with, open_search_with, LiveInput, LiveRefusal, Opened};
use super::frames::{Frame, LiveView};
use super::search::SearchKind;
use super::search_run::SearchInput;
use super::sessions::{self, Kind};
use super::settings::{ReaderSettings, SearchSettings};
use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::adapters::pulsar::binary::BinaryClientConfig;
use crate::broker::connection_extras::MaskRule;
use crate::broker::store::ConnectionRow;
use crate::broker::topic_session::TopicSessionRegistry;

const ADMIN: &str = "http://localhost:8080/admin/v2";
const NAMESPACE: &str = "public/penguin-day5-s1";
const BUSINESS: &str = "billing-service";
const VALUE: &str = "ORDER-day4-b3-0123456789";

/// Every name these tests touch is in the test namespace.
fn topic(name: &str) -> String {
    assert!(!name.contains('/') && !name.contains(':'), "{name}");
    format!("persistent://{NAMESPACE}/{name}")
}

fn rest(full: &str) -> String {
    let rest = full.strip_prefix("persistent://").unwrap();
    assert!(rest.starts_with(&format!("{NAMESPACE}/")), "{full}");
    format!("{ADMIN}/persistent/{rest}")
}

fn http() -> reqwest::Client {
    reqwest::Client::new()
}

async fn get(url: &str) -> Value {
    let answer = http().get(url).send().await.unwrap();
    assert!(answer.status().is_success(), "{url}: {}", answer.status());
    answer.json().await.unwrap()
}

async fn put(url: &str, body: Option<Value>) {
    let mut request = http().put(url);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let status = request.send().await.unwrap().status();
    assert!(
        status.is_success() || status.as_u16() == 409,
        "{url}: {status}"
    );
}

async fn post(url: &str, body: Value) {
    let status = http().post(url).json(&body).send().await.unwrap().status();
    assert!(status.is_success(), "{url}: {status}");
}

async fn setup() {
    put(&format!("{ADMIN}/namespaces/{NAMESPACE}"), None).await;
    post(
        &format!("{ADMIN}/namespaces/{NAMESPACE}/retention"),
        serde_json::json!({"retentionTimeInMinutes": 60, "retentionSizeInMB": 100}),
    )
    .await;
    post(
        &format!("{ADMIN}/namespaces/{NAMESPACE}/inactiveTopicPolicies"),
        serde_json::json!({"deleteWhileInactive": false, "maxInactiveDurationSeconds": 3600, "inactiveTopicDeleteMode": "delete_when_no_subscriptions"}),
    )
    .await;
}

async fn cleanup() {
    let listed = http()
        .get(format!("{ADMIN}/namespaces/{NAMESPACE}/topics"))
        .send()
        .await;
    if let Ok(listed) = listed {
        let topics: Vec<String> = listed.json().await.unwrap_or_default();
        let mut parents: Vec<String> = topics
            .iter()
            .map(|t| t.split("-partition-").next().unwrap().to_owned())
            .collect();
        parents.sort();
        parents.dedup();
        for parent in parents {
            let _ = http()
                .delete(format!("{}/partitions?force=true", rest(&parent)))
                .send()
                .await;
            let _ = http()
                .delete(format!("{}?force=true", rest(&parent)))
                .send()
                .await;
        }
    }
    // This broker refuses a forced namespace delete (405); an empty one goes.
    let status = http()
        .delete(format!("{ADMIN}/namespaces/{NAMESPACE}"))
        .send()
        .await
        .map(|answer| answer.status().as_u16());
    eprintln!("delete namespace {NAMESPACE}: {status:?}");
    assert_eq!(status.ok(), Some(204), "the test namespace must go");
}

async fn client() -> Pulsar<TokioExecutor> {
    Pulsar::builder("pulsar://localhost:6650", TokioExecutor)
        .build()
        .await
        .unwrap()
}

fn reader_config() -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: "pulsar://localhost:6650".into(),
        auth_type: "none".into(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 10_000,
    }
}

fn view() -> LiveView {
    LiveView {
        text_registered: false,
        rules: vec![MaskRule::Exact {
            exact: "password".into(),
        }],
        max_message_bytes: 256 * 1024,
    }
}

async fn produce(topic: &str, count: usize, first: usize) {
    let pulsar = client().await;
    let mut producer = pulsar
        .producer()
        .with_topic(topic)
        .with_options(producer::ProducerOptions::default())
        .build()
        .await
        .unwrap();
    for n in first..first + count {
        let mut properties = std::collections::HashMap::new();
        properties.insert("password".to_owned(), "canary-secret".to_owned());
        let marked = n == first + count / 2;
        if marked {
            properties.insert("orderId".to_owned(), VALUE.to_owned());
        }
        let body = if marked {
            format!(r#"{{"n":{n},"order":"{VALUE}","password":"canary-secret"}}"#)
        } else {
            format!(r#"{{"n":{n},"password":"canary-secret"}}"#)
        };
        let message = producer::Message {
            payload: body.into_bytes(),
            properties,
            partition_key: Some(format!("key-{n}")),
            ..Default::default()
        };
        producer
            .send_non_blocking(message)
            .await
            .unwrap()
            .await
            .unwrap();
    }
    producer.close().await.unwrap();
}

/// A business consumer reads and acknowledges the first `count` of the durable subscription.
async fn acknowledge(topic: &str, count: usize) {
    let pulsar = client().await;
    let mut consumer: pulsar::Consumer<Vec<u8>, _> = pulsar
        .consumer()
        .with_topic(topic)
        .with_subscription(BUSINESS)
        .with_subscription_type(SubType::Shared)
        .with_options(ConsumerOptions::default())
        .build()
        .await
        .unwrap();
    use futures::StreamExt;
    for _ in 0..count {
        let message = tokio::time::timeout(Duration::from_secs(10), consumer.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        consumer.ack(&message).await.unwrap();
    }
    // Let the acknowledgements land before anyone looks.
    tokio::time::sleep(Duration::from_millis(500)).await;
    consumer.close().await.unwrap();
}

/// The business subscription as Admin shows it: its cursor and its backlog.
#[derive(Debug, PartialEq)]
struct Business {
    mark_delete: Value,
    read_position: Value,
    deleted: Value,
    backlog: Value,
}

async fn business(partition: &str) -> Business {
    let internal = get(&format!("{}/internalStats", rest(partition))).await;
    let cursor = &internal["cursors"][BUSINESS];
    let stats = get(&format!("{}/stats", rest(partition))).await;
    Business {
        mark_delete: cursor["markDeletePosition"].clone(),
        read_position: cursor["readPosition"].clone(),
        deleted: cursor["individuallyDeletedMessages"].clone(),
        backlog: stats["subscriptions"][BUSINESS]["msgBacklog"].clone(),
    }
}

async fn subscriptions(partition: &str) -> Vec<String> {
    let mut names: Vec<String> =
        serde_json::from_value(get(&format!("{}/subscriptions", rest(partition))).await).unwrap();
    names.sort();
    names
}

/// The non-durable Readers open on a partition now, from its stats.
async fn readers_open(partition: &str) -> Vec<(String, Value)> {
    let stats = get(&format!("{}/stats", rest(partition))).await;
    stats["subscriptions"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(name, _)| name.starts_with("penguin-live-"))
        .map(|(name, sub)| (name.clone(), sub["isDurable"].clone()))
        .collect()
}

/// Only the business subscription is left, within the time a closed socket takes.
async fn only_business_left(partition: &str) {
    for _ in 0..50 {
        if subscriptions(partition).await == [BUSINESS] {
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    panic!("{partition} still has {:?}", subscriptions(partition).await);
}

/// What a session sends the page, as the page would get it through its Channel.
struct Page {
    frames: Arc<Mutex<Vec<Option<Frame>>>>,
    channel: Channel<Option<Frame>>,
}

#[derive(serde::Deserialize)]
struct Sent {
    event: String,
    data: String,
}

fn page() -> Page {
    let frames: Arc<Mutex<Vec<Option<Frame>>>> = Arc::default();
    let held = frames.clone();
    let channel = Channel::new(move |body| {
        let InvokeResponseBody::Json(text) = body else {
            panic!("frames are JSON")
        };
        let sent: Option<Sent> = serde_json::from_str(&text).unwrap();
        held.lock().unwrap().push(sent.map(|sent| Frame {
            event: Box::leak(sent.event.into_boxed_str()),
            data: sent.data,
        }));
        Ok(())
    });
    Page { frames, channel }
}

impl Page {
    fn of(&self, event: &str) -> Vec<Value> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .flatten()
            .filter(|frame| frame.event == event)
            .map(|frame| serde_json::from_str(&frame.data).unwrap())
            .collect()
    }

    fn ended(&self) -> bool {
        self.frames
            .lock()
            .unwrap()
            .last()
            .is_some_and(Option::is_none)
    }

    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        for _ in 0..150 {
            if done(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!(
            "{what}: got {:?}",
            self.frames
                .lock()
                .unwrap()
                .iter()
                .flatten()
                .map(|f| f.event)
                .collect::<Vec<_>>()
        );
    }
}

/// The session gave its place back: its pump, and with it every Reader, has ended.
async fn gone_from_registry() {
    for _ in 0..100 {
        if sessions::open_count(Kind::Live) == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("a live session is still open");
}

fn standing() -> super::pump::Recheck {
    Arc::new(|| Box::pin(async { Ok(()) }))
}

const CONNECTION: &str = "c-day4-b3";

/// The connection as the app loads it, for the local Pulsar: no token, the test's mask rule, and
/// a recheck that always stands (no stored row to read again).
fn load(_: &ReaderSettings) -> Result<Opened, LiveRefusal> {
    Ok(Opened {
        row: ConnectionRow {
            id: CONNECTION.into(),
            kind: "pulsar".into(),
            environment_kind: "local".into(),
            config_version: 1,
            name: "local".into(),
            color: "blue".into(),
            admin_url: "http://localhost:8080".into(),
            broker_url: "pulsar://localhost:6650".into(),
            auth_type: "none".into(),
            secret_handle_id: None,
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 10_000,
            last_status: "unknown".into(),
            last_checked_at: None,
            broker_version: None,
            capabilities_json: None,
            created_at: 1,
            updated_at: 1,
        },
        view: view(),
        admin: Arc::new(
            PulsarAdminRest::new_with_ca("http://localhost:8080".into(), 10_000, true, None, None)
                .unwrap(),
        ),
        reader: reader_config(),
        recheck: standing(),
    })
}

/// This process's topic sessions for the test: one session, with what the open rule opened.
struct Opener {
    registry: TopicSessionRegistry,
    session: String,
}

impl Opener {
    fn new() -> Self {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin(CONNECTION, 1);
        Self { registry, session }
    }

    /// What the open rule records for a topic it opened.
    fn open(&self, full_name: &str, partitioned: bool) {
        self.registry
            .mark_opened(&self.session, CONNECTION, 1, full_name, partitioned)
            .unwrap();
    }

    /// `broker_live_open`'s body.
    async fn live(
        &self,
        window: &str,
        topic: &str,
        limits: ReaderSettings,
    ) -> (Page, Result<String, LiveRefusal>) {
        let page = page();
        let input = LiveInput {
            connection_id: CONNECTION.into(),
            session_id: self.session.clone(),
            topic: topic.into(),
        };
        let id = open_live_with(
            window,
            &input,
            &load,
            &self.registry,
            limits,
            page.channel.clone(),
        )
        .await;
        (page, id)
    }

    /// `broker_search_open`'s body.
    async fn search(
        &self,
        window: &str,
        topics: &[&str],
        from_ms: u64,
        to_ms: u64,
    ) -> (Page, Result<String, LiveRefusal>) {
        let page = page();
        let input = SearchInput {
            connection_id: CONNECTION.into(),
            session_id: self.session.clone(),
            topics: topics.iter().map(|topic| (*topic).to_owned()).collect(),
            from_ms,
            to_ms,
            kind: SearchKind::BusinessId,
            value: VALUE.into(),
        };
        let id = open_search_with(
            window,
            &input,
            &load,
            &self.registry,
            ReaderSettings::default(),
            SearchSettings::default(),
            page.channel.clone(),
        )
        .await;
        (page, id)
    }
}

/// A live session opened through the command's body, to its `opened` frame.
async fn live(
    opener: &Opener,
    window: &str,
    topic: &str,
    limits: ReaderSettings,
) -> (Page, String) {
    let (page, id) = opener.live(window, topic, limits).await;
    let id = id.unwrap_or_else(|refusal| panic!("{}: {}", refusal.code, refusal.message));
    page.until("opened", |page| !page.of("opened").is_empty())
        .await;
    assert_eq!(page.of("opened")[0]["operation_id"], "broker.topic.live");
    (page, id)
}

/// The topics the test namespace holds, partitions and all.
async fn topics_here() -> Vec<String> {
    let mut topics: Vec<String> =
        serde_json::from_value(get(&format!("{ADMIN}/namespaces/{NAMESPACE}/topics")).await)
            .unwrap();
    let parted: Vec<String> =
        serde_json::from_value(get(&format!("{ADMIN}/persistent/{NAMESPACE}/partitioned")).await)
            .unwrap();
    topics.extend(parted);
    topics.sort();
    topics
}

async fn steps() {
    let plain = topic("orders");
    let parted = topic("parted");
    put(&rest(&plain), None).await;
    put(
        &format!("{}/partitions", rest(&parted)),
        Some(serde_json::json!(2)),
    )
    .await;
    put(&format!("{}/subscription/{BUSINESS}", rest(&plain)), None).await;
    put(&format!("{}/subscription/{BUSINESS}", rest(&parted)), None).await;
    let window_start = super::pump::now_unix_ms() - 1;
    produce(&plain, 30, 0).await;
    produce(&parted, 30, 0).await;
    acknowledge(&plain, 10).await;
    let partitions: Vec<String> = (0..2).map(|i| format!("{parted}-partition-{i}")).collect();
    let mut before = vec![business(&plain).await];
    for partition in &partitions {
        before.push(business(partition).await);
    }
    eprintln!("business before: {before:?}");
    assert_eq!(
        before[0].backlog, 20,
        "the business consumer acknowledged 10 of 30"
    );

    // 0. Refused through the command's body, each before any subscribe: nothing is created, nothing subscribed.
    let opener = Opener::new();
    let never = topic("never-opened");
    put(&rest(&never), None).await;
    let missing = topic("missing");
    let past = format!("{parted}-partition-5");
    let created = topics_here().await;
    let (page, refused) = opener
        .live("w-refused", &never, ReaderSettings::default())
        .await;
    assert_eq!(refused.err().map(|r| r.code), Some("TOPIC_NOT_OPENED"));
    assert!(page.of("opened").is_empty());
    let (_, refused) = opener.search("w-refused", &[&never], 1, 2).await;
    assert_eq!(refused.err().map(|r| r.code), Some("TOPIC_NOT_OPENED"));
    opener.open(&missing, false);
    let (_, refused) = opener
        .live("w-refused", &missing, ReaderSettings::default())
        .await;
    assert_eq!(refused.err().map(|r| r.code), Some("TOPIC_MISSING"));
    // A partition past its parent's count is no partition, though its parent was opened.
    opener.open(&parted, true);
    let (_, refused) = opener
        .live("w-refused", &past, ReaderSettings::default())
        .await;
    assert_eq!(refused.err().map(|r| r.code), Some("TOPIC_MISSING"));
    assert_eq!(
        topics_here().await,
        created,
        "no topic was created by a refusal"
    );
    assert!(subscriptions(&never).await.is_empty(), "never subscribed");
    assert_eq!(
        sessions::open_count(Kind::Live),
        0,
        "every place given back"
    );
    assert_eq!(
        sessions::open_count(Kind::Search),
        0,
        "every place given back"
    );
    opener.open(&plain, false);

    // 1. Live on a plain topic: from now on, masked, and Stop closes the Reader.
    let (page, id) = live(&opener, "w-live", &plain, ReaderSettings::default()).await;
    let open = readers_open(&plain).await;
    eprintln!("while open: {open:?}");
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].1, false, "a Reader's subscription is not durable");
    produce(&plain, 3, 100).await;
    page.until("three messages", |page| page.of("message").len() == 3)
        .await;
    let shown = page.of("message");
    assert!(shown.iter().all(|m| m["topic"] == plain.as_str()));
    assert!(
        !serde_json::to_string(&shown)
            .unwrap()
            .contains("canary-secret"),
        "masked"
    );
    assert_eq!(
        shown[0]["properties"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["key"] == "password")
            .unwrap()["value"],
        "***"
    );
    sessions::close(&id);
    gone_from_registry().await;
    assert!(
        page.of("closing").is_empty(),
        "a page that stopped gets no last word"
    );
    assert!(!page.ended(), "its body was closed by the page itself");
    only_business_left(&plain).await;

    // 2. Live on a partitioned topic, one Reader per partition; a closed window ends it.
    let (page, _) = live(&opener, "w-window", &parted, ReaderSettings::default()).await;
    for partition in &partitions {
        assert_eq!(readers_open(partition).await.len(), 1, "{partition}");
    }
    produce(&parted, 6, 200).await;
    page.until("six messages", |page| page.of("message").len() == 6)
        .await;
    let topics: std::collections::BTreeSet<String> = page
        .of("message")
        .iter()
        .map(|m| m["topic"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(topics.len(), 2, "both partitions: {topics:?}");
    sessions::close_window("w-window");
    gone_from_registry().await;
    assert!(page.of("closing").is_empty());
    for partition in &partitions {
        only_business_left(partition).await;
    }

    // 3. The time limit ends it with its last word, and the Reader goes.
    let (page, _) = live(
        &opener,
        "w-time",
        &plain,
        ReaderSettings {
            max_session_seconds: 2,
            ..ReaderSettings::default()
        },
    )
    .await;
    page.until("ended", Page::ended).await;
    assert_eq!(page.of("closing")[0]["reason"], "DURATION_REACHED");
    only_business_left(&plain).await;

    // 4. Search one plain topic and one partitioned topic for the value, through the command's body (its Admin
    // existence check, its plan, each topic's rate share): found, read in full, nothing left behind.
    let window_end = super::pump::now_unix_ms();
    let mut names = vec![plain.clone()];
    names.extend(partitions.iter().cloned());
    let (page, id) = opener
        .search("w-search", &[&plain, &parted], window_start, window_end)
        .await;
    id.unwrap_or_else(|refusal| panic!("{}: {}", refusal.code, refusal.message));
    page.until("opened", |page| !page.of("opened").is_empty())
        .await;
    assert_eq!(page.of("opened")[0]["operation_id"], "broker.search.open");
    page.until("search_end", |page| !page.of("search_end").is_empty())
        .await;
    page.until("ended", Page::ended).await;
    let end = &page.of("search_end")[0];
    eprintln!("search end: {end}");
    assert_eq!(end["reason"], "SEARCH_COMPLETED");
    // Plain: 30 + 3 written in the window, parted 30 + 6; each batch has one marked message.
    let found = page.of("found");
    assert_eq!(end["found"].as_u64(), Some(found.len() as u64));
    assert_eq!(
        found.len(),
        4,
        "one marked message in each of the four batches written"
    );
    assert!(found
        .iter()
        .all(|f| !f.to_string().contains("canary-secret")));
    assert!(found.iter().any(|f| f["evidence"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["basis"] == "PROPERTY_EXACT" && e["property"] == "orderId")));
    assert!(found.iter().any(|f| f["evidence"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["basis"] == "BODY_CONTAINS")));
    assert!(found.iter().any(|f| f["message"]["topic"]
        .as_str()
        .unwrap()
        .contains("-partition-")));
    let scans = end["partitions"].as_array().unwrap();
    assert_eq!(scans.len(), 3);
    for scan in scans {
        assert_eq!(scan["stop"], "REACHED_END", "{scan}");
    }
    for scan in scans {
        assert_eq!(scan["read_proven"], true, "{scan}");
    }
    assert_eq!(end["finding"], "READ_ALL_SCANNED");
    assert_eq!(end["read"].as_u64(), Some(30 + 3 + 30 + 6));
    assert!(!end.to_string().contains(VALUE), "the value never leaves");
    for name in &names {
        only_business_left(name).await;
    }

    // Nothing above moved the business cursor or its backlog.
    let mut after = vec![business(&plain).await];
    for partition in &partitions {
        after.push(business(partition).await);
    }
    eprintln!("business after: {after:?}");
    // The backlog grew by exactly what was written since; the cursor is byte for byte the same.
    for (was, now) in before.iter().zip(&after) {
        assert_eq!(
            (&was.mark_delete, &was.read_position, &was.deleted),
            (&now.mark_delete, &now.read_position, &now.deleted)
        );
    }
    assert_eq!(after[0].backlog, 20 + 3);
    assert_eq!(
        after[1].backlog.as_u64().unwrap() + after[2].backlog.as_u64().unwrap(),
        before[1].backlog.as_u64().unwrap() + before[2].backlog.as_u64().unwrap() + 6
    );

    // 5. An unload while watching: whatever the client missed while it re-subscribed is said as a gap, never lost silently.
    let (page, id) = live(&opener, "w-unload", &plain, ReaderSettings::default()).await;
    put(&format!("{}/unload", rest(&plain)), None).await;
    produce(&plain, 20, 300).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    produce(&plain, 1, 400).await;
    page.until("the last one", |page| {
        page.of("message").iter().any(|m| {
            m["body"]["text"]
                .as_str()
                .is_some_and(|t| t.contains("\"n\":400"))
        })
    })
    .await;
    let got = page.of("message").len();
    let gaps = page.of("gap");
    eprintln!("after an unload: {got} of 21 messages, gaps {gaps:?}");
    assert!(
        got == 21 || gaps.iter().any(|g| g["reason"] == "RECONNECTED"),
        "{got} of 21 and no gap"
    );
    sessions::close(&id);
    gone_from_registry().await;
    only_business_left(&plain).await;

    // The unload reloaded the topic: the broker's own reload puts the in-memory read position back at the
    // mark-delete position. The stored cursor is the same, and the backlog grew by exactly what was written.
    let reloaded = business(&plain).await;
    assert_eq!(
        (&reloaded.mark_delete, &reloaded.deleted),
        (&before[0].mark_delete, &before[0].deleted)
    );
    assert_eq!(reloaded.backlog, 20 + 3 + 21);

    // Last, as it is for good in this process: quitting ends every session with its last word, and its Readers close.
    let (page, _) = live(&opener, "w-quit", &plain, ReaderSettings::default()).await;
    sessions::close_all();
    page.until("ended", Page::ended).await;
    assert_eq!(page.of("closing")[0]["reason"], "SERVER_CLOSING");
    only_business_left(&plain).await;
    assert_eq!(business(&plain).await.mark_delete, before[0].mark_delete);
}

#[test]
#[ignore = "needs the local Pulsar; creates and deletes public/penguin-day5-s1"]
fn local_pulsar_live_and_search_leave_nothing_behind() {
    // The command bodies in a debug build are deeper than a test thread's stack: their own thread and runtime.
    std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                setup().await;
                let outcome = std::panic::AssertUnwindSafe(Box::pin(steps()))
                    .catch_unwind()
                    .await;
                // Deleted whatever happened above.
                cleanup().await;
                if let Err(panic) = outcome {
                    std::panic::resume_unwind(panic);
                }
            })
        })
        .unwrap()
        .join()
        .unwrap();
}
