//! The live sessions and searches this app has open, and what ends them from outside: the
//! page's Stop or leaving (`close`), a closed window (`close_window`) and quitting (`close_all`).
//! Process memory only: a restart has none, and the broker drops a Reader with its socket.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::{mpsc, Notify};
use tokio_util::sync::CancellationToken;

use super::frames::Frame;

/// Frames the page may hold unread. Past this the session waits for the page, and a page that
/// does not read for the write limit loses the session (`SLOW_CLIENT`).
pub const WINDOW: u64 = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Live,
    Search,
}

/// How many frames the page has read, as it says.
#[derive(Default)]
pub struct Acks {
    read: AtomicU64,
    moved: Notify,
}

impl Acks {
    pub fn read(&self) -> u64 {
        self.read.load(Ordering::SeqCst)
    }

    fn say(&self, read: u64) {
        self.read.fetch_max(read, Ordering::SeqCst);
        self.moved.notify_waiters();
    }
}

struct Running {
    kind: Kind,
    window: String,
    /// The page stopped, left or closed: the session ends with no last frame.
    gone: CancellationToken,
    acks: Arc<Acks>,
}

struct Registry {
    running: Mutex<HashMap<String, Running>>,
    /// The app is quitting.
    closing: CancellationToken,
}

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Registry {
        running: Mutex::new(HashMap::new()),
        closing: CancellationToken::new(),
    })
}

fn running() -> std::sync::MutexGuard<'static, HashMap<String, Running>> {
    registry()
        .running
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
}

/// A session's place. Dropping it gives the place back, however the session ended.
pub struct Permit {
    pub id: String,
    pub gone: CancellationToken,
    pub closing: CancellationToken,
    pub acks: Arc<Acks>,
}

impl Drop for Permit {
    fn drop(&mut self) {
        running().remove(&self.id);
    }
}

/// A place for one more session of this kind, or `None` at the limit.
pub fn admit(kind: Kind, window: &str, limit: usize) -> Option<Permit> {
    let mut running = running();
    if running.values().filter(|one| one.kind == kind).count() >= limit {
        return None;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let gone = CancellationToken::new();
    let acks = Arc::new(Acks::default());
    running.insert(
        id.clone(),
        Running {
            kind,
            window: window.to_owned(),
            gone: gone.clone(),
            acks: acks.clone(),
        },
    );
    Some(Permit {
        id,
        gone,
        closing: registry().closing.child_token(),
        acks,
    })
}

/// The page stopped or left. Unknown ids are already over.
pub fn close(id: &str) {
    if let Some(one) = running().get(id) {
        one.gone.cancel();
    }
}

/// Every session a closed window had open.
pub fn close_window(label: &str) {
    for one in running().values().filter(|one| one.window == label) {
        one.gone.cancel();
    }
}

/// A webview started loading a page (a reload, or a new page after a crash): the page that held its sessions
/// is gone, though the window stays and its Channel still answers, so they end now, as a dropped stream did.
pub fn page_load(label: &str, event: tauri::webview::PageLoadEvent) {
    if matches!(event, tauri::webview::PageLoadEvent::Started) {
        close_window(label);
    }
}

/// How many sessions run now (强制更新 lists them before an update).
pub fn running_count() -> usize {
    running().len()
}

/// Every session ends now, as if its page had stopped it; new ones may start (unlike `close_all`).
pub fn close_every() {
    for one in running().values() {
        one.gone.cancel();
    }
}

/// The app is quitting: every session ends and its Readers close.
pub fn close_all() {
    registry().closing.cancel();
}

pub fn ack(id: &str, read: u64) {
    if let Some(one) = running().get(id) {
        one.acks.say(read);
    }
}

#[cfg(test)]
pub fn open_count(kind: Kind) -> usize {
    running().values().filter(|one| one.kind == kind).count()
}

/// Takes what the session writes and hands it to the page, never more than `WINDOW` unread.
/// Once `said` (the session's last word is queued), the rest goes whatever the page has read,
/// and then `None`: the end of the page's body. A page that cannot be reached ends the session:
/// `gone`.
pub async fn forward(
    mut frames: mpsc::Receiver<Frame>,
    send: impl Fn(Option<Frame>) -> Result<(), ()>,
    acks: Arc<Acks>,
    gone: CancellationToken,
    said: CancellationToken,
) {
    let mut sent = 0_u64;
    while let Some(frame) = frames.recv().await {
        loop {
            let moved = acks.moved.notified();
            if sent.saturating_sub(acks.read()) < WINDOW || said.is_cancelled() {
                break;
            }
            tokio::select! {
                () = moved => {}
                () = said.cancelled() => {}
                () = gone.cancelled() => return,
            }
        }
        if send(Some(frame)).is_err() {
            gone.cancel();
            return;
        }
        sent += 1;
    }
    if !gone.is_cancelled() {
        let _ = send(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn frame(n: u64) -> Frame {
        Frame {
            event: "heartbeat",
            data: format!("{{\"at_ms\":{n}}}"),
        }
    }

    #[test]
    fn each_kind_has_its_limit_and_a_place_comes_back_when_its_permit_goes() {
        let window = format!("w-{}", uuid::Uuid::new_v4());
        let before = open_count(Kind::Search);
        let held: Vec<Permit> = (0..2)
            .map(|_| admit(Kind::Search, &window, before + 2).expect("a place"))
            .collect();
        assert!(
            admit(Kind::Search, &window, before + 2).is_none(),
            "at the limit"
        );
        drop(held);
        assert_eq!(open_count(Kind::Search), before);
        assert!(admit(Kind::Search, &window, before + 1).is_some());
    }

    #[test]
    fn stop_and_a_closed_window_reach_only_their_sessions() {
        let window = format!("w-{}", uuid::Uuid::new_v4());
        let other = format!("w-{}", uuid::Uuid::new_v4());
        let mine = admit(Kind::Live, &window, usize::MAX).unwrap();
        let theirs = admit(Kind::Live, &other, usize::MAX).unwrap();
        let stopped = admit(Kind::Live, &other, usize::MAX).unwrap();
        close(&stopped.id);
        assert!(stopped.gone.is_cancelled());
        assert!(!theirs.gone.is_cancelled());
        close_window(&window);
        assert!(mine.gone.is_cancelled());
        assert!(!theirs.gone.is_cancelled());
        close("not-a-session");
    }

    #[test]
    fn a_reload_ends_that_page_s_sessions_and_a_finished_load_ends_none() {
        use tauri::webview::PageLoadEvent;
        let window = format!("w-{}", uuid::Uuid::new_v4());
        let other = format!("w-{}", uuid::Uuid::new_v4());
        let mine = admit(Kind::Live, &window, usize::MAX).unwrap();
        let theirs = admit(Kind::Search, &other, usize::MAX).unwrap();
        page_load(&window, PageLoadEvent::Finished);
        assert!(!mine.gone.is_cancelled());
        page_load(&window, PageLoadEvent::Started);
        assert!(mine.gone.is_cancelled());
        assert!(!theirs.gone.is_cancelled());
    }

    #[test]
    fn the_app_ends_a_page_s_sessions_when_it_loads_again() {
        // Wiring only: `page_load` itself is proven above.
        let source = include_str!("../../lib.rs");
        let builder = source
            .split_once("let builder = tauri::Builder::default()")
            .unwrap()
            .1;
        assert!(builder.contains("broker::live::page_load(webview.label(), payload.event())"));
    }

    #[tokio::test]
    async fn the_page_gets_no_more_than_the_window_unread_until_it_reads() {
        let permit = admit(Kind::Live, "w", usize::MAX).unwrap();
        let (out, frames) = mpsc::channel(2);
        let got = Arc::new(StdMutex::new(Vec::new()));
        let seen = got.clone();
        let said = CancellationToken::new();
        let forwarding = tokio::spawn(forward(
            frames,
            move |frame| {
                if let Some(frame) = frame {
                    seen.lock().unwrap().push(frame);
                }
                Ok(())
            },
            permit.acks.clone(),
            permit.gone.clone(),
            said.clone(),
        ));
        let writer = tokio::spawn(async move {
            for n in 0..(WINDOW + 5) {
                if out.send(frame(n)).await.is_err() {
                    break;
                }
            }
            out
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(
            got.lock().unwrap().len() as u64,
            WINDOW,
            "held at the window"
        );
        ack(&permit.id, 3);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(got.lock().unwrap().len() as u64, WINDOW + 3);
        // The last word goes whatever the page has read.
        said.cancel();
        let out = writer.await.unwrap();
        drop(out);
        forwarding.await.unwrap();
        assert_eq!(got.lock().unwrap().len() as u64, WINDOW + 5);
    }

    #[tokio::test]
    async fn the_body_ends_after_the_last_frame() {
        let permit = admit(Kind::Live, "w", usize::MAX).unwrap();
        let (out, frames) = mpsc::channel(2);
        out.send(frame(1)).await.unwrap();
        drop(out);
        let got = Arc::new(StdMutex::new(Vec::new()));
        let seen = got.clone();
        forward(
            frames,
            move |frame| {
                seen.lock().unwrap().push(frame.map(|f| f.event));
                Ok(())
            },
            permit.acks.clone(),
            permit.gone.clone(),
            CancellationToken::new(),
        )
        .await;
        assert_eq!(*got.lock().unwrap(), [Some("heartbeat"), None]);
    }

    #[tokio::test]
    async fn a_page_that_cannot_be_reached_ends_the_session() {
        let permit = admit(Kind::Live, "w", usize::MAX).unwrap();
        let (out, frames) = mpsc::channel(2);
        out.send(frame(1)).await.unwrap();
        forward(
            frames,
            |_| Err(()),
            permit.acks.clone(),
            permit.gone.clone(),
            CancellationToken::new(),
        )
        .await;
        assert!(permit.gone.is_cancelled());
        assert!(
            out.is_closed(),
            "the session hears it: its frames go nowhere"
        );
    }
}
