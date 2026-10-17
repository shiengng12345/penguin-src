//! The single Admin write: create topic (spec §6.2; §7 supersedes B-07 for
//! create only; Invariant 7). Kept out of `admin_rest.rs` so that file keeps
//! its "no write call" source-scan guarantee. One request, never retried; a
//! redirect is refused exactly like a read's.

use super::admin_rest::PulsarAdminRest;
use crate::broker::envelope::{map_http_error, map_reqwest_error, BrokerError, BrokerErrorCode};
use crate::broker::observe::AdminRequest;
use crate::broker::ports::{BrokerTopicCreator, CreateTopicOutcome, TopicRef, UnconfirmedCreate};
use crate::broker::security::{redact, WritePermit};

const WRITE_RESPONSE_LIMIT_BYTES: usize = 64 * 1024;

/// The only action a create-topic `WritePermit` may carry.
pub(crate) const CREATE_TOPIC_ACTION: &str = "broker.topic.create";

fn reason_from(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(redact))
}

#[async_trait::async_trait]
impl BrokerTopicCreator for PulsarAdminRest {
    async fn create_topic(
        &self,
        permit: &WritePermit,
        topic: &TopicRef,
        partitions: u32,
    ) -> Result<CreateTopicOutcome, BrokerError> {
        // The permit is bound to its action in every build (Ruling B14): a
        // permit minted for another write is refused before anything is sent.
        if permit.action() != CREATE_TOPIC_ACTION {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "This write was not authorized for topic creation.".to_string(),
                retryable: false,
            });
        }
        let request = if partitions == 0 {
            AdminRequest::create_non_partitioned_topic(topic)?
        } else {
            AdminRequest::create_partitioned_topic(topic)?
        };
        let (client, base, token, guard) = self.write_parts();
        let path = request.path_and_query();
        let url = format!("{base}{path}");
        guard.check(&url)?;
        let _slot = self.acquire_admin_permit().await?;
        let mut put = client.put(&url);
        if let Some(token) = token {
            put = put.bearer_auth(token);
        }
        if partitions > 0 {
            put = put
                .header("Content-Type", "application/json")
                .body(partitions.to_string());
        }
        // Ruling B20: never connected → nothing sent, a definite error.
        // Connected but no status back (timeout, reset, EOF) → the broker may
        // have acted on it: unconfirmed, never an error.
        let mut response = match put.send().await {
            Ok(response) => response,
            Err(error) if error.is_connect() => return Err(map_reqwest_error(&error)),
            Err(_) => {
                return Ok(CreateTopicOutcome::Unconfirmed {
                    cause: UnconfirmedCreate::NoStatus,
                })
            }
        };
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: format!(
                    "endpoint refused: server responded with redirect status ({status}) for {path}; this module does not follow redirects because the endpoint guard cannot validate a target it never sees"
                ),
                retryable: false,
            });
        }
        // The status decides (Rulings B14, G1): any 2xx is the broker's
        // acceptance, even with a lost body. Only refusals carry a `reason`.
        if (200..300).contains(&status) {
            return Ok(CreateTopicOutcome::Created);
        }
        // A 5xx (broker or proxy) does not say the topic was not created.
        if status >= 500 {
            return Ok(CreateTopicOutcome::Unconfirmed {
                cause: UnconfirmedCreate::ServerError { status },
            });
        }
        // A 4xx is a definite refusal; a cut-off body keeps the status's meaning.
        let mut body = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            if body.len() + chunk.len() > WRITE_RESPONSE_LIMIT_BYTES {
                break;
            }
            body.extend_from_slice(&chunk);
        }
        let reason = reason_from(&body);
        match status {
            409 => Ok(CreateTopicOutcome::AlreadyExists {
                reason: reason.unwrap_or_else(|| "This topic already exists".to_string()),
            }),
            412 => Ok(CreateTopicOutcome::InvalidName {
                reason: reason.unwrap_or_else(|| "The broker rejected this topic name".to_string()),
            }),
            _ => Err(map_http_error(status, reason.as_deref(), &path)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use crate::broker::ports::UnconfirmedCreate;
    use crate::broker::security::WriteGuard;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn serve(
        status_line: &str,
        extra_headers: &str,
        body: &str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        serve_raw(format!(
            "HTTP/1.1 {status_line}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ))
        .await
    }

    /// Writes `response` verbatim after reading the request, then closes.
    async fn serve_raw(response: String) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let read = stream.read(&mut chunk).await.expect("read");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&request);
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if request.len() >= head_end + 4 + length {
                        break;
                    }
                }
            }
            let _ = stream.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&request).into_owned()
        });
        (url, task)
    }

    fn topic(name: &str, persistent: bool) -> TopicRef {
        TopicRef {
            tenant: "public".into(),
            namespace: "p1".into(),
            topic: name.into(),
            persistent,
        }
    }

    fn permit() -> WritePermit {
        WriteGuard::new(false)
            .authorize("broker.topic.create")
            .expect("writable")
    }

    #[tokio::test]
    async fn a_plain_create_is_one_put_with_no_body() {
        let (url, task) = serve("204 No Content", "", "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let outcome = adapter
            .create_topic(&permit(), &topic("orders", true), 0)
            .await
            .unwrap();
        assert_eq!(outcome, CreateTopicOutcome::Created);
        let request = task.await.unwrap();
        assert!(
            request.starts_with("PUT /admin/v2/persistent/public/p1/orders HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request.ends_with("\r\n\r\n"),
            "a plain create carries no body: {request:?}"
        );
    }

    /// Ruling G1 (I2): any 2xx is the broker's acceptance, never "not created".
    #[tokio::test]
    async fn every_success_status_is_created() {
        for status in [
            "201 Created",
            "202 Accepted",
            "203 Non-Authoritative Information",
        ] {
            let (url, task) = serve(status, "", "").await;
            let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
            let outcome = adapter
                .create_topic(&permit(), &topic("orders", true), 0)
                .await;
            assert_eq!(outcome.unwrap(), CreateTopicOutcome::Created, "{status}");
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_partitioned_create_puts_the_partition_count_as_json() {
        let (url, task) = serve("204 No Content", "", "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        adapter
            .create_topic(&permit(), &topic("events", false), 4)
            .await
            .unwrap();
        let request = task.await.unwrap();
        assert!(
            request.starts_with(
                "PUT /admin/v2/non-persistent/public/p1/events/partitions HTTP/1.1\r\n"
            ),
            "{request}"
        );
        assert!(request
            .to_ascii_lowercase()
            .contains("content-type: application/json"));
        assert!(request.ends_with("\r\n\r\n4"), "{request:?}");
    }

    #[tokio::test]
    async fn conflict_and_precondition_statuses_map_to_named_outcomes() {
        let (url, task) = serve(
            "409 Conflict",
            "",
            r#"{"reason":"This topic already exists"}"#,
        )
        .await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        assert_eq!(
            adapter
                .create_topic(&permit(), &topic("orders", true), 0)
                .await
                .unwrap(),
            CreateTopicOutcome::AlreadyExists {
                reason: "This topic already exists".into()
            }
        );
        task.await.unwrap();
        let (url, task) = serve(
            "412 Precondition Failed",
            "",
            r#"{"reason":"Invalid topic name"}"#,
        )
        .await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        assert_eq!(
            adapter
                .create_topic(&permit(), &topic("x-partition-1", true), 0)
                .await
                .unwrap(),
            CreateTopicOutcome::InvalidName {
                reason: "Invalid topic name".into()
            }
        );
        task.await.unwrap();
    }

    /// A 4xx is a definite refusal and keeps its HTTP classification.
    #[tokio::test]
    async fn client_error_statuses_keep_their_http_classification() {
        for (status, code) in [
            ("403 Forbidden", BrokerErrorCode::Forbidden),
            ("401 Unauthorized", BrokerErrorCode::AuthenticationFailed),
            ("400 Bad Request", BrokerErrorCode::SourceUnavailable),
        ] {
            let (url, task) = serve(status, "", r#"{"reason":"no"}"#).await;
            let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
            let error = adapter
                .create_topic(&permit(), &topic("orders", true), 0)
                .await
                .unwrap_err();
            assert_eq!(error.code, code, "{status}");
            task.await.unwrap();
        }
    }

    /// Ruling B20: only "never connected" is a definite transport failure; a
    /// 5xx or a request that went out with no status back is unconfirmed.
    #[tokio::test]
    async fn a_5xx_or_a_missing_status_is_unconfirmed_and_a_refused_connection_is_not() {
        for (status, code) in [
            ("500 Internal Server Error", 500),
            ("504 Gateway Timeout", 504),
        ] {
            let (url, task) = serve(status, "", r#"{"reason":"later"}"#).await;
            let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
            let outcome = adapter
                .create_topic(&permit(), &topic("orders", true), 0)
                .await;
            let cause = UnconfirmedCreate::ServerError { status: code };
            assert_eq!(outcome.unwrap(), CreateTopicOutcome::Unconfirmed { cause });
            task.await.unwrap();
        }
        let (url, task) = serve_raw(String::new()).await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let outcome = adapter
            .create_topic(&permit(), &topic("orders", true), 0)
            .await;
        let cause = UnconfirmedCreate::NoStatus;
        assert_eq!(outcome.unwrap(), CreateTopicOutcome::Unconfirmed { cause });
        assert!(
            task.await.unwrap().starts_with("PUT "),
            "the request was sent"
        );
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let error = adapter
            .create_topic(&permit(), &topic("orders", true), 0)
            .await
            .unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::SourceUnavailable);
    }

    #[tokio::test]
    async fn a_redirect_on_create_is_refused_not_followed() {
        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!(
            "Location: http://{}/admin/v2/persistent/public/p1/orders\r\n",
            destination.local_addr().unwrap()
        );
        let (url, task) = serve("307 Temporary Redirect", &location, "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let error = adapter
            .create_topic(&permit(), &topic("orders", true), 0)
            .await
            .unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
        task.await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(150), destination.accept())
                .await
                .is_err()
        );
    }

    /// Ruling B14 M1: in every build a permit for another write is refused
    /// and nothing is sent.
    #[tokio::test]
    async fn a_permit_for_another_action_is_refused_without_connecting() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let other = WriteGuard::new(false)
            .authorize("broker.message.send")
            .expect("writable");
        let error = adapter
            .create_topic(&other, &topic("orders", true), 0)
            .await
            .unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
        assert!(!error.retryable);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(150), listener.accept())
                .await
                .is_err(),
            "no request may be sent"
        );
    }

    /// Ruling B14 M2: a 2xx whose body then fails to arrive is still created.
    #[tokio::test]
    async fn a_success_status_with_a_dropped_body_is_still_created() {
        let (url, task) = serve_raw(
            "HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"par".to_string(),
        )
        .await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let outcome = adapter
            .create_topic(&permit(), &topic("orders", true), 0)
            .await
            .expect("a 2xx is a creation even when the body is cut off");
        assert_eq!(outcome, CreateTopicOutcome::Created);
        task.await.unwrap();
    }
}
