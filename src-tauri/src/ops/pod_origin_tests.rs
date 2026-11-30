//! A Pod's 「来源」 against a fake Jenkins: the image tag read, the build found by its start time and confirmed by the
//! image its console built, the app commit of that image's block, the previous build of the same service, and plain
//! GitHub web links; no build (none) and a folder the account cannot see (denied).
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::jenkins::origin::images_built;
use super::pod_origin::*;
use crate::ops::http::creds::SecretKind;
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::jenkins::Target;

/// Epoch ms of a wall-clock time at UTC+8.
fn at8(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> i64 {
    chrono::NaiveDate::from_ymd_opt(y, mo, d).unwrap().and_hms_opt(h, mi, s).unwrap().and_utc().timestamp_millis() - 8 * 3_600_000
}

const IMAGE: &str = "registry.example.invalid/qat/payment-gateway:release-refund__20261125-1855-58";

#[test]
fn an_image_tag_says_its_branch_and_when_it_was_built() {
    let t = parse_tag(IMAGE, 480).unwrap();
    assert_eq!((t.repo.as_str(), t.branch.as_str(), t.tag.as_str()), ("payment-gateway", "release-refund", "release-refund__20261125-1855-58"));
    assert_eq!(t.built_ms, at8(2026, 11, 25, 18, 55, 58));
    // Another offset (Settings), a pipeline suffix, a digest, a branch with __ and / in it.
    assert_eq!(parse_tag(IMAGE, 0).unwrap().built_ms, at8(2026, 11, 25, 18, 55, 58) + 8 * 3_600_000);
    let t = parse_tag("reg.example.invalid:5000/qat/auth-player:ap__phase2__20261127-1524-09_asystem-nt@sha256:abc", 480).unwrap();
    assert_eq!((t.repo.as_str(), t.branch.as_str(), t.tag.as_str()), ("auth-player", "ap__phase2", "ap__phase2__20261127-1524-09_asystem-nt"));
    // Tags that do not follow the pipeline's grammar are not guessed at.
    for junk in ["registry.example.invalid/app:abc1234", "app", "app:latest", "app:main__2026-11-25", "reg.example.invalid:5000/app", "app:x__20261399-2599-99"] {
        assert!(parse_tag(junk, 480).is_none(), "{junk}");
    }
}

#[test]
fn each_image_of_a_console_has_the_commit_of_its_own_block() {
    let text = "Updating image: auth-player\nproject_git_url: https://github.com/example-org/Auth-Player\nproject build repo (Auth-Player) git SHA: be2b4495b6cfde0daab7eece14ba0e03c1ec88df\nBuilding Docker image: auth-player:main__20261125-1855-58 ...\n#12 naming to reg.example.invalid/qat/auth-player:main__20261125-1855-58 done\nUpdating image: payment\nproject_git_url: https://github.com/example-org/Payment.git\ngit SHA: 49195c96aaaa1111bbbb2222cccc3333dddd4444\nBuilding Docker image: payment:main__20261125-1855-58\n";
    let built = images_built(text);
    assert_eq!(built.len(), 2, "{built:?}");
    assert_eq!(built[0].image, "reg.example.invalid/qat/auth-player:main__20261125-1855-58");
    assert_eq!((built[0].repo.as_deref(), built[0].commit.as_deref()), (Some("https://github.com/example-org/Auth-Player"), Some("be2b4495b6cfde0daab7eece14ba0e03c1ec88df")));
    assert_eq!((built[1].repo.as_deref(), built[1].commit.as_deref()), (Some("https://github.com/example-org/Payment.git"), Some("49195c96aaaa1111bbbb2222cccc3333dddd4444")));
}

#[test]
fn web_links_are_github_pages_only() {
    let l = web_links("https://github.com/example-org/payment-gateway.git", "be2b4495b6cf", Some("7c1d2e0")).unwrap();
    assert_eq!(l["commit"], "https://github.com/example-org/payment-gateway/commit/be2b4495b6cf");
    assert_eq!(l["compare"], "https://github.com/example-org/payment-gateway/compare/7c1d2e0...be2b4495b6cf");
    assert_eq!(l["tree"], "https://github.com/example-org/payment-gateway/tree/be2b4495b6cf");
    assert!(web_links("https://github.com/example-org/payment-gateway", "be2b449", None).unwrap()["compare"].is_null());
    assert!(web_links("https://git.example.invalid/example-org/payment-gateway", "be2b449", None).is_none(), "not GitHub: no link");
    assert!(web_links("git@github.com:example-org/x.git", "be2b449", None).is_none());
    assert!(web_links("https://github.com/example-org/x", "not-a-sha", None).is_none());
}

fn build(number: u64, start: i64) -> Value {
    json!({ "number": number, "timestamp": start, "duration": 372_000, "building": false, "result": "SUCCESS" })
}

fn console_of(image: &str, sha: &str) -> String {
    format!("Started by user demo\nproject_git_url: https://github.com/example-org/payment-gateway\ngit SHA: {sha}\nBuilding Docker image: {image}\nFinished: SUCCESS\n")
}

async fn jenkins(folders: Value) -> Mock {
    serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        let body = match path {
            "/api/json" => return Resp::json(200, folders.clone()),
            // One job's builds (`job/a/job/b/api/json`): the builds of that job in the tree.
            p if p.ends_with("/api/json") => {
                let names: Vec<&str> = p.trim_end_matches("/api/json").split("/job/").filter(|s| !s.is_empty()).collect();
                let mut at = &folders;
                for name in &names {
                    match at["jobs"].as_array().and_then(|jobs| jobs.iter().find(|j| j["name"] == *name)) {
                        Some(j) => at = j,
                        None => return Resp::text(404, "not found"),
                    }
                }
                return Resp::json(200, json!({ "builds": at["builds"].clone() }));
            }
            "/job/demo/job/QAT/job/demo-qat-update/406/logText/progressiveText" => console_of("payment-gateway:release-refund__20261125-1855-58", "be2b4495b6cfde0daab7eece14ba0e03c1ec88df"),
            "/job/demo/job/QAT/job/demo-qat-update/405/logText/progressiveText" => console_of("wallet:release-refund__20261125-1852-10", "1111111111111111111111111111111111111111"),
            "/job/demo/job/QAT/job/demo-qat-update/398/logText/progressiveText" => console_of("payment-gateway:main__20261124-1602-03", "7c1d2e0aaaabbbbccccddddeeeeffff000011112"),
            "/job/demo/job/QAT/job/demo-qat-update/399/logText/progressiveText" => console_of("payment-gateway:main__20261124-1702-03", "9999999999999999999999999999999999999999"),
            "/job/demo/job/QAT/job/wallet-build/77/logText/progressiveText" => console_of("wallet:release-refund__20261125-1855-58", "2222222222222222222222222222222222222222"),
            "/job/demo/job/QAT/job/wallet-build/78/logText/progressiveText" => console_of("wallet:release-refund__20261125-1856-20", "3333333333333333333333333333333333333333"),
            "/job/FPMS_NT/job/FPMS_NT_UAT_BRANCH_UPDATE/1641/logText/progressiveText" => console_of("fpms-nt-rust:master-20261125__master__20261125-1505-12", "4444444444444444444444444444444444444444"),
            "/job/FPMS_NT/job/FPMS-NT-SWIM-UPDATE/88/logText/progressiveText" => console_of("fpms-nt-rust:highfive--20261128-2344-22", "5555555555555555555555555555555555555555"),
            _ => return Resp::text(404, "not found"),
        };
        Resp::text(200, &body).with("X-Text-Size", &body.len().to_string()).with("X-More-Data", "false")
    })
    .await
}

fn tree() -> Value {
    json!({ "jobs": [{ "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "demo", "jobs": [
        { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "QAT", "jobs": [
            { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "demo-qat-update", "builds": [
                build(406, at8(2026, 11, 25, 18, 55, 31)),
                build(405, at8(2026, 11, 25, 18, 51, 40)),
                // A failed build of the same service is never "the previous deploy".
                json!({ "number": 399, "timestamp": at8(2026, 11, 24, 17, 2, 0), "duration": 60_000, "building": false, "result": "FAILURE" }),
                build(398, at8(2026, 11, 24, 16, 2, 0)),
            ] },
            // Another service's builds closer to the tag time than #406 (one even at the same second): the image decides.
            { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "wallet-build", "builds": [
                build(78, at8(2026, 11, 25, 18, 55, 59)),
                build(77, at8(2026, 11, 25, 18, 55, 50)),
            ] }
        ] },
        { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "UAT", "jobs": [] }
    ] }] })
}

fn target(mock: &Mock) -> Target {
    Target::new(&mock.url, "dev".into(), Zeroizing::new("x".into()), SecretKind::Token).unwrap()
}

#[tokio::test]
async fn a_pod_image_finds_its_build_its_commit_and_the_deploy_before() {
    let mock = jenkins(tree()).await;
    let others = vec!["UAT".to_owned(), "PROD".to_owned()];
    let ask = Ask { env: "QAT", other_envs: &others, offset_minutes: 480 };
    let out = origins(&target(&mock), &ask, &[IMAGE.to_owned()]).await.unwrap();
    let o = &out[0];
    assert_eq!(o["state"], "matched", "{o}");
    assert_eq!(o["build"]["job"], "demo/QAT/demo-qat-update");
    assert_eq!(o["build"]["number"], 406);
    assert_eq!(o["build"]["url"], format!("{}/job/demo/job/QAT/job/demo-qat-update/406/", mock.url.trim_end_matches('/')));
    assert_eq!(o["code"]["repo"], "example-org/payment-gateway");
    assert_eq!(o["code"]["commit"], "be2b4495b6cfde0daab7eece14ba0e03c1ec88df");
    assert_eq!(o["previous"]["number"], 398);
    assert_eq!(o["previous"]["commit"], "7c1d2e0aaaabbbbccccddddeeeeffff000011112");
    assert_eq!(o["links"]["compare"], "https://github.com/example-org/payment-gateway/compare/7c1d2e0aaaabbbbccccddddeeeeffff000011112...be2b4495b6cfde0daab7eece14ba0e03c1ec88df");
    assert_eq!(o["branch"], "release-refund");
    assert_eq!(o["builtAt"], at8(2026, 11, 25, 18, 55, 58));
    assert!(o["zh"].as_str().unwrap().contains("#406"), "{}", o["zh"]);
    // Read only: GETs, and the consoles of wallet-build (closer in time, another service) did not make it the match.
    assert!(mock.requests().iter().all(|r| r.method == "GET"));
    assert!(mock.requests().iter().any(|r| r.path.contains("wallet-build/77")), "the closer build was looked at and passed over");
    // The job tree is read for names only (no builds in it), and only the jobs of the QAT folder for their builds.
    let root: Vec<String> = mock.requests().iter().filter(|r| r.path.starts_with("/api/json")).map(|r| r.path.clone()).collect();
    assert_eq!(root.len(), 1, "{root:?}");
    assert!(!url::Url::parse(&format!("http://x{}", root[0])).unwrap().query_pairs().any(|(k, v)| k == "tree" && v.contains("builds")), "{}", root[0]);
    let job_reads = || mock.requests().iter().filter(|r| r.path.contains("/job/") && r.path.contains("/api/json")).count();
    assert_eq!(job_reads(), 2, "demo-qat-update and wallet-build");
    // Read again within the cache time: neither the names nor a job's builds are asked again.
    let lists = || mock.requests().iter().filter(|r| r.path.contains("api/json")).count();
    let before = lists();
    origins(&target(&mock), &ask, &[IMAGE.to_owned()]).await.unwrap();
    assert_eq!(lists(), before);
}

#[tokio::test]
async fn only_jobs_named_after_the_image_or_in_its_environment_folder_are_read() {
    let job = |name: &str, builds: Value| json!({ "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": name, "builds": builds });
    let folder = |name: &str, jobs: Value| json!({ "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": name, "jobs": jobs });
    let tree = json!({ "jobs": [
        folder("FPMS", json!([job("payment-gateway-deploy", json!([build(9, at8(2026, 11, 25, 18, 55, 31))])), job("wallet-deploy", json!([]))])),
        folder("OTHER", json!([folder("UAT", json!([job("x-update", json!([]))]))])),
    ] });
    let mock = jenkins(tree).await;
    let ask = Ask { env: "QAT", other_envs: &[], offset_minutes: 480 };
    origins(&target(&mock), &ask, &[IMAGE.to_owned()]).await.unwrap();
    let read: Vec<String> = mock.requests().iter().filter(|r| r.path.contains("/job/") && r.path.contains("/api/json")).map(|r| r.path.split('?').next().unwrap().to_owned()).collect();
    assert_eq!(read, vec!["/job/FPMS/job/payment-gateway-deploy/api/json".to_owned()], "only the job named after payment-gateway");
}

#[tokio::test]
async fn a_build_older_than_the_jobs_listed_builds_says_it_was_not_in_the_newest_ones() {
    let image = "registry.example.invalid/qat/payment-gateway:main__20261101-0900-00";
    let ask = Ask { env: "QAT", other_envs: &[], offset_minutes: 480 };
    // A job that lists only 4 builds has discarded older ones itself: not "the newest 100".
    let mock = jenkins(tree()).await;
    let o = &origins(&target(&mock), &ask, &[image.to_owned()]).await.unwrap()[0];
    assert_eq!((o["state"].as_str(), o["searched"]["olderThanListed"].as_bool()), (Some("none"), Some(false)), "{o}");
    // A job with all 100 it can list, every one newer than the tag.
    let builds: Vec<Value> = (0..100).map(|i| build(500 - i, at8(2026, 11, 20, 10, 0, 0) + i as i64 * 60_000)).collect();
    let full = json!({ "jobs": [{ "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "QAT", "jobs": [
        { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "update", "builds": builds }] }] });
    let mock = jenkins(full).await;
    let o = &origins(&target(&mock), &ask, &[image.to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "none", "{o}");
    assert!(o["zh"].as_str().unwrap().contains("没在最近 100 个构建里找到"), "{}", o["zh"]);
    assert_eq!(o["searched"]["olderThanListed"], true);
}

/// A multibranch job (`payment-gateway/master`) is named after the image by a folder part of its path.
#[tokio::test]
async fn a_multibranch_job_is_picked_by_its_folder_name() {
    let tree = json!({ "jobs": [
        { "_class": "org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject", "name": "payment-gateway", "jobs": [
            { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "master", "builds": [] }] },
        { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "QAT", "jobs": [
            { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "other", "builds": [] }] },
    ] });
    let mock = jenkins(tree).await;
    let ask = Ask { env: "QAT", other_envs: &[], offset_minutes: 480 };
    origins(&target(&mock), &ask, &[IMAGE.to_owned()]).await.unwrap();
    let read: Vec<String> = mock.requests().iter().filter(|r| r.path.contains("/job/") && r.path.contains("/api/json")).map(|r| r.path.split('?').next().unwrap().to_owned()).collect();
    assert_eq!(read.first().map(String::as_str), Some("/job/payment-gateway/job/master/api/json"), "the named job first: {read:?}");
}

/// No job could be read: it says nothing was looked up, never "no build in that window".
#[tokio::test]
async fn no_job_read_says_it_was_not_looked_up() {
    let tree = json!({ "jobs": [{ "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "QAT", "jobs": [
        { "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": "update" }] }] });
    // The job tree is read; the job itself cannot be.
    let mock = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        if path == "/api/json" { Resp::json(200, tree.clone()) } else { Resp::text(500, "boom") }
    })
    .await;
    let ask = Ask { env: "QAT", other_envs: &[], offset_minutes: 480 };
    let o = &origins(&target(&mock), &ask, &[IMAGE.to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "none", "{o}");
    assert!(o["zh"].as_str().unwrap().starts_with("没查成"), "{}", o["zh"]);
}

#[test]
fn a_block_without_its_own_repo_lines_gets_no_commit_of_the_block_before() {
    let text = "project_git_url: https://github.com/example-org/Auth\ngit SHA: be2b4495b6cfde0daab7eece14ba0e03c1ec88df\nBuilding Docker image: auth:main__20261125-1855-58\nBuilding Docker image: payment:main__20261125-1855-58\n";
    let built = images_built(text);
    assert_eq!(built[1].image, "payment:main__20261125-1855-58");
    assert_eq!((built[1].repo.as_deref(), built[1].commit.as_deref()), (None, None));
    // A SHA line printed before its repo line still counts.
    let built = images_built("git SHA: 49195c96aaaa1111bbbb2222cccc3333dddd4444\nproject_git_url: https://github.com/example-org/Payment\nBuilding Docker image: payment:main__20261125-1855-58\n");
    assert_eq!(built[0].commit.as_deref(), Some("49195c96aaaa1111bbbb2222cccc3333dddd4444"));
}

#[tokio::test]
async fn an_environment_folder_seen_under_another_site_is_not_called_hidden() {
    let folder = |name: &str, jobs: Value| json!({ "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": name, "jobs": jobs });
    let tree = json!({ "jobs": [folder("AP", json!([folder("QAT", json!([]))])), folder("CP", json!([folder("QAT", json!([])), folder("PROD", json!([]))]))] });
    let mock = jenkins(tree).await;
    let others = vec!["QAT".to_owned()];
    let ask = Ask { env: "PROD", other_envs: &others, offset_minutes: 480 };
    let o = &origins(&target(&mock), &ask, &["registry.example.invalid/prod/payment-gateway:main__20261125-2210-00".to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "none", "a PROD folder exists (CP/PROD): the build is not found, not hidden: {o}");
}

#[tokio::test]
async fn no_build_in_the_window_says_so_with_no_commit_link() {
    let mock = jenkins(tree()).await;
    let others = vec!["UAT".to_owned()];
    let ask = Ask { env: "QAT", other_envs: &others, offset_minutes: 480 };
    let image = "registry.example.invalid/qat/payment-gateway:release-refund__20261125-2210-00";
    let o = &origins(&target(&mock), &ask, &[image.to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "none", "{o}");
    assert!(o["searched"]["from"].as_i64().unwrap() < at8(2026, 11, 25, 22, 10, 0));
    // Owner 2026-11-29 (#2): no 「看这个分支的提交」 when nothing matched, only the branch and the time.
    assert!(o["links"].is_null() && o["build"].is_null() && o["code"].is_null());
    assert_eq!(o["branch"], "release-refund");
}

#[tokio::test]
async fn a_folder_the_account_cannot_see_is_named_as_jenkins_permission() {
    let mock = jenkins(tree()).await;
    let others = vec!["QAT".to_owned(), "UAT".to_owned()];
    let ask = Ask { env: "PROD", other_envs: &others, offset_minutes: 480 };
    let image = "registry.example.invalid/prod/payment-gateway:release-refund__20261125-2210-00";
    let o = &origins(&target(&mock), &ask, &[image.to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "denied", "{o}");
    assert_eq!(o["deniedFolder"], "demo/PROD");
    assert!(o["zh"].as_str().unwrap().contains("Jenkins 的权限"), "{}", o["zh"]);
}

#[tokio::test]
async fn a_tag_outside_the_grammar_is_not_looked_up() {
    let mock = jenkins(tree()).await;
    let ask = Ask { env: "QAT", other_envs: &[], offset_minutes: 480 };
    let o = &origins(&target(&mock), &ask, &["registry.example.invalid/app:abc1234".to_owned()]).await.unwrap()[0];
    assert_eq!(o["state"], "unknown_tag");
    assert!(mock.requests().is_empty(), "nothing asked of Jenkins");
}

/// CP UAT 2026-11-29: FPMS_NT/FPMS_NT_UAT_BRANCH_UPDATE #1641 built fpms-nt-rust, but neither its name nor a folder
/// says fpms-nt-rust or UAT: only the job named after the image was read (state none). A job whose own name has the
/// environment as a word (`_UAT_`) is read too, those sharing words with the image first. Lane tags use `--`
/// (`highfive--20261128-2344-22`, FPMS-NT-SWIM-UPDATE).
#[tokio::test]
async fn a_job_with_the_environment_in_its_name_is_read_and_lane_tags_parse() {
    let job = |name: &str, builds: Value| json!({ "_class": "org.jenkinsci.plugins.workflow.job.WorkflowJob", "name": name, "builds": builds });
    let tree = json!({ "jobs": [
        { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "FPMS_NT", "jobs": [
            job("fpms-nt-rust-lint", json!([build(5, at8(2026, 11, 25, 15, 4, 50))])),
            job("FPMS_NT_UAT_BRANCH_UPDATE", json!([build(1641, at8(2026, 11, 25, 15, 4, 45))])),
            job("FPMS-NT-SWIM-UPDATE", json!([build(88, at8(2026, 11, 28, 23, 43, 50))])),
            job("FPMS_NT_QAT_UPDATE", json!([])),
        ] },
        { "_class": "com.cloudbees.hudson.plugins.folder.Folder", "name": "OTHER", "jobs": [job("OTHER_UAT_UPDATE", json!([]))] },
    ] });
    let mock = jenkins(tree).await;
    let ask = Ask { env: "UAT", other_envs: &[], offset_minutes: 480 };
    let image = "platform-registry.example.invalid/uat/fpms-nt-rust:master-20261125__master__20261125-1505-12".to_owned();
    let o = &origins(&target(&mock), &ask, &[image]).await.unwrap()[0];
    assert_eq!((o["state"].as_str(), o["build"]["number"].as_u64()), (Some("matched"), Some(1641)), "{o}");
    let read: Vec<String> = mock.requests().iter().filter(|r| r.path.contains("/job/") && r.path.contains("/api/json")).map(|r| r.path.split('?').next().unwrap().to_owned()).collect();
    assert!(!read.iter().any(|p| p.contains("QAT_UPDATE")), "another environment's job is not read: {read:?}");
    assert!(read.iter().any(|p| p.contains("FPMS_NT_UAT_BRANCH_UPDATE")) && read.iter().any(|p| p.contains("OTHER_UAT_UPDATE")), "{read:?}");

    let t = parse_tag("reg.example.invalid/uat/fpms-nt-rust:highfive--20261128-2344-22", 480).unwrap();
    assert_eq!((t.branch.as_str(), t.tag.as_str(), t.built_ms), ("highfive", "highfive--20261128-2344-22", at8(2026, 11, 28, 23, 44, 22)));
    let swim = Ask { env: "SWIM", other_envs: &[], offset_minutes: 480 };
    let o = &origins(&target(&mock), &swim, &["reg.example.invalid/uat/fpms-nt-rust:highfive--20261128-2344-22".to_owned()]).await.unwrap()[0];
    assert_eq!((o["state"].as_str(), o["build"]["number"].as_u64()), (Some("matched"), Some(88)), "{o}");
}
