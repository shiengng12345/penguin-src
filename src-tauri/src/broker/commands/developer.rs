//! Phase D developer UX commands.
//!
//! The webview constructs a narrow diagnostic document, but it is not a
//! trusted security boundary. This command performs a second recursive
//! redaction immediately before writing a user-selected file. It deliberately
//! accepts JSON rather than a Rust mirror of every UI-only diagnostic type so
//! old clients can still export while the final output passes a second
//! denylist-based structural sanitizer and text redaction boundary. The
//! TypeScript builder narrows the document shape; Rust remains authoritative
//! for removing sensitive keys before preview or persistence.

use disarm::api::{normalize_confusables, TargetScript};
use regex::{Captures, Regex, RegexBuilder};
use serde::de::{self, DeserializeSeed, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{value::RawValue, Map, Value};
use std::borrow::Cow;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use tauri_plugin_dialog::DialogExt;
use unicode_normalization::UnicodeNormalization;

const MAX_DIAGNOSTIC_DEFAULT_NAME_CHARS: usize = 255;
const MAX_DIAGNOSTIC_DOCUMENT_BYTES: usize = 1 * 1024 * 1024;
const MAX_DIAGNOSTIC_DOCUMENT_DEPTH: usize = 32;
const MAX_DIAGNOSTIC_DOCUMENT_NODES: usize = 10_000;
const MAX_DIAGNOSTIC_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct NormalizedSensitiveKey<'a>(Cow<'a, str>);

impl AsRef<str> for NormalizedSensitiveKey<'_> {
    fn as_ref(&self) -> &str {
        self.0.as_ref()
    }
}

// Deliberately finite, high-confidence aliases; this is not a general
// transliterator for every language or script. The detector does not claim
// coverage for arbitrary translations, leetspeak, or every homoglyph. This
// is a redaction denylist: false negatives can preserve secret-bearing fields,
// while false positives only omit diagnostic metadata. Every new alias should
// add an exact positive test and a benign-boundary regression.
const LOCALIZED_EXACT_KEYS: &[&str] = &[
    "пароль",       // Russian
    "mật_khẩu",     // Vietnamese
    "mật khẩu",     // Vietnamese with a space
    "şifre",        // Turkish
    "hasło",        // Polish
    "mot_de_passe", // French
    "mot de passe", // French with spaces
    "contraseña",   // Spanish
    "senha",        // Portuguese
    "密码",         // Simplified Chinese
    "密碼",         // Traditional Chinese
    "비밀번호",     // Korean
    "パスワード",   // Japanese
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticExportRequest {
    pub default_name: String,
    #[serde(default)]
    pub format: Option<String>,
    pub document: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticPreviewRequest {
    #[serde(default)]
    pub format: Option<String>,
    pub document: Box<RawValue>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticExportResult {
    pub path: Option<String>,
    pub format: String,
    pub bytes: usize,
    pub cancelled: bool,
}

#[tauri::command]
pub async fn broker_export_diagnostics<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: DiagnosticExportRequest,
) -> Result<DiagnosticExportResult, String> {
    let document = parse_diagnostic_document(request.document.get())?;
    let requested_format = request
        .format
        .as_deref()
        .map(normalize_requested_format)
        .transpose()?;
    let default_name = sanitize_default_name(&request.default_name);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Export Penguin Pulsar diagnostic")
        .set_file_name(default_name)
        .add_filter("JSON diagnostic", &["json"])
        .add_filter("Markdown diagnostic", &["md"])
        .save_file(move |path| {
            let _ = sender.send(path);
        });

    let Some(file_path) = receiver
        .await
        .map_err(|_| "diagnostic export dialog was closed unexpectedly".to_string())?
    else {
        return finalize_diagnostic_export_with_expected_format(None, &document, requested_format);
    };
    let path = file_path
        .into_path()
        .map_err(|error| format!("diagnostic export path is not a local file: {error}"))?;
    finalize_diagnostic_export_with_expected_format(Some(path), &document, requested_format)
}

/// Renders the exact bytes that the native save path will persist. Keeping
/// preview behind the same Rust sanitizer/renderer prevents the webview from
/// showing a document that differs from the artifact written to disk.
#[tauri::command]
pub fn broker_preview_diagnostics(request: DiagnosticPreviewRequest) -> Result<String, String> {
    let document = parse_diagnostic_document(request.document.get())?;
    let format = request
        .format
        .as_deref()
        .map(normalize_requested_format)
        .transpose()?
        .unwrap_or("json");
    render_sanitized_diagnostic(format, &document)
}

fn normalize_requested_format(value: &str) -> Result<&'static str, String> {
    match value {
        "json" => Ok("json"),
        "markdown" => Ok("markdown"),
        _ => Err("diagnostic export format must be json or markdown".to_string()),
    }
}

fn sanitize_default_name(value: &str) -> String {
    let name: String = value
        .trim()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '-'
            }
        })
        .collect();
    let extension = if name.ends_with(".md") {
        ".md"
    } else {
        ".json"
    };
    let stem = name
        .strip_suffix(".md")
        .or_else(|| name.strip_suffix(".json"))
        .unwrap_or(&name);
    let max_stem_chars = MAX_DIAGNOSTIC_DEFAULT_NAME_CHARS.saturating_sub(extension.len());
    let bounded_stem: String = stem.chars().take(max_stem_chars).collect();
    let mut bounded = format!("{bounded_stem}{extension}");
    if bounded == extension {
        bounded = "pulsar-diagnostic.json".to_string();
    }
    bounded
}

fn validate_selected_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("diagnostic export path must be absolute".to_string());
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("diagnostic export path may not contain parent traversal".to_string());
    }
    if fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("diagnostic export path may not be a symbolic link".to_string());
    }
    Ok(())
}

fn format_for_path(path: &Path) -> Result<String, String> {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("json") => Ok("json".to_string()),
        Some("md") => Ok("markdown".to_string()),
        _ => Err("choose a .json or .md diagnostic export file".to_string()),
    }
}

fn finalize_diagnostic_export_with_expected_format(
    file_path: Option<PathBuf>,
    document: &Value,
    expected_format: Option<&str>,
) -> Result<DiagnosticExportResult, String> {
    let Some(path) = file_path else {
        return Ok(DiagnosticExportResult {
            path: None,
            format: expected_format.unwrap_or("json").to_string(),
            bytes: 0,
            cancelled: true,
        });
    };
    validate_selected_path(&path)?;
    let format = format_for_path(&path)?;
    if let Some(expected_format) = expected_format {
        if format != expected_format {
            return Err(format!(
                "selected diagnostic extension does not match requested {expected_format} format"
            ));
        }
    }
    let bytes = write_sanitized_diagnostic(&path, &format, document)?;

    Ok(DiagnosticExportResult {
        path: Some(path.to_string_lossy().to_string()),
        format,
        bytes,
        cancelled: false,
    })
}

trait DiagnosticOutput {
    fn write_all(&mut self, content: &[u8]) -> std::io::Result<()>;
    fn sync_all(&mut self) -> std::io::Result<()>;
}

impl DiagnosticOutput for File {
    fn write_all(&mut self, content: &[u8]) -> std::io::Result<()> {
        Write::write_all(self, content)
    }

    fn sync_all(&mut self) -> std::io::Result<()> {
        File::sync_all(self)
    }
}

fn persist_diagnostic_content<O: DiagnosticOutput>(
    output: &mut O,
    content: &str,
) -> Result<usize, String> {
    output
        .write_all(content.as_bytes())
        .map_err(|error| format!("could not write diagnostic export: {error}"))?;
    output
        .sync_all()
        .map_err(|error| format!("could not flush diagnostic export: {error}"))?;
    Ok(content.len())
}

fn write_sanitized_diagnostic(
    path: &Path,
    format: &str,
    document: &Value,
) -> Result<usize, String> {
    let content = render_sanitized_diagnostic(format, document)?;

    let mut file = open_diagnostic_file(path)?;
    persist_diagnostic_content(&mut file, &content)
}

fn render_sanitized_diagnostic(format: &str, document: &Value) -> Result<String, String> {
    validate_diagnostic_document(document)?;
    let sanitized = sanitize_document(document);
    let json = serde_json::to_string_pretty(&sanitized).map_err(|error| error.to_string())?;
    let content = if format == "markdown" {
        let fence = markdown_code_fence(&json);
        format!(
            "# Penguin Pulsar Developer Diagnostic\n\nGenerated by the trusted Rust export boundary.\n\n{fence}json\n{json}\n{fence}\n"
        )
    } else if format == "json" {
        format!("{json}\n")
    } else {
        return Err("diagnostic export format must be json or markdown".to_string());
    };
    validate_rendered_output(&content)?;
    Ok(content)
}

#[cfg(unix)]
fn open_diagnostic_file(path: &Path) -> Result<File, String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let Some(file_name) = path.file_name() else {
        return Err("diagnostic export path must end in a file name".to_string());
    };
    let parent = path
        .parent()
        .ok_or_else(|| "diagnostic export path must have a parent directory".to_string())?;
    let canonical_parent = parent.canonicalize().map_err(|error| {
        format!("could not resolve diagnostic export parent directory: {error}")
    })?;
    let resolved_path = canonical_parent.join(file_name);
    let components: Vec<_> = resolved_path.components().collect();
    if components.len() < 2 || !matches!(components.first(), Some(std::path::Component::RootDir)) {
        return Err("diagnostic export path must be an absolute file path".to_string());
    }

    let root = CString::new("/").expect("root path has no NUL byte");
    let root_fd = unsafe {
        libc::open(
            root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )
    };
    if root_fd < 0 {
        return Err(format!(
            "could not open diagnostic export root: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut directory = unsafe { File::from_raw_fd(root_fd) };

    for component in &components[1..components.len() - 1] {
        let std::path::Component::Normal(name) = component else {
            return Err("diagnostic export path contains an unsupported component".to_string());
        };
        let name = CString::new(name.as_bytes())
            .map_err(|_| "diagnostic export path contains a NUL byte".to_string())?;
        let directory_fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
            )
        };
        if directory_fd < 0 {
            return Err(format!(
                "could not open diagnostic export directory: {}",
                std::io::Error::last_os_error()
            ));
        }
        directory = unsafe { File::from_raw_fd(directory_fd) };
    }

    let Some(std::path::Component::Normal(name)) = components.last() else {
        return Err("diagnostic export path must end in a file name".to_string());
    };
    let name = CString::new(name.as_bytes())
        .map_err(|_| "diagnostic export path contains a NUL byte".to_string())?;
    let file_fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
            0o600,
        )
    };
    if file_fd < 0 {
        return Err(format!(
            "could not open diagnostic export: {}",
            std::io::Error::last_os_error()
        ));
    }
    let file = unsafe { File::from_raw_fd(file_fd) };
    if !file
        .metadata()
        .map_err(|error| format!("could not inspect diagnostic export: {error}"))?
        .file_type()
        .is_file()
    {
        return Err("diagnostic export target must be a regular file".to_string());
    }
    if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } < 0 {
        return Err(format!(
            "could not restrict diagnostic export permissions: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(file)
}

#[cfg(not(unix))]
#[cfg(not(windows))]
fn open_diagnostic_file(path: &Path) -> Result<File, String> {
    let _ = path;
    Err("diagnostic export writer is unsupported on this platform".to_string())
}

#[cfg(windows)]
fn open_diagnostic_file(path: &Path) -> Result<File, String> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    let parent = path
        .parent()
        .ok_or_else(|| "diagnostic export path must have a parent directory".to_string())?;
    let mut ancestors = Vec::new();
    let mut current = parent.to_path_buf();
    loop {
        ancestors.push(current.clone());
        let Some(next) = current.parent() else {
            break;
        };
        if next == current {
            break;
        }
        current = next.to_path_buf();
    }

    for ancestor in ancestors.into_iter().rev() {
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(&ancestor)
            .map_err(|error| format!("could not open diagnostic export directory: {error}"))?;
        if directory
            .metadata()
            .map_err(|error| format!("could not inspect diagnostic export directory: {error}"))?
            .file_attributes()
            & FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(
                "diagnostic export path may not traverse a Windows reparse point".to_string(),
            );
        }
    }

    let mut options = OpenOptions::new();
    options
        .write(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err("diagnostic export path may not be a Windows reparse point".to_string());
            }
            options.truncate(true);
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            options.create_new(true);
        }
        Err(error) => {
            return Err(format!("could not inspect diagnostic export path: {error}"));
        }
    }

    let file = options
        .open(path)
        .map_err(|error| format!("could not open diagnostic export: {error}"))?;
    if file
        .metadata()
        .map_err(|error| format!("could not inspect diagnostic export: {error}"))?
        .file_attributes()
        & FILE_ATTRIBUTE_REPARSE_POINT
        != 0
    {
        return Err("diagnostic export path may not be a Windows reparse point".to_string());
    }
    Ok(file)
}

fn validate_rendered_output(content: &str) -> Result<usize, String> {
    if content.len() > MAX_DIAGNOSTIC_OUTPUT_BYTES {
        return Err(format!(
            "diagnostic export exceeds the {}-byte output limit",
            MAX_DIAGNOSTIC_OUTPUT_BYTES
        ));
    }
    Ok(content.len())
}

/// Bound the raw IPC JSON before deserializing it into an owned Value. The
/// parsed value is then checked again for shape, depth and node count.
fn parse_diagnostic_document(raw: &str) -> Result<Value, String> {
    if raw.len() > MAX_DIAGNOSTIC_DOCUMENT_BYTES {
        return Err(format!(
            "diagnostic document exceeds the {}-byte input limit",
            MAX_DIAGNOSTIC_DOCUMENT_BYTES
        ));
    }
    validate_raw_document_depth(raw)?;
    validate_raw_document_budget(raw)?;
    let document: Value = serde_json::from_str(raw)
        .map_err(|error| format!("diagnostic document is not valid JSON: {error}"))?;
    validate_diagnostic_document(&document)?;
    Ok(document)
}

/// Apply the depth bound before serde_json constructs an owned Value. This is
/// intentionally only a lexical preflight: serde_json remains responsible for
/// JSON grammar, string escapes, numbers, and the final object-shape check.
/// Ignoring brackets inside strings prevents a broker-controlled diagnostic
/// message such as `"[not-a-container]"` from consuming the structural budget.
fn validate_raw_document_depth(raw: &str) -> Result<(), String> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;

    for byte in raw.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }

        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > MAX_DIAGNOSTIC_DOCUMENT_DEPTH {
                    return Err(format!(
                        "diagnostic document exceeds the maximum depth of {}",
                        MAX_DIAGNOSTIC_DOCUMENT_DEPTH
                    ));
                }
            }
            b'}' | b']' => {
                if depth == 0 {
                    return Err("diagnostic document has unbalanced closing delimiters".to_string());
                }
                depth -= 1;
            }
            _ => {}
        }
    }

    Ok(())
}

struct RawDocumentBudget {
    nodes: usize,
}

struct RawDocumentBudgetSeed<'a> {
    budget: &'a mut RawDocumentBudget,
    depth: usize,
}

impl<'de> DeserializeSeed<'de> for RawDocumentBudgetSeed<'_> {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        self.budget.deserialize_value(deserializer, self.depth)
    }
}

struct RawDocumentVisitor<'a> {
    budget: &'a mut RawDocumentBudget,
    depth: usize,
}

impl<'de> Visitor<'de> for RawDocumentVisitor<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a bounded JSON value")
    }

    fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
    where
        M: MapAccess<'de>,
    {
        while map.next_key::<IgnoredAny>()?.is_some() {
            map.next_value_seed(RawDocumentBudgetSeed {
                budget: self.budget,
                depth: self.depth + 1,
            })?;
        }
        Ok(())
    }

    fn visit_seq<S>(self, mut sequence: S) -> Result<Self::Value, S::Error>
    where
        S: SeqAccess<'de>,
    {
        while sequence
            .next_element_seed(RawDocumentBudgetSeed {
                budget: self.budget,
                depth: self.depth + 1,
            })?
            .is_some()
        {}
        Ok(())
    }

    fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_str<E>(self, _value: &str) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_borrowed_str<E>(self, _value: &'de str) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_string<E>(self, _value: String) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(())
    }
}

impl RawDocumentBudget {
    fn deserialize_value<'de, D>(&mut self, deserializer: D, depth: usize) -> Result<(), D::Error>
    where
        D: Deserializer<'de>,
    {
        if depth > MAX_DIAGNOSTIC_DOCUMENT_DEPTH {
            return Err(D::Error::custom(format!(
                "diagnostic document exceeds the maximum depth of {}",
                MAX_DIAGNOSTIC_DOCUMENT_DEPTH
            )));
        }
        self.nodes = self.nodes.saturating_add(1);
        if self.nodes > MAX_DIAGNOSTIC_DOCUMENT_NODES {
            return Err(D::Error::custom(format!(
                "diagnostic document exceeds the {}-node count limit",
                MAX_DIAGNOSTIC_DOCUMENT_NODES
            )));
        }
        deserializer.deserialize_any(RawDocumentVisitor {
            budget: self,
            depth,
        })
    }
}

fn validate_raw_document_budget(raw: &str) -> Result<(), String> {
    let mut budget = RawDocumentBudget { nodes: 0 };
    let mut deserializer = serde_json::Deserializer::from_str(raw);
    budget
        .deserialize_value(&mut deserializer, 0)
        .map_err(|error| {
            let message = error.to_string();
            if message.starts_with("diagnostic document exceeds") {
                message
            } else {
                format!("diagnostic document is not valid JSON: {message}")
            }
        })?;
    deserializer
        .end()
        .map_err(|error| format!("diagnostic document is not valid JSON: {error}"))
}

/// Validate the parsed untrusted IPC value before recursive sanitization. The
/// walk is iterative so a maliciously deep JSON value is rejected without
/// first recursing through it and risking a Rust stack overflow.
fn validate_diagnostic_document(document: &Value) -> Result<(), String> {
    if !document.is_object() {
        return Err("diagnostic document must be a JSON object".to_string());
    }

    let input_bytes = serde_json::to_vec(document)
        .map_err(|error| format!("could not measure diagnostic document: {error}"))?
        .len();
    if input_bytes > MAX_DIAGNOSTIC_DOCUMENT_BYTES {
        return Err(format!(
            "diagnostic document exceeds the {}-byte input limit",
            MAX_DIAGNOSTIC_DOCUMENT_BYTES
        ));
    }

    let mut stack = vec![(document, 0usize)];
    let mut nodes = 0usize;
    while let Some((value, depth)) = stack.pop() {
        nodes += 1;
        if nodes > MAX_DIAGNOSTIC_DOCUMENT_NODES {
            return Err(format!(
                "diagnostic document exceeds the {}-node count limit",
                MAX_DIAGNOSTIC_DOCUMENT_NODES
            ));
        }
        if depth > MAX_DIAGNOSTIC_DOCUMENT_DEPTH {
            return Err(format!(
                "diagnostic document exceeds the maximum depth of {}",
                MAX_DIAGNOSTIC_DOCUMENT_DEPTH
            ));
        }

        match value {
            Value::Object(object) => {
                stack.extend(object.values().map(|child| (child, depth + 1)));
            }
            Value::Array(values) => {
                stack.extend(values.iter().map(|child| (child, depth + 1)));
            }
            _ => {}
        }
    }
    Ok(())
}

fn sanitize_document(value: &Value) -> Value {
    sanitize_value(value)
}

// This is intentionally a denylist, not a claim that arbitrary JSON is safe:
// unknown keys are retained so ordinary diagnostic metadata is not silently
// lost. Any newly introduced credential-bearing key must be added here, while
// the TypeScript builder remains the structural shape-narrowing boundary.
fn sanitize_value(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut sanitized = Map::new();
            for (name, child) in object {
                if is_sensitive_key(name) {
                    // Omit secret-bearing fields rather than retaining a
                    // placeholder that could be mistaken for evidence.
                    continue;
                }
                sanitized.insert(redact_text(name), sanitize_value(child));
            }
            Value::Object(sanitized)
        }
        Value::Array(values) => Value::Array(values.iter().map(sanitize_value).collect()),
        Value::String(text) => Value::String(redact_text(text)),
        _ => value.clone(),
    }
}

fn markdown_code_fence(json: &str) -> String {
    let mut longest = 0;
    let mut current = 0;
    for character in json.chars() {
        if character == '`' {
            current += 1;
            longest = longest.max(current);
        } else {
            current = 0;
        }
    }
    "`".repeat(longest.max(2) + 1)
}

fn normalize_sensitive_key(key: &str) -> NormalizedSensitiveKey<'_> {
    if key.is_ascii() {
        // Preserve the existing ASCII separator/token semantics and avoid
        // TR39's intentional ASCII punctuation skeleton mappings on the hot
        // path (for example, `|` is a confusable source for `l`).
        return NormalizedSensitiveKey(Cow::Borrowed(key));
    }

    // NFKC catches compatibility forms such as fullwidth and mathematical
    // alphanumerics. Apply TR39 only to non-ASCII runs so an ASCII separator
    // remains a separator even when the surrounding key contains a homoglyph.
    // This also treats NFKC-produced ASCII punctuation (for example, a
    // fullwidth vertical bar) with the same separator semantics. The disarm
    // API is infallible for a concrete TargetScript, so there is no fail-open
    // error path for the denylist.
    let normalized: String = key.nfkc().collect();
    let mut output = String::with_capacity(normalized.len());
    let mut non_ascii_run = String::new();
    for character in normalized.chars() {
        if character.is_ascii() {
            if !non_ascii_run.is_empty() {
                output
                    .push_str(normalize_confusables(&non_ascii_run, TargetScript::Latin).as_ref());
                non_ascii_run.clear();
            }
            output.push(character);
        } else {
            non_ascii_run.push(character);
        }
    }
    if !non_ascii_run.is_empty() {
        output.push_str(normalize_confusables(&non_ascii_run, TargetScript::Latin).as_ref());
    }
    NormalizedSensitiveKey(Cow::Owned(output))
}

fn sensitive_key_tokens(key: &str) -> Vec<String> {
    let normalized = normalize_sensitive_key(key);
    sensitive_key_tokens_from_normalized(&normalized)
}

/// Tokenizes text that has already passed `normalize_sensitive_key`.
/// Production callers must normalize first; tests may pass arbitrary text to
/// verify the tokenizer's ASCII boundary and token-shape invariants directly.
fn sensitive_key_tokens_from_normalized(normalized: &NormalizedSensitiveKey<'_>) -> Vec<String> {
    tokenize_sensitive_key_text(normalized.as_ref())
}

fn tokenize_sensitive_key_text(text: &str) -> Vec<String> {
    let characters: Vec<char> = text.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();

    for (index, character) in characters.iter().copied().enumerate() {
        if !character.is_ascii_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }

        let previous = index.checked_sub(1).and_then(|value| characters.get(value));
        let next = index.checked_add(1).and_then(|value| characters.get(value));
        let camel_boundary = previous.is_some_and(|value| {
            (value.is_ascii_lowercase() && character.is_ascii_uppercase())
                || (value.is_ascii_digit() && character.is_ascii_alphabetic())
                || (value.is_ascii_uppercase()
                    && character.is_ascii_uppercase()
                    && next.is_some_and(|following| following.is_ascii_lowercase()))
        });
        if camel_boundary && !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
        current.push(character.to_ascii_lowercase());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn is_sensitive_key(key: &str) -> bool {
    let normalized_exact_key: String = key
        .nfkc()
        .flat_map(|character| character.to_lowercase())
        .collect();
    if LOCALIZED_EXACT_KEYS.contains(&normalized_exact_key.as_str()) {
        return true;
    }

    let tokens = sensitive_key_tokens(key);
    let joined = tokens.concat();
    const EXACT_KEYS: &[&str] = &[
        "payload",
        "secret",
        "token",
        "credential",
        "password",
        "passwd",
        "authorization",
        "proxyauthorization",
        "cookie",
        "headers",
        "raw",
        "url",
        "messagekey",
        "apikey",
        "jwt",
        "session",
        "dsn",
        "auth",
        "authparams",
    ];
    const SENSITIVE_TOKENS: &[&str] = &[
        "payload",
        "secret",
        "token",
        "credential",
        "password",
        "passwd",
        "authorization",
        "cookie",
        "headers",
        "raw",
        "url",
        "jwt",
        "session",
        "dsn",
        "auth",
    ];

    EXACT_KEYS.contains(&joined.as_str())
        || tokens
            .iter()
            .any(|token| SENSITIVE_TOKENS.contains(&token.as_str()))
}

static URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(
        r##"(?i-u:(?:https?|pulsar(?:\+ssl)?|wss?)):\/\/[\x21\x23-\x26\x28-\x3B\x3D\x3F-\x7E]+"##,
    )
    .build()
    .expect("URL redaction regex is valid")
});
static AUTH_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(r"(?i-u:(Bearer|Basic))\s+[^\s,;\[]+")
        .build()
        .expect("auth redaction regex is valid")
});
static COOKIE_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(r"(?i-u:Cookie)\s*:\s*[^\r\n]+")
        .build()
        .expect("cookie redaction regex is valid")
});
static SENSITIVE_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(
        r#"(?P<prefix>(?:["']?(?i-u:authorization|proxy-authorization|token|password|passwd|secret|jwt|x-api-key|api-key|api_key|apikey|auth-?params|session|dsn|auth)["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\[[^\]]*\]|(?:[^\r\n,;\[]+?)(?P<marker>\s+\[REDACTED_(?:URL|HOST|TOKEN)\])|[^\r\n,;]+)"#,
    )
        .build()
        .expect("sensitive-value redaction regex is valid")
});
static JWT_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
        .build()
        .expect("JWT redaction regex is valid")
});
static BRACKETED_HOST_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(r"\[[0-9A-Fa-f:.]+\]:\d{2,5}")
        .build()
        .expect("bracketed host redaction regex is valid")
});
static HOST_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(
        r"(?:(?i-u:localhost)|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+):\d{2,5}",
    )
    .build()
    .expect("host redaction regex is valid")
});
static SINGLE_LABEL_HOST_RE: LazyLock<Regex> = LazyLock::new(|| {
    RegexBuilder::new(
        r"(?P<prefix>^|[^\p{L}\p{N}_])(?P<host>[A-Za-z](?:[A-Za-z0-9-]{0,62})?:\d{2,5})",
    )
    .build()
    .expect("single-label host redaction regex is valid")
});

fn redact_text(text: &str) -> String {
    let output = URL_RE.replace_all(text, "[REDACTED_URL]");
    let output = SENSITIVE_RE.replace_all(&output, |captures: &Captures<'_>| {
        let prefix = captures
            .name("prefix")
            .map(|value| value.as_str())
            .unwrap_or_default();
        let marker = captures
            .name("marker")
            .map(|value| value.as_str())
            .unwrap_or_default();
        format!("{prefix}[REDACTED]{marker}")
    });
    let output = AUTH_RE.replace_all(&output, "$1 [REDACTED]");
    let output = COOKIE_RE.replace_all(&output, "Cookie: [REDACTED]");
    let output = JWT_RE.replace_all(&output, "[REDACTED_TOKEN]");
    let output = BRACKETED_HOST_RE.replace_all(&output, "[REDACTED_HOST]");
    let output = HOST_RE.replace_all(&output, "[REDACTED_HOST]");
    SINGLE_LABEL_HOST_RE
        .replace_all(&output, |captures: &Captures<'_>| {
            let prefix = captures
                .name("prefix")
                .map(|value| value.as_str())
                .unwrap_or_default();
            format!("{prefix}[REDACTED_HOST]")
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn sanitizer_drops_secret_bearing_fields_and_redacts_transport_text() {
        let input = json!({
            "exportVersion": "phase-d-developer-v1",
            "environment": {
                "adminUrl": "https://admin.example.test",
                "fingerprint": "stable"
            },
            "topicSnapshot": {
                "warnings": ["Authorization: Bearer jwt-value at https://broker.example.test:6650"]
            },
            "payload": "do-not-export",
            "raw": { "password": "do-not-export" }
        });
        let output = sanitize_document(&input);
        let text = output.to_string();
        assert!(!text.contains("do-not-export"));
        assert!(!text.contains("https://admin.example.test"));
        assert!(!text.contains("jwt-value"));
        assert!(text.contains("[REDACTED_URL]"));
    }

    #[test]
    fn sanitizer_preserves_diagnostic_summary_counts_and_redacts_summary_strings() {
        let input = json!({
            "exportVersion": "phase-d-developer-v1",
            "summary": {
                "scope": {
                    "fullTopic": "persistent://public/default/orders",
                    "statsRequestScope": { "excludeConsumers": false }
                },
                "instances": {
                    "producerCount": 2,
                    "consumerCount": null,
                    "subscriptionCount": 3
                },
                "errors": {
                    "warnings": ["Authorization: Bearer summary-secret at https://broker.example.test:6650"],
                    "anomalies": [{
                        "kind": "backlogWithNoConsumer",
                        "subscription": "payments",
                        "detail": "password=summary-secret",
                        "observedValue": "https://broker.example.test:6650"
                    }]
                },
                "versions": { "brokerVersion": "4.0.0" }
            },
            "publisherMetadata": { "password": "summary-secret" }
        });

        let output = sanitize_document(&input);
        assert_eq!(output["summary"]["instances"]["producerCount"], 2);
        assert_eq!(output["summary"]["instances"]["consumerCount"], Value::Null);
        assert_eq!(output["summary"]["instances"]["subscriptionCount"], 3);
        let text = output.to_string();
        assert!(!text.contains("summary-secret"));
        assert!(!text.contains("broker.example.test"));
        assert!(text.contains("[REDACTED_URL]"));
    }

    #[test]
    fn sanitizer_preserves_all_phase_d_export_sections_without_raw_payloads() {
        let input = json!({
            "exportVersion": "phase-d-developer-v1",
            "generatedAt": "2026-09-19T00:00:00.000Z",
            "environment": { "connectionId": "conn-1", "configVersion": 12 },
            "topicSnapshot": { "schemaVersion": "phase-b-topic-v1", "state": "partial" },
            "summary": {
                "scope": { "connectionId": "conn-1", "fullTopic": "persistent://public/default/orders", "partitionCoverage": { "status": "known", "value": { "covered": 1, "total": 2, "failed": ["partition-1"] } } },
                "timing": { "observedAt": "2026-09-19T00:00:00.000Z", "freshnessMs": 12 },
                "backlog": { "topicBytes": { "status": "known", "value": "42" }, "subscriptions": [] },
                "instances": { "producerCount": { "status": "notRequested" } },
                "errors": { "warnings": [], "anomalies": [], "indeterminate": [] },
                "versions": { "brokerVersion": { "status": "known", "value": "4.0.0" } }
            },
            "capabilityMatrix": [{ "id": "canPeek", "label": "Peek", "value": true, "status": "measured" }],
            "schemaDiff": [{ "path": "fields.status", "kind": "added" }],
            "policyEvidence": [{ "scope": "namespace", "kind": "retention", "availability": "known" }],
            "payload": "must-not-survive",
            "raw": { "authorization": "must-not-survive" }
        });

        let output = sanitize_document(&input);
        assert_eq!(
            output["summary"]["scope"]["partitionCoverage"]["value"]["covered"],
            1
        );
        assert_eq!(output["summary"]["backlog"]["topicBytes"]["value"], "42");
        assert_eq!(output["capabilityMatrix"][0]["id"], "canPeek");
        assert_eq!(output["schemaDiff"][0]["kind"], "added");
        assert_eq!(output["policyEvidence"][0]["availability"], "known");
        assert!(output.get("payload").is_none());
        assert!(output.get("raw").is_none());
    }

    #[test]
    fn sensitive_key_matching_uses_word_boundaries_without_dropping_incidental_names() {
        assert!(is_sensitive_key("adminUrl"));
        assert!(is_sensitive_key("topicPayload"));
        assert!(is_sensitive_key("api-key"));
        assert!(is_sensitive_key("authParams"));
        assert!(is_sensitive_key("раssword"));
        assert!(is_sensitive_key("passwоrd"));
        assert!(is_sensitive_key("p\u{0430}ssword"));
        assert!(is_sensitive_key("ρasswοrd"));
        assert!(is_sensitive_key("ｐａｓｓｗｏｒｄ"));
        assert!(is_sensitive_key("𝐩𝐚𝐬𝐬𝐰𝐨𝐫𝐝"));
        assert!(is_sensitive_key("to|ken"));
        assert!(is_sensitive_key("passwоrd|extra"));
        assert!(is_sensitive_key("ｐａｓｓｗｏｒｄ｜extra"));
        assert!(is_sensitive_key("раssWord"));
        assert_eq!(
            sensitive_key_tokens("passwоrd|extra"),
            vec!["password".to_owned(), "extra".to_owned()]
        );
        assert_eq!(
            sensitive_key_tokens("ｐａｓｓｗｏｒｄ｜extra"),
            vec!["password".to_owned(), "extra".to_owned()]
        );
        assert_eq!(
            sensitive_key_tokens("раssWord"),
            vec!["pass".to_owned(), "word".to_owned()]
        );
        let normalized_greek = normalize_sensitive_key("ρasswοrd｜extra");
        assert_eq!(
            sensitive_key_tokens_from_normalized(&normalized_greek),
            vec!["password".to_owned(), "extra".to_owned()]
        );
        assert!(is_sensitive_key("пароль"));
        assert!(is_sensitive_key("mật_khẩu"));
        assert!(is_sensitive_key("mật khẩu"));
        assert!(is_sensitive_key("şifre"));
        assert!(is_sensitive_key("hasło"));
        assert!(is_sensitive_key("mot_de_passe"));
        assert!(is_sensitive_key("mot de passe"));
        assert!(is_sensitive_key("contraseña"));
        assert!(is_sensitive_key("senha"));
        assert!(is_sensitive_key("密码"));
        assert!(is_sensitive_key("密碼"));
        assert!(is_sensitive_key("비밀번호"));
        assert!(is_sensitive_key("パスワード"));
        assert!(is_sensitive_key("Mật Khẩu"));

        for alias in LOCALIZED_EXACT_KEYS {
            assert!(
                is_sensitive_key(alias),
                "localized alias was not detected: {alias}"
            );
        }

        assert!(!is_sensitive_key("curl"));
        assert!(!is_sensitive_key("urlencode"));
        assert!(!is_sensitive_key("withdraw"));
        assert!(!is_sensitive_key("obsession"));
        assert!(!is_sensitive_key("tokenizer"));
        assert!(!is_sensitive_key("区域"));
        assert!(!is_sensitive_key("clave"));
        assert!(!is_sensitive_key("密钥"));
        assert!(!is_sensitive_key(""));
        assert!(!is_sensitive_key("---"));
    }

    #[test]
    fn sensitive_key_matching_keeps_benign_non_latin_keys_outside_the_alias_scope() {
        for key in [
            "парольный",
            "κωδικός",
            "كلمة_مرور",
            "סיסמה",
            "密码学",
            "パスワード管理",
            "使用者名稱",
        ] {
            assert!(
                !is_sensitive_key(key),
                "benign non-alias key was detected: {key}"
            );
        }
    }

    #[test]
    fn sensitive_key_tokens_preserve_camel_boundaries_after_normalization() {
        assert_eq!(
            sensitive_key_tokens("adminUrl"),
            vec!["admin".to_owned(), "url".to_owned()]
        );
        assert_eq!(
            sensitive_key_tokens("proxyAuthorization"),
            vec!["proxy".to_owned(), "authorization".to_owned()]
        );
        assert_eq!(
            sensitive_key_tokens("HTTPServer2URL"),
            vec!["http".to_owned(), "server2".to_owned(), "url".to_owned()]
        );
        assert_eq!(
            sensitive_key_tokens("ａｄｍｉｎＵｒｌ"),
            sensitive_key_tokens("adminUrl")
        );
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(512))]
        #[test]
        fn sensitive_key_normalization_and_joined_tokens_are_stable(
            characters in prop::collection::vec(any::<char>(), 0..64),
        ) {
            let input: String = characters.into_iter().collect();
            let normalized = normalize_sensitive_key(&input);
            let normalized_again = normalize_sensitive_key(normalized.as_ref());
            prop_assert_eq!(normalized_again.as_ref(), normalized.as_ref());
            let tokens = sensitive_key_tokens(&input);
            // Compute this projection independently; do not call the
            // production tokenizer to manufacture the expected value.
            let ascii_projection: String = normalized
                .as_ref()
                .chars()
                .filter(|character| character.is_ascii_alphanumeric())
                .map(|character| character.to_ascii_lowercase())
                .collect();
            prop_assert_eq!(tokens.concat(), ascii_projection);
            let all_tokens_are_ascii = tokens.iter().all(|token| {
                !token.is_empty()
                    && token.chars().all(|character| {
                        character.is_ascii_lowercase() || character.is_ascii_digit()
                    })
            });
            prop_assert!(all_tokens_are_ascii);
            let joined = tokens.concat();
            prop_assert_eq!(tokenize_sensitive_key_text(&joined).concat(), joined);
        }

        #[test]
        fn sensitive_key_tokenizer_preserves_generated_token_boundaries(
            first in "[a-z]{1,8}",
            second in "[a-z]{1,8}",
            suffix in "[a-z]{1,8}",
            separator in prop::sample::select(vec!["|", "-", "_", " "]),
        ) {
            let camel_second = format!("{}{}", second[..1].to_ascii_uppercase(), &second[1..]);
            let input = format!("{first}{camel_second}{separator}{suffix}");
            prop_assert_eq!(
                sensitive_key_tokens(&input),
                vec![first, second, suffix]
            );
        }

        #[test]
        fn sensitive_key_normalized_tokenizer_preserves_ascii_projection(
            characters in prop::collection::vec(any::<char>(), 0..64),
        ) {
            let input: String = characters.into_iter().collect();
            // Bypass the normalized-key wrapper deliberately: this property
            // checks the lower-level tokenizer's pre-normalized contract.
            let tokens = tokenize_sensitive_key_text(&input);
            let ascii_projection: String = input
                .chars()
                .filter(|character| character.is_ascii_alphanumeric())
                .map(|character| character.to_ascii_lowercase())
                .collect();
            prop_assert_eq!(tokens.concat(), ascii_projection);
            let all_tokens_are_ascii = tokens.iter().all(|token| {
                !token.is_empty()
                    && token.chars().all(|character| {
                        character.is_ascii_lowercase() || character.is_ascii_digit()
                    })
            });
            prop_assert!(all_tokens_are_ascii);
        }
    }

    #[test]
    fn sanitizer_preserves_safe_properties_while_filtering_nested_secrets() {
        let input = json!({
            "properties": {
                "region": "ap-southeast",
                "endpoint=https://broker.example.test:6650": "metadata",
                "password": "do-not-export"
            }
        });

        let output = sanitize_document(&input);
        assert_eq!(output["properties"]["region"], "ap-southeast");
        assert_eq!(output["properties"]["endpoint=[REDACTED_URL]"], "metadata");
        assert!(output["properties"].get("password").is_none());
    }

    #[test]
    fn markdown_fence_is_longer_than_backtick_runs_in_json() {
        assert_eq!(markdown_code_fence(r#"{"value":"```"}"#), "````");
        assert_eq!(markdown_code_fence(r#"{"value":"`"}"#), "```");
    }

    #[test]
    fn rendered_markdown_keeps_backticks_newlines_and_transport_text_inside_json_fence() {
        let document = json!({
            "exportVersion": "phase-d-developer-v1",
            "summary": {
                "warnings": ["``` injected\n| table | https://broker.example.test:6650"]
            }
        });
        let sanitized = sanitize_document(&document);
        let json = serde_json::to_string_pretty(&sanitized).expect("diagnostic should serialize");
        let fence = markdown_code_fence(&json);
        let rendered = render_sanitized_diagnostic("markdown", &document)
            .expect("Markdown preview should render");

        assert!(rendered.contains(&format!("{fence}json\n{json}\n{fence}")));
        assert!(!rendered.contains("broker.example.test"));
        assert!(rendered.contains("[REDACTED_URL]"));
    }

    #[test]
    fn diagnostic_document_bounds_reject_unsafe_shapes_and_long_names() {
        assert!(validate_diagnostic_document(&json!(["not-an-object"])).is_err());

        let oversized = json!({
            "value": "x".repeat(MAX_DIAGNOSTIC_DOCUMENT_BYTES + 1)
        });
        assert!(validate_diagnostic_document(&oversized)
            .expect_err("oversized diagnostic should be rejected")
            .contains("input limit"));

        let mut deep = json!({ "leaf": true });
        for _ in 0..=MAX_DIAGNOSTIC_DOCUMENT_DEPTH {
            deep = json!({ "nested": deep });
        }
        assert!(validate_diagnostic_document(&deep)
            .expect_err("deep diagnostic should be rejected")
            .contains("maximum depth"));

        let too_many_nodes = json!({
            "items": (0..MAX_DIAGNOSTIC_DOCUMENT_NODES)
                .map(|index| json!(index))
                .collect::<Vec<_>>()
        });
        assert!(validate_diagnostic_document(&too_many_nodes)
            .expect_err("large diagnostic should be rejected")
            .contains("node count"));

        let long_name = sanitize_default_name(&"x".repeat(MAX_DIAGNOSTIC_DEFAULT_NAME_CHARS + 20));
        assert!(long_name.len() <= MAX_DIAGNOSTIC_DEFAULT_NAME_CHARS);
        assert!(long_name.ends_with(".json"));
    }

    #[test]
    fn raw_diagnostic_document_is_bounded_before_json_parse() {
        let oversized = format!(
            "{{\"value\":\"{}\"}}",
            "x".repeat(MAX_DIAGNOSTIC_DOCUMENT_BYTES)
        );
        assert!(parse_diagnostic_document(&oversized)
            .expect_err("raw oversized diagnostic should be rejected before parse")
            .contains("input limit"));
    }

    #[test]
    fn raw_diagnostic_document_depth_is_bounded_before_json_parse() {
        let prefix = "{\"nested\":".repeat(MAX_DIAGNOSTIC_DOCUMENT_DEPTH + 1);
        let suffix = "}".repeat(MAX_DIAGNOSTIC_DOCUMENT_DEPTH + 1);
        let raw = format!("{prefix}true{suffix}");
        assert!(parse_diagnostic_document(&raw)
            .expect_err("deep raw diagnostic should be rejected before Value parse")
            .contains("maximum depth"));
    }

    #[test]
    fn raw_diagnostic_document_node_count_is_bounded_before_value_parse() {
        let values = std::iter::repeat("0")
            .take(MAX_DIAGNOSTIC_DOCUMENT_NODES)
            .collect::<Vec<_>>()
            .join(",");
        let raw = format!(r#"{{"items":[{values}],"unterminated"#);
        assert!(parse_diagnostic_document(&raw)
            .expect_err("dense raw diagnostic should be rejected before Value parse")
            .contains("node count"));
    }

    #[test]
    fn raw_diagnostic_document_rejects_closing_delimiter_underflow_before_json_parse() {
        let raw = format!(
            "{}{}true{}",
            "]".repeat(MAX_DIAGNOSTIC_DOCUMENT_DEPTH + 1),
            "{\"nested\":".repeat(MAX_DIAGNOSTIC_DOCUMENT_DEPTH),
            "}".repeat(MAX_DIAGNOSTIC_DOCUMENT_DEPTH),
        );
        assert!(parse_diagnostic_document(&raw)
            .expect_err("unbalanced raw diagnostic should be rejected by lexical preflight")
            .contains("unbalanced"));
    }

    #[test]
    fn rendered_diagnostic_output_is_rejected_over_budget() {
        let rendered = "x".repeat(MAX_DIAGNOSTIC_OUTPUT_BYTES + 1);
        let error = validate_rendered_output(&rendered)
            .expect_err("rendered diagnostic should exceed the output budget");
        assert!(error.contains("output limit"), "unexpected error: {error}");
    }

    #[test]
    fn diagnostic_export_finalization_preserves_cancelled_result() {
        let result = finalize_diagnostic_export_with_expected_format(
            None,
            &json!({ "exportVersion": "phase-d-developer-v1" }),
            None,
        )
        .expect("cancelled export should be represented as a result");
        assert!(result.cancelled);
        assert_eq!(result.path, None);
        assert_eq!(result.bytes, 0);
        assert_eq!(result.format, "json");
    }

    #[test]
    fn diagnostic_export_finalization_validates_path_and_format_before_writing() {
        let document = json!({ "exportVersion": "phase-d-developer-v1" });
        let relative = std::path::PathBuf::from("diagnostic.json");
        let relative_error =
            finalize_diagnostic_export_with_expected_format(Some(relative), &document, None)
                .expect_err("relative export path should be rejected");
        assert!(relative_error.contains("absolute"));

        let unsupported = std::env::temp_dir().join("penguin-phase-d-unsupported.txt");
        let format_error =
            finalize_diagnostic_export_with_expected_format(Some(unsupported), &document, None)
                .expect_err("unsupported export extension should be rejected");
        assert!(format_error.contains(".json or .md"));
    }

    #[test]
    fn requested_diagnostic_format_must_match_the_selected_extension() {
        let document = json!({ "exportVersion": "phase-d-developer-v1" });
        let path = std::env::temp_dir().join("penguin-phase-d-format-mismatch.json");
        let error = finalize_diagnostic_export_with_expected_format(
            Some(path),
            &document,
            Some("markdown"),
        )
        .expect_err("a JSON path must not satisfy a Markdown request");
        assert!(error.contains("does not match requested markdown format"));
    }

    #[test]
    fn requested_diagnostic_format_validation_is_explicit() {
        assert_eq!(normalize_requested_format("json"), Ok("json"));
        assert_eq!(normalize_requested_format("markdown"), Ok("markdown"));
        assert!(normalize_requested_format("md").is_err());
    }

    #[test]
    fn diagnostic_export_finalization_reports_written_markdown_bytes() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let path = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve")
            .join(format!("penguin-phase-d-finalize-{unique}.md"));
        let result = finalize_diagnostic_export_with_expected_format(
            Some(path.clone()),
            &json!({ "exportVersion": "phase-d-developer-v1" }),
            None,
        )
        .expect("markdown export should succeed");
        let content = fs::read_to_string(&path).expect("markdown export should be readable");
        assert_eq!(result.bytes, content.len());
        assert_eq!(result.format, "markdown");
        assert_eq!(result.path, Some(path.to_string_lossy().to_string()));
        assert!(!result.cancelled);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn text_redaction_matches_the_shared_frontend_corpus() {
        #[derive(Deserialize)]
        struct Case {
            input: String,
            expected: String,
        }

        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/diagnostic-redaction-corpus.json"
        ))
        .expect("redaction corpus should be valid JSON");
        for case in cases {
            assert_eq!(
                redact_text(&case.input),
                case.expected,
                "case: {}",
                case.input
            );
        }
    }

    #[test]
    fn sanitized_writer_writes_json_and_reports_the_written_size() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let path = temp_dir.join(format!("penguin-phase-d-{unique}.json"));
        let result = write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        )
        .expect("export should succeed");
        let content = fs::read_to_string(&path).expect("export should be readable");
        assert_eq!(result, content.len());
        assert!(content.contains("phase-d-developer-v1"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn preview_renderer_and_native_writer_produce_identical_bytes() {
        let document = json!({
            "exportVersion": "phase-d-developer-v1",
            "summary": { "warnings": ["Authorization: Bearer secret at https://broker.example.test:6650"] },
            "payload": "must-not-export"
        });
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");

        for (format, extension) in [("json", "json"), ("markdown", "md")] {
            let expected = render_sanitized_diagnostic(format, &document)
                .expect("preview renderer should accept the diagnostic");
            let request: DiagnosticPreviewRequest = serde_json::from_value(json!({
                "format": format,
                "document": document.clone(),
            }))
            .expect("preview request should deserialize without a defaultName");
            let preview = broker_preview_diagnostics(request)
                .expect("preview command should render the diagnostic");
            assert_eq!(preview, expected, "preview command format: {format}");
            let path = temp_dir.join(format!(
                "penguin-phase-d-preview-parity-{unique}.{extension}"
            ));
            write_sanitized_diagnostic(&path, format, &document)
                .expect("native writer should accept the diagnostic");
            let actual = fs::read_to_string(&path).expect("native artifact should be readable");
            assert_eq!(actual, expected, "format: {format}");
            let _ = fs::remove_file(path);
        }
    }

    #[test]
    fn preview_ipc_fixture_deserializes_the_same_request_shape_as_the_webview() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PreviewIpcArgs {
            request: DiagnosticPreviewRequest,
        }

        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/phase-d-preview-ipc.json"
        ))
        .expect("the shared preview IPC fixture should be valid JSON");
        assert_eq!(
            fixture["request"]["document"]["exportVersion"].as_str(),
            Some("phase-d-developer-v1-sanitizer-1-limits-1")
        );
        let args: PreviewIpcArgs = serde_json::from_value(fixture)
            .expect("the shared preview IPC fixture should match the native request shape");
        assert_eq!(args.request.format.as_deref(), Some("markdown"));
        let output = broker_preview_diagnostics(args.request)
            .expect("the shared preview IPC fixture should render");
        assert!(output.starts_with("# Penguin Pulsar Developer Diagnostic"));
        assert!(output.contains("phase-d-developer-v1"));
    }

    #[test]
    fn preview_ipc_rejects_export_only_fields() {
        let result = serde_json::from_value::<DiagnosticPreviewRequest>(json!({
            "format": "markdown",
            "defaultName": "diagnostic.md",
            "document": { "exportVersion": "phase-d-developer-v1" },
        }));

        assert!(
            result.is_err(),
            "preview requests must reject export-only fields instead of silently accepting an ambiguous shape"
        );
    }

    #[test]
    fn export_ipc_fixture_shape_is_the_preview_shape_plus_default_name() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/phase-d-preview-ipc.json"
        ))
        .expect("the shared preview IPC fixture should be valid JSON");
        let mut request = fixture["request"]
            .as_object()
            .expect("fixture request should be an object")
            .clone();
        request.insert("defaultName".to_string(), json!("diagnostic.md"));

        let parsed: DiagnosticExportRequest = serde_json::from_value(Value::Object(request))
            .expect("the save request should accept the preview fields plus defaultName");
        assert_eq!(parsed.default_name, "diagnostic.md");
        assert_eq!(parsed.format.as_deref(), Some("markdown"));
        assert!(parsed.document.get().contains("phase-d-developer-v1"));
    }

    struct SyncFailingDiagnosticOutput {
        wrote: bool,
    }

    impl DiagnosticOutput for SyncFailingDiagnosticOutput {
        fn write_all(&mut self, _content: &[u8]) -> std::io::Result<()> {
            self.wrote = true;
            Ok(())
        }

        fn sync_all(&mut self) -> std::io::Result<()> {
            Err(std::io::Error::other("injected sync failure"))
        }
    }

    struct WriteFailingDiagnosticOutput;

    impl DiagnosticOutput for WriteFailingDiagnosticOutput {
        fn write_all(&mut self, _content: &[u8]) -> std::io::Result<()> {
            Err(std::io::Error::other("injected write failure"))
        }

        fn sync_all(&mut self) -> std::io::Result<()> {
            panic!("sync_all must not run after write_all fails");
        }
    }

    #[test]
    fn diagnostic_writer_surfaces_sync_failure_after_write() {
        let mut output = SyncFailingDiagnosticOutput { wrote: false };
        let result = persist_diagnostic_content(&mut output, "diagnostic payload");

        let error = result.expect_err("sync failure must be returned");
        assert!(error.contains("could not flush diagnostic export"));
        assert!(
            output.wrote,
            "the failure must occur at the durability step"
        );
    }

    #[test]
    fn diagnostic_writer_surfaces_write_failure_before_sync() {
        let mut output = WriteFailingDiagnosticOutput;
        let error = persist_diagnostic_content(&mut output, "diagnostic payload")
            .expect_err("write failure must be returned");
        assert!(error.contains("could not write diagnostic export"));
    }

    #[test]
    fn native_export_path_boundary_accepts_only_absolute_json_or_markdown_paths() {
        assert!(validate_selected_path(Path::new("/tmp/diagnostic.json")).is_ok());
        assert!(validate_selected_path(Path::new("diagnostic.json")).is_err());
        assert!(validate_selected_path(Path::new("/tmp/../diagnostic.json")).is_err());
        assert_eq!(
            format_for_path(Path::new("/tmp/diagnostic.JSON")).unwrap(),
            "json"
        );
        assert_eq!(
            format_for_path(Path::new("/tmp/diagnostic.md")).unwrap(),
            "markdown"
        );
        assert!(format_for_path(Path::new("/tmp/diagnostic.txt")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn native_export_path_boundary_rejects_a_symbolic_link_target() {
        use std::os::unix::fs::symlink;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let target = temp_dir.join(format!("penguin-phase-d-target-{unique}.json"));
        let link = temp_dir.join(format!("penguin-phase-d-link-{unique}.json"));
        fs::write(&target, b"existing").expect("target should be writable");
        symlink(&target, &link).expect("test symlink should be created");
        assert!(validate_selected_path(&link).is_err());
        let _ = fs::remove_file(link);
        let _ = fs::remove_file(target);
    }

    #[cfg(unix)]
    #[test]
    fn sanitized_writer_rejects_a_symbolic_link_even_if_path_validation_raced() {
        use std::os::unix::fs::symlink;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let target = temp_dir.join(format!("penguin-phase-d-race-target-{unique}.json"));
        let link = temp_dir.join(format!("penguin-phase-d-race-link-{unique}.json"));
        fs::write(&target, b"existing").expect("target should be writable");
        symlink(&target, &link).expect("test symlink should be created");

        let result = write_sanitized_diagnostic(
            &link,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        );

        assert!(
            result.is_err(),
            "the low-level writer must not follow a symlink"
        );
        assert_eq!(
            fs::read(&target).expect("target should remain readable"),
            b"existing"
        );
        let _ = fs::remove_file(link);
        let _ = fs::remove_file(target);
    }

    #[cfg(unix)]
    #[test]
    fn sanitized_writer_allows_a_parent_directory_symbolic_link_after_resolution() {
        use std::os::unix::fs::symlink;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let real_dir = temp_dir.join(format!("penguin-phase-d-parent-real-{unique}"));
        let parent_link = temp_dir.join(format!("penguin-phase-d-parent-link-{unique}"));
        fs::create_dir(&real_dir).expect("real export directory should be created");
        symlink(&real_dir, &parent_link).expect("parent directory symlink should be created");

        let path = parent_link.join("diagnostic.json");
        let result = write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        );

        result.expect("a symlinked parent should resolve before handle-relative opening");
        assert!(real_dir.join("diagnostic.json").exists());
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(parent_link);
        let _ = fs::remove_dir(real_dir);
    }

    #[cfg(unix)]
    #[test]
    fn sanitized_writer_accepts_the_macos_tmp_alias_after_parent_resolution() {
        let alias_parent = Path::new("/tmp");
        let Ok(canonical_parent) = alias_parent.canonicalize() else {
            return;
        };
        if canonical_parent == alias_parent {
            eprintln!("skipping symlink-alias regression: /tmp is not a symlink on this OS");
            return;
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let path = alias_parent.join(format!("penguin-phase-d-tmp-alias-{unique}.json"));
        write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        )
        .expect("the canonical /tmp alias should remain a valid export destination");
        assert!(canonical_parent.join(path.file_name().unwrap()).exists());
        let _ = fs::remove_file(path);
    }

    #[cfg(unix)]
    #[test]
    fn sanitized_writer_rejects_a_fifo_instead_of_blocking_on_open() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let path = temp_dir.join(format!("penguin-phase-d-fifo-{unique}.json"));
        let path_c = CString::new(path.as_os_str().as_bytes())
            .expect("temporary FIFO path should not contain NUL");
        assert_eq!(unsafe { libc::mkfifo(path_c.as_ptr(), 0o600) }, 0);

        let reader_fd = unsafe { libc::open(path_c.as_ptr(), libc::O_RDONLY | libc::O_NONBLOCK) };
        assert!(reader_fd >= 0, "FIFO reader should open without blocking");
        let result = write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        );
        assert!(result
            .expect_err("a FIFO must be rejected before diagnostic content is written")
            .contains("regular file"));
        unsafe {
            libc::close(reader_fd);
        }
        let _ = fs::remove_file(path);
    }

    #[cfg(unix)]
    #[test]
    fn sanitized_writer_tightens_permissions_when_overwriting_an_existing_file() {
        use std::os::unix::fs::PermissionsExt;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let path = temp_dir.join(format!("penguin-phase-d-permissions-{unique}.json"));
        fs::write(&path, b"existing").expect("existing export should be writable");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
            .expect("test export permissions should be configurable");

        write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        )
        .expect("overwriting the export should succeed");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = fs::remove_file(path);
    }

    #[cfg(windows)]
    #[test]
    fn sanitized_writer_rejects_a_windows_symbolic_link_target() {
        use std::os::windows::fs::symlink_file;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let target = temp_dir.join(format!("penguin-phase-d-windows-target-{unique}.json"));
        let link = temp_dir.join(format!("penguin-phase-d-windows-link-{unique}.json"));
        fs::write(&target, b"existing").expect("target should be writable");
        if symlink_file(&target, &link).is_err() {
            eprintln!("skipping Windows reparse test: symbolic-link privilege unavailable");
            let _ = fs::remove_file(target);
            return;
        }

        let result = write_sanitized_diagnostic(
            &link,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        );
        assert!(
            result.is_err(),
            "the writer must not follow a Windows reparse point"
        );
        assert_eq!(
            fs::read(&target).expect("target should remain readable"),
            b"existing"
        );
        let _ = fs::remove_file(link);
        let _ = fs::remove_file(target);
    }

    #[cfg(windows)]
    #[test]
    fn sanitized_writer_rejects_a_windows_parent_reparse_point() {
        use std::os::windows::fs::symlink_dir;

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory should resolve");
        let real_dir = temp_dir.join(format!("penguin-phase-d-windows-parent-real-{unique}"));
        let parent_link = temp_dir.join(format!("penguin-phase-d-windows-parent-link-{unique}"));
        fs::create_dir(&real_dir).expect("real export directory should be created");
        if symlink_dir(&real_dir, &parent_link).is_err() {
            eprintln!("skipping Windows parent reparse test: symbolic-link privilege unavailable");
            let _ = fs::remove_dir(real_dir);
            return;
        }

        let path = parent_link.join("diagnostic.json");
        let result = write_sanitized_diagnostic(
            &path,
            "json",
            &json!({ "exportVersion": "phase-d-developer-v1" }),
        );
        assert!(
            result.is_err(),
            "the writer must not traverse a Windows parent reparse point"
        );
        assert!(!real_dir.join("diagnostic.json").exists());
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(parent_link);
        let _ = fs::remove_dir(real_dir);
    }
}
