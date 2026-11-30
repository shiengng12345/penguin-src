//! The update gate's commands: the window only (AI-forbidden in the bridge's registry), local, and allowed while the
//! Lark sign-in is locked (the update gate sits outside it). None downloads, installs or restarts.
use super::{Check, View};

#[tauri::command]
pub(crate) fn app_update_state() -> View {
    super::view()
}

#[tauri::command]
pub(crate) fn app_update_record_check(check: Check) -> Result<View, String> {
    super::record_check(&check)
}

#[tauri::command]
pub(crate) fn app_update_set_phase(phase: String, downloaded: Option<u64>, total: Option<u64>) -> Result<(), String> {
    super::record_phase(&phase, downloaded, total)
}

/// What still runs that an update would cut (the gate's 「有工作没做完」).
#[tauri::command]
pub(crate) fn app_update_busy() -> Vec<super::busy::Busy> {
    super::busy::list()
}

/// 「停止它们并更新」: ends what can be ended (the page stops its own, the Jenkins log follow, itself).
#[tauri::command]
pub(crate) fn app_update_stop_busy() {
    super::busy::stop()
}
