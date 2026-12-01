//! 结构对比's own files: the owner picks the export (folder or .zip) and saves exports (Markdown / HTML / 补齐文件)
//! only where they chose in the system dialog, which Rust opens itself (no new capability). Nothing is written before
//! the owner chose; a 补齐 folder is always new (never overwrites). PDF: the system print panel (存储为 PDF).
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};

use tauri_plugin_dialog::{DialogExt, FilePath};

use super::{build, fill_files, Ignored, Report, Request};

/// The largest Markdown / HTML the page may save.
const MAX_TEXT: usize = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFill {
    pub dir: String,
    pub files: usize,
}

/// A bare file name (any folder part dropped) ending in `.ext` (`ext` empty: no extension added).
pub fn suggested(name: &str, ext: &str) -> String {
    let bare = Path::new(name.trim()).file_name().and_then(|n| n.to_str()).map(str::trim).filter(|n| !n.is_empty() && !n.starts_with('.')).unwrap_or("补齐清单");
    if ext.is_empty() || bare.to_lowercase().ends_with(&format!(".{ext}")) {
        bare.to_owned()
    } else {
        format!("{bare}.{ext}")
    }
}

/// Writes (create or replace) the file the owner chose: the system save dialog already asked before replacing.
pub fn write_text(path: &Path, text: &str) -> Result<(), String> {
    std::fs::write(path, text).map_err(|e| format!("WRITE_FAILED: could not write {}: {e}", path.display()))
}

/// One folder or file name, never a path (a site alias is the owner's text).
fn plain(name: &str) -> Result<&str, String> {
    let mut parts = Path::new(name).components();
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(_)), None) if !name.starts_with('.') && !name.contains(['/', '\\']) => Ok(name),
        _ => Err(format!("BAD_NAME: {name:?} cannot be a folder or file name")),
    }
}

/// Writes `site`'s 补齐 files into the new folder `dir` (`<dir>/<SITE>/<NAMESPACE>/<service>.json`, medusa format,
/// values empty). `dir` must not exist yet and no file is ever replaced. Returns how many files were written.
pub fn write_fill(dir: &Path, site: &str, report: &Report) -> Result<usize, String> {
    let failed = |p: &Path, e: std::io::Error| format!("WRITE_FAILED: could not write {}: {e}", p.display());
    match std::fs::create_dir(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err("EXISTS: that folder already exists; pick another name".into()),
        other => other.map_err(|e| failed(dir, e))?,
    }
    let mut count = 0;
    for ns in &report.reports {
        let Some(sr) = ns.site_reports.iter().find(|s| s.site == site && !s.missing.is_empty()) else { continue };
        let folder = dir.join(plain(site)?).join(plain(&ns.namespace)?);
        std::fs::create_dir_all(&folder).map_err(|e| failed(&folder, e))?;
        for (service, body) in fill_files(sr) {
            let path = folder.join(format!("{}.json", plain(&service)?));
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path).map_err(|e| failed(&path, e))?;
            file.write_all(body.as_bytes()).map_err(|e| failed(&path, e))?;
            count += 1;
        }
    }
    Ok(count)
}

/// Refused before any dialog: the base itself, a site not in the export, or a site that lacks nothing.
pub fn fill_site_check(report: &Report, site: &str) -> Result<(), String> {
    if site == report.base || !report.sites.iter().any(|s| s == site) {
        return Err(format!("UNKNOWN_SITE: {site} is not a site to fill against base {} (sites: {})", report.base, report.sites.join(", ")));
    }
    let missing = report.reports.iter().flat_map(|n| &n.site_reports).any(|s| s.site == site && !s.missing.is_empty());
    if !missing {
        return Err(format!("NOTHING_MISSING: {site} lacks no key of {}", report.base));
    }
    Ok(())
}

// --- the system dialogs (thin wrappers) ---------------------------------------------------------

type Sender = tokio::sync::oneshot::Sender<Option<FilePath>>;

/// Opens a dialog (`open` gets the callback) and waits for the owner. None: closed.
async fn chosen(open: impl FnOnce(Box<dyn FnOnce(Option<FilePath>) + Send>)) -> Result<Option<PathBuf>, String> {
    let (sender, receiver): (Sender, _) = tokio::sync::oneshot::channel();
    open(Box::new(move |path| {
        let _ = sender.send(path);
    }));
    let Some(path) = receiver.await.map_err(|_| "INTERNAL: the file dialog closed unexpectedly".to_string())? else { return Ok(None) };
    path.into_path().map(Some).map_err(|e| format!("BAD_PATH: not a local file: {e}"))
}

fn text_of(path: &Path) -> Result<String, String> {
    path.to_str().map(str::to_owned).ok_or_else(|| format!("BAD_PATH: {} is not valid text", path.display()))
}

/// The owner picks the export: a folder (`zip` false) or a .zip. None: cancelled.
#[tauri::command]
pub async fn config_structure_pick(app: tauri::AppHandle, zip: bool) -> Result<Option<String>, String> {
    let dialog = app.dialog().file();
    let path = if zip { chosen(|done| dialog.add_filter("ZIP", &["zip"]).pick_file(done)).await? } else { chosen(|done| dialog.pick_folder(done)).await? };
    path.as_deref().map(text_of).transpose()
}

/// Saves the Markdown or HTML export where the owner chose. Returns the path, or None when cancelled.
#[tauri::command]
pub async fn config_structure_save_text(app: tauri::AppHandle, default_name: String, kind: String, text: String) -> Result<Option<String>, String> {
    let filter = match kind.as_str() {
        "md" => "Markdown",
        "html" => "HTML",
        _ => return Err(format!("BAD_KIND: {kind:?} is md or html")),
    };
    if text.len() > MAX_TEXT {
        return Err("SAVE_TOO_LARGE: the file to save is over 20 MB".into());
    }
    let name = suggested(&default_name, &kind);
    let dialog = app.dialog().file().add_filter(filter, &[kind.as_str()]).set_file_name(name);
    let Some(path) = chosen(|done| dialog.save_file(done)).await? else { return Ok(None) };
    let saved = text_of(&path)?;
    tauri::async_runtime::spawn_blocking(move || write_text(&path, &text)).await.map_err(|_| "INTERNAL: the save stopped unexpectedly".to_string())??;
    Ok(Some(saved))
}

/// Recomputes the report and saves `site`'s 补齐 files into a new folder the owner names. None: cancelled.
#[tauri::command]
pub async fn config_structure_save_fill(
    app: tauri::AppHandle,
    path: String,
    base: Option<String>,
    aliases: Option<BTreeMap<String, String>>,
    ignored: Option<Vec<Ignored>>,
    site: String,
    default_name: String,
) -> Result<Option<SavedFill>, String> {
    let req = Request { path, base, aliases: aliases.unwrap_or_default(), ignored: ignored.unwrap_or_default() };
    let report = tauri::async_runtime::spawn_blocking(move || build(&req)).await.map_err(|_| "INTERNAL: the report stopped unexpectedly".to_string())??;
    fill_site_check(&report, &site)?;
    let dialog = app.dialog().file().set_file_name(suggested(&default_name, ""));
    let Some(dir) = chosen(|done| dialog.save_file(done)).await? else { return Ok(None) };
    let shown = text_of(&dir)?;
    let files = tauri::async_runtime::spawn_blocking(move || write_fill(&dir, &site, &report)).await.map_err(|_| "INTERNAL: the save stopped unexpectedly".to_string())??;
    Ok(Some(SavedFill { dir: shown, files }))
}

/// Opens the system print panel for this page (PDF ▸ 存储为 PDF asks where to save). An app command, so no
/// `core:webview:allow-print` permission is needed.
#[tauri::command]
pub fn config_structure_print(webview: tauri::Webview) -> Result<(), String> {
    webview.print().map_err(|e| format!("PRINT_FAILED: {e}"))
}
