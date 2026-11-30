//! What the plain reading of a panel (`read::read_panel`: one verdict, the worst series) gets wrong, said plainly
//! (owner's CP UAT rounds 5–11, 2026-11-29): a state panel (1 = Ready) read through its value mappings, never as a
//! number over a limit; a last sample older than the window's end is not "now"; every series of a panel named, the
//! cut said; the denominator of a memory percentage (request is not a cap); restarts new in the last hour apart from
//! the total; queries that only see the window's end; a window with no point in it. Pure: the numbers come in.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::read::{self, format_value, limit_of, read_panel, PanelData, Reading, Series, Verdict};

/// Series named per panel, at most.
pub const SHOWN: usize = 10;
/// Prometheus' own look-back: a sample older than this before the window's end is not current.
const STALE_MS: f64 = 300_000.0;

/// `11-29 10:07:30 MYT`.
pub fn myt(ms: f64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .filter(|_| ms.is_finite())
        .zip(chrono::FixedOffset::east_opt(8 * 3600))
        .map(|(d, z)| d.with_timezone(&z).format("%m-%d %H:%M:%S MYT").to_string())
        .unwrap_or_default()
}

fn iso(ms: f64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms as i64).filter(|_| ms.is_finite() && ms > 0.0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

pub fn shown(value: f64, unit: Option<&str>) -> String {
    let f = format_value(value, unit);
    match f.unit.as_str() {
        "" => f.number,
        "%" => format!("{}%", f.number),
        u => format!("{} {u}", f.number),
    }
}

fn points(s: &Series) -> Vec<(f64, f64)> {
    s.values.iter().enumerate().filter_map(|(i, v)| v.map(|v| (s.times.get(i).copied().unwrap_or(f64::NAN), v))).collect()
}

fn defaults_unit(panel: &Value) -> Option<String> {
    panel.pointer("/fieldConfig/defaults/unit").and_then(Value::as_str).filter(|u| !u.is_empty()).map(str::to_owned)
}

/// A series' unit: a field override naming its query (`byFrameRefID`) or its name (`byName`), else the panel's.
pub fn unit_for(panel: &Value, s: &Series) -> Option<String> {
    for o in panel.pointer("/fieldConfig/overrides").and_then(Value::as_array).into_iter().flatten() {
        let (id, opt) = (o.pointer("/matcher/id").and_then(Value::as_str), o.pointer("/matcher/options").and_then(Value::as_str));
        let hit = match (id, opt) {
            (Some("byFrameRefID"), Some(r)) => r == s.ref_id,
            (Some("byName"), Some(n)) => n == s.name,
            _ => false,
        };
        if hit {
            if let Some(u) = o.get("properties").and_then(Value::as_array).into_iter().flatten().find(|p| p.get("id").and_then(Value::as_str) == Some("unit")).and_then(|p| p.get("value")?.as_str()) {
                return Some(u.to_owned());
            }
        }
    }
    defaults_unit(panel)
}

fn target_of<'a>(panel: &'a Value, ref_id: &str) -> Option<&'a Value> {
    panel.get("targets").and_then(Value::as_array)?.iter().find(|t| t.get("refId").and_then(Value::as_str) == Some(ref_id))
}

/// What a query is called on the panel: its legend, else its refId.
fn query_label(panel: &Value, ref_id: &str) -> String {
    target_of(panel, ref_id).and_then(|t| t.get("legendFormat")?.as_str()).filter(|l| !l.is_empty() && !l.contains("{{")).map_or_else(|| ref_id.to_owned(), str::to_owned)
}

fn exprs(panel: &Value) -> String {
    panel.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(|t| t.get("expr")?.as_str()).collect::<Vec<_>>().join("\n").to_lowercase()
}

/// Every visible query of the panel asks Grafana for one instant (the window's end), none for a range.
pub fn end_only(panel: &Value) -> bool {
    let targets: Vec<&Value> = panel.get("targets").and_then(Value::as_array).into_iter().flatten().filter(|t| t.get("hide") != Some(&json!(true))).collect();
    !targets.is_empty() && targets.iter().all(|t| t.get("instant") == Some(&json!(true)) && t.get("range") != Some(&json!(true)))
}

// --- state panels ------------------------------------------------------------------------------------------

pub struct State {
    pub text: String,
    /// 就绪 / 未就绪 for a Ready mapping, else the mapping's own text.
    pub word: String,
    pub bad: bool,
}

/// What a state panel shows for `value`: its value mapping (text, colour), else the colour of the threshold step the
/// value falls in. Bad is a warning colour (red / orange / yellow), else a text that says so.
pub fn state_of(panel: &Value, value: f64) -> State {
    let defaults = panel.pointer("/fieldConfig/defaults").cloned().unwrap_or(Value::Null);
    let mapping = defaults.get("mappings").and_then(Value::as_array).into_iter().flatten().filter(|m| m.get("type").and_then(Value::as_str) == Some("value")).find_map(|m| {
        m.get("options")?.as_object()?.iter().find(|(k, _)| k.trim().parse::<f64>().is_ok_and(|n| n == value)).map(|(k, o)| (o.get("text").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or(k).to_owned(), o.get("color").cloned()))
    });
    let step_color = || {
        let steps = defaults.pointer("/thresholds/steps").and_then(Value::as_array).cloned().unwrap_or_default();
        steps.iter().rev().find(|s| s.get("value").and_then(Value::as_f64).is_none_or(|v| v <= value)).and_then(|s| s.get("color").cloned())
    };
    let coloured = |c: Option<Value>| c.filter(|c| c.as_str().is_some_and(|s| !s.is_empty()));
    // A mapping's own colour, else its text (Grafana's default steps put 0 on green: "Not Ready" must still be bad),
    // else, with no mapping, the threshold step's colour.
    let (text, color) = match mapping {
        Some((t, c)) => (t, coloured(c)),
        None => (shown(value, None), coloured(step_color())),
    };
    let lower = text.to_lowercase();
    let says_bad = ["not", "fail", "down", "error", "false", "pending", "unknown", "crash", "未", "失败", "异常"].iter().any(|w| lower.contains(w));
    let bad = match color.as_ref() {
        Some(_) => read::warns(color.as_ref()),
        None => says_bad,
    };
    let word = if lower.contains("ready") { if bad { "未就绪" } else { "就绪" }.to_owned() } else { text.clone() };
    State { text, word, bad }
}

struct SeriesState {
    name: String,
    end: Option<(f64, f64, State)>,
    changes: usize,
    bad_points: usize,
    points: usize,
    min: Option<f64>,
    recovered_at: Option<f64>,
    /// Its last sample is older than the window's end: what it showed then is not the state now.
    stale: bool,
}

fn series_state(panel: &Value, s: &Series, span: (i64, i64)) -> SeriesState {
    let pts = points(s);
    let states: Vec<State> = pts.iter().map(|p| state_of(panel, p.1)).collect();
    let changes = states.windows(2).filter(|w| w[0].bad != w[1].bad).count();
    let recovered_at = (1..states.len()).rev().find(|i| states[*i - 1].bad && !states[*i].bad).map(|i| pts[i].0);
    let min = pts.iter().map(|p| p.1).reduce(f64::min);
    let bad_points = states.iter().filter(|s| s.bad).count();
    let end = pts.last().copied().zip(states.into_iter().last()).map(|((t, v), st)| (t, v, st));
    let stale = last_of(s, span.1 as f64).is_some_and(|l| l.2);
    SeriesState { name: s.name.clone(), end, changes, bad_points, points: pts.len(), min, recovered_at, stale }
}

fn state_verdict(s: &SeriesState) -> Verdict {
    match &s.end {
        None => Verdict::Nodata,
        Some(_) if s.stale => Verdict::Nodata,
        Some((.., st)) if st.bad => Verdict::StateBad,
        Some(_) if s.bad_points > 0 => Verdict::StateRecovered,
        Some(_) => Verdict::StateOk,
    }
}

/// A state panel's verdict over the window: bad at the end, recovered (bad inside, fine at the end), or fine.
pub fn state_panel_verdict(panel: &Value, data: &PanelData, span: (i64, i64)) -> Verdict {
    data.series.iter().map(|s| state_verdict(&series_state(panel, s, span))).max_by_key(|v| v.rank()).unwrap_or(Verdict::Nodata)
}

fn state_sentence(title: &str, panel: &Value, data: &PanelData, span: (i64, i64)) -> String {
    let all: Vec<SeriesState> = data.series.iter().map(|s| series_state(panel, s, span)).collect();
    let gone: Vec<&SeriesState> = all.iter().filter(|s| s.end.is_some() && s.stale).collect();
    let with: Vec<&SeriesState> = all.iter().filter(|s| s.end.is_some() && !s.stale).collect();
    let gone_line = gone.iter().take(5).filter_map(|s| s.end.as_ref().map(|(t, _, st)| format!("{} 最后采样 {} 时{}", s.name, myt(*t), st.word))).collect::<Vec<_>>().join("、");
    if with.is_empty() {
        return if gone.is_empty() { format!("{title}：窗口内没有采样。") } else { format!("{title}：窗口末 {} 前已停止采样，当前状态无数据（{gone_line}）。", myt(span.1 as f64)) };
    }
    let gone_note = if gone.is_empty() { String::new() } else { format!("；另有 {} 个序列已停止采样，不算当前（{gone_line}）", gone.len()) };
    let window = |s: &SeriesState| {
        if s.points <= 1 {
            format!("窗口内只有 1 个点，仅反映窗口终点 {}", myt(span.1 as f64))
        } else {
            let mut w = format!("窗口内 {} 个点，状态变化 {} 次，最低值 {}", s.points, s.changes, s.min.map(|m| shown(m, None)).unwrap_or_default());
            if s.bad_points > 0 {
                w += &format!("，其中 {} 个点异常", s.bad_points);
            }
            if let Some(at) = s.recovered_at {
                w += &format!("，最后恢复 {}", myt(at));
            }
            w
        }
    };
    if with.len() == 1 {
        let s = with[0];
        let (t, v, st) = s.end.as_ref().expect("with an end");
        return format!("{title}：窗口末{}（{}，值 {}，{}）；{}{gone_note}。", st.word, st.text, shown(*v, None), myt(*t), window(s));
    }
    let bad: Vec<&str> = with.iter().filter(|s| s.end.as_ref().is_some_and(|e| e.2.bad)).map(|s| s.name.as_str()).collect();
    let recovered = with.iter().filter(|s| state_verdict(s) == Verdict::StateRecovered).count();
    // Each series' value at the end first (UAT 1.16.0: Requests / Limits said only "0 个窗口末异常").
    let values = with
        .iter()
        .take(6)
        .filter_map(|s| {
            let (_, v, st) = s.end.as_ref()?;
            let unit = data.series.iter().find(|x| x.name == s.name).and_then(|x| unit_for(panel, x));
            let number = shown(*v, unit.as_deref());
            Some(if st.text == shown(*v, None) || st.text.trim() == "-" { format!("{} {number}", s.name) } else { format!("{} {}（{number}）", s.name, st.text) })
        })
        .collect::<Vec<_>>()
        .join("、")
        + &if with.len() > 6 { format!(" 等 {} 个", with.len()) } else { String::new() };
    if bad.is_empty() && recovered == 0 {
        return format!("{title}：{values}{gone_note}。");
    }
    let mut text = format!("{title}：{values}；{} 个序列中 {} 个窗口末异常", with.len(), bad.len());
    if !bad.is_empty() {
        text += &format!("（{}{}）", bad.iter().take(5).copied().collect::<Vec<_>>().join("、"), if bad.len() > 5 { " 等" } else { "" });
    }
    if recovered > 0 {
        text += &format!("，{recovered} 个窗口内曾异常、窗口末已恢复");
    }
    text + &gone_note + "。"
}

// --- restarts ----------------------------------------------------------------------------------------------

static RANGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(increase|delta|changes|idelta)\s*\(.*\[(\d+)([smhd])\]").expect("range"));

/// A restart query that counts what is new over a range (`increase(...[1h])`): the range in words.
fn new_over(expr: &str) -> Option<String> {
    let c = RANGE.captures(expr)?;
    let n: u32 = c[2].parse().ok()?;
    let unit = match &c[3] {
        "s" => "秒",
        "m" => "分钟",
        "h" => "小时",
        _ => "天",
    };
    Some(if n == 1 { format!("最近一{unit}") } else { format!("最近 {n} {unit}") })
}

/// Restarts: `最近一小时新增 0 次，历史累计 49 次`, per pod, when the panel has a "new over a range" query and a
/// total one. The limit is judged on the new count only.
fn restarts(panel: &Value, data: &PanelData) -> Option<(String, Reading)> {
    if read::what_key(panel.get("title").and_then(Value::as_str).unwrap_or("")) != Some("restarts") {
        return None;
    }
    let range_of = |s: &Series| target_of(panel, &s.ref_id).and_then(|t| t.get("expr")?.as_str()).and_then(new_over);
    let (new, total): (Vec<&Series>, Vec<&Series>) = data.series.iter().partition(|s| range_of(s).is_some());
    if new.is_empty() || total.is_empty() {
        return None;
    }
    let latest = |s: &Series| points(s).last().map(|p| p.1);
    let mut parts = Vec::new();
    for n in new.iter().take(5) {
        let t = total.iter().find(|t| t.name == n.name).or(if total.len() == 1 { total.first() } else { None });
        let pod = if new.len() > 1 { format!("{}：", n.name) } else { String::new() };
        parts.push(format!(
            "{pod}{}新增 {} 次，历史累计 {} 次",
            range_of(n).unwrap_or_default(),
            latest(n).map_or_else(|| "无数据".to_owned(), |v| shown(v, None)),
            t.and_then(|t| latest(t)).map_or_else(|| "无数据".to_owned(), |v| shown(v, None))
        ));
    }
    let owned: Vec<Series> = new.into_iter().cloned().collect();
    Some((parts.join("；"), read_panel(&owned, limit_of(panel))))
}

// --- memory denominators -----------------------------------------------------------------------------------

/// A memory percentage's denominator, from its query: `request` (kube_..._requests) or `limit` (kube_..._limits).
pub fn denominator(panel: &Value) -> Option<&'static str> {
    let e = exprs(panel);
    let percent = matches!(defaults_unit(panel).as_deref(), Some("percent" | "percentunit"));
    if !(percent && e.contains("memory") && e.contains('/')) {
        return None;
    }
    match (e.contains("requests"), e.contains("limits")) {
        (true, false) => Some("request"),
        (false, true) => Some("limit"),
        _ => None,
    }
}

/// `内存：占申请量 96.3%（P#101）；占硬上限 47%（P#82）；超过申请量；距容器硬上限仍有余量`, from the panels read.
pub fn memory_line(read: &[Value]) -> Value {
    let pick = |d: &str| read.iter().find(|p| p["denominator"] == json!(d) && p["latest"].is_number());
    let pct = |p: &Value| {
        let v = p["latest"].as_f64().unwrap_or(0.0);
        if p["unit"] == json!("percentunit") {
            v * 100.0
        } else {
            v
        }
    };
    let (req, lim) = (pick("request"), pick("limit"));
    if req.is_none() && lim.is_none() {
        return Value::Null;
    }
    let mut parts = Vec::new();
    if let Some(p) = req {
        parts.push(format!("占申请量 {:.1}%（P#{}）", pct(p), p["id"]));
    }
    if let Some(p) = lim {
        parts.push(format!("占硬上限 {:.1}%（P#{}）", pct(p), p["id"]));
    }
    if let Some(p) = req {
        parts.push(if pct(p) > 100.0 { "超过申请量".into() } else { "未超过申请量".into() });
    }
    match lim.map(pct) {
        Some(l) if l >= 100.0 => parts.push("已到容器硬上限".into()),
        Some(l) if l >= 90.0 => parts.push("接近容器硬上限".into()),
        Some(_) => parts.push("距容器硬上限仍有余量".into()),
        None => parts.push("硬上限没有面板可读，容量风险未判定".into()),
    }
    json!({ "zh": format!("内存：{}（申请量 request 不是上限，容量风险按硬上限 limit 判断）", parts.join("；")), "request_panel": req.map(|p| p["id"].clone()), "limit_panel": lim.map(|p| p["id"].clone()) })
}

// --- one panel ---------------------------------------------------------------------------------------------

/// The last sample of a series, and whether it is stale (older than the window's end by more than Prometheus'
/// look-back, or three of its own steps).
fn last_of(s: &Series, end: f64) -> Option<(f64, f64, bool)> {
    let pts = points(s);
    let &(t, v) = pts.last()?;
    let mut gaps: Vec<f64> = pts.windows(2).map(|w| w[1].0 - w[0].0).collect();
    gaps.sort_by(f64::total_cmp);
    let step = gaps.get(gaps.len() / 2).copied().unwrap_or(0.0);
    Some((t, v, end - t > STALE_MS.max(step * 3.0)))
}

/// Each series as a row: its query, unit, latest value (无数据 when stale) and last sample time; the worst first.
pub fn series_rows(panel: &Value, data: &PanelData, span: (i64, i64), offset: usize) -> (Vec<Value>, usize) {
    let state = read::is_state_panel(panel);
    let mut rows: Vec<(u8, Value)> = data
        .series
        .iter()
        .map(|s| {
            let unit = unit_for(panel, s);
            let (verdict, word) = if state {
                let st = series_state(panel, s, span);
                (state_verdict(&st), st.end.map(|e| e.2.word))
            } else {
                (read_panel(std::slice::from_ref(s), limit_of(panel)).verdict, None)
            };
            let last = last_of(s, span.1 as f64);
            let current = match last {
                Some((_, v, false)) => json!(shown(v, unit.as_deref())),
                _ => json!("无数据"),
            };
            let row = json!({
                "name": s.name,
                "query": query_label(panel, &s.ref_id),
                "unit": unit,
                "verdict": verdict,
                "state": word,
                "latest": last.filter(|l| !l.2).map(|l| l.1),
                "current": current,
                "lastSampleAt": last.and_then(|l| iso(l.0)),
                "lastSampleMyt": last.map(|l| myt(l.0)),
                "stale": last.map(|l| l.2),
            });
            (verdict.rank(), row)
        })
        .collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r.0));
    let total = rows.len();
    (rows.into_iter().skip(offset).take(SHOWN).map(|r| r.1).collect(), total)
}

/// Appends `note` to the sentence (after `gap`) and lists it in `notes`: the page words the plain English head itself
/// and shows these Chinese additions as they are.
fn add(out: &mut Value, gap: &str, note: String) {
    let s = out["sentence"].as_str().unwrap_or("").to_owned();
    out["sentence"] = json!(format!("{s}{gap}{note}"));
    match out["notes"].as_array_mut() {
        Some(list) => list.push(json!(note)),
        None => out["notes"] = json!([note]),
    }
}

/// Adds to a panel's summary what the plain reading misses. `out` already holds `read_panel`'s verdict and sentence.
pub fn enrich(panel: &Value, data: &PanelData, span: (i64, i64), out: &mut Value) {
    if data.series.is_empty() {
        return;
    }
    let title = out["title"].as_str().unwrap_or("").to_owned();
    let end = span.1 as f64;
    let (rows, total) = series_rows(panel, data, span, 0);
    out["series_total"] = json!(total);
    out["series_shown"] = json!(rows.len());
    out["series"] = json!(rows);
    out["series_truncated"] = json!(total > rows.len());
    let units: Vec<Option<String>> = data.series.iter().map(|s| unit_for(panel, s)).collect();
    let mixed_units = units.windows(2).any(|w| w[0] != w[1]);

    // A table panel answered with series: a table, never "steady around 1.07 B".
    if panel.get("type").and_then(Value::as_str) == Some("table") {
        out["verdict"] = Value::Null;
        out["sentence"] = json!(format!("{title}：表格，{total} 行（每行一个序列的最新值，见 series）。"));
        return;
    }
    if read::is_state_panel(panel) {
        out["verdict"] = json!(state_panel_verdict(panel, data, span));
        out["sentence"] = json!(state_sentence(&title, panel, data, span));
        out["kind"] = json!("state");
        return;
    }
    // No point inside the window: the one before it is shown apart, never as this window's value.
    let inside = data.series.iter().flat_map(points).filter(|p| p.0 >= span.0 as f64).count();
    if inside == 0 {
        let before = data.series.iter().flat_map(points).max_by(|a, b| a.0.total_cmp(&b.0));
        out["verdict"] = json!(Verdict::Nodata);
        out["latest"] = Value::Null;
        out["pointsInWindow"] = json!(0);
        out["previousPoint"] = before.map_or(Value::Null, |p| json!({ "at": iso(p.0), "myt": myt(p.0), "value": p.1 }));
        out["sentence"] = json!(match before {
            Some(p) => format!("{title}：窗内 0 个点；窗口前最后一个点在 {}，值 {}（不属于这个窗口）。", myt(p.0), shown(p.1, units[0].as_deref())),
            None => format!("{title}：窗内 0 个点。"),
        });
        return;
    }
    if let Some((text, r)) = restarts(panel, data) {
        out["verdict"] = json!(r.verdict);
        out["sentence"] = json!(format!("{title}：{text}。"));
        out["kind"] = json!("restarts");
    } else if let Some(d) = denominator(panel) {
        out["denominator"] = json!(d);
        if d == "request" {
            // A request is what was asked for, not a cap: going past it is not "over".
            let r = read_panel(&data.series, None);
            out["verdict"] = json!(r.verdict);
            out["limit"] = Value::Null;
            let v = |n: f64| shown(n, units[0].as_deref());
            out["sentence"] = json!(format!("{title}：占申请量（request）{}，峰值 {}{}；申请量不是上限，容量看硬上限。", v(r.latest), v(r.peak), if r.latest > if units[0].as_deref() == Some("percentunit") { 1.0 } else { 100.0 } { "，超过申请量" } else { "" }));
        } else {
            add(out, "", "（分母：容器硬上限 limit）".into());
        }
    } else if mixed_units || total > 1 {
        // Several series (CPU and memory, or one per pod): each named, never one anonymous value.
        let listed: Vec<String> = out["series"].as_array().into_iter().flatten().take(4).map(|r| format!("{} {}", r["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(r["query"].as_str().unwrap_or("")), r["current"].as_str().unwrap_or(""))).collect();
        let more = if total > 4 { format!(" 等 {total} 条") } else { String::new() };
        let worst = data.series.iter().map(|s| read_panel(std::slice::from_ref(s), limit_of(panel)).verdict).max_by_key(|v| v.rank()).unwrap_or(Verdict::Nodata);
        out["verdict"] = json!(worst);
        let each = format!("{total} 条序列，最新：{}{more}。", listed.join("；"));
        // Mixed units: the panel-wide numbers mix units (CPU written as bytes), so only the series are said.
        if mixed_units {
            out["sentence"] = json!(format!("{title}：{each}"));
        } else {
            add(out, " ", each);
        }
    }
    // Stale: the newest sample of every series is older than the window's end. History stays, "now" is 无数据.
    let lasts: Vec<(f64, f64, bool)> = data.series.iter().filter_map(|s| last_of(s, end)).collect();
    if let Some(newest) = lasts.iter().map(|l| l.0).reduce(f64::max) {
        out["lastSampleAt"] = json!(iso(newest));
        out["lastSampleMyt"] = json!(myt(newest));
        let fresh: Vec<Series> = data.series.iter().filter(|s| last_of(s, end).is_some_and(|l| !l.2)).cloned().collect();
        if !fresh.is_empty() && fresh.len() < lasts.len() && out["kind"].is_null() && out["denominator"].is_null() {
            // A pod gone before the window's end (OOM-killed at 95%) is not "now": the verdict and latest come from the
            // series still sampled, the gone one stays in `series` with 无数据.
            let r = read_panel(&fresh, out["limit"].as_f64());
            out["verdict"] = json!(r.verdict);
            out["latest"] = json!(r.latest);
            add(out, "", format!("（{} 条序列在窗口末前已停止采样，判定和最新值只看仍在采样的 {} 条）", lasts.len() - fresh.len(), fresh.len()));
        }
        if lasts.iter().all(|l| l.2) {
            out["latest"] = Value::Null;
            out["current"] = json!("无数据");
            out["stale"] = json!(true);
            add(out, " ", format!("最后采样 {}，窗口末 {} 前已无数据：当前值和当前变化为「无数据」（上面的典型值和峰值是窗口内的历史）。", myt(newest), myt(end)));
        }
    }
    if end_only(panel) && out["stale"] != json!(true) {
        out["endOnly"] = json!(true);
        add(out, "", format!("（这个面板只查窗口终点 {}，仅反映窗口终点）", myt(end)));
    }
}

// --- the whole dashboard -----------------------------------------------------------------------------------

/// What one panel tells another: a restart count gets `当前已就绪 / 未就绪` from the dashboard's Ready panel.
pub fn across(read: &mut [Value]) {
    let ready = read.iter().find(|p| p["kind"] == json!("state") && p["sentence"].as_str().is_some_and(|s| s.contains("就绪"))).map(|p| p["verdict"] == json!(Verdict::StateBad));
    let Some(bad) = ready else { return };
    for p in read.iter_mut().filter(|p| p["kind"] == json!("restarts")) {
        let s = p["sentence"].as_str().unwrap_or("").trim_end_matches('。').to_owned();
        p["sentence"] = json!(format!("{s}，当前{}。", if bad { "未就绪" } else { "已就绪" }));
    }
}

/// Whether every panel was read: `部分完成，已读 19/20` with the panels left out (the query budget, the panel cap),
/// and `全部读完` only when nothing was left out.
pub fn completeness(read: &[Value], panels: &[Value], capped: bool) -> Value {
    // Not read: the query budget was spent, or the call's time ran out (UAT 1.16.0).
    let skipped: Vec<Value> = read
        .iter()
        .zip(panels)
        .filter(|(r, _)| r["unsupported"].as_str().is_some_and(|u| u.contains("budget")) || r["errorKind"] == json!("timeout"))
        .map(|(_, p)| p.get("id").cloned().unwrap_or(Value::Null))
        .collect();
    let total = read.len();
    let done = total - skipped.len();
    let zh = if skipped.is_empty() && !capped {
        format!("全部读完：{done}/{total} 个面板")
    } else {
        let ids = skipped.iter().map(|i| format!("#{i}")).collect::<Vec<_>>().join("、");
        format!("部分完成，已读 {done}/{total}{}{}", if ids.is_empty() { String::new() } else { format!("，没读的面板：{ids}（查询预算用完或这次调用的时间到了，用 panel_ids 分批读）") }, if capped { "；面板数超过上限，后面的面板没列出" } else { "" })
    };
    json!({ "complete": skipped.is_empty() && !capped, "read": done, "total": total, "skipped": skipped, "zh": zh })
}

/// A series' current value: its last sample, unless that is stale or before the window (then 无数据, `None`).
pub fn current(s: &Series, span: (i64, i64)) -> Option<f64> {
    last_of(s, span.1 as f64).filter(|l| !l.2 && l.0 >= span.0 as f64).map(|l| l.1)
}

/// When a series was last sampled, in MYT.
pub fn last_sample_myt(s: &Series) -> Option<String> {
    points(s).last().map(|p| myt(p.0))
}

/// A panel's verdict in one window: a state panel through its mappings, the others as `read_panel`.
pub fn verdict_of(panel: &Value, data: &PanelData, span: (i64, i64)) -> Verdict {
    if read::is_state_panel(panel) {
        state_panel_verdict(panel, data, span)
    } else {
        read_panel(&data.series, limit_of(panel)).verdict
    }
}

/// `grafana_compare`'s plain line: panel verdict changes, series that came or went, series shown of all, panels read
/// of all. `无变化` only when every panel was read, every series shown and nothing changed.
pub fn compare_summary(changed: usize, came_or_went: usize, shown: usize, total: usize, complete: &Value, more: bool) -> Value {
    let mut zh = format!("面板判定变化 {changed} 个；新增或消失的序列 {came_or_went} 条；已展示序列 {shown}/{total}；{}", complete["zh"].as_str().unwrap_or(""));
    if more {
        zh += "；还有序列没展示，用 next_series_offset 读下一页";
    }
    if changed == 0 && came_or_went == 0 && complete["complete"] == json!(true) && !more {
        zh += "；无变化";
    }
    json!({ "zh": zh, "panel_verdict_changes": changed, "series_came_or_went": came_or_went, "series_shown": shown, "series_total": total })
}

// --- one more query: pods counted by pod, a `> 0` filter lifted --------------------------------------------

static MATCHER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"([^"]*)""#).expect("matcher"));
static GT_ZERO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*>\s*0(?:\.0+)?(\s*\)|\s*$)").expect("gt zero"));
/// The labels that say which pods (never which container or which state).
const SCOPE: &[&str] = &["cluster", "unique_cluster_name", "unique_cluster_account", "unique_cluster_id", "namespace", "pod", "node", "created_by_name"];

/// A "Pod数量 / pod count" panel: it counts something per group (container…), which is not the number of pods.
pub fn is_pod_count(panel: &Value) -> bool {
    let title = panel.get("title").and_then(Value::as_str).unwrap_or("");
    read::what_key(title) == Some("pods") && ["数量", "数", "count", "number"].iter().any(|w| title.to_lowercase().contains(w)) && exprs(panel).contains("count")
}

fn query_like(planned: &serde_json::Map<String, Value>, ref_id: &str, expr: String) -> serde_json::Map<String, Value> {
    let mut q = serde_json::Map::new();
    q.insert("refId".into(), json!(ref_id));
    q.insert("expr".into(), json!(expr));
    for key in ["datasource", "intervalMs", "maxDataPoints"] {
        if let Some(v) = planned.get(key) {
            q.insert(key.into(), v.clone());
        }
    }
    q
}

/// #20: total pods and ready pods, each counted by pod (namespace + pod, so kube-state-metrics replicas count once),
/// over the pods the panel's own query names.
pub fn pod_count_queries(panel: &Value, planned: &[serde_json::Map<String, Value>]) -> Option<Vec<serde_json::Map<String, Value>>> {
    if !is_pod_count(panel) {
        return None;
    }
    let first = planned.first()?;
    let expr = first.get("expr")?.as_str()?;
    let mut seen = Vec::new();
    for c in MATCHER.captures_iter(expr) {
        let m = format!("{}{}\"{}\"", &c[1], &c[2], &c[3]);
        if SCOPE.contains(&&c[1]) && !seen.contains(&m) {
            seen.push(m);
        }
    }
    let scope = seen.join(", ");
    // kube_pod_status_ready has no node / created_by_name labels: those stay out, or no pod would match.
    let mut ready: Vec<&String> = seen.iter().filter(|m| !m.starts_with("node") && !m.starts_with("created_by_name")).collect();
    let condition = "condition=\"true\"".to_owned();
    ready.push(&condition);
    let ready = ready.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ");
    Some(vec![
        query_like(first, "pods_total", format!("count(count by (namespace, pod) (kube_pod_info{{{scope}}}))")),
        // Each pod's Ready (1 or 0) once, added up: 0 when none is ready, no answer (未知) when nothing matched.
        query_like(first, "pods_ready", format!("sum(max by (namespace, pod) (kube_pod_status_ready{{{ready}}}))")),
    ])
}

/// #21: the panel's queries again without their `> 0` filter, when it has one and showed nothing.
pub fn zero_check_queries(planned: &[serde_json::Map<String, Value>]) -> Option<Vec<serde_json::Map<String, Value>>> {
    let out: Vec<_> = planned
        .iter()
        .filter_map(|q| {
            let expr = q.get("expr")?.as_str()?;
            GT_ZERO.is_match(expr).then(|| query_like(q, &format!("{}_raw", q.get("refId").and_then(Value::as_str).unwrap_or("A")), GT_ZERO.replace_all(expr, "$1").into_owned()))
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

fn last_value(data: &PanelData, ref_id: &str) -> Option<f64> {
    data.series.iter().filter(|s| s.ref_id == ref_id).filter_map(|s| points(s).last().map(|p| p.1)).next()
}

/// Says total / ready pods, each counted by pod, in place of one group's value.
pub fn apply_pod_counts(out: &mut Value, data: &PanelData, span: (i64, i64)) {
    let (total, ready) = (last_value(data, "pods_total"), last_value(data, "pods_ready"));
    let title = out["title"].as_str().unwrap_or("").to_owned();
    let n = |v: Option<f64>| v.map_or_else(|| "未知".to_owned(), |v| shown(v, None));
    out["pods"] = json!({ "total": total, "ready": ready, "at": myt(span.1 as f64), "counted": "by pod (namespace + pod), ready = Ready == 1" });
    let groups = out["series_total"].as_u64().unwrap_or(0);
    out["sentence"] = json!(format!("{title}：总数 {} 个 Pod，就绪 {} 个（{}，按 Pod 去重另查；面板本身是 {groups} 个分组各自的计数，不是 Pod 总数）。", n(total), n(ready), myt(span.1 as f64)));
}

/// `已采集，新增 0 条` when the raw series exist, `没有采样` when they do not.
pub fn apply_zero_check(out: &mut Value, raw: &PanelData) {
    let title = out["title"].as_str().unwrap_or("").to_owned();
    if let Some(error) = &raw.error {
        out["zeroCheck"] = json!("failed");
        out["sentence"] = json!(format!("{title}：这段时间没有数据；去掉面板的 > 0 过滤再查失败（{}），分不清是「新增 0 条」还是「没有采样」。", error.chars().take(200).collect::<String>()));
        return;
    }
    let sampled = raw.series.iter().any(|s| s.values.iter().any(Option::is_some));
    if sampled {
        out["state"] = json!("ok");
        out["verdict"] = json!(Verdict::Steady);
        out["latest"] = json!(0);
    }
    out["zeroCheck"] = json!(if sampled { "sampled_zero" } else { "no_samples" });
    out["sentence"] = json!(if sampled {
        format!("{title}：已采集，新增 0 条（面板查询过滤了 > 0，去掉过滤后有 {} 条序列在采样）。", raw.series.len())
    } else {
        format!("{title}：没有采样（去掉面板的 > 0 过滤后仍然没有序列）。")
    });
}
