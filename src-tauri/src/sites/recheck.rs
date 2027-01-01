//! Settings said "Vault for AP / QAT cannot be reached" while SASE was on: an address's stored status (`record_status`)
//! changed only when Vault or Argo CD was next called. Every address whose last check was not ok is checked again when
//! the window opens, when it comes back to the front, when the network check sees an address come back, and every 35 s
//! while one is stale; each at most once per 30 s, with one early retry while the network check says it answers. An
//! address the network check saw fail its last round is left alone (nothing waits on an address that is down), and so
//! is an Argo CD login the server refused. The check is 测试连接's own (`ops::commands::check_at`), which records what it
//! found. The window (`sites_recheck`) and the AI's sites_list run this same function; nothing waits for it on the page.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use rusqlite::Connection;
use tokio::sync::Mutex;

use super::Endpoint;
use crate::ops::http::creds::System;
use crate::ops::Places;

pub(crate) const EVERY: Duration = Duration::from_secs(30);

/// An address whose last check was not ok.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Stale {
    pub site: String,
    pub env: String,
    pub kind: Endpoint,
    pub url: String,
}

struct Attempt {
    at: Instant,
    early: bool,
}

pub(crate) fn stale(conn: &Connection) -> Result<Vec<Stale>, String> {
    let mut out = Vec::new();
    for site in super::try_list_sites(conn)? {
        for env in site.environments {
            for (kind, url, status) in [
                (Endpoint::Vault, env.vault_url, env.vault_status),
                (Endpoint::ArgoCd, env.argo_url, env.argo_status),
            ] {
                if let (Some(url), Some(status)) = (url, status) {
                    // A password Argo CD refused is not sent again by itself: its check is a fresh login, and failed
                    // logins lock the account for everyone (5 within 300 s by Argo CD's defaults). Only a new password
                    // changes the answer, and saving one drops the status. Vault's check is a token lookup: no lockout.
                    let refused = kind == Endpoint::ArgoCd && status.status == "credentials_rejected";
                    if status.status != "ok" && !refused {
                        out.push(Stale {
                            site: site.key.clone(),
                            env: env.env.clone(),
                            kind,
                            url,
                        });
                    }
                }
            }
        }
    }
    Ok(out)
}

/// What the network check last saw of each address ("host:port": did it answer), while its last round is fresh.
fn seen(status: &crate::sase_gate::Status, now_ms: i64) -> HashMap<String, bool> {
    let fresh = status
        .last_round_at
        .is_some_and(|at| now_ms - at <= crate::sase_gate::STALE_AFTER.as_millis() as i64);
    if !fresh {
        return HashMap::new();
    }
    status
        .checks
        .iter()
        .filter_map(|check| Some((check.target.clone(), check.ok?)))
        .collect()
}

fn answers(one: &Stale, seen: &HashMap<String, bool>) -> Option<bool> {
    let (host, port) = crate::sase_gate::probe::parse_target(&one.url).ok()?;
    seen.get(&format!("{host}:{port}")).copied()
}

/// Which checks may run now, marked as tried. An address the network check saw fail is left out and not marked, so it
/// is checked the moment it answers; one already tried in the interval gets a single early retry while it answers.
fn due(
    list: Vec<Stale>,
    tried: &mut HashMap<Stale, Attempt>,
    now: Instant,
    seen: &HashMap<String, bool>,
) -> Vec<Stale> {
    tried.retain(|_, attempt| now.saturating_duration_since(attempt.at) < EVERY);
    list.into_iter()
        .filter(|one| {
            let up = answers(one, seen);
            if up == Some(false) {
                return false;
            }
            let early = match tried.get(one) {
                Some(attempt) if !attempt.early && up == Some(true) => true,
                Some(_) => return false,
                None => false,
            };
            tried.insert(one.clone(), Attempt { at: now, early });
            true
        })
        .collect()
}

/// Checks every due address of `list` at `places`, all at once; gives how many were checked.
async fn recheck_at(
    tried: &mut HashMap<Stale, Attempt>,
    list: Vec<Stale>,
    seen: &HashMap<String, bool>,
    places: &dyn Places,
) -> usize {
    let due = due(list, tried, Instant::now(), seen);
    let count = due.len();
    futures::future::join_all(due.into_iter().map(|one| async move {
        let system = match one.kind {
            Endpoint::Vault => System::Vault,
            Endpoint::ArgoCd => System::Argocd,
        };
        // The check records what it found; one that could not run leaves the old status.
        let _ = tokio::time::timeout(
            Duration::from_secs(8),
            crate::ops::commands::check_at(places, system, Some(one.site), Some(one.env)),
        )
        .await;
    }))
    .await;
    count
}

fn tried() -> &'static Mutex<HashMap<Stale, Attempt>> {
    static TRIED: OnceLock<Mutex<HashMap<Stale, Attempt>>> = OnceLock::new();
    TRIED.get_or_init(Default::default)
}

/// The app's re-check of every stale address; gives how many were checked again.
pub async fn recheck_stale() -> Result<usize, String> {
    // Signed out, or before the terms: nothing is called (as 测试连接 refuses).
    if crate::sase_gate::ensure_open().await.is_err() {
        return Ok(0);
    }
    // Serialize batches so a probe that began before a recovery cannot overwrite the recovery's result.
    let mut tried = tried().lock().await;
    let list = stale(&crate::db::open_product_db_shared()?)?;
    let seen = seen(&crate::sase_gate::status(), super::now_ms());
    let places = crate::ops::app_places();
    Ok(recheck_at(&mut tried, list, &seen, &*places).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_bridge::BridgeError;
    use crate::ops::http::mock::{serve, Mock, Resp};
    use crate::ops::{argocd, grafana, jenkins, sls, vault};
    use crate::sase_gate::{machine::Phase, Check, Status};
    use crate::sites::{list_sites, record_status, upsert_site, upsert_site_env, SiteEnvInput};
    use serde_json::json;
    use zeroize::Zeroizing;

    /// The app's places stood in: addresses and statuses in the test's own database, credentials made up.
    struct TestPlaces(std::sync::Mutex<Connection>);

    impl TestPlaces {
        /// AP × QAT with both addresses, each with what its last check found.
        fn new(vault_url: &str, argo_url: &str, vault_was: &str, argo_was: &str) -> TestPlaces {
            let mut conn = Connection::open_in_memory().unwrap();
            crate::db::apply_schema(&conn).unwrap();
            upsert_site(&mut conn, "AP", None).unwrap();
            let input = SiteEnvInput {
                site: "AP".into(),
                env: "QAT".into(),
                previous_env: None,
                vault_url: Some(vault_url.into()),
                argo_url: Some(argo_url.into()),
            };
            upsert_site_env(&mut conn, &input).unwrap();
            record_status(&conn, "AP", "QAT", Endpoint::Vault, vault_url, vault_was).unwrap();
            record_status(&conn, "AP", "QAT", Endpoint::ArgoCd, argo_url, argo_was).unwrap();
            TestPlaces(std::sync::Mutex::new(conn))
        }
        fn stale(&self) -> Vec<Stale> {
            stale(&self.0.lock().unwrap()).unwrap()
        }
        /// (Vault, Argo CD) as Settings would show them now.
        fn statuses(&self) -> (String, String) {
            let env = list_sites(&self.0.lock().unwrap()).remove(0).environments.remove(0);
            (env.vault_status.unwrap().status, env.argo_status.unwrap().status)
        }
        async fn recheck(&self, seen: &HashMap<String, bool>) -> usize {
            recheck_at(&mut HashMap::new(), self.stale(), seen, self).await
        }
    }

    impl Places for TestPlaces {
        fn vault(&self, site: &str, env: &str) -> Result<vault::Target, BridgeError> {
            vault::Target::new(&self.address(site, env, Endpoint::Vault).unwrap(), Zeroizing::new("hvs.test".into()))
        }
        fn argocd(&self, site: &str, env: &str) -> Result<argocd::Target, BridgeError> {
            argocd::Target::new(&self.address(site, env, Endpoint::ArgoCd).unwrap(), "admin".into(), Zeroizing::new("pw".into()))
        }
        fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
            Err(BridgeError::invalid("not in this test"))
        }
        fn grafana(&self) -> Result<grafana::Target, BridgeError> {
            Err(BridgeError::invalid("not in this test"))
        }
        fn sls(&self) -> Result<sls::Target, BridgeError> {
            Err(BridgeError::invalid("not in this test"))
        }
        fn address(&self, site: &str, env: &str, kind: Endpoint) -> Option<String> {
            crate::sites::endpoint(&self.0.lock().unwrap(), site, env, kind)
        }
        fn record(&self, site: &str, env: &str, kind: Endpoint, url: &str, status: &'static str) {
            record_status(&self.0.lock().unwrap(), site, env, kind, url, status).unwrap();
        }
    }

    /// Vault and Argo CD on one mock server: the token lookup answers, the login answers `login` (200 or 401).
    async fn server(login: u16) -> Mock {
        serve(move |req| match req.path.as_str() {
            "/v1/auth/token/lookup-self" => Resp::json(200, json!({ "data": {} })),
            "/api/v1/session" => Resp::json(login, json!({ "token": "session" })),
            _ => Resp::text(404, ""),
        })
        .await
    }

    /// An address nothing listens on.
    async fn closed() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    }

    fn target(url: &str) -> String {
        url.trim_start_matches("http://").to_owned()
    }

    #[tokio::test]
    async fn a_stale_unreachable_address_turns_ok_when_checked_again() {
        let mock = server(200).await;
        let places = TestPlaces::new(&mock.url, &mock.url, "unreachable", "ok");
        assert_eq!(
            places.stale(),
            vec![Stale { site: "AP".into(), env: "QAT".into(), kind: Endpoint::Vault, url: mock.url.clone() }]
        );
        assert_eq!(places.recheck(&HashMap::new()).await, 1);
        assert_eq!(places.statuses(), ("ok".into(), "ok".into()));
        assert_eq!(mock.requests().len(), 1);
        // Nothing stale any more: nothing is checked.
        assert_eq!(places.recheck(&HashMap::new()).await, 0);
        assert_eq!(mock.requests().len(), 1);
    }

    #[tokio::test]
    async fn an_address_that_is_still_down_keeps_its_warning() {
        let down = closed().await;
        let places = TestPlaces::new(&down, &down, "unreachable", "error");
        assert_eq!(places.recheck(&HashMap::new()).await, 2);
        assert_eq!(places.statuses(), ("unreachable".into(), "unreachable".into()));
    }

    #[tokio::test]
    async fn a_rejected_argo_cd_login_is_not_sent_again_by_itself() {
        let mock = server(401).await;
        // Left from a time the network was off; the password has been wrong all along.
        let places = TestPlaces::new(&mock.url, &mock.url, "ok", "unreachable");
        assert_eq!(places.recheck(&HashMap::new()).await, 1);
        assert_eq!(places.statuses(), ("ok".into(), "credentials_rejected".into()));
        let logins = || mock.requests().iter().filter(|req| req.path == "/api/v1/session").count();
        assert_eq!(logins(), 1);
        // Every later round (each with nothing remembered as tried): the refused password stays unsent.
        assert_eq!(places.stale(), vec![]);
        assert_eq!(places.recheck(&HashMap::new()).await, 0);
        assert_eq!(logins(), 1);
        // A token Vault refused is still looked up again: no lockout there, and one path's 403 reads as "rejected".
        let vault = TestPlaces::new(&mock.url, &mock.url, "credentials_rejected", "credentials_rejected");
        assert_eq!(vault.stale().iter().map(|one| one.kind).collect::<Vec<_>>(), vec![Endpoint::Vault]);
        assert_eq!(vault.recheck(&HashMap::new()).await, 1);
        assert_eq!(vault.statuses(), ("ok".into(), "credentials_rejected".into()));
        assert_eq!(logins(), 1);
    }

    #[tokio::test]
    async fn an_address_the_network_check_saw_fail_is_not_tried_until_it_answers() {
        let mock = server(200).await;
        let places = TestPlaces::new(&mock.url, &mock.url, "unreachable", "ok");
        let mut tried = HashMap::new();
        let net = |up: bool| HashMap::from([(target(&mock.url), up)]);
        // Down by the network check: no call is made (nothing to wait for), and nothing is marked as tried.
        assert_eq!(recheck_at(&mut tried, places.stale(), &net(false), &places).await, 0);
        assert!(mock.requests().is_empty() && tried.is_empty());
        assert_eq!(places.statuses().0, "unreachable");
        // It answers again: checked at once.
        assert_eq!(recheck_at(&mut tried, places.stale(), &net(true), &places).await, 1);
        assert_eq!(places.statuses().0, "ok");
    }

    fn one() -> Stale {
        Stale { site: "AP".into(), env: "QAT".into(), kind: Endpoint::Vault, url: "https://vault.example".into() }
    }

    #[test]
    fn an_address_gets_only_one_early_retry_while_the_network_check_says_it_answers() {
        let mut tried = HashMap::new();
        let t0 = Instant::now();
        let up = HashMap::from([("vault.example:443".to_owned(), true)]);
        let other = HashMap::from([("argo.example:443".to_owned(), true)]);
        // Tried with nothing known of the network (say SASE was still off): asked again, not checked again yet.
        assert_eq!(due(vec![one()], &mut tried, t0, &HashMap::new()).len(), 1);
        assert!(due(vec![one()], &mut tried, t0, &HashMap::new()).is_empty());
        assert!(due(vec![one()], &mut tried, t0, &other).is_empty());
        // The network check sees it answer: once more at once, then not again in the interval.
        assert_eq!(due(vec![one()], &mut tried, t0, &up).len(), 1);
        assert!(due(vec![one()], &mut tried, t0, &up).is_empty());
    }

    #[test]
    fn the_window_is_30_seconds_and_a_refused_try_does_not_extend_it() {
        let mut tried = HashMap::new();
        let t0 = Instant::now();
        let none = HashMap::new();
        assert_eq!(due(vec![one()], &mut tried, t0, &none).len(), 1);
        assert!(due(vec![one()], &mut tried, t0 + Duration::from_secs(29), &none).is_empty());
        assert_eq!(due(vec![one()], &mut tried, t0 + EVERY, &none).len(), 1);
        // Another address of the same place is its own.
        let argo = Stale { kind: Endpoint::ArgoCd, url: "https://argo.example".into(), ..one() };
        assert_eq!(due(vec![argo], &mut tried, t0 + EVERY, &none).len(), 1);
    }

    #[test]
    fn only_a_fresh_round_of_the_network_check_counts() {
        let check = |target: &str, ok: Option<bool>| Check {
            module: "vault",
            site: Some("AP".into()),
            env: Some("QAT".into()),
            extra: None,
            target: target.into(),
            state: Phase::Checking,
            ok,
            latency_ms: None,
            reason: None,
            fails: 0,
            down_since: None,
            checked_at: None,
            opened_anyway: false,
        };
        let status = Status {
            last_round_at: Some(1_000_000),
            round_every_seconds: 5,
            fails_to_down: 3,
            up: 0,
            total: 3,
            checks: vec![check("vault.example:443", Some(false)), check("argo.example:443", Some(true)), check("new.example:443", None)],
            timeline: Vec::new(),
        };
        assert_eq!(
            seen(&status, 1_000_000 + 20_000),
            HashMap::from([("vault.example:443".to_owned(), false), ("argo.example:443".to_owned(), true)])
        );
        assert_eq!(answers(&one(), &seen(&status, 1_000_000 + 20_000)), Some(false));
        // An old round (the check stopped, the Mac slept) decides nothing: the address is tried as before.
        assert!(seen(&status, 1_000_000 + 20_001).is_empty());
        assert!(seen(&Status { last_round_at: None, ..status }, 0).is_empty());
    }
}
