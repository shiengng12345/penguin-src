use std::net::{IpAddr, Ipv4Addr};
use std::time::{Duration, Instant};

use super::machine::{Machine, Phase, FAILS_TO_BLOCK, OVERRIDE_AFTER, OVERRIDE_FOR, START_GRACE, WAKE_GRACE};
use super::probe::{self, Cidr};
use super::Config;

const S: Duration = Duration::from_secs(5);

/// Drives the machine with a list of probe results, one round every 5 s.
fn run(m: &mut Machine, start: Instant, rounds: &[bool]) -> Vec<Phase> {
    rounds
        .iter()
        .enumerate()
        .map(|(i, ok)| {
            m.on_round(start + S * i as u32, *ok);
            m.phase
        })
        .collect()
}

#[test]
fn starts_checking_and_opens_on_first_success() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    assert_eq!(m.phase, Phase::Checking);
    assert!(!m.is_open(t0));
    assert_eq!(run(&mut m, t0, &[true]), vec![Phase::Open]);
    assert!(m.is_open(t0));
}

#[test]
fn startup_grace_then_blocks_after_three_failures() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    // Rounds at 0, 5 s are inside the 10 s grace; the third at 10 s blocks.
    assert_eq!(run(&mut m, t0, &[false, false, false]), vec![Phase::Checking, Phase::Checking, Phase::Blocked]);
    assert_eq!(m.blocked_since, Some(t0 + START_GRACE));
}

#[test]
fn slow_to_block_quick_to_open() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let later = t0 + Duration::from_secs(60);
    // Two failures keep it open (debounce); the third (about 15 s) blocks.
    assert_eq!(run(&mut m, later, &[false, false]), vec![Phase::Open, Phase::Open]);
    assert!(m.is_open(later));
    assert_eq!(run(&mut m, later + S * 2, &[false]), vec![Phase::Blocked]);
    assert_eq!(m.failures, FAILS_TO_BLOCK);
    // One success opens at once.
    assert_eq!(run(&mut m, later + S * 3, &[true]), vec![Phase::Open]);
    assert_eq!(m.failures, 0);
    assert_eq!(run(&mut m, later + S * 4, &[false, true, false, false]), vec![Phase::Open; 4]);
}

#[test]
fn wake_gives_eight_seconds_grace() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let woke = t0 + Duration::from_secs(3600);
    m.on_wake(woke);
    assert_eq!(m.phase, Phase::Checking);
    assert!(!m.is_open(woke));
    // Three failures inside the grace stay "checking"; past it they block.
    m.on_round(woke, false);
    m.on_round(woke + Duration::from_secs(3), false);
    m.on_round(woke + Duration::from_secs(6), false);
    assert_eq!(m.phase, Phase::Checking);
    m.on_round(woke + WAKE_GRACE, false);
    assert_eq!(m.phase, Phase::Blocked);
}

#[test]
fn override_after_eight_seconds_for_four_hours() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    assert!(m.try_override(t0).is_err(), "not blocked");
    run(&mut m, t0, &[false, false, false]);
    let blocked = m.blocked_since.unwrap();
    assert!(m.try_override(blocked + Duration::from_secs(7)).is_err());
    let until = m.try_override(blocked + OVERRIDE_AFTER).unwrap();
    assert_eq!(until, blocked + OVERRIDE_AFTER + OVERRIDE_FOR);
    assert_eq!(m.phase, Phase::Blocked);
    assert!(m.is_open(blocked + OVERRIDE_AFTER + Duration::from_secs(3600)));
    assert!(!m.is_open(until));
    // Later failures do not reset the override; a success clears it.
    m.on_round(blocked + Duration::from_secs(30), false);
    assert!(m.is_open(blocked + Duration::from_secs(31)));
    m.on_round(blocked + Duration::from_secs(35), true);
    assert_eq!(m.override_until, None);
}

#[test]
fn cidr_ranges() {
    let r = Cidr::parse("197.18.0.0/15").unwrap();
    assert!(r.contains(IpAddr::V4(Ipv4Addr::new(197, 18, 0, 1))));
    assert!(r.contains(IpAddr::V4(Ipv4Addr::new(197, 19, 255, 254))));
    assert!(!r.contains(IpAddr::V4(Ipv4Addr::new(197, 20, 0, 1))));
    assert!(!r.contains(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))));
    assert!(r.contains("::ffff:197.18.3.4".parse().unwrap()), "v4-mapped v6");
    assert!(!r.contains("2001:db8::1".parse().unwrap()));
    let v6 = Cidr::parse("fd00::/8").unwrap();
    assert!(v6.contains("fd12::1".parse().unwrap()));
    for bad in ["197.18.0.0", "197.18.0.0/33", "x/8", "1.2.3.4/0", ""] {
        assert!(Cidr::parse(bad).is_err(), "{bad}");
    }
}

#[test]
fn targets_parse_hosts_and_urls() {
    assert_eq!(probe::parse_target("jenkins.example.test").unwrap(), ("jenkins.example.test".into(), 80));
    assert_eq!(probe::parse_target("http://vault-uat.example.test/ui").unwrap(), ("vault-uat.example.test".into(), 80));
    assert_eq!(probe::parse_target("https://a.b:8443").unwrap(), ("a.b".into(), 8443));
    assert_eq!(probe::parse_target("a.b:8080").unwrap(), ("a.b".into(), 8080));
    for bad in ["", "ftp://a.b", "http://", " "] {
        assert!(probe::parse_target(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn config_is_validated() {
    assert!(Config::default().validate().is_ok());
    assert!(Config { ranges: vec![], extra_targets: vec![] }.validate().is_ok(), "no range: not set up, not invalid");
    assert!(Config { ranges: vec!["10.0.0.0/8".into(); 17], extra_targets: vec![] }.validate().is_err());
    assert!(Config { ranges: vec!["nope".into()], extra_targets: vec![] }.validate().is_err());
    assert!(Config { ranges: vec!["10.0.0.0/8".into()], extra_targets: vec!["ftp://x".into()] }.validate().is_err());
    let (_, targets) = super::plan(&Config { ranges: vec!["10.0.0.0/8".into()], extra_targets: vec!["jenkins.example.test".into(), "jenkins.example.test:80".into(), "x.y".into()] });
    assert_eq!(targets.iter().filter(|(h, _)| h == "jenkins.example.test").count(), 1, "deduplicated");
    assert!(targets.contains(&("x.y".into(), 80)));
}

/// Review F1: a configured target outside the SASE ranges (a local dev Vault on
/// 127.0.0.1, a public host) connects with SASE off, so it must not open the gate.
#[tokio::test]
async fn probe_counts_only_in_range_addresses() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { loop { let _ = listener.accept().await; } });
    let target = vec![("127.0.0.1".to_string(), port)];
    // 127.0.0.1 is outside 197.18.0.0/15: it connects but does not count.
    let outside = probe::round(&target, &[Cidr::parse("197.18.0.0/15").unwrap()]).await;
    assert!(!outside[0].ok, "{outside:?}");
    assert_eq!(outside[0].addrs[0].tcp, "connected");
    assert!(!outside[0].addrs[0].in_range);
    // Inside a configured range it counts.
    let inside = probe::round(&target, &[Cidr::parse("127.0.0.0/8").unwrap()]).await;
    assert!(inside[0].ok, "{inside:?}");
    assert!(inside[0].addrs[0].in_range);
    // Nothing listening: refused, not ok.
    let closed = probe::round(&[("127.0.0.1".to_string(), 1)], &[Cidr::parse("127.0.0.0/8").unwrap()]).await;
    assert!(!closed[0].ok);
    assert_eq!(closed[0].addrs[0].tcp, "refused");
    // One target connecting is enough for the round, even when the others fail.
    let in_range = [Cidr::parse("127.0.0.0/8").unwrap()];
    let mixed = probe::round(&[("127.0.0.1".to_string(), 1), ("127.0.0.1".to_string(), port)], &in_range).await;
    assert!(mixed.iter().any(|r| r.ok));
    // No range: nothing counts, however well it connects.
    let none = probe::round(&target, &[]).await;
    assert!(!none[0].ok && none[0].addrs[0].tcp == "connected", "{none:?}");
}

/// SASE off (owner's test 2026-11-23): every internal name fails DNS, so the round fails and the gate blocks.
#[tokio::test]
async fn all_dns_failures_fail_the_round_and_block() {
    let targets: Vec<(String, u16)> = ["a.invalid", "b.invalid", "c.invalid"].iter().map(|h| (h.to_string(), 80)).collect();
    let results = probe::round(&targets, &[Cidr::parse("197.18.0.0/15").unwrap()]).await;
    assert!(results.iter().all(|r| r.dns.is_err() && r.addrs.is_empty() && !r.ok), "{results:?}");
    let ok = results.iter().any(|r| r.ok);
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let later = t0 + Duration::from_secs(60);
    assert_eq!(run(&mut m, later, &[ok, ok, ok]), vec![Phase::Open, Phase::Open, Phase::Blocked]);
}

/// Nothing preset: a new user starts with no range and no target of anyone else's network, and a gate with no
/// range is not set up, so it checks nothing and stays open; one Penguin cannot verify (no range, still set up)
/// lets nothing through.
#[tokio::test]
async fn nothing_is_preset_and_a_gate_not_set_up_stays_open() {
    assert_eq!(Config::default(), Config { ranges: vec![], extra_targets: vec![] });
    let (ranges, _) = super::plan(&Config::default());
    assert!(ranges.is_empty());
    assert!(!super::is_set_up(&Config::default()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { loop { let _ = listener.accept().await; } });
    let reachable = Config { ranges: vec![], extra_targets: vec![format!("127.0.0.1:{port}")] };
    let (_, results, ok) = super::decide(&reachable, false).await;
    assert!(ok && results.is_empty(), "not set up: open, nothing probed");
    let (_, results, ok) = super::decide(&reachable, true).await;
    assert!(!ok && results.iter().any(|r| r.addrs.iter().any(|a| a.tcp == "connected")), "set up without a range: closed {results:?}");
    let inside = Config { ranges: vec!["127.0.0.0/8".into()], extra_targets: reachable.extra_targets.clone() };
    assert!(super::is_set_up(&inside));
    assert!(super::decide(&inside, true).await.2);
}

#[cfg(unix)]
#[test]
fn state_file_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("pgate-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
    let status = super::status();
    let ranges = vec![Cidr::parse("197.18.0.0/15").unwrap()];
    super::write_state_file(&dir, &status, true, &ranges, &[("a.b".into(), 80)]).unwrap();
    let path = dir.join("gate-state.json");
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(v["version"], 1);
    assert_eq!(v["setUp"], true);
    assert_eq!(v["ranges"], serde_json::json!(["197.18.0.0/15"]));
    assert_eq!(v["targets"], serde_json::json!(["a.b:80"]));
    assert!(v["updatedAt"].as_i64().unwrap() > 0);
    let _ = std::fs::remove_dir_all(&dir);
}

// --- a call while the gate is still checking (start, wake) waits for its decision ---------------------------

const CHILD: &str = "PENGUIN_SASE_GATE_TEST_CHILD";

/// Runs `body` alone in a child process of this test binary: it moves the process-wide gate, which other tests
/// (and the forced switch they flip) must not see.
fn alone(name: &str, body: impl FnOnce()) {
    if std::env::var_os(CHILD).is_some() {
        return body();
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("sase_gate::tests::{name}"), "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && stdout.contains("1 passed"), "{name} failed:\n{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
}

/// A round's result landing in the gate, as `run_round` records and publishes it after probing.
fn land(ok: bool, at: Instant) {
    let status = {
        let mut s = super::state().lock().unwrap();
        s.machine.on_round(at, ok);
        super::status_of(&s)
    };
    super::publish(&status, true, &[], &[]);
}

#[test]
fn a_call_while_checking_goes_through_once_a_round_opens() {
    alone("a_call_while_checking_goes_through_once_a_round_opens", || {
        runtime().block_on(async {
            assert_eq!(super::phase(), Phase::Checking, "a fresh gate is checking");
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                land(true, Instant::now());
            });
            let started = Instant::now();
            assert_eq!(super::ensure_open().await, Ok(()), "SASE is connected: the call goes through, nobody has to retry");
            assert!(started.elapsed() < Duration::from_secs(2));
        })
    });
}

#[test]
fn a_call_while_checking_gets_the_blocked_error_once_rounds_block() {
    alone("a_call_while_checking_gets_the_blocked_error_once_rounds_block", || {
        runtime().block_on(async {
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let past_grace = Instant::now() + START_GRACE;
                for _ in 0..FAILS_TO_BLOCK {
                    land(false, past_grace);
                }
            });
            let error = super::ensure_open().await.map_err(|_| crate::ai_bridge::BridgeError::gate_blocked()).unwrap_err();
            assert_eq!(error.code, "SASE_REQUIRED", "{error:?}");
        })
    });
}

#[test]
fn a_call_still_checking_at_the_bound_gets_sase_checking() {
    alone("a_call_still_checking_at_the_bound_gets_sase_checking", || {
        runtime().block_on(async {
            let started = Instant::now();
            let error = super::ensure_open_within(Duration::from_millis(300)).await.map_err(|_| crate::ai_bridge::BridgeError::gate_blocked()).unwrap_err();
            assert!(started.elapsed() >= Duration::from_millis(300), "it waited for a decision first: {:?}", started.elapsed());
            assert_eq!(error.code, "SASE_CHECKING", "{error:?}");
        })
    });
}

#[test]
fn a_waiting_call_asks_the_poller_for_a_round_now() {
    alone("a_waiting_call_asks_the_poller_for_a_round_now", || {
        runtime().block_on(async {
            let mut decided = super::decisions().subscribe();
            tokio::spawn(super::poll());
            decided.changed().await.unwrap();
            // Not set up in tests, so the first round opens; the poller's next round is 5 s away.
            assert!(super::is_open());
            super::state().lock().unwrap().machine.on_wake(Instant::now());
            let started = Instant::now();
            assert_eq!(super::ensure_open().await, Ok(()));
            assert!(started.elapsed() < super::ROUND_EVERY / 2, "a round ran at once, not at the poller's next tick: {:?}", started.elapsed());
        })
    });
}

/// An AI call passes the same wait at the bridge's entry: no instant "checking, retry" either.
#[test]
fn an_ai_call_while_checking_waits_too() {
    alone("an_ai_call_while_checking_waits_too", || {
        let dir = std::env::temp_dir().join(format!("pgate-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        std::fs::create_dir_all(&dir).unwrap();
        crate::ai_bridge::store::use_test_db(Some(dir.join("t.sqlite3")));
        let answer = runtime().block_on(async {
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                land(true, Instant::now());
            });
            crate::ai_bridge::dispatch("test", "ai_permissions_read", serde_json::json!({}), None).await
        });
        let _ = std::fs::remove_dir_all(&dir);
        assert!(answer.is_ok(), "{answer:?}");
    });
}
