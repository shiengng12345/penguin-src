//! What every bridged tool answer carries besides its data: `meta` (tool, size, truncation, cache, what to call
//! next). The data stays as the tool returned it, only cut to the tool's byte budget (`catalog::result_cap`):
//! arrays lose items from the end, long strings keep their start with a marker. `meta` is a sibling of `data` on
//! the bridge's result line, so no tool's own fields move and an older MCP process simply ignores it.
use serde_json::{json, Map, Value};

/// The smallest string worth cutting (shorter ones are left alone).
const MIN_STRING_CUT: usize = 256;

pub(crate) struct Cut {
    /// JSON paths that lost something, with what they lost.
    pub omitted: Vec<Value>,
}

pub(crate) fn size(value: &Value) -> usize {
    serde_json::to_vec(value).map(|v| v.len()).unwrap_or(0)
}

/// Cuts `value` until its JSON is at most `cap` bytes (UTF-8). Returns what was cut, or `None` when it fit.
pub(crate) fn cap(value: &mut Value, cap: usize) -> Option<Cut> {
    let mut total = size(value);
    if total <= cap {
        return None;
    }
    let mut omitted = Vec::new();
    // Each round removes at least the excess it measured; a few rounds settle the estimate.
    for _ in 0..16 {
        if total <= cap {
            break;
        }
        // A little more than the excess: the markers and counts added cost bytes too.
        let excess = total - cap + 64;
        if cut(value, excess, "$", &mut omitted) == 0 {
            break;
        }
        total = size(value);
    }
    Some(Cut { omitted })
}

/// Removes about `excess` bytes from the largest parts first; returns the bytes removed.
fn cut(value: &mut Value, excess: usize, path: &str, omitted: &mut Vec<Value>) -> usize {
    match value {
        Value::String(text) if text.len() > MIN_STRING_CUT => {
            let keep = text.len().saturating_sub(excess + 48).max(MIN_STRING_CUT / 2);
            if keep >= text.len() {
                return 0;
            }
            let mut end = keep;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let dropped = text.len() - end;
            text.truncate(end);
            text.push_str(&format!("…[truncated {dropped} bytes]"));
            omitted.push(json!({ "path": path, "droppedBytes": dropped }));
            dropped.saturating_sub(32)
        }
        Value::Array(items) => {
            let mut removed = 0;
            let mut dropped = 0;
            // From the end, keeping at least one item (which may then be cut itself).
            while removed < excess && items.len() > 1 {
                let last = items.pop().expect("len > 1");
                removed += size(&last) + 1;
                dropped += 1;
            }
            if dropped > 0 {
                omitted.push(json!({ "path": path, "droppedItems": dropped, "kept": items.len() }));
            }
            if removed < excess {
                if let Some(only) = items.first_mut() {
                    removed += cut(only, excess - removed, &format!("{path}[0]"), omitted);
                }
            }
            removed
        }
        Value::Object(map) => cut_object(map, excess, path, omitted),
        _ => 0,
    }
}

fn cut_object(map: &mut Map<String, Value>, excess: usize, path: &str, omitted: &mut Vec<Value>) -> usize {
    let mut by_size: Vec<(String, usize)> = map.iter().map(|(k, v)| (k.clone(), size(v))).collect();
    by_size.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    let mut removed = 0;
    for (key, _) in by_size {
        if removed >= excess {
            break;
        }
        if let Some(child) = map.get_mut(&key) {
            removed += cut(child, excess - removed, &format!("{path}.{key}"), omitted);
        }
    }
    removed
}

/// A cursor the answer gives for its next page, lifted into `meta.nextCursor`.
fn next_cursor(data: &Value) -> Option<String> {
    ["nextCursor", "next_cursor", "cursor", "nextAfter"]
        .iter()
        .find_map(|k| data.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned))
}

/// The answer's `meta`; cuts `data` to the tool's budget first.
pub(crate) fn finish(tool: &str, request_id: &str, data: &mut Value, extra: &super::Extra) -> Value {
    let budget = super::catalog::result_cap(tool);
    let cut = cap(data, budget);
    let mut meta = json!({
        "tool": tool,
        "truncated": cut.is_some(),
        "bytes": size(data),
        "requestId": request_id,
    });
    if let Some(cursor) = next_cursor(data) {
        meta["nextCursor"] = json!(cursor);
    }
    let next = super::catalog::next(tool);
    if !next.is_empty() {
        meta["nextTools"] = json!(next);
    }
    if let Some(cache) = extra.cache {
        meta["cache"] = json!(cache);
    }
    if let Some(via) = extra.via {
        meta["via"] = json!(via);
    }
    // Where the owner sees this in Penguin: a penguin://open/ link, built only from values that are no secret.
    if let Some(link) = &extra.open {
        meta["openInPenguin"] = json!(link);
    }
    if let Some(cut) = cut {
        meta["limitBytes"] = json!(budget);
        meta["omitted"] = Value::Array(cut.omitted.into_iter().take(20).collect());
        meta["howToPage"] = json!(
            "The answer was cut to fit (see omitted). Ask for less: a narrower filter or time window, a smaller limit / size, or the next page (offset, cursor or nextCursor when the tool takes one)."
        );
    }
    meta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fits_untouched() {
        let mut v = json!({ "items": [1, 2, 3] });
        assert!(cap(&mut v, 1024).is_none());
        assert_eq!(v, json!({ "items": [1, 2, 3] }));
    }

    #[test]
    fn arrays_lose_items_from_the_end() {
        let items: Vec<Value> = (0..1000).map(|i| json!({ "i": i, "text": "x".repeat(100) })).collect();
        let mut v = json!({ "total": 1000, "items": items });
        let cut = cap(&mut v, 10_000).expect("cut");
        assert!(size(&v) <= 10_000, "{} bytes", size(&v));
        let kept = v["items"].as_array().unwrap();
        assert!(kept.len() > 10 && kept.len() < 1000);
        assert_eq!(kept[0]["i"], 0, "the start is kept");
        assert_eq!(v["total"], 1000, "other fields stay");
        assert_eq!(cut.omitted[0]["path"], "$.items");
    }

    #[test]
    fn long_strings_keep_their_start_and_a_marker_on_a_char_boundary() {
        let mut v = json!({ "console": "日志".repeat(100_000) });
        cap(&mut v, 4096).expect("cut");
        assert!(size(&v) <= 4096);
        let text = v["console"].as_str().unwrap();
        assert!(text.starts_with("日志日志"));
        assert!(text.contains("…[truncated "));
    }

    #[test]
    fn a_single_huge_item_is_cut_inside() {
        let mut v = json!([{ "body": "y".repeat(50_000) }]);
        cap(&mut v, 2000).expect("cut");
        assert!(size(&v) <= 2000);
        assert_eq!(v.as_array().unwrap().len(), 1);
    }

    #[test]
    fn meta_says_what_happened() {
        let mut v = json!({ "logs": (0..20_000).map(|i| json!(i)).collect::<Vec<_>>(), "nextCursor": "c-1" });
        let extra = super::super::Extra { cache: Some("miss"), open: Some("penguin://open/sls?logstore=a".into()), via: Some("platform") };
        let meta = finish("sls_logs", "m1-1", &mut v, &extra);
        assert_eq!(meta["tool"], "sls_logs");
        assert_eq!(meta["requestId"], "m1-1");
        assert_eq!(meta["truncated"], false);
        assert_eq!(meta["nextCursor"], "c-1");
        assert_eq!(meta["cache"], "miss");
        assert_eq!(meta["via"], "platform");
        assert_eq!(meta["openInPenguin"], "penguin://open/sls?logstore=a");
        assert!(meta["nextTools"].as_array().is_some_and(|n| !n.is_empty()));
        let mut big = Value::String("z".repeat(super::super::catalog::DEFAULT_RESULT_CAP + 10));
        let meta = finish("sls_logs", "m1-2", &mut big, &Default::default());
        // The direct way is not said.
        assert!(meta.get("via").is_none());
        assert_eq!(meta["truncated"], true);
        assert!(meta["bytes"].as_u64().unwrap() as usize <= super::super::catalog::DEFAULT_RESULT_CAP);
        assert!(meta["howToPage"].is_string());
    }
}
