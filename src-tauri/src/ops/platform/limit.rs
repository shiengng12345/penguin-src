//! The platform's limits (PLAN D9), kept by `client`'s one send for every Argo CD and Vault read, per token and
//! environment (the site and env of a 平台环境, whatever its project: one Argo CD and one Vault are behind them; the
//! platform counts every read against the token, and Argo CD behind it was seen to go down under fast reads):
//! - Argo CD: 1 read a second with a burst of 4, at most 2 at a time, and 4 a second (burst 4) over every environment
//!   together. The app list, an app, its tree, its history and its events are kept 5 s; a
//!   read that would wait more than 4 s for its turn is answered from what was kept (up to a minute old) when there is
//!   something, else it waits.
//! - After an answer that says Argo CD is down behind the platform (502 `argocd_unavailable` / `upstream_error`, 503
//!   `unavailable`, a 504, no answer in time), or a 403 on the app list within a minute of a 200 on that environment
//!   or on an address that answered 200 within the minute (any other 403 is also the answer for an app that does not
//!   exist), its Argo CD reads stop for 15 s, then 30 s, then 60 s each time, refused at once; the first read that could have said so and
//!   answers again ends it. A read about one object of an app (its manifest, its events) is no such sign unless it
//!   says `argocd_unavailable`: the platform answers 502 `upstream_error` and 403 there also for an object that is no
//!   longer in the cluster.
//! - A 429 with `Retry-After`: the token's reads (all of them, or its Vault reads for the Vault quota) stop for those
//!   seconds, answered RATE_LIMITED at once: the platform's limits are per token.
//! - Vault: at most 2 reads at a time (no pace: its quota is per hour, not per second); its mounts are kept 5 s (the
//!   page and its root listing both read them).
//! - The same read already on its way is not sent again: every caller gets its one answer.
//!
//! Writes never come here: no pace, never retried; one only lets go of what was kept of its environment (`changed`).
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{OnceCell, Semaphore};
use tokio::time::Instant;

use super::Link;
use crate::ai_bridge::BridgeError;

const ARGO_EVERY: Duration = Duration::from_secs(1);
const ARGO_BURST: u32 = 4;
const ALL_EVERY: Duration = Duration::from_millis(250);
/// 4 a second over every environment, with a burst of 4: a first second can hold 7, never more than 4 of them to one
/// environment (one Argo CD), each of which keeps its own 1 a second (PLAN D9).
const ALL_BURST: u32 = 4;
/// Reads of one system on one environment on their way at once.
const AT_ONCE: usize = 2;
const FRESH_FOR: Duration = Duration::from_secs(5);
const LONGEST_WAIT: Duration = Duration::from_secs(4);
/// How long a kept answer may still stand in for a long wait, and how long a 200 makes a 403 an outage sign.
const KEPT_FOR: Duration = Duration::from_secs(60);
const PAUSES: [Duration; 3] = [Duration::from_secs(15), Duration::from_secs(30), Duration::from_secs(60)];
/// The longest `Retry-After` taken as said: the Vault quota is per hour.
const LONGEST_QUIET: Duration = Duration::from_secs(3600);

/// The app's one set of limits.
pub(super) static LIMITS: LazyLock<Limits> = LazyLock::new(Limits::default);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum System {
    Argocd,
    Vault,
}

/// One read the limits apply to.
pub(super) struct Read<'a> {
    link: &'a Link,
    system: System,
    /// Kept `FRESH_FOR`.
    kept: bool,
    /// The app list: a 403 there after a 200 on the environment is no misspelled app.
    list: bool,
    /// About one object of an app (its manifest, its events): a 502 `upstream_error` or a 403 there is also the
    /// platform's answer for an object that is gone (a pod replaced since the tree was read), so neither says Argo CD
    /// is down.
    one_object: bool,
}

impl<'a> Read<'a> {
    /// The read of `segments` (the path under `/api/v1`) at `link`; none: not an Argo CD or Vault read.
    pub(super) fn of(link: &'a Link, segments: &[&str]) -> Option<Read<'a>> {
        let (system, kept, one_object) = match segments {
            ["argocd", rest @ ..] => (System::Argocd, matches!(rest, ["apps"] | ["apps", _] | ["apps", _, "resource-tree" | "history" | "events"]), matches!(rest, ["apps", _, "resource" | "events"])),
            ["vault", rest @ ..] => (System::Vault, rest == ["mounts"], false),
            _ => return None,
        };
        Some(Read { link, system, kept, list: segments == ["argocd", "apps"], one_object })
    }
}

/// A token bucket kept as the time its next read is due (GCRA): `every` apart, `burst` at once.
#[derive(Default)]
struct Bucket {
    due: Option<Instant>,
}

impl Bucket {
    fn allows_at(&self, now: Instant, every: Duration, burst: u32) -> Instant {
        self.due.and_then(|due| due.checked_sub(every * (burst - 1))).map_or(now, |at| at.max(now))
    }

    fn take(&mut self, at: Instant, every: Duration) {
        self.due = Some(self.due.map_or(at, |due| due.max(at)) + every);
    }
}

type Answer = Result<Value, BridgeError>;

#[derive(Default)]
pub(super) struct Limits {
    all: Mutex<Bucket>,
    /// Per (token digest, site, env).
    places: Mutex<HashMap<(String, String, String), Arc<Place>>>,
    /// (Token digest, `rate_limited`'s limit word) → until when those reads wait as a 429 asked: a reads 429 never
    /// shortens the Vault quota's wait.
    quiet: Mutex<HashMap<(String, String), Instant>>,
}

struct Place {
    argocd: Semaphore,
    vault: Semaphore,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    bucket: Bucket,
    /// Address → when it answered, and what (Argo CD reads that are kept).
    kept: HashMap<String, (Instant, Value)>,
    /// When an Argo CD read last answered 200.
    ok_at: Option<Instant>,
    /// Address → when that Argo CD read last answered 200 (within `KEPT_FOR`).
    ok_urls: HashMap<String, Instant>,
    /// Argo CD reads stop until then.
    down_until: Option<Instant>,
    /// Pauses in a row.
    pauses: usize,
    /// Address → the read on its way.
    flights: HashMap<String, Arc<OnceCell<Answer>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl State {
    fn down_for(&self, now: Instant) -> Option<Duration> {
        self.down_until.filter(|until| *until > now).map(|until| until - now)
    }

    fn record(&mut self, read: &Read, url: &str, answer: &Answer, now: Instant) {
        if let (Ok(value), true) = (answer, read.kept) {
            self.kept.insert(url.to_owned(), (now, value.clone()));
        }
        if read.system != System::Argocd {
            return;
        }
        match answer {
            Ok(_) => {
                self.ok_at = Some(now);
                self.ok_urls.insert(url.to_owned(), now);
                // Only a read whose failure would have said Argo CD is down says it is back.
                if !read.one_object {
                    self.pauses = 0;
                }
            }
            Err(e) => {
                // Owner's rule (PLAN D9, 2026-12-24): a 403 is also the answer for an app that does not exist, so it
                // says Argo CD is down only on the app list or on an address that answered 200 within the minute.
                let lately = |at: Option<&Instant>| at.is_some_and(|at| now.saturating_duration_since(*at) <= KEPT_FOR);
                let refused_lately = lately(if read.list { self.ok_at.as_ref() } else { self.ok_urls.get(url) });
                let down = e.code == "ARGOCD_UNAVAILABLE"
                    || (!read.one_object && (matches!(e.code.as_str(), "PLATFORM_UPSTREAM" | "TIMEOUT") || (e.code == "PLATFORM_NOT_ALLOWED" && refused_lately)));
                // Reads that were already on their way when it went down count once.
                if down && self.down_for(now).is_none() {
                    self.down_until = Some(now + PAUSES[self.pauses.min(PAUSES.len() - 1)]);
                    self.pauses += 1;
                }
            }
        }
    }
}

/// Whole seconds, any part of one counted.
fn seconds(left: Duration) -> u64 {
    left.as_secs() + u64::from(left.subsec_nanos() > 0)
}

/// Argo CD reads are paused on this environment for `left` more.
fn paused(left: Duration) -> BridgeError {
    let seconds = seconds(left);
    let mut error = BridgeError::new(
        "ARGOCD_UNAVAILABLE",
        format!("平台刚才连不上 Argo CD：{seconds} 秒内先不再问它，稍后再试"),
        format!("The platform could not reach Argo CD just now: Penguin waits {seconds} s before asking it again; retry later"),
        true,
    );
    error.details = Some(Box::new(json!({ "retryAfterSeconds": seconds })));
    error
}

impl Limits {
    /// `send` (the read of `url` with the token whose digest is `key`), within the limits; see the module.
    pub(super) async fn read(&self, key: String, read: Read<'_>, url: &str, send: impl Future<Output = Answer>) -> Answer {
        let at = (key.clone(), read.link.site.clone(), read.link.env.clone());
        let place = Arc::clone(lock(&self.places).entry(at).or_insert_with(|| {
            Arc::new(Place { argocd: Semaphore::new(AT_ONCE), vault: Semaphore::new(AT_ONCE), state: Mutex::default() })
        }));
        let flight = {
            let mut state = lock(&place.state);
            let now = Instant::now();
            state.kept.retain(|_, (at, _)| now.saturating_duration_since(*at) < KEPT_FOR);
            state.ok_urls.retain(|_, at| now.saturating_duration_since(*at) <= KEPT_FOR);
            if let Some((_, value)) = state.kept.get(url).filter(|(at, _)| now.saturating_duration_since(*at) < FRESH_FOR) {
                return Ok(value.clone());
            }
            if let Some(refused) = self.quiet_for(&key, read.system, now) {
                return Err(refused);
            }
            if let Some(left) = state.down_for(now).filter(|_| read.system == System::Argocd) {
                return Err(paused(left));
            }
            Arc::clone(state.flights.entry(url.to_owned()).or_default())
        };
        let answer = flight.get_or_init(|| self.lead(&key, &place, &read, url, send)).await.clone();
        // The first one done ends the flight: a read after it starts afresh (or meets what was kept).
        let mut state = lock(&place.state);
        if state.flights.get(url).is_some_and(|f| Arc::ptr_eq(f, &flight)) {
            state.flights.remove(url);
        }
        answer
    }

    /// The read itself, by the one caller that sends it: its turn, its place among the 2 at a time, then `send`.
    async fn lead(&self, key: &str, place: &Place, read: &Read<'_>, url: &str, send: impl Future<Output = Answer>) -> Answer {
        if read.system == System::Argocd {
            let now = Instant::now();
            let at = {
                let mut all = lock(&self.all);
                let mut state = lock(&place.state);
                let at = state.bucket.allows_at(now, ARGO_EVERY, ARGO_BURST).max(all.allows_at(now, ALL_EVERY, ALL_BURST));
                if at - now > LONGEST_WAIT {
                    if let Some((_, value)) = state.kept.get(url) {
                        return Ok(value.clone());
                    }
                }
                state.bucket.take(at, ARGO_EVERY);
                all.take(at, ALL_EVERY);
                at
            };
            if at > now {
                tokio::time::sleep_until(at).await;
            }
        }
        let gate = match read.system {
            System::Argocd => &place.argocd,
            System::Vault => &place.vault,
        };
        let _turn = gate.acquire().await.map_err(|e| BridgeError::internal(e.to_string()))?;
        // A 429, or Argo CD down, came while this one waited.
        if let Some(refused) = self.quiet_for(key, read.system, Instant::now()) {
            return Err(refused);
        }
        if read.system == System::Argocd {
            if let Some(left) = lock(&place.state).down_for(Instant::now()) {
                return Err(paused(left));
            }
        }
        let answer = send.await;
        let now = Instant::now();
        self.note_quiet(key, &answer, now);
        lock(&place.state).record(read, url, &answer, now);
        answer
    }

    /// A 429 that says how long to wait (`retryAfterSeconds`): the token's reads of that limit wait so long.
    fn note_quiet(&self, key: &str, answer: &Answer, now: Instant) {
        let Err(e) = answer else { return };
        let Some(details) = e.details.as_deref().filter(|_| e.code == "RATE_LIMITED") else { return };
        let Some(seconds) = details["retryAfterSeconds"].as_u64().filter(|s| *s > 0) else { return };
        let limit = details["limit"].as_str().unwrap_or_default().to_owned();
        lock(&self.quiet).insert((key.to_owned(), limit), now + Duration::from_secs(seconds).min(LONGEST_QUIET));
    }

    /// The token waits as a 429 asked, for a read of `system`: RATE_LIMITED with the seconds left. The Vault quota
    /// stops its Vault reads only.
    fn quiet_for(&self, key: &str, system: System, now: Instant) -> Option<BridgeError> {
        let quiet = lock(&self.quiet);
        let ((_, limit), until) = quiet
            .iter()
            .filter(|((k, limit), until)| k == key && **until > now && (limit != "vault" || system == System::Vault))
            .max_by_key(|(_, until)| **until)?;
        Some(super::error::rate_limited(limit, Some(seconds(*until - now))))
    }

    /// A change was sent at `link` with the token whose digest is `key`: the answers kept of that environment may no
    /// longer be what is there, so none of them stands in for a read again.
    pub(super) fn changed(&self, key: &str, link: &Link) {
        let place = lock(&self.places).get(&(key.to_owned(), link.site.clone(), link.env.clone())).cloned();
        if let Some(place) = place {
            lock(&place.state).kept.clear();
        }
    }

    /// Tests: nothing is kept any more about the token whose digest is `key` (a stand-in platform at a port an
    /// earlier one had is a new platform: no kept answer and no pause of the old one is its own).
    #[cfg(test)]
    pub(super) fn forget(&self, key: &str) {
        lock(&self.places).retain(|(k, ..), _| k != key);
        lock(&self.quiet).retain(|(k, _), _| k != key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_list_an_app_its_tree_history_events_and_the_vault_mounts_are_kept_and_nothing_else() {
        let link = Link { site: "alpha".into(), project: "alpha-shop".into(), env: "qat".into() };
        let kept = |segments: &[&str]| Read::of(&link, segments).map(|r| (r.system, r.kept));
        for path in [&["argocd", "apps"][..], &["argocd", "apps", "demo"], &["argocd", "apps", "demo", "resource-tree"], &["argocd", "apps", "demo", "history"], &["argocd", "apps", "demo", "events"]] {
            assert_eq!(kept(path), Some((System::Argocd, true)), "{path:?}");
        }
        for path in [&["argocd", "apps", "demo", "resource"][..], &["argocd", "apps", "demo", "diff"], &["argocd", "logs"], &["argocd", "workload"], &["argocd", "restart"]] {
            assert_eq!(kept(path), Some((System::Argocd, false)), "{path:?}");
        }
        for path in [&["vault", "read"][..], &["vault", "list"], &["vault", "versions"]] {
            assert_eq!(kept(path), Some((System::Vault, false)), "{path:?}");
        }
        assert_eq!(kept(&["vault", "mounts"]), Some((System::Vault, true)));
        assert_eq!(kept(&["me"]), None);
    }

    #[test]
    fn no_answer_in_time_is_argo_cd_down_except_about_one_object() {
        let link = Link { site: "alpha".into(), project: "alpha-shop".into(), env: "qat".into() };
        let (now, late) = (Instant::now(), Err(BridgeError::new("TIMEOUT", "x", "x", true)));
        let mut state = State::default();
        state.record(&Read::of(&link, &["argocd", "apps", "demo", "resource"]).unwrap(), "a", &late, now);
        assert_eq!(state.down_for(now), None, "a pod's manifest: it may be gone");
        state.record(&Read::of(&link, &["vault", "read"]).unwrap(), "b", &late, now);
        assert_eq!(state.down_for(now), None, "Vault is never paused");
        state.record(&Read::of(&link, &["argocd", "apps"]).unwrap(), "c", &late, now);
        assert_eq!(state.down_for(now), Some(PAUSES[0]));
    }

    #[test]
    fn the_bucket_lets_a_burst_through_then_one_each_period() {
        let start = Instant::now();
        let mut bucket = Bucket::default();
        let mut at = Vec::new();
        for _ in 0..6 {
            let next = bucket.allows_at(start, ARGO_EVERY, ARGO_BURST);
            bucket.take(next, ARGO_EVERY);
            at.push((next - start).as_secs());
        }
        assert_eq!(at, [0, 0, 0, 0, 1, 2]);
        // Idle long enough, the whole burst is back.
        let later = start + Duration::from_secs(60);
        assert_eq!(bucket.allows_at(later, ARGO_EVERY, ARGO_BURST), later);
    }
}
