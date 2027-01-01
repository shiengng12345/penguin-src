//! The tools an Agent 任务 run may call. Written out by hand on purpose: the AI permission table cannot say what
//! only reads (some `allow` tools send requests, open pages or save things: client_http_call, rest_send,
//! client_saved_request_save, broker_send_prepare, broker_live_open, penguin_open, set_evidence_status; Phase 1
//! probe risk 4). A tool not listed here is hidden from the agent by name, refused by penguin-mcp, and refused
//! again by the bridge for any connection that carries a run id (`allows`).
pub const READ_ONLY_TOOLS: &[&str] = &[
    // Sites and environments
    "sites_list",
    "list_environments",
    "resolve_environment",
    // The platform connection as kept (no call): so a platform error (token expired, rejected) can be explained
    "platform_status",
    // 网络检查: which intranet services answer now, so a NETWORK_DOWN can be explained
    "network_status",
    // One bounded investigation (its children are argocd_app, grafana_dashboard_read, sls_error_summary)
    "ops_investigate",
    // One call each for "why did this pod fail" and "what changed in this environment" (ops/composite.rs)
    "ops_pod_triage",
    "ops_env_changes",
    // 配置结构对比: key names of a keys-only export folder, never values; writes nothing (config_structure/mod.rs)
    "config_structure_report",
    // Argo CD
    "argocd_list_apps",
    "argocd_app",
    "argocd_diff",
    "argocd_events",
    "argocd_history",
    "argocd_logs",
    "argocd_pod",
    "argocd_workload",
    // Grafana
    "grafana_alert_summary",
    "grafana_alerts",
    "grafana_annotations",
    "grafana_compare",
    "grafana_coverage",
    "grafana_dashboard",
    "grafana_dashboard_read",
    "grafana_datasources",
    "grafana_find_panels",
    "grafana_health",
    "grafana_label_values",
    "grafana_panels",
    "grafana_pod_termination",
    "grafana_query",
    "grafana_search",
    // SLS logs
    "sls_error_summary",
    "sls_find",
    "sls_logs",
    "sls_compare",
    "sls_context",
    "sls_field_values",
    "sls_histogram",
    "sls_index",
    "sls_logstores",
    "sls_patterns",
    "sls_pod_logs",
    "sls_projects",
    "sls_regions",
    "sls_validate_query",
    // Jenkins
    "jenkins_builds",
    "jenkins_console",
    "jenkins_image_origin",
    "jenkins_list_jobs",
    "jenkins_queue",
    // Broker (Pulsar) reads that open no session and send nothing
    "broker_overview",
    "broker_list_connections",
    "broker_connection_states",
    "broker_list_tenants",
    "broker_list_namespaces",
    "broker_list_topics",
    "broker_list_topic_names",
    "broker_topic_summaries",
    "broker_topic_detail",
    "broker_queue_snapshot",
    "broker_send_history",
    "broker_list_sends",
    "broker_get_send",
    "broker_send_journey",
    "broker_message_progress",
    "broker_find_topic",
];

pub fn allows(tool: &str) -> bool {
    READ_ONLY_TOOLS.contains(&tool)
}

/// A run id as the MCP config carries it: what the bridge accepts in its hello.
pub fn valid_run_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
