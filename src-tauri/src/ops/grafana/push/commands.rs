//! 告警推送's Tauri commands, the owner's alone: each refuses inside an AI call (rules are standing authority to send,
//! so no AI tool creates, changes, enables or deletes one). Those that reach Grafana or Lark pass the SASE gate first.
//! The one AI tool, `grafana_push_rules_read`, reads the rules and their recent deliveries; its UI command of the
//! same name runs the same function.
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use super::{Clock, DigestOffer, DigestSent, LogEntry, PreviewItem, Rule, RuleDetail, RuleView};
use crate::ai_bridge::{BridgeError, Capability, ConfirmSummary, ToolFuture, ToolHandler};
use crate::bots::{Ctx, SendResult};
use crate::ops::commands::owner_only;
use crate::ops::tools::{BridgeGate, Gate};

async fn gate() -> Result<(), BridgeError> {
    crate::sase_gate::ensure_open().await.map_err(|_| BridgeError::gate_blocked())
}

#[tauri::command]
pub fn grafana_push_rules_list() -> Result<Vec<RuleView>, BridgeError> {
    owner_only()?;
    super::list(&Ctx::app(), &Clock::now())
}

#[tauri::command]
pub fn grafana_push_rules_get(id: String) -> Result<RuleDetail, BridgeError> {
    owner_only()?;
    super::get(&Ctx::app(), &id)
}

/// Creates (no `id`) or replaces the rule at `revision`.
#[tauri::command]
pub fn grafana_push_rules_save(id: Option<String>, revision: Option<i64>, rule: Rule) -> Result<RuleDetail, BridgeError> {
    owner_only()?;
    super::save(&Ctx::app(), id.as_deref(), revision, &rule)
}

#[tauri::command]
pub fn grafana_push_rules_delete(id: String, revision: i64) -> Result<(), BridgeError> {
    owner_only()?;
    super::delete(&Ctx::app(), &id, revision)
}

/// What the rule (saved as `id`, or a draft) would do about the alerts firing now. Sends nothing.
#[tauri::command]
pub async fn grafana_push_rules_preview(id: Option<String>, rule: Rule) -> Result<Vec<PreviewItem>, BridgeError> {
    owner_only()?;
    gate().await?;
    let (list, _) = super::fetch().await?;
    super::preview(&Ctx::app(), id.as_deref(), &rule, &list, &Clock::now())
}

/// A sample card through the rule's bot (recorded in the bot's history, not in the rule's log).
#[tauri::command]
pub async fn grafana_push_rules_test_send(rule: Rule) -> Result<SendResult, BridgeError> {
    owner_only()?;
    gate().await?;
    let base = {
        use crate::ops::Places;
        crate::ops::AppPlaces.grafana().map(|t| t.base.to_string()).unwrap_or_default()
    };
    super::test_send(&Ctx::app(), &rule, &base, &Clock::now()).await
}

#[tauri::command]
pub fn grafana_push_rules_log(id: String) -> Result<Vec<LogEntry>, BridgeError> {
    owner_only()?;
    super::log(&Ctx::app(), &id)
}

#[tauri::command]
pub async fn grafana_push_rules_digest_pending() -> Result<Vec<DigestOffer>, BridgeError> {
    owner_only()?;
    let run = super::run_state().lock().await;
    super::digest_pending(&Ctx::app(), &run, &Clock::now())
}

/// The owner's answer to "你不在时": a card for each rule named (none: 不用了); the offer is gone either way.
#[tauri::command]
pub async fn grafana_push_rules_digest_send(rule_ids: Vec<String>) -> Result<Vec<DigestSent>, BridgeError> {
    owner_only()?;
    if !rule_ids.is_empty() {
        gate().await?;
    }
    let mut run = super::run_state().lock().await;
    super::digest_send(&Ctx::app(), &mut run, &rule_ids, &Clock::now()).await
}

// --- the AI's one tool: read only ---------------------------------------------------------------

pub const PUSH_READ: Capability = crate::ops::tools::GRAFANA_READ;
pub const TOOL: &str = "grafana_push_rules_read";
const DESCRIPTION: &str = "Read Penguin's Grafana alert push rules (Ops › Grafana › 告警推送) to explain what will be pushed to Lark: each rule's name, whether it is on, which alerts (which: new = only alerts that start while Penguin runs; ongoing = also reminds about ones already firing), severities (critical / warning / info / other; empty: all), folders (empty: all), label matchers, whether Grafana's own DatasourceError / DatasourceNoData alerts are included, the bot by name and the chat, quiet hours (local time), the reminder interval, whether resolutions are sent, today's sends and the newest delivery log lines (sent / failed / unknown / held). Pushes happen only while Penguin is running. Read only: rules are the owner's to change in Penguin.";

#[derive(Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct ReadArgs {
    #[serde(default)]
    pub log_lines: Option<usize>,
}

fn schema() -> Value {
    json!({ "type": "object", "required": [], "properties": { "log_lines": { "type": "integer", "minimum": 0, "maximum": 50, "description": "newest delivery log lines per rule (default 10)" } }, "additionalProperties": false })
}

/// The tool's work, the AI's and the UI command's alike.
pub fn run_read(args: Value, ctx: &Ctx) -> Result<Value, BridgeError> {
    let a: ReadArgs = serde_json::from_value(args).map_err(|e| BridgeError::invalid(e.to_string()))?;
    super::read_for_ai(ctx, &Clock::now(), a.log_lines.unwrap_or(10).min(50))
}

pub async fn call_read(args: Value, gate: &dyn Gate, ctx: &Ctx) -> Result<Value, BridgeError> {
    let summary = ConfirmSummary { title: "查看告警推送规则".into(), target: "Grafana › 告警推送".into(), operation: "read".into(), payload_preview: args.to_string(), ..ConfirmSummary::default() };
    gate.check(&PUSH_READ, None, None, summary).await?;
    run_read(args, ctx)
}

#[tauri::command]
pub fn grafana_push_rules_read(args: Option<Value>) -> Result<Value, BridgeError> {
    run_read(args.unwrap_or_else(|| json!({})), &Ctx::app())
}

struct ReadTool;

impl ToolHandler for ReadTool {
    fn call(&self, args: Value) -> ToolFuture {
        Box::pin(async move { call_read(args, &BridgeGate, &Ctx::app()).await })
    }
    fn description(&self) -> &'static str {
        DESCRIPTION
    }
    fn input_schema(&self) -> Value {
        schema()
    }
    fn ui_command(&self) -> &'static str {
        TOOL
    }
    fn example_args(&self) -> Value {
        json!({ "log_lines": 5 })
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(20)
    }
}

pub fn register() {
    crate::ai_bridge::register_tool(TOOL, PUSH_READ, ReadTool);
}
