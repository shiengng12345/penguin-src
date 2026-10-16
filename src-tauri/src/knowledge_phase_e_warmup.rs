//! Owned measurement only. Product requests never install or enter this channel.
use super::*;
use base64::Engine;
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_FRAME: usize = 65536;
const MAX_CONTROL: u64 = 16384;
const MAX_EXECUTABLE: u64 = 128 * 1024 * 1024;

fn wall_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn sha(bytes: &[u8]) -> String {
    format!("{:x}", sha2::Sha256::digest(bytes))
}
fn encoded(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn write_original(
    writer: &mut impl Write,
    bytes: &[u8],
    observed: &mut Value,
) -> Result<usize, String> {
    observed["writtenBytes"] = json!(0);
    observed["requestBytesBase64"] = json!("");
    observed["flushOutcome"] = json!("not-attempted");
    let n = writer
        .write(bytes)
        .map_err(|e| format!("measurement original write failed: {e}"))?;
    observed["writtenBytes"] = json!(n);
    observed["requestBytesBase64"] = json!(encoded(&bytes[..n]));
    if n != bytes.len() {
        return Err(format!(
            "measurement original write partial: {n}/{}",
            bytes.len()
        ));
    }
    writer.flush().map_err(|e| {
        observed["flushOutcome"] = json!("failed");
        format!("measurement original flush failed: {e}")
    })?;
    observed["flushOutcome"] = json!("flushed");
    Ok(n)
}
fn identity(pid: u32) -> Result<Value, String> {
    let value =
        super::watch_identity(pid).ok_or("measurement public SDK process identity unavailable")?;
    Ok(
        json!({"pid":value.pid,"uid":value.uid,"startSeconds":value.start_seconds,"startMicroseconds":value.start_micros,"executablePath":value.executable}),
    )
}
fn same_identity(a: &Value, b: &Value) -> bool {
    [
        "pid",
        "uid",
        "startSeconds",
        "startMicroseconds",
        "executablePath",
    ]
    .iter()
    .all(|key| a.get(key).is_some() && a.get(key) == b.get(key))
}
fn successful_cli_result(result: &Value) -> bool {
    result.is_object()
        && result["repos"].is_array()
        && result.get("error").is_none()
        && result.get("scopeError").is_none()
        && result
            .get("exitCode")
            .is_none_or(|code| code.as_i64() == Some(0))
}

/// Hold both the original parent and leaf. No path fallback after replacement.
struct PrivateFile {
    parent: File,
    file: File,
    path: PathBuf,
    parent_path: PathBuf,
    name: std::ffi::CString,
    id: (u64, u64),
    parent_id: (u64, u64),
    maximum: u64,
}
impl PrivateFile {
    fn open(path: &Path, maximum: u64) -> Result<Self, String> {
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::ffi::OsStrExt;
        if !path.is_absolute() || std::fs::canonicalize(path).map_err(|e| e.to_string())? != path {
            return Err("measurement control alias or noncanonical path".into());
        }
        let parent_path = path
            .parent()
            .ok_or("measurement control parent absent")?
            .to_path_buf();
        let parent = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&parent_path)
            .map_err(|e| e.to_string())?;
        let p = parent.metadata().map_err(|e| e.to_string())?;
        if !p.is_dir() || p.uid() != unsafe { libc::geteuid() } || p.mode() & 0o7777 != 0o700 {
            return Err("measurement parent must be owned private mode700".into());
        }
        let name = std::ffi::CString::new(
            path.file_name()
                .ok_or("measurement control leaf absent")?
                .as_bytes(),
        )
        .map_err(|e| e.to_string())?;
        let before = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        Self::validate(&before, maximum)?;
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let opened = file.metadata().map_err(|e| e.to_string())?;
        Self::validate(&opened, maximum)?;
        if (before.dev(), before.ino()) != (opened.dev(), opened.ino()) {
            return Err("measurement control changed while opening".into());
        }
        let value = Self {
            parent,
            file,
            path: path.to_path_buf(),
            parent_path,
            name,
            id: (opened.dev(), opened.ino()),
            parent_id: (p.dev(), p.ino()),
            maximum,
        };
        value.check()?;
        Ok(value)
    }
    fn validate(m: &std::fs::Metadata, maximum: u64) -> Result<(), String> {
        if !m.is_file()
            || m.uid() != unsafe { libc::geteuid() }
            || m.mode() & 0o7777 != 0o600
            || m.nlink() != 1
            || m.len() > maximum
        {
            return Err("measurement file must be bounded owned mode600 singlelink regular".into());
        }
        Ok(())
    }
    fn check(&self) -> Result<std::fs::Metadata, String> {
        self.check_after_named(self.named_observation()?)
    }
    fn named_observation(&self) -> Result<libc::stat, String> {
        use std::os::fd::AsRawFd;
        let p = self.parent.metadata().map_err(|e| e.to_string())?;
        let named_parent =
            std::fs::symlink_metadata(&self.parent_path).map_err(|e| e.to_string())?;
        if !named_parent.is_dir()
            || p.uid() != unsafe { libc::geteuid() }
            || p.mode() & 0o7777 != 0o700
            || named_parent.mode() & 0o7777 != 0o700
            || (p.dev(), p.ino()) != self.parent_id
            || (named_parent.dev(), named_parent.ino()) != self.parent_id
            || std::fs::canonicalize(&self.parent_path).map_err(|e| e.to_string())?
                != self.parent_path
        {
            return Err("measurement parent binding changed".into());
        }
        let mut named = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                self.parent.as_raw_fd(),
                self.name.as_ptr(),
                named.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let named = unsafe { named.assume_init() };
        Ok(named)
    }
    fn check_after_named(&self, named: libc::stat) -> Result<std::fs::Metadata, String> {
        let held = self.validate_after_named(&named)?;
        if held.len() != named.st_size as u64 {
            return Err("measurement file lost held/named binding".into());
        }
        Ok(held)
    }
    fn validate_after_named(&self, named: &libc::stat) -> Result<std::fs::Metadata, String> {
        let held = self.file.metadata().map_err(|e| e.to_string())?;
        Self::validate(&held, self.maximum)?;
        if named.st_mode & libc::S_IFMT != libc::S_IFREG
            || named.st_mode & 0o7777 != 0o600
            || named.st_nlink != 1
            || named.st_uid != unsafe { libc::geteuid() }
            || named.st_size < 0
            || named.st_size as u64 > self.maximum
            || (named.st_dev as u64, named.st_ino as u64) != self.id
            || (held.dev(), held.ino()) != self.id
        {
            return Err("measurement file lost held/named binding".into());
        }
        Ok(held)
    }
    fn bytes(&self) -> Result<Vec<u8>, String> {
        let before = self.check()?;
        self.bytes_after_check(before)
    }
    fn poll_mailbox(&self) -> Result<Vec<u8>, String> {
        self.poll_mailbox_after_named(self.named_observation()?)
    }
    fn poll_mailbox_after_named(&self, named: libc::stat) -> Result<Vec<u8>, String> {
        let before = self.validate_after_named(&named)?;
        if named.st_size == 0 {
            // Only the original guarded empty mailbox may be published between
            // named and held observations. Recheck identities and all security
            // attributes, admit no bytes, then use the next existing 25ms poll.
            let fresh = self.named_observation()?;
            self.validate_after_named(&fresh)?;
            return Ok(Vec::new());
        }
        if before.len() != named.st_size as u64 {
            return Err("measurement file lost held/named binding".into());
        }
        self.poll_mailbox_after_check(before)
    }
    fn poll_mailbox_after_check(&self, before: std::fs::Metadata) -> Result<Vec<u8>, String> {
        // An observed empty original mailbox has no request to admit. Its creator
        // may publish before the next poll, which rechecks every file binding and
        // reads the complete nonempty bytes under the unchanged strict guard.
        if before.len() == 0 {
            return Ok(Vec::new());
        }
        self.bytes_after_check(before)
    }
    fn bytes_after_check(&self, before: std::fs::Metadata) -> Result<Vec<u8>, String> {
        use std::os::unix::fs::FileExt;
        let mut bytes = vec![0; before.len() as usize];
        let mut offset = 0;
        while offset < bytes.len() {
            let n = self
                .file
                .read_at(&mut bytes[offset..], offset as u64)
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("measurement file truncated".into());
            }
            offset += n;
        }
        let after = self.check()?;
        if (
            before.len(),
            before.mtime(),
            before.mtime_nsec(),
            before.ctime(),
            before.ctime_nsec(),
        ) != (
            after.len(),
            after.mtime(),
            after.mtime_nsec(),
            after.ctime(),
            after.ctime_nsec(),
        ) {
            return Err("measurement file changed during read".into());
        }
        Ok(bytes)
    }
    fn matches_reference(&self, reference: &Value) -> Result<(), String> {
        let m = self.check()?;
        let id = reference
            .get("identity")
            .ok_or("measurement reference identity absent")?;
        for (key, value) in [
            ("dev", m.dev()),
            ("ino", m.ino()),
            ("uid", m.uid() as u64),
            ("mode", m.mode() as u64),
            ("nlink", m.nlink()),
        ] {
            if id.get(key).map(|v| {
                if v.is_string() {
                    v.as_str().unwrap().to_owned()
                } else {
                    v.to_string()
                }
            }) != Some(value.to_string())
            {
                return Err(format!("measurement reference {key} differs"));
            }
        }
        if reference.get("path").and_then(Value::as_str) != self.path.to_str() {
            return Err("measurement reference path differs".into());
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Capture {
    pub id: String,
    pub lines: Vec<Value>,
    pub response: Option<Vec<u8>>,
    pub error: Option<String>,
    pub truncated: bool,
    pub(super) pending_bytes: Vec<u8>,
    pub(super) pending_truncated: bool,
    pub(super) incomplete: bool,
}
impl Capture {
    fn progress(&mut self, bytes: &[u8], truncated: bool) {
        self.pending_bytes = bytes[..bytes.len().min(MAX_FRAME)].to_vec();
        self.pending_truncated = truncated || bytes.len() > MAX_FRAME;
    }
    fn finish_incomplete(&mut self) {
        if !self.pending_bytes.is_empty() {
            self.incomplete = true;
            self.truncated |= self.pending_truncated;
            if self.lines.len() < 4 {
                self.lines.push(json!({"bytesBase64":encoded(&self.pending_bytes),"truncated":self.pending_truncated,"readError":null,"incomplete":true}));
            } else {
                self.truncated = true;
            }
            self.error =
                Some("measurement original stdout incomplete at deadline or cancellation".into());
        }
    }
    pub(super) fn observe(&mut self, bytes: &[u8], truncated: bool, read_error: Option<String>) {
        self.pending_bytes.clear();
        self.pending_truncated = false;
        if self.lines.len() >= 4 {
            self.truncated = true;
            self.error = Some("measurement original stdout line count exceeded".into());
            return;
        }
        self.lines.push(
            json!({"bytesBase64":encoded(bytes),"truncated":truncated,"readError":read_error}),
        );
        if truncated || read_error.is_some() {
            self.truncated |= truncated;
            self.error = Some("measurement original stdout failed or truncated".into());
            return;
        }
        match serde_json::from_slice::<Value>(bytes) {
            Ok(value)
                if value["type"] == "response"
                    && value["id"] == self.id
                    && value["ok"] == true
                    && successful_cli_result(&value["result"])
                    && bytes.ends_with(b"\n")
                    && self.response.is_none() =>
            {
                self.response = Some(bytes.to_vec())
            }
            _ => {
                self.error = Some(
                    "measurement malformed, mismatched, failed or duplicate original response"
                        .into(),
                )
            }
        }
    }
}

pub(super) fn read_original(
    reader: &mut impl BufRead,
) -> (Vec<u8>, bool, Result<usize, std::io::Error>) {
    read_original_progress(reader, |_, _| {})
}

fn read_original_progress(
    reader: &mut impl BufRead,
    mut progress: impl FnMut(&[u8], bool),
) -> (Vec<u8>, bool, Result<usize, std::io::Error>) {
    let mut bytes = Vec::new();
    let mut truncated = false;
    let mut total = 0;
    loop {
        let available = match reader.fill_buf() {
            Ok(value) => value,
            Err(e) => return (bytes, truncated, Err(e)),
        };
        if available.is_empty() {
            return (bytes, truncated, Ok(total));
        }
        let count = available
            .iter()
            .position(|v| *v == b'\n')
            .map(|n| n + 1)
            .unwrap_or(available.len());
        let complete = available[count - 1] == b'\n';
        let keep = (MAX_FRAME - bytes.len()).min(count);
        bytes.extend_from_slice(&available[..keep]);
        truncated |= keep < count;
        total += count;
        progress(&bytes, truncated);
        reader.consume(count);
        if complete || truncated {
            return (bytes, truncated, Ok(total));
        }
    }
}

pub(super) fn read_original_captured(
    reader: &mut impl BufRead,
    capture: &std::sync::Mutex<Option<Capture>>,
) -> (Vec<u8>, bool, Result<usize, std::io::Error>) {
    let (bytes, truncated, result) = read_original_progress(reader, |bytes, truncated| {
        if let Ok(mut slot) = capture.lock() {
            if let Some(capture) = slot.as_mut() {
                capture.progress(bytes, truncated);
            }
        }
    });
    if let Ok(mut slot) = capture.lock() {
        if let Some(capture) = slot.as_mut() {
            capture.observe(
                &bytes,
                truncated,
                result.as_ref().err().map(ToString::to_string),
            );
        }
    }
    (bytes, truncated, result)
}

pub(super) struct Controller {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    _worker: Arc<ResidentQueryWorker>,
}
impl Drop for Controller {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl ResidentQueryWorker {
    fn write_measurement_bytes(
        &self,
        bytes: &[u8],
        cancelled: &AtomicBool,
        deadline: Instant,
        observed: &mut Value,
    ) -> Result<usize, String> {
        use std::os::fd::AsRawFd;
        // Fixed probe/cancel frames stay below PIPE_BUF. Poll while holding the
        // same stdin mutex, so a product writer cannot consume pipe capacity
        // between the readiness check and the one atomic frame write.
        if bytes.len() > 512 {
            return Err("measurement write frame exceeds atomic bound".into());
        }
        let mut stdin = loop {
            if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                return Err("measurement stdin cancelled or timed out".into());
            }
            match self.stdin.try_lock() {
                Ok(value) => break value,
                Err(std::sync::TryLockError::Poisoned(_)) => {
                    return Err("measurement stdin lock poisoned".into())
                }
                Err(_) => std::thread::sleep(Duration::from_millis(5)),
            }
        };
        loop {
            if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                return Err("measurement pipe cancelled or timed out".into());
            }
            let mut poll = libc::pollfd {
                fd: stdin.as_raw_fd(),
                events: libc::POLLOUT,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut poll, 1, 20) };
            if ready < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error.to_string());
            }
            if ready == 0 {
                continue;
            }
            if poll.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                return Err("measurement stdin pipe unavailable".into());
            }
            return write_original(&mut *stdin, bytes, observed);
        }
    }
    pub(super) fn measurement_request(
        &self,
        id: &str,
        cancelled: &AtomicBool,
        payload: &mut Value,
    ) -> Result<(), String> {
        self.measurement_request_until(
            id,
            cancelled,
            payload,
            Instant::now() + Duration::from_secs(10),
        )
    }
    fn measurement_request_until(
        &self,
        id: &str,
        cancelled: &AtomicBool,
        payload: &mut Value,
        deadline: Instant,
    ) -> Result<(), String> {
        let request = json!({"type":"request","id":id,"capabilityId":"knowledge.cli","input":{"args":["status","--json"]}});
        let mut bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        payload["attemptedRequestBytesBase64"] = json!(encoded(&bytes));
        payload["requestBytesBase64"] = json!("");
        payload["writtenBytes"] = json!(0);
        payload["flushOutcome"] = json!("not-attempted");
        payload["writeOutcome"] = json!("not-written");
        payload["readOutcome"] = json!("not-read");
        payload["outputTruncated"] = json!(false);
        payload["outputIncomplete"] = json!(false);
        let (sender, receiver) = mpsc::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| "measurement pending lock poisoned")?;
            if pending.contains_key(id) {
                return Err("measurement pending request ID conflict".into());
            }
            pending.insert(id.to_owned(), sender);
        }
        {
            let mut capture = self
                .measurement_capture
                .lock()
                .map_err(|_| "measurement capture lock poisoned")?;
            if capture.is_some() {
                self.pending
                    .lock()
                    .map_err(|_| "measurement pending lock poisoned")?
                    .remove(id);
                return Err("measurement probe already in progress".into());
            }
            *capture = Some(Capture {
                id: id.to_owned(),
                ..Default::default()
            });
        }
        let mut outcome = (|| -> Result<(), String> {
            self.write_measurement_bytes(&bytes, cancelled, deadline, payload)?;
            payload["writeOutcome"] = json!("flushed");
            loop {
                if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                    return Err("measurement original response cancelled or timed out".into());
                }
                if let Some(error) = self
                    .measurement_capture
                    .lock()
                    .map_err(|_| "measurement capture lock poisoned")?
                    .as_ref()
                    .and_then(|v| v.error.clone())
                {
                    return Err(error);
                }
                match receiver.recv_timeout(Duration::from_millis(20)) {
                    Ok(result) => {
                        result?;
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => {
                        return Err("measurement original response reader disconnected".into())
                    }
                }
            }
            let capture = self
                .measurement_capture
                .lock()
                .map_err(|_| "measurement capture lock poisoned")?;
            let capture = capture
                .as_ref()
                .ok_or("measurement original capture missing")?;
            if capture.error.is_some()
                || capture.truncated
                || !capture.pending_bytes.is_empty()
                || capture.response.is_none()
                || capture.lines.len() != 1
            {
                return Err("measurement original response provenance invalid".into());
            }
            payload["responseBytesBase64"] = json!(encoded(capture.response.as_ref().unwrap()));
            payload["readOutcome"] = json!("matched");
            Ok(())
        })();
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(id);
        }
        if outcome.is_err() {
            let cancel = json!({"type":"cancel","id":id});
            if let Ok(mut bytes) = serde_json::to_vec(&cancel) {
                bytes.push(b'\n');
                let allowed = AtomicBool::new(false);
                let mut observed = json!({});
                payload["cancelOutcome"] = json!(self
                    .write_measurement_bytes(
                        &bytes,
                        &allowed,
                        Instant::now() + Duration::from_millis(100),
                        &mut observed
                    )
                    .map(|_| "flushed".to_owned())
                    .unwrap_or_else(|e| e));
                payload["cancelWrite"] = observed;
            }
        }
        if let Ok(mut slot) = self.measurement_capture.lock() {
            if let Some(mut capture) = slot.take() {
                capture.finish_incomplete();
                if outcome.is_ok()
                    && (capture.error.is_some()
                        || capture.truncated
                        || capture.incomplete
                        || capture.lines.len() != 1
                        || capture.response.is_none())
                {
                    outcome = Err("measurement final original response provenance invalid".into());
                }
                payload["originalStdoutLines"] = json!(capture.lines);
                payload["outputTruncated"] = json!(capture.truncated);
                payload["outputIncomplete"] = json!(capture.incomplete);
                if let Some(error) = capture.error {
                    payload["readError"] = json!(error);
                }
            }
        }
        if let Err(error) = &outcome {
            if payload["writeOutcome"] != "flushed" {
                payload["writeOutcome"] = json!("failed");
                payload["writeError"] = json!(error);
            } else {
                payload["readOutcome"] = json!("failed");
            }
        }
        outcome
    }
}

fn executable_metadata(m: &std::fs::Metadata) -> Value {
    json!({"dev":m.dev().to_string(),"ino":m.ino().to_string(),"uid":m.uid().to_string(),"mode":m.mode(),"nlink":m.nlink(),"bytes":m.len().to_string(),
        "mtimeNs":(m.mtime() as i128*1000000000+m.mtime_nsec() as i128).to_string(),
        "ctimeNs":(m.ctime() as i128*1000000000+m.ctime_nsec() as i128).to_string()})
}

// A ctime transition across execution needs fresh exact-content proof. It never
// relaxes ctime during a read, immutable configuration, or private-file guards.
struct ExecutableFile {
    parent: File,
    file: File,
    path: PathBuf,
    parent_path: PathBuf,
    parent_identity: (u64, u64, u32, u32),
    before: std::fs::Metadata,
}
impl ExecutableFile {
    fn open(path: &Path) -> Result<Self, String> {
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::ffi::OsStrExt;
        if !path.is_absolute()
            || std::fs::canonicalize(path)
                .map_err(|e| e.to_string())?
                .as_os_str()
                != path.as_os_str()
        {
            return Err("measurement current App executable alias".into());
        }
        let parent_path = path
            .parent()
            .ok_or("measurement executable parent missing")?
            .to_path_buf();
        let parent = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(&parent_path)
            .map_err(|e| e.to_string())?;
        let p = parent.metadata().map_err(|e| e.to_string())?;
        let name = std::ffi::CString::new(
            path.file_name()
                .ok_or("measurement executable leaf missing")?
                .as_bytes(),
        )
        .map_err(|e| e.to_string())?;
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let before = file.metadata().map_err(|e| e.to_string())?;
        let value = Self {
            parent,
            file,
            path: path.to_path_buf(),
            parent_path,
            parent_identity: (p.dev(), p.ino(), p.uid(), p.mode()),
            before,
        };
        value.check()?;
        Ok(value)
    }
    fn check(&self) -> Result<(), String> {
        let p = self.parent.metadata().map_err(|e| e.to_string())?;
        let named_parent =
            std::fs::symlink_metadata(&self.parent_path).map_err(|e| e.to_string())?;
        if !p.is_dir()
            || !named_parent.is_dir()
            || p.uid() != unsafe { libc::geteuid() }
            || p.mode() & 0o022 != 0
            || (p.dev(), p.ino(), p.uid(), p.mode()) != self.parent_identity
            || (
                named_parent.dev(),
                named_parent.ino(),
                named_parent.uid(),
                named_parent.mode(),
            ) != self.parent_identity
            || std::fs::canonicalize(&self.parent_path)
                .map_err(|e| e.to_string())?
                .as_os_str()
                != self.parent_path.as_os_str()
        {
            return Err("measurement executable parent binding changed".into());
        }
        let held = self.file.metadata().map_err(|e| e.to_string())?;
        let named = std::fs::symlink_metadata(&self.path).map_err(|e| e.to_string())?;
        if !held.is_file()
            || !named.is_file()
            || held.uid() != unsafe { libc::geteuid() }
            || held.mode() & 0o022 != 0
            || held.nlink() != 1
            || held.len() > MAX_EXECUTABLE
            || executable_metadata(&held) != executable_metadata(&self.before)
            || executable_metadata(&named) != executable_metadata(&self.before)
            || std::fs::canonicalize(&self.path)
                .map_err(|e| e.to_string())?
                .as_os_str()
                != self.path.as_os_str()
        {
            return Err("measurement executable held/named metadata changed during read".into());
        }
        Ok(())
    }
    fn binding(
        &self,
        reference: &Value,
        deadline: Instant,
        reader: &mut impl Read,
    ) -> Result<Value, String> {
        self.binding_cancellable(reference, deadline, reader, &AtomicBool::new(false))
    }
    fn binding_cancellable(
        &self,
        reference: &Value,
        deadline: Instant,
        reader: &mut impl Read,
        cancelled: &AtomicBool,
    ) -> Result<Value, String> {
        if cancelled.load(Ordering::Acquire) {
            return Err("measurement executable read cancelled".into());
        }
        if Instant::now() >= deadline {
            return Err("measurement executable original deadline elapsed".into());
        }
        if reference["path"] != json!(self.path) {
            return Err("measurement current App executable path differs".into());
        }
        let observed = executable_metadata(&self.before);
        for key in ["dev", "ino", "uid", "mode", "nlink", "bytes", "mtimeNs"] {
            let expected = &reference["identity"][key];
            let current = &observed[key];
            if expected
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| expected.to_string())
                != current
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| current.to_string())
            {
                return Err(format!("measurement current App {key} binding changed"));
            }
        }
        let expected_hash = reference["sha256"]
            .as_str()
            .ok_or("measurement executable SHA256 absent")?;
        if reference["bytes"].as_u64() != Some(self.before.len())
            || expected_hash.len() != 64
            || !expected_hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || reference["identity"]["ctimeNs"]
                .as_str()
                .is_none_or(|s| s.parse::<i128>().is_err())
        {
            return Err("measurement executable bounded SHA256/ctime reference invalid".into());
        }
        self.check()?;
        let mut hash = sha2::Sha256::new();
        let mut buffer = [0; 64 * 1024];
        let mut total = 0u64;
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err("measurement executable read cancelled".into());
            }
            if Instant::now() >= deadline {
                return Err("measurement executable original deadline elapsed".into());
            }
            let count = reader.read(&mut buffer).map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > self.before.len() || total > MAX_EXECUTABLE {
                return Err("measurement executable exceeded read bound".into());
            }
            hash.update(&buffer[..count]);
        }
        self.check()?;
        if Instant::now() >= deadline {
            return Err("measurement executable original deadline elapsed".into());
        }
        let digest = format!("{:x}", hash.finalize());
        if total != self.before.len() || digest != expected_hash {
            return Err("measurement original executable content SHA256 changed".into());
        }
        let transition = if observed["ctimeNs"] == reference["identity"]["ctimeNs"] {
            Value::Null
        } else {
            json!({"fromNs":reference["identity"]["ctimeNs"],"toNs":observed["ctimeNs"],"changedFields":["ctimeNs"],"contentSha256Verified":true,"cause":"NOT_ATTRIBUTED"})
        };
        Ok(
            json!({"schemaVersion":"phase-e-executable-binding-v1","status":"pass","path":self.path,"bytes":total,"sha256":digest,"originalIdentity":reference["identity"],"observedIdentity":observed,"freshContentRead":true,"heldNamedStableDuringRead":true,"ctimeTransition":transition}),
        )
    }
}
fn current_executable_binding(
    exe: &Path,
    reference: &Value,
    deadline: Instant,
) -> Result<Value, String> {
    let held = ExecutableFile::open(exe)?;
    held.binding(reference, deadline, &mut &held.file)
}

fn deferred_policy(config: &Value) -> Result<bool, String> {
    match (
        config["schemaVersion"].as_str(),
        config.get("startPolicy").and_then(Value::as_str),
    ) {
        (Some("phase-e-resident-control-v1"), None) if config.get("startPolicy").is_none() => {
            Ok(false)
        }
        (Some("phase-e-resident-control-v2"), Some("after-authenticated-workflow-request")) => {
            Ok(true)
        }
        _ => Err("measurement unknown control version/policy".into()),
    }
}
fn await_trigger(
    mailbox: &PrivateFile,
    cancelled: &AtomicBool,
    deadline: Option<Instant>,
    mut validate: impl FnMut() -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err("measurement controller cancelled".into());
        }
        if deadline.is_some_and(|at| Instant::now() >= at) {
            return Err("measurement control timeout".into());
        }
        validate()?;
        let bytes = mailbox.poll_mailbox()?;
        if !bytes.is_empty() && bytes.ends_with(b"\n") {
            return Ok(bytes);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

pub(super) fn start(worker: Arc<ResidentQueryWorker>) -> Result<Option<Controller>, String> {
    let Some(path) = std::env::var_os("BROKER_PHASE_E_NATIVE_WARMUP_CONTROL_FILE") else {
        return Ok(None);
    };
    if !crate::startup::full_startup_enabled()? {
        return Err("measurement control requires validated owned full startup".into());
    }
    crate::broker::phase_e_native::measurement_sink_ready()?;
    let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
    let context: Value =
        serde_json::from_str(&io.node_storage_context()?).map_err(|e| e.to_string())?;
    let path = PathBuf::from(path);
    if path
        != Path::new(context["home"].as_str().ok_or("measurement home missing")?)
            .join(".owned-warmup-control.json")
    {
        return Err("measurement control outside original owned home".into());
    }
    let config_file = PrivateFile::open(&path, MAX_CONTROL)?;
    let config_bytes = config_file.bytes()?;
    let config: Value = serde_json::from_slice(&config_bytes).map_err(|e| e.to_string())?;
    let nonce = std::env::var("BROKER_PHASE_E_NATIVE_REPORT_NONCE").map_err(|e| e.to_string())?;
    let deferred = deferred_policy(&config)?;
    if config["reportNonce"] != nonce
        || config["fixtureNonce"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.len() > 128)
        || config["fixtureRoot"] != context["root"]
        || config["storageContext"]["rootIdentity"] != context["rootIdentity"]
        || config["storageContext"]["homeIdentity"] != context["homeIdentity"]
        || config["creator"]["uid"].as_u64() != Some(unsafe { libc::geteuid() } as u64)
    {
        return Err("measurement immutable fixture/run config mismatch".into());
    }
    crate::broker::phase_e_native::measurement_sink_matches(&config["reportFile"])?;
    let assets: Value = serde_json::from_str(
        &io.read_text(".owned-startup.json")?
            .ok_or("measurement original source context missing")?,
    )
    .map_err(|e| e.to_string())?;
    let source = config["sourceAssets"]
        .as_array()
        .ok_or("measurement original source assets absent")?;
    if source.len() != 3
        || source[0]["path"]
            != json!(Path::new(
                assets["cliBundle"]
                    .as_str()
                    .ok_or("measurement CLI bundle missing")?
            )
            .join("penguin.mjs"))
        || source[0]["sha256"] != assets["cliSha256"]
        || source[1]["path"] != json!(Path::new(assets["cliBundle"].as_str().unwrap()).join("node"))
        || source[1]["sha256"] != assets["nodeSha256"]
        || source[2]["path"]
            != json!(Path::new(
                assets["mcpBundle"]
                    .as_str()
                    .ok_or("measurement MCP bundle missing")?
            )
            .join("dist/index.js"))
        || source[2]["sha256"] != assets["mcpSha256"]
    {
        return Err("measurement original source assets differ from validated startup".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // The fresh read consumes the existing controller budget; it creates no
    // extra timeout or renewal after a metadata transition.
    let initial_deadline = (!deferred).then(|| Instant::now() + Duration::from_secs(30));
    let executable_binding = if let Some(deadline) = initial_deadline {
        current_executable_binding(&exe, &config["executable"], deadline)?
    } else {
        Value::Null
    };
    let original_root = identity(std::process::id())?;
    let mailbox_path =
        Path::new(context["home"].as_str().unwrap()).join(".owned-warmup-request.json");
    let mailbox = PrivateFile::open(&mailbox_path, MAX_CONTROL)?;
    mailbox.matches_reference(&config["requestFile"])?;
    if mailbox.check()?.len() != 0 {
        return Err("measurement request mailbox must initially be empty".into());
    }
    let config_hash = sha(&config_bytes);
    let stop = Arc::new(AtomicBool::new(false));
    let cancelled = stop.clone();
    let retained = worker.clone();
    let thread = std::thread::spawn(move || {
        let origin = Instant::now();
        let mut payload = json!({"kind":"native-resident-warmup","status":"blocked","controllerOutcome":"blocked","reportNonce":nonce,"fixtureRoot":context["root"],"fixtureNonce":config["fixtureNonce"],"controlSha256":config_hash,"clock":"native-process-instant-relative-nanoseconds","executablePath":std::env::current_exe().ok(),"executableBinding":executable_binding});
        let outcome = (|| -> Result<(), String> {
            if deferred {
                let waiting = json!({"kind":"native-resident-awaiting-workflow","status":"waiting","schemaVersion":"phase-e-resident-handoff-v1","startPolicy":"after-authenticated-workflow-request","reportNonce":nonce,"fixtureRoot":context["root"],"fixtureNonce":config["fixtureNonce"],"controlSha256":config_hash,"rootIdentity":original_root,"waitingAtMs":wall_ms(),"waitingAtMonotonicNs":origin.elapsed().as_nanos().to_string()});
                payload["handoff"] = waiting.clone();
                crate::broker::phase_e_native::write_measurement_report(&waiting)?;
            }
            let bytes = await_trigger(&mailbox, &cancelled, initial_deadline, || {
                if config_file.bytes()? != config_bytes {
                    return Err("measurement immutable config changed while waiting".into());
                }
                crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
                if !same_identity(&original_root, &identity(std::process::id())?) {
                    return Err("measurement original root changed while waiting".into());
                }
                Ok(())
            })?;
            // First COMPLETE original request fixes the budget before fresh reads.
            let armed = Instant::now();
            let deadline = initial_deadline.unwrap_or(armed + Duration::from_secs(30));
            payload["triggerSha256"] = json!(sha(&bytes));
            payload["triggerBytesBase64"] = json!(encoded(&bytes));
            if deferred {
                let arm = json!({"kind":"native-resident-armed","status":"armed","schemaVersion":"phase-e-resident-handoff-v1","startPolicy":"after-authenticated-workflow-request","reportNonce":nonce,"fixtureRoot":context["root"],"fixtureNonce":config["fixtureNonce"],"controlSha256":config_hash,"rootIdentity":original_root,"triggerSha256":sha(&bytes),"triggerBytesBase64":encoded(&bytes),"armedAtMs":wall_ms(),"armedAtMonotonicNs":origin.elapsed().as_nanos().to_string(),"bindingBudgetMs":30000});
                payload["armReceipt"] = arm.clone();
                crate::broker::phase_e_native::write_measurement_report(&arm)?;
                let held = ExecutableFile::open(&exe)?;
                payload["executableBinding"] = held.binding_cancellable(
                    &config["executable"],
                    deadline,
                    &mut &held.file,
                    &cancelled,
                )?;
                // A post-human-wait read must use the original source bytes too.
                for reference in config["sourceAssets"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .chain(config.get("sourceModelManifest").filter(|v| !v.is_null()))
                {
                    let path = Path::new(
                        reference["path"]
                            .as_str()
                            .ok_or("measurement source path absent")?,
                    );
                    let held = ExecutableFile::open(path)?;
                    held.binding_cancellable(reference, deadline, &mut &held.file, &cancelled)?;
                    if cancelled.load(Ordering::Acquire) {
                        return Err("measurement fresh source read cancelled".into());
                    }
                }
            }
            if config_file.bytes()? != config_bytes {
                return Err("measurement immutable config changed".into());
            }
            crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
            let request: Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("measurement trigger invalid: {e}"))?;
            let mut allowed = vec![
                "schemaVersion",
                "id",
                "fixtureNonce",
                "reportNonce",
                "rootIdentity",
                "completedObservedAtMs",
                "completedObservedAtMonotonicNs",
                "requestedAtMs",
                "requestedAtMonotonicNs",
            ];
            if deferred {
                allowed.extend([
                    "workflowSha256",
                    "workflowCompletedAtMs",
                    "humanWaitSha256",
                    "preauthHeadSha256",
                    "preauthCount",
                ]);
            }
            if request.as_object().is_none_or(|object| {
                object.len() != allowed.len()
                    || object.keys().any(|key| !allowed.contains(&key.as_str()))
            }) {
                return Err("measurement trigger unknown or missing fields".into());
            }
            payload["triggerSha256"] = json!(sha(&bytes));
            payload["triggerBytesBase64"] = json!(encoded(&bytes));
            payload["requestId"] = request["id"].clone();
            payload["rootIdentity"] = request["rootIdentity"].clone();
            let actual_root = identity(std::process::id())?;
            if request["schemaVersion"]
                != if deferred {
                    "phase-e-resident-trigger-v2"
                } else {
                    "phase-e-resident-trigger-v1"
                }
                || request["reportNonce"] != nonce
                || request["fixtureNonce"] != config["fixtureNonce"]
                || !same_identity(&request["rootIdentity"], &actual_root)
                || request["rootIdentity"]["executablePath"] != config["executable"]["path"]
                || request["id"]
                    .as_str()
                    .is_none_or(|id| !id.starts_with("phase-e-warmup-") || id.len() > 128)
                || request["completedObservedAtMs"].as_u64().is_none()
                || request["requestedAtMs"].as_u64().is_none_or(|at| {
                    at < request["completedObservedAtMs"]
                        .as_u64()
                        .unwrap_or(u64::MAX)
                        || at > wall_ms()
                        || wall_ms().saturating_sub(at) > 30000
                })
            {
                return Err("measurement trigger root/run/nonce/order mismatch".into());
            }
            let before_ns = request["completedObservedAtMonotonicNs"]
                .as_str()
                .and_then(|s| s.parse::<u128>().ok())
                .ok_or("measurement collector observation monotonic absent")?;
            let request_ns = request["requestedAtMonotonicNs"]
                .as_str()
                .and_then(|s| s.parse::<u128>().ok())
                .ok_or("measurement collector trigger monotonic absent")?;
            if request_ns < before_ns {
                return Err("measurement collector monotonic order mismatch".into());
            }
            if deferred
                && (request["workflowCompletedAtMs"].as_f64().is_none_or(|at| {
                    !at.is_finite()
                        || at <= 0.0
                        || at > request["requestedAtMs"].as_u64().unwrap_or(0) as f64
                }) || request["workflowSha256"].as_str().is_none_or(|digest| {
                    digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit())
                }))
            {
                return Err("measurement workflow request binding invalid".into());
            }
            if deferred
                && (request["preauthCount"]
                    .as_u64()
                    .is_none_or(|count| count == 0 || count > 16384)
                    || ["humanWaitSha256", "preauthHeadSha256"].iter().any(|key| {
                        request[*key].as_str().is_none_or(|digest| {
                            digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    }))
            {
                return Err("measurement original wait/observation receipt absent".into());
            }
            if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                return Err("measurement original binding budget cancelled or elapsed".into());
            }
            if !crate::startup::measurement_tasks_completed() {
                return Err("measurement original startup tasks incomplete or failed".into());
            }
            let child_pid = retained
                .child
                .lock()
                .map_err(|_| "measurement child lock poisoned")?
                .id();
            let before = identity(child_pid)?;
            if before["executablePath"] != json!(retained.measurement_node)
                || !retained.measurement_node.starts_with(
                    Path::new(context["home"].as_str().unwrap()).join(".penguin/runtimes"),
                )
                || retained
                    .measurement_node
                    .file_name()
                    .is_none_or(|name| name != "node")
            {
                return Err("measurement must use original retained managed resident child".into());
            }
            payload["workerIdentity"] = before.clone();
            payload["runtimeNode"] = json!(retained.measurement_node);
            payload["runtimeCli"] = json!(retained.measurement_cli);
            payload["sourceAssets"] = config["sourceAssets"].clone();
            payload["sourceModelManifest"] = config["sourceModelManifest"].clone();
            if mailbox.bytes()? != bytes || config_file.bytes()? != config_bytes {
                return Err("measurement original trigger/config changed before transport".into());
            }
            if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                return Err("measurement original binding budget cancelled or elapsed".into());
            }
            payload["bindingFinishedAtMs"] = json!(wall_ms());
            payload["bindingFinishedAtMonotonicNs"] =
                json!(origin.elapsed().as_nanos().to_string());
            payload["startedAtMs"] = json!(wall_ms());
            payload["startedAtMonotonicNs"] = json!(origin.elapsed().as_nanos().to_string());
            let result = retained.measurement_request(
                request["id"].as_str().unwrap(),
                &cancelled,
                &mut payload,
            );
            payload["finishedAtMs"] = json!(wall_ms());
            payload["finishedAtMonotonicNs"] = json!(origin.elapsed().as_nanos().to_string());
            result?;
            if !same_identity(&before, &identity(child_pid)?)
                || config_file.bytes()? != config_bytes
                || mailbox.bytes()? != bytes
            {
                return Err("measurement worker/control identity changed during probe".into());
            }
            payload["controllerOutcome"] = json!("completed");
            Ok(())
        })();
        match outcome {
            Ok(()) => payload["status"] = json!("pass"),
            Err(error) => {
                payload["error"] = json!(error);
                if cancelled.load(Ordering::Acquire) {
                    payload["controllerOutcome"] = json!("cancelled");
                }
            }
        }
        if let Err(error) = crate::broker::phase_e_native::write_measurement_report(&payload) {
            eprintln!("[phase-e-native] original measurement sink rejected: {error}");
        }
    });
    Ok(Some(Controller {
        stop,
        thread: Some(thread),
        _worker: worker,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deferred_policy_rejects_legacy_relabel_and_unknown_versions() {
        assert!(!deferred_policy(&json!({"schemaVersion":"phase-e-resident-control-v1"})).unwrap());
        assert!(deferred_policy(&json!({"schemaVersion":"phase-e-resident-control-v2","startPolicy":"after-authenticated-workflow-request"})).unwrap());
        for value in [
            json!({"schemaVersion":"phase-e-resident-control-v1","startPolicy":"after-authenticated-workflow-request"}),
            json!({"schemaVersion":"phase-e-resident-control-v2"}),
            json!({"schemaVersion":"phase-e-resident-control-v9"}),
        ] {
            assert!(deferred_policy(&value).is_err());
        }
    }
    #[test]
    fn deferred_unarmed_mailbox_ignores_old_budget_and_cancels_partial_original() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("mailbox");
        std::fs::write(&path, b"{partial").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let stop = cancel.clone();
        // Simulated old >30/>60s delay: immediate's fixed deadline has elapsed.
        let old = Instant::now() - Duration::from_secs(61);
        assert!(await_trigger(
            &mailbox,
            &cancel,
            Some(old + Duration::from_secs(30)),
            || Ok(())
        )
        .unwrap_err()
        .contains("timeout"));
        let (sent, received) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            await_trigger(&mailbox, &stop, None, || {
                let _ = sent.send(());
                Ok(())
            })
        });
        received.recv_timeout(Duration::from_secs(1)).unwrap();
        cancel.store(true, Ordering::Release);
        assert!(worker.join().unwrap().unwrap_err().contains("cancelled"));
    }
    #[test]
    fn deferred_first_complete_mailbox_is_original_and_tamper_fails_before_arm() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("mailbox");
        std::fs::write(&path, b"original\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
        let cancelled = AtomicBool::new(false);
        assert_eq!(
            await_trigger(&mailbox, &cancelled, None, || Ok(())).unwrap(),
            b"original\n"
        );
        assert!(
            await_trigger(&mailbox, &cancelled, None, || Err("config replaced".into()))
                .unwrap_err()
                .contains("config replaced")
        );
        std::fs::rename(&path, path.with_extension("old")).unwrap();
        std::fs::write(&path, b"replacement\n").unwrap();
        assert!(await_trigger(&mailbox, &cancelled, None, || Ok(())).is_err());
    }

    fn executable_reference(path: &Path) -> Value {
        let m = std::fs::symlink_metadata(path).unwrap();
        json!({"path":path,"bytes":m.len(),"sha256":sha(&std::fs::read(path).unwrap()),"identity":{
            "dev":m.dev().to_string(),"ino":m.ino().to_string(),"uid":m.uid().to_string(),"mode":m.mode(),"nlink":m.nlink(),"bytes":m.len().to_string(),
            "mtimeNs":(m.mtime() as i128*1000000000+m.mtime_nsec() as i128).to_string(),
            "ctimeNs":(m.ctime() as i128*1000000000+m.ctime_nsec() as i128).to_string()}})
    }

    #[test]
    fn deferred_fresh_executable_read_observes_cancellation_between_original_chunks() {
        use std::os::unix::fs::PermissionsExt;
        struct CancelAfterRead<'a> {
            file: &'a File,
            cancelled: &'a AtomicBool,
        }
        impl Read for CancelAfterRead<'_> {
            fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
                let read = self.file.read(bytes)?;
                self.cancelled.store(true, Ordering::Release);
                Ok(read)
            }
        }
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("cancel-executable");
        std::fs::write(&path, vec![42; 128 * 1024]).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let reference = executable_reference(&path);
        let held = ExecutableFile::open(&path).unwrap();
        let cancelled = AtomicBool::new(false);
        let mut reader = CancelAfterRead {
            file: &held.file,
            cancelled: &cancelled,
        };
        let result = held.binding_cancellable(
            &reference,
            Instant::now() + Duration::from_secs(30),
            &mut reader,
            &cancelled,
        );
        assert!(result.unwrap_err().contains("cancelled"));
    }

    #[test]
    fn executable_binding_admits_only_fresh_same_content_ctime_transition() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("executable");
        std::fs::write(&path, b"original executable bytes").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let original = executable_reference(&path);
        let unchanged =
            current_executable_binding(&path, &original, Instant::now() + Duration::from_secs(30))
                .unwrap();
        assert!(unchanged["ctimeTransition"].is_null());
        assert_eq!(unchanged["freshContentRead"], true);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let current = executable_reference(&path);
        assert_ne!(
            original["identity"]["ctimeNs"],
            current["identity"]["ctimeNs"]
        );
        for key in ["dev", "ino", "uid", "mode", "nlink", "bytes", "mtimeNs"] {
            assert_eq!(original["identity"][key], current["identity"][key], "{key}");
        }
        let result =
            current_executable_binding(&path, &original, Instant::now() + Duration::from_secs(30));
        assert!(
            result.is_ok(),
            "ctime-only transition with exact same freshly verified bytes must admit: {result:?}"
        );
        let observation = result.unwrap();
        assert_eq!(observation["freshContentRead"], true);
        assert_eq!(observation["heldNamedStableDuringRead"], true);
        assert_eq!(observation["originalIdentity"], original["identity"]);
        assert_eq!(observation["observedIdentity"], current["identity"]);
        assert_eq!(
            observation["ctimeTransition"]["fromNs"],
            original["identity"]["ctimeNs"]
        );
        assert_eq!(
            observation["ctimeTransition"]["toNs"],
            current["identity"]["ctimeNs"]
        );
        assert_eq!(observation["ctimeTransition"]["cause"], "NOT_ATTRIBUTED");
        assert_eq!(observation["sha256"], original["sha256"]);
    }

    fn restore_executable_times(path: &Path, original: &std::fs::Metadata) {
        use std::os::unix::ffi::OsStrExt;
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        let times = [
            libc::timespec {
                tv_sec: original.atime(),
                tv_nsec: original.atime_nsec(),
            },
            libc::timespec {
                tv_sec: original.mtime(),
                tv_nsec: original.mtime_nsec(),
            },
        ];
        assert_eq!(
            unsafe { libc::utimensat(libc::AT_FDCWD, name.as_ptr(), times.as_ptr(), 0) },
            0
        );
    }

    #[test]
    fn executable_binding_rejects_restored_mtime_bytes_and_stable_identity_mutations() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        for attack in [
            "same-size-restored-mtime",
            "replacement",
            "mode",
            "hardlink",
            "symlink",
            "owner-reference",
            "size-reference",
            "sha-reference",
            "mtime",
            "deadline",
            "oversized",
        ] {
            let fixture = crate::startup::test_support::OwnedFixture::new();
            let path = fixture.path().join("executable");
            std::fs::write(&path, b"original executable bytes").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            let before = std::fs::symlink_metadata(&path).unwrap();
            let mut original = executable_reference(&path);
            match attack {
                "same-size-restored-mtime" => {
                    std::fs::write(&path, b"mutated! executable bytes").unwrap();
                    restore_executable_times(&path, &before);
                    assert_eq!(
                        executable_reference(&path)["identity"]["mtimeNs"],
                        original["identity"]["mtimeNs"]
                    );
                    assert_eq!(
                        std::fs::symlink_metadata(&path).unwrap().len(),
                        before.len()
                    );
                }
                "replacement" | "symlink" => {
                    std::fs::rename(&path, fixture.path().join("original")).unwrap();
                    if attack == "symlink" {
                        symlink(fixture.path().join("original"), &path).unwrap();
                    } else {
                        std::fs::write(&path, b"original executable bytes").unwrap();
                        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                            .unwrap();
                        restore_executable_times(&path, &before);
                    }
                }
                "mode" => {
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap()
                }
                "hardlink" => std::fs::hard_link(&path, fixture.path().join("alias")).unwrap(),
                "owner-reference" => {
                    original["identity"]["uid"] = json!((before.uid() + 1).to_string())
                }
                "size-reference" => original["bytes"] = json!(before.len() + 1),
                "sha-reference" => original["sha256"] = json!("0".repeat(64)),
                "mtime" => {
                    let changed = OpenOptions::new().append(true).open(&path).unwrap();
                    changed.set_len(before.len() + 1).unwrap();
                    changed.set_len(before.len()).unwrap();
                }
                "oversized" => OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .unwrap()
                    .set_len(MAX_EXECUTABLE + 1)
                    .unwrap(),
                _ => {}
            }
            let deadline = if attack == "deadline" {
                Instant::now()
            } else {
                Instant::now() + Duration::from_secs(30)
            };
            let result = current_executable_binding(&path, &original, deadline);
            assert!(result.is_err(), "{attack} admitted: {result:?}");
            if attack == "same-size-restored-mtime" {
                assert!(
                    result.unwrap_err().contains("SHA256"),
                    "fresh content must detect same size/restored mtime"
                );
            }
        }
    }

    #[test]
    fn executable_binding_keeps_ctime_and_named_identity_strict_during_actual_read() {
        use std::os::unix::fs::PermissionsExt;
        struct DuringRead<'a> {
            file: &'a File,
            mutation: Option<Box<dyn FnOnce()>>,
        }
        impl Read for DuringRead<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                let count = self.file.read(buffer)?;
                if count > 0 {
                    if let Some(mutation) = self.mutation.take() {
                        mutation();
                    }
                }
                Ok(count)
            }
        }
        for attack in [
            "ctime-read-race",
            "replacement-read-race",
            "parent-mode-race",
            "deadline-read-race",
        ] {
            let fixture = crate::startup::test_support::OwnedFixture::new();
            let path = fixture.path().join("executable");
            std::fs::write(&path, vec![0x31; 130 * 1024]).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            let original = executable_reference(&path);
            let held = ExecutableFile::open(&path).unwrap();
            let changed_path = path.clone();
            let parent = fixture.path().to_path_buf();
            let changed_parent = parent.clone();
            let mut reader = DuringRead {
                file: &held.file,
                mutation: Some(Box::new(move || match attack {
                    "ctime-read-race" => std::fs::set_permissions(
                        &changed_path,
                        std::fs::Permissions::from_mode(0o700),
                    )
                    .unwrap(),
                    "parent-mode-race" => std::fs::set_permissions(
                        &changed_parent,
                        std::fs::Permissions::from_mode(0o755),
                    )
                    .unwrap(),
                    "deadline-read-race" => std::thread::sleep(Duration::from_millis(150)),
                    _ => {
                        std::fs::rename(&changed_path, changed_parent.join("original")).unwrap();
                        std::fs::write(&changed_path, vec![0x31; 130 * 1024]).unwrap();
                        std::fs::set_permissions(
                            &changed_path,
                            std::fs::Permissions::from_mode(0o700),
                        )
                        .unwrap();
                    }
                })),
            };
            let deadline = Instant::now()
                + if attack == "deadline-read-race" {
                    Duration::from_millis(100)
                } else {
                    Duration::from_secs(30)
                };
            let result = held.binding(&original, deadline, &mut reader);
            assert!(result.is_err(), "{attack} admitted: {result:?}");
            assert!(
                reader.mutation.is_none(),
                "actual read did not execute mutation"
            );
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    #[test]
    fn quality_mailbox_publication_between_named_and_held_observations_defers() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("mailbox");
        std::fs::write(&path, b"").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
        let named = mailbox.named_observation().unwrap();
        assert_eq!(named.st_size, 0);
        let mut creator = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        creator.write_all(b"{\"id\":\"original\"}\n").unwrap();
        creator.sync_all().unwrap();
        let held = creator.metadata().unwrap();
        assert_eq!((held.dev(), held.ino()), mailbox.id);
        assert!(
            mailbox.check_after_named(named).is_err(),
            "immutable reads remain strict"
        );
        assert!(mailbox.poll_mailbox_after_named(named).unwrap().is_empty());
        assert_eq!(mailbox.poll_mailbox().unwrap(), b"{\"id\":\"original\"}\n");
    }

    #[test]
    fn quality_mailbox_empty_window_never_admits_replacement_permissions_links_or_size() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        for attack in [
            "replacement",
            "public",
            "hardlink",
            "symlink",
            "oversized",
            "parent",
            "nonempty-change",
        ] {
            let fixture = crate::startup::test_support::OwnedFixture::new();
            let path = fixture.path().join("mailbox");
            std::fs::write(
                &path,
                if attack == "nonempty-change" {
                    b"partial".as_slice()
                } else {
                    b""
                },
            )
            .unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
            let named = mailbox.named_observation().unwrap();
            match attack {
                "replacement" | "symlink" => {
                    std::fs::rename(&path, fixture.path().join("alias")).unwrap();
                    if attack == "symlink" {
                        symlink(fixture.path().join("alias"), &path).unwrap();
                    } else {
                        std::fs::write(&path, b"forged\n").unwrap();
                        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                            .unwrap();
                    }
                }
                "public" => {
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap()
                }
                "hardlink" => std::fs::hard_link(&path, fixture.path().join("alias")).unwrap(),
                "oversized" => std::fs::write(&path, vec![0; MAX_CONTROL as usize + 1]).unwrap(),
                "parent" => {
                    std::fs::set_permissions(fixture.path(), std::fs::Permissions::from_mode(0o755))
                        .unwrap()
                }
                _ => std::fs::OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .unwrap()
                    .write_all(b" changed\n")
                    .unwrap(),
            }
            let first = mailbox.poll_mailbox_after_named(named);
            if attack == "nonempty-change" {
                assert!(first.is_err());
            } else if let Ok(bytes) = first {
                assert!(bytes.is_empty(), "{attack} cannot admit a request");
            }
            assert!(
                mailbox.poll_mailbox().is_err() || attack == "nonempty-change",
                "fresh poll rejects {attack}"
            );
            if attack == "parent" {
                std::fs::set_permissions(fixture.path(), std::fs::Permissions::from_mode(0o700))
                    .unwrap();
            }
        }
    }

    #[test]
    fn quality_live_stdout_prefix_is_retained_on_deadline_and_cancellation() {
        struct Consumed<R> {
            reader: R,
            sender: mpsc::Sender<usize>,
        }
        impl<R: BufRead> Read for Consumed<R> {
            fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
                self.reader.read(bytes)
            }
        }
        impl<R: BufRead> BufRead for Consumed<R> {
            fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
                self.reader.fill_buf()
            }
            fn consume(&mut self, count: usize) {
                self.reader.consume(count);
                let _ = self.sender.send(count);
            }
        }
        const PREFIX: &[u8] = b"{\"type\":\"response\",\"id\":\"unterminated";
        for cancel in [false, true] {
            let node = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("packages/knowledge-cli/bundle/node");
            let script = format!("let sent=false;process.stdin.on('data',()=>{{if(!sent){{sent=true;process.stdout.write(Buffer.from('{}','base64'));}}}});setInterval(()=>{{}},1000)", encoded(PREFIX));
            let mut child = crate::app_paths::child_command(&node)
                .unwrap()
                .args(["-e", &script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let pid = child.id();
            let stdin = child.stdin.take().unwrap();
            let stdout = child.stdout.take().unwrap();
            let capture = Arc::new(std::sync::Mutex::new(None));
            let reader_capture = capture.clone();
            let (sent, received) = mpsc::channel();
            let reader = std::thread::spawn(move || {
                let mut reader = Consumed {
                    reader: std::io::BufReader::new(stdout),
                    sender: sent,
                };
                let _ = read_original_captured(&mut reader, &reader_capture);
            });
            let worker = Arc::new(ResidentQueryWorker {
                child: std::sync::Mutex::new(child),
                reader: std::sync::Mutex::new(Some(reader)),
                stdin: Arc::new(std::sync::Mutex::new(stdin)),
                pending: Arc::new(std::sync::Mutex::new(HashMap::new())),
                next_id: AtomicU64::new(1),
                measurement_capture: capture,
                measurement_node: node,
                measurement_cli: PathBuf::new(),
            });
            let cancelled = Arc::new(AtomicBool::new(false));
            let stop = cancelled.clone();
            let retained = worker.clone();
            let request = std::thread::spawn(move || {
                let mut payload = json!({});
                let outcome = retained.measurement_request_until(
                    "phase-e-warmup-partial-live",
                    &stop,
                    &mut payload,
                    Instant::now() + Duration::from_secs(1),
                );
                (outcome, payload)
            });
            let mut consumed = 0;
            while consumed < PREFIX.len() {
                match received.recv_timeout(Duration::from_millis(500)) {
                    Ok(count) => consumed += count,
                    Err(_) => break,
                }
            }
            let alive_after_consumed = !worker.is_dead();
            let finish = Instant::now();
            if cancel {
                cancelled.store(true, Ordering::Release);
            }
            let (outcome, payload) = request.join().unwrap();
            let request_elapsed = finish.elapsed();
            let alive_after_request = !worker.is_dead();
            let cleanup = Instant::now();
            drop(worker);
            let cleanup_elapsed = cleanup.elapsed();
            let reaped = !super::super::process_is_alive(pid);
            eprintln!("OWNED_RESIDENT_PREFIX childPid={pid} cancel={cancel} consumedBytes={consumed} consumedBase64={} requestFailed={} aliveAfterConsumed={alive_after_consumed} aliveAfterRequest={alive_after_request} requestElapsedMs={} cleanupElapsedMs={} reaped={reaped} payload={payload}", encoded(PREFIX), outcome.is_err(), request_elapsed.as_millis(), cleanup_elapsed.as_millis());
            assert_eq!(consumed, PREFIX.len());
            assert!(alive_after_consumed && alive_after_request && outcome.is_err() && reaped);
            assert!(
                request_elapsed < Duration::from_secs(2)
                    && cleanup_elapsed < Duration::from_secs(1)
            );
            assert_eq!(
                payload["originalStdoutLines"][0]["bytesBase64"],
                encoded(PREFIX)
            );
            assert_eq!(payload["originalStdoutLines"][0]["incomplete"], true);
            assert_eq!(payload["outputIncomplete"], true);
            assert_eq!(payload["readOutcome"], "failed");
            assert!(payload.get("responseBytesBase64").is_none());
        }
    }

    #[test]
    fn original_mailbox_empty_publication_waits_for_a_fresh_complete_poll() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("mailbox");
        std::fs::write(&path, b"").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
        let empty_observation = mailbox.check().unwrap();
        let mut creator = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        creator.write_all(b"{\"id\":\"original\"}\n").unwrap();
        creator.sync_all().unwrap();
        assert!(mailbox
            .poll_mailbox_after_check(empty_observation)
            .unwrap()
            .is_empty());
        assert_eq!(mailbox.poll_mailbox().unwrap(), b"{\"id\":\"original\"}\n");
    }

    #[test]
    fn original_mailbox_nonempty_change_and_partial_input_keep_strict_read_guards() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("mailbox");
        std::fs::write(&path, b"{\"id\":").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mailbox = PrivateFile::open(&path, MAX_CONTROL).unwrap();
        let partial = mailbox.poll_mailbox().unwrap();
        assert_eq!(partial, b"{\"id\":");
        assert!(!partial.ends_with(b"\n"));
        let partial_observation = mailbox.check().unwrap();
        let mut creator = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        creator.write_all(b"\"original\"}\n").unwrap();
        creator.sync_all().unwrap();
        assert_eq!(
            mailbox
                .poll_mailbox_after_check(partial_observation)
                .unwrap_err(),
            "measurement file changed during read"
        );
        let complete_observation = mailbox.check().unwrap();
        creator.set_len(0).unwrap();
        creator.sync_all().unwrap();
        assert!(mailbox
            .poll_mailbox_after_check(complete_observation)
            .is_err());
    }

    #[test]
    fn original_measurement_has_a_creator_bound_one_shot_control_channel() {
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let path = fixture.path().join("control");
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&path, b"").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(
            PrivateFile::open(&path, 16384).is_ok(),
            "private original control file must open"
        );
    }

    #[test]
    fn original_control_rejects_alias_public_multiple_link_oversized_and_replaced_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let fixture = crate::startup::test_support::OwnedFixture::new();
        let leaf = fixture.path().join("control");
        for attack in ["public", "hardlink", "symlink", "oversized", "replacement"] {
            std::fs::write(&leaf, b"owned").unwrap();
            std::fs::set_permissions(&leaf, std::fs::Permissions::from_mode(0o600)).unwrap();
            match attack {
                "public" => {
                    std::fs::set_permissions(&leaf, std::fs::Permissions::from_mode(0o644)).unwrap()
                }
                "hardlink" => std::fs::hard_link(&leaf, fixture.path().join("alias")).unwrap(),
                "symlink" => {
                    std::fs::rename(&leaf, fixture.path().join("alias")).unwrap();
                    symlink(fixture.path().join("alias"), &leaf).unwrap();
                }
                "oversized" => std::fs::write(&leaf, vec![0; 16385]).unwrap(),
                _ => {
                    let held = PrivateFile::open(&leaf, MAX_CONTROL).unwrap();
                    std::fs::rename(&leaf, fixture.path().join("alias")).unwrap();
                    std::fs::write(&leaf, b"forged").unwrap();
                    std::fs::set_permissions(&leaf, std::fs::Permissions::from_mode(0o600))
                        .unwrap();
                    assert!(held.bytes().is_err());
                    std::fs::remove_file(&leaf).unwrap();
                    std::fs::remove_file(fixture.path().join("alias")).unwrap();
                    continue;
                }
            }
            assert!(PrivateFile::open(&leaf, MAX_CONTROL).is_err(), "{attack}");
            std::fs::remove_file(&leaf).unwrap();
            let _ = std::fs::remove_file(fixture.path().join("alias"));
        }
    }

    #[test]
    fn original_response_capture_preserves_failed_malformed_mismatched_and_duplicate_bytes() {
        for bytes in [
            b"malformed\n".as_slice(),
            b"{\"type\":\"response\",\"id\":\"wrong\",\"ok\":true,\"result\":{}}\n",
            b"{\"type\":\"response\",\"id\":\"probe\",\"ok\":false}\n",
        ] {
            let mut capture = Capture {
                id: "probe".into(),
                ..Default::default()
            };
            capture.observe(bytes, false, None);
            assert!(capture.error.is_some());
            assert_eq!(capture.lines[0]["bytesBase64"], encoded(bytes));
        }
        let bytes =
            b"{\"type\":\"response\",\"id\":\"probe\",\"ok\":true,\"result\":{\"repos\":[]}}\n";
        let mut capture = Capture {
            id: "probe".into(),
            ..Default::default()
        };
        capture.observe(bytes, false, None);
        assert_eq!(capture.response.as_deref(), Some(bytes.as_slice()));
        capture.observe(bytes, false, None);
        assert!(capture.error.is_some());
        assert_eq!(capture.lines.len(), 2);
        for result in [
            json!({"repos":[],"exitCode":2}),
            json!({"repos":[],"error":{"code":"CAPABILITY_NOT_IMPLEMENTED"}}),
        ] {
            let mut capture = Capture {
                id: "probe".into(),
                ..Default::default()
            };
            let bytes = format!(
                "{}\n",
                json!({"type":"response","id":"probe","ok":true,"result":result})
            );
            capture.observe(bytes.as_bytes(), false, None);
            assert!(capture.error.is_some());
            assert_eq!(capture.lines[0]["bytesBase64"], encoded(bytes.as_bytes()));
        }
    }

    #[test]
    fn original_reader_is_bounded_and_retains_failed_io_and_truncation_prefix() {
        let mut reader = std::io::Cursor::new(vec![b'x'; MAX_FRAME + 1]);
        let (bytes, truncated, result) = read_original(&mut reader);
        assert_eq!(bytes.len(), MAX_FRAME);
        assert!(truncated);
        assert_eq!(result.unwrap(), MAX_FRAME + 1);
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("owned injected read failure"))
            }
        }
        impl BufRead for Broken {
            fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
                Err(std::io::Error::other("owned injected read failure"))
            }
            fn consume(&mut self, _: usize) {}
        }
        let (bytes, truncated, result) = read_original(&mut Broken);
        assert!(bytes.is_empty());
        assert!(!truncated);
        assert!(result.is_err());
        let mut capture = Capture {
            id: "probe".into(),
            ..Default::default()
        };
        capture.observe(&bytes, truncated, result.err().map(|e| e.to_string()));
        assert!(capture.error.is_some());
        assert!(capture.lines[0]["readError"]
            .as_str()
            .unwrap()
            .contains("read failure"));
    }

    #[test]
    fn original_partial_write_and_flush_error_retain_actual_prefix() {
        struct Fault {
            partial: bool,
            flush: bool,
        }
        impl Write for Fault {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                Ok(if self.partial { 2 } else { bytes.len() })
            }
            fn flush(&mut self) -> std::io::Result<()> {
                if self.flush {
                    Err(std::io::Error::other("actual injected flush failure"))
                } else {
                    Ok(())
                }
            }
        }
        for (partial, flush) in [(true, false), (false, true)] {
            let mut observed = json!({});
            let result = write_original(&mut Fault { partial, flush }, b"probe\n", &mut observed);
            assert!(result.is_err());
            assert_eq!(
                observed["requestBytesBase64"],
                encoded(if partial { b"pr" } else { b"probe\n" })
            );
            assert_eq!(observed["writtenBytes"], if partial { 2 } else { 6 });
            assert_eq!(
                observed["flushOutcome"],
                if partial { "not-attempted" } else { "failed" }
            );
        }
    }

    fn stalled_worker() -> Arc<ResidentQueryWorker> {
        let node = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("packages/knowledge-cli/bundle/node");
        let mut child = crate::app_paths::child_command(&node)
            .unwrap()
            .args(["-e", "setInterval(()=>{},1000)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        Arc::new(ResidentQueryWorker {
            child: std::sync::Mutex::new(child),
            reader: std::sync::Mutex::new(None),
            stdin: Arc::new(std::sync::Mutex::new(stdin)),
            pending: Arc::new(std::sync::Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            measurement_capture: Arc::new(std::sync::Mutex::new(None)),
            measurement_node: node,
            measurement_cli: PathBuf::new(),
        })
    }
    #[test]
    fn original_full_pipe_and_lock_contention_are_bounded_and_same_child_is_reaped() {
        use std::os::fd::AsRawFd;
        let worker = stalled_worker();
        let pid = worker.child.lock().unwrap().id();
        {
            let mut stdin = worker.stdin.lock().unwrap();
            let fd = stdin.as_raw_fd();
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            assert!(flags >= 0);
            assert_eq!(
                unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) },
                0
            );
            let bytes = [0; 4096];
            let mut filled = 0;
            loop {
                match stdin.write(&bytes) {
                    Ok(n) => filled += n,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(e) => panic!("fill owned pipe: {e}"),
                }
            }
            assert!(filled >= 512);
            assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFL, flags) }, 0);
        }
        let start = Instant::now();
        let mut observed = json!({});
        assert!(worker
            .write_measurement_bytes(
                b"probe\n",
                &AtomicBool::new(false),
                Instant::now() + Duration::from_millis(100),
                &mut observed
            )
            .is_err());
        assert!(start.elapsed() < Duration::from_secs(1));
        let held = worker.stdin.lock().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = cancelled.clone();
        let retained = worker.clone();
        let thread = std::thread::spawn(move || {
            let mut observed = json!({});
            retained.write_measurement_bytes(
                b"probe\n",
                &stop,
                Instant::now() + Duration::from_secs(10),
                &mut observed,
            )
        });
        std::thread::sleep(Duration::from_millis(20));
        cancelled.store(true, Ordering::Release);
        assert!(thread.join().unwrap().is_err());
        drop(held);
        drop(worker);
        assert!(!super::super::process_is_alive(pid));
        eprintln!(
            "OWNED_RESIDENT_IO childPid={pid} fullPipeTimeout=true lockStop=true reaped=true"
        );
    }
    #[test]
    fn original_stalled_or_exited_request_removes_only_its_pending_and_capture() {
        for exited in [false, true] {
            let worker = stalled_worker();
            let pid = worker.child.lock().unwrap().id();
            if exited {
                let mut child = worker.child.lock().unwrap();
                child.kill().unwrap();
                child.wait().unwrap();
            }
            let (other, _receive) = mpsc::channel();
            worker
                .pending
                .lock()
                .unwrap()
                .insert("unrelated".into(), other);
            let mut payload = json!({});
            let start = Instant::now();
            assert!(worker
                .measurement_request_until(
                    "phase-e-warmup-stalled",
                    &AtomicBool::new(false),
                    &mut payload,
                    Instant::now() + Duration::from_millis(100)
                )
                .is_err());
            assert!(start.elapsed() < Duration::from_secs(1));
            assert!(worker.measurement_capture.lock().unwrap().is_none());
            assert_eq!(
                worker.pending.lock().unwrap().keys().collect::<Vec<_>>(),
                vec!["unrelated"]
            );
            if exited {
                assert_eq!(payload["writeOutcome"], "failed");
                assert_eq!(payload["writtenBytes"], 0);
            } else {
                assert_eq!(payload["writeOutcome"], "flushed");
                assert_eq!(payload["readOutcome"], "failed");
            }
            drop(worker);
            assert!(!super::super::process_is_alive(pid));
            eprintln!(
                "OWNED_RESIDENT_IO childPid={pid} exited={exited} requestFailed=true reaped=true"
            );
        }
    }
}
