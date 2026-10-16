//! Feature-gated report sink for the Phase E native measurement binary.
//!
//! This module is intentionally absent from the normal product feature set.
//! The native harness uses it as a second report channel so a WebView network
//! policy cannot make a running harness indistinguishable from a page that
//! never loaded.

use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use tauri::Manager;

const REPORT_FILE_ENV: &str = "BROKER_PHASE_E_NATIVE_REPORT_FILE";
const REPORT_NONCE_ENV: &str = "BROKER_PHASE_E_NATIVE_REPORT_NONCE";
const MAX_REPORT_BYTES: usize = 512 * 1024;

#[cfg(unix)]
static REPORT_SINK: std::sync::OnceLock<Result<std::sync::Mutex<ReportSink>, String>> =
    std::sync::OnceLock::new();

#[cfg(unix)]
struct ReportSink {
    parent: std::fs::File,
    file: std::fs::File,
    name: std::ffi::CString,
    nonce: String,
    identity: (u64, u64),
}

#[cfg(unix)]
impl ReportSink {
    fn from_environment() -> Result<Self, String> {
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let path = report_path()?;
        let nonce = report_nonce()?;
        let parent = fs::canonicalize(path.parent().ok_or("report parent is absent")?)
            .map_err(|error| error.to_string())?;
        let parent = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(parent)
            .map_err(|error| format!("open native report directory: {error}"))?;
        use std::os::unix::ffi::OsStrExt;
        let name =
            std::ffi::CString::new(path.file_name().ok_or("report name is absent")?.as_bytes())
                .map_err(|error| error.to_string())?;
        let before = Self::named_metadata(&parent, &name)?;
        Self::validate_named_metadata(&before)?;
        // The runner must precreate the private single-link file. Never create
        // an unbound target or follow an alias, and never block on a FIFO.
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                libc::O_WRONLY
                    | libc::O_APPEND
                    | libc::O_NOFOLLOW
                    | libc::O_CLOEXEC
                    | libc::O_NONBLOCK,
            )
        };
        if fd < 0 {
            return Err(format!(
                "open native report file: {}",
                std::io::Error::last_os_error()
            ));
        }
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        let metadata = file.metadata().map_err(|error| error.to_string())?;
        Self::validate_file_metadata(&metadata)?;
        let identity = (metadata.dev(), metadata.ino());
        if identity != (before.st_dev as u64, before.st_ino as u64) {
            return Err("native report changed identity while opening".into());
        }
        let sink = Self {
            parent,
            file,
            name,
            nonce,
            identity,
        };
        sink.check_binding()?;
        Ok(sink)
    }

    fn named_metadata(parent: &std::fs::File, name: &std::ffi::CStr) -> Result<libc::stat, String> {
        use std::os::fd::AsRawFd;
        let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                name.as_ptr(),
                metadata.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(format!(
                "inspect native report file: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(unsafe { metadata.assume_init() })
    }

    fn validate_named_metadata(metadata: &libc::stat) -> Result<(), String> {
        if metadata.st_mode & libc::S_IFMT != libc::S_IFREG
            || metadata.st_uid != unsafe { libc::geteuid() }
            || metadata.st_nlink != 1
            || metadata.st_mode & 0o7777 != 0o600
            || metadata.st_size < 0
            || metadata.st_size as u64 > MAX_REPORT_BYTES as u64
        {
            return Err(
                "native report must be a bounded owned mode-600 single-link regular file".into(),
            );
        }
        Ok(())
    }

    fn validate_file_metadata(metadata: &std::fs::Metadata) -> Result<(), String> {
        use std::os::unix::fs::MetadataExt;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.nlink() != 1
            || metadata.mode() & 0o7777 != 0o600
            || metadata.len() > MAX_REPORT_BYTES as u64
        {
            return Err("native report descriptor lost its owned private identity".into());
        }
        Ok(())
    }

    fn check_binding(&self) -> Result<std::fs::Metadata, String> {
        use std::os::unix::fs::MetadataExt;
        let named = Self::named_metadata(&self.parent, &self.name)?;
        Self::validate_named_metadata(&named)?;
        let opened = self.file.metadata().map_err(|error| error.to_string())?;
        Self::validate_file_metadata(&opened)?;
        if self.identity != (opened.dev(), opened.ino())
            || self.identity != (named.st_dev as u64, named.st_ino as u64)
        {
            return Err("native report lost its named descriptor binding".into());
        }
        Ok(opened)
    }

    fn append(&mut self, payload: &Value) -> Result<(), String> {
        use std::os::fd::AsRawFd;
        let report = attach_report_nonce(payload, &self.nonce)?;
        let mut encoded = serde_json::to_vec(&report).map_err(|error| error.to_string())?;
        encoded.push(b'\n');
        if encoded.len() > MAX_REPORT_BYTES {
            return Err("native report exceeds the bounded report size".into());
        }
        // Serialize this process through REPORT_SINK's mutex and reject a
        // competing cooperative writer without waiting indefinitely.
        struct Unlock(i32);
        impl Drop for Unlock {
            fn drop(&mut self) {
                unsafe {
                    libc::flock(self.0, libc::LOCK_UN);
                }
            }
        }
        if unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err("native report is locked by another writer".into());
        }
        let _unlock = Unlock(self.file.as_raw_fd());
        let before = self.check_binding()?;
        let expected_size = before
            .len()
            .checked_add(encoded.len() as u64)
            .filter(|size| *size <= MAX_REPORT_BYTES as u64)
            .ok_or("native report exceeds the bounded whole-file size")?;
        self.file
            .write_all(&encoded)
            .and_then(|_| self.file.sync_data())
            .map_err(|error| format!("write native report: {error}"))?;
        if self.check_binding()?.len() != expected_size {
            return Err("native report changed length during append".into());
        }
        Ok(())
    }
}

fn clipboard_probe_requested(flag: Option<&str>, owned: bool, valid_home: bool) -> bool {
    cfg!(target_os = "macos") && flag == Some("1") && owned && valid_home
}

fn clipboard_probe_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| {
        let flag = std::env::var("BROKER_PHASE_E_NATIVE_CLIPBOARD_PROBE").ok();
        // Capture the opt-in before WebView startup. Ordinary harness runs
        // never inspect a home or disclose a private board through this probe.
        flag.as_deref() == Some("1")
            && clipboard_probe_requested(
                flag.as_deref(),
                crate::app_paths::uses_owned_home(),
                crate::app_paths::home_dir().is_some(),
            )
    })
}

#[derive(Default)]
struct ProbeInjection(std::sync::atomic::AtomicBool);

impl ProbeInjection {
    fn claim(&self, label: &str) -> bool {
        use std::sync::atomic::Ordering;
        label == "main"
            && self
                .0
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }
}

static PROBE_INJECTION: ProbeInjection = ProbeInjection(std::sync::atomic::AtomicBool::new(false));

pub(crate) fn clipboard_probe_script(label: &str) -> Option<String> {
    if !clipboard_probe_enabled() || label != "main" {
        return None;
    }
    if !PROBE_INJECTION.claim(label) {
        write_diagnostic(&json!({
            "kind": "native-clipboard-probe-navigation-invalidated",
            "claimClass": "diagnostic",
            "webviewLabel": label,
        }));
        return None;
    }
    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD.encode(include_bytes!(
        "../../testdata/clipboard/rgba16-metadata.png"
    ));
    Some(include_str!("phase_e_clipboard_probe.js").replace("__PENGUIN_NATIVE_PROBE_PNG__", &png))
}

pub(crate) fn clipboard_board_written(name: &str) {
    if clipboard_probe_enabled()
        && name.starts_with("penguin-owned-clipboard-penguin-phase-e-keychain-v1-")
    {
        write_diagnostic(&json!({
            "kind": "native-clipboard-board-written",
            "phase": "E",
            "stage": "E1",
            "environment": "native-macos",
            "claimClass": "diagnostic",
            "result": { "pid": std::process::id(), "boardName": name },
        }));
    }
}

fn attach_report_nonce(payload: &Value, nonce: &str) -> Result<Value, String> {
    let mut object = payload
        .as_object()
        .cloned()
        .ok_or_else(|| "native Phase E report payload must be an object".to_string())?;
    object.insert("reportNonce".to_string(), Value::String(nonce.to_string()));
    Ok(Value::Object(object))
}

fn report_nonce() -> Result<String, String> {
    let nonce = std::env::var(REPORT_NONCE_ENV)
        .map_err(|_| format!("{REPORT_NONCE_ENV} is not configured"))?;
    if nonce.trim().is_empty() {
        return Err(format!("{REPORT_NONCE_ENV} must not be empty"));
    }
    Ok(nonce)
}

fn report_path() -> Result<PathBuf, String> {
    let raw = std::env::var(REPORT_FILE_ENV)
        .map_err(|_| format!("{REPORT_FILE_ENV} is not configured"))?;
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err("native Phase E report path must be absolute".to_string());
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("native Phase E report path may not contain parent traversal".to_string());
    }
    let temp_dir = fs::canonicalize(std::env::temp_dir())
        .map_err(|error| format!("resolve native Phase E temp directory: {error}"))?;
    let parent = path
        .parent()
        .ok_or_else(|| "native Phase E report path has no parent".to_string())?;
    let canonical_parent = fs::canonicalize(parent)
        .map_err(|error| format!("resolve native Phase E report parent: {error}"))?;
    if canonical_parent != temp_dir {
        return Err(
            "native Phase E report must stay directly under the OS temp directory".to_string(),
        );
    }
    if fs::symlink_metadata(&path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("native Phase E report path may not be a symbolic link".to_string());
    }
    Ok(path)
}

#[tauri::command]
pub fn phase_e_native_report(payload: Value) -> Result<(), String> {
    if matches!(payload["kind"].as_str(), Some("native-resident-warmup" | "native-resident-awaiting-workflow" | "native-resident-armed")) {
        return Err("resident warmup is reserved for the original native producer".into());
    }
    write_report(&payload)
}

/// Owned measurement commands only; never token input or store overrides.
#[cfg(unix)]
#[path = "phase_e_normal_control.rs"]
mod normal_control;

#[tauri::command]
pub fn phase_e_normal_control() -> Result<Value, String> {
    measurement_sink_ready()?;
    #[cfg(unix)]
    {
        static CONTROL: std::sync::OnceLock<Result<std::sync::Mutex<normal_control::NormalControl>, String>> = std::sync::OnceLock::new();
        let held = CONTROL.get_or_init(|| {
            let path = std::env::var("BROKER_PHASE_E_NORMAL_CONTROL_FILE").map_err(|_| "normal control not configured".to_string())?;
            let nonce = report_nonce()?;
            normal_control::NormalControl::open(std::path::Path::new(&path), &std::env::temp_dir(), &nonce).map(std::sync::Mutex::new)
        }).as_ref().map_err(Clone::clone)?;
        return held.lock().map_err(|_| "normal control lock poisoned")?.read(std::process::id());
    }
    #[cfg(not(unix))]
    Err("owned normal control unsupported on this platform".into())
}

/// Bring the measurement window to the foreground after the WebView has
/// loaded. LaunchServices normally supplies the AppKit activation context, but
/// a measurement run can still attach in the background; keeping this command
/// feature gated makes the retry observable without changing product startup.
#[tauri::command]
pub fn phase_e_native_activate<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "native Phase E main window is unavailable".to_string())?;
    window
        .show()
        .map_err(|error| format!("show native Phase E window: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("focus native Phase E window: {error}"))?;

    #[cfg(target_os = "macos")]
    {
        #[allow(deprecated)]
        let _ = objc2_app_kit::NSRunningApplication::currentApplication().activateWithOptions(
            objc2_app_kit::NSApplicationActivationOptions::ActivateAllWindows
                | objc2_app_kit::NSApplicationActivationOptions::ActivateIgnoringOtherApps,
        );
    }

    Ok(())
}

fn write_report(payload: &Value) -> Result<(), String> {
    #[cfg(unix)]
    {
        let sink =
            REPORT_SINK.get_or_init(|| ReportSink::from_environment().map(std::sync::Mutex::new));
        let sink = sink.as_ref().map_err(Clone::clone)?;
        return sink
            .lock()
            .map_err(|_| "native report lock is poisoned".to_string())?
            .append(payload);
    }
    #[cfg(not(unix))]
    {
        let _ = payload;
        Err("native report descriptor binding is unsupported on this platform".into())
    }
}

/// Probe setup must reject a missing/unsafe sink before requesting workload.
pub(crate) fn measurement_sink_ready() -> Result<(), String> {
    if !crate::startup::full_startup_enabled()? { return Err("measurement sink requires validated owned full startup".into()); }
    #[cfg(unix)]
    {
        let sink=REPORT_SINK.get_or_init(||ReportSink::from_environment().map(std::sync::Mutex::new)).as_ref().map_err(Clone::clone)?;
        let held=sink.lock().map_err(|_|"measurement sink lock poisoned")?;
        use std::os::unix::fs::MetadataExt;
        let parent=held.parent.metadata().map_err(|e|e.to_string())?;
        let named=std::fs::symlink_metadata(report_path()?.parent().ok_or("measurement report parent missing")?).map_err(|e|e.to_string())?;
        if !parent.is_dir()||!named.is_dir()||parent.uid()!=unsafe{libc::geteuid()}||parent.mode()&0o7777!=0o700||named.mode()&0o7777!=0o700||(parent.dev(),parent.ino())!=(named.dev(),named.ino()){return Err("measurement report parent lost private held/named binding".into());}
        if held.nonce!=report_nonce()? { return Err("measurement sink nonce changed".into()); }
        held.check_binding()?;Ok(())
    }
    #[cfg(not(unix))]
    Err("owned measurement sink unsupported".into())
}

pub(crate) fn write_measurement_report(payload: &Value) -> Result<(), String> {
    measurement_sink_ready()?;
    if !matches!(payload["kind"].as_str(), Some("native-resident-warmup" | "native-resident-awaiting-workflow" | "native-resident-armed")) || payload["reportNonce"]!=report_nonce()? || payload["fixtureRoot"]!=std::env::var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").map_err(|e|e.to_string())? {return Err("measurement report run binding mismatch".into());}
    let mut original=payload.clone();
    original["phase"]=json!("E");original["stage"]=json!("E1");original["environment"]=json!("native-macos");original["claimClass"]=json!("diagnostic");
    write_report(&original)?;
    measurement_sink_ready()
}

#[cfg(unix)]
pub(crate) fn measurement_sink_matches(reference:&Value)->Result<(),String>{
    measurement_sink_ready()?;
    use std::os::unix::fs::MetadataExt;
    let held=REPORT_SINK.get().ok_or("measurement sink not initialized")?.as_ref().map_err(Clone::clone)?.lock().map_err(|_|"measurement sink lock poisoned")?;
    let m=held.check_binding()?;
    if reference["path"]!=report_path()?.to_string_lossy().as_ref() {return Err("measurement sink differs from original control allocation".into());}
    for(key,value)in[("dev",m.dev()),("ino",m.ino()),("uid",m.uid() as u64),("mode",m.mode() as u64),("nlink",m.nlink())]{let v=&reference["identity"][key];if (if v.is_string(){v.as_str().unwrap().to_owned()}else{v.to_string()})!=value.to_string(){return Err(format!("measurement sink original {key} allocation differs"));}}Ok(())
}

fn write_diagnostic(payload: &Value) {
    if let Err(error) = write_report(payload) {
        eprintln!("[phase-e-native] diagnostic report failed: {error}");
    }
}

/// Diagnostic-only marker emitted by the feature-gated native measurement
/// binary before Tauri creates its WebView. It is deliberately not one of the
/// evidence lifecycle kinds (`ready`, `final`, or `blocked`) and can never
/// satisfy the native reference gate.
pub fn phase_e_native_process_started() {
    let _ = clipboard_probe_enabled();
    let payload = json!({
        "kind": "native-process-started",
        "phase": "E",
        "stage": "E1",
        "environment": "native-macos",
        "claimClass": "diagnostic",
        "result": { "pid": std::process::id() },
    });
    write_diagnostic(&payload);
}

/// Diagnostic-only marker emitted by Tauri's native page-load callback. This
/// distinguishes a WebView navigation from a page whose JavaScript never
/// reached the application harness.
pub fn phase_e_native_page_load(label: &str, event: &str, url: &str) {
    let payload = json!({
        "kind": "native-page-load",
        "phase": "E",
        "stage": "E1",
        "environment": "native-macos",
        "claimClass": "diagnostic",
        "webviewLabel": label,
        "event": event,
        "url": url,
    });
    write_diagnostic(&payload);
}

/// Diagnostic-only marker for a Rust-side failure to evaluate the WebView
/// diagnostic script. This is intentionally separate from lifecycle evidence.
pub fn phase_e_native_eval_failed(error: &str) {
    let payload = json!({
        "kind": "native-page-eval-error",
        "phase": "E",
        "stage": "E1",
        "environment": "native-macos",
        "claimClass": "diagnostic",
        "error": error,
    });
    write_diagnostic(&payload);
}

#[cfg(test)]
mod tests {
    use super::{attach_report_nonce, report_path, REPORT_FILE_ENV};
    use serde_json::json;
    use std::env;

    static REPORT_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn generic_frontend_report_cannot_impersonate_original_resident_producer() {
        for kind in ["native-resident-warmup", "native-resident-awaiting-workflow", "native-resident-armed"] {
            let result = super::phase_e_native_report(json!({"kind":kind,"status":"pass"}));
            assert!(result.unwrap_err().contains("reserved for the original native producer"), "{kind}");
        }
    }

    struct ReportEnvironment(Vec<(&'static str, Option<std::ffi::OsString>)>);

    impl Drop for ReportEnvironment {
        fn drop(&mut self) {
            for (name, value) in &self.0 {
                match value {
                    Some(value) => env::set_var(name, value),
                    None => env::remove_var(name),
                }
            }
        }
    }

    fn report_environment(path: &std::path::Path) -> ReportEnvironment {
        let previous = ReportEnvironment(
            [REPORT_FILE_ENV, super::REPORT_NONCE_ENV]
                .into_iter()
                .map(|name| (name, env::var_os(name)))
                .collect(),
        );
        env::set_var(REPORT_FILE_ENV, path);
        env::set_var(super::REPORT_NONCE_ENV, "owned-native-report-test");
        previous
    }

    #[cfg(unix)]
    struct TemporaryReport {
        path: std::path::PathBuf,
        identity: (u64, u64),
    }

    #[cfg(unix)]
    impl TemporaryReport {
        fn path(&self) -> &std::path::Path {
            &self.path
        }
    }

    #[cfg(unix)]
    impl Drop for TemporaryReport {
        fn drop(&mut self) {
            use std::os::unix::fs::MetadataExt;
            if let Ok(metadata) = std::fs::symlink_metadata(&self.path) {
                if (metadata.dev(), metadata.ino()) == self.identity {
                    if metadata.is_dir() {
                        std::fs::remove_dir(&self.path).unwrap();
                    } else {
                        std::fs::remove_file(&self.path).unwrap();
                    }
                }
            }
        }
    }

    #[cfg(unix)]
    fn temporary_report() -> TemporaryReport {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let path = env::temp_dir().join(format!(
            "penguin-phase-e-native-{}.jsonl",
            uuid::Uuid::new_v4()
        ));
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        let metadata = file.metadata().unwrap();
        TemporaryReport {
            path,
            identity: (metadata.dev(), metadata.ino()),
        }
    }

    #[cfg(unix)]
    fn append_from_environment(payload: &serde_json::Value) -> Result<(), String> {
        super::ReportSink::from_environment().and_then(|mut sink| sink.append(payload))
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_rejects_hardlinks_before_appending() {
        use std::os::unix::fs::MetadataExt;
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut report = temporary_report();
        let outside = crate::startup::test_support::OwnedFixture::new();
        let canary = outside.path().join("canary");
        std::fs::write(&canary, b"owned outside canary").unwrap();
        std::fs::remove_file(report.path()).unwrap();
        std::fs::hard_link(&canary, report.path()).unwrap();
        let known = std::fs::metadata(&canary).unwrap();
        report.identity = (known.dev(), known.ino());
        let _environment = report_environment(report.path());
        let result = append_from_environment(&json!({"kind": "diagnostic"}));
        let after = std::fs::read(&canary).unwrap();
        assert!(
            result.is_err(),
            "a hardlinked report must not accept an append"
        );
        assert_eq!(after, b"owned outside canary");
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_rejects_nonprivate_targets_without_changing_bytes() {
        use std::os::unix::fs::PermissionsExt;
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let report = temporary_report();
        std::fs::set_permissions(report.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
        let _environment = report_environment(report.path());
        let result = append_from_environment(&json!({"kind": "diagnostic"}));
        assert!(result.is_err(), "a public report must not accept an append");
        assert_eq!(std::fs::metadata(report.path()).unwrap().len(), 0);
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_does_not_create_an_unbound_missing_target() {
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let report = temporary_report();
        std::fs::remove_file(report.path()).unwrap();
        let _environment = report_environment(report.path());
        let result = append_from_environment(&json!({"kind": "diagnostic"}));
        assert!(result.is_err(), "the runner must precreate its report");
        assert!(!report.path().exists());
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_bounds_the_complete_file_and_leaves_rejected_bytes_unwritten() {
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let report = temporary_report();
        let _environment = report_environment(report.path());
        let payload = json!({"kind": "diagnostic", "data": "x".repeat(300 * 1024)});
        let mut sink = super::ReportSink::from_environment().unwrap();
        sink.append(&payload).unwrap();
        let first = std::fs::read(report.path()).unwrap();
        let second = sink.append(&payload);
        assert!(
            second.is_err(),
            "two bounded lines can exceed the whole-file limit"
        );
        assert_eq!(std::fs::read(report.path()).unwrap(), first);
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_rejects_symlink_directory_and_fifo_without_opening_them() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let outside = crate::startup::test_support::OwnedFixture::new();
        let canary = outside.path().join("canary");
        std::fs::write(&canary, b"owned outside canary").unwrap();
        for kind in ["symlink", "directory", "fifo"] {
            let mut report = temporary_report();
            std::fs::remove_file(report.path()).unwrap();
            match kind {
                "symlink" => symlink(&canary, report.path()).unwrap(),
                "directory" => std::fs::create_dir(report.path()).unwrap(),
                "fifo" => {
                    use std::os::unix::ffi::OsStrExt;
                    let name =
                        std::ffi::CString::new(report.path().as_os_str().as_bytes()).unwrap();
                    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
                }
                _ => unreachable!(),
            }
            let known = std::fs::symlink_metadata(report.path()).unwrap();
            report.identity = (known.dev(), known.ino());
            let _environment = report_environment(report.path());
            assert!(
                append_from_environment(&json!({"kind": "diagnostic"})).is_err(),
                "{kind}"
            );
            assert_eq!(std::fs::read(&canary).unwrap(), b"owned outside canary");
        }
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_retains_its_nonce_and_rejects_a_replaced_name() {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut report = temporary_report();
        let _environment = report_environment(report.path());
        let mut sink = super::ReportSink::from_environment().unwrap();
        env::set_var(super::REPORT_NONCE_ENV, "later-environment-nonce");
        sink.append(&json!({"kind": "diagnostic", "reportNonce": "caller-forged"}))
            .unwrap();
        let first = std::fs::read(report.path()).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&first).unwrap();
        assert_eq!(parsed["reportNonce"], "owned-native-report-test");
        let outside = crate::startup::test_support::OwnedFixture::new();
        let moved = outside.path().join("moved-original");
        std::fs::rename(report.path(), &moved).unwrap();
        let replacement = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(report.path())
            .unwrap();
        let known = replacement.metadata().unwrap();
        report.identity = (known.dev(), known.ino());
        assert!(sink.append(&json!({"kind": "diagnostic"})).is_err());
        assert_eq!(std::fs::read(&moved).unwrap(), first);
        assert_eq!(std::fs::metadata(report.path()).unwrap().len(), 0);
    }

    #[test]
    #[cfg(unix)]
    fn report_writer_rejects_a_competing_file_lock_without_writing() {
        use std::os::fd::AsRawFd;
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let report = temporary_report();
        let _environment = report_environment(report.path());
        let mut sink = super::ReportSink::from_environment().unwrap();
        let other = std::fs::OpenOptions::new()
            .write(true)
            .open(report.path())
            .unwrap();
        assert_eq!(
            unsafe { libc::flock(other.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
            0
        );
        assert!(sink.append(&json!({"kind": "diagnostic"})).is_err());
        assert_eq!(std::fs::metadata(report.path()).unwrap().len(), 0);
    }

    #[test]
    fn clipboard_probe_requires_exact_opt_in_and_a_valid_owned_home() {
        for flag in [None, Some(""), Some("0"), Some("true"), Some("1 ")] {
            assert!(!super::clipboard_probe_requested(flag, true, true));
        }
        assert!(!super::clipboard_probe_requested(Some("1"), false, true));
        assert!(!super::clipboard_probe_requested(Some("1"), true, false));
        assert_eq!(
            super::clipboard_probe_requested(Some("1"), true, true),
            cfg!(target_os = "macos")
        );
    }

    #[test]
    fn clipboard_probe_injection_is_once_for_the_main_webview_only() {
        let gate = super::ProbeInjection::default();
        assert!(
            !gate.claim("auxiliary"),
            "another WebView cannot claim the probe"
        );
        assert!(gate.claim("main"));
        assert!(
            !gate.claim("main"),
            "navigation cannot start a second clipboard probe"
        );
    }

    #[test]
    fn clipboard_probe_injection_rejects_a_second_main_navigation() {
        let gate = super::ProbeInjection::default();
        assert!(gate.claim("main"));
        assert!(
            !gate.claim("main"),
            "a fresh JavaScript context cannot repeat native writes"
        );
    }

    #[test]
    fn report_path_requires_a_direct_temp_file() {
        let _lock = REPORT_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let temp = env::temp_dir();
        let valid = temp.join("penguin-phase-e-report-test.jsonl");
        let _environment = report_environment(&valid);
        assert_eq!(report_path().expect("valid temp report"), valid);

        let traversal = temp.join("nested").join("..").join("report.jsonl");
        env::set_var(REPORT_FILE_ENV, &traversal);
        assert!(report_path().is_err());

        env::remove_var(REPORT_FILE_ENV);
        assert!(report_path().is_err());
    }

    #[test]
    fn report_payload_is_bound_to_the_runner_nonce() {
        let report = attach_report_nonce(&json!({"kind": "ready"}), "owned-run")
            .expect("object report should be wrapped");
        assert_eq!(report["reportNonce"], "owned-run");
        assert_eq!(report["kind"], "ready");
        assert!(attach_report_nonce(&json!("not-an-object"), "owned-run").is_err());
    }
}
