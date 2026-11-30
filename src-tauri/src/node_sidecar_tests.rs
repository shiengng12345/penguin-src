//! Real-process checks for the Node sidecar command: what other processes can
//! see (ps argv and environment), the environment allowlist, and that timeout
//! and cancellation remove the whole process group.
use super::*;
use std::process::Command;
use std::time::Duration;

const REQUEST_SECRET: &str = "Bearer SIDECAR-SECRET-7f3a9c";
const BODY_MARKER: &str = "SIDECAR-BODY-MARKER-e41b";
const ISOLATED: &str = "PENGUIN_NODE_SIDECAR_CASE";

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

// Runs one test body in a fresh test process whose environment carries a
// variable that must not reach the child, and a NODE_OPTIONS hook that would
// make node fail to start if it were inherited.
fn isolated(name: &str, run: impl FnOnce()) {
    if std::env::var(ISOLATED).ok().as_deref() == Some(name) {
        return run();
    }
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("node_sidecar::tests::{name}"), "--nocapture"])
        .env(ISOLATED, name)
        .env("PENGUIN_SIDECAR_ENV_ONLY", "parent-env-only")
        .env("NODE_OPTIONS", "--require=/nonexistent/penguin-sidecar-hook.js")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines().filter(|line| line.starts_with("evidence:")) {
        println!("{line}");
    }
    assert!(output.status.success(), "{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
}

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("penguin-node-sidecar-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn wait_for_file(path: &std::path::Path) -> String {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(text) = std::fs::read_to_string(path) {
                if text.ends_with('\n') {
                    return text;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("sidecar child never reported its pids")
}

fn ps(args: &[&str]) -> String {
    let output = Command::new("/bin/ps").args(args).output().unwrap();
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn gone(pid: libc::pid_t) -> bool {
    (unsafe { libc::kill(pid, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

async fn assert_all_gone(pids: &[libc::pid_t]) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !pids.iter().all(|pid| gone(*pid)) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("still present: {pids:?}"));
    let leader = pids[0];
    assert!(gone(-leader), "process group {leader} still has members");
    let members: Vec<_> = ps(&["-ax", "-o", "pid=,pgid=,stat="])
        .lines()
        .filter(|line| line.split_whitespace().nth(1) == Some(&leader.to_string()))
        .map(String::from)
        .collect();
    assert!(members.is_empty(), "group {leader} members (zombies included): {members:?}");
}

// Spawns a /bin/sleep and a node interval loop that inherit stdio, records
// leader + grandchild pids, then never exits on its own.
fn hanging_tree(pid_file: &std::path::Path) -> String {
    format!(
        "const cp=require('child_process');\
         const a=cp.spawn('/bin/sleep',['300'],{{stdio:'inherit'}});\
         const b=cp.spawn(process.execPath,['-e','setInterval(()=>{{}},1000)'],{{stdio:'inherit'}});\
         require('fs').writeFileSync({}, JSON.stringify([process.pid,a.pid,b.pid])+'\\n');\
         setInterval(()=>{{}},1000);",
        serde_json::to_string(pid_file.to_str().unwrap()).unwrap()
    )
}

fn pids(text: &str) -> Vec<libc::pid_t> {
    serde_json::from_str(text.trim()).unwrap()
}

#[test]
fn stdin_payload_round_trips_hostile_input() {
    let input = r#"{"a":"quote\" backslash\\ newline\n \u2028 \u2029 </script> ${x} `t` 中文"}"#;
    let output = runtime()
        .block_on(run_script(
            "process.stdout.write(process.argv[1]);".into(),
            Some(input.into()),
            Some(15_000),
            None,
        ))
        .unwrap();
    assert_eq!(output.code, Some(0), "{}", output.stderr);
    assert_eq!(output.stdout, input);
}

#[test]
fn non_json_input_is_rejected_before_launch() {
    let error = runtime()
        .block_on(run_script("1".into(), Some("not json".into()), None, None))
        .unwrap_err();
    assert!(error.contains("not JSON"), "{error}");
}

#[test]
fn argv_is_node_dash_and_request_bytes_never_reach_ps_or_env() {
    isolated("argv_is_node_dash_and_request_bytes_never_reach_ps_or_env", || {
        let dir = temp_dir("argv");
        let pid_file = dir.join("pid");
        let input = serde_json::json!({
            "metadata": { "authorization": REQUEST_SECRET },
            "body": format!("{{\"text\":\"{BODY_MARKER}\"}}"),
            "pidFile": pid_file,
        })
        .to_string();
        let script = "const input=JSON.parse(process.argv[1]);process.argv[1]='';\
            require('fs').writeFileSync(input.pidFile,process.pid+'\\n');\
            setTimeout(()=>process.stdout.write(JSON.stringify({env:Object.keys(process.env).sort(),seen:input.metadata.authorization,body:input.body})),1500);";
        runtime().block_on(async {
            let task = tokio::spawn(run_script(script.into(), Some(input), Some(15_000), None));
            let pid = wait_for_file(&pid_file).await.trim().to_string();
            let node = cached_node().lock().unwrap().clone().unwrap();
            let argv = ps(&["-ww", "-o", "command=", "-p", &pid]).trim().to_string();
            println!("evidence: ps -ww -o command= -p {pid} -> {argv}");
            assert_eq!(argv, format!("{node} -"));
            let with_env = ps(&["eww", "-o", "command=", "-p", &pid]).trim().to_string();
            println!("evidence: ps eww -o command= -p {pid} -> {with_env}");
            let everything = ps(&["-axww", "-o", "pid=,command="]) + &ps(&["-axeww", "-o", "pid=,command="]);
            let hits: Vec<_> = everything
                .lines()
                .filter(|line| line.contains(REQUEST_SECRET) || line.contains(BODY_MARKER))
                .collect();
            println!("evidence: marker hits over ps -axww + ps -axeww: {}", hits.len());
            assert!(hits.is_empty(), "request bytes visible: {hits:?}");
            // Control: the same scan does see a marker that is on a command line.
            let mut control = Command::new("/bin/sh")
                .args(["-c", &format!("sleep 5; : {BODY_MARKER}")])
                .spawn()
                .unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            let seen = ps(&["-axww", "-o", "pid=,command="]).contains(BODY_MARKER);
            let _ = control.kill();
            let _ = control.wait();
            assert!(seen, "scan self-check failed: an argv marker was not detected");

            let output = task.await.unwrap().unwrap();
            assert_eq!(output.code, Some(0), "{}", output.stderr);
            let value: serde_json::Value = serde_json::from_str(&output.stdout).unwrap();
            assert_eq!(value["seen"], REQUEST_SECRET, "child did not receive its input");
            assert!(value["body"].as_str().unwrap().contains(BODY_MARKER));
            let env: Vec<String> = serde_json::from_value(value["env"].clone()).unwrap();
            println!("evidence: child environment keys {env:?}");
            for key in &env {
                assert!(
                    ENV_ALLOWLIST.contains(&key.as_str()) || key == "__CF_USER_TEXT_ENCODING",
                    "non-allowlisted variable reached the child: {key}"
                );
            }
            assert!(env.iter().any(|key| key == "HOME"));
        });
        let _ = std::fs::remove_dir_all(dir);
    });
}

#[test]
fn timeout_kills_the_whole_group_then_reaps_the_leader() {
    let dir = temp_dir("timeout");
    let pid_file = dir.join("pids");
    runtime().block_on(async {
        // The deadline also covers the node lookup; resolve it first so the
        // 1.5 s here is spent by the child.
        resolve_node(false, Duration::from_secs(60), "lookup").await.unwrap();
        let started = std::time::Instant::now();
        let error = run_script(hanging_tree(&pid_file), Some("{}".into()), Some(1500), None)
            .await
            .unwrap_err();
        let elapsed = started.elapsed();
        println!("evidence: timeout 1500ms returned after {elapsed:?}: {error}");
        assert!(error.contains("timed out after 1500ms"), "{error}");
        assert!(elapsed < Duration::from_secs(8), "{elapsed:?}");
        let tree = pids(&std::fs::read_to_string(&pid_file).unwrap());
        // The leader is reaped before the command returns: no zombie left.
        assert!(gone(tree[0]), "leader {} not reaped", tree[0]);
        assert_all_gone(&tree).await;
        println!("evidence: leader + grandchildren {tree:?} and group {} gone, no zombies", tree[0]);
    });
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn cancel_kills_the_whole_group() {
    let dir = temp_dir("cancel");
    let pid_file = dir.join("pids");
    runtime().block_on(async {
        let id = format!("cancel-{}", uuid::Uuid::new_v4());
        let task = tokio::spawn(run_script(
            hanging_tree(&pid_file),
            Some("{}".into()),
            Some(60_000),
            Some(id.clone()),
        ));
        let tree = pids(&wait_for_file(&pid_file).await);
        assert_eq!(unsafe { libc::getpgid(tree[1]) }, tree[0], "grandchild left the group");
        assert!(node_sidecar_cancel(id.clone()), "cancel did not find the running request");
        let error = task.await.unwrap().unwrap_err();
        assert_eq!(error, "node sidecar cancelled");
        assert_all_gone(&tree).await;
        assert!(!requests().contains_key(&id), "finished request left a registry entry");
    });
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn cancel_that_arrives_before_the_run_still_cancels_it() {
    runtime().block_on(async {
        let id = format!("early-{}", uuid::Uuid::new_v4());
        assert!(!node_sidecar_cancel(id.clone()));
        let started = std::time::Instant::now();
        let error = run_script(
            "setInterval(()=>{},1000);".into(),
            None,
            Some(60_000),
            Some(id.clone()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "node sidecar cancelled");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!requests().contains_key(&id));
    });
}

#[test]
fn output_over_the_cap_fails_and_leaves_no_process() {
    let dir = temp_dir("cap");
    let pid_file = dir.join("pids");
    let script = format!(
        "require('fs').writeFileSync({}, JSON.stringify([process.pid])+'\\n');\
         process.stdout.write(Buffer.alloc(17*1024*1024,65));setInterval(()=>{{}},1000);",
        serde_json::to_string(pid_file.to_str().unwrap()).unwrap()
    );
    runtime().block_on(async {
        let error = run_script(script, None, Some(30_000), None).await.unwrap_err();
        assert!(error.contains("node sidecar output exceeds 16 MiB"), "{error}");
        assert_all_gone(&pids(&std::fs::read_to_string(&pid_file).unwrap())).await;
    });
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn stale_cached_node_is_resolved_again() {
    *cached_node().lock().unwrap() = Some("/nonexistent/penguin/node".into());
    let output = runtime()
        .block_on(run_script("process.stdout.write('ok')".into(), None, Some(15_000), None))
        .unwrap();
    assert_eq!(output.stdout, "ok");
    let cached = cached_node().lock().unwrap().clone().unwrap();
    assert!(std::path::Path::new(&cached).is_file(), "{cached}");
}

#[test]
fn shell_setup_and_env_allowlist_match_the_typescript_sources() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let sidecar = std::fs::read_to_string(root.join("src/lib/sidecar.ts")).unwrap();
    for part in NODE_PATH_SETUP_PARTS {
        assert!(sidecar.contains(&format!("'{part}'")), "sidecar.ts lacks: {part}");
    }
    let runner = std::fs::read_to_string(root.join("packages/core/src/sidecar-runner.ts")).unwrap();
    let start = runner.find("SIDECAR_ENV_ALLOWLIST = [").unwrap();
    let list = &runner[start..start + runner[start..].find(']').unwrap()];
    let keys: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
    assert_eq!(keys, ENV_ALLOWLIST);
}

#[test]
fn ipc_accepts_only_the_two_embedded_kinds() {
    let kind = |text: &str| serde_json::from_str::<SidecarKind>(text);
    assert_eq!(kind("\"grpc-native\"").unwrap(), SidecarKind::GrpcNative);
    assert_eq!(kind("\"sdk\"").unwrap(), SidecarKind::Sdk);
    for bad in ["\"eval\"", "\"grpc_native\"", "\"SDK\"", "\"console.log(1)\"", "null", "{}"] {
        assert!(kind(bad).is_err(), "{bad} must be rejected");
    }
    // The bodies are the generated scripts, which read and clear argv[1].
    for kind in [SidecarKind::GrpcNative, SidecarKind::Sdk] {
        let script = kind.script();
        assert!(script.contains("JSON.parse(process.argv[1])"), "{kind:?}");
        assert!(script.contains("process.argv[1] = '';"), "{kind:?}");
    }
}

#[test]
fn ipc_command_runs_the_embedded_script_with_the_given_input() {
    // The SDK script with a missing packages dir fails inside the script and
    // reports that as JSON: proof that the embedded body ran with this input.
    let dir = temp_dir("embedded");
    let input = serde_json::json!({
        "url": "https://example.invalid",
        "serviceName": "S",
        "methodName": "m",
        "body": "{}",
        "metadata": [],
        "packagesDir": dir.join("missing"),
    })
    .to_string();
    let output = runtime()
        .block_on(node_sidecar_run(SidecarKind::Sdk, input, Some(30_000), None, None))
        .unwrap();
    let text = format!("{}{}", output.stdout, output.stderr);
    assert!(text.contains("missing"), "embedded script did not see the input: {text}");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_running_request_id_cannot_be_reused() {
    runtime().block_on(async {
        let id = format!("dup-{}", uuid::Uuid::new_v4());
        let first = tokio::spawn(run_script(
            "setInterval(()=>{},1000);".into(),
            None,
            Some(60_000),
            Some(id.clone()),
        ));
        tokio::time::timeout(Duration::from_secs(10), async {
            while !matches!(requests().get(&id), Some(Slot::Running(_))) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let error = run_script("1".into(), None, Some(5_000), Some(id.clone())).await.unwrap_err();
        assert!(error.contains("already running"), "{error}");
        // The first run is still registered and still cancellable.
        assert!(node_sidecar_cancel(id.clone()));
        assert_eq!(first.await.unwrap().unwrap_err(), "node sidecar cancelled");
    });
}

#[test]
fn pruning_drops_only_stale_early_cancels() {
    let now = std::time::Instant::now();
    let stale = now - EARLY_CANCEL_TTL - Duration::from_secs(1);
    let mut map = HashMap::new();
    for index in 0..300 {
        map.insert(format!("stale-{index}"), Slot::Cancelled(stale));
    }
    map.insert("fresh".into(), Slot::Cancelled(now));
    let task = runtime().block_on(async { tokio::spawn(async {}).abort_handle() });
    map.insert("running".into(), Slot::Running(task));
    prune_stale_cancels(&mut map, now);
    let mut keys: Vec<_> = map.keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["fresh", "running"]);
}

#[test]
fn early_cancel_survives_many_other_cancels() {
    let id = format!("early-many-{}", uuid::Uuid::new_v4());
    assert!(!node_sidecar_cancel(id.clone()));
    for index in 0..300 {
        assert!(!node_sidecar_cancel(format!("{id}-other-{index}")));
    }
    let error = runtime()
        .block_on(run_script("setInterval(()=>{},1000);".into(), None, Some(60_000), Some(id)))
        .unwrap_err();
    assert_eq!(error, "node sidecar cancelled");
}

#[test]
fn a_hanging_login_shell_lookup_is_bounded_and_killed() {
    let dir = temp_dir("lookup");
    let pid_file = dir.join("pid");
    let mut command = Command::new("/bin/sh");
    command.args([
        "-c",
        &format!("echo $$ > {}; sleep 300 & echo $! >> {}; wait", pid_file.display(), pid_file.display()),
    ]);
    let started = std::time::Instant::now();
    let error = runtime()
        .block_on(lookup_lines(command, 1, Duration::from_millis(800), "lookup timed out"))
        .unwrap_err();
    assert_eq!(error, "lookup timed out");
    assert!(started.elapsed() < Duration::from_secs(6));
    let tree: Vec<libc::pid_t> = std::fs::read_to_string(&pid_file)
        .unwrap()
        .lines()
        .map(|line| line.trim().parse().unwrap())
        .collect();
    runtime().block_on(assert_all_gone(&tree));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_signed_calls_key_goes_from_the_keychain_to_the_child_on_stdin_and_never_to_ps() {
    isolated("a_signed_calls_key_goes_from_the_keychain_to_the_child_on_stdin_and_never_to_ps", || {
        use crate::rest::keychain::KeychainAdapter;
        // Made at run time: a literal would sit in the command line of whoever runs this test.
        let signing_key = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let signing_key = signing_key.as_str();
        let keychain = crate::rest::keychain::MockKeychain::new();
        keychain.save(crate::client_signing::KEYCHAIN_SERVICE, "g1/hmac_payment_key", signing_key).unwrap();
        let dir = temp_dir("signed");
        let pid_file = dir.join("pid");
        let input = serde_json::json!({ "url": "http://127.0.0.1:1", "pidFile": pid_file }).to_string();
        let signing: crate::client_signing::SigningRef =
            serde_json::from_value(serde_json::json!({ "service": "payment", "envId": "g1", "variable": "HMAC_PAYMENT_KEY" })).unwrap();
        let input = crate::client_signing::sidecar_input(SidecarKind::GrpcNative, input, Some(&signing), &keychain).unwrap();
        // Reads the key the way the real script does (then clears it), and holds the call open for the scan.
        let script = "const input=JSON.parse(process.argv[1]);process.argv[1]='';let signing=input.signing;delete input.signing;\
            require('fs').writeFileSync(input.pidFile,process.pid+'\\n');\
            setTimeout(()=>process.stdout.write(JSON.stringify({requester:signing.requesterId,keyLength:signing.key.length,key:signing.key})),1500);";
        runtime().block_on(async {
            let task = tokio::spawn(run_script(script.into(), Some(input), Some(15_000), None));
            let pid = wait_for_file(&pid_file).await.trim().to_string();
            let node = cached_node().lock().unwrap().clone().unwrap();
            assert_eq!(ps(&["-ww", "-o", "command=", "-p", &pid]).trim(), format!("{node} -"));
            let everything = ps(&["-axww", "-o", "pid=,command="]) + &ps(&["-axeww", "-o", "pid=,command="]);
            let hits: Vec<_> = everything.lines().filter(|line| line.contains(signing_key)).collect();
            println!("evidence: signing key hits over ps -axww + ps -axeww: {}", hits.len());
            assert!(hits.is_empty(), "signing key visible: {hits:?}");
            let output = task.await.unwrap().unwrap();
            assert_eq!(output.code, Some(0), "{}", output.stderr);
            let value: serde_json::Value = serde_json::from_str(&output.stdout).unwrap();
            assert_eq!(value["requester"], "payment");
            assert_eq!(value["key"], signing_key, "the child got the keychain's key on stdin");
        });
        let _ = std::fs::remove_dir_all(dir);
    });
}

#[test]
fn signing_is_refused_for_the_sdk_kind_before_any_launch() {
    let signing: crate::client_signing::SigningRef =
        serde_json::from_value(serde_json::json!({ "service": "payment", "envId": "g1", "variable": "HMAC_PAYMENT_KEY" })).unwrap();
    let error = runtime()
        .block_on(node_sidecar_run(SidecarKind::Sdk, "{}".into(), Some(1_000), None, Some(signing)))
        .unwrap_err();
    assert_eq!(error, "request signing works with native gRPC only: turn HMAC off or change the protocol; nothing was sent");
}

// The whole desktop chain: the key read from a (test) keychain by Rust, put
// into the stdin input, the embedded native gRPC script signing the serialized
// bytes, and the SPEC receiver (tests/request-signing) verifying them.
#[test]
fn the_embedded_script_signs_with_the_keychain_key_and_the_receiver_verifies() {
    use crate::rest::keychain::KeychainAdapter;
    use std::io::{BufRead, Write};
    let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let grpc = crate::app_paths::home_dir().unwrap().join(".penguin/grpc/node_modules/@grpc");
    if !grpc.join("grpc-js").is_dir() || !grpc.join("proto-loader").is_dir() {
        println!("skipped: no @grpc runtime under ~/.penguin/grpc on this machine");
        return;
    }
    let key = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let mut receiver = Command::new("node")
        .arg(repo.join("tests/request-signing/serve.mjs"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("node on PATH for the receiver");
    receiver.stdin.as_mut().unwrap().write_all(format!("{key}\n").as_bytes()).unwrap();
    let mut lines = std::io::BufReader::new(receiver.stdout.take().unwrap()).lines();
    let port: serde_json::Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    let port = port["port"].as_u64().unwrap();

    let dir = temp_dir("signed-e2e");
    let packages = dir.join("packages");
    std::fs::create_dir_all(packages.join("node_modules/@fixture")).unwrap();
    std::fs::write(packages.join("package.json"), r#"{"dependencies":{"@fixture/demo-grpc":"1.0.0"}}"#).unwrap();
    std::os::unix::fs::symlink(&grpc, packages.join("node_modules/@grpc")).unwrap();
    std::os::unix::fs::symlink(repo.join("tests/request-signing/fixtures/demo-grpc"), packages.join("node_modules/@fixture/demo-grpc")).unwrap();
    let input = serde_json::json!({
        "url": format!("http://127.0.0.1:{port}"), "typeName": "demo.Demo", "methodName": "Go",
        "body": "{\"nickname\":\"neo\"}", "metadata": { "x-hmac-signature": "v1:forged" }, "packagesDir": packages,
    })
    .to_string();
    let keychain = crate::rest::keychain::MockKeychain::new();
    keychain.save(crate::client_signing::KEYCHAIN_SERVICE, "g1/hmac_payment_key", &key).unwrap();
    let signing: crate::client_signing::SigningRef =
        serde_json::from_value(serde_json::json!({ "service": "offlineCasino", "envId": "g1", "variable": "HMAC_PAYMENT_KEY" })).unwrap();
    let input = crate::client_signing::sidecar_input(SidecarKind::GrpcNative, input, Some(&signing), &keychain).unwrap();
    let output = runtime()
        .block_on(run_script(SidecarKind::GrpcNative.script().to_string(), Some(input), Some(60_000), None))
        .unwrap();
    let verified: serde_json::Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    let _ = receiver.kill();
    let _ = receiver.wait();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(output.code, Some(0), "{}", output.stderr);
    let result: serde_json::Value = serde_json::from_str(output.stdout.trim()).unwrap();
    assert_eq!(result["signed"], true, "{result}");
    assert_eq!(result["statusCode"], 0, "{result}");
    assert_eq!(verified["result"], serde_json::json!({ "ok": true, "requesterId": "offlineCasino" }), "{verified}");
    assert!(!output.stdout.contains(&key) && !output.stderr.contains(&key));
}
