//! The sends ledger's commands (`send_ledger`): list and filter the sends made
//! here, read one, and write down a person's decision on one whose result is
//! unknown. None of them reaches a broker or sends anything.

use super::CommandError;
use crate::broker::envelope::BrokerError;
use crate::broker::send_ledger::{
    self, Resolution, SendLedgerPage, SendLedgerQuery, SendLedgerRow,
};

fn ledger_db(now: i64) -> Result<rusqlite::Connection, CommandError> {
    let conn = crate::db::open_product_db_shared()?;
    // A send cut off by a restart reads as UNKNOWN, never as still SENDING.
    super::send::recover_sends_once(&conn, now)?;
    Ok(conn)
}

#[tauri::command]
pub async fn broker_list_sends(query: SendLedgerQuery) -> Result<SendLedgerPage, CommandError> {
    let now = super::now_ms();
    Ok(send_ledger::list(&ledger_db(now)?, &query, now)?)
}

/// `None` for a key the ledger does not hold.
#[tauri::command]
pub async fn broker_get_send(request_id: String) -> Result<Option<SendLedgerRow>, CommandError> {
    let now = super::now_ms();
    Ok(send_ledger::get_row(&ledger_db(now)?, &request_id, now)?)
}

#[tauri::command]
pub async fn broker_resolve_send(
    request_id: String,
    resolution: Resolution,
) -> Result<SendLedgerRow, CommandError> {
    let now = super::now_ms();
    Ok(send_ledger::resolve(
        &ledger_db(now)?,
        &request_id,
        resolution,
        now,
    )?)
}

// --- 讯息去向 (journey.rs): the UI command and the MCP tool both call `send_journey` -------------------------------

use crate::broker::commands::{ViewFrom, ViewRead};
use crate::broker::journey::{self, DeadLetterRecord, Journey, JourneyAsk, SubsRead, VerifyRecord};
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::queue::FollowedMessage;
use crate::broker::topic_session::{SessionOwner, TopicSessionRegistry};

/// `persistent://tenant/namespace/topic` as a topic ref.
fn topic_of(full: &str) -> Option<TopicRef> {
    let (scheme, rest) = full.split_once("://")?;
    let mut parts = rest.splitn(3, '/');
    let (tenant, namespace, topic) = (parts.next()?, parts.next()?, parts.next()?);
    Some(TopicRef { tenant: tenant.into(), namespace: namespace.into(), topic: topic.into(), persistent: scheme == "persistent" })
}

/// A session the call reads in: the page's, or one of its own that ends with the call.
struct CallSession {
    id: String,
    own: bool,
}

impl Drop for CallSession {
    fn drop(&mut self) {
        if self.own {
            TopicSessionRegistry::global().end(&self.id);
        }
    }
}

/// Opens `topic` in the session without the owner's confirmation (an idle topic is never opened here): its layout,
/// and whether it was open before (a topic this call opened is closed again by `close_unless`).
async fn opened(connection_id: &str, session: &str, topic: &TopicRef) -> Result<(bool, bool), &'static str> {
    let full = super::full_topic_name(topic);
    if TopicSessionRegistry::global().opened(session).contains(&full) {
        let row = super::load_row(connection_id).map_err(|_| "connectionUnavailable")?;
        let partitioned = TopicSessionRegistry::global().opened_partitioned(session, &row.id, row.config_version, &full);
        return partitioned.map(|p| (p, true)).ok_or("readFailed");
    }
    let open = super::broker_open_topic(
        connection_id.to_owned(), session.to_owned(), topic.tenant.clone(), topic.namespace.clone(), topic.topic.clone(), topic.persistent, false,
    )
    .await
    .map_err(|_| "readFailed")?;
    match open.data {
        Some(super::OpenTopicResultDto::Opened { partitioned, .. }) => Ok((partitioned, false)),
        Some(super::OpenTopicResultDto::ConfirmRequired { .. }) => Err("topicNotLoaded"),
        Some(super::OpenTopicResultDto::NotFound { .. }) => Err("topicNotFound"),
        None => Err("readFailed"),
    }
}

fn close_unless(was_open: bool, session: &str, topic: &TopicRef) {
    if !was_open {
        TopicSessionRegistry::global().close(session, &super::full_topic_name(topic));
    }
}

/// The topic's own names to read entries from: its partitions (`…-partition-N`), or itself.
async fn physical(admin: &dyn BrokerAdmin, topic: &TopicRef, partitioned: bool) -> Result<Vec<String>, BrokerError> {
    let full = super::full_topic_name(topic);
    if !partitioned {
        return Ok(vec![full]);
    }
    let metadata = admin.get_topic_partition_metadata(topic).await?;
    let count = metadata.get("partitions").and_then(serde_json::Value::as_u64).unwrap_or(0).min(super::MAX_LISTED_PARTITIONS);
    Ok((0..count).map(|i| format!("{full}-partition-{i}")).collect())
}

/// Reads `topics` (physical names) newest first through `examinemessage`, one GET per entry, at most `cap`.
async fn scan(
    admin: &dyn BrokerAdmin,
    rules: &[crate::broker::connection_extras::MaskRule],
    topics: &[String],
    cap: u32,
    budget: Option<std::time::Duration>,
    wants: impl Fn(&super::EntryAnswer) -> bool,
) -> journey::Scan {
    let deadline = budget.map(|b| tokio::time::Instant::now() + b);
    journey::scan_entries_until(topics, cap, deadline, |name, at| async move {
        let topic = topic_of(&name).ok_or_else(|| BrokerError {
            code: crate::broker::envelope::BrokerErrorCode::MalformedResponse,
            message: "not a topic name".into(),
            retryable: false,
        })?;
        let answer = super::view_with(admin, &topic, false, &ViewRead::Examine { from: ViewFrom::Latest, position: at }, rules, false).await?;
        match answer.result {
            "ENTRY" => Ok(answer.entry),
            "NOT_FOUND" => Ok(None),
            _ => Err(BrokerError {
                code: crate::broker::envelope::BrokerErrorCode::NotSupportedHere,
                message: answer.reason.unwrap_or("the broker does not allow this read here").into(),
                retryable: false,
            }),
        }
    }, wants)
    .await
}

/// 讯息去向 of one send: the ledger's steps, then (for a persistent topic) Pulsar's cursors for its message, and, when
/// asked, a 核对 of an UNKNOWN and a look in the dead-letter topics. Reads only; writes only what it read.
pub async fn send_journey(ask: JourneyAsk) -> Result<Journey, CommandError> {
    let started = std::time::Instant::now();
    let now = super::now_ms();
    let (row, mut extras) = {
        let conn = ledger_db(now)?;
        let row = send_ledger::get_row(&conn, &ask.request_id, now)?;
        (row, send_ledger::get(&conn, &ask.request_id)?)
    };
    let Some(row) = row else {
        return Err(BrokerError { code: crate::broker::envelope::BrokerErrorCode::NotFound, message: "this send is not in the ledger".into(), retryable: false }.into());
    };
    let mut subs = SubsRead::NoMessage;
    let mut dead_letter_topics = Vec::new();
    let mut scope = journey::DeadLetterScope::default();
    let reads = matches!(row.state.as_str(), "ACKED" | "UNKNOWN");
    if let (true, Some(topic)) = (reads, topic_of(&row.topic).filter(|t| t.persistent)) {
        match super::admin_for_connection(&row.connection_id) {
            Err(_) => subs = SubsRead::NotRead("connectionUnavailable"),
            Ok((connection, admin)) => {
                let session = match ask.session_id.clone() {
                    Some(id) => CallSession { id, own: false },
                    None => CallSession { id: super::begin_topic_session_for(row.connection_id.clone(), SessionOwner::Call).await?, own: true },
                };
                let rules = {
                    let conn = crate::db::open_product_db_shared()?;
                    crate::broker::connection_extras::get(&conn, &connection.id)?.mask_rules
                };
                let source = opened(&row.connection_id, &session.id, &topic).await;
                if ask.verify && row.state == "UNKNOWN" {
                    extras.verified = Some(match source {
                        Ok((partitioned, _)) => {
                            let producer = row.producer_name.clone().unwrap_or_default();
                            let names = physical(&admin, &topic, partitioned).await?;
                            let found = scan(&admin, &rules, &names, journey::MAX_VERIFY_READS, Some(journey::VERIFY_BUDGET), |e| e.producer_name.as_deref() == Some(producer.as_str())).await;
                            let (message_id, partition) = found.first.clone().map_or((None, None), |(name, id)| {
                                (id, crate::broker::queue::partition_index(&name).map(i64::from))
                            });
                            VerifyRecord { found: found.matched > 0, message_id, partition, read: found.read, complete: found.complete, at: super::now_ms() }
                        }
                        // Nothing could be read: no record that says it was looked for.
                        Err(_) => VerifyRecord { found: false, message_id: None, partition: None, read: 0, complete: false, at: super::now_ms() },
                    });
                    let conn = ledger_db(now)?;
                    send_ledger::put_verified(&conn, &row.request_id, extras.verified.as_ref().expect("just set"))?;
                }
                if let Some((message_id, partition)) = journey::message_of(&row, extras.verified.as_ref()) {
                    subs = match source {
                        Err(why) => SubsRead::NotRead(why),
                        Ok(_) => {
                            let followed = FollowedMessage { message_id: message_id.clone(), partition: partition.and_then(|p| u32::try_from(p).ok()) };
                            let read = super::queue_snapshot_in_session(&row.connection_id, &session.id, topic.clone(), None, true, std::slice::from_ref(&followed)).await?;
                            match read.data.and_then(|dto| dto.progress.into_iter().next()) {
                                Some(progress) => SubsRead::Read { subscriptions: progress.subscriptions, reason: progress.reason, at: super::now_ms() },
                                None => SubsRead::NotRead("readFailed"),
                            }
                        }
                    };
                    let admin_ref: &dyn BrokerAdmin = &admin;
                    let tenant = topic.tenant.clone();
                    // The tenant's other namespaces are listed only when 查失败区 asks (not on every read of the page).
                    (dead_letter_topics, scope) = journey::find_dead_letter_topics(
                        &row.topic,
                        &topic.tenant,
                        &topic.namespace,
                        ask.find_in_dead_letter,
                        || admin_ref.list_namespaces(&tenant),
                        |ns| {
                            let tenant = topic.tenant.clone();
                            async move { super::list_topic_names(admin_ref, &tenant, &ns, false).await.map(|l| l.names.into_iter().map(|n| n.full_name).collect()) }
                        },
                    )
                    .await;
                    if ask.find_in_dead_letter {
                        let at = crate::broker::queue::parse_message_id(&message_id).map(|(p, own)| ((p.ledger_id, p.entry_id), followed_partition(partition, own)));
                        let record = look_in_dead_letter(&row.connection_id, &session.id, &admin, &rules, &dead_letter_topics, at).await;
                        let conn = ledger_db(now)?;
                        send_ledger::put_dead_letter(&conn, &row.request_id, &record)?;
                        extras.dead_letter = Some(record);
                    }
                }
                if let Ok((_, was_open)) = source {
                    close_unless(was_open, &session.id, &topic);
                }
            }
        }
    }
    let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(journey::journey(row, &subs, extras.dead_letter.as_ref(), dead_letter_topics, scope, extras.verified.as_ref(), now, elapsed))
}

fn followed_partition(recorded: Option<i64>, own: Option<u32>) -> Option<u32> {
    recorded.and_then(|p| u32::try_from(p).ok()).or(own)
}

/// Looks for the message at `at` in each dead-letter topic already loaded (or opened by the owner) in the session.
async fn look_in_dead_letter(
    connection_id: &str,
    session: &str,
    admin: &dyn BrokerAdmin,
    rules: &[crate::broker::connection_extras::MaskRule],
    topics: &[String],
    at: Option<((i64, i64), Option<u32>)>,
) -> DeadLetterRecord {
    let now = super::now_ms();
    let mut record = DeadLetterRecord { topics: topics.to_vec(), read: 0, complete: true, matched: 0, at: now, error: None };
    let Some((want, partition)) = at else {
        record.complete = false;
        record.error = Some("badMessageId".into());
        return record;
    };
    let mut names = Vec::new();
    let mut opened_here = Vec::new();
    for full in topics {
        let Some(topic) = topic_of(full) else { continue };
        match opened(connection_id, session, &topic).await {
            Ok((partitioned, was_open)) => {
                match physical(admin, &topic, partitioned).await {
                    Ok(list) => names.extend(list),
                    Err(error) => record.error = Some(error.message),
                }
                opened_here.push((was_open, topic));
            }
            Err(why) => {
                record.complete = false;
                record.error.get_or_insert_with(|| if why == "topicNotLoaded" { "deadLetterNotLoaded".into() } else { why.into() });
            }
        }
    }
    if !names.is_empty() {
        let found = scan(admin, rules, &names, journey::MAX_DEAD_LETTER_READS, None, |e| journey::origin_matches(e, want, partition)).await;
        record.read = found.read;
        record.matched = found.matched;
        record.complete = record.complete && found.complete;
        if found.error.is_some() {
            record.error = found.error;
        } else if record.matched > 0 || record.complete {
            // What was read answers it: a topic that could not be opened does not undo a copy found.
            record.error = None;
        }
    }
    for (was_open, topic) in opened_here {
        close_unless(was_open, session, &topic);
    }
    record
}

#[tauri::command]
pub async fn broker_send_journey(ask: JourneyAsk) -> Result<Journey, CommandError> {
    send_journey(ask).await
}
