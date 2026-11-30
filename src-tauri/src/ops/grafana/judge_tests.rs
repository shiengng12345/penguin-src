//! The owner's CP UAT rounds 5–11 (2026-11-29), each finding as a fixture with the reported numbers: what a panel
//! summary must say (and must never say) once `judge` has read it.
use serde_json::{json, Value};

use super::insight::{panel_summary, Outcome};
use super::judge::{completeness, memory_line};
use super::read::{PanelData, Series, Table};

/// 2026-11-29 h:m:s MYT as epoch ms.
fn at(h: u32, m: u32, s: u32) -> f64 {
    chrono::NaiveDate::from_ymd_opt(2026, 11, 29).unwrap().and_hms_opt(h, m, s).unwrap().and_utc().timestamp_millis() as f64 - 8.0 * 3_600_000.0
}

fn span(from: f64, to: f64) -> (i64, i64) {
    (from as i64, to as i64)
}

fn series(name: &str, ref_id: &str, points: &[(f64, f64)]) -> Series {
    Series { name: name.into(), times: points.iter().map(|p| p.0).collect(), values: points.iter().map(|p| Some(p.1)).collect(), ref_id: ref_id.into() }
}

/// One value every 15 s from `from` to `to`.
fn flat(from: f64, to: f64, v: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let mut t = from;
    while t <= to {
        out.push((t, v));
        t += 15_000.0;
    }
    out
}

fn read(panel: &Value, list: Vec<Series>, window: (i64, i64)) -> Value {
    panel_summary(panel, &Outcome::Data(PanelData { series: list, tables: Vec::<Table>::new(), error: None }), String::new(), window)
}

fn sentence(v: &Value) -> String {
    v["sentence"].as_str().unwrap_or("").to_owned()
}

/// `P#43 Status` of the Kubernetes Pod board: an instant stat, value mappings 0 = Not Ready / 1 = Ready, base red, green at 1.
fn status_panel() -> Value {
    json!({ "id": 43, "type": "stat", "title": "Status", "targets": [{ "refId": "A", "expr": "kube_pod_status_ready{condition=\"true\", pod=\"$pod\"}", "instant": true }],
        "fieldConfig": { "defaults": {
            "mappings": [{ "type": "value", "options": { "0": { "text": "Not Ready", "color": "red" }, "1": { "text": "Ready", "color": "green" } } }],
            "thresholds": { "mode": "absolute", "steps": [{ "color": "red", "value": null }, { "color": "green", "value": 1 }] } } } })
}

fn thresholds(unit: Option<&str>, red: f64) -> Value {
    let mut d = json!({ "thresholds": { "mode": "absolute", "steps": [{ "color": "green", "value": null }, { "color": "red", "value": red }] } });
    if let Some(u) = unit {
        d["unit"] = json!(u);
    }
    d
}

/// Acceptance ④-4: the healthy payment-worker (Ready=1): no `over` on P#43 / 42 / 105 / 108 / 103 (nor Network).
#[test]
fn a_healthy_pod_has_no_false_over_and_ready_says_ready() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let status = read(&status_panel(), vec![series("payment-worker", "A", &[(at(11, 0, 0), 1.0)])], w);
    assert_eq!(status["verdict"], json!("state_ok"), "{status}");
    assert!(sentence(&status).contains("窗口末就绪") && !sentence(&status).contains("over"), "{}", sentence(&status));
    let phase = json!({ "id": 42, "type": "stat", "title": "Phase", "targets": [{ "refId": "A", "expr": "kube_pod_status_phase", "instant": true }],
        "fieldConfig": { "defaults": { "mappings": [{ "type": "value", "options": { "1": { "text": "Running" } } }], "thresholds": { "steps": [{ "color": "red", "value": null }, { "color": "green", "value": 1 }] } } } });
    assert_eq!(read(&phase, vec![series("Running", "A", &[(at(11, 0, 0), 1.0)])], w)["verdict"], json!("state_ok"));
    let mem = |id: i64, unit: &str| json!({ "id": id, "type": "timeseries", "title": "Mem Usage (GB)", "targets": [{ "refId": "A", "expr": "container_memory_working_set_bytes" }], "fieldConfig": { "defaults": thresholds(Some(unit), 0.8) } });
    for (id, unit) in [(105, "bytes"), (108, "decbytes")] {
        let r = read(&mem(id, unit), vec![series("payment-worker", "A", &flat(at(10, 0, 0), at(11, 0, 0), 481_000_000.0))], w);
        assert_eq!((r["verdict"].clone(), r["limit"].clone()), (json!("steady"), Value::Null), "P#{id}: {r}");
    }
    let pods = json!({ "id": 103, "type": "stat", "title": "Pod数量", "targets": [{ "refId": "A", "expr": "count(kube_pod_info)" }], "fieldConfig": { "defaults": thresholds(None, 0.8) } });
    assert_ne!(read(&pods, vec![series("payment-worker", "A", &flat(at(10, 0, 0), at(11, 0, 0), 1.0))], w)["verdict"], json!("over"));
    let net = json!({ "id": 110, "type": "timeseries", "title": "Network Input", "targets": [{ "refId": "A", "expr": "rate(container_network_receive_bytes_total[5m])" }], "fieldConfig": { "defaults": thresholds(Some("binBps"), 80.0) } });
    assert_ne!(read(&net, vec![series("eth0", "A", &flat(at(10, 0, 0), at(11, 0, 0), 2_000.0))], w)["verdict"], json!("over"));
}

/// Acceptance ④-4: the CrashLooping auth-apiserver (Ready=0) is abnormal, never `steady`.
#[test]
fn ready_zero_is_not_ready_never_steady() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let r = read(&status_panel(), vec![series("auth-apiserver", "A", &flat(at(10, 0, 0), at(11, 0, 0), 0.0))], w);
    assert_eq!(r["verdict"], json!("state_bad"), "{r}");
    assert!(sentence(&r).contains("窗口末未就绪") && sentence(&r).contains("Not Ready"), "{}", sentence(&r));
}

/// #7: scheduler not ready at 10:07:30 and 10:07:45, recovered 10:08:00. The window's end is fine; the window was not.
#[test]
fn a_short_outage_inside_the_window_is_said_with_its_recovery() {
    let w = span(at(10, 5, 0), at(10, 11, 0));
    let mut pts = flat(at(10, 5, 0), at(10, 11, 0), 1.0);
    for p in pts.iter_mut().filter(|p| p.0 == at(10, 7, 30) || p.0 == at(10, 7, 45)) {
        p.1 = 0.0;
    }
    let r = read(&status_panel(), vec![series("scheduler", "A", &pts)], w);
    assert_eq!(r["verdict"], json!("state_recovered"), "{r}");
    let s = sentence(&r);
    assert!(s.contains("窗口末就绪") && s.contains("状态变化 2 次") && s.contains("最低值 0") && s.contains("最后恢复 11-29 10:08:00 MYT"), "{s}");
    // One point only (what the panel's own instant query gives): said to show the window's end only.
    let one = read(&status_panel(), vec![series("scheduler", "A", &[(at(10, 11, 0), 1.0)])], w);
    assert!(sentence(&one).contains("仅反映窗口终点"), "{}", sentence(&one));
}

/// #3 + #11: auth-apiserver 992 MiB = 165.3% of request 600 MiB = 48.4% of limit 2 GiB. Request is not a cap.
#[test]
fn memory_names_both_denominators_and_judges_by_the_hard_limit() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let by_request = json!({ "id": 101, "type": "timeseries", "title": "Mem Usage (%)", "targets": [{ "refId": "A", "expr": "sum(container_memory_working_set_bytes) / sum(kube_pod_container_resource_requests{resource=\"memory\"}) * 100" }], "fieldConfig": { "defaults": thresholds(Some("percent"), 80.0) } });
    let by_limit = json!({ "id": 82, "type": "timeseries", "title": "Mem Usage (%)", "targets": [{ "refId": "A", "expr": "sum(container_memory_working_set_bytes) / sum(kube_pod_container_resource_limits{resource=\"memory\"}) * 100" }], "fieldConfig": { "defaults": thresholds(Some("percent"), 80.0) } });
    let req = read(&by_request, vec![series("auth-apiserver", "A", &flat(at(10, 0, 0), at(11, 0, 0), 165.3))], w);
    let lim = read(&by_limit, vec![series("auth-apiserver", "A", &flat(at(10, 0, 0), at(11, 0, 0), 48.4))], w);
    assert_eq!((req["denominator"].clone(), req["limit"].clone()), (json!("request"), Value::Null), "{req}");
    assert_ne!(req["verdict"], json!("over"), "going past the request is not over: {req}");
    assert!(sentence(&req).contains("占申请量") && sentence(&req).contains("超过申请量"), "{}", sentence(&req));
    assert_eq!((lim["denominator"].clone(), lim["verdict"].clone()), (json!("limit"), json!("steady")));
    let line = memory_line(&[req, lim]);
    assert_eq!(line["zh"], json!("内存：占申请量 165.3%（P#101）；占硬上限 48.4%（P#82）；超过申请量；距容器硬上限仍有余量（申请量 request 不是上限，容量风险按硬上限 limit 判断）"));
}

/// #4 + #37 P#44: a Ready pod with 0 new restarts in the last hour and 49 in all: never "49, over its limit of 3".
#[test]
fn restarts_split_new_in_the_last_hour_from_the_total() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let panel = json!({ "id": 44, "type": "stat", "title": "Restart Count", "fieldConfig": { "defaults": thresholds(None, 3.0) }, "targets": [
        { "refId": "A", "expr": "increase(kube_pod_container_status_restarts_total{pod=\"$pod\"}[1h])", "legendFormat": "Last 1 Hour" },
        { "refId": "B", "expr": "kube_pod_container_status_restarts_total{pod=\"$pod\"}", "legendFormat": "Total" }] });
    let r = read(&panel, vec![series("fg-exrestful-apiserver", "A", &flat(at(10, 0, 0), at(11, 0, 0), 0.0)), series("fg-exrestful-apiserver", "B", &flat(at(10, 0, 0), at(11, 0, 0), 49.0))], w);
    assert_ne!(r["verdict"], json!("over"), "{r}");
    assert!(sentence(&r).contains("最近一小时新增 0 次，历史累计 49 次"), "{}", sentence(&r));
    assert_eq!(r["series_total"], json!(2), "two targets, never folded");
    // With the dashboard's Ready panel, the restart line says the pod is ready now.
    let mut both = vec![r, read(&status_panel(), vec![series("p", "A", &[(at(11, 0, 0), 1.0)])], w)];
    super::judge::across(&mut both);
    assert!(sentence(&both[0]).ends_with("历史累计 49 次，当前已就绪。"), "{}", sentence(&both[0]));
}

/// #16: the old pod's samples end 18:25, the window ends 19:30: its "now" is 无数据, its history kept.
#[test]
fn a_stale_last_sample_is_not_now() {
    let w = span(at(17, 30, 0), at(19, 30, 0));
    let panel = json!({ "id": 9, "type": "timeseries", "title": "Memory", "targets": [{ "refId": "A", "expr": "container_memory_working_set_bytes" }], "fieldConfig": { "defaults": { "unit": "bytes" } } });
    let old = series("fpmsinternal-rest-old", "A", &flat(at(17, 45, 0), at(18, 25, 0), 158_000_000.0));
    let r = read(&panel, vec![old.clone()], w);
    assert_eq!((r["latest"].clone(), r["current"].clone(), r["stale"].clone()), (Value::Null, json!("无数据"), json!(true)), "{r}");
    assert!(sentence(&r).contains("最后采样 11-29 18:25:00 MYT") && r["peak"].is_number(), "{}", sentence(&r));
    // With the new pod alive: the panel is current, the old pod's row says 无数据.
    let new = series("fpmsinternal-rest-new", "A", &flat(at(18, 19, 0), at(19, 30, 0), 105_000_000.0));
    let both = read(&panel, vec![old, new], w);
    assert_eq!(both["stale"], Value::Null);
    let row = both["series"].as_array().unwrap().iter().find(|s| s["name"] == json!("fpmsinternal-rest-old")).unwrap();
    assert_eq!((row["current"].clone(), row["stale"].clone(), row["lastSampleMyt"].clone()), (json!("无数据"), json!(true), json!("11-29 18:25:00 MYT")));
}

/// #44: 10:07:36–44 with a 15 s step: only the 10:07:30 point, outside the window.
#[test]
fn a_window_with_no_point_says_zero_points_and_shows_the_one_before_apart() {
    let panel = json!({ "id": 9, "type": "timeseries", "title": "CPU", "targets": [{ "refId": "A", "expr": "cpu" }] });
    let r = read(&panel, vec![series("p", "A", &[(at(10, 7, 30), 0.4)])], span(at(10, 7, 36), at(10, 7, 44)));
    assert_eq!((r["verdict"].clone(), r["pointsInWindow"].clone(), r["latest"].clone()), (json!("nodata"), json!(0), Value::Null), "{r}");
    assert_eq!(r["previousPoint"]["myt"], json!("11-29 10:07:30 MYT"));
    assert!(sentence(&r).starts_with("CPU：窗内 0 个点"), "{}", sentence(&r));
}

/// #12 + #37: 71 series are never one anonymous value: the total, 10 shown, the cut said.
#[test]
fn many_series_are_counted_shown_and_the_cut_said() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let panel = json!({ "id": 5, "type": "timeseries", "title": "CPU", "targets": [{ "refId": "A", "expr": "cpu{pod=~\".*\"}" }] });
    let list: Vec<Series> = (0..71).map(|i| series(&format!("pod-{i}"), "A", &flat(at(10, 0, 0), at(11, 0, 0), f64::from(i)))).collect();
    let r = read(&panel, list, w);
    assert_eq!((r["series_total"].clone(), r["series_shown"].clone(), r["series_truncated"].clone()), (json!(71), json!(10), json!(true)), "{r}");
    assert!(sentence(&r).contains("71 条序列"), "{}", sentence(&r));
}

/// #37 P#72–74: a table panel is a table; CPU and memory each keep their own unit.
#[test]
fn a_table_stays_a_table_and_each_series_keeps_its_unit() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let table = json!({ "id": 72, "type": "table", "title": "Containers", "targets": [{ "refId": "A", "expr": "x" }], "fieldConfig": { "defaults": { "unit": "bytes" } } });
    let t = read(&table, vec![series("c1", "A", &flat(at(10, 0, 0), at(11, 0, 0), 1.07))], w);
    assert!(t["verdict"].is_null() && sentence(&t).contains("表格") && !sentence(&t).contains("1.07 B"), "{t}");
    let both = json!({ "id": 73, "type": "timeseries", "title": "CPU / Memory", "fieldConfig": { "defaults": { "unit": "bytes" }, "overrides": [{ "matcher": { "id": "byFrameRefID", "options": "A" }, "properties": [{ "id": "unit", "value": "short" }] }] },
        "targets": [{ "refId": "A", "expr": "rate(container_cpu_usage_seconds_total[5m])", "legendFormat": "CPU" }, { "refId": "B", "expr": "container_memory_working_set_bytes", "legendFormat": "Mem" }] });
    let r = read(&both, vec![series("cpu", "A", &flat(at(10, 0, 0), at(11, 0, 0), 1.07)), series("mem", "B", &flat(at(10, 0, 0), at(11, 0, 0), 1_070_000_000.0))], w);
    let rows = r["series"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "CPU is not dropped: {r}");
    assert_eq!(rows.iter().find(|s| s["name"] == json!("cpu")).unwrap()["current"], json!("1.07"));
    assert!(sentence(&r).contains("cpu 1.07") && !sentence(&r).contains("1.07 B"), "{}", sentence(&r));
}

/// #26: a panel skipped for the query budget: 部分完成，已读 19/20, the skipped panel named; complete only when all read.
#[test]
fn a_partial_read_says_so_with_the_skipped_panels() {
    let panels: Vec<Value> = (1..=20).map(|i| json!({ "id": i })).collect();
    let mut read: Vec<Value> = (1..=20).map(|_| json!({ "unsupported": null })).collect();
    read[19]["unsupported"] = json!("not read: this call's query budget (50) is spent; name fewer panels with panel_ids");
    let c = completeness(&read, &panels, false);
    assert_eq!((c["complete"].clone(), c["read"].clone(), c["skipped"].clone()), (json!(false), json!(19), json!([20])));
    assert!(c["zh"].as_str().unwrap().starts_with("部分完成，已读 19/20，没读的面板：#20"), "{c}");
    read[19]["unsupported"] = Value::Null;
    assert_eq!(completeness(&read, &panels, false)["zh"], json!("全部读完：20/20 个面板"));
}

/// Review: a mapping with no colour on Grafana's default steps (green base, red 80) puts 0 on green; "Not Ready" is
/// still not ready.
#[test]
fn a_mapping_without_a_colour_is_judged_by_its_text() {
    let panel = json!({ "id": 43, "type": "stat", "title": "Status", "targets": [{ "refId": "A", "expr": "ready" }],
        "fieldConfig": { "defaults": { "mappings": [{ "type": "value", "options": { "0": { "text": "Not Ready" }, "1": { "text": "Ready" } } }], "thresholds": { "mode": "absolute", "steps": [{ "color": "green", "value": null }, { "color": "red", "value": 80 }] } } } });
    let w = span(at(10, 0, 0), at(11, 0, 0));
    assert_eq!(read(&panel, vec![series("p", "A", &flat(at(10, 0, 0), at(11, 0, 0), 0.0))], w)["verdict"], json!("state_bad"));
    assert_eq!(read(&panel, vec![series("p", "A", &flat(at(10, 0, 0), at(11, 0, 0), 1.0))], w)["verdict"], json!("state_ok"));
}

/// Review: a Ready series last seen 20 minutes before the window's end is not "ready now".
#[test]
fn a_ready_series_that_stopped_is_not_the_state_now() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let r = read(&status_panel(), vec![series("old-pod", "A", &flat(at(10, 0, 0), at(10, 40, 0), 1.0))], w);
    assert_eq!(r["verdict"], json!("nodata"), "{r}");
    assert!(sentence(&r).contains("已停止采样") && sentence(&r).contains("old-pod 最后采样 11-29 10:40:00 MYT 时就绪"), "{}", sentence(&r));
    let both = read(&status_panel(), vec![series("old-pod", "A", &flat(at(10, 0, 0), at(10, 40, 0), 0.0)), series("new-pod", "A", &flat(at(10, 30, 0), at(11, 0, 0), 1.0))], w);
    assert_eq!(both["verdict"], json!("state_ok"), "the gone pod's last Not Ready is not now: {both}");
}

/// Review: a pod OOM-killed at 95% before the window's end, its replacement at 40%: "now" is the replacement's.
#[test]
fn a_gone_series_does_not_decide_the_verdict_now() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let panel = json!({ "id": 82, "type": "timeseries", "title": "CPU", "targets": [{ "refId": "A", "expr": "cpu" }], "fieldConfig": { "defaults": { "unit": "percent", "max": 90 } } });
    let r = read(&panel, vec![series("old", "A", &flat(at(10, 0, 0), at(10, 30, 0), 95.0)), series("new", "A", &flat(at(10, 30, 0), at(11, 0, 0), 40.0))], w);
    assert_ne!(r["verdict"], json!("over"), "{r}");
    assert_eq!(r["latest"], json!(40.0));
    assert!(sentence(&r).contains("1 条序列在窗口末前已停止采样"), "{}", sentence(&r));
}

/// Review: a bytes panel named after memory requests is not a percentage of the request.
#[test]
fn only_a_memory_percentage_has_a_denominator() {
    let bytes = json!({ "id": 7, "type": "timeseries", "title": "Memory Requests", "targets": [{ "refId": "A", "expr": "sum(kube_pod_container_resource_requests{resource=\"memory\"})" }], "fieldConfig": { "defaults": { "unit": "bytes" } } });
    assert_eq!(super::judge::denominator(&bytes), None);
    let member = json!({ "id": 8, "type": "timeseries", "title": "Member API requests", "targets": [{ "refId": "A", "expr": "sum(rate(http_requests_total[5m]))" }], "fieldConfig": { "defaults": { "unit": "percent" } } });
    assert_eq!(super::judge::denominator(&member), None);
}

/// Review: the lifted `> 0` query failing is said as failed, never as "no samples".
#[test]
fn a_failed_zero_check_says_it_failed() {
    let mut out = json!({ "title": "Warnings", "state": "nodata" });
    super::judge::apply_zero_check(&mut out, &PanelData { series: vec![], tables: vec![], error: Some("parse error".into()) });
    assert_eq!(out["zeroCheck"], json!("failed"));
    assert!(sentence(&out).contains("再查失败") && !sentence(&out).contains("没有采样（"), "{}", sentence(&out));
    let mut ok = json!({ "title": "Warnings", "state": "nodata" });
    super::judge::apply_zero_check(&mut ok, &PanelData { series: vec![series("p", "A", &[(at(10, 0, 0), 0.0)])], tables: vec![], error: None });
    assert_eq!((ok["state"].clone(), ok["zeroCheck"].clone()), (json!("ok"), json!("sampled_zero")), "a sampled zero is data, not no_metrics");
}

/// The page words a plain verdict itself (从 Rust 的数字) and adds what `judge` added in Chinese, word for word.
#[test]
fn the_chinese_additions_to_a_plain_sentence_are_listed_apart() {
    let w = span(at(17, 30, 0), at(19, 30, 0));
    let panel = json!({ "id": 9, "type": "timeseries", "title": "Memory", "targets": [{ "refId": "A", "expr": "container_memory_working_set_bytes" }], "fieldConfig": { "defaults": { "unit": "bytes" } } });
    let r = read(&panel, vec![series("old", "A", &flat(at(17, 45, 0), at(18, 25, 0), 158_000_000.0))], w);
    let notes: Vec<String> = r["notes"].as_array().expect("notes").iter().map(|n| n.as_str().unwrap().to_owned()).collect();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(notes[0].contains("最后采样 11-29 18:25:00 MYT") && sentence(&r).ends_with(&notes[0]), "{notes:?}");
    // A sentence `judge` wrote whole (title + full-width colon) needs none.
    let gone = read(&panel, vec![series("old", "A", &flat(at(17, 0, 0), at(17, 20, 0), 1.0))], w);
    assert!(sentence(&gone).starts_with("Memory：") && gone["notes"].is_null(), "{gone}");
}

/// UAT 1.16.0: P#73 Requests / P#74 Limits (stats whose only mapping is 0 = "-") said "2 个序列中 0 个窗口末异常";
/// they say their values (CPU 0.3, Memory 500 MB) instead.
#[test]
fn requests_and_limits_say_their_values() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let panel = json!({ "id": 73, "type": "stat", "title": "Requests", "targets": [{ "refId": "A", "expr": "sum(cpu)" }, { "refId": "B", "expr": "sum(mem)" }],
        "fieldConfig": { "defaults": { "unit": "none", "mappings": [{ "type": "value", "options": { "0": { "text": "-" } } }], "thresholds": { "mode": "absolute", "steps": [{ "color": "purple" }] } },
            "overrides": [{ "matcher": { "id": "byName", "options": "Memory" }, "properties": [{ "id": "unit", "value": "bytes" }] }] } });
    let r = read(&panel, vec![series("CPU (cores)", "A", &flat(at(10, 0, 0), at(11, 0, 0), 0.3)), series("Memory", "B", &flat(at(10, 0, 0), at(11, 0, 0), 524_288_000.0))], w);
    let s = sentence(&r);
    assert!(s.contains("CPU (cores) 0.3") && s.contains("Memory 500 MB"), "{s}");
    assert!(!s.contains("0 个窗口末异常"), "{s}");
}

/// UAT 1.16.0: sentences mixed "14:15 UTC" with "22:15 MYT": every time in a sentence is MYT.
#[test]
fn sentences_give_times_in_myt_only() {
    let w = span(at(10, 0, 0), at(11, 0, 0));
    let panel = json!({ "id": 105, "type": "timeseries", "title": "Mem", "targets": [{ "refId": "A", "expr": "mem" }], "fieldConfig": { "defaults": thresholds(Some("bytes"), 400_000_000.0) } });
    let mut pts = flat(at(10, 0, 0), at(11, 0, 0), 300_000_000.0);
    pts[100].1 = 500_000_000.0;
    let s = sentence(&read(&panel, vec![series("m", "A", &pts)], w));
    assert!(!s.contains("UTC"), "{s}");
    assert!(s.contains("MYT"), "{s}");
}
