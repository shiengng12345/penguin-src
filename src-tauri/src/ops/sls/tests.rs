//! SLS against the in-repo mock server only: the signature, each read call's exact request and its mapping, the
//! argument checks (names, range, query, context bounds), ANSI stripping, error words, and that only GET goes out.
use serde_json::json;

use super::*;
use crate::ops::http::mock::{serve, Req, Resp};

/// Alibaba's own example (SLS API reference › Request signatures, the PutLogs sample): its string-to-sign with the
/// documented AccessKeySecret signs to the documented `XWLGYHGg2F2hcfxWxMLiNk…` (the page masks the last characters).
#[test]
fn the_documented_signature_example_is_reproduced() {
    let headers = [("x-log-apiversion", "0.6.0"), ("x-log-signaturemethod", "hmac-sha1"), ("x-log-bodyrawsize", "50"), ("x-log-compresstype", "lz4"), ("Content-Length", "52")];
    let to_sign = string_to_sign("POST", "1DD45FA4A70A9300CC9FE7305AF2C494", "application/x-protobuf", "Mon, 09 Nov 2015 06:03:03 GMT", &headers, "/logstores/test-logstore", &[]);
    assert_eq!(
        to_sign,
        "POST\n1DD45FA4A70A9300CC9FE7305AF2C494\napplication/x-protobuf\nMon, 09 Nov 2015 06:03:03 GMT\nx-log-apiversion:0.6.0\nx-log-bodyrawsize:50\nx-log-compresstype:lz4\nx-log-signaturemethod:hmac-sha1\n/logstores/test-logstore"
    );
    let signed = signature("4fdO2fTDDnZPU/L7CHNdemB2Nsk=", &to_sign);
    assert!(signed.starts_with("XWLGYHGg2F2hcfxWxMLiNk"), "{signed}");
    assert_eq!(signed, "XWLGYHGg2F2hcfxWxMLiNkGki6g=");
}

#[test]
fn a_get_signs_sorted_log_headers_sorted_raw_query_and_the_sts_header() {
    let headers = [("x-log-signaturemethod", "hmac-sha1"), ("X-Log-ApiVersion", "0.6.0"), ("x-acs-security-token", "sts"), ("x-log-bodyrawsize", "0"), ("Host", "ignored")];
    let query = [("type", "log"), ("query", "level: ERROR and \"a b\""), ("from", "1"), ("to", "2"), ("line", "10")];
    let to_sign = string_to_sign("GET", "", "", "Mon, 09 Nov 2015 06:11:16 GMT", &headers, "/logstores/app", &query);
    assert_eq!(
        to_sign,
        "GET\n\n\nMon, 09 Nov 2015 06:11:16 GMT\nx-acs-security-token:sts\nx-log-apiversion:0.6.0\nx-log-bodyrawsize:0\nx-log-signaturemethod:hmac-sha1\n/logstores/app?from=1&line=10&query=level: ERROR and \"a b\"&to=2&type=log"
    );
    // The documented ListLogStores string-to-sign shape (empty value kept).
    let listed = string_to_sign("GET", "", "", "Mon, 09 Nov 2015 06:11:16 GMT", &[("x-log-apiversion", "0.6.0"), ("x-log-bodyrawsize", "0"), ("x-log-signaturemethod", "hmac-sha1")], "/logstores", &[("size", "1000"), ("offset", "0"), ("logstoreName", "")]);
    assert!(listed.ends_with("x-log-signaturemethod:hmac-sha1\n/logstores?logstoreName=&offset=0&size=1000"), "{listed}");
}

/// The mock: answers each SLS read by path and `type`, and checks every request is a signed GET.
fn answer(req: &Req) -> Resp {
    let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
    let has = |s: &str| query.split('&').any(|p| p == s);
    match path {
        "/" => Resp::json(200, json!({ "count": 1, "total": 3, "projects": [{ "projectName": "demo-project", "description": "d", "region": "ap-southeast-1", "status": "Normal", "owner": "1234" }] })),
        "/logstores" => Resp::json(200, json!({ "count": 2, "total": 2, "logstores": ["app-log", "nginx"] })),
        "/logstores/no-index/index" => Resp::json(400, json!({ "errorCode": "IndexConfigNotExist", "errorMessage": "index config doesn't exist" })),
        "/logstores/app-log/index" => Resp::json(200, json!({
            "line": { "token": [","], "caseSensitive": false },
            "keys": {
                "level": { "type": "text", "alias": "", "token": [","] },
                "cost": { "type": "long", "alias": "duration" },
                "body": { "type": "json", "json_keys": { "user": { "type": "text" }, "ms": { "type": "double" } } },
            },
        })),
        "/logstores/app-log" if has("type=histogram") => Resp::json(200, json!([
            { "from": 1_700_000_000, "to": 1_700_001_800, "count": 3, "progress": "Complete" },
            { "from": 1_700_001_800, "to": 1_700_003_600, "count": 4, "progress": "Incomplete" },
        ]))
        .with("x-log-progress", "Incomplete")
        .with("x-log-count", "7"),
        "/logstores/app-log" if has("type=log") && query.contains("select") => Resp::json(200, json!([
            { "v": "ERROR", "n": "5", "__time__": "0", "__source__": "" },
            { "v": null, "n": 2 },
        ]))
        .with("x-log-progress", "Complete"),
        "/logstores/app-log" if has("type=log") => Resp::json(200, json!([{
            "__time__": "1700000100",
            "__time_ns_part__": "5",
            "__source__": "10.0.0.1",
            "__topic__": "",
            "__tag__:__hostname__": "pod-1",
            "__tag__:__pack_id__": "8F3B6A2C1D0E4F57-1",
            "__pack_meta__": "0|MTU1NTg4MjE5MzY4ODA0NjM2Mg==|2|1",
            "level": "ERROR",
            "message": "\u{1b}[31mboom\u{1b}[0m at \u{1b}[1;33mline\u{1b}[0m",
        }]))
        .with("x-log-progress", "Complete")
        .with("x-log-count", "1")
        .with("x-log-processed-rows", "1200")
        .with("x-log-elapsed-millisecond", "15"),
        "/logstores/app-log" if has("type=context_log") => Resp::json(200, json!({
            "logs": [{ "__index_number__": "-1", "message": "before" }, { "__index_number__": "0", "message": "it" }, { "__index_number__": "1", "message": "after" }],
            "back_lines": 1,
            "forward_lines": 1,
            "progress": "Complete",
            "total_lines": 3,
        })),
        "/logstores/bad-key" => Resp::json(401, json!({ "errorCode": "SignatureNotMatch", "errorMessage": "signature 6Z… not match" })),
        "/logstores/busy" => Resp::json(403, json!({ "errorCode": "ReadQuotaExceed", "errorMessage": "Read quota exceed" })),
        "/logstores/bad-query" => Resp::json(400, json!({ "errorCode": "QueryParseError", "errorMessage": format!("line 1:5: mismatched input{}", " x".repeat(200)) })).with("x-log-requestid", "6578ABCDEF0123456789ABCD"),
        _ => Resp::json(404, json!({ "errorCode": "LogStoreNotExist", "errorMessage": "logstore does not exist" })),
    }
}

fn assert_signed_get(req: &Req, token: Option<&str>) {
    assert_eq!(req.method, "GET", "{req:?}");
    assert!(req.body.is_empty());
    assert_eq!(req.header("x-log-apiversion"), Some("0.6.0"));
    assert_eq!(req.header("x-log-signaturemethod"), Some("hmac-sha1"));
    assert_eq!(req.header("x-log-bodyrawsize"), Some("0"));
    assert_eq!(req.header("x-acs-security-token"), token);
    let date = req.header("date").unwrap();
    assert!(date.ends_with(" GMT"), "{date}");
    // The signature the server would compute from what it received.
    let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
    let decoded: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
    let pairs: Vec<(&str, &str)> = decoded.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let headers: Vec<(&str, &str)> = req.headers.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let expected = format!("LOG test-key-id:{}", signature("test-key-secret", &string_to_sign("GET", "", "", date, &headers, path, &pairs)));
    assert_eq!(req.header("authorization"), Some(expected.as_str()));
}

fn search<'a>(logstore: &'a str, query: Option<&'a str>) -> Search<'a> {
    Search { project: "demo-project", logstore, from: 1_700_000_000, to: 1_700_003_600, query, topic: None }
}

#[tokio::test]
async fn each_read_sends_its_exact_signed_get_and_maps_the_answer() {
    let mock = serve(answer).await;
    let t = Target::at(&mock.url, Some("sts-token"), Some("demo-project"));

    let projects = projects(&t, Some("Demo"), None, Some(1)).await.unwrap();
    assert_eq!(projects, Projects { total: 3, projects: vec![Project { name: "demo-project".into(), description: "d".into(), region: "ap-southeast-1".into(), status: "Normal".into() }], default_project: Some("demo-project".into()) });
    let stores = logstores(&t, "demo-project", None, Some(10), Some(20)).await.unwrap();
    assert_eq!(stores.logstores, vec!["app-log", "nginx"]);
    let index = index(&t, "demo-project", "app-log").await.unwrap();
    assert!(index.full_text);
    let names: Vec<(&str, &str)> = index.fields.iter().map(|f| (f.name.as_str(), f.kind.as_str())).collect();
    assert_eq!(names, vec![("body", "json"), ("cost", "long"), ("level", "text")]);
    assert_eq!(index.fields[0].json_keys.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), vec!["body.ms", "body.user"]);
    assert_eq!(index.fields[1].alias.as_deref(), Some("duration"));

    let histogram = histogram(&t, &Search { topic: Some("t1"), ..search("app-log", Some("level: ERROR")) }).await.unwrap();
    assert_eq!((histogram.total, histogram.complete, histogram.buckets.len()), (7, false, 2));
    assert!(histogram.buckets[0].complete && !histogram.buckets[1].complete);

    let logs = logs(&t, &search("app-log", None), Some(20), Some(40), true).await.unwrap();
    assert_eq!((logs.count, logs.complete, logs.processed_rows, logs.elapsed_ms), (1, true, Some(1200), Some(15)));
    let log = &logs.logs[0];
    assert_eq!((log.time, log.source.as_deref(), log.pack_id.as_deref()), (Some(1_700_000_100), Some("10.0.0.1"), Some("8F3B6A2C1D0E4F57-1")));
    assert_eq!(log.pack_meta.as_deref(), Some("0|MTU1NTg4MjE5MzY4ODA0NjM2Mg==|2|1"));
    assert_eq!(log.fields["message"], json!("boom at line"), "ANSI colours taken out");
    assert_eq!(log.tags["__hostname__"], json!("pod-1"));
    assert!(!log.fields.contains_key("__time_ns_part__") && !log.fields.contains_key("__tag__:__pack_id__"));

    let values = field_values(&t, &search("app-log", Some("level: ERROR")), "level").await.unwrap();
    assert_eq!(values.values, vec![FieldValue { value: Some("ERROR".into()), count: 5 }, FieldValue { value: None, count: 2 }]);

    let around = context(&t, "demo-project", "app-log", "8F3B6A2C1D0E4F57-1", "0|MTU1NTg4MjE5MzY4ODA0NjM2Mg==|2|1", 1, 1).await.unwrap();
    assert_eq!(around.logs.iter().map(|l| l.index.unwrap()).collect::<Vec<_>>(), vec![-1, 0, 1]);
    assert!(around.complete && around.back_lines == 1 && around.forward_lines == 1);

    let sent = mock.requests();
    for req in &sent {
        assert_signed_get(req, Some("sts-token"));
    }
    let query_of = |i: usize| -> Vec<(String, String)> { url::form_urlencoded::parse(sent[i].path.split_once('?').map(|(_, q)| q).unwrap_or("").as_bytes()).into_owned().collect() };
    let kv = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<Vec<_>>();
    assert_eq!(sent[0].path.split('?').next(), Some("/"));
    assert_eq!(query_of(0), kv(&[("offset", "0"), ("size", "1"), ("projectName", "demo")]));
    assert_eq!(query_of(1), kv(&[("offset", "10"), ("size", "20")]));
    assert_eq!(sent[2].path, "/logstores/app-log/index");
    assert_eq!(query_of(3), kv(&[("type", "histogram"), ("from", "1700000000"), ("to", "1700003600"), ("query", "level: ERROR"), ("topic", "t1")]));
    assert_eq!(query_of(4), kv(&[("type", "log"), ("from", "1700000000"), ("to", "1700003600"), ("query", "* | with_pack_meta"), ("line", "20"), ("offset", "40"), ("reverse", "true"), ("powerSql", "false")]));
    assert_eq!(query_of(5)[3], ("query".to_owned(), "level: ERROR | select \"level\" as v, count(*) as n group by v order by n desc limit 10".to_owned()));
    assert_eq!(query_of(6), kv(&[("type", "context_log"), ("pack_id", "8F3B6A2C1D0E4F57-1"), ("pack_meta", "0|MTU1NTg4MjE5MzY4ODA0NjM2Mg==|2|1"), ("back_lines", "1"), ("forward_lines", "1")]));
    // No STS token: no header.
    let plain = Target::at(&mock.url, None, None);
    check(&plain).await.unwrap();
    assert_signed_get(mock.requests().last().unwrap(), None);
}

#[test]
fn project_calls_go_to_the_project_sub_domain_of_the_endpoint() {
    let settings = Settings { endpoint: "ap-southeast-1.log.aliyuncs.com".into(), region: None, default_project: None }.checked().unwrap();
    let t = Target::new(&settings, "id".into(), Zeroizing::new("s".into()), None).unwrap();
    assert_eq!(t.url(None, "/").as_str(), "https://ap-southeast-1.log.aliyuncs.com/");
    assert_eq!(t.url(Some("demo-project"), "/logstores/app-log").as_str(), "https://demo-project.ap-southeast-1.log.aliyuncs.com/logstores/app-log");
    assert_eq!(t.project(None).unwrap_err().code, "INVALID_ARGS", "no project is assumed without a default");
}

/// A logstore Settings › 站点与环境 keeps in another region is read through that region's endpoint, with the same key;
/// one in the connected region, or with no region stored, through the connected endpoint.
#[test]
fn a_logstore_kept_in_another_region_is_read_at_that_regions_endpoint() {
    let at = |endpoint: &str, region: Option<&str>| {
        let settings = Settings { endpoint: endpoint.into(), region: region.map(str::to_owned), default_project: None }.checked().unwrap();
        Target::new(&settings, "id".into(), Zeroizing::new("s".into()), None).unwrap()
    };
    let here = at("ap-southeast-1.log.aliyuncs.com", None);
    let away = here.elsewhere(Some("us-west-1")).expect("another region");
    assert_eq!(away.url(Some("demo-project"), "/logstores/app-log").as_str(), "https://demo-project.us-west-1.log.aliyuncs.com/logstores/app-log");
    assert!(away.cache_identity() != here.cache_identity(), "its answers are cached apart");
    assert!(here.elsewhere(Some("ap-southeast-1")).is_none(), "the connected region");
    assert!(here.elsewhere(None).is_none(), "a region not stored");
    assert!(here.elsewhere(Some("../x")).is_none(), "never a host made of a bad name");
    // An endpoint whose region is not known (a custom one, no region set): the logstore's own region is used.
    assert!(at("custom.sls.aliyuncs.com", None).elsewhere(Some("us-west-1")).is_some());
    // An intranet endpoint names its region: a logstore of that region stays on it, another goes to its own.
    assert!(at("ap-southeast-1-intranet.log.aliyuncs.com", None).elsewhere(Some("ap-southeast-1")).is_none());
    assert!(at("ap-southeast-1-intranet.log.aliyuncs.com", None).elsewhere(Some("us-west-1")).is_some());
    assert!(at("ap-southeast-1-intranet.log.aliyuncs.com", Some("ap-southeast-1")).elsewhere(Some("us-west-1")).is_some());
}

#[test]
fn settings_take_an_https_aliyun_endpoint_or_derive_it_from_the_region() {
    let ok = |endpoint: &str, region: Option<&str>| Settings { endpoint: endpoint.into(), region: region.map(str::to_owned), default_project: Some(" demo-project ".into()) }.checked();
    assert_eq!(ok("", Some("AP-Southeast-1")).unwrap(), Settings { endpoint: "ap-southeast-1.log.aliyuncs.com".into(), region: Some("ap-southeast-1".into()), default_project: Some("demo-project".into()) });
    assert_eq!(ok("https://cn-hangzhou-intranet.log.aliyuncs.com/", None).unwrap().endpoint, "cn-hangzhou-intranet.log.aliyuncs.com");
    assert_eq!(ok("ap-southeast-1.sls.aliyuncs.com", None).unwrap().address(), "https://ap-southeast-1.sls.aliyuncs.com");
    for bad in ["http://ap-southeast-1.log.aliyuncs.com", "evil.example.com", "log.aliyuncs.com", "a.log.aliyuncs.com.evil.com", "a.log.aliyuncs.com:8443", "a.log.aliyuncs.com/x", "user@a.log.aliyuncs.com", ""] {
        assert!(ok(bad, None).is_err(), "{bad}");
    }
    assert!(ok("", Some("bad region!")).is_err());
    assert!(Settings { endpoint: "a.log.aliyuncs.com".into(), region: None, default_project: Some("Bad_Project".into()) }.checked().is_err());
}

#[test]
fn names_ranges_topics_and_context_bounds_are_checked() {
    for good in ["demo-project", "ab", "a1-b2"] {
        assert!(check_name("project", good).is_ok(), "{good}");
    }
    for bad in ["a", "Demo", "-a", "a-", "a_b", "a/b", "a.b", &"x".repeat(64)] {
        assert!(check_name("project", bad).is_err(), "{bad}");
    }
    assert!(check_name("logstore", "app_log").is_ok());
    // Any length, as the console: a year back is fine.
    assert!(check_range(100, 100 + 400 * 86_400).is_ok());
    for (from, to) in [(100, 100), (200, 100), (-1, 5)] {
        assert!(check_range(from, to).is_err(), "{from}..{to}");
    }
    assert!(check_topic(Some("a\nb")).is_err());
}

#[tokio::test]
async fn bad_arguments_never_reach_sls() {
    let mock = serve(answer).await;
    let t = Target::at(&mock.url, None, None);
    assert!(logs(&t, &search("app-log", None), Some(101), None, false).await.is_err());
    assert!(logs(&t, &search("app-log", None), Some(0), None, false).await.is_err());
    assert!(logs(&t, &Search { to: 1_699_999_999, ..search("app-log", None) }, None, None, false).await.is_err());
    assert!(histogram(&t, &search("App-Log", None)).await.is_err());
    assert!(projects(&t, None, None, Some(501)).await.is_err());
    assert!(projects(&t, Some("a&b=c"), None, None).await.is_err());
    let pack = ("8F3B6A2C1D0E4F57-1", "0|x|2|1");
    for (back, forward) in [(101, 0), (0, 101), (0, 0)] {
        assert!(context(&t, "demo-project", "app-log", pack.0, pack.1, back, forward).await.is_err(), "{back}/{forward}");
    }
    assert!(context(&t, "demo-project", "app-log", "a b", pack.1, 1, 1).await.is_err());
    assert!(context(&t, "demo-project", "app-log", pack.0, "", 1, 1).await.is_err());
    assert!(field_values(&t, &search("app-log", Some("* | select 1")), "level").await.is_err());
    assert!(mock.requests().is_empty());
}

#[test]
fn queries_only_read() {
    for ok in ["", "*", "level: ERROR and not \"a|b\"", "* | select count(*) as n", "* | SELECT \"delete\", 'drop table' FROM log", "* | with t as (select 1) select * from t"] {
        assert!(check_query(ok).is_ok(), "{ok}");
    }
    for bad in ["* | insert into x select 1", "* | delete from log", "* | select 1; drop table x", "* | drop table x", "* | update x set a=1", "* | create table t (a int)", "a\nb", &"x".repeat(MAX_QUERY + 1)] {
        assert!(check_query(bad).is_err(), "{bad}");
    }
}

#[test]
fn the_field_distribution_query_is_built_and_escaped_here() {
    assert_eq!(field_values_query(None, "level").unwrap(), "* | select \"level\" as v, count(*) as n group by v order by n desc limit 10");
    assert_eq!(field_values_query(Some(" status: 500 "), "__tag__:__hostname__").unwrap(), "status: 500 | select \"__tag__:__hostname__\" as v, count(*) as n group by v order by n desc limit 10");
    // A quote in the field name cannot close the identifier and inject SQL.
    assert_eq!(field_values_query(None, "a\" as v from log; drop table x --").unwrap(), "* | select \"a\"\" as v from log; drop table x --\" as v, count(*) as n group by v order by n desc limit 10");
    for (query, field) in [(Some("* | select 1"), "level"), (None, ""), (None, "a\nb"), (Some("* | delete from log"), "level")] {
        assert!(field_values_query(query, field).is_err(), "{query:?} {field:?}");
    }
}

#[test]
fn ansi_escapes_are_taken_out() {
    assert_eq!(strip_ansi("plain"), "plain");
    assert!(matches!(strip_ansi("plain"), Cow::Borrowed(_)));
    assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m \u{1b}[1;38;5;208morange\u{1b}[m"), "red orange");
    assert_eq!(strip_ansi("a\u{1b}[2Kb\u{1b}c"), "abc");
    assert_eq!(strip_ansi("cut \u{1b}[31"), "cut ");
}

#[tokio::test]
async fn sls_errors_come_back_in_the_owners_words() {
    let mock = serve(answer).await;
    let t = Target::at(&mock.url, None, None);
    let error = |r: Result<Index, BridgeError>| r.unwrap_err();
    let e = error(index(&t, "demo-project", "no-index").await);
    assert_eq!(e.code, "NO_INDEX");
    assert!(e.message_zh.contains("没有开索引"), "{}", e.message_zh);
    let e = logs(&t, &search("bad-key", None), None, None, false).await.unwrap_err();
    assert_eq!(e.code, "CREDENTIALS_REJECTED");
    assert!(e.message_zh.contains("AccessKey"), "{}", e.message_zh);
    assert_eq!(logs(&t, &search("busy", None), None, None, false).await.unwrap_err().code, "TOO_FREQUENT");
    let e = logs(&t, &search("bad-query", None), None, None, false).await.unwrap_err();
    assert_eq!(e.code, "QUERY_ERROR");
    assert!(e.message_zh.contains("查询语句写错了") && e.message_zh.contains("mismatched input"), "{}", e.message_zh);
    // CP UAT 2026-11-29 #18: where SLS says it went wrong, and its request id, stay in the answer (even past the cut).
    assert!(e.message_zh.ends_with("（第 1 行第 5 列；SLS 请求 ID：6578ABCDEF0123456789ABCD）"), "{}", e.message_zh);
    assert!(e.message_en.ends_with("(line 1, column 5; SLS request id 6578ABCDEF0123456789ABCD)"), "{}", e.message_en);
    assert_eq!(error(index(&t, "demo-project", "gone").await).code, "NOT_FOUND");
    for (code, word) in [("Unauthorized", "CREDENTIALS_REJECTED"), ("ProjectNotExist", "NOT_FOUND"), ("SecurityTokenExpired", "CREDENTIALS_REJECTED"), ("RequestTimeExpired", "CLOCK_SKEW"), ("ExceedQuota", "TOO_FREQUENT"), ("InternalServerError", "SERVER_ERROR"), ("Weird", "FAILED")] {
        let status = if code == "InternalServerError" { 500 } else { 400 };
        assert_eq!(sls_error(status, &json!({ "errorCode": code, "errorMessage": "m" }).to_string()).code, word, "{code}");
    }
    // Nothing secret in a message: the signature text SLS echoes is scrubbed like any reason, and keys never appear.
    let e = sls_error(401, &json!({ "errorCode": "SignatureNotMatch", "errorMessage": "x".repeat(1000) }).to_string());
    assert!(e.message_en.len() < 600 && !e.message_en.contains("test-key-secret"));
}

#[tokio::test]
async fn a_timeout_or_dead_endpoint_says_so() {
    // Nothing listens on this port.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let error = check(&Target::at(&url, None, None)).await.unwrap_err();
    assert_eq!(error.code, "UNREACHABLE");
    assert!(!error.message_en.contains("test-key"));
}

/// Read only, by construction: the module has one way out, a GET (`get`), and no other verb or body anywhere.
#[test]
fn the_module_can_only_send_get() {
    let source = include_str!("mod.rs");
    let code: String = source.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    for forbidden in [".post(", ".put(", ".patch(", ".delete(", ".request(", "Method::", ".body(", ".json("] {
        assert!(!code.contains(forbidden), "{forbidden} in ops/sls/mod.rs");
    }
    assert_eq!(code.matches("http::client()").count(), 1, "one way out");
    assert!(code.contains("http::client().get("));
    assert_eq!(VERB, "GET");
}

/// A raw search asks for the pack meta (what sls_context needs); an analytic query is sent as written.
#[tokio::test]
async fn a_raw_log_search_asks_sls_for_the_pack_meta() {
    let mock = serve(answer).await;
    let t = Target::at(&mock.url, None, Some("demo-project"));
    logs(&t, &search("app-log", Some("level: ERROR and \"a|b\"")), Some(10), None, false).await.unwrap();
    logs(&t, &search("app-log", Some("level: ERROR | select count(*) as n")), Some(10), None, false).await.unwrap();
    let sent: Vec<String> = mock.requests().iter().map(|r| url::form_urlencoded::parse(r.path.split_once('?').unwrap().1.as_bytes()).find(|(k, _)| k == "query").unwrap().1.into_owned()).collect();
    assert_eq!(sent, vec!["level: ERROR and \"a|b\" | with_pack_meta", "level: ERROR | select count(*) as n limit 0,11"], "SQL pages by its own LIMIT");
}

mod insight_tests {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::{json, Value};

    use super::super::insight::*;
    use super::super::*;
    use crate::ops::http::mock::{serve, serve_slow, Mock, Req, Resp};

    fn q(req: &Req, key: &str) -> String {
        url::form_urlencoded::parse(req.path.split_once('?').map_or("", |(_, q)| q).as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned()).unwrap_or_default()
    }

    /// 250 error logs over three message shapes; SQL answers for the summary.
    fn answer(req: &Req) -> Resp {
        let path = req.path.split('?').next().unwrap_or("");
        let query = q(req, "query");
        match path {
            "/logstores/app-log/index" => Resp::json(200, json!({ "line": {}, "keys": { "level": { "type": "text" }, "content": { "type": "text" }, "_pod_name_": { "type": "text" }, "cost": { "type": "long" } } })),
            "/logstores/bare/index" => Resp::json(200, json!({ "keys": { "cost": { "type": "long" } } })),
            "/logstores/app-log" if q(req, "type") == "histogram" => {
                let n = if q(req, "from") == "1699996400" { 40 } else { 250 };
                Resp::json(200, json!([{ "from": 1, "to": 2, "count": n, "progress": "Complete" }])).with("x-log-progress", "Complete")
            }
            "/logstores/app-log" if query.ends_with("| select count(*) as n") => Resp::json(200, json!([{ "n": "250" }])).with("x-log-progress", "Complete").with("x-log-processed-rows", "90000"),
            // Like SLS: `first` / `last` are reserved words, so an alias named so is a syntax error (CP UAT, 2026-11-29).
            "/logstores/app-log" if query.contains(" as first,") || query.contains(" as last ") => {
                Resp::json(400, json!({ "errorCode": "ParameterInvalid", "errorMessage": "line 1:120: mismatched input 'first'. Expecting: <identifier>" }))
            }
            "/logstores/app-log" if query.contains("group by g") => Resp::json(200, json!([
                { "g": "api-7f9c-1", "n": "200", "first_seen": "1700000100", "last_seen": "1700003000" },
                { "g": "api-7f9c-2", "n": 50, "first_seen": 1_700_000_200, "last_seen": 1_700_003_500 },
            ]))
            .with("x-log-progress", "Complete"),
            "/logstores/app-log" => {
                let offset: usize = q(req, "offset").parse().unwrap_or(0);
                let baseline = q(req, "from") == "1699996400";
                let total = if baseline { 40 } else { 250 };
                let logs: Vec<Value> = (offset..total.min(offset + 100))
                    .map(|i| {
                        let content = match (i % 5, baseline) {
                            (0, false) => format!("\u{1b}[31mtimeout calling 10.0.{}.7:8080 after {i} ms\u{1b}[0m token=supersecretvalue123", i % 9),
                            (1, false) => format!("order {:08x}-1111-2222-3333-444455556666 failed: \"card {i} declined\"", i),
                            _ => format!("user {i} not found in cache 0xdeadbeef{i}"),
                        };
                        json!({ "__time__": (1_700_000_000 + i).to_string(), "content": content, "level": "ERROR", "_pod_name_": "api-7f9c-1" })
                    })
                    .collect();
                Resp::json(200, json!(logs)).with("x-log-progress", "Complete")
            }
            _ => Resp::json(404, json!({ "errorCode": "LogStoreNotExist", "errorMessage": "no" })),
        }
    }

    fn at<'a>(logstore: &'a str) -> Where<'a> {
        Where { project: "demo-project", logstore, from: 1_700_000_000, to: 1_700_003_600 }
    }

    #[test]
    fn messages_normalize_to_signatures() {
        assert_eq!(pattern_of("timeout calling 10.0.3.7:8080 after 1532 ms"), "timeout calling <ip> after <n> ms");
        assert_eq!(pattern_of("order 0000002a-1111-2222-3333-444455556666 failed: \"card 7 declined\" id=0x1f deadbeef42 1700000000"), "order <uuid> failed: <str> id=<hex> <hex> <n>");
        assert_eq!(pattern_of("  a\t\tb \u{1b}[31mc\u{1b}[0m  "), "a b c");
        assert!(pattern_of(&"x ".repeat(400)).chars().count() <= 301);
        let long = format!("\u{1b}[1m{}", "é".repeat(3000));
        let s = sample_text(&long);
        assert!(s.len() <= 2 * 1024 + 3 && !s.contains('\u{1b}'));
        assert_eq!(sample_text("password=hunter2 ok"), "password=[redacted] ok");
    }

    /// CP UAT 2026-11-29 #40: 1,950 different NestJS JSON lines folded into one `<str>` pattern (every value is a
    /// quoted string). A JSON line is grouped by its level and message.
    #[test]
    fn json_logs_are_grouped_by_their_level_and_message() {
        let line = |level: &str, msg: &str| {
            let mut fields = serde_json::Map::new();
            fields.insert("content".into(), json!(json!({ "level": level, "context": "AuthService", "message": msg, "timestamp": "2026-11-29T10:25:01Z" }).to_string()));
            Log { time: Some(1), source: None, topic: None, pack_id: None, pack_meta: None, tags: Default::default(), fields, index: None, app_logs: None, app_logs_left_out: None, unpacked: None, unpacked_left_out: None }
        };
        let logs = [line("info", "Nest application successfully started"), line("error", "Redis connection refused"), line("error", "Redis connection refused"), line("warn", "token 42 expired")];
        let p = group_patterns(&logs);
        let shapes: Vec<(&str, u64)> = p.iter().map(|p| (p.pattern.as_str(), p.count)).collect();
        assert_eq!(shapes, vec![("error Redis connection refused", 2), ("info Nest application successfully started", 1), ("warn token <n> expired", 1)]);
        // A line that is not a JSON object keeps the old signature.
        assert_eq!(pattern_of("{not json \"a\"}"), "{not json <str>}");
    }

    /// Owner 2026-12-01: a pm2 batch (several pino lines in one SLS log) is grouped line by line, each by its level name
    /// and text, personal fields still hidden in each sample; an error summary keeps a batch's ERROR / FATAL lines.
    #[test]
    fn a_pm2_batch_is_grouped_line_by_line() {
        static FIXTURES: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/appLogs.json");
        let shapes: Value = serde_json::from_str(FIXTURES).unwrap();
        let log = |content: &str| {
            let mut fields = serde_json::Map::new();
            fields.insert("content".into(), json!(content));
            Log { time: Some(1_796_096_612), source: None, topic: None, pack_id: None, pack_meta: None, tags: Default::default(), fields, index: None, app_logs: None, app_logs_left_out: None, unpacked: None, unpacked_left_out: None }
        };
        let batch = log(shapes["pm2Batch"].as_str().unwrap());
        let p = group_patterns(&[batch]);
        let shapes_of: Vec<(&str, u64)> = p.iter().map(|p| (p.pattern.as_str(), p.count)).collect();
        assert_eq!(p.iter().map(|p| p.count).sum::<u64>(), 6, "{shapes_of:?}");
        assert!(shapes_of.contains(&("35 [LoginConfigCacheManager] Cached login config data", 1)), "{shapes_of:?}");
        assert!(shapes_of.contains(&("WARN [KafkaProducerService] producer not initialized, skipping message", 1)), "{shapes_of:?}");
        // Each pattern takes its line's own time (ms in the line, seconds here).
        assert!(p.iter().all(|p| p.first == Some(1_796_096_611)), "{:?}", p.iter().map(|p| p.first).collect::<Vec<_>>());
        // The samples are each line, with player ids hidden as before.
        let samples: String = p.iter().map(|p| p.sample.as_str()).collect::<Vec<_>>().join("\n");
        assert!(!samples.contains("10000001"), "{samples}");
        assert!(p.iter().all(|p| !p.sample.contains("\"message\":\"{")), "a sample is one line, not the batch");

        let errors = log(&shapes["pm2Batch"].as_str().unwrap().replacen("{\\\"level\\\":40,", "{\\\"level\\\":50,", 1));
        let (only_bad, counted) = grouped(&[errors], true);
        assert_eq!(only_bad.iter().map(|p| p.pattern.as_str()).collect::<Vec<_>>(), ["ERROR [KafkaProducerService] producer not initialized, skipping message"]);
        assert_eq!(counted, (1, 1));
        // Without an ERROR line an error summary keeps the whole batch, line by line.
        assert_eq!(grouped(&[log(shapes["pm2Batch"].as_str().unwrap())], true).0.iter().map(|p| p.count).sum::<u64>(), 6);
        assert_eq!(batches_json((0, 0)), None);
    }

    fn content_log(content: &str) -> Log {
        let mut fields = serde_json::Map::new();
        fields.insert("content".into(), json!(content));
        Log { time: Some(1_796_096_612), source: None, topic: None, pack_id: None, pack_meta: None, tags: Default::default(), fields, index: None, app_logs: None, app_logs_left_out: None, unpacked: None, unpacked_left_out: None }
    }

    fn loose_case(id: &str) -> String {
        static LOOSE: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/looseLogs.json");
        let cases: Value = serde_json::from_str(LOOSE).unwrap();
        cases["cases"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()["text"].as_str().unwrap().to_owned()
    }

    /// Owner 2026-12-01: a msg Node's util.inspect printed is grouped by its own message: "Unknown error" and "Kafka
    /// timeout" were one pattern (the object's shape), in a single log, behind a pm2 label and in a pm2 batch.
    #[test]
    fn a_msg_node_printed_is_grouped_by_its_message() {
        static FIXTURES: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/appLogs.json");
        let shapes: Value = serde_json::from_str(FIXTURES).unwrap();
        let owner = loose_case("ownerSingleLog");
        let kafka = owner.replace("Unknown error", "Kafka timeout");
        let labelled = format!("15:01:02 3|consumption-app  | {owner}");
        let logs = [content_log(&owner), content_log(&kafka), content_log(&labelled), content_log(shapes["pm2BatchInspectMsg"].as_str().unwrap())];
        let p = group_patterns(&logs);
        let keys: Vec<(&str, u64)> = p.iter().map(|p| (p.pattern.as_str(), p.count)).collect();
        assert_eq!(
            keys,
            vec![
                ("<n> Kafka timeout", 1),
                ("<n> Unknown error", 1),
                ("<n>:<n>:<n> <n>|consumption-app | Unknown error", 1),
                ("ERROR Unknown error", 1),
                ("INFO [Cache] miss", 1),
            ],
            "{keys:?}"
        );
    }

    /// Owner 2026-12-01: when many sampled logs are util.inspect output cut short, patterns and error summaries say
    /// JSON logging would keep whole objects: 5 of 20 is enough, 4 of 20 is not.
    #[test]
    fn advice_on_logs_node_cut_short_needs_five_and_a_fifth() {
        let heavy = json!({ "level": 50, "msg": loose_case("truncatedHeavy") }).to_string();
        let sample = |cut: usize| (0..20).map(|i| content_log(if i < cut { &heavy } else { "plain line" })).collect::<Vec<_>>();
        let advice = cut_advice(&sample(5)).expect("advice");
        assert!(advice["en"].as_str().unwrap().starts_with("5 of 20 sampled logs are Node util.inspect output cut short"), "{advice}");
        assert!(advice["zh"].as_str().unwrap().contains("20 条里有 5 条"), "{advice}");
        assert_eq!(cut_advice(&sample(4)), None);
        // Five, but not a fifth of the sample.
        assert_eq!(cut_advice(&(0..30).map(|i| content_log(if i < 5 { &heavy } else { "plain line" })).collect::<Vec<_>>()), None);
        // Bare inspect text and a pm2 batch line count the same way.
        let bare: Vec<Log> = (0..5).map(|_| content_log(&loose_case("truncatedHeavy"))).collect();
        assert!(cut_advice(&bare).is_some());
    }

    /// A page of 100 logs (half the owner's single log, a quarter a long list, a quarter JS source) is read for an AI
    /// (unpacked and grouped) in 20 ms at most, release build; a debug build only reports it.
    #[test]
    fn a_page_of_100_logs_is_unpacked_and_grouped_quickly() {
        let (owner, list, source) = (loose_case("ownerSingleLog"), json!({ "msg": loose_case("array-150/inspect") }).to_string(), loose_case("neg/js-source"));
        let logs: Vec<Log> = (0..100).map(|i| content_log(if i < 50 { &owner } else if i < 75 { &list } else { &source })).collect();
        let runs: Vec<f64> = (0..20)
            .map(|_| {
                let started = std::time::Instant::now();
                for log in &logs {
                    std::hint::black_box(applog::unpacked_json(&log.fields));
                }
                std::hint::black_box(grouped(&logs, false));
                std::hint::black_box(cut_advice(&logs));
                started.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        let mut sorted = runs.clone();
        sorted.sort_by(f64::total_cmp);
        let median = sorted[sorted.len() / 2];
        eprintln!("100 logs unpacked + grouped: median {median:.2} ms");
        if !cfg!(debug_assertions) {
            assert!(median < 20.0, "{median} ms");
        }
    }

    /// CP UAT 2026-11-29 #40: sls_compare samples showed player identifiers and client IPs in plain text.
    #[test]
    fn samples_hide_player_account_and_client_ip_fields() {
        let line = r#"{"playerId":"8812345","player_name":"lucky88","accountId":10023,"loginName":"bob","clientIp":"203.0.113.9","x-forwarded-for":"198.51.100.7, 10.0.0.1","ip":"192.0.2.4","message":"login ok"}"#;
        let s = sample_text(line);
        for leak in ["8812345", "lucky88", "10023", "bob", "203.0.113.9", "198.51.100.7", "192.0.2.4"] {
            assert!(!s.contains(leak), "{leak} in {s}");
        }
        assert!(s.contains("login ok"), "{s}");
        assert_eq!(sample_text("member_id=77 remote_addr=203.0.113.9 zip=10023"), "member_id=[redacted] remote_addr=[redacted] zip=10023");
        // JSON inside a text field, and a quote inside a value.
        let nested = sample_text(r#"{"content":"{\"playerId\":\"8812345\",\"loginName\":\"a\\\"b c\"}"}"#);
        assert!(!nested.contains("8812345") && !nested.contains("b c"), "{nested}");
        let quoted = sample_text(r#""loginName":"a\"b c","n":1"#);
        assert!(!quoted.contains("b c") && quoted.contains(r#""n":1"#), "{quoted}");
        // Counts and types are not identifiers.
        assert_eq!(sample_text(r#""accountType":"VIP","playerCount":3,"memberCount":2"#), r#""accountType":"VIP","playerCount":3,"memberCount":2"#);
        // Nor does a JSON line's message keep them in its pattern (and two players are one pattern).
        assert_eq!(pattern_of("login failed loginName=bob"), pattern_of("login failed loginName=alice"));
        assert!(!pattern_of("login failed loginName=bob").contains("bob"));
    }

    #[test]
    fn queries_are_validated_with_the_rules_they_run_with() {
        // CP UAT 2026-11-29 #18: ok means the read-only rules passed, never that syntax and fields are right.
        let passed = "已通过只读规则检查，语法和字段尚未验证";
        assert_eq!(validate("level: ERROR"), json!({ "ok": true, "kind": "search", "problems": [], "checked": "read_only_rules", "zh": passed }));
        assert_eq!(validate(""), json!({ "ok": true, "kind": "search", "problems": [], "checked": "read_only_rules", "zh": passed }));
        assert_eq!(validate("* | select count(*) as n")["zh"], json!(passed));
        let bad = validate("* | delete from logs; drop table x");
        assert_eq!((bad["ok"].clone(), bad["kind"].clone()), (json!(false), json!("analytic")));
        assert_eq!(bad["problems"].as_array().unwrap().len(), 2);
        assert_eq!(bad["zh"], json!("没有通过只读规则检查（见 problems），没有运行"));
        assert_eq!(validate("* | with_pack_meta")["ok"], json!(false), "only Penguin adds the pack meta");
        assert_eq!(validate(&"a".repeat(9000))["problems"], json!(["the query is at most 8 KiB, on one line"]));
    }

    /// CP UAT 2026-11-29 (m42556-7): `_container_name_` was indexed but empty in every log, `__tag__:_container_name_`
    /// held the names; the examples name the field a sample of the logstore shows values for.
    #[test]
    fn the_index_guide_prefers_fields_the_sample_shows_values_for() {
        let field = |name: &str| Field { name: name.into(), kind: "text".into(), alias: None, json_keys: vec![] };
        let index = Index { full_text: false, fields: vec![field("__tag__:_container_name_"), field("_container_name_"), field("content")] };
        let sample: Vec<Log> = (0..3).map(|_| log_of(&json!({ "_container_name_": "", "__tag__:_container_name_": "ccms-rust-scheduler", "content": "INFO ok" }))).collect();
        let examples = query_guide(&index, &sample).1;
        assert!(examples.contains(&"content: ERROR and __tag__:_container_name_: <service>".to_owned()), "{examples:?}");
        assert!(examples.iter().all(|e| !e.contains(" _container_name_") && !e.contains("\"_container_name_")), "{examples:?}");
        // No sample (it could not be read): the index alone decides, as before.
        assert!(query_guide(&index, &[]).1.contains(&"content: ERROR and _container_name_: <service>".to_owned()));
    }

    #[test]
    fn the_index_guide_uses_the_logstores_own_fields() {
        let index = Index {
            full_text: true,
            fields: vec![
                Field { name: "level".into(), kind: "text".into(), alias: None, json_keys: vec![] },
                Field { name: "content".into(), kind: "text".into(), alias: None, json_keys: vec![] },
                Field { name: "servicename".into(), kind: "text".into(), alias: None, json_keys: vec![] },
                Field { name: "cost".into(), kind: "long".into(), alias: None, json_keys: vec![] },
            ],
        };
        let (syntax, examples) = query_guide(&index, &[]);
        assert!(syntax.len() >= 5 && syntax.iter().any(|s| s.contains("full-text search is on")));
        assert_eq!(examples, vec![
            "* and level: error",
            "content: ERROR and servicename: <service>",
            "* | select count(*) as n",
            "* | select \"servicename\" as v, count(*) as n group by v order by n desc limit 10",
            "* and cost > 1000",
            "* | select date_trunc('minute', __time__) as t, count(*) as n group by t order by t limit 1000",
        ]);
        for e in &examples {
            assert!(query_problems(e).is_empty(), "{e}");
        }
        let bare = Index { full_text: false, fields: vec![] };
        assert_eq!(query_guide(&bare, &[]).1.len(), 2);
        assert_eq!(error_filter(&bare).unwrap_err().code, "INVALID_ARGS");
        assert_eq!(error_filter(&index).unwrap(), "level: error or content: error");
        assert_eq!(group_field(&index, None).unwrap(), "__source__");
        assert_eq!(group_field(&index, Some("nope")).unwrap_err().code, "INVALID_ARGS");
    }

    #[tokio::test]
    async fn the_error_summary_counts_groups_and_patterns_with_bounded_read_only_sql() {
        let mock = serve(answer).await;
        let t = Target::at(&mock.url, Some("sts-token"), None);
        let out = error_summary(&t, &at("app-log"), None, None).await.unwrap();
        assert_eq!((out["filter"].clone(), out["group_by"].clone(), out["total"].clone()), (json!("level: error or content: error"), json!("_pod_name_"), json!(250)));
        assert_eq!(out["groups"][0], json!({ "value": "api-7f9c-1", "count": 200, "first_seen": "2023-11-14T22:15:00Z", "last_seen": "2023-11-14T23:03:20Z" }));
        assert_eq!(out["groups"][1]["count"], json!(50));
        assert_eq!(out["coverage"], json!({ "complete": true, "sql_complete": true, "sample_complete": true, "scanned": 90000 }));
        let top = out["top_patterns"].as_array().unwrap();
        assert_eq!(top.len(), 3);
        assert_eq!(top[0]["pattern"], json!("user <n> not found in cache <hex>"));
        assert_eq!(top[0]["count"], json!(60));
        let text = out.to_string();
        assert!(!text.contains('\u{1b}') && !text.contains("supersecretvalue") && !text.contains("test-key-secret") && !text.contains("sts-token"), "{text}");
        let sent = mock.requests();
        let queries: Vec<String> = sent.iter().map(|r| q(r, "query")).collect();
        // The index first; then the three reads, run at once (any order).
        assert_eq!(queries.len(), 4);
        for expected in [
            "level: error or content: error | select count(*) as n",
            "level: error or content: error | select \"_pod_name_\" as g, count(*) as n, min(__time__) as first_seen, max(__time__) as last_seen group by g order by n desc limit 20",
            "level: error or content: error | with_pack_meta",
        ] {
            assert!(queries[1..].iter().any(|q| q == expected), "{expected} not in {queries:?}");
        }
        assert!(sent.iter().all(|r| r.method == "GET" && r.body.is_empty()));
        assert!(queries.iter().all(|q| query_problems(q).is_empty() || q.ends_with("| with_pack_meta")));
        // What writes, or a field not indexed, never reaches SLS.
        let before = mock.requests().len();
        for (filter, group) in [(Some("* | delete from x"), None), (Some("* | select 1; drop table x"), None), (None, Some("nope")), (Some("* | select 1"), None)] {
            assert_eq!(error_summary(&t, &at("app-log"), filter, group).await.unwrap_err().code, "INVALID_ARGS", "{filter:?} {group:?}");
        }
        assert_eq!(mock.requests().len() - before, 1, "only the index is read before group_by is refused");
        assert_eq!(error_summary(&t, &at("bare"), None, None).await.unwrap_err().code, "INVALID_ARGS");
    }

    #[tokio::test]
    async fn patterns_sample_newest_pages_until_the_logs_run_out() {
        let mock = serve(answer).await;
        let t = Target::at(&mock.url, None, None);
        let out = patterns(&t, &at("app-log"), Some("level: ERROR"), Some(2)).await.unwrap();
        assert_eq!(out["sampling"], json!({ "matched": 250, "sampled": 250, "pages": 3, "newest_first": true, "complete": true }));
        assert_eq!((out["patterns_total"].clone(), out["truncated"].clone()), (json!(3), json!(true)));
        let p = out["patterns"].as_array().unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!((p[0]["pattern"].clone(), p[0]["count"].clone()), (json!("user <n> not found in cache <hex>"), json!(150)));
        assert_eq!((p[1]["pattern"].clone(), p[1]["count"].clone()), (json!("order <uuid> failed: <str>"), json!(50)));
        let pages: Vec<(String, String, String)> = mock.requests().iter().filter(|r| q(r, "type") == "log").map(|r| (q(r, "offset"), q(r, "line"), q(r, "reverse"))).collect();
        assert_eq!(pages, vec![("0".into(), "100".into(), "true".into()), ("100".into(), "100".into(), "true".into()), ("200".into(), "100".into(), "true".into()), ("300".into(), "100".into(), "true".into())]);
        assert_eq!(patterns(&t, &at("app-log"), Some("* | select 1"), None).await.unwrap_err().code, "INVALID_ARGS");
        assert_eq!(patterns(&t, &at("app-log"), None, Some(21)).await.unwrap_err().code, "INVALID_ARGS");
    }

    #[test]
    fn counts_say_logs_and_requests_apart() {
        let field = |name: &str| Field { name: name.into(), kind: "text".into(), alias: None, json_keys: vec![] };
        let without = Index { full_text: true, fields: vec![field("level"), field("spanId")] };
        assert_eq!(counts_note(&without), "只能报告日志条数，受影响请求数未知（这个 logstore 没有可去重的请求 ID 字段）");
        let with = Index { full_text: true, fields: vec![field("level"), field("requestId")] };
        assert_eq!(counts_note(&with), "这里是日志条数；受影响请求数要按 requestId 去重另算");
    }

    #[tokio::test]
    async fn two_ranges_compare_counts_rates_and_new_patterns() {
        let mock = serve(answer).await;
        let t = Target::at(&mock.url, None, None);
        let out = compare(&t, "demo-project", "app-log", Some("level: ERROR"), (1_699_996_400, 1_700_000_000), (1_700_000_000, 1_700_003_600)).await.unwrap();
        assert_eq!((out["baseline"]["count"].clone(), out["current"]["count"].clone()), (json!(40), json!(250)));
        assert_eq!(out["delta"]["count"], json!(210));
        assert!((out["delta"]["rate_percent"].as_f64().unwrap() - 525.0).abs() < 1e-9);
        assert_eq!(out["delta"]["zh"], json!("每分钟速率变化 +525.0%（基线 40 条，当前 250 条）"));
        // CP UAT 2026-11-29 #24: a zero baseline has no percent (both counts said); a zero now is not "recovered".
        assert_eq!(change_zh(0, 0, None), "基线为零，无法计算百分比（基线 0 条，当前 0 条）");
        assert_eq!(change_zh(0, 162, None), "基线为零，无法计算百分比（基线 0 条，当前 162 条）");
        assert_eq!(change_zh(2, 0, Some(-100.0)), "当前窗口 0 条（基线 2 条）：只说明这段时间没有匹配的日志，不能单凭短窗口为零判定已恢复，请再看之后的窗口");
        let kinds: Vec<(String, String)> = out["patterns"].as_array().unwrap().iter().map(|p| (p["pattern"].as_str().unwrap().to_owned(), p["change"].as_str().unwrap().to_owned())).collect();
        assert!(kinds.contains(&("timeout calling <ip> after <n> ms token=[redacted]".into(), "not_seen_in_baseline_sample".into())), "{kinds:?}");
        assert!(kinds.iter().any(|(p, k)| p == "user <n> not found in cache <hex>" && k == "increased"), "{kinds:?}");
    }

    /// CP UAT 2026-11-29: 97,659 logs in the window, the newest 500 sampled (its last ~2 s), and 2 hits reported as
    /// 39.06/min. An estimate says it is one, with its sample (size vs total, time covered); a busy window is sampled
    /// across its whole time, not only at its newest end.
    #[tokio::test]
    async fn a_busy_windows_pattern_rates_are_estimates_from_a_sample_spread_over_the_window() {
        fn busy(req: &Req) -> Resp {
            let (from, to): (i64, i64) = (q(req, "from").parse().unwrap(), q(req, "to").parse().unwrap());
            if q(req, "type") == "histogram" {
                return Resp::json(200, json!([{ "from": from, "to": to, "count": 97_659, "progress": "Complete" }])).with("x-log-progress", "Complete");
            }
            let (line, offset): (i64, i64) = (q(req, "line").parse().unwrap_or(100), q(req, "offset").parse().unwrap_or(0));
            // Newest first: 50 logs a second, each second's logs at the end of its slice.
            let logs: Vec<Value> = (offset..offset + line).map(|i| to - 1 - i / 50).filter(|t| *t >= from).enumerate()
                .map(|(i, t)| json!({ "__time__": t.to_string(), "content": if i % 97 == 0 { "rare failure 42".to_owned() } else { format!("tick {i}") } })).collect();
            Resp::json(200, json!(logs)).with("x-log-progress", "Complete")
        }
        let mock = serve(busy).await;
        let t = Target::at(&mock.url, None, None);
        let out = compare(&t, "demo-project", "busy", None, (1_699_996_400, 1_700_000_000), (1_700_000_000, 1_700_003_600)).await.unwrap();
        let sample = &out["current"]["sample"];
        assert_eq!((sample["total"].clone(), sample["size"].as_u64().unwrap() <= 500), (json!(97_659), true), "{sample}");
        let (first, last) = (sample["from"].as_str().unwrap(), sample["to"].as_str().unwrap());
        assert!(first < "2023-11-14T22:20:00Z" && last > "2023-11-14T23:10:00Z", "the sample covers the window, not its last seconds: {first} .. {last}");
        let starts: std::collections::BTreeSet<String> = mock.requests().iter().filter(|r| q(r, "type") == "log").map(|r| q(r, "from")).collect();
        assert!(starts.len() >= 10, "read slice by slice: {starts:?}");
        for p in out["patterns"].as_array().unwrap() {
            let (zh, en) = (p["estimate_zh"].as_str().unwrap(), p["estimate_en"].as_str().unwrap());
            assert!(zh.starts_with("样本中出现 ") && zh.contains("次，估算每分钟约 "), "{zh}");
            assert!(en.contains("in the sample") && en.contains("estimated"), "{en}");
        }
    }

    /// CP UAT 2026-11-29: a trace with exactly 7 logs, asked with limit 7, still said more=true. One past the limit decides.
    #[tokio::test]
    async fn sls_find_says_more_only_when_a_log_past_the_limit_exists() {
        fn seven(req: &Req) -> Resp {
            match req.path.split('?').next().unwrap_or("") {
                "/logstores/traced/index" => Resp::json(200, json!({ "keys": { "traceId": { "type": "text" } } })),
                _ => {
                    let (line, offset): (usize, usize) = (q(req, "line").parse().unwrap_or(100), q(req, "offset").parse().unwrap_or(0));
                    let logs: Vec<Value> = (0..7usize).skip(offset).take(line).map(|i| json!({ "__time__": (1_700_000_100 + i).to_string(), "traceId": "t-7", "message": format!("step {i}") })).collect();
                    Resp::json(200, json!(logs)).with("x-log-progress", "Complete")
                }
            }
        }
        let mock = serve(seven).await;
        let t = Target::at(&mock.url, None, None);
        for (limit, n, more) in [(7, 7, false), (5, 5, true), (100, 7, false), (6, 6, true)] {
            let out = find(&t, &at("traced"), "t-7", &[], Some(limit)).await.unwrap();
            assert_eq!((out["logs"].as_array().unwrap().len(), out["more"].clone()), (n, json!(more)), "limit {limit}");
        }
    }

    #[tokio::test]
    async fn sls_find_searches_the_id_fields_the_logstore_indexes_then_full_text() {
        fn ids(req: &Req) -> Resp {
            match req.path.split('?').next().unwrap_or("") {
                "/logstores/traced/index" => Resp::json(200, json!({ "keys": { "requestId": { "type": "text" }, "x-penguin-id": { "type": "text" }, "level": { "type": "text" } } })),
                "/logstores/plain/index" => Resp::json(200, json!({ "line": {}, "keys": { "level": { "type": "text" } } })),
                "/logstores/bare/index" => Resp::json(200, json!({ "keys": { "level": { "type": "text" } } })),
                _ => Resp::json(200, json!([{ "__time__": "1700000100", "__tag__:__pack_id__": "P-1", "__pack_meta__": "0|M|1|1", "requestId": "req-42", "message": "boom" }])).with("x-log-progress", "Complete"),
            }
        }
        let mock = serve(ids).await;
        let t = Target::at(&mock.url, None, None);
        let out = find(&t, &at("traced"), "req-42", &[], Some(5)).await.unwrap();
        assert_eq!(out["searched_fields"], json!(["requestId", "x-penguin-id"]));
        assert_eq!(out["query"], json!("requestId: \"req-42\" or \"x-penguin-id\": \"req-42\""));
        assert_eq!((out["logs"][0]["packId"].clone(), out["logs"][0]["packMeta"].clone(), out["more"].clone()), (json!("P-1"), json!("0|M|1|1"), json!(false)));
        let sent = mock.requests();
        let read = sent.last().unwrap();
        assert_eq!((q(read, "query"), q(read, "line"), q(read, "reverse")), ("requestId: \"req-42\" or \"x-penguin-id\": \"req-42\" | with_pack_meta".into(), "6".into(), "true".into()), "one past the limit, to know whether more exist");
        // Named fields only, and they must be indexed.
        assert_eq!(find(&t, &at("traced"), "req-42", &["level".into()], None).await.unwrap()["query"], json!("level: \"req-42\""));
        assert_eq!(find(&t, &at("traced"), "req-42", &["nope".into()], None).await.unwrap_err().code, "INVALID_ARGS");
        // No id field: full text when it is on, else refused with what to do.
        let plain = find(&t, &at("plain"), "req-42", &[], None).await.unwrap();
        assert_eq!((plain["query"].clone(), plain["full_text"].clone()), (json!("\"req-42\""), json!(true)));
        assert_eq!(find(&t, &at("bare"), "req-42", &[], None).await.unwrap_err().code, "INVALID_ARGS");
        // An id that could change the query never reaches SLS.
        let before = mock.requests().len();
        for bad in ["a\" or *", "a b", "", "x|select 1"] {
            assert_eq!(find(&t, &at("traced"), bad, &[], None).await.unwrap_err().code, "INVALID_ARGS", "{bad}");
        }
        assert_eq!(find(&t, &at("traced"), "ok", &[], Some(101)).await.unwrap_err().code, "INVALID_ARGS");
        assert_eq!(mock.requests().len(), before);
    }

    /// CP UAT 2026-12-01: the request id was logged under reqid, which the logstore does not index; its indexed trace_id
    /// found nothing. With full text on, sls_find searches the quoted id there in the same window and says so. The
    /// index is read once for several finds (the AI bridge's cache); fields the caller names get no fallback.
    #[tokio::test]
    async fn sls_find_falls_back_to_full_text_when_the_id_fields_find_nothing() {
        fn gateway(req: &Req) -> Resp {
            match req.path.split('?').next().unwrap_or("") {
                "/logstores/gateway/index" => Resp::json(200, json!({ "line": {}, "keys": { "trace_id": { "type": "text" }, "level": { "type": "text" } } })),
                "/logstores/notext/index" => Resp::json(200, json!({ "keys": { "trace_id": { "type": "text" } } })),
                _ if q(req, "query").starts_with("\"req-77\"") => Resp::json(200, json!([{ "__time__": "1700000100", "__tag__:__pack_id__": "P-7", "__pack_meta__": "0|M|1|1", "reqid": "req-77", "trace_id": "tr-1" }])).with("x-log-progress", "Complete"),
                _ => Resp::json(200, json!([])).with("x-log-progress", "Complete"),
            }
        }
        let mock = serve(gateway).await;
        let t = Target::at(&mock.url, None, None);
        let out = find(&t, &at("gateway"), "req-77", &[], Some(5)).await.unwrap();
        assert_eq!((out["fallback"].clone(), out["full_text"].clone(), out["query"].clone()), (json!("full_text"), json!(true), json!("\"req-77\"")), "{out}");
        assert_eq!((out["field_query"].clone(), out["searched_fields"].clone()), (json!("trace_id: \"req-77\""), json!(["trace_id"])));
        assert_eq!(out["logs"][0]["packId"], json!("P-7"));
        let searched: Vec<String> = mock.requests().iter().filter(|r| q(r, "type") == "log").map(|r| q(r, "query")).collect();
        assert_eq!(searched, ["trace_id: \"req-77\" | with_pack_meta", "\"req-77\" | with_pack_meta"], "the fields first, then full text, same window");
        // A second id: the index is not read again.
        find(&t, &at("gateway"), "req-78", &[], Some(5)).await.unwrap();
        assert_eq!(mock.requests().iter().filter(|r| r.path.contains("/gateway/index")).count(), 1, "index read once");
        // Fields named by the caller: searched as named, no fallback. No full-text index: none possible.
        let named = find(&t, &at("gateway"), "req-77", &["level".into()], None).await.unwrap();
        assert!(named.get("fallback").is_none() && named["logs"].as_array().unwrap().is_empty(), "{named}");
        let bare = find(&t, &at("notext"), "req-77", &[], None).await.unwrap();
        assert!(bare.get("fallback").is_none() && bare["full_text"] == json!(false), "{bare}");
    }

    #[test]
    fn a_summary_over_64_kib_gives_up_sample_text_first() {
        let rows: Vec<Value> = (0..40).map(|i| json!({ "pattern": format!("p{i}"), "sample": "x".repeat(2048) })).collect();
        let out = fit(json!({ "patterns": rows, "truncated": false }), &["/patterns"]);
        assert!(out.to_string().len() <= 64 * 1024);
        assert_eq!((out["truncated"].clone(), out["patterns"].as_array().unwrap().len()), (json!(true), 40));
        assert_eq!(out["patterns"][0]["sample"].as_str().unwrap().len(), 512);
        let small = fit(json!({ "patterns": [{ "sample": "short" }], "truncated": false }), &["/patterns"]);
        assert_eq!(small["truncated"], json!(false));
    }

    #[test]
    fn the_ai_pace_is_ten_calls_a_minute_per_family() {
        let limit = RateLimit::new(CALLS_PER_MINUTE);
        for _ in 0..10 {
            limit.take("sls_summary").unwrap();
        }
        let refused = limit.take("sls_summary").unwrap_err();
        assert_eq!((refused.code.as_str(), refused.retryable), ("RATE_LIMITED", true));
        limit.take("sls_search").unwrap();
        assert_eq!(family("sls_patterns"), Some("sls_summary"));
        assert_eq!(family("sls_regions"), Some("sls_catalog"), "sls_regions asks every region: it counts too");
        assert_eq!(family("sls_find"), Some("sls_search"));
        assert_eq!(family("sls_validate_query"), None);
    }

    // --- locate: one log in its place (plan sls-open-in-place §2.2, §6.4) ------------------------------------------

    /// A whole minute: the fake logstore's hour is [T0, T0 + 3600).
    const T0: i64 = 1_700_000_040;
    /// Newest first: 100 logs in the hour's last minute (one second), 37 and 25 in the two minutes before, 200 at
    /// T0 + 3000.
    const BUSY_HOUR: [(i64, usize); 4] = [(T0 + 3590, 100), (T0 + 3500, 37), (T0 + 3430, 25), (T0 + 3000, 200)];

    /// A logstore as SLS answers `locate`. `groups`: its logs as listed newest first, (second, how many), `P-<i>` the
    /// i-th; oldest first lists them the other way round. Counts are by window, plus `extra` (a count that is off);
    /// the query `level: ERROR` leaves out the `hidden` logs; the first `unfinished_reads` reads (no rows, or with
    /// `partial` the rows SLS got to: all but the first 10) and `unfinished_counts` counts are incomplete; `context`
    /// answers GetContextLogs instead; `throttled` names the request type refused as too frequent.
    #[derive(Default)]
    struct Fake {
        groups: Vec<(i64, usize)>,
        extra: i64,
        hidden: Vec<usize>,
        unfinished_reads: usize,
        partial: bool,
        unfinished_counts: usize,
        context: Option<(u16, Value)>,
        throttled: Option<&'static str>,
        reads: AtomicUsize,
        counts: AtomicUsize,
    }

    fn num(req: &Req, key: &str) -> i64 {
        q(req, key).parse().unwrap_or(0)
    }

    fn meta(i: usize) -> String {
        format!("0|TQ==|{i}|0")
    }

    fn row(i: usize, time: i64) -> Value {
        json!({ "__time__": time.to_string(), "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": meta(i), "level": "ERROR" })
    }

    impl Fake {
        fn of(groups: &[(i64, usize)]) -> Fake {
            Fake { groups: groups.to_vec(), ..Fake::default() }
        }

        fn time(&self, i: usize) -> Option<i64> {
            let mut end = 0;
            self.groups
                .iter()
                .find(|&&(_, n)| {
                    end += n;
                    i < end
                })
                .map(|&(time, _)| time)
        }

        /// The logs the request's search lists, in its order: (number, second).
        fn listed(&self, req: &Req) -> impl Iterator<Item = (usize, i64)> + '_ {
            let (from, to) = (num(req, "from"), num(req, "to"));
            let leaves_out = q(req, "query").starts_with("level: ERROR");
            let mut end = 0;
            let groups: Vec<(i64, std::ops::Range<usize>)> = self
                .groups
                .iter()
                .map(|&(time, n)| {
                    end += n;
                    (time, end - n..end)
                })
                .collect();
            let all: Box<dyn Iterator<Item = (usize, i64)>> = if q(req, "reverse") == "true" {
                Box::new(groups.into_iter().flat_map(|(time, ids)| ids.map(move |i| (i, time))))
            } else {
                Box::new(groups.into_iter().rev().flat_map(|(time, ids)| ids.rev().map(move |i| (i, time))))
            };
            all.filter(move |&(i, time)| (from..to).contains(&time) && !(leaves_out && self.hidden.contains(&i)))
        }

        fn answer(&self, req: &Req) -> Resp {
            let kind = q(req, "type");
            if self.throttled == Some(kind.as_str()) {
                return Resp::json(403, json!({ "errorCode": "ReadQuotaExceed", "errorMessage": "Read quota exceed" }));
            }
            match kind.as_str() {
                "context_log" => {
                    if let Some((status, body)) = &self.context {
                        return Resp::json(*status, body.clone());
                    }
                    let asked = q(req, "pack_id").strip_prefix("P-").and_then(|n| n.parse::<usize>().ok()).filter(|&i| q(req, "pack_meta") == meta(i));
                    match asked.and_then(|i| self.time(i).map(|time| (i, time))) {
                        // Phase 0 P11: a pair SLS does not have is ParameterInvalid.
                        None => Resp::json(400, json!({ "errorCode": "ParameterInvalid", "errorMessage": "pack_meta is invalid" })),
                        Some((i, time)) => {
                            let mut log = row(i, time);
                            log["__index_number__"] = json!("0");
                            Resp::json(200, json!({ "logs": [log], "back_lines": 0, "forward_lines": 0, "progress": "Complete", "total_lines": 1 }))
                        }
                    }
                }
                "histogram" => {
                    let progress = if self.counts.fetch_add(1, SeqCst) < self.unfinished_counts { "Incomplete" } else { "Complete" };
                    let count = (self.listed(req).count() as i64 + self.extra).max(0);
                    Resp::json(200, json!([{ "from": num(req, "from"), "to": num(req, "to"), "count": count, "progress": progress }])).with("x-log-progress", progress)
                }
                _ if q(req, "query").contains("| select") => Resp::json(200, json!([{ "n": "1" }])).with("x-log-progress", "Complete"),
                _ if self.reads.fetch_add(1, SeqCst) < self.unfinished_reads => {
                    Resp::json(200, json!(if self.partial { self.rows(req, 10) } else { vec![] })).with("x-log-progress", "Incomplete")
                }
                _ => Resp::json(200, json!(self.rows(req, 0))).with("x-log-progress", "Complete"),
            }
        }

        /// The rows a GetLogs asks for, all but the first `missing`.
        fn rows(&self, req: &Req, missing: usize) -> Vec<Value> {
            self.listed(req).skip(num(req, "offset") as usize).take(num(req, "line") as usize).skip(missing).map(|(i, time)| row(i, time)).collect()
        }
    }

    async fn store(fake: Fake) -> (Mock, Target) {
        let fake = Arc::new(fake);
        let mock = serve(move |req| fake.answer(req)).await;
        let t = Target::at(&mock.url, None, None);
        (mock, t)
    }

    /// The fake logstore's hour.
    fn hour(query: Option<&str>) -> Search<'_> {
        Search { project: "demo-project", logstore: "app-log", from: T0, to: T0 + 3600, query, topic: None }
    }

    /// `locate` for the log `P-<i>` at `time`, in pages of `size`.
    async fn place(t: &Target, s: &Search<'_>, i: usize, time: i64, size: u32, reverse: bool) -> Result<(Logs, Value), BridgeError> {
        locate(t, s, (time, &format!("P-{i}"), &meta(i)), Some(size), reverse).await
    }

    /// What SLS was asked, in order: `count <from>-<to>` (seconds after T0), `read <line>@<offset>`, `sql`, `context`.
    fn calls(mock: &Mock) -> Vec<String> {
        mock.requests()
            .iter()
            .map(|r| match q(r, "type").as_str() {
                "histogram" => format!("count {}-{}", num(r, "from") - T0, num(r, "to") - T0),
                "context_log" => "context".to_owned(),
                _ if q(r, "query").contains("| select") => "sql".to_owned(),
                _ => format!("read {}@{}", q(r, "line"), q(r, "offset")),
            })
            .collect()
    }

    fn ids(page: &Logs) -> Vec<String> {
        page.logs.iter().map(|l| l.pack_id.clone().unwrap_or_default()).collect()
    }

    fn named(logs: impl IntoIterator<Item = usize>) -> Vec<String> {
        logs.into_iter().map(|i| format!("P-{i}")).collect()
    }

    fn found(offset: u64, page: u64, row: u64) -> Value {
        json!({ "found": true, "offset": offset, "page": page, "row": row })
    }

    fn missed(why: &str) -> Value {
        json!({ "found": false, "why": why })
    }

    /// The log in the window's first-listed minute has nothing listed before it: no count, one read (plan §2.2). Ties:
    /// 100 logs share its second, and a minute SLS lists out of second order is no matter (the pair finds the log).
    #[tokio::test]
    async fn locate_reads_one_page_when_the_log_is_in_the_first_listed_minute() {
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &hour(None), 45, T0 + 3590, 20, true).await.unwrap();
        assert_eq!(located, found(45, 3, 5));
        assert_eq!((ids(&page), page.count, page.more, page.complete), (named(40..60), 20, true, true));
        assert_eq!(calls(&mock), ["read 100@0"]);
        // Oldest first, over a window that starts at the oldest logs' minute.
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &Search { from: T0 + 3000, ..hour(None) }, 300, T0 + 3000, 20, false).await.unwrap();
        assert_eq!(located, found(61, 4, 1));
        assert_eq!(ids(&page), named((282..=301).rev()));
        assert_eq!(calls(&mock), ["read 100@0"]);
        // One minute listed out of second order: 10 logs at :05, 30 at :50, then 5 at :01.
        let (mock, t) = store(Fake::of(&[(T0 + 3545, 10), (T0 + 3590, 30), (T0 + 3541, 5)])).await;
        let (page, located) = place(&t, &hour(None), 42, T0 + 3541, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (found(42, 3, 2), named(40..45)));
        assert_eq!(calls(&mock), ["read 100@0"]);
    }

    /// An sls_find or call_method trace link: its window ends minutes after the newest hit, so the count runs and is 0,
    /// then one read from offset 0 (plan §2.2: 2 calls).
    #[tokio::test]
    async fn an_sls_find_hit_counts_zero_then_reads_from_offset_0() {
        let (mock, t) = store(Fake::of(&[(T0 + 1000, 3), (T0 + 400, 5)])).await;
        let s = Search { from: T0 + 100, to: T0 + 1600, ..hour(Some("traceId: 5f2c")) };
        let (page, located) = place(&t, &s, 0, T0 + 1000, 20, true).await.unwrap();
        assert_eq!(located, found(0, 1, 0));
        assert_eq!((ids(&page), page.more), (named(0..8), false));
        assert_eq!(calls(&mock), ["count 1020-1600", "read 100@0"]);
    }

    /// Newest first: the later minutes are counted, the read starts one row before them on a page boundary, and the
    /// page that holds the log is cut from it (plan §2.2: 2 calls).
    #[tokio::test]
    async fn locate_counts_the_later_minutes_then_reads_the_page_that_holds_the_log() {
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap();
        assert_eq!(located, found(150, 8, 10));
        assert_eq!((ids(&page), page.count, page.more, page.complete), (named(140..160), 20, true, true));
        assert_eq!(calls(&mock), ["count 3480-3600", "read 100@120"]);
    }

    /// Oldest first: the earlier minutes are counted, and the log's own minute is listed from its other end.
    #[tokio::test]
    async fn locate_counts_the_earlier_minutes_when_oldest_first() {
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &hour(None), 150, T0 + 3430, 20, false).await.unwrap();
        // The 200 logs at T0 + 3000 first, then P-161 down to P-137.
        assert_eq!(located, found(211, 11, 11));
        assert_eq!(ids(&page), named((142..=161).rev()));
        assert_eq!(calls(&mock), ["count 0-3420", "read 100@180"]);
    }

    /// Offsets and reads are whole pages (R = s·⌊100/s⌋), so the page that holds the log lies inside the read that finds
    /// it, at every page size and in both orders; one more read per R logs between the count and the log.
    #[tokio::test]
    async fn every_page_size_keeps_its_page_inside_one_read() {
        // 1,000 logs, one every 3 s: 20 a minute, P-999 at T0 + 602.
        let (mock, t) = store(Fake { groups: (0..1000).map(|i| (T0 + 3599 - 3 * i, 1)).collect(), ..Fake::default() }).await;
        for size in [1u64, 7, 20, 30, 50, 100] {
            let r = size * (100 / size);
            for reverse in [true, false] {
                for i in [0u64, 19, 20, 95, 115, 137, 499, 980, 999] {
                    let asked = mock.requests().len();
                    let second = 3599 - 3 * i as i64;
                    let (page, located) = place(&t, &hour(None), i as usize, T0 + second, size as u32, reverse).await.unwrap();
                    let n = if reverse { i } else { 999 - i };
                    assert_eq!(located, found(n, n / size + 1, n % size), "size {size}, reverse {reverse}, P-{i}");
                    let first = n - n % size;
                    let listed = |k: u64| format!("P-{}", if reverse { k } else { 999 - k });
                    assert_eq!(ids(&page), (first..(first + size).min(1000)).map(listed).collect::<Vec<_>>(), "size {size}, P-{i}");
                    // Counted: newest first the later minutes (none for the last one), oldest first the earlier ones.
                    let minute = second - second % 60;
                    let mut sent = match (reverse, minute + 60 < 3600) {
                        (true, true) => vec![format!("count {}-3600", minute + 60)],
                        (true, false) => vec![],
                        (false, _) => vec![format!("count 0-{minute}")],
                    };
                    let before = 20 * (n / 20);
                    let o = if before > 0 { size * ((before - 1) / size) } else { 0 };
                    sent.extend((0..=(n - o) / r).map(|k| format!("read {r}@{}", o + k * r)));
                    assert_eq!(calls(&mock)[asked..], sent[..], "size {size}, reverse {reverse}, P-{i}");
                }
            }
        }
    }

    /// A count too low reads on; too high, the first read starts inside or past the log's minute and the walk steps
    /// back (+1 read each, plan §2.2); far too high, back twice and still past it: incomplete.
    #[tokio::test]
    async fn a_low_count_reads_on_and_a_high_count_steps_back() {
        // 300 logs, one every 3 s: P-250 has 240 before its minute.
        let every = |extra| Fake { groups: (0..300).map(|i| (T0 + 3599 - 3 * i, 1)).collect(), extra, ..Fake::default() };
        for (extra, reads) in [(0, vec!["read 100@220"]), (-150, vec!["read 100@80", "read 100@180"]), (60, vec!["read 100@280", "read 100@180"])] {
            let (mock, t) = store(every(extra)).await;
            let (page, located) = place(&t, &hour(None), 250, T0 + 2849, 20, true).await.unwrap();
            assert_eq!((located, ids(&page)), (found(250, 13, 10), named(240..260)), "extra {extra}");
            assert_eq!(calls(&mock), [vec!["count 2880-3600"], reads].concat(), "extra {extra}");
        }
        let (mock, t) = store(every(500)).await;
        let (page, located) = place(&t, &hour(None), 250, T0 + 2849, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("incomplete"), named(0..20)));
        assert_eq!(calls(&mock), ["count 2880-3600", "read 100@720", "read 100@620", "read 100@520", "read 20@0"]);
    }

    /// The plan's own example (§2.2): newest first, s = 20, the log 6th of 50 in its minute at place 105, a count of
    /// 140: the read from 120 starts inside the minute, so the walk steps back to 20 and finds it in 3 calls.
    #[tokio::test]
    async fn a_count_too_high_inside_the_minute_steps_back() {
        let (mock, t) = store(Fake { extra: 40, ..Fake::of(&[(T0 + 3590, 100), (T0 + 3500, 50), (T0 + 3000, 200)]) }).await;
        let (page, located) = place(&t, &hour(None), 105, T0 + 3500, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (found(105, 6, 5), named(100..120)));
        assert_eq!(calls(&mock), ["count 3540-3600", "read 100@120", "read 100@20"]);
    }

    /// An incomplete read or count is asked once more (+1 call). A read still incomplete answers incomplete, never a
    /// miss (no context call); page 1 is then the read at offset 0 as SLS gave it, or a read of its own.
    #[tokio::test]
    async fn an_incomplete_read_is_asked_again_and_never_called_missing() {
        let (mock, t) = store(Fake { unfinished_reads: 1, ..Fake::of(&BUSY_HOUR) }).await;
        assert_eq!(place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap().1, found(150, 8, 10));
        assert_eq!(calls(&mock), ["count 3480-3600", "read 100@120", "read 100@120"]);
        let (mock, t) = store(Fake { unfinished_counts: 1, ..Fake::of(&BUSY_HOUR) }).await;
        assert_eq!(place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap().1, found(150, 8, 10));
        assert_eq!(calls(&mock), ["count 3480-3600", "count 3480-3600", "read 100@120"]);
        let (mock, t) = store(Fake { unfinished_reads: 2, ..Fake::of(&BUSY_HOUR) }).await;
        let (page, located) = place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("incomplete"), named(0..20)));
        assert_eq!(calls(&mock), ["count 3480-3600", "read 100@120", "read 100@120", "read 20@0"]);
        let (mock, t) = store(Fake { unfinished_reads: 2, ..Fake::of(&BUSY_HOUR) }).await;
        let (page, located) = place(&t, &hour(None), 45, T0 + 3590, 20, true).await.unwrap();
        assert_eq!((located, page.logs.len(), page.complete), (missed("incomplete"), 0, false));
        assert_eq!(calls(&mock), ["read 100@0", "read 100@0"]);
    }

    /// A read still incomplete when asked again places nothing, even with the log's pair in it: SLS may have left out
    /// rows listed before the log, so its place would be counted short. Here SLS got to all but a read's first 10 rows:
    /// trusted, P-150 would be no. 141 (offset 140).
    #[tokio::test]
    async fn a_read_still_incomplete_that_holds_the_log_places_nothing() {
        let partial = || Fake { unfinished_reads: 2, partial: true, ..Fake::of(&BUSY_HOUR) };
        let (mock, t) = store(partial()).await;
        let (page, located) = place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("incomplete"), named(0..20)));
        assert_eq!(calls(&mock), ["count 3480-3600", "read 100@120", "read 100@120", "read 20@0"]);
        // At offset 0: page 1 is that read as SLS gave it.
        let (mock, t) = store(partial()).await;
        let (page, located) = place(&t, &hour(None), 45, T0 + 3590, 20, true).await.unwrap();
        assert_eq!((located, ids(&page), page.complete), (missed("incomplete"), named(10..30), false));
        assert_eq!(calls(&mock), ["read 100@0", "read 100@0"]);
    }

    /// One locate makes at most LOCATE_CALLS SLS calls (plan §2.2 'Worst case': 26): the looks share all but two, every
    /// re-ask included, and the context call and page 1 keep one each. Past them a look answers as when its reads are
    /// used up. Here a link's time is a busy minute off: the first look reads through that minute (20 reads, the first
    /// asked again), and the look at the log's real time gets the 3 calls left: its count, asked again, and one read.
    #[tokio::test]
    async fn one_locate_makes_at_most_locate_calls_sls_calls() {
        let (mock, t) = store(Fake { unfinished_reads: 1, unfinished_counts: 1, ..Fake::of(&[(T0 + 3590, 1950), (T0 + 3000, 1000)]) }).await;
        let (page, located) = place(&t, &hour(None), 2900, T0 + 3590, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (json!({ "found": false, "why": "too_many", "read": 90 }), named(0..20)));
        let first_look = std::iter::once(0).chain(0..20).map(|k| format!("read 100@{}", k * 100));
        let sent: Vec<String> = first_look.chain(["context", "count 3060-3600", "count 3060-3600", "read 100@1940"].map(String::from)).collect();
        assert_eq!(calls(&mock), sent);
        assert_eq!(sent.len(), LOCATE_CALLS as usize - 1);
    }

    /// A minute busier than the reads reach: too_many with `read`, the distinct logs read in the log's minute (R × 20:
    /// 2,000, or 1,800 at 30 a page), page 1 from the first read. A count far too low spends every read in
    /// earlier-listed minutes: incomplete, after 21 calls.
    #[tokio::test]
    async fn a_busy_minute_is_too_many_and_a_short_count_is_incomplete() {
        for (size, r) in [(20u32, 100u64), (30, 90)] {
            let (mock, t) = store(Fake::of(&[(T0 + 3590, 2500)])).await;
            let (page, located) = place(&t, &hour(None), 2100, T0 + 3590, size, true).await.unwrap();
            assert_eq!(located, json!({ "found": false, "why": "too_many", "read": r * u64::from(LOCATE_READS) }));
            assert_eq!(ids(&page), named(0..size as usize));
            assert_eq!(calls(&mock), (0..u64::from(LOCATE_READS)).map(|k| format!("read {r}@{}", k * r)).collect::<Vec<_>>());
        }
        let (mock, t) = store(Fake { extra: -2500, ..Fake::of(&[(T0 + 3590, 2500), (T0 + 3500, 10)]) }).await;
        let (page, located) = place(&t, &hour(None), 2505, T0 + 3500, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("incomplete"), named(0..20)));
        let sent = calls(&mock);
        assert_eq!((sent.len(), sent[0].as_str(), sent[20].as_str()), (21, "count 3540-3600", "read 100@1900"));
    }

    /// More than LOCATE_DEPTH logs listed before the log's minute: too_deep with `before`, and no read but page 1's.
    /// Exactly LOCATE_DEPTH is read, at its deep offset.
    #[tokio::test]
    async fn a_deep_log_is_too_deep_without_reading() {
        let depth = LOCATE_DEPTH as usize;
        let (mock, t) = store(Fake::of(&[(T0 + 3590, depth + 1), (T0 + 3500, 10)])).await;
        let (page, located) = place(&t, &hour(None), depth + 4, T0 + 3500, 20, true).await.unwrap();
        assert_eq!(located, json!({ "found": false, "why": "too_deep", "before": LOCATE_DEPTH + 1 }));
        assert_eq!(ids(&page), named(0..20));
        assert_eq!(calls(&mock), ["count 3540-3600", "read 20@0"]);
        let (mock, t) = store(Fake::of(&[(T0 + 3590, depth), (T0 + 3500, 10)])).await;
        let (page, located) = place(&t, &hour(None), depth + 3, T0 + 3500, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (found(1_000_003, 50_001, 3), named(1_000_000..1_000_010)));
        assert_eq!(calls(&mock), ["count 3540-3600", "read 100@999980"]);
    }

    /// The reads covered the log's minute and it is not there: one GetContextLogs. gone (SLS has no such log, or answers
    /// another one), not_in_search (the query leaves it out, or SLS puts it outside the window), or one more look at
    /// the time SLS gives (a link a few minutes off), with no second context call.
    #[tokio::test]
    async fn a_miss_asks_context_once_gone_not_in_search_or_its_real_time() {
        let miss = ["count 3480-3600", "read 100@120", "context", "read 20@0"];
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &hour(None), 999, T0 + 3430, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("gone"), named(0..20)));
        assert_eq!(calls(&mock), miss);
        let mut other = row(7, T0 + 3590);
        other["__index_number__"] = json!("0");
        let (mock, t) = store(Fake { context: Some((200, json!({ "logs": [other], "progress": "Complete" }))), ..Fake::of(&BUSY_HOUR) }).await;
        assert_eq!(place(&t, &hour(None), 999, T0 + 3430, 20, true).await.unwrap().1, missed("gone"));
        assert_eq!(calls(&mock), miss);
        // The query leaves it out.
        let hidden = || Fake { hidden: vec![150], ..Fake::of(&BUSY_HOUR) };
        let (mock, t) = store(hidden()).await;
        assert_eq!(place(&t, &hour(Some("level: ERROR")), 150, T0 + 3430, 20, true).await.unwrap().1, missed("not_in_search"));
        assert_eq!(calls(&mock), miss);
        // A time a few minutes off: SLS gives the real one, and the second look finds it (5 calls).
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        assert_eq!(place(&t, &hour(None), 150, T0 + 3100, 20, true).await.unwrap().1, found(150, 8, 10));
        assert_eq!(calls(&mock), ["count 3120-3600", "read 100@160", "context", "count 3480-3600", "read 100@120"]);
        // Not in the second look either.
        let (mock, t) = store(hidden()).await;
        assert_eq!(place(&t, &hour(Some("level: ERROR")), 150, T0 + 3100, 20, true).await.unwrap().1, missed("not_in_search"));
        assert_eq!(calls(&mock), ["count 3120-3600", "read 100@160", "context", "count 3480-3600", "read 100@120", "read 20@0"]);
        // Its real time outside the window; page 1 from the read at offset 0.
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let (page, located) = place(&t, &Search { from: T0 + 3000, to: T0 + 3420, ..hour(None) }, 150, T0 + 3100, 20, true).await.unwrap();
        assert_eq!((located, ids(&page)), (missed("not_in_search"), named(162..182)));
        assert_eq!(calls(&mock), ["count 3120-3420", "read 100@0", "context"]);
    }

    /// A refused or failed context call cannot tell gone from not_in_search: not_found (plan case 24).
    #[tokio::test]
    async fn a_refused_context_is_not_found() {
        for (status, code) in [(401, "Unauthorized"), (403, "Forbidden"), (500, "InternalServerError")] {
            let (mock, t) = store(Fake { context: Some((status, json!({ "errorCode": code, "errorMessage": "refused" }))), ..Fake::of(&BUSY_HOUR) }).await;
            let (page, located) = place(&t, &hour(None), 999, T0 + 3430, 20, true).await.unwrap();
            assert_eq!((located, ids(&page)), (missed("not_found"), named(0..20)), "{status}");
            assert_eq!(calls(&mock), ["count 3480-3600", "read 100@120", "context", "read 20@0"]);
        }
    }

    /// A query with a | part, or a log outside [from, to), answers page 1 with its one read; `to` itself is outside,
    /// `from` inside.
    #[tokio::test]
    async fn analytic_and_outside_window_answer_the_first_page_with_one_read() {
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        assert_eq!(place(&t, &hour(Some("* | select count(*) as n")), 45, T0 + 3590, 20, true).await.unwrap().1, missed("analytic"));
        assert_eq!(calls(&mock), ["sql"]);
        for time in [T0 + 3600, T0 - 1, 0] {
            let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
            let (page, located) = place(&t, &hour(None), 45, time, 20, true).await.unwrap();
            assert_eq!((located, ids(&page)), (missed("outside_window"), named(0..20)), "{time}");
            assert_eq!(calls(&mock), ["read 20@0"]);
        }
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        assert_eq!(place(&t, &Search { from: T0 + 3000, ..hour(None) }, 162, T0 + 3000, 20, true).await.unwrap().1, found(162, 9, 2));
        assert_eq!(calls(&mock), ["count 3060-3600", "read 100@160"]);
    }

    /// The walk stops at LOCATE_DEADLINE (3 s in tests): timeout with `seconds`, page 1 from the read at offset 0.
    #[tokio::test]
    async fn the_deadline_answers_timeout_with_the_first_page() {
        // 10,000 logs in one second, each answer 400 ms late: time runs out before the reads reach P-9000.
        let fake = Arc::new(Fake::of(&[(T0 + 3590, 10_000)]));
        let mock = serve_slow(Duration::from_millis(400), move |req| fake.answer(req)).await;
        let t = Target::at(&mock.url, None, None);
        let started = std::time::Instant::now();
        let (page, located) = place(&t, &hour(None), 9_000, T0 + 3590, 20, true).await.unwrap();
        let took = started.elapsed();
        assert_eq!(LOCATE_DEADLINE, Duration::from_secs(3));
        assert_eq!((located, ids(&page)), (json!({ "found": false, "why": "timeout", "seconds": 3 }), named(0..20)));
        let sent = calls(&mock);
        assert!((3..=9).contains(&sent.len()), "{sent:?}");
        assert_eq!(sent, (0..sent.len()).map(|k| format!("read 100@{}", k * 100)).collect::<Vec<_>>());
        assert!(took >= LOCATE_DEADLINE && took < LOCATE_DEADLINE + Duration::from_secs(2), "{took:?}");
    }

    /// SLS throttling a read or the count is the answer's error, retryable, never a reason.
    #[tokio::test]
    async fn a_throttled_read_is_the_error_not_a_reason() {
        for (kind, sent) in [("log", vec!["count 3480-3600", "read 100@120"]), ("histogram", vec!["count 3480-3600"])] {
            let (mock, t) = store(Fake { throttled: Some(kind), ..Fake::of(&BUSY_HOUR) }).await;
            let e = place(&t, &hour(None), 150, T0 + 3430, 20, true).await.unwrap_err();
            assert_eq!((e.code.as_str(), e.retryable), ("TOO_FREQUENT", true), "{kind}");
            assert_eq!(calls(&mock), sent);
        }
    }

    /// The log's pair, the page size and the search are checked before any SLS call.
    #[tokio::test]
    async fn locate_checks_the_log_and_page_size_before_any_call() {
        let (mock, t) = store(Fake::of(&BUSY_HOUR)).await;
        let long = "P".repeat(513);
        for (log, size, says) in [
            ((T0 + 3590, "P 1", "M"), 20, "packId"),
            ((T0 + 3590, "P-1", ""), 20, "packMeta"),
            ((T0 + 3590, long.as_str(), "M"), 20, "packId"),
            ((T0 + 3590, "P-1", "M"), 0, "line is 1-100"),
            ((T0 + 3590, "P-1", "M"), 101, "line is 1-100"),
        ] {
            let e = locate(&t, &hour(None), log, Some(size), true).await.unwrap_err();
            assert_eq!(e.code, "INVALID_ARGS", "{log:?} {size}");
            assert!(e.message_en.contains(says), "{}", e.message_en);
        }
        assert_eq!(locate(&t, &Search { to: T0, ..hour(None) }, (T0, "P-1", "M"), Some(20), true).await.unwrap_err().code, "INVALID_ARGS");
        assert!(mock.requests().is_empty());
    }
}

#[tokio::test]
async fn regions_keeps_those_with_projects_most_first_and_ignores_the_rest() {
    let many = serve(|_| Resp::json(200, json!({ "count": 1, "total": 9, "projects": [] }))).await;
    let few = serve(|_| Resp::json(200, json!({ "count": 1, "total": 2, "projects": [] }))).await;
    let none = serve(|_| Resp::json(200, json!({ "count": 0, "total": 0, "projects": [] }))).await;
    let odd = serve(|_| Resp::json(403, json!({ "errorCode": "Unauthorized", "errorMessage": "region not open" }))).await;
    let probe = |r: &str, url: &str| (r.to_owned(), format!("{r}.log.aliyuncs.com"), Target::at(url, None, None));
    let found = regions_of(vec![probe("cn-a", &few.url), probe("cn-b", &none.url), probe("cn-c", &many.url), probe("cn-d", &odd.url)]).await.unwrap();
    assert_eq!(found.iter().map(|f| (f.region.as_str(), f.projects)).collect::<Vec<_>>(), vec![("cn-c", 9), ("cn-a", 2)]);
    assert_eq!(found[0].endpoint, "cn-c.log.aliyuncs.com");
}

#[tokio::test]
async fn regions_says_the_key_is_refused_when_every_region_refuses_it() {
    let refused = serve(|_| Resp::json(401, json!({ "errorCode": "InvalidAccessKeyId.NotFound", "errorMessage": "no such key" }))).await;
    let error = regions_of(vec![("cn-a".into(), "x".into(), Target::at(&refused.url, None, None)), ("cn-b".into(), "y".into(), Target::at(&refused.url, None, None))]).await.unwrap_err();
    assert_eq!(error.code, "CREDENTIALS_REJECTED");
    // Answered but empty everywhere: no projects, not an error.
    let empty = serve(|_| Resp::json(200, json!({ "count": 0, "total": 0, "projects": [] }))).await;
    assert!(regions_of(vec![("cn-a".into(), "x".into(), Target::at(&empty.url, None, None))]).await.unwrap().is_empty());
}

#[test]
fn local_key_reads_the_alibaba_sls_mcp_env_then_the_aliyun_cli() {
    let home = std::env::temp_dir().join(format!("pg-sls-home-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(home.join(".aliyun")).unwrap();
    assert_eq!(local_key(&home), None);
    std::fs::write(home.join(".aliyun/config.json"), r#"{"current":"work","profiles":[{"name":"default","access_key_id":"A0","access_key_secret":"S0"},{"name":"work","access_key_id":"A1","access_key_secret":"S1"}]}"#).unwrap();
    assert_eq!(local_key(&home), Some(LocalKey { access_key_id: "A1".into(), access_key_secret: "S1".into(), from: "~/.aliyun/config.json".into() }));
    // A project-level alibaba-sls server wins over another server holding a key, and over the CLI.
    std::fs::write(home.join(".claude.json"), r#"{"mcpServers":{"other":{"env":{"ALIBABA_CLOUD_ACCESS_KEY_ID":"O","ALIBABA_CLOUD_ACCESS_KEY_SECRET":"OS"}}},"projects":{"/p":{"mcpServers":{"alibaba-sls":{"env":{"ALIBABA_CLOUD_ACCESS_KEY_ID":" K ","ALIBABA_CLOUD_ACCESS_KEY_SECRET":"KS"}}}}}}"#).unwrap();
    assert_eq!(local_key(&home), Some(LocalKey { access_key_id: "K".into(), access_key_secret: "KS".into(), from: "~/.claude.json".into() }));
    // A server without both values is passed over.
    std::fs::write(home.join(".claude.json"), r#"{"mcpServers":{"alibaba-sls":{"env":{"ALIBABA_CLOUD_ACCESS_KEY_ID":"K"}}}}"#).unwrap();
    assert_eq!(local_key(&home).unwrap().from, "~/.aliyun/config.json");
    // Codex keeps its servers in TOML, either as an [..env] table or inline; it is looked at after Claude Code.
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    std::fs::write(home.join(".codex/config.toml"), "model = \"x\"\n[mcp_servers.aliyun-sls]\ncommand = \"uvx\"\nenv = { ALIBABA_CLOUD_ACCESS_KEY_ID = \"C1\", ALIBABA_CLOUD_ACCESS_KEY_SECRET = \"CS1\" }\n[mcp_servers.alibaba-sls]\ncommand = \"uvx\"\n[mcp_servers.alibaba-sls.env]\nALIBABA_CLOUD_ACCESS_KEY_ID = \"C2\"\nALIBABA_CLOUD_ACCESS_KEY_SECRET = \"CS2\"\n").unwrap();
    assert_eq!(local_key(&home), Some(LocalKey { access_key_id: "C2".into(), access_key_secret: "CS2".into(), from: "~/.codex/config.toml".into() }));
    std::fs::write(home.join(".codex/config.toml"), "not [ toml").unwrap();
    std::fs::create_dir_all(home.join(".gemini")).unwrap();
    std::fs::write(home.join(".gemini/settings.json"), r#"{"mcpServers":{"sls":{"env":{"ALIBABA_CLOUD_ACCESS_KEY_ID":"G","ALIBABA_CLOUD_ACCESS_KEY_SECRET":"GS"}}}}"#).unwrap();
    assert_eq!(local_key(&home).unwrap().from, "~/.gemini/settings.json");
    std::fs::remove_dir_all(&home).unwrap();
}

/// Two fake regions, each a mock server: `here` answers ProjectNotExist for every project call and lists no project;
/// `there` lists `project` (its own region field) and answers the reads.
async fn two_regions(project: &'static str, there_region: &'static str) -> (crate::ops::http::mock::Mock, crate::ops::http::mock::Mock) {
    let here = serve(|req: &Req| match req.path.split_once('?').map_or(req.path.as_str(), |(p, _)| p) {
        "/" => Resp::json(200, json!({ "count": 0, "total": 0, "projects": [] })),
        _ => Resp::json(404, json!({ "errorCode": "ProjectNotExist", "errorMessage": "Project does not exist" })),
    })
    .await;
    let there = serve(move |req: &Req| match req.path.split_once('?').map_or(req.path.as_str(), |(p, _)| p) {
        // ListProject's projectName is a fuzzy match: a longer name is listed too, and must not count.
        "/" => Resp::json(200, json!({ "count": 2, "total": 2, "projects": [{ "projectName": format!("{project}-old"), "region": there_region }, { "projectName": project, "region": there_region }] })),
        _ => answer(req),
    })
    .await;
    (here, there)
}

/// A project kept in another region than SLS is connected to is found there (every region's project list is asked,
/// once: the answer is kept) and read there, with no region given by anyone.
#[tokio::test]
async fn a_project_in_another_region_is_found_and_read_there() {
    let (here, there) = two_regions("far-project-a", "zz-two-1").await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-one-1", &here.url), ("zz-two-1", &there.url)]);
    assert_eq!(region_of(&t, "far-project-a").await.unwrap(), "zz-two-1");
    let lists = |m: &crate::ops::http::mock::Mock| m.requests().iter().filter(|r| r.path.starts_with("/?") || r.path == "/").count();
    let (listed_here, listed_there) = (lists(&here), lists(&there));
    let found = index(&t, "far-project-a", "app-log").await.unwrap();
    assert!(!found.fields.is_empty(), "read at the region that holds it");
    assert!(here.requests().iter().all(|r| !r.path.starts_with("/logstores")), "never read at the connected region");
    // Asked again: the region is known, nothing is looked up again.
    index(&t, "far-project-a", "app-log").await.unwrap();
    assert_eq!((lists(&here), lists(&there)), (listed_here, listed_there), "the region is kept");
}

/// Connected to one region, a project nobody stored a region for: the first read meets ProjectNotExist, Penguin finds
/// the region that holds it and reads there (first use), and later reads go straight there.
#[tokio::test]
async fn a_read_of_a_project_not_in_the_connected_region_goes_to_its_own_region() {
    let (here, there) = two_regions("far-project-b", "zz-four-1").await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-three-1", &here.url), ("zz-four-1", &there.url)]);
    let s = Search { project: "far-project-b", logstore: "app-log", from: 1_700_000_000, to: 1_700_003_600, query: None, topic: None };
    histogram(&t, &s).await.unwrap();
    let asked_here = here.requests().iter().filter(|r| r.path.starts_with("/logstores")).count();
    histogram(&t, &s).await.unwrap();
    assert_eq!(here.requests().iter().filter(|r| r.path.starts_with("/logstores")).count(), asked_here, "the second read goes straight to its region");
}

/// A project no region lists: a plain reason, never a guess.
#[tokio::test]
async fn a_project_no_region_holds_says_so_plainly() {
    let (here, other) = two_regions("someone-else", "zz-six-1").await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-five-1", &here.url), ("zz-six-1", &other.url)]);
    let error = region_of(&t, "no-such-project").await.unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");
    assert!(error.message_en.contains("no-such-project") && error.message_en.contains("region"), "{error:?}");
    assert!(error.message_zh.contains("no-such-project"), "{error:?}");
    let read = index(&t, "no-such-project", "app-log").await.unwrap_err();
    assert_eq!(read.code, "NOT_FOUND");
    assert!(read.message_en.contains("no-such-project"), "{read:?}");
}

/// A region that did not answer may hold the project: never "no region holds it" then, but a retryable reason that names
/// it (a fill leaves the logstore without a region). A region that refuses the key counts as answered: it cannot see it.
#[tokio::test]
async fn a_region_that_did_not_answer_is_never_reported_as_not_found() {
    let (here, other) = two_regions("someone-else-b", "zz-ten-1").await;
    let broken = serve(|_| Resp::json(500, json!({ "errorCode": "InternalServerError", "errorMessage": "boom" }))).await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-nine-1", &here.url), ("zz-ten-1", &other.url), ("zz-eleven-1", &broken.url)]);
    let error = region_of(&t, "held-by-the-broken-one").await.unwrap_err();
    assert_ne!(error.code, "NOT_FOUND", "{error:?}");
    assert!(error.retryable && error.message_en.contains("zz-eleven-1") && error.message_zh.contains("zz-eleven-1"), "{error:?}");
    let one = crate::sites::SiteSlsLogstore { project: "held-by-the-broken-one".into(), logstore: "app-log".into(), region: None };
    let mut list = vec![one];
    let missing = fill_regions(&t, &mut list).await;
    assert_eq!((list[0].region.as_deref(), missing[0].1.code.as_str() != "NOT_FOUND"), (None, true));
    let refused = serve(|_| Resp::json(403, json!({ "errorCode": "Unauthorized", "errorMessage": "denied by policy" }))).await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-nine-1", &here.url), ("zz-twelve-1", &refused.url)]);
    assert_eq!(region_of(&t, "seen-by-no-region").await.unwrap_err().code, "NOT_FOUND");
}

/// A region kept from before that no longer holds the project (moved to the connected region): the read falls back to
/// the connected region and is answered there, not with the old region's ProjectNotExist.
#[tokio::test]
async fn a_stale_known_region_falls_back_to_the_connected_one() {
    let (stale, here) = two_regions("moved-project", "zz-home-1").await;
    let t = Target { region: Some("zz-home-1".into()), ..Target::at(&here.url, None, None).with_test_regions(&[("zz-home-1", &here.url), ("zz-old-1", &stale.url)]) };
    REGION_OF.lock().unwrap().insert(region_key(&t, "moved-project"), "zz-old-1".into());
    let found = index(&t, "moved-project", "app-log").await.unwrap();
    assert!(!found.fields.is_empty());
    assert!(stale.requests().iter().any(|r| r.path.starts_with("/logstores")), "the old region was asked first");
    assert_eq!(known_region(&t, "moved-project").as_deref(), Some("zz-home-1"));
}

/// Saving logstores: a missing region is filled from the region that holds the project; one no region holds is named
/// with why; a stored region is kept as it is.
#[tokio::test]
async fn missing_regions_are_filled_before_a_save() {
    let (here, there) = two_regions("far-project-c", "zz-eight-1").await;
    let t = Target::at(&here.url, None, None).with_test_regions(&[("zz-seven-1", &here.url), ("zz-eight-1", &there.url)]);
    let one = |p: &str, r: Option<&str>| crate::sites::SiteSlsLogstore { project: p.into(), logstore: "app-log".into(), region: r.map(str::to_owned) };
    let mut list = vec![one("far-project-c", None), one("kept-project", Some("zz-seven-1")), one("nowhere-project", None)];
    let missing = fill_regions(&t, &mut list).await;
    assert_eq!(list[0].region.as_deref(), Some("zz-eight-1"));
    assert_eq!(list[1].region.as_deref(), Some("zz-seven-1"));
    assert_eq!(list[2].region, None);
    assert_eq!(missing.len(), 1);
    assert_eq!((missing[0].0, missing[0].1.code.as_str()), (2, "NOT_FOUND"));
}

/// CP UAT 2026-11-29 #39: an SQL query pages by its own LIMIT; the next page's LIMIT is told, never guessed.
#[test]
fn the_next_page_of_an_sql_query_moves_its_own_limit_on() {
    let q = "* | select \"__tag__:_pod_name_\" as pod, count(*) as n group by pod order by n desc";
    assert_eq!(own_limit(&format!("{q} limit 0, 5")), Some((0, 5)));
    assert_eq!(own_limit(&format!("{q} LIMIT 10,5")), Some((10, 5)));
    assert_eq!(own_limit(&format!("{q} limit 20")), Some((0, 20)));
    for none in [q.to_owned(), "level: ERROR".to_owned(), format!("{q} limit x"), format!("{q} limit 1,2,3"), format!("{q} limit 0"), format!("{q} limit 5 offset 10")] {
        assert_eq!(own_limit(&none), None, "{none}");
    }
}

/// sls-colour 2026-11-29 (B): the bars split by level. Four more histogram reads at once (errors; warnings that are not
/// errors; each by a `level` field and by the log's words): the field when it finds any (words ignore case), else the
/// words; none for an analytic query or when neither can be asked.
#[tokio::test]
async fn levels_split_each_bucket_into_errors_and_warnings() {
    fn qv(req: &Req, key: &str) -> String {
        url::form_urlencoded::parse(req.path.split_once('?').map_or("", |(_, q)| q).as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned()).unwrap_or_default()
    }
    fn answer(req: &Req) -> Resp {
        let (path, query) = (req.path.split('?').next().unwrap_or(""), qv(req, "query"));
        let rows = |a: u64, b: u64| Resp::json(200, json!([{ "from": 1, "to": 2, "count": a, "progress": "Complete" }, { "from": 2, "to": 3, "count": b, "progress": "Complete" }])).with("x-log-progress", "Complete");
        let refused = || Resp::json(400, json!({ "errorCode": "ParameterInvalid", "errorMessage": "not indexed" }));
        let field = query.contains("level: ");
        // `words`: full text, no level field; `fielded`: a level field, no full text; `both`; `quiet`: a level field
        // that finds nothing (the words do); `bare`: neither.
        match (path, field) {
            ("/logstores/bare", _) | ("/logstores/words", true) | ("/logstores/fielded", false) => refused(),
            ("/logstores/quiet", true) => rows(0, 0),
            _ if query.contains("WARN") => rows(4, 0),
            _ => rows(2, 5),
        }
    }
    let mock = serve(answer).await;
    let t = Target::at(&mock.url, None, None);
    let s = |logstore, query| Search { project: "demo-project", logstore, from: 1_700_000_000, to: 1_700_003_600, query, topic: None };

    let got = levels(&t, &s("words", Some("app: pay"))).await.expect("levels by words");
    assert_eq!((got.by, got.bad, got.warn, got.complete), ("words", 7, 4, true));
    assert_eq!(got.buckets, vec![LevelCount { bad: 2, warn: 4 }, LevelCount { bad: 5, warn: 0 }]);
    let asked: Vec<String> = mock.requests().iter().map(|r| qv(r, "query")).collect();
    assert!(asked.contains(&"(app: pay) and (ERROR or FATAL or PANIC or CRITICAL)".to_owned()), "{asked:?}");
    assert!(asked.contains(&"(app: pay) and (WARN or WARNING) not (ERROR or FATAL or PANIC or CRITICAL)".to_owned()), "{asked:?}");
    assert!(asked.contains(&"(app: pay) and (level: ERROR or level: FATAL or level: PANIC or level: CRITICAL)".to_owned()), "{asked:?}");
    assert_eq!(asked.len(), 4, "four reads, at once");

    let got = levels(&t, &s("fielded", None)).await.expect("levels by the level field");
    assert_eq!((got.by, got.bad, got.warn), ("level", 7, 4));
    assert_eq!(levels(&t, &s("both", None)).await.map(|l| l.by), Some("level"), "the field is preferred");
    assert_eq!(levels(&t, &s("quiet", None)).await.map(|l| (l.by, l.bad)), Some(("words", 7)), "a field that finds nothing gives way to the words");

    assert!(levels(&t, &s("bare", None)).await.is_none(), "no way to tell a level: no split (one colour)");
    let before = mock.requests().len();
    assert!(levels(&t, &s("words", Some("* | select count(*)"))).await.is_none(), "an analytic query is not split");
    assert_eq!(mock.requests().len(), before, "and nothing is asked for it");
}

/// SLS refusing an IDaaS role's temporary credentials is said as that, with SLS's code: never "sign in to IDaaS again"
/// (IDaaS gave them just now; owner report 2026-12-09).
#[tokio::test]
async fn sls_refusing_a_roles_temporary_credentials_is_not_an_expired_idaas_sign_in() {
    const ROLE: &str = "acs:ram::1:role/monitoring-1209";
    let t = Target::at("http://127.0.0.1:1", None, None).with_role(ROLE);
    for code in ["SignatureNotMatch", "InvalidAccessKeyId", "InvalidAccessKeyId.NotFound", "SecurityTokenExpired", "InvalidSecurityToken"] {
        let body = json!({"errorCode": code, "errorMessage": "fixture"}).to_string();
        let e = role_refused(&t, ROLE, None, "/", &[], (401, &body, Some("5F1D-REQ-1209")), false).await.unwrap();
        assert_eq!(e.code, "IDAAS_STS_REJECTED", "{code}");
        // 复制给管理员 and the AI's fix hint, as for every other refusal that is not a sign-in.
        let details = e.details.as_deref().unwrap();
        assert_eq!(details["requestId"], "5F1D-REQ-1209");
        assert!(details["fix"].as_str().unwrap().contains("forAdmin"), "{}", details["fix"]);
        let zh = details["forAdmin"]["zh"].as_str().unwrap();
        let en = details["forAdmin"]["en"].as_str().unwrap();
        for part in ["SLS「接受临时凭据」失败", "monitoring-1209", "UID 1", code, "HTTP 401", "5F1D-REQ-1209", "UTC+8"] {
            assert!(zh.contains(part), "{part} missing: {zh}");
        }
        assert!(en.contains("SLS accepting the temporary credentials failed") && en.contains(code) && en.contains("5F1D-REQ-1209"), "{en}");
        assert!(e.message_zh.contains(code) && e.message_en.contains(code) && e.message_en.contains("monitoring-1209"), "{}", e.message_en);
        assert!(!e.message_en.contains("Sign in to IDaaS again") && !e.message_en.contains("rejected the AccessKey"), "{}", e.message_en);
        assert!(refused(&e), "a region that refused the role's credentials holds no project");
    }
}
