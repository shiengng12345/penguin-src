//! The windows hear the platform token's state (`token_state`, PLAN D4) once each time it changes, never once per call:
//! by the clock (有效 → 快过期了 → 已过期), when the platform refuses it, when a new token or address is saved, when a
//! `/me` reads well again. The state last told is kept in `app_kv`, so a change is told once whoever notices it first
//! (the watch, a read, a save), and not again when the app starts. Nothing here sends anything to the platform.
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::json;

use super::{judged, me::expiry, TokenState};
use crate::ops::Places;

/// What the windows hear: `{ "token": <TokenState> }`.
pub const EVENT: &str = "platform-token";
/// What was last told: the state's JSON word and what is shown with it (`announce`).
const TOLD_KEY: &str = "sites.platform_token_told";
/// The longest the watch sleeps: a Mac asleep stops a sleep's own clock, and the owner may set the clock (PLAN D4).
pub(crate) const LOOK_EVERY: Duration = Duration::from_secs(60);

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// At setup: the windows to tell, and the watch on the app's places.
pub(crate) fn start(app: tauri::AppHandle) {
    let _ = APP.set(app);
    tauri::async_runtime::spawn(watch(Arc::new(crate::ops::AppPlaces), Utc::now));
}

/// `Places::token_told` of the app: every window hears it.
pub(crate) fn tell_windows(state: TokenState) {
    use tauri::Emitter;
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, json!({ "token": state }));
    }
}

/// Tells `places` the token's state at `now` when what the windows show of it is not what was last told, and gives
/// when the clock alone changes that next (none: only something done can). Besides the state that is the whole hours
/// left while it runs out (the strip and the card count them down: `TokenState::next_change`), and once it stopped
/// whether anything goes through the platform (the strip says what stopped only then; a way set by the AI or an import
/// is told at the watch's next look). Nothing is told when the settings cannot be read.
pub(crate) fn announce(places: &dyn Places, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    // One teller at a time, judging only once it is its turn: two that noticed the same change tell it once, and an
    // older state is never told after a newer one.
    static TELLING: Mutex<()> = Mutex::new(());
    let _one = TELLING.lock().unwrap_or_else(|e| e.into_inner());
    let conn = places.db().ok()?;
    let (state, end) = judged(&conn, now).ok()?;
    let shown = match (state, end) {
        (TokenState::Expiring, Some(end)) => expiry(end, now).2.to_string(),
        (state, _) if state.stopped() => crate::sites::any_platform_route(&conn).ok()?.to_string(),
        _ => String::new(),
    };
    let word = format!("{} {shown}", serde_json::to_string(&state).ok()?);
    if crate::sites::kv_text(&conn, TOLD_KEY).as_deref() != Some(word.as_str()) {
        match crate::sites::set_kv_text(&conn, TOLD_KEY, Some(&word)) {
            Ok(()) => places.token_told(state),
            Err(e) => eprintln!("platform: could not keep the token's state: {}", crate::ai_bridge::redact::scrub_text(&e)),
        }
    }
    end.and_then(|end| TokenState::next_change(end, now))
}

/// Tells the token's state each time `clock` moves it (at that moment, or within `LOOK_EVERY` when the Mac slept or the
/// clock was set), and whatever changed it meanwhile.
pub(crate) async fn watch(places: Arc<dyn Places>, clock: impl Fn() -> DateTime<Utc>) {
    loop {
        let now = clock();
        let next = announce(&*places, now);
        let wait = next.and_then(|at| (at - now).to_std().ok()).map_or(LOOK_EVERY, |left| left.min(LOOK_EVERY));
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
