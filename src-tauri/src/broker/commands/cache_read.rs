//! The one read-through-cache policy shared by topic, tenant, and namespace
//! listing (Task 4 fix round 1). `topic::list_topics_through_cache` and
//! `topology::list_tenants_through_cache` / `list_namespaces_through_cache`
//! used to each carry their own ~70-line copy of this exact policy — read
//! snapshot, assess freshness, reduce the four `Freshness` arms to
//! `(payload, freshness_ms, warnings)`, one shared corrupt-recovery body,
//! `Absent` fetches, fall back to `existing` on a broker error — differing
//! only in how the payload parses, how the fetch happens, how the success
//! envelope is built, and the wording of two warnings. That is the same
//! duplication defect fix round 3 removed inside one function (the
//! triplicated per-`Freshness`-arm recovery body), one level up: two copies
//! in two files instead of three copies in one. This module holds the
//! policy once, generic over:
//!
//! - `Snapshot`: what gets stored as JSON — `TopicListSnapshot` for topics,
//!   `Vec<String>` for tenants/namespaces.
//! - `Out`: what the caller gets back — a folded/paginated topic page for
//!   topics, essentially a clone for topology (topology's callers do their
//!   own tenant/namespace DTO mapping afterward, outside this policy, since
//!   `render` has no side channel to add the extra warnings a malformed
//!   `"tenant/namespace"` split needs — see `topology::list_namespaces_through_cache`).

use crate::broker::cache::{self, CacheScope, Freshness};
use crate::broker::envelope::{BrokerError, BrokerSource, ResultEnvelope};
use crate::broker::store::{self, ConnectionRow};
use rusqlite::Connection;

use super::now_ms;

/// Takes `conn: Connection` by value and never accepts or holds a
/// `&Connection` across an `.await`. `rusqlite::Connection` is `Send` but
/// not `Sync`; an *owned* `Connection` crossing an `.await` is fine (`Send`
/// never requires `Sync`), which is why it's safe for `conn` to sit alive,
/// untouched, across `fetch.await` below. But an async fn PARAMETER typed
/// `&Connection` gets baked into that function's own generator state for as
/// long as the parameter is live, and if that span crosses one of its own
/// internal `.await`s, the whole embedded future becomes `!Send` — which
/// then poisons every ancestor that `.await`s it, all the way up to the
/// `#[tauri::command]`. So `fetch` carries no `Connection` at all, and every
/// `store::` call here is a short-lived, synchronous `&conn` borrow that
/// starts and ends within one statement, never straddling an `.await`.
/// `render` is synchronous for the same reason.
///
/// `refresh` means "don't serve me the cache, go ask the broker" — it does
/// NOT mean "destroy what I have". The cached row is left in the database;
/// only the freshness assessment is forced to `Absent` so the fetch below
/// actually runs. `store::put_snapshot` is a genuine upsert, so a successful
/// refetch already overwrites the row on its own — deleting it first would
/// only convert a recoverable broker failure into permanent data loss, and
/// would make a second consecutive failed refresh return a hard error
/// instead of the same fallback the first one got.
pub(super) async fn read_through_cache<Snapshot, Out, Fetch, Render>(
    conn: Connection,
    row: &ConnectionRow,
    scope: CacheScope,
    scope_key: &str,
    refresh: bool,
    fetch: Fetch,
    render: Render,
) -> Result<ResultEnvelope<Out>, String>
where
    Snapshot: serde::Serialize + serde::de::DeserializeOwned,
    Fetch: std::future::Future<Output = Result<Snapshot, BrokerError>> + Send,
    Render: Fn(&Snapshot) -> Out + Send,
{
    if !revision_is_current(&conn, row)? {
        return Ok(obsolete_response());
    }
    let existing = store::get_snapshot(&conn, &row.id, scope.scope_name(), scope_key)
        .map_err(|e| e.message)?;
    if !refresh {
        if let Some((payload, observed_at)) = &existing {
            match parse_snapshot::<Snapshot>(payload) {
                Ok(snapshot) => {
                    return Ok(cache_envelope(
                        render(&snapshot),
                        scope,
                        *observed_at,
                        scope_key,
                        Vec::new(),
                    )?)
                }
                Err(parse_error) => {
                    let _ = store::delete_snapshot(&conn, &row.id, scope.scope_name(), scope_key);
                    return match fetch.await {
                        Ok(snapshot) => build_recovered_envelope(
                            &conn,
                            row,
                            scope,
                            scope_key,
                            snapshot,
                            &render,
                            &parse_error,
                        ),
                        Err(err) => Ok(ResultEnvelope::failed(err, BrokerSource::AdminRest)),
                    };
                }
            }
        }
    }
    match fetch.await {
        Ok(snapshot) => cache_and_build_envelope(&conn, row, scope, scope_key, snapshot, &render),
        Err(err) => {
            // A late failed refresh cannot resurrect a snapshot from a saved revision.
            if !revision_is_current(&conn, row)? {
                return Ok(obsolete_response());
            }
            match existing {
                Some((payload, observed_at)) => match parse_snapshot::<Snapshot>(&payload) {
                    Ok(snapshot) => cache_envelope(
                        render(&snapshot),
                        scope,
                        observed_at,
                        scope_key,
                        vec![err.message],
                    ),
                    Err(_) => {
                        let _ =
                            store::delete_snapshot(&conn, &row.id, scope.scope_name(), scope_key);
                        Ok(ResultEnvelope::failed(err, BrokerSource::AdminRest))
                    }
                },
                None => Ok(ResultEnvelope::failed(err, BrokerSource::AdminRest)),
            }
        }
    }
}

fn revision_is_current(conn: &Connection, row: &ConnectionRow) -> Result<bool, String> {
    Ok(store::get_connection(conn, &row.id)
        .map_err(|e| e.message)?
        .is_some_and(|current| {
            current.config_version == row.config_version
                && cache::environment_fingerprint(&current) == cache::environment_fingerprint(row)
        }))
}

fn obsolete_response<Out>() -> ResultEnvelope<Out> {
    ResultEnvelope::failed(BrokerError {
        code: crate::broker::envelope::BrokerErrorCode::Conflict,
        message: "The saved connection changed during this topology request; refresh the current revision.".into(),
        retryable: false,
    }, BrokerSource::AdminRest)
}

/// Parses one cached JSON payload into `Snapshot` — the pure, synchronous
/// part of serving a cached response. Returns the deserialize error message
/// on a corrupt payload so the caller can decide how to recover, rather than
/// surfacing it as a hard failure.
fn parse_snapshot<Snapshot: serde::de::DeserializeOwned>(
    payload: &str,
) -> Result<Snapshot, String> {
    serde_json::from_str(payload).map_err(|e| e.to_string())
}

fn cache_envelope<Out>(
    data: Out,
    scope: CacheScope,
    observed_at: i64,
    identity: &str,
    mut warnings: Vec<String>,
) -> Result<ResultEnvelope<Out>, String> {
    let mut envelope = ResultEnvelope::ok(data, BrokerSource::Cache);
    envelope.observed_at = chrono::DateTime::from_timestamp_millis(observed_at)
        .ok_or_else(|| "cached observation timestamp is outside RFC3339 range".to_string())?
        .to_rfc3339();
    let (freshness, age_ms) = match cache::assess(scope, Some(observed_at), now_ms()) {
        Freshness::Fresh { age_ms } => ("fresh", Some(age_ms)),
        Freshness::Stale { age_ms } => {
            warnings.push(format!("Cached {} list is {age_ms} ms old, past its freshness window; showing the last known list.", scope.subject()));
            ("stale", Some(age_ms))
        }
        Freshness::Skewed { ahead_ms } => {
            warnings.push(format!("Cached {} list is stamped {ahead_ms} ms ahead of this machine's clock; its age cannot be measured. Check the clocks.", scope.subject()));
            ("skewed", None)
        }
        Freshness::Absent => unreachable!("cached envelope has an observation"),
    };
    // Legacy zero remains for wire compatibility; typed provenance never treats it as fresh.
    envelope.freshness_ms = age_ms.unwrap_or(0);
    envelope.cache_observation = Some(crate::broker::envelope::CacheObservation {
        served_at: chrono::Utc::now().to_rfc3339(),
        freshness: freshness.into(),
        age_ms,
        identity: identity.into(),
    });
    envelope.warnings = warnings;
    Ok(envelope)
}

/// Writes a freshly-fetched snapshot to the cache as JSON and returns the
/// rendered `BrokerSource::AdminRest` envelope. Purely synchronous — never
/// `.await`s — so taking `&Connection` here carries none of the `!Send`
/// risk described on `read_through_cache`'s doc comment.
fn cache_and_build_envelope<Snapshot, Out>(
    conn: &Connection,
    row: &ConnectionRow,
    scope: CacheScope,
    scope_key: &str,
    snapshot: Snapshot,
    render: &impl Fn(&Snapshot) -> Out,
) -> Result<ResultEnvelope<Out>, String>
where
    Snapshot: serde::Serialize,
{
    let json = serde_json::to_string(&snapshot).map_err(|e| e.to_string())?;
    let observed_at = now_ms();
    if !store::put_snapshot_if_current(conn, row, scope.scope_name(), scope_key, &json, observed_at)
        .map_err(|e| e.message)?
    {
        return Ok(obsolete_response());
    }
    let mut envelope = ResultEnvelope::ok(render(&snapshot), BrokerSource::AdminRest);
    envelope.observed_at = chrono::DateTime::from_timestamp_millis(observed_at)
        .ok_or_else(|| "observation timestamp is outside RFC3339 range".to_string())?
        .to_rfc3339();
    Ok(envelope)
}

/// Same as `cache_and_build_envelope`, plus a warning naming the corrupt
/// entry that was just discarded to make room for this fresh read — used by
/// the `Fresh`/`Stale`/`Skewed` corrupt-cache-recovery path above.
fn build_recovered_envelope<Snapshot, Out>(
    conn: &Connection,
    row: &ConnectionRow,
    scope: CacheScope,
    scope_key: &str,
    snapshot: Snapshot,
    render: &impl Fn(&Snapshot) -> Out,
    parse_error: &str,
) -> Result<ResultEnvelope<Out>, String>
where
    Snapshot: serde::Serialize,
{
    let mut envelope = cache_and_build_envelope(conn, row, scope, scope_key, snapshot, render)?;
    if envelope.data.is_some() {
        envelope.warnings.push(format!(
        "The cached {} list entry was unreadable ({parse_error}) and was discarded; showing a fresh read from the broker.",
        scope.subject()
    ));
    }
    Ok(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;

    fn row() -> ConnectionRow {
        ConnectionRow {
            id: "cache-test".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "Fixture".into(),
            color: "blue".into(),
            admin_url: "http://fixture.invalid".into(),
            broker_url: "pulsar://fixture.invalid:6650".into(),
            auth_type: "jwt".into(),
            secret_handle_id: Some("conn:cache-test".into()),
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 1000,
            last_status: "unknown".into(),
            last_checked_at: None,
            broker_version: None,
            capabilities_json: None,
            created_at: 1,
            updated_at: 1,
        }
    }
    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        store::upsert_connection(&conn, &row()).unwrap();
        conn
    }
    fn failure() -> BrokerError {
        BrokerError {
            code: BrokerErrorCode::SourceUnavailable,
            message: "fixture refresh failed".into(),
            retryable: true,
        }
    }
    fn stamp(conn: &Connection, key: &str, timestamp: i64) {
        store::put_snapshot(conn, "cache-test", "tenants", key, r#"["original"]"#).unwrap();
        conn.execute(
            "UPDATE broker_topology_snapshots SET observed_at=?1",
            [timestamp],
        )
        .unwrap();
    }
    #[tokio::test]
    async fn cached_original_observation_survives_fresh_stale_and_failed_refresh() {
        for (offset, refresh) in [
            (1000, false),
            (400_000, false),
            (400_000, true),
            (1000, true),
        ] {
            let conn = db();
            let row = row();
            let key = cache::tenant_scope_key(&row);
            let original = now_ms() - offset;
            stamp(&conn, &key, original);
            let envelope = read_through_cache::<Vec<String>, _, _, _>(
                conn,
                &row,
                CacheScope::Tenants,
                &key,
                refresh,
                async { Err(failure()) },
                Clone::clone,
            )
            .await
            .unwrap();
            assert_eq!(
                envelope.data.as_ref().unwrap(),
                &vec!["original".to_string()]
            );
            assert_eq!(
                chrono::DateTime::parse_from_rfc3339(&envelope.observed_at)
                    .unwrap()
                    .timestamp_millis(),
                original
            );
            let wire = serde_json::to_value(&envelope).unwrap();
            assert_eq!(wire["cacheObservation"]["identity"], key);
            assert_eq!(
                wire["cacheObservation"]["freshness"],
                if offset > 300_000 { "stale" } else { "fresh" }
            );
            assert!(wire["cacheObservation"]["ageMs"].as_u64().unwrap() >= offset as u64);
            if refresh {
                assert!(envelope
                    .warnings
                    .iter()
                    .any(|w| w.contains("fixture refresh failed")));
            }
        }
    }
    #[tokio::test]
    async fn future_snapshot_is_skewed_including_failed_refresh() {
        for refresh in [false, true] {
            let conn = db();
            let row = row();
            let key = cache::tenant_scope_key(&row);
            let original = now_ms() + 60_000;
            stamp(&conn, &key, original);
            let envelope = read_through_cache::<Vec<String>, _, _, _>(
                conn,
                &row,
                CacheScope::Tenants,
                &key,
                refresh,
                async { Err(failure()) },
                Clone::clone,
            )
            .await
            .unwrap();
            let wire = serde_json::to_value(&envelope).unwrap();
            assert_eq!(wire["cacheObservation"]["freshness"], "skewed");
            assert!(wire["cacheObservation"]["ageMs"].is_null());
            assert_eq!(
                chrono::DateTime::parse_from_rfc3339(&envelope.observed_at)
                    .unwrap()
                    .timestamp_millis(),
                original
            );
            assert!(envelope.warnings.iter().any(|w| w.contains("clock")));
        }
    }
    #[tokio::test]
    async fn same_handle_rotation_and_display_save_miss_old_snapshot() {
        for display_only in [false, true] {
            let conn = db();
            let old = row();
            let old_key = cache::tenant_scope_key(&old);
            stamp(&conn, &old_key, now_ms());
            let mut current = old.clone();
            current.config_version += 1;
            if display_only {
                current.name = "renamed".into();
            }
            store::upsert_connection(&conn, &current).unwrap();
            let key = cache::tenant_scope_key(&current);
            assert_eq!(
                cache::environment_fingerprint(&old),
                cache::environment_fingerprint(&current)
            );
            assert_ne!(old_key, key);
            assert!(store::get_snapshot(&conn, &current.id, "tenants", &key)
                .unwrap()
                .is_none());
            let envelope = read_through_cache::<Vec<String>, _, _, _>(
                conn,
                &current,
                CacheScope::Tenants,
                &key,
                false,
                async { Ok(vec!["new revision".into()]) },
                Clone::clone,
            )
            .await
            .unwrap();
            assert_eq!(envelope.data.unwrap(), vec!["new revision".to_string()]);
            assert_eq!(envelope.source, BrokerSource::AdminRest);
        }
    }
    #[tokio::test]
    async fn old_async_completion_does_not_rewrite_cache_after_revision_save() {
        let path = std::env::temp_dir().join(format!(
            "penguin-cache-revision-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let conn = Connection::open(&path).unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let old = row();
        store::upsert_connection(&conn, &old).unwrap();
        let key = cache::tenant_scope_key(&old);
        let fetch = async {
            let writer = Connection::open(&path).unwrap();
            let mut current = old.clone();
            current.config_version += 1;
            store::upsert_connection(&writer, &current).unwrap();
            Ok(vec!["obsolete".to_string()])
        };
        let envelope = read_through_cache::<Vec<String>, _, _, _>(
            conn,
            &old,
            CacheScope::Tenants,
            &key,
            false,
            fetch,
            Clone::clone,
        )
        .await
        .unwrap();
        let check = Connection::open(&path).unwrap();
        assert!(store::get_snapshot(&check, &old.id, "tenants", &key)
            .unwrap()
            .is_none());
        assert!(envelope.data.is_none());
        assert_eq!(
            store::get_connection(&check, &old.id)
                .unwrap()
                .unwrap()
                .config_version,
            2
        );
        drop(check);
        std::fs::remove_file(path).unwrap();
    }
    #[tokio::test]
    async fn saved_revision_rejects_old_cached_read_and_failed_refresh_fallback() {
        for during_fetch in [false, true] {
            let path = std::env::temp_dir().join(format!(
                "penguin-cache-late-fallback-{}.sqlite",
                uuid::Uuid::new_v4()
            ));
            let conn = Connection::open(&path).unwrap();
            crate::db::apply_schema(&conn).unwrap();
            let old = row();
            store::upsert_connection(&conn, &old).unwrap();
            let key = cache::tenant_scope_key(&old);
            let timestamp = now_ms() - 400_000;
            stamp(&conn, &key, timestamp);
            let mut current = old.clone();
            current.config_version = 2;
            if !during_fetch {
                store::upsert_connection(&conn, &current).unwrap();
            }
            let fetch = async {
                assert!(
                    during_fetch,
                    "old cached read must be rejected without starting a fetch"
                );
                let writer = Connection::open(&path).unwrap();
                store::upsert_connection(&writer, &current).unwrap();
                Err(failure())
            };
            let envelope = read_through_cache::<Vec<String>, _, _, _>(
                conn,
                &old,
                CacheScope::Tenants,
                &key,
                during_fetch,
                fetch,
                Clone::clone,
            )
            .await
            .unwrap();
            assert!(envelope.data.is_none());
            assert_eq!(envelope.error.unwrap().code, BrokerErrorCode::Conflict);
            let check = Connection::open(&path).unwrap();
            assert_eq!(
                store::get_snapshot(&check, &old.id, "tenants", &key)
                    .unwrap()
                    .unwrap(),
                (r#"["original"]"#.into(), timestamp)
            );
            assert!(store::get_snapshot(
                &check,
                &current.id,
                "tenants",
                &cache::tenant_scope_key(&current)
            )
            .unwrap()
            .is_none());
            drop(check);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[tokio::test]
    async fn corrupt_snapshot_self_heals_and_failed_refresh_is_repeatable() {
        let conn = db();
        let row = row();
        let key = cache::tenant_scope_key(&row);
        store::put_snapshot(&conn, &row.id, "tenants", &key, "invalid-json").unwrap();
        let envelope = read_through_cache::<Vec<String>, _, _, _>(
            conn,
            &row,
            CacheScope::Tenants,
            &key,
            false,
            async { Ok(vec!["recovered".into()]) },
            Clone::clone,
        )
        .await
        .unwrap();
        assert_eq!(envelope.data.unwrap(), vec!["recovered".to_string()]);
        assert_eq!(envelope.source, BrokerSource::AdminRest);
        assert!(envelope.warnings.iter().any(|w| w.contains("unreadable")));
        let path = std::env::temp_dir().join(format!(
            "penguin-cache-fallback-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let seed = Connection::open(&path).unwrap();
        crate::db::apply_schema(&seed).unwrap();
        store::upsert_connection(&seed, &row).unwrap();
        let original = now_ms() - 400_000;
        stamp(&seed, &key, original);
        drop(seed);
        for _ in 0..2 {
            let envelope = read_through_cache::<Vec<String>, _, _, _>(
                Connection::open(&path).unwrap(),
                &row,
                CacheScope::Tenants,
                &key,
                true,
                async { Err(failure()) },
                Clone::clone,
            )
            .await
            .unwrap();
            assert_eq!(envelope.source, BrokerSource::Cache);
            assert_eq!(
                chrono::DateTime::parse_from_rfc3339(&envelope.observed_at)
                    .unwrap()
                    .timestamp_millis(),
                original
            );
            let check = Connection::open(&path).unwrap();
            assert_eq!(
                store::get_snapshot(&check, &row.id, "tenants", &key)
                    .unwrap()
                    .unwrap(),
                (r#"["original"]"#.to_string(), original)
            );
        }
        std::fs::remove_file(path).unwrap();
    }
}
