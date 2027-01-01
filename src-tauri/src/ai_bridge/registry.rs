//! Tools the bridge serves. Each module adds its tools in a registrar listed in
//! `REGISTRARS`; the manifest (`packages/mcp/src/bridge-manifest.json`) is
//! generated from this registry and checked by scripts/check-ai-capabilities.mjs.
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::{BridgeError, Capability};

pub type ToolFuture = Pin<Box<dyn Future<Output = Result<Value, BridgeError>> + Send>>;

/// What a module implements to expose one MCP tool. `call` must parse its
/// arguments, call `ai_bridge::authorize`, then the SAME Rust function its UI
/// command (`ui_command`) calls.
pub trait ToolHandler: Send + Sync + 'static {
    fn call(&self, args: Value) -> ToolFuture;
    fn description(&self) -> &'static str;
    /// JSON Schema of the arguments (subset: see `schema.rs`).
    fn input_schema(&self) -> Value;
    /// The Tauri command the UI uses for the same operation.
    fn ui_command(&self) -> &'static str;
    /// Valid arguments, used by the coverage tests (refused under Deny, and so on).
    fn example_args(&self) -> Value;
    /// When set, the MCP server exposes this tool under that existing name instead.
    fn mcp_name(&self) -> Option<&'static str> {
        None
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(120)
    }
}

/// A `ToolHandler` from plain functions.
pub struct FnTool {
    pub description: &'static str,
    pub schema: fn() -> Value,
    pub ui_command: &'static str,
    pub example: fn() -> Value,
    pub mcp_name: Option<&'static str>,
    pub timeout: Duration,
    pub run: fn(Value) -> ToolFuture,
}

impl ToolHandler for FnTool {
    fn call(&self, args: Value) -> ToolFuture {
        (self.run)(args)
    }
    fn description(&self) -> &'static str {
        self.description
    }
    fn input_schema(&self) -> Value {
        (self.schema)()
    }
    fn ui_command(&self) -> &'static str {
        self.ui_command
    }
    fn example_args(&self) -> Value {
        (self.example)()
    }
    fn mcp_name(&self) -> Option<&'static str> {
        self.mcp_name
    }
    fn timeout(&self) -> Duration {
        self.timeout
    }
}

pub(crate) struct RegisteredTool {
    pub name: &'static str,
    pub cap: Capability,
    pub handler: Box<dyn ToolHandler>,
    pub order: usize,
}

fn table() -> &'static RwLock<BTreeMap<&'static str, Arc<RegisteredTool>>> {
    static TABLE: OnceLock<RwLock<BTreeMap<&'static str, Arc<RegisteredTool>>>> = OnceLock::new();
    TABLE.get_or_init(Default::default)
}

/// Adds a tool. A second tool with the same name is a programming error.
pub fn register_tool(name: &'static str, cap: Capability, handler: impl ToolHandler) {
    let valid = !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    assert!(valid, "ai bridge tool name {name:?} must be snake_case");
    let mut table = table().write().unwrap_or_else(|e| e.into_inner());
    assert!(!table.contains_key(name), "ai bridge tool {name} registered twice");
    let order = table.len();
    table.insert(name, Arc::new(RegisteredTool { name, cap, handler: Box::new(handler), order }));
}

/// Every module's registrar. Each stream adds its own line here.
const REGISTRARS: &[fn()] = &[
    super::builtin::register,
    super::client_tools::register,
    super::sites_tools::register,
    super::open_link::register,
    super::ai_calls::register,
    // == registrars: other modules add `crate::<module>::register_ai_tools,` below ==
    crate::ops::register_ai_tools,
    crate::agent_tasks::register_ai_tools,
    super::tools::register,
];

pub(crate) fn ensure_registered() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        for registrar in REGISTRARS {
            registrar();
        }
    });
}

pub(crate) fn tool(name: &str) -> Option<Arc<RegisteredTool>> {
    table().read().unwrap_or_else(|e| e.into_inner()).get(name).cloned()
}

pub(crate) fn tools() -> Vec<Arc<RegisteredTool>> {
    let mut all: Vec<_> = table().read().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
    all.sort_by_key(|t| t.order);
    all
}

/// Every capability some tool uses, in registration order, once each.
pub(crate) fn capabilities() -> Vec<Capability> {
    let mut out: Vec<Capability> = Vec::new();
    for tool in tools() {
        if !out.iter().any(|c| c.module == tool.cap.module && c.op == tool.cap.op) {
            out.push(tool.cap);
        }
    }
    out
}

pub(crate) fn capability(module: &str, op: &str) -> Option<Capability> {
    capabilities().into_iter().find(|c| c.module == module && c.op == op)
}

pub(crate) fn is_known_capability(cap: &Capability) -> bool {
    // Same id with a different default or site rule is not the same row.
    capabilities().iter().any(|c| c == cap)
}

/// The MCP tools a capability governs, by the name an AI calls (client_call* show as call_method), each once.
pub(crate) fn tools_for(cap: &Capability) -> Vec<&'static str> {
    let mut names: Vec<&'static str> = Vec::new();
    for t in tools().iter().filter(|t| t.cap.module == cap.module && t.cap.op == cap.op) {
        let name = t.handler.mcp_name().unwrap_or(t.name);
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ManifestCapability {
    id: String,
    module: &'static str,
    op: &'static str,
    default: super::Perm,
    needs_site: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ManifestTool {
    name: &'static str,
    mcp_name: &'static str,
    capability: String,
    ui_command: &'static str,
    description: &'static str,
    input_schema: Value,
    example_args: Value,
    timeout_seconds: u64,
    /// tools/list order: 0 the index, 1 entry points, 2 other reads, 3 writes (`catalog`).
    tier: u8,
    access: &'static str,
}

/// The JSON the MCP server lists tools from and the coverage check reads.
pub(crate) fn manifest() -> Value {
    ensure_registered();
    let capabilities: Vec<_> = capabilities()
        .into_iter()
        .map(|c| ManifestCapability { id: c.id(), module: c.module, op: c.op, default: c.default, needs_site: c.needs_site })
        .collect();
    let tools: Vec<_> = tools()
        .iter()
        .map(|t| ManifestTool {
            name: t.name,
            mcp_name: t.handler.mcp_name().unwrap_or(t.name),
            capability: t.cap.id(),
            ui_command: t.handler.ui_command(),
            description: t.handler.description(),
            input_schema: t.handler.input_schema(),
            example_args: t.handler.example_args(),
            timeout_seconds: t.handler.timeout().as_secs(),
            tier: super::catalog::tier(t.name, &t.cap),
            access: super::catalog::access(&t.cap),
        })
        .collect();
    serde_json::json!({
        "version": 1,
        "capabilities": capabilities,
        "modules": super::catalog::manifest_modules(),
        "tools": tools,
        // Tauri commands that change what the AI may do: UI only, never a tool.
        "aiForbiddenCommands": ["ai_permission_set", "ai_permission_reset", "ai_confirm_respond", "sase_gate_config_set", "sase_gate_open_anyway", "settings_export_all", "settings_import_preview", "settings_import_apply", "settings_import_undo", "settings_import_backup_latest", "vault_patch_preview", "vault_patch_apply", "lark_login_status", "lark_login_begin", "lark_login_open_browser", "lark_login_cancel", "lark_login_recheck", "lark_login_sign_out", "app_update_state", "app_update_record_check", "app_update_set_phase", "app_update_busy", "app_update_stop_busy", "terms_status", "terms_accept", "aliyun_idaas_status", "aliyun_idaas_start_login", "aliyun_idaas_open_login_link", "aliyun_idaas_cancel_login", "aliyun_idaas_list_roles", "aliyun_idaas_select_role", "aliyun_idaas_set_domain", "aliyun_idaas_sign_out", "sls_set_auth_mode", "platform_url_set", "platform_state", "ops_check"],
    })
}
