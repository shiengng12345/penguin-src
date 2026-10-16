//! Scoped text and PNG clipboard transport. PNG bytes are preserved without
//! a temporary file, shell, image decode or re-encode.

#[derive(Default)]
pub(crate) struct OwnedClipboard {
    state: std::sync::Mutex<ClipboardState>,
}

struct ClipboardState {
    owned_mode: bool,
    #[cfg(target_os = "macos")]
    instance_id: uuid::Uuid,
    #[cfg(target_os = "macos")]
    namespace: Option<String>,
    names: Vec<String>,
    closed: bool,
}

impl Default for ClipboardState {
    fn default() -> Self {
        Self {
            owned_mode: crate::app_paths::uses_owned_home(),
            #[cfg(target_os = "macos")]
            instance_id: uuid::Uuid::new_v4(),
            #[cfg(target_os = "macos")]
            namespace: None,
            names: Vec::new(),
            closed: false,
        }
    }
}

impl OwnedClipboard {
    pub(crate) fn cleanup(&self) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "clipboard scope lock failed")?;
        state.closed = true;
        let mut failed = Vec::new();
        let mut errors = Vec::new();
        for name in std::mem::take(&mut state.names) {
            #[cfg(target_os = "macos")]
            let result = release_owned_board(&name, state.instance_id, state.namespace.as_deref());
            #[cfg(not(target_os = "macos"))]
            let result: Result<(), String> = Err("private clipboard unavailable".into());
            if let Err(error) = result {
                failed.push(name);
                errors.push(error);
            }
        }
        state.names = failed;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

impl Drop for OwnedClipboard {
    fn drop(&mut self) {
        let _ = self.cleanup();
    }
}

pub(crate) fn copy_png(encoded: &str, clipboard: &OwnedClipboard) -> Result<(), String> {
    // Serialize decoding as well as native writes, so simultaneous copy
    // requests do not allocate multiple decoded images within this scope.
    with_clipboard_scope(clipboard, |state, owned_mode, namespace| {
        copy_png_with_mode(encoded, owned_mode, |bytes| {
            #[cfg(target_os = "macos")]
            if let Some(namespace) = namespace {
                return write_owned_board(state, &namespace, |board| write_png(board, bytes));
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (state, namespace);
            write_general_png(bytes)
        })
    })
}

pub(crate) fn copy_text(
    text: &str,
    clipboard: &OwnedClipboard,
    normal_write: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    with_clipboard_scope(clipboard, |state, _, namespace| {
        #[cfg(target_os = "macos")]
        if let Some(namespace) = namespace {
            return write_owned_board(state, &namespace, |board| write_text(board, text));
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (state, namespace);
        normal_write(text)
    })
}

fn with_clipboard_scope<T>(
    clipboard: &OwnedClipboard,
    write: impl FnOnce(&mut ClipboardState, bool, Option<String>) -> Result<T, String>,
) -> Result<T, String> {
    let mut state = clipboard
        .state
        .lock()
        .map_err(|_| "clipboard scope lock failed")?;
    if state.closed {
        return Err("clipboard scope has closed".into());
    }
    let owned_mode = state.owned_mode;
    if crate::app_paths::uses_owned_home() != owned_mode {
        return Err("clipboard mode changed during its lifetime".into());
    }
    if owned_mode && crate::app_paths::home_dir().is_none() {
        return Err("invalid owned clipboard home".into());
    }
    #[cfg(target_os = "macos")]
    let namespace = if owned_mode {
        let namespace = owned_board_namespace()?;
        if let Some(prior) = state.namespace.as_ref() {
            if prior != &namespace {
                return Err("owned clipboard scope changed".into());
            }
        } else {
            // Bind the first valid root before payload decoding. A rejected
            // copy still cannot switch this managed instance to another root.
            state.namespace = Some(namespace.clone());
        }
        Some(namespace)
    } else {
        None
    };
    #[cfg(not(target_os = "macos"))]
    let namespace = {
        if owned_mode {
            return Err("private clipboard unavailable on this platform".into());
        }
        None
    };
    write(&mut state, owned_mode, namespace)
}

#[cfg(target_os = "macos")]
fn write_owned_board(
    state: &mut ClipboardState,
    namespace: &str,
    write: impl FnOnce(&objc2_app_kit::NSPasteboard) -> Result<(), String>,
) -> Result<(), String> {
    let name = board_name(namespace, state.instance_id);
    // Identity was validated and pinned before decoding. Track the name only
    // once the payload is ready, before AppKit, so a failed call is cleanable.
    if !state.names.contains(&name) {
        state.names.push(name.clone());
    }
    // The caller holds the scope lock through creation and writing. Exit
    // cleanup cannot release a board before an in-flight copy completes.
    native_clipboard_call(|| {
        let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(&name),
        );
        write(&board)
    })?;
    #[cfg(feature = "phase-e-native-harness")]
    crate::broker::phase_e_native::clipboard_board_written(&name);
    Ok(())
}

#[cfg(target_os = "macos")]
fn write_text(board: &objc2_app_kit::NSPasteboard, text: &str) -> Result<(), String> {
    native_clipboard_call(|| {
        let text = objc2_foundation::NSString::from_str(text);
        let kind = unsafe { objc2_app_kit::NSPasteboardTypeString };
        let types = objc2_foundation::NSArray::from_slice(&[kind]);
        let claimed = unsafe { board.declareTypes_owner(&types, None) };
        commit_text(board, &text, claimed)
    })
}

#[cfg(target_os = "macos")]
fn commit_text(
    board: &objc2_app_kit::NSPasteboard,
    text: &objc2_foundation::NSString,
    claimed: isize,
) -> Result<(), String> {
    native_clipboard_call(|| {
        let changed =
            || "clipboard changed before text copy completed; try copying again".to_string();
        if board.changeCount() != claimed {
            return Err(changed());
        }
        if board.setString_forType(text, unsafe { objc2_app_kit::NSPasteboardTypeString }) {
            Ok(())
        } else {
            Err(changed())
        }
    })
}

#[cfg(all(test, target_os = "macos"))]
fn owned_board_name(instance_id: uuid::Uuid) -> Result<String, String> {
    Ok(board_name(&owned_board_namespace()?, instance_id))
}

#[cfg(target_os = "macos")]
fn owned_board_namespace() -> Result<String, String> {
    if !crate::app_paths::uses_owned_home() {
        return Err("private clipboard requires an owned home".into());
    }
    // This computes an existing validated path/dev/inode/UID namespace. It
    // does not read or write any Keychain item.
    let namespace = crate::app_paths::keychain_service("png-clipboard")?;
    if !namespace.starts_with("penguin-phase-e-keychain-v1-") {
        return Err("invalid owned clipboard namespace".into());
    }
    Ok(namespace)
}

#[cfg(target_os = "macos")]
fn board_name(namespace: &str, instance_id: uuid::Uuid) -> String {
    format!(
        "penguin-owned-clipboard-{namespace}-{}",
        instance_id.simple()
    )
}

#[cfg(target_os = "macos")]
fn release_owned_board(
    name: &str,
    instance_id: uuid::Uuid,
    namespace: Option<&str>,
) -> Result<(), String> {
    if !name.starts_with("penguin-owned-clipboard-penguin-phase-e-keychain-v1-")
        || namespace
            .map(|value| board_name(value, instance_id))
            .as_deref()
            != Some(name)
    {
        return Err("invalid private clipboard cleanup name".into());
    }
    native_clipboard_call(|| {
        let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(name),
        );
        board.clearContents();
        // Public AppKit oneway method: request release of this owned name.
        // Synchronous server registry removal is not implied by its return.
        unsafe {
            let _: () = objc2::msg_send![&*board, releaseGlobally];
        }
        Ok(())
    })
}

#[cfg(test)]
fn copy_png_with(
    encoded: &str,
    write: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    copy_png_with_mode(encoded, crate::app_paths::uses_owned_home(), write)
}

fn copy_png_with_mode(
    encoded: &str,
    owned_mode: bool,
    write: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    use base64::Engine;

    // When owned mode is active, reject missing or invalid roots before
    // accessing the native clipboard. Normal mode uses its usual clipboard.
    if owned_mode && crate::app_paths::home_dir().is_none() {
        return Err("invalid owned clipboard home".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| error.to_string())?;
    write(&bytes)
}

#[cfg(target_os = "macos")]
fn write_general_png(bytes: &[u8]) -> Result<(), String> {
    native_clipboard_call(|| write_png(&objc2_app_kit::NSPasteboard::generalPasteboard(), bytes))
}

#[cfg(not(target_os = "macos"))]
fn write_general_png(_: &[u8]) -> Result<(), String> {
    Err("PNG clipboard copying is unavailable on this platform".into())
}

#[cfg(target_os = "macos")]
fn write_png(board: &objc2_app_kit::NSPasteboard, bytes: &[u8]) -> Result<(), String> {
    native_clipboard_call(|| {
        let data = objc2_foundation::NSData::with_bytes(bytes);
        let png_type = unsafe { objc2_app_kit::NSPasteboardTypePNG };
        let types = objc2_foundation::NSArray::from_slice(&[png_type]);
        // Declare the PNG representation and claim the first item together.
        // No callback owner is needed: the encoded data is supplied immediately.
        let claimed = unsafe { board.declareTypes_owner(&types, None) };
        commit_png(board, &data, claimed)
    })
}

#[cfg(target_os = "macos")]
fn commit_png(
    board: &objc2_app_kit::NSPasteboard,
    data: &objc2_foundation::NSData,
    claimed: isize,
) -> Result<(), String> {
    native_clipboard_call(|| {
        let changed =
            || "clipboard changed before PNG copy completed; try copying again".to_string();
        if board.changeCount() != claimed {
            return Err(changed());
        }
        if board.setData_forType(Some(data), unsafe { objc2_app_kit::NSPasteboardTypePNG }) {
            Ok(())
        } else {
            // Another writer owns the board. Do not restore older contents over
            // that writer's new data or report the copy as successful.
            Err(changed())
        }
    })
}

#[cfg(target_os = "macos")]
fn native_clipboard_call<T>(call: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    #[cfg(panic = "unwind")]
    {
        // A failed native call can leave the board changed; no state rollback
        // is assumed. Keep native exception details out of the IPC response.
        objc2::exception::catch(std::panic::AssertUnwindSafe(call))
            .map_err(|_| "native clipboard communication failed".to_string())?
    }
    #[cfg(panic = "abort")]
    {
        // objc2 cannot catch foreign exceptions in an abort build. The
        // supported packaged profile uses unwind; reject custom abort builds
        // before contacting the clipboard service.
        let _ = call;
        Err("PNG copying is unavailable in this build".into())
    }
}

#[cfg(test)]
#[path = "png_clipboard_tests.rs"]
mod tests;
