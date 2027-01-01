//! Each builder on synthetic inputs shaped like the dialog's samples (`example.invalid` hosts, fake values).
use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::ConfirmSummary;

fn rows(r: &Readable) -> Vec<&Row> {
    r.sections.iter().flat_map(|s| &s.rows).collect()
}

fn by_key<'a>(r: &'a Readable, key: &str) -> &'a Row {
    rows(r).into_iter().find(|row| row.raw_key.as_deref() == Some(key)).unwrap_or_else(|| panic!("no row {key}: {r:#?}"))
}

fn jenkins_sample() -> Value {
    json!({
        "idempotency_key": "cp-uat-create-player-internal-route-hmac-r1-20261202",
        "job": "FPMS_NT/FPMS-NT-SWIM-CREATE",
        "parameters": {
            "ENV_TYPE": "uat",
            "FPMS_NT_SERVICES": "player-private,promotion,ccms,ccms-rust,payment-public,provider-public",
            "FPMS_SERVICES": "mgnt,mgnt-webserver",
            "FRONTEND": true,
            "NAMESPACE": "player-internal-route-r1",
            "SITE": "cp"
        }
    })
}

#[test]
fn jenkins_trigger_reads_the_place_from_its_parameters_and_lists_what_it_deploys() {
    let r = jenkins_trigger(&jenkins_sample());
    assert_eq!(r.headline, t("在 CP UAT 部署 8 个服务和前端", "Deploy 8 services and the frontend to CP UAT"));
    assert_eq!(r.place, Some(Place { site: Some("CP".into()), env: Some("UAT".into()), derived_from: Some("SITE / ENV_TYPE".into()), found: false }));
    assert_eq!(r.badge, Some(t("会部署 8 个服务和前端", "Deploys 8 services and the frontend")));
    assert_eq!(by_key(&r, "FPMS_NT_SERVICES").value, list(["player-private", "promotion", "ccms", "ccms-rust", "payment-public", "provider-public"]));
    assert_eq!(by_key(&r, "FPMS_NT_SERVICES").label.zh, "FPMS NT 服务");
    assert_eq!(by_key(&r, "FRONTEND").value, ReadableValue::Bool { value: true });
    assert_eq!(by_key(&r, "NAMESPACE").value, text("player-internal-route-r1"));
    assert_eq!(by_key(&r, "job").value, text("FPMS_NT/FPMS-NT-SWIM-CREATE"));
    assert!(rows(&r).iter().all(|row| row.raw_key.as_deref() != Some("idempotency_key") && row.source == Source::Ai));
    // The place chips say SITE / ENV_TYPE already; the namespace is part of the target.
    assert!(rows(&r).iter().all(|row| !matches!(row.raw_key.as_deref(), Some("SITE" | "ENV_TYPE"))));
    let target = &r.sections.iter().find(|s| s.title.zh == "目标").unwrap().rows;
    assert!(target.iter().any(|row| row.raw_key.as_deref() == Some("NAMESPACE")));
    // A deploy is amber: it starts at once.
    assert_eq!(r.warnings.iter().map(|w| w.level).collect::<Vec<_>>(), vec![Level::Warn]);
}

#[test]
fn jenkins_trigger_counts_only_what_the_job_deploys() {
    let r = jenkins_trigger(&json!({ "job": "x/y", "parameters": {
        "SITE": "cp", "ENV_TYPE": "uat", "SKIP_FRONTEND": true, "SERVICE_VERSION": "1.2.3", "EXCLUDE_SERVICES": "a,b", "API_SERVICES": "p,q"
    } }));
    assert_eq!(r.headline.zh, "在 CP UAT 部署 2 个服务");
    assert_eq!(r.badge.as_ref().unwrap().zh, "会部署 2 个服务");
    assert_eq!(by_key(&r, "SKIP_FRONTEND").value, ReadableValue::Bool { value: true });
    assert_eq!(by_key(&r, "SERVICE_VERSION").value, text("1.2.3"));
    assert_eq!(by_key(&r, "EXCLUDE_SERVICES").value, text("a,b"));
    let other = &r.sections.iter().find(|s| s.title.zh == "其它参数").unwrap().rows;
    assert_eq!(other.len(), 3);
}

/// FPMS_NT/FPMS-NT-SWIM-UPDATE names its lists SERVICES_FPMS_NT / SERVICES_FPMS: those are what it deploys; a
/// SERVICES_*_VERSION or SKIP_SERVICES_* is not.
#[test]
fn a_services_prefix_counts_as_what_it_deploys() {
    let r = jenkins_trigger(&json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "parameters": {
        "ENV_TYPE": "uat", "SERVICES_FPMS_NT": "ccms-web", "SERVICES_FPMS": "", "SERVICES_FPMS_VERSION": "1.2", "SKIP_SERVICES_CHECK": "yes-please"
    } }));
    assert_eq!(r.headline.zh, "在 UAT 部署 1 个服务");
    assert_eq!(r.badge, Some(t("会部署 1 个服务", "Deploys 1 service")));
    assert_eq!(by_key(&r, "SERVICES_FPMS_NT").value, list(["ccms-web"]));
    assert_eq!(by_key(&r, "SERVICES_FPMS").value, list(Vec::<String>::new()));
    let mut other: Vec<&str> = r.sections.iter().find(|s| s.title.zh == "其它参数").unwrap().rows.iter().filter_map(|row| row.raw_key.as_deref()).collect();
    other.sort_unstable();
    assert_eq!(other, vec!["SERVICES_FPMS_VERSION", "SKIP_SERVICES_CHECK"]);
    assert_eq!(r.warnings.iter().map(|w| w.level).collect::<Vec<_>>(), vec![Level::Warn]);
}

#[test]
fn a_cut_list_says_how_many_are_left_out() {
    let r = Readable::new(t("h", "h")).section(t("s", "s"), vec![row(t("k", "k"), None, list((0..1500).map(|i| i.to_string())))]);
    let ReadableValue::List { items } = &r.cleaned().sections[0].rows[0].value else { panic!() };
    assert_eq!(items.len(), 1000);
    assert_eq!(items.last().unwrap(), "… +501");
}

#[test]
fn jenkins_trigger_without_a_place_says_so_and_reads_string_booleans() {
    let r = jenkins_trigger(&json!({ "job": "tools/cleanup", "parameters": { "DRY_RUN": "false", "BRANCH": "main" } }));
    assert_eq!(r.headline.zh, "运行 Jenkins 任务 cleanup");
    assert_eq!(r.place, None);
    assert_eq!(r.badge, None);
    assert_eq!(by_key(&r, "DRY_RUN").value, ReadableValue::Bool { value: false });
    assert_eq!(by_key(&r, "BRANCH").label.zh, "分支");
    assert_eq!(r.warnings[0].level, Level::Info);
}

#[test]
fn jenkins_rerun_card_lists_what_differs_and_what_is_not_copied() {
    use crate::ops::jenkins::rerun::{Rerun, Row as Ran, State};
    let r = |name: &str, state: State, old: Option<&str>, send: Option<&str>| Ran { name: name.into(), state, old: old.map(Into::into), send: send.map(Into::into), why: None, gone: vec![], bytes: None };
    let plan = Rerun::of(25473, vec![
        r("ENV_TYPE", State::Same, Some("uat"), Some("uat")),
        r("NAMESPACE", State::Unread, Some("ns-a"), Some("ns-a")),
        r("FPMS_NT_SERVICES", State::Same, Some("ccms-web"), Some("ccms-web")),
        r("VERSION", State::Override, Some("121212121"), Some("121212122")),
        r("SKIP_TESTS", State::Added, None, Some("false")),
        r("IMAGE_TAG", State::Hidden, Some("img-abc"), Some("img-def")),
        r("DEPLOY_PASSWORD", State::Password, None, None),
        r("USE_DOCKER_CACHE", State::Same, Some("true"), Some("true")),
        r("OLD_FLAG", State::Removed, Some("true"), None),
    ]);
    let card = jenkins_rerun("FPMS_NT/FPMS-NT-SWIM-UPDATE", "jenkins.example.invalid", &plan);
    assert_eq!((card.headline.zh.as_str(), card.headline.en.as_str()), ("照 #25473 重跑：构建 FPMS-NT-SWIM-UPDATE", "Rerun #25473: build FPMS-NT-SWIM-UPDATE"));
    assert_eq!(card.badge, Some(t("会部署 1 个服务", "Deploys 1 service")));
    let titles: Vec<&str> = card.sections.iter().map(|s| s.title.zh.as_str()).collect();
    assert_eq!(titles, vec!["目标", "要部署什么", "和 #25473 不一样", "带不上", "其它参数"]);
    let target: Vec<(&str, Source)> = card.sections[0].rows.iter().map(|row| (row.label.zh.as_str(), row.source)).collect();
    // A value whose choices could not be read stays where it is, said in its label.
    assert_eq!(target, vec![("Jenkins", Source::Penguin), ("任务", Source::Ai), ("照哪次构建", Source::Penguin), ("泳道（namespace）（读不到选项，没检查）", Source::Penguin)]);
    // Copied values are Penguin's; only the AI's change is marked 改, its values in full (a hidden one too: the owner's card).
    assert_eq!((by_key(&card, "FPMS_NT_SERVICES").source, by_key(&card, "USE_DOCKER_CACHE").source), (Source::Penguin, Source::Penguin));
    let version = by_key(&card, "VERSION");
    assert_eq!((version.change, version.source, &version.value), (Some(RowChange::Change), Source::Ai, &ReadableValue::Change { before: Some("121212121".into()), after: Some("121212122".into()) }));
    assert_eq!(by_key(&card, "IMAGE_TAG").value, ReadableValue::Change { before: Some("img-abc".into()), after: Some("img-def".into()) });
    assert_eq!(by_key(&card, "SKIP_TESTS").value, ReadableValue::Change { before: None, after: Some("false".into()) });
    // Not copied: said in the label, no add / change / remove tag; a removed one shows what it was.
    let left_out = &card.sections[3].rows;
    assert_eq!(left_out.iter().map(|row| (row.raw_key.as_deref(), row.change)).collect::<Vec<_>>(), vec![(Some("DEPLOY_PASSWORD"), None), (Some("OLD_FLAG"), None)]);
    assert_eq!(by_key(&card, "OLD_FLAG").value, text("true"));
    assert_eq!(rows(&card).iter().filter(|row| row.raw_key.as_deref() == Some("VERSION")).count(), 1, "listed once, under what differs");
    let notes: Vec<(Level, &str)> = card.warnings.iter().map(|w| (w.level, w.text.zh.as_str())).collect();
    assert_eq!(notes, vec![
        (Level::Warn, "会马上开始部署，部署到一半不能撤回"),
        (Level::Info, "这些值是 Penguin 从 #25473 读的，不是 AI 给的。AI 改了 1 项（标了「改」）。"),
        // A safety fact: 注意, so it is on the popup's first screen.
        (Level::Warn, "密码不带：Penguin 读不到 #25473 用的密码，Jenkins 会用任务里设的默认密码（没设就是空的）。"),
    ]);
}

#[test]
fn jenkins_abort_names_the_build() {
    let r = jenkins_abort(&json!({ "job": "FPMS_NT/FPMS-NT-SWIM-CREATE", "build": 42 }));
    assert_eq!(r.headline.zh, "中止 Jenkins 任务 FPMS-NT-SWIM-CREATE 的第 42 次构建");
    assert_eq!(by_key(&r, "build").value, text("#42"));
    assert_eq!(r.warnings[0].level, Level::Warn);
}

#[test]
fn argocd_writes_name_the_place_app_and_what_happens() {
    let sync = argocd("argocd_sync", &json!({ "app": "fpms-nt-player", "env": "QAT", "revision": "release/1.42", "site": "CP" }));
    assert_eq!(sync.headline.zh, "在 CP QAT 同步 Argo CD 应用 fpms-nt-player");
    assert_eq!(sync.place, Some(Place { site: Some("CP".into()), env: Some("QAT".into()), derived_from: None, found: false }));
    assert_eq!(by_key(&sync, "revision").value, text("release/1.42"));
    assert_eq!(sync.badge, Some(t("会更新应用", "Updates the application")));
    assert_eq!(sync.warnings[0].level, Level::Warn);
    // No revision: said in words (both languages), not as a row value.
    let own = argocd("argocd_sync", &json!({ "app": "a", "env": "QAT", "site": "CP" }));
    assert!(rows(&own).iter().all(|r| r.label.zh != "同步到的版本"));
    assert!(own.warnings.iter().any(|w| w.level == Level::Warn && w.text.zh.contains("没指定版本") && w.text.en.contains("No revision")));
    let one = argocd("argocd_sync_resource", &json!({ "app": "a", "env": "QAT", "site": "CP", "kind": "Deployment", "resource": "player" }));
    assert_eq!(one.headline.zh, "在 CP QAT 同步 Argo CD 应用 a 里的 Deployment player");
    assert_eq!(by_key(&one, "kind").value, text("Deployment"));
    let pod = argocd("argocd_restart_pod", &json!({ "app": "fpms-nt-player", "env": "QAT", "namespace": "fpms-nt", "pod": "player-private-rollout-6d9f7c8b5-x2k4q", "site": "CP" }));
    assert_eq!(pod.headline.zh, "在 CP QAT 重启 Pod player-private-rollout-6d9f7c8b5-x2k4q");
    assert_eq!(by_key(&pod, "namespace").value, text("fpms-nt"));
    let restart = argocd("argocd_restart", &json!({ "app": "a", "env": "QAT", "site": "CP", "kind": "Deployment", "resource": "player", "namespace": "n" }));
    assert_eq!(restart.headline.en, "Rolling restart of Deployment player on CP QAT");
    assert_eq!(restart.warnings[0].level, Level::Warn);
    let back = argocd("argocd_rollback", &json!({ "app": "fpms-nt-payment", "env": "UAT", "id": 37, "site": "CP" }));
    assert_eq!(back.headline.zh, "在 CP UAT 把 Argo CD 应用 fpms-nt-payment 回滚到历史记录 37");
    assert_eq!(by_key(&back, "id").value, text("37"));
}

fn vault_sample() -> (Value, String) {
    let current = json!({
        "DB_HOST": "pg-payment-uat.internal.example",
        "DB_PASSWORD": "uat-Example-Pass-111",
        "DB_USER": "payment_app",
        "FEATURE_REFUND_V2": "false",
        "LEGACY_CALLBACK_URL": "http://callback-old.example.invalid/notify"
    });
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "payment/uat", "cas": 12, "data": {
        "DB_HOST": "pg-payment-uat.internal.example",
        "DB_PASSWORD": "uat-Example-Pass-222",
        "DB_USER": "payment_app",
        "FEATURE_REFUND_V2": "true"
    } });
    (args, serde_json::to_string_pretty(&current).unwrap())
}

#[test]
fn vault_write_marks_each_key_and_warns_about_the_keys_a_whole_replace_removes() {
    let (args, current) = vault_sample();
    let r = vault_write(&args, &current);
    assert_eq!(r.headline.zh, "在 CP UAT 改 Vault 的 secret/payment/uat：改 2 个、删 1 个、新增 0 个");
    assert_eq!(r.badge.as_ref().unwrap().zh, "整份替换");
    // Values in full: the dialog is the owner's only.
    let password = by_key(&r, "DB_PASSWORD");
    assert_eq!(password.change, Some(RowChange::Change));
    assert_eq!(password.value, ReadableValue::Change { before: Some("uat-Example-Pass-111".into()), after: Some("uat-Example-Pass-222".into()) });
    let gone = by_key(&r, "LEGACY_CALLBACK_URL");
    assert_eq!(gone.change, Some(RowChange::Remove));
    assert_eq!(gone.value, ReadableValue::Change { before: Some("http://callback-old.example.invalid/notify".into()), after: None });
    assert_eq!(by_key(&r, "DB_HOST").change, None, "an unchanged key stays, unmarked");
    assert_eq!(by_key(&r, "cas").value, text("12"));
    let danger: Vec<_> = r.warnings.iter().filter(|w| w.level == Level::Danger).collect();
    assert_eq!(danger.len(), 1);
    assert!(danger[0].text.zh.contains("LEGACY_CALLBACK_URL") && danger[0].text.en.contains("LEGACY_CALLBACK_URL"));
    let added = vault_write(&json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "p", "cas": 1, "data": { "NEW": 5 } }), "{}");
    assert_eq!(by_key(&added, "NEW").change, Some(RowChange::Add));
    assert!(added.warnings.is_empty(), "nothing removed: no danger");
}

#[test]
fn vault_write_without_the_current_secret_shows_the_new_values_and_says_why() {
    let (args, _) = vault_sample();
    let r = vault_write(&args, "");
    assert_eq!(r.headline.zh, "在 CP UAT 写 Vault 的 secret/payment/uat");
    assert_eq!(by_key(&r, "DB_PASSWORD").value, text("uat-Example-Pass-222"));
    assert!(rows(&r).iter().all(|row| row.change.is_none()));
    assert_eq!(r.warnings[0].level, Level::Warn);
}

#[test]
fn vault_copy_says_where_the_key_goes_and_when_it_replaces_one() {
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "pay/uat", "field": "HMAC_KEY", "target": { "service": "pay" } });
    let r = vault_copy(&args, "CP", "QAT", "pay", &["https://pay.qat.example.invalid".into()], true);
    assert_eq!(r.place.as_ref().unwrap().site.as_deref(), Some("CP"));
    assert_eq!(by_key(&r, "path").value, text("secret/pay/uat"));
    assert_eq!(by_key(&r, "target.service").value, text("pay"));
    assert!(rows(&r).iter().any(|row| row.source == Source::Penguin && row.value == list(["https://pay.qat.example.invalid"])));
    assert!(r.warnings.iter().any(|w| w.level == Level::Danger));
    assert!(!vault_copy(&args, "CP", "QAT", "pay", &[], false).warnings.iter().any(|w| w.level == Level::Danger));
}

#[test]
fn install_package_names_the_package_and_protocol() {
    let r = install_package("grpc-web", "@snsoft/player-grpc-web@1.2.3");
    assert_eq!(r.headline.zh, "给 Client 安装 npm 包 @snsoft/player-grpc-web@1.2.3");
    assert_eq!(by_key(&r, "protocol").value, text("grpc-web"));
}

#[test]
fn sites_tools_speak_chinese_and_show_address_changes() {
    let args = json!({ "site": "CP", "env": "QAT", "vault_url": "http://vault-new.example.invalid", "argo_url": null });
    let diff = ("Vault: http://vault.example.invalid\nArgo CD: http://argo.example.invalid".to_owned(), "Vault: http://vault-new.example.invalid\nArgo CD: ".to_owned());
    let r = sites("site_env_upsert", &args, Some(&diff));
    assert_eq!(r.headline.zh, "新增或修改环境 CP QAT");
    assert!(!r.headline.zh.contains("site_env_upsert"));
    assert_eq!(by_key(&r, "vault_url").change, Some(RowChange::Change));
    assert_eq!(by_key(&r, "argo_url").value, ReadableValue::Change { before: Some("http://argo.example.invalid".into()), after: None });
    assert_eq!(r.warnings.len(), 1);
    let renamed = sites("site_env_upsert", &json!({ "site": "CP", "env": "QAT2", "previous_env": "QAT" }), None);
    assert_eq!(renamed.headline.zh, "把站点 CP 的环境 QAT 改名为 QAT2");
    let sls = sites("site_env_sls_add", &json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "demo-project", "logstore": "app-log", "region": "ap-southeast-1" }] }), None);
    assert_eq!(sls.headline.zh, "给 CP QAT 加 1 个 SLS 日志库");
    assert_eq!(by_key(&sls, "logstores").value, list(["demo-project/app-log（ap-southeast-1）"]));
    let jenkins = sites("jenkins_url_set", &json!({ "url": "http://jenkins-new.example.invalid" }), Some(&("".into(), "http://jenkins-new.example.invalid".into())));
    assert_eq!(by_key(&jenkins, "url").change, Some(RowChange::Add));
    let merge = sites("sites_merge", &json!({ "sites": [{ "key": "NP", "environments": [{ "env": "QAT" }] }] }), None);
    assert_eq!(by_key(&merge, "sites").value, list(["NP（1 个环境）"]));
}

#[test]
fn settings_list_only_what_changes_object_arguments_included() {
    let before = json!({ "clientHistorySize": 200, "defaultHeaders": { "grpc": {}, "grpc-web": { "x-debug": "1" }, "sdk": {} }, "defaultWebTransport": "grpc-web", "restHistorySize": 200 });
    let after = json!({ "clientHistorySize": 500, "defaultHeaders": { "grpc": {}, "grpc-web": { "x-env-tag": "uat-r1" }, "sdk": {} }, "defaultWebTransport": "grpc-web", "restHistorySize": 200 });
    let diff = (serde_json::to_string_pretty(&before).unwrap(), serde_json::to_string_pretty(&after).unwrap());
    let r = settings(t("修改请求与历史设置", "Change request and history settings"), &json!({}), Some(&diff));
    let changed: Vec<_> = r.sections.iter().find(|s| s.title.zh == "改了什么").unwrap().rows.iter().map(|r| (r.raw_key.clone().unwrap(), r.change.unwrap())).collect();
    assert_eq!(changed, vec![
        ("clientHistorySize".into(), RowChange::Change),
        ("defaultHeaders.grpc-web.x-debug".into(), RowChange::Remove),
        ("defaultHeaders.grpc-web.x-env-tag".into(), RowChange::Add),
    ]);
    assert_eq!(by_key(&r, "defaultHeaders.grpc-web.x-env-tag").label.zh, "默认请求头 · grpc-web · x-env-tag");
    assert_eq!(by_key(&r, "clientHistorySize").value, ReadableValue::Change { before: Some("200".into()), after: Some("500".into()) });
    let first = (json!({ "defaultHeaders": {} }).to_string(), json!({ "defaultHeaders": { "grpc": { "x-env-tag": "uat" } } }).to_string());
    let first = settings(t("a", "a"), &json!({}), Some(&first));
    assert_eq!(by_key(&first, "defaultHeaders.grpc.x-env-tag").change, Some(RowChange::Add), "a protocol's first header is listed by name");
    let same = settings(t("a", "a"), &json!({}), Some(&(diff.0.clone(), diff.0.clone())));
    assert_eq!(same.warnings[0].level, Level::Info);
    let undiffed = settings(t("a", "a"), &json!({ "hiddenTags": ["source"], "wrap": false }), None);
    assert_eq!(by_key(&undiffed, "hiddenTags").value, list(["source"]));
    assert_eq!(by_key(&undiffed, "wrap").value, ReadableValue::Bool { value: false });
    let env = set_remove_rows(&json!({ "set": { "X_ENV_TAG": "qat" }, "remove": ["OLD"] }), "");
    assert_eq!(env[1].change, Some(RowChange::Remove));
}

#[test]
fn the_dialog_gets_the_contract_shape_cleaned() {
    let r = Readable::new(t("a\u{202E}b", "x"))
        .at(Some("CP"), None, Some("SITE"))
        .section(t("s", "s"), vec![row(t("k", "k"), Some("k"), code("line 1\nline 2\u{200B}")), row(t("u", "u"), None, ReadableValue::Link { url: "https://x.example.invalid".into(), text: None }).penguin().changed(RowChange::Add)])
        .warn(Level::Danger, t("w", "w"));
    let summary = ConfirmSummary { readable: Some(r), ..Default::default() }.cleaned();
    let shown = serde_json::to_value(&summary).unwrap()["readable"].clone();
    assert_eq!(shown, json!({
        "headline": { "zh": "ab", "en": "x" },
        "place": { "site": "CP", "env": null, "derivedFrom": "SITE" },
        "badge": null,
        "sections": [{ "title": { "zh": "s", "en": "s" }, "rows": [
            { "label": { "zh": "k", "en": "k" }, "rawKey": "k", "value": { "kind": "code", "text": "line 1\nline 2" }, "change": null, "source": "ai" },
            { "label": { "zh": "u", "en": "u" }, "rawKey": null, "value": { "kind": "link", "url": "https://x.example.invalid", "text": null }, "change": "add", "source": "penguin" }
        ] }],
        "warnings": [{ "level": "danger", "text": { "zh": "w", "en": "w" } }]
    }));
    let back: ConfirmSummary = serde_json::from_value(serde_json::to_value(&summary).unwrap()).unwrap();
    assert_eq!(back.readable, summary.readable);
    // A summary without one serializes as before (an older dialog reads it unchanged).
    let plain = serde_json::to_value(ConfirmSummary::default()).unwrap();
    assert!(plain.get("readable").is_none(), "{plain}");
    let old: ConfirmSummary = serde_json::from_value(json!({ "title": "t", "target": "", "operation": "", "payloadPreview": "", "diff": null, "aiReason": null })).unwrap();
    assert_eq!(old.readable, None);
    assert_eq!(
        serde_json::to_value(list(["a"])).unwrap(),
        json!({ "kind": "list", "items": ["a"] })
    );
    assert_eq!(serde_json::to_value(ReadableValue::Change { before: None, after: Some("b".into()) }).unwrap(), json!({ "kind": "change", "before": null, "after": "b" }));
    assert_eq!(serde_json::to_value(ReadableValue::Bool { value: true }).unwrap(), json!({ "kind": "bool", "value": true }));
}

// --- the first screen: 环境 / 服务·对象 / 动作 and the strip (`facts`), one test per tool arm ---------------------

fn first(tool: &str, readable: Readable, target: &str) -> Facts {
    first_of(tool, ConfirmSummary { title: "标题".into(), target: target.into(), operation: "op".into(), readable: Some(readable), ..Default::default() })
}

fn first_of(tool: &str, summary: ConfirmSummary) -> Facts {
    facts(tool, None, None, &summary.cleaned())
}

fn strip_keys(f: &Facts) -> Vec<&str> {
    f.strip.iter().map(|r| r.raw_key.as_deref().unwrap_or("-")).collect()
}

/// (cell value zh, sub zh)
fn cell(fact: &Fact) -> (&str, Option<&str>) {
    (fact.value.zh.as_str(), fact.sub.as_ref().map(|s| s.zh.as_str()))
}

#[test]
fn facts_argocd_restart_names_the_service_with_its_kind_and_app_small() {
    let args = json!({ "app": "public-uat", "env": "UAT", "site": "NP", "kind": "Rollout", "resource": "provider-public", "namespace": "ns", "group": "argoproj.io" });
    let f = first("argocd_restart", argocd("argocd_restart", &args), "NP × UAT · Argo CD · public-uat · Rollout provider-public");
    assert_eq!((f.chips.clone(), f.place.source), (vec!["NP".to_owned(), "UAT".to_owned()], Source::Ai));
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object)), ("服务", ("provider-public", Some("Rollout · 应用 public-uat"))));
    assert_eq!(f.object.sub.as_ref().unwrap().en, "Rollout · application public-uat");
    assert_eq!((cell(&f.action), f.action.value.en.as_str(), f.action.source), (("滚动重启", None), "Rolling restart", Source::Penguin));
    // The sentence leaves the place to the 环境 cell.
    assert_eq!((f.sentence.zh.as_str(), f.sentence.en.as_str()), ("滚动重启 Rollout provider-public", "Rolling restart of Rollout provider-public"));
    assert!(f.strip.is_empty(), "namespace and API group stay in the details: {:?}", strip_keys(&f));
}

#[test]
fn facts_argocd_restart_pod_is_a_different_action_from_a_rolling_restart() {
    let args = json!({ "app": "player", "env": "QAT", "site": "CP", "namespace": "n", "pod": "player-6d9f-x2k4q" });
    let f = first("argocd_restart_pod", argocd("argocd_restart_pod", &args), "CP × QAT · Argo CD · player · Pod player-6d9f-x2k4q");
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object), cell(&f.action)), ("Pod", ("player-6d9f-x2k4q", Some("应用 player")), ("重启这个 Pod", None)));
    assert_ne!(verb("argocd_restart_pod"), verb("argocd_restart"));
}

#[test]
fn facts_argocd_sync_shows_the_revision_on_the_first_screen() {
    let sync = argocd("argocd_sync", &json!({ "app": "player", "env": "QAT", "revision": "release/1.42", "site": "CP" }));
    let f = first("argocd_sync", sync, "CP × QAT · Argo CD · player");
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object)), ("应用", ("player", None)));
    assert_eq!(cell(&f.action), ("同步", Some("会更新应用")));
    assert_eq!(strip_keys(&f), ["revision"]);
    assert_eq!(f.sentence.zh, "同步 Argo CD 应用 player");
    let one = argocd("argocd_sync_resource", &json!({ "app": "a", "env": "QAT", "site": "CP", "kind": "Deployment", "resource": "player" }));
    let f = first("argocd_sync_resource", one, "CP × QAT · Argo CD · a · Deployment player");
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object), cell(&f.action).0), ("资源", ("player", Some("Deployment · 应用 a")), "同步一个资源"));
}

#[test]
fn facts_argocd_rollback_names_the_app_and_where_it_goes_back_to() {
    let back = argocd("argocd_rollback", &json!({ "app": "payment", "env": "UAT", "id": 37, "site": "CP" }));
    let f = first("argocd_rollback", back, "CP × UAT · Argo CD · payment");
    assert_eq!((cell(&f.object), cell(&f.action).0), (("payment", Some("回到历史记录 37")), "回滚"));
    assert_eq!(f.sentence.en, "Roll Argo CD application payment back to history 37");
}

#[test]
fn facts_jenkins_trigger_keeps_the_job_whole_and_shows_branch_and_services() {
    let mut args = jenkins_sample();
    args["parameters"]["BRANCH"] = json!("release/1.42");
    args["parameters"]["SKIP_TESTS"] = json!(false);
    let f = first("jenkins_trigger", jenkins_trigger(&args), "Jenkins · FPMS_NT/FPMS-NT-SWIM-CREATE");
    // The job is the big value, never cut at "/"; the namespace small.
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object)), ("任务", ("FPMS_NT/FPMS-NT-SWIM-CREATE", Some("泳道 player-internal-route-r1"))));
    assert_eq!((f.chips.join(" "), f.place.sub.as_ref().unwrap().zh.as_str()), ("CP UAT".to_owned(), "从 SITE / ENV_TYPE 看出来的"));
    assert_eq!(cell(&f.action), ("构建", Some("会部署 8 个服务和前端")));
    // Every parameter is on the first screen (a job has a handful, each decides what is deployed), the place ones
    // excepted (the 环境 cell) and the namespace (the job's small line).
    assert_eq!(strip_keys(&f), ["FPMS_NT_SERVICES", "FPMS_SERVICES", "FRONTEND", "BRANCH", "SKIP_TESTS"]);
    assert_eq!((f.sentence.zh.as_str(), f.sentence.en.as_str()), ("部署 8 个服务和前端", "Deploy 8 services and the frontend"));
    // No place in the parameters: Penguin cannot tell (the job may still decide one), never 「不分站点」 as its fact.
    let bare = first("jenkins_trigger", jenkins_trigger(&json!({ "job": "a/b", "parameters": {} })), "Jenkins · a/b");
    assert_eq!((bare.chips.len(), cell(&bare.place), bare.place.source), (0, ("看不出", Some("参数里没写站点和环境")), Source::Ai));
    assert_eq!(bare.place.value.en, "Not known");
}

#[test]
fn facts_jenkins_rerun_and_abort_name_the_job_big_and_the_build_small() {
    use crate::ops::jenkins::rerun::{Rerun, Row as Ran, State};
    let r = |name: &str, state: State, old: Option<&str>, send: Option<&str>| Ran { name: name.into(), state, old: old.map(Into::into), send: send.map(Into::into), why: None, gone: vec![], bytes: None };
    let plan = Rerun::of(25473, vec![
        r("ENV_TYPE", State::Same, Some("uat"), Some("uat")),
        r("SITE", State::Same, Some("cp"), Some("cp")),
        r("FPMS_NT_SERVICES", State::Same, Some("ccms-web,player"), Some("ccms-web,player")),
        r("VERSION", State::Override, Some("121212121"), Some("121212122")),
        r("BRANCH", State::Same, Some("release/1.41"), Some("release/1.41")),
    ]);
    let summary = ConfirmSummary {
        title: "照 #25473 重跑 Jenkins 构建".into(),
        target: "Jenkins · FPMS_NT/X · 重跑 #25473".into(),
        operation: "rerun #25473".into(),
        readable: Some(jenkins_rerun("FPMS_NT/X", "jenkins.example.invalid", &plan)),
        ..Default::default()
    };
    let f = first_of("jenkins_trigger", summary);
    assert_eq!(cell(&f.object), ("FPMS_NT/X", Some("照 #25473 重跑")));
    assert_eq!(cell(&f.action).0, "重新构建");
    // What changes, what it deploys and the branch, not folded away.
    assert_eq!(strip_keys(&f), ["FPMS_NT_SERVICES", "VERSION", "BRANCH"]);
    // The place is copied by Penguin from #25473 (REVIEW-1 N1) ...
    assert_eq!((f.chips.join(" "), f.place.source), ("CP UAT".to_owned(), Source::Penguin));
    // ... unless the AI changed one of those parameters.
    let moved = Rerun::of(25473, vec![r("ENV_TYPE", State::Override, Some("uat"), Some("qat")), r("SITE", State::Same, Some("cp"), Some("cp"))]);
    let moved = ConfirmSummary { operation: "rerun #25473".into(), readable: Some(jenkins_rerun("FPMS_NT/X", "jenkins.example.invalid", &moved)), ..Default::default() };
    let f = first_of("jenkins_trigger", moved);
    assert_eq!((f.chips.join(" "), f.place.source), ("CP QAT".to_owned(), Source::Ai));
    // A build that ran without SITE / ENV_TYPE: Penguin copied it, so that it names no place is Penguin's (RECHECK-A N6).
    let bare = Rerun::of(25473, vec![r("VERSION", State::Same, Some("1"), Some("1"))]);
    let bare = ConfirmSummary { operation: "rerun #25473".into(), readable: Some(jenkins_rerun("FPMS_NT/X", "jenkins.example.invalid", &bare)), ..Default::default() };
    let f = first_of("jenkins_trigger", bare);
    assert_eq!((cell(&f.place), f.place.source), (("看不出", Some("参数里没写站点和环境")), Source::Penguin));
    let abort = first("jenkins_abort", jenkins_abort(&json!({ "job": "FPMS_NT/X", "build": 42 })), "Jenkins · FPMS_NT/X #42");
    assert_eq!((cell(&abort.object), cell(&abort.action).0, cell(&abort.place), abort.place.source), (("FPMS_NT/X", Some("构建 #42")), "停止构建", ("看不出", Some("Penguin 没认出站点和环境")), Source::Nobody));
}

#[test]
fn facts_vault_create_shows_every_key_and_value_and_says_nothing_about_unread_values() {
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/new", "data": { "A": "1", "B": "two", "C": "secret-c" }, "cas": 0 });
    let r = vault_write(&args, "{}");
    assert!(r.warnings.is_empty(), "{:?}", r.warnings);
    assert_eq!(r.headline.en, "Create Vault secret secret/auth/new on CP UAT with 3 keys");
    let f = first("vault_write", r, "CP × UAT · Vault · secret/auth/new");
    assert_eq!((cell(&f.object), cell(&f.action).0), (("secret/auth/new", None), "新建 Vault 密钥"));
    assert_eq!(strip_keys(&f), ["A", "B", "C"]);
    assert!(f.strip.iter().all(|row| row.change == Some(RowChange::Add)));
    assert_eq!(f.strip[2].value, ReadableValue::Change { before: None, after: Some("secret-c".into()) });
}

#[test]
fn facts_vault_read_values_keep_mount_and_path_whole_and_list_the_keys() {
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat", "version": 12, "keys": ["DB_HOST", "DB_PASSWORD"] });
    let f = first("vault_read_values", vault_read_values(&args, None), "CP × UAT · Vault · secret/auth/uat");
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object)), ("路径", ("secret/auth/uat", Some("第 12 版"))));
    assert_eq!(cell(&f.action).0, "读取 Vault 的值");
    assert_eq!(strip_keys(&f), ["keys"]);
}

#[test]
fn facts_vault_copy_names_the_path_and_field_and_lists_where_signed_requests_go() {
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "pay/uat", "field": "HMAC_KEY", "target": { "service": "pay" } });
    let r = vault_copy(&args, "CP", "QAT", "pay", &["https://pay.qat.example.invalid".into()], true);
    let f = first("vault_copy_to_keychain", r, "CP × UAT · Vault · secret/pay/uat → x");
    assert_eq!((cell(&f.object), cell(&f.action).0), (("secret/pay/uat", Some("字段 HMAC_KEY")), "复制密钥到 Penguin"));
    assert_eq!(f.strip.len(), 1);
    assert_eq!(f.strip[0].value, list(["https://pay.qat.example.invalid"]));
}

#[test]
fn facts_install_package_names_the_package_and_where_it_goes() {
    let f = first("install_package", install_package("grpc-web", "@snsoft/player-grpc-web@1.2.3"), "Client grpc-web packages");
    assert_eq!((cell(&f.place), cell(&f.object), cell(&f.action).0), (("不分站点", None), ("@snsoft/player-grpc-web@1.2.3", Some("装到 grpc-web")), "安装 npm 包"));
    assert!(f.strip.is_empty(), "the package is the object already");
}

#[test]
fn facts_sites_tools_never_take_a_place_word_for_the_object() {
    let args = json!({ "site": "CP", "env": "QAT", "vault_url": "http://vault-new.example.invalid" });
    let diff = ("Vault: http://vault.example.invalid\nArgo CD: http://argo.example.invalid".to_owned(), "Vault: http://vault-new.example.invalid\nArgo CD: http://argo.example.invalid".to_owned());
    let f = first("site_env_upsert", sites("site_env_upsert", &args, Some(&diff)), "CP × QAT");
    assert_eq!((f.chips.join(" "), cell(&f.object), cell(&f.action).0), ("CP QAT".to_owned(), ("站点与环境", None), "新增或改环境"));
    assert_eq!(strip_keys(&f), ["vault_url"]);
    for (tool, args, target) in [
        ("sites_upsert", json!({ "key": "CP" }), "CP"),
        ("jenkins_url_set", json!({ "url": "http://j.example.invalid" }), "Settings › Sites"),
        ("sites_merge", json!({ "sites": [{ "key": "NP", "environments": [] }] }), "Settings › Sites"),
    ] {
        let f = first(tool, sites(tool, &args, None), target);
        assert_eq!(f.object.value.zh, "站点与环境", "{tool}");
        assert!(verb(tool).is_some(), "{tool}");
    }
}

#[test]
fn facts_settings_name_the_settings_page_and_show_each_change() {
    let before = json!({ "clientHistorySize": 200 }).to_string();
    let after = json!({ "clientHistorySize": 500 }).to_string();
    let r = settings(t("修改请求与历史设置", "Change request and history settings"), &json!({}), Some(&(before, after)));
    let f = first("settings_requests_set", r, "Settings › 请求与历史");
    assert_eq!((f.object.label.zh.as_str(), cell(&f.object), cell(&f.action).0), ("设置", ("Settings › 请求与历史", None), "改请求设置"));
    assert_eq!(strip_keys(&f), ["clientHistorySize"]);
}

#[test]
fn facts_without_a_readable_view_still_name_place_object_and_action() {
    // A summary without plain words (a REST project save): the request's place, the target, the tool's verb.
    let summary = ConfirmSummary { title: "保存 REST 项目".into(), target: "project p-1".into(), operation: "update a project".into(), ..Default::default() };
    let f = facts("rest_project_update", Some("CP"), Some("UAT"), &summary.cleaned());
    assert_eq!((f.chips.join(" "), cell(&f.object), cell(&f.action).0, f.sentence.zh.as_str()), ("CP UAT".to_owned(), ("project p-1", None), "改 REST 项目", "保存 REST 项目"));
    // A read the owner set to 先问我: no verb in the table, so its own title and operation.
    let read = ConfirmSummary { title: "列出 Vault 路径".into(), target: "CP × UAT · Vault · secret/a/b".into(), operation: "list".into(), ..Default::default() };
    let f = facts("vault_list", Some("CP"), Some("UAT"), &read.cleaned());
    assert_eq!((cell(&f.object).0, f.action.value.zh.as_str(), f.action.value.en.as_str()), ("secret/a/b", "列出 Vault 路径", "list"));
}

#[test]
fn facts_a_target_is_cut_only_at_its_own_separators() {
    let cp_uat = ["CP".to_owned(), "UAT".to_owned()];
    assert_eq!(target_rest("CP × UAT · Vault · secret/a/b + secret/c/d", &cp_uat), "secret/a/b + secret/c/d");
    assert_eq!(target_rest("Jenkins · FPMS_NT/X · 重跑 #3", &[]), "FPMS_NT/X · 重跑 #3");
    // Nothing but a module (or the place) left: empty, and the object cell says the call's title.
    assert_eq!(target_rest("Vault", &[]), "");
    assert_eq!(target_rest("CP × UAT", &cp_uat), "");
    // A part that is only the place's words is the 环境 cell's, never the object.
    assert_eq!(target_rest("CP UAT · Client · project p-1", &cp_uat), "project p-1");
    assert_eq!(target_rest("CP · UATX", &cp_uat), "UATX");
    let h = t("在 CP UAT 改 Vault 的 1 处配置", "Patch 1 Vault secret(s) on CP UAT: 1 changed");
    assert_eq!(without_place(&h, &["CP".into(), "UAT".into()]), t("改 Vault 的 1 处配置", "Patch 1 Vault secret(s): 1 changed"));
    assert_eq!(without_place(&h, &["NP".into()]), h, "another place is left as it is");
}

#[test]
fn every_verb_is_short_and_in_both_languages_once() {
    let mut seen = std::collections::HashSet::new();
    for (tool, zh, en) in VERBS {
        assert!(seen.insert(*tool), "{tool} twice");
        assert!(!zh.is_empty() && !en.is_empty() && zh.chars().count() <= 16 && en.len() <= 36, "{tool}: {zh} / {en}");
    }
}

// --- FIX-A: the review findings of the first screen (REVIEW-1 / REVIEW-2 of BUILD-A) ---------------------------

#[test]
fn facts_say_not_site_specific_only_for_tools_that_have_no_place() {
    // A tool with no place at all: 「不分站点」 is Penguin's own fact.
    // A saved connection's own settings and a Pulsar unbind (no site given) too (RECHECK-A N2).
    for tool in ["install_package", "settings_appearance_set", "prevent_sleep_set", "rest_project_update", "sites_merge", "jenkins_url_set", "broker_archive_connection", "broker_set_masks", "sites_pulsar_bind"] {
        let f = first_of(tool, ConfirmSummary { title: "t".into(), target: "x".into(), ..Default::default() });
        assert_eq!((cell(&f.place), f.place.source), (("不分站点", None), Source::Penguin), "{tool}");
    }
    // One that may act on one place Penguin did not find: it says it cannot tell (REVIEW-1 M1), with no one's tag: not
    // 「AI 给的」 under Penguin's own sentence (RECHECK-KP2 N5).
    // (A signed call that names its environment says it: `tools/tests.rs`, RECHECK-A A4.)
    let signed = ConfirmSummary { title: "HMAC 签名调用 /a.B/C".into(), target: "https://api.example.net".into(), operation: "signed call".into(), ..Default::default() };
    for tool in ["client_call_signed", "rest_send", "broker_stop_sending", "vault_list"] {
        let f = first_of(tool, signed.clone());
        assert_eq!((cell(&f.place), f.place.source), (("看不出", Some("Penguin 没认出站点和环境")), Source::Nobody), "{tool}");
        assert_eq!((f.place.value.en.as_str(), f.place.sub.as_ref().unwrap().en.as_str()), ("Not known", "Penguin found no site or environment"));
    }
}

#[test]
fn facts_put_every_value_a_settings_call_sets_on_the_first_screen() {
    // settings_client_env_set: the variables written, not only the ones removed; the object is the call, not its place.
    let args = json!({ "site": "CP", "env": "UAT", "set": { "X_ENV_TAG": "qat", "API_BASE": "https://api.example.net" }, "remove": ["OLD"] });
    let words = Readable::new(t("修改 CP UAT 的 Client 环境变量", "Change Client variables of CP UAT")).at(Some("CP"), Some("UAT"), None).section(t("要改什么", "What changes"), set_remove_rows(&args, ""));
    let summary = ConfirmSummary { title: "修改 Client 环境变量".into(), target: "CP × UAT".into(), operation: "set / remove".into(), readable: Some(words), ..Default::default() };
    let f = facts("settings_client_env_set", Some("CP"), Some("UAT"), &summary.cleaned());
    assert_eq!(strip_keys(&f), ["set.API_BASE", "set.X_ENV_TAG", "remove"]);
    // Nothing but the place is left of the target: the sentence, in English too (RECHECK-A N1: the title is Chinese only).
    assert_eq!((cell(&f.object), f.chips.join(" ")), (("修改 CP UAT 的 Client 环境变量", None), "CP UAT".to_owned()));
    assert_eq!(f.object.value.en, "Change Client variables of CP UAT");
    // The single-value Sites tools: the new mount, project or bound connection is there, the place keys are not.
    for (tool, args, key) in [
        ("vault_default_mount_set", json!({ "site": "CP", "env": "UAT", "mount": "kv2" }), "mount"),
        ("sls_default_project_set", json!({ "project": "proj-a" }), "project"),
        ("sites_pulsar_bind", json!({ "connection_id": "c-1", "site": "CP" }), "connection_id"),
        ("jenkins_url_set", json!({ "url": "https://jenkins.example.net" }), "url"),
        ("sites_upsert", json!({ "key": "CP", "previous_key": "CPX" }), "previous_key"),
    ] {
        let f = first(tool, sites(tool, &args, None), "Settings › Sites");
        assert_eq!(strip_keys(&f), [key], "{tool}");
    }
    // A settings call that could not be compared: every argument as given.
    let r = settings(t("修改外观与语言", "Change appearance and language"), &json!({ "theme": "dark" }), None);
    assert_eq!(strip_keys(&first("settings_appearance_set", r, "Settings › 外观")), ["theme"]);
    let sleep = Readable::new(t("开启防止休眠", "Turn prevent sleep on")).section(t("要改什么", "What changes"), vec![row(t("防止休眠", "Prevent sleep"), Some("on"), ReadableValue::Bool { value: true })]);
    let f = first("prevent_sleep_set", sleep, "防止休眠");
    // The 动作 cell says which way (REVIEW-1 N4).
    assert_eq!((cell(&f.action).0, f.action.value.en.as_str(), strip_keys(&f)), ("打开防止休眠", "Turn prevent sleep on", vec!["on"]));
}

#[test]
fn facts_show_every_jenkins_parameter_and_what_a_rerun_leaves_out() {
    let r = jenkins_trigger(&json!({ "job": "x/y", "parameters": { "SITE": "cp", "ENV_TYPE": "uat", "API_SERVICES": "p", "CHART_VERSION": "chart-1.8.2", "USE_DOCKER_CACHE": true, "namespace": "ns-1" } }));
    let f = first("jenkins_trigger", r, "Jenkins · x/y");
    assert_eq!(strip_keys(&f), ["API_SERVICES", "CHART_VERSION", "USE_DOCKER_CACHE"]);
    // A lower-case namespace is still the job's small line, not a strip row (REVIEW-1 N3).
    assert_eq!(cell(&f.object), ("x/y", Some("泳道 ns-1")));
    assert_eq!(cell(&f.action), ("构建", Some("会部署 1 个服务")));
    use crate::ops::jenkins::rerun::{Rerun, Row as Ran, State};
    let r = |name: &str, state: State, old: Option<&str>, send: Option<&str>| Ran { name: name.into(), state, old: old.map(Into::into), send: send.map(Into::into), why: None, gone: vec![], bytes: None };
    let plan = Rerun::of(7, vec![r("SITE", State::Same, Some("cp"), Some("cp")), r("CHART_VERSION", State::Same, Some("chart-1.8.2"), Some("chart-1.8.2")), r("DEPLOY_PASSWORD", State::Password, None, None)]);
    let card = jenkins_rerun("x/y", "jenkins.example.invalid", &plan);
    // The left-out password is a 注意 line on the first screen and its row is in the strip (REVIEW-1 S1 / S2).
    assert!(card.warnings.iter().any(|w| w.level == Level::Warn && w.text.zh.starts_with("密码不带")), "{:?}", card.warnings);
    let f = first_of("jenkins_trigger", ConfirmSummary { operation: "rerun #7".into(), readable: Some(card), ..Default::default() });
    assert_eq!(strip_keys(&f), ["DEPLOY_PASSWORD", "CHART_VERSION"]);
}

#[test]
fn safety_notes_are_on_the_first_screen() {
    let values = vault_read_values(&json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "a", "keys": ["K"] }), None);
    assert!(values.warnings.iter().all(|w| w.level == Level::Warn), "{:?}", values.warnings);
    assert!(values.warnings.iter().any(|w| w.text.zh.contains("挂载点和路径是 AI 指定的")));
    let package = install_package("grpc-web", "@scope/pkg@1.2.3");
    assert_eq!(package.warnings.iter().map(|w| w.level).collect::<Vec<_>>(), [Level::Warn]);
}

#[test]
fn facts_of_a_patch_come_from_its_cards_one_secret_by_path_two_by_count() {
    let card = |mount: &str, path: &str| SecretCard { mount: mount.into(), path: path.into(), base: 1, writes: true, before: json!({}), after: json!({ "A": 1 }), notes: Vec::new(), ..SecretCard::default() };
    let change = row(t("DB_PASSWORD", "DB_PASSWORD"), Some("DB_PASSWORD"), ReadableValue::Change { before: Some("old".into()), after: Some("new".into()) }).changed(RowChange::Change);
    let mut one = Readable::new(t("h", "h")).section(t("Penguin 生成的新密钥 k", "New key made by Penguin: k"), vec![change]);
    one.cards = vec![card("secret", "a")];
    let f = first("vault_patch", one, "CP × UAT · Vault · secret/a");
    // The cards are the first screen (the source card is drawn from the sections): no strip.
    assert!(f.strip.is_empty(), "{:#?}", f.strip);
    assert_eq!((f.object.label.zh.as_str(), f.object.value.zh.as_str(), f.object.sub.is_none()), ("路径", "secret/a", true));
    let mut two = Readable::new(t("h", "h"));
    two.cards = vec![card("secret", "a"), card("secret", "b")];
    let f = first("vault_patch", two.clone(), "CP × UAT · Vault · secret/a + secret/b");
    let object = (f.object.label.clone(), f.object.value.clone(), f.object.sub.clone().unwrap());
    assert_eq!(object, (t("哪些 secret", "Secrets"), t("secret 下 2 个", "2 in secret"), t("路径在下面", "Paths below")));
    two.cards[1].mount = "kv".into();
    assert_eq!(first("vault_patch", two, "x").object.value, t("2 个", "2 secrets"));
}

#[test]
fn facts_take_the_requests_own_place_and_find_penguins_rows_by_the_shared_label() {
    // The second ask of a cross-place copy is for the target: its chips (REVIEW-1 N6).
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "pay/uat", "field": "HMAC_KEY", "target": { "service": "pay" } });
    let summary = ConfirmSummary { target: "x".into(), readable: Some(vault_copy(&args, "CP", "QAT", "pay", &[], false)), ..Default::default() };
    assert_eq!(facts("vault_copy_to_keychain", Some("CP"), Some("QAT"), &summary.cleaned()).chips, ["CP", "QAT"]);
    assert_eq!(facts("vault_copy_to_keychain", Some("cp"), Some("uat"), &summary.cleaned()).chips, ["CP", "UAT"], "the same place in another case: the card's words");
    // Pulsar: the connection from the row Penguin adds (one label constant), a message key on the first screen.
    let pulsar = Readable::new(t("往 Pulsar topic t 发 1 条消息", "Send 1 message to Pulsar topic t"))
        .section(t("发到哪里", "Where"), vec![row(t(CONNECTION_LABEL.0, CONNECTION_LABEL.1), None, text("local")).penguin(), row(t("连接 id", "Connection id"), Some("connectionId"), text("c-1")), row(t("Topic", "Topic"), Some("topic"), text("t"))])
        .section(t("发什么", "What"), vec![row(t("消息键", "Key"), Some("key"), text("order-1"))]);
    let f = first("broker_send_execute", pulsar, "x");
    assert_eq!((cell(&f.place), cell(&f.object), strip_keys(&f)), (("local", Some("Pulsar 连接")), ("t", Some("连接 c-1")), vec!["key"]));
    let empty_key = Readable::new(t("h", "h")).section(t("发什么", "What"), vec![row(t("消息键", "Key"), Some("key"), text(""))]);
    assert!(first("broker_send_execute", empty_key, "x").strip.is_empty(), "no key: nothing to show");
}

/// The tallest header a real card can have: an AI's job path near the schema's 1024 characters. Golden fixture
/// `jenkins-abort-long`, for the 900x600 screenshot of the bounded header (REVIEW-1 S5, REVIEW-2 S1 / S5).
#[test]
fn a_long_job_is_kept_whole_for_the_header_check() {
    let job = format!("{}abort-me", "team-folder.example/".repeat(50));
    let summary = ConfirmSummary {
        title: "中止 Jenkins 构建".into(),
        target: format!("Jenkins · {job} #42"),
        operation: "abort build #42".into(),
        readable: Some(jenkins_abort(&json!({ "job": job, "build": 42 }))),
        ..Default::default()
    };
    assert_eq!(first_of("jenkins_abort", summary.clone()).object.value.zh, job, "never cut in Rust: the dialog bounds it");
    assert_fixture("jenkins-abort-long", "jenkins_abort", &summary);
}

/// C5: a real hidden character and the same text written out stay two keys, each its own row (the writing out is one
/// to one), and a `set`'s steps name the key as the card shows it.
#[test]
fn a_hidden_character_and_its_written_out_text_stay_two_keys() {
    let mut r = Readable::new(t("h", "h"));
    r.cards = vec![SecretCard {
        before: json!({ "a\u{200B}": "real", "a<U+200B>": "text" }),
        after: json!({ "a\u{200B}": "new", "a<U+200B>": "text" }),
        sets: vec![json!(["a\u{200B}"])],
        opened: vec![json!(["a<U+200B>", 0])],
        ..SecretCard::default()
    }];
    let cleaned = r.cleaned();
    let shown = &cleaned.cards[0];
    assert_eq!(shown.before, json!({ "a<U+200B>": "real", "a<U+003C>U+200B>": "text" }));
    assert_eq!(shown.after, json!({ "a<U+200B>": "new", "a<U+003C>U+200B>": "text" }));
    assert_eq!((shown.sets.clone(), shown.opened.clone()), (vec![json!(["a<U+200B>"])], vec![json!(["a<U+003C>U+200B>", 0])]));
    // Only a `<` that starts `<U+` is written out.
    assert_eq!(shown_text("<b> 1<2 <U"), "<b> 1<2 <U");
}

/// C10: Vault keeps keys sorted as text at every level; where the UI's JSON.parse would hold them otherwise (index-like
/// keys first, or a written-out key that sorts elsewhere), the card sends each such object's keys in Vault's order.
#[test]
fn a_card_sends_vaults_key_order_where_a_js_object_would_change_it() {
    let mut r = Readable::new(t("h", "h"));
    r.cards = vec![SecretCard {
        before: json!({ "A": { "10": 1, "2": 2, "b": 3 }, "B": [{ "3": 1, "20": 2 }], "C": { "1": 0, "Z": 1 } }),
        after: json!({ "a=": 1, "a\u{200B}": 2 }),
        ..SecretCard::default()
    }];
    let cleaned = r.cleaned();
    let shown = &cleaned.cards[0];
    assert_eq!(shown.before_order, [json!({ "at": ["A"], "keys": ["10", "2", "b"] }), json!({ "at": ["B", 0], "keys": ["20", "3"] })]);
    assert_eq!(shown.after_order, [json!({ "at": [], "keys": ["a=", "a<U+200B>"] })]);
    // The same order JS keeps: nothing sent.
    assert!(serde_json::to_value(SecretCard::default()).unwrap().get("beforeOrder").is_none());
}
