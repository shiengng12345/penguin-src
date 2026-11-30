use std::sync::{Arc, OnceLock, RwLock};
use tauri::State;

use serde_json::{json, Value};

use crate::runtime::controller::{controller, platform_supported};
use crate::runtime::manager::RuntimeManager;
use crate::runtime::RuntimeTransition;

/// Managed state alias registered via `.manage(...)`.
pub type RuntimeState = Arc<RuntimeManager>;

/// Where the on/off choice is remembered (Penguin's SQLite, app values): `{"on": bool}`. Older Penguins kept
/// `{"mode": "never" | "on_startup", ...}` here; `restore_saved` turns that into on/off once.
pub(crate) const PREVENT_SLEEP_KEY: &str = "runtime.preventSleep";
/// The page's event after a switch: `{enabled}`, plus `restored: true` when a launch brought it back (no toast).
pub(crate) const TRANSITION_EVENT: &str = "runtime://transition";
/// Error codes the page words in zh / en (src/lib/runtime-store.ts).
pub(crate) const FAILED: &str = "PREVENT_SLEEP_FAILED";
pub(crate) const UNSUPPORTED: &str = "PREVENT_SLEEP_UNSUPPORTED";

type Emitter = Arc<dyn Fn(&Value) + Send + Sync>;

fn manager_slot() -> &'static RwLock<Option<RuntimeState>> {
    static SLOT: OnceLock<RwLock<Option<RuntimeState>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

fn emitter_slot() -> &'static RwLock<Option<Emitter>> {
    static SLOT: OnceLock<RwLock<Option<Emitter>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

pub fn new_state() -> RuntimeState {
    let state = Arc::new(RuntimeManager::new(controller()));
    install(Some(state.clone()));
    state
}

/// The app's one keep-awake manager, so the AI bridge switches the same one the window does (a fake in tests).
pub(crate) fn install(state: Option<RuntimeState>) {
    *manager_slot().write().unwrap_or_else(|e| e.into_inner()) = state;
}

pub(crate) fn installed() -> Option<RuntimeState> {
    manager_slot().read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// How a switch reaches the page (the app handle's `emit`, set at startup; a recorder in tests).
pub(crate) fn set_emitter(emitter: Option<Emitter>) {
    *emitter_slot().write().unwrap_or_else(|e| e.into_inner()) = emitter;
}

fn emit(payload: Value) {
    if let Some(emit) = emitter_slot().read().unwrap_or_else(|e| e.into_inner()).clone() {
        emit(&payload);
    }
}

/// One switch at a time, its save included: two close together (the AI and a shortcut press) cannot leave the Mac in
/// one state and the other remembered for the next launch.
static SWITCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn failure() -> &'static str {
    if platform_supported() { FAILED } else { UNSUPPORTED }
}

/// The one switch: the menu row, the shortcut and the AI's `prevent_sleep_set` all call it. Turns prevent sleep
/// on or off, remembers the choice for the next launch, and tells the page (its toast and menu follow).
/// Err is an error code (`FAILED` / `UNSUPPORTED`); the old choice is kept then.
pub(crate) async fn switch(manager: &RuntimeManager, on: bool) -> Result<bool, &'static str> {
    let _one_at_a_time = SWITCH.lock().await;
    let transition = manager.set_manual(on).await.map_err(|_| failure())?;
    if transition == RuntimeTransition::Failed {
        return Err(failure());
    }
    let now = manager.is_prevent_sleep_enabled().await;
    let remember = tokio::task::spawn_blocking(move || {
        crate::db::app_value_set_internal(PREVENT_SLEEP_KEY.into(), json!({ "on": now }).to_string())
    })
    .await;
    if !matches!(remember, Ok(Ok(()))) {
        // The switch itself worked; only the next launch may start from the older choice.
        eprintln!("[runtime] warn: prevent-sleep choice not saved: {remember:?}");
    }
    if matches!(transition, RuntimeTransition::Engaged | RuntimeTransition::Released) {
        emit(json!({ "enabled": now }));
    }
    Ok(now)
}

/// The kept choice as on/off: `{"on": bool}`, or an older Penguin's mode (on_startup: on, never: off). None when
/// nothing is kept; anything unreadable is off.
fn remembered(raw: &str) -> bool {
    let value: Value = serde_json::from_str(raw).unwrap_or_default();
    value["on"].as_bool().unwrap_or(value["mode"] == "on_startup")
}

/// At launch: bring back the last choice, turning an older Penguin's mode into on/off (once). A launch that cannot
/// engage keeps "on" kept, so the next launch tries again.
pub(crate) async fn restore_saved(manager: &RuntimeManager) {
    let kept = tokio::task::spawn_blocking(|| crate::db::app_value_get_internal(PREVENT_SLEEP_KEY.into())).await;
    let Ok(Ok(Some(raw))) = kept else { return };
    let on = remembered(&raw);
    let tidy = json!({ "on": on }).to_string();
    if raw != tidy {
        let _ = tokio::task::spawn_blocking(move || crate::db::app_value_set_internal(PREVENT_SLEEP_KEY.into(), tidy)).await;
    }
    let _one_at_a_time = SWITCH.lock().await;
    if on && matches!(manager.set_manual(true).await, Ok(RuntimeTransition::Engaged)) {
        emit(json!({ "enabled": true, "restored": true }));
    }
}

/// Startup: switches reach the page through the app's events (every build, so the menu row follows), and in a
/// product build the last choice comes back off the main thread.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Emitter;
    set_emitter(Some(Arc::new(move |payload: &Value| {
        let _ = app.emit(TRANSITION_EVENT, payload);
    })));
    crate::startup::run_product_services(|| {
        if let Some(manager) = installed() {
            tauri::async_runtime::spawn(async move { restore_saved(&manager).await });
        }
    });
}

#[derive(serde::Serialize)]
pub struct RuntimeStatus {
    pub prevent_sleep: bool,
    pub platform_supported: bool,
}

#[tauri::command]
pub async fn runtime_get_status(state: State<'_, RuntimeState>) -> Result<RuntimeStatus, String> {
    Ok(RuntimeStatus {
        prevent_sleep: state.is_prevent_sleep_enabled().await,
        platform_supported: platform_supported(),
    })
}

/// The menu row and the shortcut. Returns whether prevent-sleep is now enabled; Err is an error code.
#[tauri::command]
pub async fn runtime_set_prevent_sleep(enabled: bool, state: State<'_, RuntimeState>) -> Result<bool, String> {
    switch(&state, enabled).await.map_err(str::to_owned)
}
