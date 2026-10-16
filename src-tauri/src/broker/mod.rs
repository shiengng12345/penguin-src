//! Broker module — message-queue operations. Pulsar is the first and only
//! adapter; the module's own names stay vendor-neutral (see spec D1).
pub mod adapters;
pub mod admin_pool;
pub mod anomaly;
pub mod backlog_age;
pub mod cache;
pub mod capability;
pub mod commands;
pub mod envelope;
pub mod inactive_policy;
#[cfg(test)]
mod inactive_policy_tests;
pub mod internal_stats;
pub mod observe;
#[cfg(test)]
mod observe_tests;
pub mod open_rule;
#[cfg(feature = "phase-e-native-harness")]
pub mod phase_e_native;
pub mod ports;
pub mod runtime_settings;
pub mod security;
pub mod send;
pub mod stats;
mod stats_sentinels;
pub mod stats_snapshot;
mod stats_wire;
pub mod store;
pub mod topic_folding;
pub mod topic_session;
pub mod topic_summary;
mod topic_summary_join;
#[cfg(test)]
mod wire_golden;
mod wire_u64;
