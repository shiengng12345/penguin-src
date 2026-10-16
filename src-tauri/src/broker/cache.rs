//! Topology cache policy.
//!
//! Pulsar's Admin REST ignores pagination and always returns full lists, so
//! the module caches those lists and pages over the cache in Rust. What is
//! NOT cached is as important as what is: stats, subscriptions and consumers
//! are the live numbers an operator reads during triage, and a cached backlog
//! figure is not slightly-old information — it is actively misleading
//! (spec ruling D-A2).

use sha2::{Digest, Sha256};
use std::time::Duration;

use crate::broker::store::ConnectionRow;

/// Builds a stable, non-secret fingerprint for the target and security
/// context that produced a topology snapshot. The secret value itself never
/// enters the fingerprint; only its keychain handle is included. Connection
/// IDs are not sufficient because a saved connection may be edited in place
/// from environment A to B and later back to A.
pub fn environment_fingerprint(row: &ConnectionRow) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"penguin-broker-cache-environment-v1\0");

    fn add_text(hasher: &mut Sha256, value: &str) {
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
        hasher.update([0]);
    }

    fn add_optional(hasher: &mut Sha256, value: Option<&str>) {
        match value {
            Some(value) => {
                hasher.update([1]);
                add_text(hasher, value);
            }
            None => hasher.update([0]),
        }
    }

    add_text(&mut hasher, &row.admin_url);
    add_text(&mut hasher, &row.broker_url);
    add_text(&mut hasher, &row.auth_type);
    add_optional(&mut hasher, row.secret_handle_id.as_deref());
    hasher.update([row.read_only as u8, row.tls_verify as u8]);
    add_optional(&mut hasher, row.tls_ca_path.as_deref());
    hasher.update(row.timeout_ms.to_le_bytes());
    // Probe output is deliberately excluded. A health check must not move a
    // connection into a different environment identity or invalidate local
    // templates merely because the observed broker version/capabilities changed.

    format!("{:x}", hasher.finalize())
}

/// Cache key for the persistent logical-topic list. The environment
/// fingerprint is part of the key so editing one connection cannot make a
/// fresh read from environment B look like a cached read from A. The saved
/// monotonic revision separately prevents credential/display edits and A→B→A
/// saves from reusing observations made under an older saved revision.
pub fn topic_scope_key(row: &ConnectionRow, tenant: &str, namespace: &str) -> String {
    format!(
        "v2|connection={}|revision={}|environment={}|domain=persistent|tenant={}|namespace={}|topic=none|operation=topics.list|query=profile:v1",
        key_component(&row.id),
        row.config_version,
        environment_fingerprint(row),
        key_component(tenant),
        key_component(namespace),
    )
}

/// Cache key for the tenant topology list. Keep operation and query-profile
/// labels explicit even though both are currently fixed: a future endpoint
/// must not accidentally reuse a snapshot with a different request contract.
pub fn tenant_scope_key(row: &ConnectionRow) -> String {
    format!(
        "v2|connection={}|revision={}|environment={}|domain=topology|resource=tenants|tenant=none|namespace=none|topic=none|operation=tenants.list|query=profile:v1",
        key_component(&row.id),
        row.config_version,
        environment_fingerprint(row),
    )
}

/// Cache key for one tenant's namespace topology list.
pub fn namespace_scope_key(row: &ConnectionRow, tenant: &str) -> String {
    format!(
        "v2|connection={}|revision={}|environment={}|domain=topology|resource=namespaces|tenant={}|namespace=none|topic=none|operation=namespaces.list|query=profile:v1",
        key_component(&row.id),
        row.config_version,
        environment_fingerprint(row),
        key_component(tenant),
    )
}

/// Length-prefix user-controlled identity components so delimiters in a
/// future valid name cannot create an ambiguous cache key.
fn key_component(value: &str) -> String {
    format!("{}:{value}", value.len())
}

/// The kinds of topology data that are cached. The string form is the
/// `scope` column in `broker_topology_snapshots`, so it is part of the
/// on-disk format — see the test that pins it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheScope {
    Tenants,
    Namespaces,
    Topics,
}

impl CacheScope {
    pub fn ttl(&self) -> Duration {
        match self {
            // Tenants and namespaces are structural; they change when someone
            // provisions something, not during an incident.
            CacheScope::Tenants => Duration::from_secs(300),
            CacheScope::Namespaces => Duration::from_secs(300),
            // A topic list can change under you while you are looking at it.
            CacheScope::Topics => Duration::from_secs(60),
        }
    }

    pub fn scope_name(&self) -> &'static str {
        match self {
            CacheScope::Tenants => "tenants",
            CacheScope::Namespaces => "namespaces",
            CacheScope::Topics => "topics",
        }
    }

    /// The singular noun for prose. Distinct from `scope_name()`, which is the
    /// database key and must not change to suit a sentence.
    pub fn subject(&self) -> &'static str {
        match self {
            CacheScope::Tenants => "tenant",
            CacheScope::Namespaces => "namespace",
            CacheScope::Topics => "topic",
        }
    }
}

/// How old a cached entry is relative to its scope's TTL.
///
/// `Stale` and `Skewed` still carry their data to the caller: the UI renders
/// the rows AND a notice, because hiding data an operator can still reason
/// about is worse than marking it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    Fresh {
        age_ms: u64,
    },
    Stale {
        age_ms: u64,
    },
    /// The row is stamped ahead of this machine's clock, so its age cannot be
    /// computed at all. This is deliberately NOT folded into `Fresh { age_ms: 0 }`:
    /// that would hand the operator the most reassuring answer available at the
    /// exact moment the data is least trustworthy, and it would erase the only
    /// evidence that a clock somewhere is wrong. `ahead_ms` is how far ahead.
    Skewed {
        ahead_ms: u64,
    },
    Absent,
}

pub fn assess(scope: CacheScope, observed_at_ms: Option<i64>, now_ms: i64) -> Freshness {
    let Some(observed) = observed_at_ms else {
        return Freshness::Absent;
    };
    // A row stamped ahead of us has no computable age. Report the skew
    // instead of inventing an age for it. (`saturating_sub` is not what
    // protects this path — at epoch-millisecond magnitudes it is plain
    // subtraction; the explicit `observed > now_ms` branch below is. It stays
    // only to keep a pathological stored value from wrapping.)
    if observed > now_ms {
        let ahead_ms = observed.saturating_sub(now_ms).max(0) as u64;
        return Freshness::Skewed { ahead_ms };
    }
    let age_ms = now_ms.saturating_sub(observed).max(0) as u64;
    if age_ms <= scope.ttl().as_millis() as u64 {
        Freshness::Fresh { age_ms }
    } else {
        Freshness::Stale { age_ms }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn absent_when_nothing_was_cached() {
        assert_eq!(assess(CacheScope::Topics, None, NOW), Freshness::Absent);
    }

    #[test]
    fn fresh_inside_the_ttl() {
        // Topics TTL is 60s; 30s old is fresh.
        let observed = NOW - 30_000;
        assert_eq!(
            assess(CacheScope::Topics, Some(observed), NOW),
            Freshness::Fresh { age_ms: 30_000 }
        );
    }

    #[test]
    fn stale_past_the_ttl_but_still_reports_its_age() {
        // Past the TTL the data is still returned and rendered — the age is
        // what the UI shows next to the stale badge, so it must be accurate.
        let observed = NOW - 90_000;
        assert_eq!(
            assess(CacheScope::Topics, Some(observed), NOW),
            Freshness::Stale { age_ms: 90_000 }
        );
    }

    #[test]
    fn tenants_tolerate_a_much_longer_ttl_than_topics() {
        // Tenants change almost never; topics change often enough that a
        // minute-old list can already mislead.
        let four_minutes = NOW - 240_000;
        assert!(matches!(
            assess(CacheScope::Tenants, Some(four_minutes), NOW),
            Freshness::Fresh { .. }
        ));
        assert!(matches!(
            assess(CacheScope::Topics, Some(four_minutes), NOW),
            Freshness::Stale { .. }
        ));
    }

    #[test]
    fn a_timestamp_ahead_of_our_clock_is_reported_as_skew_not_as_fresh() {
        // A row stamped in the future means some clock is wrong, and the age
        // of that row is therefore unknowable. Reporting it as `Fresh` with a
        // zero age would hand the operator the single most reassuring answer
        // available at the exact moment the data is least trustworthy.
        let observed = NOW + 5_000;
        assert_eq!(
            assess(CacheScope::Topics, Some(observed), NOW),
            Freshness::Skewed { ahead_ms: 5_000 }
        );
    }

    #[test]
    fn skew_is_reported_for_every_scope_because_it_is_a_clock_fault_not_a_ttl_one() {
        // The TTL is irrelevant when the timestamp itself cannot be trusted,
        // so a long-TTL scope must not absorb skew into `Fresh`.
        let observed = NOW + 5_000;
        assert_eq!(
            assess(CacheScope::Tenants, Some(observed), NOW),
            Freshness::Skewed { ahead_ms: 5_000 }
        );
    }

    #[test]
    fn an_identical_timestamp_is_fresh_not_skewed() {
        // The skew boundary is strictly-ahead. A row written in the same
        // millisecond is ordinary, and must not be flagged.
        assert_eq!(
            assess(CacheScope::Topics, Some(NOW), NOW),
            Freshness::Fresh { age_ms: 0 }
        );
    }

    #[test]
    fn scope_names_are_stable_because_they_are_database_keys() {
        // These strings are the `scope` column in broker_topology_snapshots.
        // Renaming one orphans every cached row for that scope.
        assert_eq!(CacheScope::Tenants.scope_name(), "tenants");
        assert_eq!(CacheScope::Namespaces.scope_name(), "namespaces");
        assert_eq!(CacheScope::Topics.scope_name(), "topics");
    }

    #[test]
    fn environment_fingerprint_changes_with_target_or_security_context_and_is_stable_for_a_to_b_to_a(
    ) {
        let mut a = crate::broker::store::ConnectionRow {
            id: "same-id".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "A".into(),
            color: "blue".into(),
            admin_url: "https://qat.example.test".into(),
            broker_url: "pulsar+ssl://qat.example.test:6651".into(),
            auth_type: "jwt".into(),
            secret_handle_id: Some("secret-a".into()),
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: Some("/tmp/qat-ca.pem".into()),
            timeout_ms: 10_000,
            last_status: "unknown".into(),
            last_checked_at: None,
            broker_version: Some("4.0.0".into()),
            capabilities_json: None,
            created_at: 1,
            updated_at: 1,
        };
        let a_fingerprint = environment_fingerprint(&a);
        let a_key = topic_scope_key(&a, "public", "default");

        a.admin_url = "https://uat.example.test".into();
        a.broker_url = "pulsar+ssl://uat.example.test:6651".into();
        a.secret_handle_id = Some("secret-b".into());
        let b_fingerprint = environment_fingerprint(&a);
        let b_key = topic_scope_key(&a, "public", "default");

        a.admin_url = "https://qat.example.test".into();
        a.broker_url = "pulsar+ssl://qat.example.test:6651".into();
        a.secret_handle_id = Some("secret-a".into());

        assert_ne!(a_fingerprint, b_fingerprint);
        assert_ne!(a_key, b_key);
        assert_eq!(a_key, topic_scope_key(&a, "public", "default"));
    }

    #[test]
    fn topic_scope_key_keeps_domain_and_namespace_separate_from_environment_fingerprint() {
        let row = crate::broker::store::ConnectionRow {
            id: "same-id".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "A".into(),
            color: "blue".into(),
            admin_url: "https://qat.example.test".into(),
            broker_url: "pulsar+ssl://qat.example.test:6651".into(),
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
        };
        assert_ne!(
            topic_scope_key(&row, "public", "default"),
            topic_scope_key(&row, "public", "other")
        );
        assert_ne!(
            topic_scope_key(&row, "public", "default"),
            topic_scope_key(&row, "other", "default")
        );

        let topic_key = topic_scope_key(&row, "public", "default");
        assert!(topic_key.contains("connection=7:same-id"));
        assert!(topic_key.contains("domain=persistent"));
        assert!(topic_key.contains("topic=none"));
        assert!(topic_key.contains("operation=topics.list"));
        assert!(topic_key.contains("query=profile:v1"));

        let tenant_key = tenant_scope_key(&row);
        let namespace_key = namespace_scope_key(&row, "public");
        assert!(tenant_key.contains("resource=tenants"));
        assert!(namespace_key.contains("resource=namespaces"));
        assert!(namespace_key.contains("tenant=6:public"));
        assert_ne!(tenant_key, namespace_key);
    }
}
