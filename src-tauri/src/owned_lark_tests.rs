use super::*;
use crate::startup::test_support::OwnedFixture;
use std::{fs, path::Path, process::Command, time::Duration};

fn in_fixture(name: &str, run: impl FnOnce(&Path)) {
    if std::env::var("PENGUIN_OWNED_LARK_CASE").ok().as_deref() == Some(name) {
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap();
        run(Path::new(&root));
        return;
    }
    let fixture = OwnedFixture::new();
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("app_paths::owned_lark::tests::{name}"),
            "--nocapture",
        ])
        .env("PENGUIN_OWNED_LARK_CASE", name)
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", fixture.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.starts_with("owned-processes=") {
            println!("{line}");
        }
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

fn node(script: &str) -> Command {
    let mut command = crate::app_paths::child_command("/usr/local/bin/node").unwrap();
    command.args(["-e", script, "--"]);
    command
}

const DESCENDANT: &str = "const fs=require('node:fs'),cp=require('node:child_process');const child=cp.spawn('/bin/sleep',['30'],{stdio:['ignore','inherit','inherit']});fs.writeFileSync(process.env.HOME+'/processes.json',JSON.stringify({root:process.pid,child:child.pid}));";

fn processes() -> serde_json::Value {
    let home = crate::app_paths::home_dir().unwrap();
    let value = serde_json::from_slice(&fs::read(home.join("processes.json")).unwrap()).unwrap();
    println!("owned-processes={value}");
    value
}

async fn wait_for_processes() -> serde_json::Value {
    let marker = crate::app_paths::home_dir().unwrap().join("processes.json");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(bytes) = fs::read(&marker) {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    if value["root"].is_number() && value["child"].is_number() {
                        return value;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap()
}

fn assert_group_gone(value: &serde_json::Value) {
    let root = value["root"].as_i64().unwrap() as libc::pid_t;
    let child = value["child"].as_i64().unwrap() as libc::pid_t;
    let until = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        let absent = [root, child, -root].into_iter().all(|pid| {
            (unsafe { libc::kill(pid, 0) }) == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        });
        if absent {
            return;
        }
        assert!(
            std::time::Instant::now() < until,
            "owned leader/descendant/group still present: {value}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct Unrelated(std::process::Child);
impl Drop for Unrelated {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn large_unicode_markdown_uses_stdin_and_exact_small_arguments() {
    in_fixture(
        "large_unicode_markdown_uses_stdin_and_exact_small_arguments",
        |_| {
            std::env::set_var("PENGUIN_SYNTHETIC_SECRET", "must-not-inherit");
            let markdown = "# 大文档\n引号 ' \" $(literal) \\ path\n".repeat(100000);
            assert!(markdown.len() > 2 * 1024 * 1024);
            let (args, input) = arguments(
                Operation::Update,
                "https://fixture.feishu.cn/docx/owned".into(),
                Some(markdown.clone()),
            )
            .unwrap();
            let mut command = node("const fs=require('node:fs');const body=fs.readFileSync(0);console.log(JSON.stringify({args:process.argv.slice(1),body:body.toString('utf8'),home:process.env.HOME,secret:process.env.PENGUIN_SYNTHETIC_SECRET}));");
            command.args(&args);
            let output = runtime()
                .block_on(run_command(command, input, Duration::from_secs(5)))
                .unwrap();
            assert_eq!(output.code, Some(0));
            let value: serde_json::Value = serde_json::from_str(&output.stdout).unwrap();
            assert_eq!(value["args"], serde_json::json!(args));
            assert_eq!(value["body"], markdown);
            assert_eq!(
                value["home"],
                crate::app_paths::home_dir().unwrap().to_str().unwrap()
            );
            assert!(value.get("secret").is_none());
        },
    );
}

#[test]
fn timeout_kills_owned_descendants_and_preserves_unrelated_child() {
    in_fixture(
        "timeout_kills_owned_descendants_and_preserves_unrelated_child",
        |_| {
            let mut unrelated = Unrelated(Command::new("/bin/sleep").arg("30").spawn().unwrap());
            let parent_group = unsafe { libc::getpgrp() };
            let script = format!("{DESCENDANT}setInterval(()=>{{}},1000);");
            let error = runtime()
                .block_on(run_command(node(&script), None, Duration::from_millis(750)))
                .err()
                .unwrap();
            assert!(error.contains("lark-cli timeout"), "{error}");
            assert_group_gone(&processes());
            assert!(unrelated.0.try_wait().unwrap().is_none());
            assert_eq!(unsafe { libc::getpgrp() }, parent_group);
        },
    );
}

#[test]
fn leader_exit_cleans_descendants_that_keep_output_pipes_open() {
    in_fixture(
        "leader_exit_cleans_descendants_that_keep_output_pipes_open",
        |_| {
            let script = format!("{DESCENDANT}console.log('finished');process.exit(0);");
            let output = runtime()
                .block_on(run_command(node(&script), None, Duration::from_secs(2)))
                .unwrap();
            assert_eq!(output.code, Some(0));
            assert_eq!(output.stdout, "finished\n");
            assert_group_gone(&processes());
        },
    );
}

#[test]
fn cancelling_the_future_cleans_the_owned_process_group() {
    in_fixture(
        "cancelling_the_future_cleans_the_owned_process_group",
        |_| {
            runtime().block_on(async {
                let script = format!("{DESCENDANT}setInterval(()=>{{}},1000);");
                let task = tokio::spawn(run_command(node(&script), None, Duration::from_secs(30)));
                let value = wait_for_processes().await;
                let leader = value["root"].as_i64().unwrap() as libc::pid_t;
                let descendant = value["child"].as_i64().unwrap() as libc::pid_t;
                assert_eq!(unsafe { libc::getpgid(leader) }, leader);
                assert_eq!(unsafe { libc::getpgid(descendant) }, leader);
                assert_eq!(unsafe { libc::getsid(descendant) }, leader);
                task.abort();
                assert!(task.await.unwrap_err().is_cancelled());
                // Let tokio's child reaper run while checking actual OS presence.
                tokio::time::timeout(Duration::from_secs(3), async {
                    let pid = value["root"].as_i64().unwrap() as libc::pid_t;
                    while unsafe { libc::kill(pid, 0) } == 0 {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
                assert_group_gone(&value);
            });
        },
    );
}

#[test]
fn oversized_output_fails_without_leaving_owned_descendants() {
    in_fixture(
        "oversized_output_fails_without_leaving_owned_descendants",
        |_| {
            let script = format!("{DESCENDANT}process.stdout.write(Buffer.alloc(17*1024*1024,65));setInterval(()=>{{}},1000);");
            let error = runtime()
                .block_on(run_command(node(&script), None, Duration::from_secs(5)))
                .err()
                .unwrap();
            assert!(error.contains("output exceeds 16 MiB"), "{error}");
            assert_group_gone(&processes());
        },
    );
}

#[test]
fn nonzero_exit_preserves_stderr_when_stdin_is_closed_early() {
    in_fixture(
        "nonzero_exit_preserves_stderr_when_stdin_is_closed_early",
        |_| {
            let output = runtime()
                .block_on(run_command(
                    node("process.stderr.write('synthetic permission denied');process.exit(7);"),
                    Some(vec![65; 3 * 1024 * 1024]),
                    Duration::from_secs(3),
                ))
                .unwrap();
            assert_eq!(output.code, Some(7));
            assert!(output.stderr.starts_with("synthetic permission denied"));
            assert!(output.stderr.contains("owned Lark stdin failed:"));
        },
    );
}

#[test]
fn cancellation_at_leader_exit_keeps_unrelated_process_alive() {
    in_fixture(
        "cancellation_at_leader_exit_keeps_unrelated_process_alive",
        |_| {
            let mut unrelated = Unrelated(Command::new("/bin/sleep").arg("30").spawn().unwrap());
            runtime().block_on(async {
                let marker = crate::app_paths::home_dir().unwrap().join("processes.json");
                for _ in 0..20 {
                    if marker.exists() {
                        fs::remove_file(&marker).unwrap();
                    }
                    let script = format!("{DESCENDANT}process.exit(0);");
                    let task =
                        tokio::spawn(run_command(node(&script), None, Duration::from_secs(3)));
                    let value = wait_for_processes().await;
                    tokio::task::yield_now().await;
                    task.abort();
                    match task.await {
                        Ok(Ok(output)) => assert_eq!(output.code, Some(0)),
                        Err(error) if error.is_cancelled() => (),
                        result => panic!("unexpected leader-exit cancellation result: {result:?}"),
                    }
                    let leader = value["root"].as_i64().unwrap() as libc::pid_t;
                    tokio::time::timeout(Duration::from_secs(3), async {
                        while unsafe { libc::kill(leader, 0) } == 0 {
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                    })
                    .await
                    .unwrap();
                    assert_group_gone(&value);
                    assert!(unrelated.0.try_wait().unwrap().is_none());
                }
            });
        },
    );
}

#[test]
fn owned_lark_rejects_invalid_home_before_launch() {
    in_fixture("owned_lark_rejects_invalid_home_before_launch", |root| {
        let home = crate::app_paths::home_dir().unwrap();
        fs::remove_dir(&home).unwrap();
        std::os::unix::fs::symlink(root, &home).unwrap();
        let error = runtime()
            .block_on(crate::app_paths::owned_lark_command(
                Operation::Fetch,
                "https://fixture.feishu.cn/docx/owned".into(),
                None,
            ))
            .err()
            .unwrap();
        assert!(!error.contains("launch failed"), "{error}");
        assert!(fs::symlink_metadata(&home)
            .unwrap()
            .file_type()
            .is_symlink());
    });
}

#[test]
fn actual_signal_exit_is_preserved_in_the_result() {
    in_fixture("actual_signal_exit_is_preserved_in_the_result", |_| {
        let output = runtime()
            .block_on(run_command(
                node("process.kill(process.pid,'SIGTERM');"),
                None,
                Duration::from_secs(3),
            ))
            .unwrap();
        assert_eq!(output.code, None);
        assert_eq!(output.signal, Some(libc::SIGTERM));
    });
}

#[test]
fn cleanup_failure_still_waits_for_the_real_leader_and_preserves_the_error() {
    in_fixture(
        "cleanup_failure_still_waits_for_the_real_leader_and_preserves_the_error",
        |_| {
            let mut unrelated = Unrelated(Command::new("/bin/sleep").arg("30").spawn().unwrap());
            runtime().block_on(async {
                let mut process = spawn_group(node("setInterval(()=>{},1000);")).unwrap();
                let pid = process.pid;
                let error = finish_process(
                    &mut process,
                    Err("injected group cleanup permission failure".into()),
                )
                .await
                .err()
                .unwrap();
                assert!(error.contains("injected group cleanup permission failure"));
                assert!(
                    process.child.id().is_none(),
                    "leader {pid} has not been reaped before error return"
                );
                assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
                assert_eq!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(libc::ESRCH)
                );
                assert!(unrelated.0.try_wait().unwrap().is_none());
            });
        },
    );
}

#[test]
fn operation_and_url_validation_prevent_arbitrary_cli_arguments() {
    let (args, input) = arguments(
        Operation::Fetch,
        "https://fixture.feishu.cn/docx/x".into(),
        None,
    )
    .unwrap();
    assert_eq!(
        args,
        [
            "docs",
            "+fetch",
            "--doc",
            "https://fixture.feishu.cn/docx/x",
            "--doc-format",
            "markdown",
            "--format",
            "pretty"
        ]
    );
    assert!(input.is_none());
    assert!(serde_json::from_str::<Operation>("\"shell\"").is_err());
    for url in [
        "http://fixture.feishu.cn/docx/owned",
        "https://feishu.cn.attacker.invalid/docx/x",
        "https://user@fixture.feishu.cn/docx/x",
        "https://fixture.feishu.cn:444/docx/x",
        "https://fixture.feishu.cn/docx/x\n--flag",
        "--help",
    ] {
        assert!(
            arguments(Operation::Fetch, url.into(), None).is_err(),
            "{url}"
        );
    }
    assert!(arguments(
        Operation::Fetch,
        "https://fixture.feishu.cn/docx/x".into(),
        Some("unexpected".into())
    )
    .is_err());
    assert!(arguments(
        Operation::Update,
        "https://fixture.feishu.cn/docx/x".into(),
        None
    )
    .is_err());
}
