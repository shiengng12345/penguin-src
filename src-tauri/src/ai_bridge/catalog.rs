//! What an AI agent needs to find the right tool: each module's purpose and environment, which operations
//! read or write, which tools are entry points (tier 1) and what usually comes next. Single source for the
//! manifest's `tier` / `access` / `modules` (so tools/list orders by it) and for the `penguin_tools` index tool.
//! Tests keep it complete: every capability classified, every module described, every named tool registered.
use serde::Serialize;
use serde_json::{json, Value};

use super::{permissions, registry, Capability};

pub(crate) const INDEX_TOOL: &str = "penguin_tools";

/// (module, purpose, environment). Environment: remote (a configured service), remote (read only), or local (this Mac).
pub(crate) const MODULES: &[(&str, &str, &str)] = &[
    ("ai", "Penguin's AI bridge itself: this tool index, the AI's own permissions and its own recent activity (read only).", "local"),
    ("client", "Call gRPC / gRPC-Web / SDK methods of installed @snsoft packages, plus saved requests and call history.", "remote"),
    ("app", "Penguin's own window: open the page that shows what you found (penguin_open; navigates and pre-fills only, sends nothing).", "local"),
    ("sites", "Sites and their environments (Vault / Argo CD addresses, the Vault default mount, Pulsar bindings, SLS logstores per environment, the Jenkins address).", "local"),
    ("vault", "HashiCorp Vault of a site's environment: mounts, key names, versions; values only when the owner allows.", "remote"),
    ("argocd", "Argo CD apps of a site's environment: health, diff, history, pod logs and events; sync / restart / rollback.", "remote"),
    ("jenkins", "Jenkins jobs, builds, consoles and queue; trigger and abort builds.", "remote"),
    ("grafana", "Grafana alerts, dashboards, panels and datasource queries.", "remote (read only)"),
    ("sls", "Aliyun SLS logs: projects, logstores, error summaries, patterns, histograms, raw logs and context.", "remote (read only)"),
    ("ops", "One bounded investigation that combines the Grafana, SLS, Argo CD and Jenkins read tools on any configured site and environment.", "remote (read only)"),
    ("bot", "The owner's Lark / Feishu bots: list bots and chats, read send history, send a message or card.", "local"),
    ("rest", "The REST page: projects, collections and requests; send HTTP requests, cookies and history.", "remote"),
    ("broker", "Pulsar console: connections, tenants, namespaces, topics, message reading and (confirmed) sending.", "remote"),
    ("agent_tasks", "Agent 任务: reports of the owner's background read-only agent runs (patrols, alert triage, why a pod died, where a release is stuck): list templates and runs, read a report. Runs are started by the owner only.", "local"),
    ("settings", "Penguin settings: appearance, request defaults, client environment variables, signing keys, broker defaults, log display, prevent sleep.", "local"),
];

/// Entry points, listed first (tier 1): where an agent should start for each kind of question.
pub(crate) const ENTRY_TOOLS: &[&str] = &[
    "ops_investigate",
    "grafana_alert_summary",
    "sls_error_summary",
    "sls_logs",
    "sls_find",
    "argocd_list_apps",
    "jenkins_builds",
    "bot_list",
    "broker_list_connections",
    "broker_overview",
    "sites_list",
    "list_environments",
];

/// Capabilities that only read. Every other capability's tools change something (or call a service that may)
/// and are tier 3; `capabilities_are_classified` keeps both lists complete.
pub(crate) const READ_CAPABILITIES: &[&str] = &[
    "ai.read_permissions",
    "ai.read_audit",
    // Shows a page; changes no data.
    "app.open_view",
    "sites.list",
    "vault.list",
    "vault.read_value",
    "argocd.read",
    "jenkins.read",
    "grafana.read",
    "sls.read",
    "ops.investigate",
    "bot.list",
    "bot.history",
    "client.read",
    "rest.read",
    "broker.read",
    "broker.read_messages",
    "settings.appearance_read",
    "settings.requests_read",
    "settings.signing_read",
    "settings.broker_defaults_read",
    "settings.sls_display_read",
    "settings.structure_report_read",
    "settings.prevent_sleep_read",
    "agent_tasks.read",
];

// Only the completeness test reads it: `access` treats every capability not in READ_CAPABILITIES as a write.
#[cfg(test)]
pub(crate) const WRITE_CAPABILITIES: &[&str] = &[
    "client.call_signed",
    "client.manage_packages",
    "client.save_requests",
    "client.call",
    "sites.edit",
    "sites.edit_shared",
    "vault.write_value",
    "vault.copy_to_keychain",
    "argocd.sync",
    "argocd.restart",
    "argocd.rollback",
    "jenkins.trigger",
    "jenkins.abort",
    "bot.send",
    "bot.template_edit",
    "rest.edit",
    "rest.import_curl",
    "rest.send",
    "rest.send_with_secrets",
    "rest.cookies",
    "broker.manage_connections",
    "broker.stop_resume",
    "broker.create_topic",
    "broker.open_idle_topic",
    "broker.send_prepare",
    "broker.send",
    "broker.resolve_send",
    "settings.appearance_edit",
    "settings.requests_edit",
    "settings.client_env_edit",
    "settings.signing_edit",
    "settings.broker_defaults_edit",
    "settings.sls_display_edit",
    "settings.structure_report_edit",
    "settings.prevent_sleep_edit",
];

/// Typical next tools after a tool's answer.
pub(crate) const NEXT: &[(&str, &[&str])] = &[
    (INDEX_TOOL, &["ops_investigate", "grafana_alert_summary", "sls_error_summary", "broker_list_connections", "sites_list"]),
    ("ai_permissions_read", &[INDEX_TOOL]),
    ("settings_structure_report_get", &["config_structure_report"]),
    ("ai_audit_read", &[INDEX_TOOL, "ai_permissions_read"]),
    ("sites_list", &["argocd_list_apps", "vault_mounts", "list_environments", "sls_error_summary"]),
    ("list_environments", &["resolve_environment", "call_method"]),
    ("resolve_environment", &["call_method"]),
    ("ops_investigate", &["sls_logs", "grafana_dashboard_read", "argocd_app"]),
    ("grafana_alert_summary", &["grafana_dashboard_read", "grafana_query", "sls_error_summary"]),
    ("grafana_search", &["grafana_dashboard_read", "grafana_panels", "grafana_annotations"]),
    ("grafana_panels", &["grafana_dashboard_read", "grafana_query"]),
    ("grafana_annotations", &["grafana_compare", "grafana_dashboard_read"]),
    ("grafana_find_panels", &["grafana_dashboard_read", "grafana_query"]),
    ("grafana_dashboard_read", &["grafana_compare", "grafana_query"]),
    ("sls_projects", &["sls_logstores"]),
    ("sls_logstores", &["sls_index", "sls_error_summary"]),
    ("sls_index", &["sls_logs", "sls_find", "sls_field_values"]),
    ("sls_find", &["sls_context", "sls_logs"]),
    ("sls_error_summary", &["sls_patterns", "sls_logs", "sls_histogram"]),
    ("sls_patterns", &["sls_logs", "sls_compare"]),
    ("sls_logs", &["sls_context", "sls_field_values"]),
    ("argocd_list_apps", &["argocd_app", "argocd_history", "argocd_diff"]),
    ("argocd_app", &["argocd_pod", "argocd_logs", "argocd_events"]),
    ("argocd_history", &["argocd_rollback", "argocd_diff"]),
    ("argocd_pod", &["argocd_logs", "argocd_events"]),
    ("jenkins_list_jobs", &["jenkins_builds"]),
    ("jenkins_builds", &["jenkins_console", "jenkins_trigger"]),
    ("jenkins_trigger", &["jenkins_queue", "jenkins_builds"]),
    ("jenkins_console", &["stream_read"]),
    ("vault_mounts", &["vault_list"]),
    ("vault_list", &["vault_versions", "vault_compare_keys"]),
    ("bot_list", &["bot_list_chats", "bot_history", "bot_list_templates"]),
    ("bot_list_chats", &["bot_preview", "bot_send"]),
    ("bot_list_templates", &["bot_card_template_read", "bot_preview"]),
    ("bot_card_template_read", &["bot_card_preview", "bot_card_template_save"]),
    ("bot_card_preview", &["bot_card_template_save", "bot_send"]),
    ("bot_card_from_history", &["bot_card_preview", "bot_card_template_save", "bot_send"]),
    ("bot_preview", &["bot_send"]),
    ("broker_list_connections", &["broker_overview", "broker_list_tenants"]),
    ("broker_overview", &["broker_list_topics", "broker_topic_detail"]),
    ("broker_list_tenants", &["broker_list_namespaces"]),
    ("broker_list_namespaces", &["broker_list_topics", "broker_topic_summaries"]),
    ("broker_list_topics", &["broker_topic_detail", "broker_topic_tail", "broker_queue_snapshot", "broker_begin_topic_session"]),
    ("broker_topic_tail", &["broker_view_messages", "broker_sessions"]),
    ("broker_sessions", &["broker_live_close", "stream_read"]),
    ("broker_begin_topic_session", &["broker_open_topic"]),
    ("broker_open_topic", &["broker_view_messages", "broker_live_open"]),
    ("broker_live_open", &["stream_read", "broker_live_close"]),
    ("broker_send_prepare", &["broker_send_execute", "broker_send_cancel"]),
    ("broker_send_execute", &["broker_get_send", "broker_send_journey"]),
    ("broker_queue_snapshot", &["broker_message_progress", "broker_topic_tail"]),
    ("rest_collections_list", &["rest_send", "rest_history_list"]),
    ("client_saved_requests_list", &["call_method"]),
    ("agent_tasks_list", &["agent_task_report"]),
];

/// Most bytes of JSON an AI answer carries (`envelope::cap`); a larger one is cut and says so in `meta`.
pub(crate) const DEFAULT_RESULT_CAP: usize = 256 * 1024;

/// Tools whose answers may be larger (or must be smaller) than the default.
pub(crate) const RESULT_CAPS: &[(&str, usize)] = &[
    // The whole index, every module: cut only when it really grows.
    (INDEX_TOOL, 512 * 1024),
];

pub(crate) fn result_cap(name: &str) -> usize {
    RESULT_CAPS.iter().find(|(n, _)| *n == name).map(|(_, cap)| *cap).unwrap_or(DEFAULT_RESULT_CAP)
}

pub(crate) fn module(name: &str) -> Option<(&'static str, &'static str)> {
    MODULES.iter().find(|(m, ..)| *m == name).map(|(_, purpose, env)| (*purpose, *env))
}

/// "read" or "write". An unclassified capability counts as a write (the cautious answer).
pub(crate) fn access(cap: &Capability) -> &'static str {
    if READ_CAPABILITIES.contains(&cap.id().as_str()) {
        "read"
    } else {
        "write"
    }
}

/// 0 for the index, 1 for entry points, 3 for writes, 2 for every other read.
pub(crate) fn tier(name: &str, cap: &Capability) -> u8 {
    if name == INDEX_TOOL {
        0
    } else if ENTRY_TOOLS.contains(&name) {
        1
    } else if access(cap) == "write" {
        3
    } else {
        2
    }
}

pub(crate) fn next(name: &str) -> &'static [&'static str] {
    NEXT.iter().find(|(n, _)| *n == name).map(|(_, next)| *next).unwrap_or(&[])
}

/// First sentence of a description.
fn summary(description: &str) -> &str {
    match description.find(". ") {
        Some(end) => &description[..=end],
        None => description,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolEntry {
    name: &'static str,
    /// The MCP tool to call when it is not `name` (call_method routes to client_call*).
    #[serde(skip_serializing_if = "Option::is_none")]
    call_as: Option<&'static str>,
    summary: String,
    access: &'static str,
    tier: u8,
    permission_id: String,
    /// The current choice (allow / ask / deny), as ai_permissions_read reports it.
    permission: super::Perm,
    default_permission: super::Perm,
    /// Per-site / site x env choices that replace `permission` there.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    overrides: Vec<permissions::Override>,
    /// A stored row Penguin did not sign: calls are refused until the owner sets it again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    invalid: bool,
    needs_site: bool,
    needs_env: bool,
    example_args: Value,
    next: &'static [&'static str],
}

/// The `penguin_tools` answer: modules in registration order, filtered by `module` (exact) and `query`
/// (case-insensitive words, all present in a tool's name, description or module).
pub(crate) fn index(rows: &[permissions::CapabilityRows], module_filter: Option<&str>, query: Option<&str>) -> Value {
    let words: Vec<String> = query.unwrap_or("").split_whitespace().map(str::to_lowercase).collect();
    let mut modules: Vec<(&'static str, Vec<ToolEntry>)> = Vec::new();
    for tool in registry::tools() {
        let cap = tool.cap;
        if module_filter.is_some_and(|m| m != cap.module) {
            continue;
        }
        let description = tool.handler.description();
        let haystack = format!("{} {} {}", tool.name, description, cap.module).to_lowercase();
        if !words.iter().all(|w| haystack.contains(w.as_str())) {
            continue;
        }
        let Some(row) = rows.iter().find(|r| r.module == cap.module && r.op == cap.op) else {
            continue;
        };
        let mcp_name = tool.handler.mcp_name();
        // Reached only through another MCP tool (client_call* through call_method, listed by the MCP itself).
        if mcp_name.is_some_and(|m| m != tool.name) {
            continue;
        }
        let schema = tool.handler.input_schema();
        let entry = ToolEntry {
            name: tool.name,
            call_as: mcp_name.filter(|n| *n != tool.name),
            summary: summary(description).to_string(),
            access: access(&cap),
            tier: tier(tool.name, &cap),
            permission_id: cap.id(),
            permission: row.perm,
            default_permission: row.default,
            overrides: row.overrides.clone(),
            invalid: row.invalid,
            needs_site: cap.needs_site,
            needs_env: schema["required"].as_array().is_some_and(|r| r.iter().any(|v| v == "env" || v == "environmentName")),
            example_args: tool.handler.example_args(),
            next: next(tool.name),
        };
        match modules.iter_mut().find(|(m, _)| *m == cap.module) {
            Some((_, list)) => list.push(entry),
            None => modules.push((cap.module, vec![entry])),
        }
    }
    let modules: Vec<Value> = modules
        .into_iter()
        .map(|(name, tools)| {
            let (purpose, environment) = module(name).unwrap_or(("", "unknown"));
            let entry: Vec<&str> = tools.iter().filter(|t| t.tier <= 1).map(|t| t.name).collect();
            json!({ "module": name, "purpose": purpose, "environment": environment, "entryTools": entry, "tools": tools })
        })
        .collect();
    json!({
        "note": index_note(crate::knowledge::CODE_KNOWLEDGE_TOOLS_ENABLED),
        "modules": modules,
    })
}

/// The `penguin_tools` note. It names the code-knowledge tools only while code knowledge is on for AI clients
/// (crate::knowledge::CODE_KNOWLEDGE_TOOLS_ENABLED): the MCP server lists none of them while it is off.
fn index_note(code_knowledge: bool) -> String {
    let knowledge = if code_knowledge { "knowledge_*, " } else { "" };
    format!("Permissions: allow runs, ask waits for the owner's confirmation in Penguin, deny refuses; only the owner changes them (Settings > AI permissions). Tools the MCP process serves itself ({knowledge}call_method, search_methods, stream_read, log investigation) are added by the MCP server as the module \"mcp\". The other modules' tools run inside the Penguin app (open it first) under these permissions. A tool tools/list shows without arguments: ask penguin_tools with its module (or a query) for its whole definition (description, inputSchema), then call it by name.")
}

/// The manifest's `modules` section.
pub(crate) fn manifest_modules() -> Value {
    Value::Array(MODULES.iter().map(|(m, purpose, env)| json!({ "module": m, "purpose": purpose, "environment": env })).collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_note_names_code_knowledge_tools_only_while_the_switch_is_on() {
        let note = super::index(&[], None, None)["note"].as_str().unwrap().to_string();
        assert_eq!(note.contains("knowledge_*"), crate::knowledge::CODE_KNOWLEDGE_TOOLS_ENABLED, "{note}");
        assert_eq!(note, super::index_note(crate::knowledge::CODE_KNOWLEDGE_TOOLS_ENABLED));
        // On: the note as it was before the switch, word for word. Off: no code knowledge in it at all.
        assert_eq!(super::index_note(true), "Permissions: allow runs, ask waits for the owner's confirmation in Penguin, deny refuses; only the owner changes them (Settings > AI permissions). Tools the MCP process serves itself (knowledge_*, call_method, search_methods, stream_read, log investigation) are added by the MCP server as the module \"mcp\". The other modules' tools run inside the Penguin app (open it first) under these permissions. A tool tools/list shows without arguments: ask penguin_tools with its module (or a query) for its whole definition (description, inputSchema), then call it by name.");
        assert!(!super::index_note(false).contains("knowledge"));
        assert!(super::index_note(false).contains("(call_method, search_methods, stream_read, log investigation)"));
    }
}
