//! The report of one run: read from the agent's final JSON block, then checked by Penguin. The agent's words are
//! data: every field is bounded and cleaned, a link is kept only as a penguin:// link, a conclusion without
//! evidence is "insufficient", and when Penguin saw the data was incomplete no conclusion stays "confirmed".
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai_bridge::clean_text;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub text: String,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub link: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub key: String,
    /// P0 … P3
    pub severity: String,
    pub module: String,
    pub title: String,
    pub evidence: Vec<Evidence>,
    /// confirmed | likely | insufficient
    pub certainty: String,
    pub suggestion: String,
    /// Against the previous run of the same template and site · environment: new | still | fixed (None: no previous).
    #[serde(default)]
    pub compare: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    /// rollback | restart_pod | rerun_jenkins | send_lark: only opens Penguin's own confirm popup.
    pub action: String,
    pub label: String,
    pub reason: String,
    /// What it acts on, as the agent names it: the Argo CD app to roll back, the Jenkins job to run again. The popup
    /// reads it again and the owner confirms there; empty when the agent did not say.
    #[serde(default)]
    pub target: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub summary: String,
    pub findings: Vec<Finding>,
    /// What Penguin itself saw missing (a cut answer, an unread page, a cache, a source that failed, a limit hit).
    pub incomplete: Vec<String>,
    pub drafts: Vec<Draft>,
    #[serde(default)]
    pub started_at: Option<String>,
    /// The agent's answer had the JSON block.
    pub parsed: bool,
    /// The run compared with this earlier run.
    #[serde(default)]
    pub previous_run: Option<String>,
}

const SEVERITIES: [&str; 4] = ["P0", "P1", "P2", "P3"];
const CERTAINTIES: [&str; 3] = ["confirmed", "likely", "insufficient"];
const MODULES: [&str; 6] = ["argocd", "grafana", "sls", "jenkins", "broker", "other"];
const DRAFTS: [&str; 4] = ["rollback", "restart_pod", "rerun_jenkins", "send_lark"];

fn text(v: &Value, key: &str, max: usize) -> String {
    clean_text(&super::redact(v.get(key).and_then(Value::as_str).unwrap_or_default()), max, true).trim().to_owned()
}

fn one_of(value: &str, allowed: &[&str], fallback: &str) -> String {
    let v = value.trim();
    allowed.iter().find(|a| a.eq_ignore_ascii_case(v)).unwrap_or(&fallback).to_string()
}

/// The pages a report may link to: the read views of the systems it looked at. A link to a page that sends or saves
/// (bots, REST, Client, Broker) is dropped, even pre-filled for the owner to confirm: the agent read untrusted text.
const LINK_PAGES: [&str; 4] = ["penguin://open/sls?", "penguin://open/grafana?", "penguin://open/jenkins?", "penguin://open/argocd?"];

/// A penguin:// link to a read page, with no space, quote or control character, at most 2 KiB; anything else is dropped.
pub fn safe_link(link: &str) -> Option<String> {
    let link = link.trim();
    (LINK_PAGES.iter().any(|p| link.starts_with(p)) && link.len() <= 2048 && !link.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>' | '`')))
        .then(|| super::redact(link))
        .filter(|l| !l.contains(crate::ai_bridge::redact::REDACTED))
}

/// The last ```json block of the agent's answer (or the whole answer when it is JSON).
fn json_block(answer: &str) -> Option<Value> {
    let mut found = None;
    let mut rest = answer;
    while let Some(start) = rest.find("```json") {
        let body = &rest[start + 7..];
        let Some(end) = body.find("```") else { break };
        if let Ok(v) = serde_json::from_str::<Value>(body[..end].trim()) {
            found = Some(v);
        }
        rest = &body[end + 3..];
    }
    found.or_else(|| serde_json::from_str::<Value>(answer.trim()).ok()).filter(Value::is_object)
}

fn key_of(module: &str, title: &str) -> String {
    format!("{module}:{}", title.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" "))
}

/// The report from the agent's final answer and what Penguin saw missing.
pub fn build(answer: Option<&str>, incomplete: Vec<String>) -> Report {
    let mut report = Report { incomplete, ..Report::default() };
    let Some(v) = answer.and_then(json_block) else {
        report.incomplete.push("Agent 没有给出能读的报告（没有 JSON 结果）".into());
        return report;
    };
    report.parsed = true;
    report.summary = text(&v, "summary", 400);
    report.started_at = Some(text(&v, "startedAt", 80)).filter(|s| !s.is_empty());
    for f in v["findings"].as_array().into_iter().flatten().take(100) {
        let module = one_of(&text(f, "module", 20), &MODULES, "other");
        let title = text(f, "title", 300);
        if title.is_empty() {
            continue;
        }
        let evidence: Vec<Evidence> = f["evidence"]
            .as_array()
            .into_iter()
            .flatten()
            .take(10)
            .filter_map(|e| {
                let item = Evidence {
                    text: if e.is_string() { clean_text(&super::redact(e.as_str().unwrap_or_default()), 600, true) } else { text(e, "text", 600) },
                    request_id: Some(text(e, "requestId", 120)).filter(|s| !s.is_empty()),
                    link: e.get("link").and_then(Value::as_str).and_then(safe_link),
                };
                (!item.text.is_empty() || item.request_id.is_some() || item.link.is_some()).then_some(item)
            })
            .collect();
        let mut certainty = one_of(&text(f, "certainty", 20), &CERTAINTIES, "insufficient");
        if evidence.is_empty() {
            certainty = "insufficient".into();
        }
        let key = Some(text(f, "key", 160)).filter(|k| !k.is_empty()).unwrap_or_else(|| key_of(&module, &title));
        report.findings.push(Finding {
            key,
            severity: one_of(&text(f, "severity", 4), &SEVERITIES, "P3"),
            module,
            title,
            evidence,
            certainty,
            suggestion: text(f, "suggestion", 600),
            compare: None,
        });
    }
    report.drafts = v["drafts"]
        .as_array()
        .into_iter()
        .flatten()
        .take(6)
        .filter_map(|d| {
            let action = text(d, "action", 20);
            DRAFTS.contains(&action.as_str()).then(|| Draft { action, label: text(d, "label", 60), reason: text(d, "reason", 300), target: text(d, "target", 200) })
        })
        .collect();
    downgrade(&mut report);
    report
}

/// Incomplete data: no conclusion is "confirmed" (it becomes "likely").
pub fn downgrade(report: &mut Report) {
    if report.incomplete.is_empty() {
        return;
    }
    for f in &mut report.findings {
        if f.certainty == "confirmed" {
            f.certainty = "likely".into();
        }
    }
}

/// Marks each finding new / still against the previous report and adds the previous ones not seen now as fixed.
/// An incomplete run cannot say something is fixed: those are left out (the yellow block says the data is partial).
pub fn compare(report: &mut Report, previous: Option<(&str, &Report)>) {
    let Some((run_id, prev)) = previous else { return };
    report.previous_run = Some(run_id.to_owned());
    for f in &mut report.findings {
        f.compare = Some(if prev.findings.iter().any(|p| p.key == f.key && p.compare.as_deref() != Some("fixed")) { "still" } else { "new" }.into());
    }
    if !report.incomplete.is_empty() || !report.parsed {
        return;
    }
    let fixed: Vec<Finding> = prev
        .findings
        .iter()
        .filter(|p| p.compare.as_deref() != Some("fixed") && !report.findings.iter().any(|f| f.key == p.key))
        .map(|p| Finding { compare: Some("fixed".into()), ..p.clone() })
        .collect();
    report.findings.extend(fixed);
}
