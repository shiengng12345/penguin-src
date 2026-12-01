//! 配置结构对比: a read-only report on SRE's keys-only medusa exports (plan: docs/upgrade/config-structure-report-plan-2026-12-01.md).
//! The owner drops a folder or a .zip; Penguin compares every site's key structure against a base site the owner
//! picks and lists what each site must add (补齐). Each run reads only the export given: no history, nothing saved,
//! nothing written, no value ever kept or shown, `.git` never opened.

mod analyze;
mod files;
mod load;
#[cfg(test)]
mod tests;

pub use analyze::{Ignored, NamespaceReport, SiteReport};
pub use files::*;
pub use load::{load, Export, Layout};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Duration;

use crate::ai_bridge::{BridgeError, ConfirmSummary, ToolFuture, ToolHandler};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub layout: Layout,
    /// Every site found (aliases applied), in any namespace.
    pub sites: Vec<String>,
    /// Every namespace found.
    pub namespaces: Vec<String>,
    pub base: String,
    /// False when the caller gave no base: `base` is then just the first site alphabetically.
    pub base_chosen: bool,
    pub base_note: Option<String>,
    /// Folders that look like a short name of another site (A beside AP): asked about, never merged.
    pub rename_hints: Vec<RenameHint>,
    pub reports: Vec<NamespaceReport>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameHint {
    pub folder: String,
    pub maybe_site: String,
}

/// What the report is asked for: the UI command's and the MCP tool's arguments.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub path: String,
    #[serde(default)]
    pub base: Option<String>,
    /// Folder name → site, e.g. {"A": "AP"}.
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    #[serde(default)]
    pub ignored: Vec<Ignored>,
}

/// The report for a loaded export.
pub fn report(export: &Export, base: Option<&str>, aliases: &BTreeMap<String, String>, ignored: &[Ignored]) -> Result<Report, String> {
    let sites: Vec<String> = export.namespaces.values().flat_map(|s| s.keys().cloned()).collect::<BTreeSet<_>>().into_iter().collect();
    let namespaces: Vec<String> = export.namespaces.keys().cloned().collect();
    let (base, base_chosen, base_note) = match base {
        Some(b) if sites.iter().any(|s| s == b) => (b.to_string(), true, None),
        Some(b) => return Err(format!("UNKNOWN_BASE: site {b} is not in this export (sites: {})", sites.join(", "))),
        None => {
            let first = sites.first().cloned().unwrap_or_default();
            let note = format!("No base site chosen yet: compared against {first}, the first site alphabetically. Pick the base site.");
            (first, false, Some(note))
        }
    };
    let known: BTreeSet<&String> = sites.iter().chain(aliases.values()).collect();
    let rename_hints = export
        .unaliased
        .iter()
        .flat_map(|folder| known.iter().filter(move |site| short_for(folder, site)).map(move |site| RenameHint { folder: folder.clone(), maybe_site: (*site).clone() }))
        .collect();
    // A site with no folder for a namespace lacks all of it, so every site takes part in every namespace.
    let reports = export
        .namespaces
        .iter()
        .map(|(ns, ns_sites)| {
            let mut all = ns_sites.clone();
            for s in &sites {
                all.entry(s.clone()).or_default();
            }
            analyze::analyze(ns, &all, &base, ignored)
        })
        .collect();
    Ok(Report { layout: export.layout, sites, namespaces, base, base_chosen, base_note, rename_hints, reports })
}

/// `short` could be an abbreviation of `long`: same first letter, its letters in order, shorter (A → AP, NT → NPT).
fn short_for(short: &str, long: &str) -> bool {
    let (s, l) = (short.to_lowercase(), long.to_lowercase());
    if s.len() >= l.len() || s.chars().next() != l.chars().next() {
        return false;
    }
    let mut rest = l.chars();
    s.chars().all(|c| rest.any(|x| x == c))
}

/// Load and report in one step (the Tauri command and the MCP tool).
pub fn build(req: &Request) -> Result<Report, String> {
    report(&load(Path::new(&req.path), &req.aliases)?, req.base.as_deref(), &req.aliases, &req.ignored)
}

/// The 补齐 files for one site: service → pretty JSON (medusa format: one file per service, values empty).
pub fn fill_files(site: &SiteReport) -> BTreeMap<String, String> {
    site.missing.iter().map(|g| (g.service.clone(), serde_json::to_string_pretty(&g.fill).expect("a JSON value always serializes"))).collect()
}

/// Read-only: reads the dropped folder or .zip, writes nothing.
#[tauri::command]
pub async fn config_structure_report(path: String, base: Option<String>, aliases: Option<BTreeMap<String, String>>, ignored: Option<Vec<Ignored>>) -> Result<Report, String> {
    let req = Request { path, base, aliases: aliases.unwrap_or_default(), ignored: ignored.unwrap_or_default() };
    tauri::async_runtime::spawn_blocking(move || build(&req)).await.map_err(|_| "INTERNAL: the report stopped unexpectedly".to_string())?
}

// --- the MCP tool (same build(), read only) -----------------------------------------------------

pub const TOOL: &str = "config_structure_report";

fn schema() -> Value {
    let name = |text: &str| json!({ "type": "string", "minLength": 1, "maxLength": 200, "description": text });
    json!({
        "type": "object",
        "required": ["path"],
        "additionalProperties": false,
        "properties": {
            "path": { "type": "string", "minLength": 2, "maxLength": 4096, "description": "absolute path of the export folder or .zip (<SITE>/<NAMESPACE>/<service>.json, or one site or one namespace folder); must hold keys only" },
            "base": name("the site every other site is compared against (the owner's pick); without it the first site alphabetically, and baseNote says so"),
            "aliases": { "type": "object", "maxProperties": 100, "additionalProperties": name("the site this folder is"), "description": "folder name → site, e.g. {\"A\": \"AP\"}; only when the owner said so" },
            "ignored": {
                "type": "array",
                "maxItems": 5000,
                "description": "不用补 marks: keys (or whole services) the owner said need not be added; left out of missing",
                "items": {
                    "type": "object",
                    "required": ["service"],
                    "additionalProperties": false,
                    "properties": {
                        "site": name("only on this site (after aliases); without it on every site"),
                        "service": name("the service file's name without .json"),
                        "path": { "type": "array", "maxItems": 64, "items": name("one key name of the path"), "description": "the key path (or a block above keys); without it the whole service" }
                    }
                }
            }
        }
    })
}

struct Tool;

impl ToolHandler for Tool {
    fn call(&self, args: Value) -> ToolFuture {
        Box::pin(async move {
            let req: Request = serde_json::from_value(args).map_err(|e| BridgeError::invalid(crate::ai_bridge::redact::scrub_text(&e.to_string())))?;
            let summary = ConfirmSummary {
                title: "配置结构对比".to_owned(),
                target: req.path.clone(),
                operation: "read the export's key names only (no values), compare sites against the base; writes nothing".to_owned(),
                payload_preview: serde_json::to_string_pretty(&json!({ "path": req.path, "base": req.base })).unwrap_or_default(),
                ..Default::default()
            };
            crate::ai_bridge::authorize(&crate::ops::tools::OPS_INVESTIGATE, None, None, summary).await?;
            let report = tauri::async_runtime::spawn_blocking(move || build(&req)).await.map_err(|_| BridgeError::internal("the report stopped unexpectedly"))?.map_err(|e| {
                // "CODE: message" from the engine; never carries a value.
                let (code, text) = e.split_once(": ").unwrap_or(("FAILED", e.as_str()));
                BridgeError::new(code, text, text, false)
            })?;
            serde_json::to_value(&report).map_err(|e| BridgeError::internal(e.to_string()))
        })
    }
    fn description(&self) -> &'static str {
        "Use when asked what config keys a site is missing compared with another site, from an SRE keys-only medusa export (配置结构对比 / 补齐): reads the folder or .zip given (<SITE>/<NAMESPACE>/<service>.json; .git and hidden folders never opened) and compares every site against base. Per namespace: siteReports, one per non-base site: missing (by service, most keys first; wholeService; items with wholeBlock folding a whole top-level key and keyCount; fill = the service's 补齐 JSON with empty values), ignoredTotal (不用补 marks), extra (keys only that site has), idKeyed (numeric platform-id keys, apart); nearDuplicates (case / underscore / one letter; numbered series excluded), shapeDifferences (string vs list vs object), keyCounts and totals. renameHints: a folder that looks like a short name of a site (A beside AP); ask the owner, never assume. Key names and shapes only: a file holding any value is refused whole (NOT_KEYS_ONLY) without showing it. Limits: 2000 files, 5 MB each, 50 MB in all. Read only: nothing is saved or written. The owner's base, aliases and 不用补 marks: settings_structure_report_get."
    }
    fn input_schema(&self) -> Value {
        schema()
    }
    fn ui_command(&self) -> &'static str {
        TOOL
    }
    fn example_args(&self) -> Value {
        json!({ "path": "/tmp/penguin-example/medusa-export", "base": "CP", "aliases": { "A": "AP" }, "ignored": [{ "site": "AP", "service": "task" }] })
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(60)
    }
}

/// Registers the tool on the AI bridge (`ops::tools::register` calls it, as it does the composites).
pub fn register() {
    crate::ai_bridge::register_tool(TOOL, crate::ops::tools::OPS_INVESTIGATE, Tool);
}
