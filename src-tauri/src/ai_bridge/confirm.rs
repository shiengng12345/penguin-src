//! "Ask me first": the request is shown in the app's confirm dialog; no answer
//! within 300 s is a rejection. "Don't ask again for 1 hour" lives in memory
//! only, keyed by capability x site x env x the exact target, ends with the
//! app and with any change of the AI permissions, and is never offered for a
//! capability whose default is Deny, that destroys or undoes something, or that
//! always asks (`ALWAYS_ASK`).
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::oneshot;

use super::{Capability, ConfirmSummary};

pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);
pub(crate) const REMEMBER_FOR: Duration = Duration::from_secs(3600);

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    pub id: String,
    pub client: String,
    pub tool: String,
    pub capability: String,
    pub site: Option<String>,
    pub env: Option<String>,
    pub summary: ConfirmSummary,
    pub timeout_seconds: u64,
    /// Whether the dialog may offer "don't ask again for 1 hour" (see `can_remember`).
    pub can_remember: bool,
}

/// Ops that remove, destroy or undo something never get a remembered approval.
const DESTRUCTIVE_WORDS: [&str; 10] = ["delete", "destroy", "rollback", "abort", "clear", "purge", "drop", "uninstall", "reset", "remove"];

/// Asked every time, whatever the AI permission table says (an Allow row reads and acts as Ask), and never
/// remembered: what they do is the content on the card, not the target. The owner's rule: every AI send asks; and
/// where a place's Vault and Argo CD calls go (`sites.platform_edit`) is never the AI's to settle for an hour.
pub(crate) const ALWAYS_ASK: &[&str] = &["broker.send", "broker.propose_contract", "sites.platform_edit"];

pub(crate) fn always_asks(cap: &Capability) -> bool {
    ALWAYS_ASK.contains(&cap.id().as_str())
}

pub(crate) fn can_remember(cap: &Capability) -> bool {
    cap.default != super::Perm::Deny && !always_asks(cap) && !DESTRUCTIVE_WORDS.iter().any(|w| cap.op.contains(w))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Approved { remember_hour: bool },
    Rejected,
    TimedOut,
    Unavailable,
}

/// Shows and withdraws requests (the Tauri window in the product; a fake in tests).
pub(crate) trait Presenter: Send + Sync {
    fn present(&self, request: &Request) -> bool;
    fn withdraw(&self, id: &str);
}

struct Pending {
    request: Request,
    answer: oneshot::Sender<Answer>,
}

fn pending_map() -> &'static Mutex<HashMap<String, Pending>> {
    static MAP: std::sync::OnceLock<Mutex<HashMap<String, Pending>>> = std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

fn presenter_slot() -> &'static RwLock<Option<Arc<dyn Presenter>>> {
    static SLOT: std::sync::OnceLock<RwLock<Option<Arc<dyn Presenter>>>> = std::sync::OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

fn remembered_map() -> &'static Mutex<HashMap<String, Instant>> {
    static MAP: std::sync::OnceLock<Mutex<HashMap<String, Instant>>> = std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

static TIMEOUT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(DEFAULT_TIMEOUT.as_millis() as u64);

pub(crate) fn timeout() -> Duration {
    Duration::from_millis(TIMEOUT_MS.load(std::sync::atomic::Ordering::Relaxed))
}

#[cfg(test)]
pub(crate) fn set_timeout_for_tests(timeout: Duration) {
    TIMEOUT_MS.store(timeout.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
}

pub(crate) fn set_presenter(presenter: Option<Arc<dyn Presenter>>) {
    *presenter_slot().write().unwrap_or_else(|e| e.into_inner()) = presenter;
}

fn remember_key(cap: &Capability, site: Option<&str>, env: Option<&str>, target: &str) -> String {
    format!(
        "{}\u{1f}{}\u{1f}{}\u{1f}{}",
        cap.id(),
        site.unwrap_or("").to_ascii_uppercase(),
        env.unwrap_or("").to_ascii_uppercase(),
        target
    )
}

pub(crate) fn remembered(cap: &Capability, site: Option<&str>, env: Option<&str>, target: &str) -> bool {
    if !can_remember(cap) {
        return false;
    }
    let mut map = remembered_map().lock().unwrap_or_else(|e| e.into_inner());
    let key = remember_key(cap, site, env, target);
    match map.get(&key) {
        Some(until) if *until > Instant::now() => true,
        Some(_) => {
            map.remove(&key);
            false
        }
        None => false,
    }
}

pub(crate) fn remember(cap: &Capability, site: Option<&str>, env: Option<&str>, target: &str) {
    if !can_remember(cap) {
        return;
    }
    remembered_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(remember_key(cap, site, env, target), Instant::now() + REMEMBER_FOR);
}

/// Every remembered approval ends (the AI permissions changed).
pub(crate) fn forget_all() {
    remembered_map().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

pub(crate) fn pending() -> Vec<Request> {
    pending_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .map(|p| p.request.clone())
        .collect()
}

/// Shows the request and waits for the owner. No dialog: refused at once.
pub(crate) async fn ask(request: Request) -> Answer {
    let current = || presenter_slot().read().unwrap_or_else(|e| e.into_inner()).clone();
    // Just after a start in the background the page may still be mounting the dialog.
    super::wait_for_window(|| current().is_some()).await;
    let Some(presenter) = current() else {
        return Answer::Unavailable;
    };
    let id = request.id.clone();
    let (tx, rx) = oneshot::channel();
    pending_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), Pending { request: request.clone(), answer: tx });
    // Withdrawn however this ends (answer, timeout, or the caller cancelled).
    struct Withdraw {
        id: String,
        presenter: Arc<dyn Presenter>,
    }
    impl Drop for Withdraw {
        fn drop(&mut self) {
            let was_pending = pending_map().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id).is_some();
            if was_pending {
                self.presenter.withdraw(&self.id);
            }
        }
    }
    let _withdraw = Withdraw { id: id.clone(), presenter: Arc::clone(&presenter) };
    if !presenter.present(&request) {
        return Answer::Unavailable;
    }
    match tokio::time::timeout(timeout(), rx).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(_)) => Answer::Rejected,
        Err(_) => Answer::TimedOut,
    }
}

/// The owner's answer from the dialog. False when the request is gone.
pub(crate) fn respond(id: &str, approve: bool, remember_hour: bool) -> bool {
    let pending = pending_map().lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    match pending {
        Some(p) => {
            let answer = if approve { Answer::Approved { remember_hour } } else { Answer::Rejected };
            p.answer.send(answer).is_ok()
        }
        None => false,
    }
}

/// The product presenter: an event to the main window, which comes to the front.
pub(crate) struct TauriPresenter<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
}

impl<R: tauri::Runtime> TauriPresenter<R> {
    pub(crate) fn new(app: tauri::AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: tauri::Runtime> Presenter for TauriPresenter<R> {
    fn present(&self, request: &Request) -> bool {
        use tauri::{Emitter, Manager};
        // Also from the menu bar (a hidden window, no Dock icon): the owner must see the request.
        crate::menu_bar::show_main_window(&self.app);
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
        }
        self.app.emit("ai-confirm", request).is_ok()
    }

    fn withdraw(&self, id: &str) {
        use tauri::Emitter;
        let _ = self.app.emit("ai-confirm-withdrawn", id);
    }
}
