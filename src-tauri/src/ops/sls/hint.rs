//! A search that matched nothing because it named an empty field. SLS's Kubernetes collector fills `_name_` fields
//! (`_container_name_`, `_pod_name_`, `_namespace_`…) as tags on some logstores: the field is indexed but empty in
//! every log, `__tag__:_name_` holds the value (CP UAT 2026-11-29, m42556-7: `_container_name_` 0 logs,
//! `__tag__:_container_name_` 14,006 of 16,598 in the same minute). One extra histogram says so, and the query to use.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::{histogram, split_query, Search, Target};

/// A `_name_` field term: not after a word character, `:` or `.` (so not `__tag__:_name_`, `__source__`, `a_b_`).
static NAME_TERM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|[^\w:.])(_[A-Za-z0-9][A-Za-z0-9_]*_)\s*:").expect("name term"));

/// The query with each `_name_:` term of its search part asked of the tag `__tag__:_name_:` instead, and those names;
/// `None` when it has no such term (quoted text is left alone).
pub fn tag_swap(query: &str) -> Option<(String, Vec<String>)> {
    let (search, _) = split_query(query);
    // Quoted text blanked byte for byte, so a match's place is its place in `query`.
    let mut quote: Option<char> = None;
    let mut blank = String::with_capacity(search.len());
    for c in search.chars() {
        let hidden = quote.is_some() || c == '"' || c == '\'';
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            _ => {}
        }
        if hidden {
            blank.extend(std::iter::repeat_n(' ', c.len_utf8()));
        } else {
            blank.push(c);
        }
    }
    let mut out = String::with_capacity(query.len() + 16);
    let (mut names, mut last) = (Vec::new(), 0);
    for c in NAME_TERM.captures_iter(&blank) {
        let name = c.get(1).expect("group");
        out.push_str(&query[last..name.start()]);
        out.push_str("__tag__:");
        last = name.start();
        if !names.iter().any(|n| n == name.as_str()) {
            names.push(name.as_str().to_owned());
        }
    }
    if names.is_empty() {
        return None;
    }
    out.push_str(&query[last..]);
    Some((out, names))
}

/// For a search that matched nothing: the same search on the tags, when that finds logs (a failed read: no hint).
pub async fn empty_hint(t: &Target, s: &Search<'_>) -> Option<Value> {
    let (query, fields) = tag_swap(s.query?)?;
    let count = histogram(t, &Search { query: Some(&query), ..*s }).await.ok()?.total;
    if count == 0 {
        return None;
    }
    let named = |prefix: &str| fields.iter().map(|f| format!("`{prefix}{f}`")).collect::<Vec<_>>().join("、");
    Some(json!({
        "fields": fields,
        "query": query,
        "count": count,
        "zh": format!("{} 在这段时间查不到日志（0 条），改用 {} 有 {count} 条", named(""), named("__tag__:")),
        "en": format!("{} matched no logs in this range (0); as {} the same search finds {count}", named("").replace('、', ", "), named("__tag__:").replace('、', ", ")),
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::{Search, Target};
    use super::*;
    use crate::ops::http::mock::{serve, Req, Resp};

    #[test]
    fn a_name_term_is_asked_of_its_tag_and_nothing_else_changes() {
        let swap = |q: &str| tag_swap(q);
        assert_eq!(
            swap("_container_name_: ccms-rust-scheduler and level: error"),
            Some(("__tag__:_container_name_: ccms-rust-scheduler and level: error".to_owned(), vec!["_container_name_".to_owned()]))
        );
        assert_eq!(
            swap("(_pod_name_ : a or not _namespace_:b) | select count(*) as n where \"_pod_name_\" <> ''"),
            Some(("(__tag__:_pod_name_ : a or not __tag__:_namespace_:b) | select count(*) as n where \"_pod_name_\" <> ''".to_owned(), vec!["_pod_name_".to_owned(), "_namespace_".to_owned()]))
        );
        // Already a tag, a system field, a plain field, or only inside quotes: nothing to suggest.
        for q in ["__tag__:_container_name_: x", "__source__: 10.0.0.1", "level: error", "\"_container_name_: x\" and 名字: 值", "*", "a_b_: x"] {
            assert_eq!(swap(q), None, "{q}");
        }
        // Quoted text before the term (any width) keeps the term in place.
        assert_eq!(swap("\"日志 a\" and _container_name_: x").unwrap().0, "\"日志 a\" and __tag__:_container_name_: x");
    }

    fn q(req: &Req) -> String {
        url::form_urlencoded::parse(req.path.split_once('?').map_or("", |(_, q)| q).as_bytes()).find(|(k, _)| k == "query").map(|(_, v)| v.into_owned()).unwrap_or_default()
    }

    #[tokio::test]
    async fn an_empty_name_field_search_says_how_many_its_tag_finds() {
        let mock = serve(|req| {
            let count = if q(req).starts_with("__tag__:_container_name_: ccms-rust-scheduler") { 14006 } else { 0 };
            Resp::json(200, json!([{ "from": 1, "to": 61, "count": count, "progress": "Complete" }])).with("x-log-progress", "Complete")
        })
        .await;
        let t = Target::at(&mock.url, None, None);
        let s = |query| Search { project: "demo-project", logstore: "app-log", from: 1, to: 61, query: Some(query), topic: None };
        let hint = empty_hint(&t, &s("_container_name_: ccms-rust-scheduler")).await.unwrap();
        assert_eq!(hint["query"], json!("__tag__:_container_name_: ccms-rust-scheduler"));
        assert_eq!((hint["count"].clone(), hint["fields"].clone()), (json!(14006), json!(["_container_name_"])));
        assert_eq!(hint["zh"], json!("`_container_name_` 在这段时间查不到日志（0 条），改用 `__tag__:_container_name_` 有 14006 条"));
        assert!(hint["en"].as_str().unwrap().contains("14006"));
        // The tag finds nothing either, or the query names no `_name_` field: no hint, and no extra read for the latter.
        assert!(empty_hint(&t, &s("_container_name_: other")).await.is_none());
        let before = mock.requests().len();
        assert!(empty_hint(&t, &s("level: error")).await.is_none());
        assert_eq!(mock.requests().len(), before);
    }
}
