//! One event model for both agent CLIs' JSON lines (Phase 1 probe, 2026-11-29: Claude Code 2.1.332
//! `--output-format stream-json --verbose`, Codex 0.171.0 `exec --json`). A line neither shape names is kept as
//! `Raw` and shown as is: a CLI upgrade that changes its output degrades to raw lines, never a failed run.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::Agent;

/// Longest text one event keeps (a tool result, an agent message); the rest is cut with a marker.
pub const MAX_TEXT: usize = 4000;
/// Longest final answer kept (it carries the report's JSON block).
pub const MAX_ANSWER: usize = 64_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Event {
    /// The agent started a tool call (`tool` without the `mcp__penguin__` prefix).
    Step { id: String, tool: String, args: Value },
    /// A tool call ended; `text` is its (cut) answer or error.
    StepDone { id: String, ok: bool, text: String },
    /// The CLI itself refused a tool (a write the run did not allow): nothing reached Penguin.
    Denied { id: Option<String>, tool: String },
    /// What the agent said between steps.
    Said { text: String },
    /// The agent's final answer (Claude's `result.result`).
    Final { text: String },
    Usage { turns: Option<u64>, ms: Option<u64>, cost_usd: Option<f64>, input_tokens: Option<u64>, output_tokens: Option<u64> },
    Failed { message: String },
    Raw { line: String },
}

pub fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

fn tool_name(raw: &str) -> String {
    raw.strip_prefix("mcp__penguin__").unwrap_or(raw).to_owned()
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

pub fn parse_line(agent: Agent, line: &str) -> Vec<Event> {
    let line = line.trim();
    if line.is_empty() {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return vec![Event::Raw { line: cut(line, MAX_TEXT) }];
    };
    let events = match agent {
        Agent::Claude => claude(&v),
        Agent::Codex => codex(&v),
        Agent::Gemini => None,
    };
    events.unwrap_or_else(|| vec![Event::Raw { line: cut(line, MAX_TEXT) }])
}

/// `None`: a line this parser does not know.
fn claude(v: &Value) -> Option<Vec<Event>> {
    match v["type"].as_str()? {
        "system" => match v["subtype"].as_str() {
            Some("init") => Some(Vec::new()),
            Some("permission_denied") => Some(vec![Event::Denied { id: v["tool_use_id"].as_str().map(str::to_owned), tool: tool_name(&str_of(v, "tool_name")) }]),
            _ => None,
        },
        "assistant" => {
            let parts = v["message"]["content"].as_array()?;
            Some(
                parts
                    .iter()
                    .filter_map(|p| match p["type"].as_str()? {
                        "tool_use" => Some(Event::Step { id: str_of(p, "id"), tool: tool_name(&str_of(p, "name")), args: p["input"].clone() }),
                        "text" => {
                            let text = str_of(p, "text");
                            (!text.trim().is_empty()).then(|| Event::Said { text: cut(&text, MAX_TEXT) })
                        }
                        _ => None,
                    })
                    .collect(),
            )
        }
        "user" => {
            let parts = v["message"]["content"].as_array()?;
            Some(
                parts
                    .iter()
                    .filter(|p| p["type"] == "tool_result")
                    .map(|p| Event::StepDone { id: str_of(p, "tool_use_id"), ok: p["is_error"] != true, text: cut(&text_of(&p["content"]), MAX_TEXT) })
                    .collect(),
            )
        }
        "result" => {
            let usage = &v["usage"];
            let input = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].iter().filter_map(|k| usage[*k].as_u64()).reduce(|a, b| a + b);
            let mut out = Vec::new();
            if let Some(text) = v["result"].as_str().filter(|t| !t.trim().is_empty()) {
                // The whole answer: the report's JSON block may be long.
                out.push(Event::Final { text: cut(text, MAX_ANSWER) });
            }
            out.push(Event::Usage {
                turns: v["num_turns"].as_u64(),
                ms: v["duration_ms"].as_u64(),
                cost_usd: v["total_cost_usd"].as_f64(),
                input_tokens: input,
                output_tokens: usage["output_tokens"].as_u64(),
            });
            match v["subtype"].as_str() {
                Some("success") | None => {}
                Some(other) => out.push(Event::Failed { message: other.to_owned() }),
            }
            Some(out)
        }
        _ => None,
    }
}

fn codex(v: &Value) -> Option<Vec<Event>> {
    let item = &v["item"];
    let named = |item: &Value| {
        let server = str_of(item, "server");
        let tool = str_of(item, "tool");
        if server.is_empty() || server == "penguin" { tool } else { format!("{server}.{tool}") }
    };
    match v["type"].as_str()? {
        "thread.started" | "turn.started" => Some(Vec::new()),
        "item.started" => match item["type"].as_str()? {
            "mcp_tool_call" => Some(vec![Event::Step { id: str_of(item, "id"), tool: named(item), args: item["arguments"].clone() }]),
            "agent_message" | "reasoning" | "todo_list" => Some(Vec::new()),
            // Codex's own tools (shell, web search, file changes …): named so the runner stops on them.
            other => Some(vec![Event::Step { id: str_of(item, "id"), tool: format!("codex.{other}"), args: Value::Null }]),
        },
        "item.completed" => match item["type"].as_str()? {
            "mcp_tool_call" => {
                let id = str_of(item, "id");
                let error = item["error"]["message"].as_str().or_else(|| item["error"].as_str());
                Some(match error {
                    // Codex's own refusal (the tool was not approved for this run): it never reached Penguin.
                    Some(message) if message.contains("requires approval") => vec![
                        Event::Denied { id: Some(id.clone()), tool: named(item) },
                        Event::StepDone { id, ok: false, text: cut(message, MAX_TEXT) },
                    ],
                    Some(message) => vec![Event::StepDone { id, ok: false, text: cut(message, MAX_TEXT) }],
                    None => {
                        let result = &item["result"];
                        let text = if result["content"].is_array() { text_of(&result["content"]) } else { text_of(result) };
                        vec![Event::StepDone { id, ok: item["status"] != "failed", text: cut(&text, MAX_TEXT) }]
                    }
                })
            }
            "agent_message" => {
                let text = str_of(item, "text");
                Some(if text.trim().is_empty() { Vec::new() } else { vec![Event::Said { text: cut(&text, MAX_ANSWER) }] })
            }
            "reasoning" => Some(Vec::new()),
            _ => None,
        },
        "turn.completed" => {
            let usage = &v["usage"];
            Some(vec![Event::Usage { turns: None, ms: None, cost_usd: None, input_tokens: usage["input_tokens"].as_u64(), output_tokens: usage["output_tokens"].as_u64() }])
        }
        "turn.failed" => Some(vec![Event::Failed { message: cut(&text_of(&v["error"]["message"]).to_string(), MAX_TEXT) }]),
        "error" => Some(vec![Event::Failed { message: cut(&str_of(v, "message"), MAX_TEXT) }]),
        _ => None,
    }
}
