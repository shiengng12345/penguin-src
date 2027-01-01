use std::time::{Duration, Instant, SystemTime};

use super::machine::{Machine, Phase, FAILS_TO_BLOCK, START_GRACE, WAKE_GRACE};
use super::probe::{self, AddrResult, Reason, TargetResult};
use super::{Check, Config, Planned, Status};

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
    assert_eq!(run(&mut m, t0, &[true]), vec![Phase::Up]);
}

#[test]
fn startup_grace_then_blocks_after_three_failures() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    // Rounds at 0, 5 s are inside the 10 s grace; the third at 10 s marks it down.
    assert_eq!(run(&mut m, t0, &[false, false, false]), vec![Phase::Checking, Phase::Checking, Phase::Down]);
    assert_eq!(m.down_since, Some(t0 + START_GRACE));
}

#[test]
fn slow_to_block_quick_to_open() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let later = t0 + Duration::from_secs(60);
    // Two failures keep it up (debounce); the third (about 15 s) marks it down.
    assert_eq!(run(&mut m, later, &[false, false]), vec![Phase::Up, Phase::Up]);
    assert_eq!(run(&mut m, later + S * 2, &[false]), vec![Phase::Down]);
    assert_eq!(m.failures, FAILS_TO_BLOCK);
    // One success marks it up at once.
    assert_eq!(run(&mut m, later + S * 3, &[true]), vec![Phase::Up]);
    assert_eq!(m.failures, 0);
    assert_eq!(m.down_since, None);
    assert_eq!(run(&mut m, later + S * 4, &[false, true, false, false]), vec![Phase::Up; 4]);
}

#[test]
fn wake_gives_eight_seconds_grace() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let woke = t0 + Duration::from_secs(3600);
    m.on_wake(woke);
    assert_eq!(m.phase, Phase::Checking);
    // Failures inside the grace stay "checking"; the third, past it, marks it down.
    m.on_round(woke, false);
    m.on_round(woke + Duration::from_secs(4), false);
    assert_eq!(m.phase, Phase::Checking);
    m.on_round(woke + WAKE_GRACE, false);
    assert_eq!(m.phase, Phase::Down);
}

#[test]
fn quick_rechecks_between_rounds_count_once() {
    let t0 = Instant::now();
    let mut m = Machine::new(t0);
    run(&mut m, t0, &[true]);
    let later = t0 + Duration::from_secs(60);
    // A round and two rechecks within 2 s: one failure, still up.
    for ms in [0, 800, 1900] {
        m.on_round(later + Duration::from_millis(ms), false);
    }
    assert_eq!((m.phase, m.failures), (Phase::Up, 1));
    // The next 5 s rounds count: down after about 15 s, as documented.
    assert_eq!(run(&mut m, later + S, &[false, false]), vec![Phase::Up, Phase::Down]);
    // A success forgets the last failure: the next failure counts at once.
    m.on_round(later + S * 3, true);
    m.on_round(later + S * 3 + Duration::from_millis(500), false);
    assert_eq!(m.failures, 1);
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
fn config_ignores_legacy_ranges() {
    let cfg: Config = serde_json::from_str(r#"{"ranges":["10.0.0.0/8"],"extraTargets":["a.b"]}"#).unwrap();
    assert_eq!(cfg.extra_targets, vec!["a.b".to_string()]);
    assert_eq!(cfg.validate().unwrap(), vec![("a.b".to_string(), 80)]);
    let written = serde_json::to_value(&cfg).unwrap();
    assert!(written.get("ranges").is_none(), "{written}");
    assert_eq!(written, serde_json::json!({ "extraTargets": ["a.b"] }));
    // Ranges are not validated any more, whatever they say.
    let odd: Config = serde_json::from_str(r#"{"ranges":["nope"],"extraTargets":[]}"#).unwrap();
    assert!(odd.validate().is_ok());
    assert!(serde_json::from_str::<Config>(r#"{"bogus":1}"#).is_err(), "unknown fields are still refused");
    assert!(Config { extra_targets: vec!["a.b".into(); 33], ..Default::default() }.validate().is_err());
    assert!(Config { extra_targets: vec!["ftp://x".into()], ..Default::default() }.validate().is_err());
    assert_eq!(Config::default(), Config { extra_targets: vec![], legacy_ranges: vec![] }, "nothing preset");
}

/// The only network a test touches: a 127.0.0.1 listener, and port 1 on it (nothing listens).
#[tokio::test]
async fn probe_counts_any_route() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let _ = listener.accept().await;
        }
    });
    let up = probe::round(&[("127.0.0.1".to_string(), port)]).await;
    assert!(up[0].ok, "{up:?}");
    assert!(up[0].latency_ms.is_some());
    assert_eq!(up[0].reason, None);
    assert_eq!(up[0].target, format!("127.0.0.1:{port}"));
    let closed = probe::round(&[("127.0.0.1".to_string(), 1)]).await;
    assert!(!closed[0].ok);
    assert_eq!(closed[0].reason, Some(Reason::Refused));
    assert_eq!(closed[0].latency_ms, None);
}

fn addr(tcp: &str) -> AddrResult {
    AddrResult { addr: "10.0.0.1:80".into(), tcp: tcp.into(), ms: 3 }
}

#[test]
fn reasons_are_classified() {
    let ok = Ok(vec!["10.0.0.1".to_string()]);
    assert_eq!(probe::reason_of(&Err("DNS failed: x".into()), &[]), Some(Reason::Dns { detail: "DNS failed: x".into() }));
    assert_eq!(probe::reason_of(&ok, &[]), Some(Reason::Dns { detail: "no address".into() }));
    assert_eq!(probe::reason_of(&ok, &[addr("timeout"), addr("timeout")]), Some(Reason::Timeout { seconds: 2.5 }));
    assert_eq!(probe::reason_of(&ok, &[addr("timeout"), addr("refused")]), Some(Reason::Refused));
    assert_eq!(probe::reason_of(&ok, &[addr("timeout"), addr("No route to host")]), Some(Reason::Error { detail: "No route to host".into() }));
    assert_eq!(probe::reason_of(&ok, &[addr("refused"), addr("connected")]), None);
    assert_eq!(Reason::Timeout { seconds: 2.5 }.zh(), "等了 2.5 秒没有回应");
    assert_eq!(Reason::Timeout { seconds: 3.0 }.zh(), "等了 3 秒没有回应");
    assert_eq!(Reason::Timeout { seconds: 2.5 }.en(), "no answer within 2.5 s");
    assert_eq!(Reason::Dns { detail: "x".into() }.zh(), "找不到这个地址（DNS 没有结果）");
    assert_eq!(Reason::Refused.zh(), "对方拒绝了连接");
    assert_eq!(Reason::Error { detail: "boom".into() }.zh(), "连接出错：boom");
    let json = serde_json::to_value(Reason::Timeout { seconds: 2.5 }).unwrap();
    assert_eq!(json, serde_json::json!({ "kind": "timeout", "seconds": 2.5 }));
    assert_eq!(serde_json::to_value(Reason::Refused).unwrap(), serde_json::json!({ "kind": "refused" }));
}

fn planned(module: &'static str, site: Option<&str>, env: Option<&str>, url: &str) -> Planned {
    Planned { module, site: site.map(Into::into), env: env.map(Into::into), url: url.into() }
}

#[test]
fn plan_labels_rows_and_probes_each_address_once() {
    let provided = vec![
        planned("vault", Some("CP"), Some("UAT"), "http://vault.example.test:8200"),
        planned("argocd", Some("CP"), Some("UAT"), "https://argo.example.test"),
        planned("vault", Some("CP"), Some("QAT"), "http://vault.example.test:8200/ui"),
        planned("argocd", Some("CP"), Some("QAT"), "https://argo.example.test/applications"),
        planned("jenkins", None, None, "http://jenkins.example.test"),
        planned("grafana", None, None, "not a url at all ://"),
    ];
    let config = Config { extra_targets: vec!["x.y".into()], ..Default::default() };
    let (rows, probes) = super::plan_from(provided, &config);
    let shape: Vec<(&str, Option<&str>, Option<&str>, &str)> = rows.iter().map(|r| (r.module, r.site.as_deref(), r.env.as_deref(), r.target.as_str())).collect();
    assert_eq!(
        shape,
        vec![
            ("vault", Some("CP"), Some("UAT"), "vault.example.test:8200"),
            ("argocd", Some("CP"), Some("UAT"), "argo.example.test:443"),
            ("vault", Some("CP"), Some("QAT"), "vault.example.test:8200"),
            ("argocd", Some("CP"), Some("QAT"), "argo.example.test:443"),
            ("jenkins", None, None, "jenkins.example.test:80"),
            ("extra", None, None, "x.y:80"),
        ]
    );
    assert_eq!(rows[5].extra.as_deref(), Some("x.y"));
    assert!(rows[..5].iter().all(|r| r.extra.is_none()));
    assert_eq!(
        probes,
        vec![("vault.example.test".into(), 8200), ("argo.example.test".into(), 443), ("jenkins.example.test".into(), 80), ("x.y".into(), 80)]
    );
    // At most 48 distinct addresses; rows of a cut address are dropped.
    let many: Vec<Planned> = (0..60).map(|i| planned("vault", Some("S"), Some(&format!("E{i}")), &format!("h{i}.example.test"))).collect();
    let (rows, probes) = super::plan_from(many, &Config::default());
    assert_eq!(probes.len(), 48);
    assert_eq!(rows.len(), 48);
}

fn result(target: &str, ok: bool) -> TargetResult {
    TargetResult {
        target: target.into(),
        dns: Ok(vec!["10.0.0.1".into()]),
        addrs: vec![addr(if ok { "connected" } else { "timeout" })],
        ok,
        latency_ms: ok.then_some(3),
        reason: (!ok).then_some(Reason::Timeout { seconds: 2.5 }),
    }
}

#[test]
fn each_target_goes_down_on_its_own() {
    let mut state = super::State::default();
    let rows = super::plan_from(vec![planned("jenkins", None, None, "a.test"), planned("grafana", None, None, "b.test")], &Config::default()).0;
    let t0 = Instant::now();
    let mut status = None;
    for i in 0..3u32 {
        let results = vec![result("a.test:80", false), result("b.test:80", true)];
        status = Some(super::land(&mut state, rows.clone(), results, t0 + S * i, SystemTime::now()));
    }
    let status = status.unwrap();
    assert_eq!((status.up, status.total), (1, 2));
    assert_eq!(status.checks[0].state, Phase::Down);
    assert_eq!(status.checks[0].fails, 3);
    assert!(status.checks[0].down_since.is_some());
    assert_eq!(status.checks[0].ok, Some(false));
    assert_eq!(status.checks[0].reason, Some(Reason::Timeout { seconds: 2.5 }));
    assert_eq!(status.checks[1].state, Phase::Up);
    assert_eq!(status.checks[1].down_since, None);
    assert_eq!(status.checks[1].latency_ms, Some(3));
    let last = status.timeline.last().unwrap();
    assert_eq!((last.up, last.total, last.ok), (1, 2, false));
    assert_eq!(status.timeline.len(), 3);
    assert!(status.last_round_at.is_some());
    // An address no longer configured is forgotten; a new one starts checking.
    let rows = super::plan_from(vec![planned("grafana", None, None, "c.test")], &Config::default()).0;
    let status = super::land(&mut state, rows, vec![result("c.test:80", false)], t0 + S * 3, SystemTime::now());
    assert_eq!(status.checks.len(), 1);
    assert_eq!(status.checks[0].state, Phase::Checking);
    assert_eq!(state.targets.len(), 1);
    // The JSON the window reads.
    let json = serde_json::to_value(&status).unwrap();
    assert_eq!(json["checks"][0]["state"], "checking");
    assert_eq!(json["checks"][0]["reason"]["kind"], "timeout");
    assert!(json["checks"][0]["downSince"].is_null());
    assert_eq!(json["failsToDown"], 3);
    assert_eq!(json["roundEverySeconds"], 5);
}

/// 仍然打开 lets the AI through for that row and that outage only: a new outage, or coming back up, ends it.
#[test]
fn open_anyway_lets_this_outage_through() {
    let mut state = super::State::default();
    let rows = super::plan_from(
        vec![planned("vault", Some("CP"), Some("QAT"), "qat.test"), planned("vault", Some("CP"), Some("UAT"), "uat.test"), planned("jenkins", None, None, "qat.test")],
        &Config::default(),
    )
    .0;
    let t0 = Instant::now();
    let round = |state: &mut super::State, i: u32, ok: bool| {
        super::land(state, rows.clone(), vec![result("qat.test:80", ok), result("uat.test:80", ok)], t0 + S * i, SystemTime::now())
    };
    let mut status = round(&mut state, 0, false);
    for i in 1..3 {
        status = round(&mut state, i, false);
    }
    let now = status.last_round_at.unwrap();
    let refused = |status: &Status, site, env| super::refusal_in(status, now, "vault", site, env).is_some();
    assert!(refused(&status, Some("CP"), Some("QAT")));
    let since = status.checks[0].down_since.unwrap();
    // A stale or wrong outage, or a row that does not exist, changes nothing.
    assert!(!super::open_anyway(&mut state, "vault", Some("CP".into()), Some("QAT".into()), since - 60_000));
    assert!(!super::open_anyway(&mut state, "vault", Some("AP".into()), Some("QAT".into()), since));
    assert!(super::open_anyway(&mut state, "vault", Some("CP".into()), Some("QAT".into()), since));
    let status = round(&mut state, 3, false);
    assert!(status.checks[0].opened_anyway);
    assert!(!refused(&status, Some("CP"), Some("QAT")), "opened anyway: let through");
    assert!(!refused(&status, Some("CP"), None), "one CP row opened anyway: CP is not all refused");
    assert!(refused(&status, Some("CP"), Some("UAT")), "another env is still refused");
    assert!(!status.checks[2].opened_anyway, "Jenkins on the same address is its own row");
    assert!(super::refusal_in(&status, now, "jenkins", None, None).is_some());
    assert_eq!(super::tool_view(&status, false)["checks"][0]["openedAnyway"], true);
    assert_eq!(serde_json::to_value(&status).unwrap()["checks"][0]["openedAnyway"], true);
    // It came back up: the bypass is dropped; the next outage is refused again.
    let status = round(&mut state, 4, true);
    assert!(!status.checks[0].opened_anyway);
    assert!(state.opened.is_empty());
    let mut status = round(&mut state, 5, false);
    for i in 6..8 {
        status = round(&mut state, i, false);
    }
    assert_eq!(status.checks[0].state, Phase::Down);
    assert!(!status.checks[0].opened_anyway);
    assert!(super::refusal_in(&status, status.last_round_at.unwrap(), "vault", Some("CP"), Some("QAT")).is_some());
    // A new outage (a new down_since, here after a wake) ends an old bypass by itself too.
    assert!(super::open_anyway(&mut state, "vault", Some("CP".into()), Some("QAT".into()), status.checks[0].down_since.unwrap()));
    let woke = t0 + S * 8;
    for t in state.targets.values_mut() {
        t.machine.on_wake(woke);
    }
    let status = round(&mut state, 8, false);
    assert!(!status.checks[0].opened_anyway);
    assert!(state.opened.is_empty());
}

fn check(module: &'static str, site: Option<&str>, env: Option<&str>, state: Phase) -> Check {
    Check {
        module,
        site: site.map(Into::into),
        env: env.map(Into::into),
        extra: None,
        target: format!("{module}.example.test:80"),
        state,
        ok: Some(state == Phase::Up),
        latency_ms: None,
        reason: (state == Phase::Down).then_some(Reason::Timeout { seconds: 2.5 }),
        fails: if state == Phase::Down { 3 } else { 0 },
        down_since: (state == Phase::Down).then_some(1),
        checked_at: Some(1),
        opened_anyway: false,
    }
}

pub(crate) fn status_with(checks: Vec<Check>, last_round_at: Option<i64>) -> Status {
    Status {
        last_round_at,
        round_every_seconds: 5,
        fails_to_down: FAILS_TO_BLOCK,
        up: checks.iter().filter(|c| c.state == Phase::Up).count() as u32,
        total: checks.len() as u32,
        checks,
        timeline: Vec::new(),
    }
}

#[test]
fn refusal_only_for_a_fresh_down_target() {
    let now = 1_000_000;
    let status = status_with(
        vec![
            check("vault", Some("CP"), Some("QAT"), Phase::Down),
            check("vault", Some("CP"), Some("UAT"), Phase::Up),
            check("argocd", Some("CP"), Some("QAT"), Phase::Checking),
            check("jenkins", None, None, Phase::Down),
        ],
        Some(now - 1000),
    );
    let refuse = |module, site, env| super::refusal_in(&status, now, module, site, env);
    let error = refuse("vault", Some("CP"), Some("QAT")).expect("CP/QAT Vault is down");
    assert_eq!(error.code, "NETWORK_DOWN");
    assert!(error.retryable);
    assert!(error.message_zh.contains("Vault（CP · QAT）现在连不上：等了 2.5 秒没有回应"), "{}", error.message_zh);
    assert!(error.message_zh.contains("network_status"), "{}", error.message_zh);
    assert!(error.message_en.starts_with("Vault (CP · QAT) cannot be reached right now: no answer within 2.5 s."), "{}", error.message_en);
    assert!(refuse("vault", Some("CP"), Some("UAT")).is_none(), "UAT is up");
    assert!(refuse("vault", Some("cp"), Some("qat")).is_some(), "case-insensitive");
    assert!(refuse("vault", None, None).is_none(), "not every Vault is down");
    assert!(refuse("vault", Some("CP"), None).is_none(), "CP/UAT still answers");
    let jenkins = refuse("jenkins", Some("AP"), Some("PROD")).expect("the one Jenkins is down");
    assert!(jenkins.message_zh.starts_with("Jenkins 现在连不上："), "{}", jenkins.message_zh);
    assert!(jenkins.message_en.starts_with("Jenkins cannot be reached right now: "), "{}", jenkins.message_en);
    assert!(refuse("jenkins", None, None).is_some());
    assert!(refuse("sls", Some("CP"), Some("QAT")).is_none());
    assert!(refuse("settings", None, None).is_none());
    assert!(refuse("argocd", Some("CP"), Some("QAT")).is_none(), "checking is allowed");
    assert!(refuse("grafana", None, None).is_none(), "no Grafana address: allowed (the handler says NO_ADDRESS)");
    assert!(refuse("vault", Some("AP"), Some("QAT")).is_none(), "no row for that place");
    // Stale or missing rounds never refuse.
    assert!(super::refusal_in(&status, now + 21_000, "jenkins", None, None).is_none());
    assert!(super::refusal_in(&status, now + 18_000, "jenkins", None, None).is_some());
    let never = status_with(status.checks.clone(), None);
    assert!(super::refusal_in(&never, now, "jenkins", None, None).is_none());
    // No reason recorded: "no answer".
    let mut quiet = check("grafana", None, None, Phase::Down);
    quiet.reason = None;
    let error = super::down_error(&quiet);
    assert!(error.message_zh.starts_with("Grafana 现在连不上：没有回应。"), "{}", error.message_zh);
    assert!(error.message_en.starts_with("Grafana cannot be reached right now: no answer."), "{}", error.message_en);
}

#[test]
fn the_tool_view_says_what_is_down_and_why() {
    let status = status_with(vec![check("vault", Some("CP"), Some("QAT"), Phase::Down), check("jenkins", None, None, Phase::Up)], Some(5));
    let view = super::tool_view(&status, true);
    assert_eq!(view["summary"], "1/2 连得上");
    assert_eq!(view["rechecked"], true);
    assert_eq!(view["checks"][0]["label"], "Vault");
    assert_eq!(view["checks"][0]["state"], "down");
    assert_eq!(view["checks"][0]["reason"], "等了 2.5 秒没有回应");
    assert_eq!(view["checks"][0]["reasonEn"], "no answer within 2.5 s");
    assert!(view["checks"][1]["reason"].is_null());
    assert!(view["checks"][1]["site"].is_null());
    assert!(view["notChecked"].as_str().unwrap().contains("SLS"));
}

#[test]
fn the_platform_row_is_named_in_both_languages_and_refuses_what_goes_through_it() {
    let status = status_with(vec![check("platform", None, None, Phase::Down)], Some(super::ms(SystemTime::now())));
    assert_eq!(super::tool_view(&status, false)["checks"][0]["label"], "平台");
    let error = super::down_error(&status.checks[0]);
    assert!(error.message_zh.starts_with("平台 现在连不上"), "{}", error.message_zh);
    assert!(error.message_en.starts_with("Platform cannot be reached right now"), "{}", error.message_en);
    // The one row is every place's (`refusal_at` asks it for a place that goes through the platform); up, or opened
    // anyway by the owner, it refuses nothing.
    let now = super::ms(SystemTime::now());
    assert_eq!(super::refusal_in(&status, now, "platform", Some("CP"), Some("QAT")).map(|e| e.code), Some("NETWORK_DOWN".to_owned()));
    let up = status_with(vec![check("platform", None, None, Phase::Up)], Some(now));
    assert!(super::refusal_in(&up, now, "platform", Some("CP"), Some("QAT")).is_none());
    let mut opened = status;
    opened.checks[0].opened_anyway = true;
    assert!(super::refusal_in(&opened, now, "platform", Some("CP"), Some("QAT")).is_none());
}

/// The app gate no longer looks at the network: every address down, the app still opens.
#[tokio::test]
async fn the_app_gate_is_sign_in_and_terms_only() {
    super::force_status_for_tests(Some(status_with(
        vec![check("vault", Some("CP"), Some("QAT"), Phase::Down), check("jenkins", None, None, Phase::Down)],
        Some(super::ms(SystemTime::now())),
    )));
    assert!(super::refusal(None, "jenkins", None, None).is_some());
    super::force_status_for_tests(Some(status_with(vec![check("grafana", None, None, Phase::Down)], Some(super::ms(SystemTime::now())))));
    assert!(super::refusal(Some("grafana_alerts"), "grafana", None, None).is_some());
    assert!(super::is_open());
    assert_eq!(super::ensure_open().await, Ok(()));
    super::force_status_for_tests(None);
}
