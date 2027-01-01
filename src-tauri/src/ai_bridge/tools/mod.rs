//! MCP tools for the Client, REST and Broker modules. Every handler checks its
//! arguments, calls `authorize` before it reads or changes anything, then calls
//! the same Rust function as the module's Tauri command (`ui_command`).
//! Settings is served by `sites_tools` (sites and environments) and `builtin`
//! (`ai_permissions_read`, read only).
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use super::{BridgeError, Capability, ConfirmSummary, FnTool, ToolFuture};

pub(crate) mod broker;
pub(crate) mod client;
pub(crate) mod client_env;
pub(crate) mod rest;
// == stream overnight-settings-coverage ==
pub(crate) mod settings;
#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
mod rest_tests;

pub(crate) fn register() {
    client::register();
    client_env::register();
    rest::register();
    broker::register();
    // == stream overnight-settings-coverage ==
    settings::register();
}

/// One tool, registered with `FnTool`.
pub(super) struct Spec {
    pub name: &'static str,
    pub cap: Capability,
    pub ui: &'static str,
    pub description: &'static str,
    pub schema: fn() -> Value,
    pub example: fn() -> Value,
    pub seconds: u64,
    pub run: fn(Value) -> ToolFuture,
}

pub(super) fn add(spec: Spec) {
    super::register_tool(
        spec.name,
        spec.cap,
        FnTool {
            description: spec.description,
            schema: spec.schema,
            ui_command: spec.ui,
            example: spec.example,
            mcp_name: None,
            timeout: Duration::from_secs(spec.seconds),
            run: spec.run,
        },
    );
}

/// An object schema that refuses unknown arguments.
pub(super) fn object(required: &[&str], properties: Value) -> Value {
    json!({ "type": "object", "required": required, "properties": properties, "additionalProperties": false })
}

pub(super) fn text(max: usize) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": max })
}

/// Typed arguments (the module's own DTOs, so the UI's rules apply as well).
pub(super) fn parse<T: DeserializeOwned>(value: Value) -> Result<T, BridgeError> {
    serde_json::from_value(value).map_err(|e| BridgeError::invalid(e.to_string()))
}

pub(super) fn to_json<T: Serialize>(value: T) -> Result<Value, BridgeError> {
    serde_json::to_value(value).map_err(|e| BridgeError::internal(e.to_string()))
}


pub(super) fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

pub(super) fn summary(title: String, target: String, operation: &str, payload: String) -> ConfirmSummary {
    ConfirmSummary { title, target, operation: operation.into(), payload_preview: payload, diff: None, ai_reason: None, never_remember: false, readable: None, facts: None }
}

/// A sync command (SQLite, keychain) off the async runtime.
pub(super) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, BridgeError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| BridgeError::internal(e.to_string()))?.map_err(BridgeError::failed)
}

/// `{items, total, limit, offset}` over a list the command returns whole.
pub(super) fn page(items: Vec<Value>, args: &Value) -> Value {
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 500) as usize;
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let total = items.len();
    let items: Vec<Value> = items.into_iter().skip(offset).take(limit).collect();
    json!({ "items": items, "total": total, "limit": limit, "offset": offset })
}

pub(super) fn paging() -> Value {
    json!({ "type": "integer", "minimum": 0, "maximum": 100_000 })
}

/// `schema` with a `description` for the AI.
pub(super) fn described(mut schema: Value, description: &str) -> Value {
    schema["description"] = Value::String(description.into());
    schema
}

/// Penguin's own credential rule (the one that refuses AI writes) plus the wider words reads also mask.
fn secret_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    settings::credential_name(name) || ["hmac", "signature"].iter().any(|word| lower.contains(word))
}

/// Saved requests and history hold what the owner typed: header and metadata
/// values with a secret-sounding name, and secret-looking text, never reach the AI.
pub(super) fn redact_secrets(value: &mut Value) {
    match value {
        Value::Object(map) => {
            let named_secret = ["key", "name"]
                .iter()
                .find_map(|k| map.get(*k).and_then(Value::as_str))
                .is_some_and(secret_name);
            for (key, item) in map.iter_mut() {
                if (key == "value" && named_secret) || (secret_name(key) && item.is_string()) {
                    *item = Value::String(super::redact::REDACTED.into());
                } else {
                    redact_secrets(item);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_secrets),
        Value::String(text) => {
            // Never cut: a saved body the AI reads back may be saved again.
            let scrubbed = super::redact::scrub_all(text);
            if scrubbed != *text {
                *text = scrubbed;
            }
        }
        _ => {}
    }
}
