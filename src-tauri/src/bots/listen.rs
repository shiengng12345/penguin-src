//! 听 @ 命令: an app bot's long connection, kept while its switch is on and Penguin runs ("Penguin 关掉就不听了":
//! nothing is heard while it is closed, and nothing catches up later).
//!
//! - One listener per App ID on this computer: a lock file per App ID (`Ctx::lock_dir`) refuses a second one, here or
//!   in another Penguin. Lark shares one app's events among all its connections, so another program using the SAME
//!   app (not Penguin) would take some @s: the page says so in plain words.
//! - A supervisor reconnects with a growing wait (1, 2, 5, 10, 30, 60 s) and records each time the connection was down
//!   as a `gap` line in the bot's history ("这段时间的 @ 收不到"); switching off or quitting is not a gap.
//! - Events go to `chat`: a message is handled on its own task (Lark's ack is not held up); a card click is answered
//!   on the connection (its toast and card), its command run after.
//! - `Connector` is the connection: Lark's (`LarkConnector`), or a fake in tests that feeds parsed events.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::chat::{self, Runner};
use super::{store, ws, BotDetail, Config, Ctx, HistoryEntry, Step};
use crate::ai_bridge::BridgeError;

const WAITS: [u64; 6] = [1, 2, 5, 10, 30, 60];
/// A connection that lasted this long was good: the next drop starts the waits again.
const GOOD_FOR: Duration = Duration::from_secs(60);
/// The overview shows gaps that ended this recently (or are still open).
const GAPS_SINCE_MS: i64 = 24 * 3_600_000;

/// The long connection, or a fake in tests.
#[async_trait]
pub trait Connector: Send + Sync {
    /// The bot's own open_id (to know an @ of it).
    async fn identity(&self, ctx: &Ctx, bot: &BotDetail) -> Result<String, BridgeError>;
    /// One connection: `ready` once it is up, every event to `on_event`, until it ends or `stop`.
    async fn session(&self, ctx: &Ctx, bot: &BotDetail, stop: &CancellationToken, ready: &(dyn Fn() + Send + Sync), on_event: &(dyn Fn(Value) -> ws::Answer + Send + Sync)) -> Result<(), BridgeError>;
}

pub struct LarkConnector;

#[async_trait]
impl Connector for LarkConnector {
    async fn identity(&self, ctx: &Ctx, bot: &BotDetail) -> Result<String, BridgeError> {
        let profile = super::app_profile(ctx, bot).await?;
        profile.open_id.filter(|id| !id.is_empty()).ok_or_else(|| crate::ops::http::bad_response("Lark", "the bot's profile has no open_id"))
    }
    async fn session(&self, ctx: &Ctx, bot: &BotDetail, stop: &CancellationToken, ready: &(dyn Fn() + Send + Sync), on_event: &(dyn Fn(Value) -> ws::Answer + Send + Sync)) -> Result<(), BridgeError> {
        let Config::App { platform, app_id, app_secret, .. } = &bot.config else { return Err(super::not_app()) };
        // At launch or after a wake the gate may still be checking: wait for its decision (at most 15 s), or the switch.
        let gate = tokio::select! {
            _ = stop.cancelled() => return Ok(()),
            gate = crate::sase_gate::ensure_open() => gate,
        };
        if gate.is_err() {
            return Err(BridgeError::gate_blocked());
        }
        let endpoint = ws::endpoint(&ctx.api(*platform), app_id, app_secret).await?;
        ws::session(&endpoint, stop, ready, on_event).await
    }
}

/// What the overview shows.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The switch.
    pub on: bool,
    /// `off`, `connecting`, `connected`, `waiting` (to reconnect) or `failed` (could not start: `error` says why).
    pub state: &'static str,
    /// Connected since (ms).
    pub since: Option<i64>,
    pub error: Option<BridgeError>,
    /// Times the connection was down in the last day (or still is), newest first.
    pub gaps: Vec<HistoryEntry>,
}

#[derive(Clone)]
struct Live {
    state: &'static str,
    since: Option<i64>,
    error: Option<BridgeError>,
}

struct Running {
    stop: CancellationToken,
    live: Arc<Mutex<Live>>,
    /// The App ID's lock, let go the moment the listener is stopped (a switch turned back on takes it again).
    _lock: std::fs::File,
}

static RUNNING: LazyLock<Mutex<HashMap<String, Running>>> = LazyLock::new(Default::default);
/// Why a bot's listener could not start (shown until it starts or is switched off).
static FAILED: LazyLock<Mutex<HashMap<String, BridgeError>>> = LazyLock::new(Default::default);

fn running() -> std::sync::MutexGuard<'static, HashMap<String, Running>> {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

fn failed() -> std::sync::MutexGuard<'static, HashMap<String, BridgeError>> {
    FAILED.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn taken() -> BridgeError {
    BridgeError::new(
        "LISTEN_TAKEN",
        "这个应用已经有一个地方在听了（这台电脑上另一个用同一 App ID 的机器人，或另一个 Penguin）。同一个应用只能有一个地方在听",
        "Something already listens for this app (another bot here with the same App ID, or another Penguin). One app can be listened to in one place only",
        false,
    )
}

/// The App ID's lock: held while its listener runs; a second one (here or in another Penguin) is refused.
fn take_lock(ctx: &Ctx, app_id: &str) -> Result<std::fs::File, BridgeError> {
    let name: String = Sha256::digest(app_id.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    let path = ctx.lock_dir()?.join(format!("{name}.lock"));
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path).map_err(|e| BridgeError::internal(format!("listen lock: {e}")))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(taken()),
        Err(std::fs::TryLockError::Error(e)) => Err(BridgeError::internal(format!("listen lock: {e}"))),
    }
}

fn wait(failures: u32, unit: Duration) -> Duration {
    unit * u32::try_from(WAITS[(failures.max(1) as usize - 1).min(WAITS.len() - 1)]).unwrap_or(60)
}

fn set(live: &Mutex<Live>, state: &'static str, since: Option<i64>, error: Option<BridgeError>) {
    *live.lock().unwrap_or_else(|e| e.into_inner()) = Live { state, since, error };
}

/// Starts `bot_id`'s listener (nothing when it runs already). Refused for a webhook bot, or when its App ID is
/// already listened to.
pub fn start(ctx: Arc<Ctx>, bot_id: &str, connector: Arc<dyn Connector>, runner: Arc<dyn Runner>) -> Result<(), BridgeError> {
    let bot = super::get(&ctx, bot_id)?;
    let Config::App { app_id, .. } = &bot.config else { return Err(super::not_app()) };
    let mut all = running();
    if all.contains_key(bot_id) {
        return Ok(());
    }
    let lock = match take_lock(&ctx, app_id) {
        Ok(lock) => lock,
        Err(e) => {
            failed().insert(bot_id.to_owned(), e.clone());
            return Err(e);
        }
    };
    failed().remove(bot_id);
    let stop = CancellationToken::new();
    let live = Arc::new(Mutex::new(Live { state: "connecting", since: None, error: None }));
    all.insert(bot_id.to_owned(), Running { stop: stop.clone(), live: Arc::clone(&live), _lock: lock });
    drop(all);
    let id = bot_id.to_owned();
    tauri::async_runtime::spawn(async move {
        supervise(&ctx, &id, connector.as_ref(), runner, &stop, &live).await;
        let mut all = running();
        if all.get(&id).is_some_and(|r| Arc::ptr_eq(&r.live, &live)) {
            all.remove(&id);
        }
    });
    Ok(())
}

/// Stops `bot_id`'s listener (switched off, the bot deleted). Not a gap.
pub fn stop(bot_id: &str) {
    failed().remove(bot_id);
    if let Some(r) = running().remove(bot_id) {
        r.stop.cancel();
    }
}

/// The app is quitting: every listener stops, nothing more is heard.
pub fn stop_all() {
    for (_, r) in running().drain() {
        r.stop.cancel();
    }
}

pub fn is_running(bot_id: &str) -> bool {
    running().contains_key(bot_id)
}

async fn supervise(ctx: &Arc<Ctx>, bot_id: &str, connector: &dyn Connector, runner: Arc<dyn Runner>, stop: &CancellationToken, live: &Arc<Mutex<Live>>) {
    let mut failures: u32 = 0;
    let mut open_id: Option<String> = None;
    while !stop.is_cancelled() {
        // Read each time: a switch turned off elsewhere, a deleted bot, new credentials.
        let bot = match super::get(ctx, bot_id) {
            Ok(bot) if matches!(bot.config, Config::App { listen: true, .. }) => bot,
            _ => break,
        };
        set(live, "connecting", None, None);
        let identity = match &open_id {
            Some(id) => Ok(id.clone()),
            None => connector.identity(ctx, &bot).await,
        };
        let mut dropped = None;
        let result = match identity {
            Ok(id) => {
                open_id = Some(id.clone());
                let connected = Arc::new(AtomicBool::new(false));
                let started = tokio::time::Instant::now();
                let ready = {
                    let (ctx, connected, live, bot_id) = (Arc::clone(ctx), Arc::clone(&connected), Arc::clone(live), bot_id.to_owned());
                    move || {
                        connected.store(true, Ordering::SeqCst);
                        // Close the gap before saying connected (a drop says "waiting" before it opens one): a status
                        // that says connected never shows an open gap.
                        if let Err(e) = close_gap(&ctx, &bot_id, "up", None) {
                            eprintln!("bots: listen gap: {}", e.code);
                        }
                        set(&live, "connected", Some(store::now_ms()), None);
                    }
                };
                let on_event = {
                    let (ctx, bot, runner) = (Arc::clone(ctx), bot.clone(), Arc::clone(&runner));
                    move |event: Value| dispatch(Arc::clone(&ctx), bot.clone(), id.clone(), Arc::clone(&runner), event)
                };
                let result = connector.session(ctx, &bot, stop, &ready, &on_event).await;
                if connected.load(Ordering::SeqCst) {
                    failures = if started.elapsed() >= GOOD_FOR { 1 } else { failures + 1 };
                    dropped = Some(result.as_ref().err().map_or_else(|| "Lark 关掉了连接".to_owned(), |e| e.message_zh.clone()));
                } else {
                    failures += 1;
                }
                result
            }
            Err(e) => {
                failures += 1;
                Err(e)
            }
        };
        if stop.is_cancelled() {
            break;
        }
        set(live, "waiting", None, Some(result.err().unwrap_or_else(|| BridgeError::new("LISTEN_LOST", "连接断了，正在重连", "The connection dropped; reconnecting", true))));
        // Opened only once the state no longer says connected (see `ready`).
        if let Some(why) = dropped {
            if let Err(e) = open_gap(ctx, bot_id, &why) {
                eprintln!("bots: listen gap: {}", e.code);
            }
        }
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = tokio::time::sleep(wait(failures, ctx.backoff_unit)) => {}
        }
    }
    // Stopped on purpose (switch, quit, bot gone): an open gap ends here, it is not "still down".
    if let Err(e) = close_gap(ctx, bot_id, "stopped", Some("停止监听")) {
        eprintln!("bots: listen gap: {}", e.code);
    }
    set(live, "off", None, None);
}

fn open_gap(ctx: &Ctx, bot_id: &str, why: &str) -> Result<(), BridgeError> {
    let conn = ctx.conn()?;
    if store::open_gap(&conn, bot_id)?.is_some() {
        return Ok(());
    }
    let entry = HistoryEntry {
        bot_id: bot_id.to_owned(),
        at: store::now_ms(),
        direction: "gap".into(),
        destination: "listen".into(),
        summary: "断线".into(),
        status: "open".into(),
        steps: vec![Step::noted("down", why)],
        source: Some("listen".into()),
        ..HistoryEntry::default()
    };
    store::record(&conn, &entry, ctx.keep_history)?;
    Ok(())
}

fn close_gap(ctx: &Ctx, bot_id: &str, step: &str, note: Option<&str>) -> Result<(), BridgeError> {
    let conn = ctx.conn()?;
    if let Some(id) = store::open_gap(&conn, bot_id)? {
        let step = match note {
            Some(note) => Step::noted(step, note),
            None => Step::now(step),
        };
        store::history_step(&conn, id, "closed", step, None)?;
    }
    Ok(())
}

/// One event off the connection: a message on its own task (no answer), a card click answered here.
pub fn dispatch(ctx: Arc<Ctx>, bot: BotDetail, open_id: String, runner: Arc<dyn Runner>, event: Value) -> ws::Answer {
    Box::pin(async move {
        match event.pointer("/header/event_type").and_then(Value::as_str) {
            Some("im.message.receive_v1") => {
                tokio::spawn(async move {
                    if let Err(e) = chat::handle_message(&ctx, &bot, &open_id, runner.as_ref(), &event).await {
                        eprintln!("bots: an @message could not be handled: {}", e.code);
                    }
                });
                None
            }
            Some("card.action.trigger") => match chat::handle_card(ctx, &bot, runner, &event).await {
                Ok(handled) => {
                    if let Some(then) = handled.then {
                        tokio::spawn(then);
                    }
                    handled.answer
                }
                Err(e) => {
                    eprintln!("bots: a card click could not be handled: {}", e.code);
                    Some(serde_json::json!({ "toast": { "type": "error", "content": "Penguin 没处理好这次点击，请再试一次" } }))
                }
            },
            _ => None,
        }
    })
}

/// The switch: on starts the listener (refused, and left off, when the App ID is already listened to); off stops it.
pub fn set_listen(ctx: Arc<Ctx>, bot_id: &str, revision: i64, on: bool, connector: Arc<dyn Connector>, runner: Arc<dyn Runner>) -> Result<BotDetail, BridgeError> {
    let bot = super::get(&ctx, bot_id)?;
    let Config::App { platform, app_id, app_secret, .. } = bot.config.clone() else {
        return Err(BridgeError::new("NOT_APP_BOT", "群机器人（Webhook）不能听 @：只有应用机器人可以", "A group (webhook) bot cannot hear @s: only an app bot can", false));
    };
    if bot.revision != revision {
        return Err(store::conflict());
    }
    let config = |listen: bool| Config::App { platform, app_id: app_id.clone(), app_secret: app_secret.clone(), listen };
    if !store::set_listen(&ctx.conn()?, bot_id, revision, &config(on))? {
        return Err(store::conflict());
    }
    if on {
        if let Err(e) = start(Arc::clone(&ctx), bot_id, connector, runner) {
            store::set_listen(&ctx.conn()?, bot_id, revision + 1, &config(false))?;
            return Err(e);
        }
    } else {
        stop(bot_id);
    }
    super::get(&ctx, bot_id)
}

pub fn status(ctx: &Ctx, bot_id: &str) -> Result<Status, BridgeError> {
    let bot = super::get(ctx, bot_id)?;
    let on = matches!(bot.config, Config::App { listen: true, .. });
    let live = running().get(bot_id).map(|r| r.live.lock().unwrap_or_else(|e| e.into_inner()).clone());
    let (state, since, error) = match (live, failed().get(bot_id).cloned()) {
        (Some(l), _) => (l.state, l.since, l.error),
        (None, Some(e)) if on => ("failed", None, Some(e)),
        (None, _) => ("off", None, None),
    };
    let gaps = store::gaps(&ctx.conn()?, bot_id, store::now_ms() - GAPS_SINCE_MS)?;
    Ok(Status { on, state, since, error, gaps })
}

/// At app start: every app bot whose switch is on starts listening (one refused is shown as failed on its page).
pub fn start_saved() {
    let ctx = Arc::new(Ctx::app());
    let bots = match ctx.conn().and_then(|c| store::all(&c)) {
        Ok(bots) => bots,
        Err(e) => return eprintln!("bots: listeners not started: {}", e.code),
    };
    for bot in bots.iter().filter(|b| matches!(b.config, Config::App { listen: true, .. })) {
        if let Err(e) = start(Arc::clone(&ctx), &bot.id, Arc::new(LarkConnector), Arc::new(chat::AppRunner)) {
            eprintln!("bots: {} does not listen: {}", bot.id, e.code);
        }
    }
}
