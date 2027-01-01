use crate::startup::test_support::OwnedFixture;
use std::fs;
use std::path::Path;

#[test]
fn owned_full_startup_runtime_lease_validation_preserves_static_boundaries() {
    in_fixture("owned_full_startup_runtime_lease_validation_preserves_static_boundaries", |_, outside| {
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let relative = ".penguin/runtimes/checked-leases";
        let generation = io.ensure_dir(relative).unwrap();
        let leases = io.ensure_dir(&format!("{relative}/.leases")).unwrap();
        let canary = outside.join("lease-canary");
        fs::write(&canary, b"outside-private-canary").unwrap();
        fs::set_permissions(&canary, fs::Permissions::from_mode(0o600)).unwrap();
        let before = fs::metadata(&canary).unwrap();
        let leaf = leases.join("12345.lease");
        for kind in ["symlink", "hardlink", "public", "directory", "unexpected"] {
            let path = if kind == "unexpected" { leases.join("unexpected") } else { leaf.clone() };
            match kind {
                "symlink" => symlink(&canary, &path).unwrap(),
                "hardlink" => fs::hard_link(&canary, &path).unwrap(),
                "directory" => fs::create_dir(&path).unwrap(),
                _ => { fs::write(&path, b"lease").unwrap(); fs::set_permissions(&path, fs::Permissions::from_mode(if kind == "public" { 0o644 } else { 0o600 })).unwrap(); }
            }
            assert!(io.validate_runtime_tree(relative).is_err(), "unsafe lease accepted: {kind}");
            if kind == "directory" { fs::remove_dir(path).unwrap(); } else { fs::remove_file(path).unwrap(); }
        }
        let after = fs::metadata(&canary).unwrap();
        assert_eq!((before.dev(), before.ino(), before.mode(), before.nlink()), (after.dev(), after.ino(), after.mode(), after.nlink()));
        assert_eq!(fs::read(&canary).unwrap(), b"outside-private-canary");
        io.atomic_write(&format!("{relative}/.leases/12345.lease"), b"lease").unwrap();
        io.validate_runtime_tree(relative).unwrap();
        io.remove_file(&format!("{relative}/.leases/12345.lease")).unwrap();
        for name in ["penguin.mjs", "manifest.json", ".ready", "node", "better_sqlite3.node"] {
            io.atomic_write(&format!("{relative}/{name}"), b"static").unwrap();
            let path = generation.join(name);
            let result = crate::app_paths::owned_io::with_runtime_enumeration_hook(Box::new(move |directory: &str| {
                if directory == relative && path.exists() { fs::remove_file(&path).unwrap(); }
            }), || io.validate_runtime_tree(relative));
            assert!(result.is_err(), "missing enumerated static asset accepted: {name}");
        }
        io.atomic_write(&format!("{relative}/.leases/12345.lease"), b"lease").unwrap();
        let path = leaf.clone();
        let result = crate::app_paths::owned_io::with_runtime_enumeration_hook(Box::new(move |directory: &str| {
            if directory.ends_with("/.leases") { fs::remove_file(&path).unwrap(); }
        }), || io.validate_tree(relative));
        assert!(result.is_err(), "generic tree validation must remain strict");
        fs::set_permissions(&leases, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(io.validate_runtime_tree(relative).is_err());
        fs::set_permissions(&leases, fs::Permissions::from_mode(0o700)).unwrap();
        io.validate_runtime_tree(relative).unwrap();
    });
}

#[test]
fn owned_full_startup_installs_real_runtime_and_clients() {
    in_fixture("owned_full_startup_installs_real_runtime_and_clients", |_, _| {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let home = crate::app_paths::home_dir().unwrap();
        let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()).unwrap();
        let cli = repo.join("packages/cli/bundle");
        let mcp = repo.join("packages/mcp/bundle");
        let hash = |path: &Path| {
            let mut file = fs::File::open(path).unwrap();
            let mut hash = Sha256::new(); let mut buffer = [0u8; 65536];
            loop { let n = file.read(&mut buffer).unwrap(); if n == 0 { break; } hash.update(&buffer[..n]); }
            format!("{:x}", hash.finalize())
        };
        io.ensure_dir("repos/watched").unwrap();
        io.atomic_write("repos/watched/index.ts", b"export function originalStartupSymbol() { return 1; }\n").unwrap();
        io.atomic_write(".penguin/owned-repositories.json", b"[\"repos/watched\",\"repos/missing\"]").unwrap();
        io.atomic_write(".zprofile", b"export PATH=/synthetic/profile:$PATH\n").unwrap();
        io.atomic_write(".zshrc", b"export PATH=$PATH:/synthetic/rc\n").unwrap();
        io.atomic_write(".owned-startup.json", serde_json::to_string(&serde_json::json!({
            "version":1,"cliBundle":cli,"mcpBundle":mcp,
            "cliSha256":hash(&cli.join("penguin.mjs")),"mcpSha256":hash(&mcp.join("dist/index.js")),"nodeSha256":hash(&cli.join("node"))
        })).unwrap().as_bytes()).unwrap();
        std::env::set_var("BROKER_PHASE_E_NATIVE_FULL_STARTUP", "1");
        assert!(crate::startup::full_startup_enabled().unwrap());
        let path = crate::capture_user_path().unwrap();
        assert!(path.starts_with("/synthetic/profile:") && path.ends_with(":/synthetic/rc"));
        let manager = crate::runtime::penguin_runtime::RuntimeManager::new(home.join(".penguin/runtimes"));
        let manifest = super::runtime_manifest_for_version("owned-integration".into(), &cli, &mcp);
        let installed = manager.install_bundled_runtime_from_bundles(&cli, &mcp, manifest.clone()).unwrap();
        assert!(installed.ready);
        assert_eq!(installed.capability_hash.len(), 64, "the install probe records the MCP capability hash");
        let generation = manager.active_runtime_dir().unwrap();
        verify_runtime_during_real_creator_release(&manager, &generation, &repo);
        let before = fs::read(generation.join("manifest.json")).unwrap();
        manager.install_bundled_runtime_from_bundles(&cli, &mcp, manifest).unwrap();
        assert_eq!(before, fs::read(generation.join("manifest.json")).unwrap());
        let launcher = super::install_runtime_cli_launcher(&home).unwrap();
        assert_eq!(launcher, super::install_runtime_cli_launcher(&home).unwrap());
        let output = crate::app_paths::child_command(&launcher).unwrap().arg("version").arg("--json").output().unwrap();
        assert!(output.status.success(), "installed CLI: {}", String::from_utf8_lossy(&output.stderr));
        let identity: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(identity["buildId"], installed.build_id.as_str());
        assert_eq!(identity["capabilityHash"], installed.capability_hash.as_str());
        io.atomic_write(".claude.json", b"{\"syntheticPreserved\":true}\n").unwrap();
        io.atomic_write("Library/Application Support/Claude/claude_desktop_config.json", b"{\"syntheticPreserved\":true}\n").unwrap();
        io.atomic_write(".codex/config.toml", b"synthetic_preserved = true\n").unwrap();
        let result = crate::mcp::install_local_clients_for_runtime(&generation.join("node"), &generation.join("mcp/dist/index.js")).unwrap();
        let first = serde_json::to_value(result).unwrap();
        assert_eq!(first["changedClients"].as_array().unwrap().len(), 3);
        let second = serde_json::to_value(crate::mcp::install_local_clients_for_runtime(&generation.join("node"), &generation.join("mcp/dist/index.js")).unwrap()).unwrap();
        assert_eq!(second["unchangedClients"].as_array().unwrap().len(), 3);
        for relative in [".claude.json", "Library/Application Support/Claude/claude_desktop_config.json"] {
            assert_eq!(serde_json::from_str::<serde_json::Value>(&io.read_text(relative).unwrap().unwrap()).unwrap()["syntheticPreserved"], true);
        }
        assert!(io.read_text(".codex/config.toml").unwrap().unwrap().contains("synthetic_preserved = true"));
        {
            use std::io::{BufRead, BufReader, Write};
            use std::process::Stdio;
            let mut mcp_child = crate::app_paths::child_command(home.join(".penguin/bin/penguin-mcp")).unwrap().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
            let mcp_pid = mcp_child.id();
            let stdout = mcp_child.stdout.take().unwrap();
            let (send, receive) = std::sync::mpsc::channel();
            let reader = std::thread::spawn(move || { for line in BufReader::new(stdout).lines().map_while(Result::ok) { let _ = send.send(line); } });
            let responses = (|| -> Result<Vec<serde_json::Value>, String> {
                mcp_child.stdin.as_mut().ok_or("MCP stdin missing")?.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-11-25\",\"capabilities\":{},\"clientInfo\":{\"name\":\"owned-fixture\",\"version\":\"1\"}}}\n").map_err(|e| e.to_string())?;
                let hello = receive.recv_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
                let mut frames = vec![serde_json::from_str(&hello).map_err(|e| e.to_string())?];
                mcp_child.stdin.as_mut().unwrap().write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"mcp_health\",\"arguments\":{}}}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\",\"params\":{}}\n").map_err(|e| e.to_string())?;
                while frames.iter().filter(|v: &&serde_json::Value| v.get("id").is_some()).count() < 3 {
                    let line = receive.recv_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
                    frames.push(serde_json::from_str(&line).map_err(|e| e.to_string())?);
                }
                Ok(frames)
            })();
            let lease = generation.join(".leases").join(format!("{mcp_pid}.lease"));
            let leased = lease.is_file();
            terminate_gracefully(mcp_child);
            reader.join().unwrap();
            let frames = responses.expect("installed MCP initialize, health, and tools/list must all complete");
            for id in 0..=2 { let response = frames.iter().find(|v| v["id"] == id).unwrap(); assert!(response.get("result").is_some() && response["result"]["isError"] != true, "{response}"); }
            assert!(!frames.iter().find(|v| v["id"] == 2).unwrap()["result"]["tools"].as_array().unwrap().is_empty());
            assert!(leased, "actual execve target must own its generation lease");
            assert!(!lease.exists(), "SIGTERM and exit must release the target process lease once");
            assert!(!process_is_alive(mcp_pid));
            eprintln!("OWNED_FULL_STARTUP_HELPERS installedMcpPid={mcp_pid} reaped=true leaseCreated=true leaseReleased=true");
        }
        let failed_child = crate::app_paths::child_command(generation.join("node")).unwrap()
            .arg(home.join(".penguin/bin/penguin-mcp-launcher.mjs"))
            .env("PENGUIN_OWNED_CONTEXT", "invalid-context")
            .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
        let failed_pid = failed_child.id(); let failed = failed_child.wait_with_output().unwrap();
        assert!(!failed.status.success(), "invalid installed launcher context must fail before exec");
        assert!(!process_is_alive(failed_pid));
        assert!(io.files(&format!(".penguin/runtimes/{}/.leases", installed.build_id)).unwrap().is_empty());
        eprintln!("OWNED_FULL_STARTUP_HELPERS failedMcpPid={failed_pid} reaped=true noLease=true");
        eprintln!("OWNED_FULL_STARTUP_HELPERS runtime={} clients=3", installed.build_id);
    });
}

fn verify_runtime_during_real_creator_release(manager: &crate::runtime::penguin_runtime::RuntimeManager, generation: &Path, repo: &Path) {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    let module = repo.join("packages/mcp/dist/owned-runtime.js");
    let script = format!("import {{ownedRuntimeFile}} from {}; const path=process.env.PENGUIN_TEST_GENERATION+'/.leases/'+process.pid+'.lease'; ownedRuntimeFile(path,'lease','creator'); console.log('LEASE_READY'); process.stdin.once('data',()=>{{ownedRuntimeFile(path,'release'); process.exit(0)}});", serde_json::to_string(&format!("file://{}", module.display())).unwrap());
    let mut child = crate::app_paths::child_command(generation.join("node")).unwrap().args(["--input-type=module", "-e", &script]).env("PENGUIN_TEST_GENERATION", generation).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let pid = child.id(); let lease = generation.join(".leases").join(format!("{pid}.lease"));
    let mut line = String::new(); BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "LEASE_READY"); assert!(lease.exists());
    let child = std::rc::Rc::new(std::cell::RefCell::new(child)); let held = child.clone();
    let observed = std::rc::Rc::new(std::cell::Cell::new(false)); let fired = observed.clone();
    let result = crate::app_paths::owned_io::with_runtime_enumeration_hook(move |relative| {
        if !relative.ends_with("/.leases") || fired.replace(true) { return; }
        let mut child = held.borrow_mut(); child.stdin.as_mut().unwrap().write_all(b"release\n").unwrap();
        assert!(child.wait().unwrap().success()); assert!(!lease.exists());
        eprintln!("OWNED_RUNTIME_RELEASE childPid={pid} realEnumerated=true creatorReleased=true reaped=true");
    }, || manager.verify_runtime(generation));
    if child.borrow_mut().try_wait().unwrap().is_none() { let _ = child.borrow_mut().kill(); child.borrow_mut().wait().unwrap(); }
    assert!(observed.get(), "production runtime verification must enumerate the live lease");
    assert!(result.is_ok(), "normal creator lease release must preserve runtime verification: {result:?}");
}

fn in_fixture(name: &str, run: impl FnOnce(&Path, &Path)) {
    const CHILD: &str = "PENGUIN_OWNED_CHILD_CASE";
    if std::env::var(CHILD).ok().as_deref() == Some(name) {
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap();
        let outside = std::env::var_os("PENGUIN_OWNED_CHILD_OUTSIDE").unwrap();
        run(Path::new(&root), Path::new(&outside));
        return;
    }
    let root = OwnedFixture::new();
    let outside = OwnedFixture::new();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("penguin_cli::owned_child_tests::{name}"),
            "--nocapture",
        ])
        .env(CHILD, name)
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .env("PENGUIN_OWNED_CHILD_OUTSIDE", outside.path())
        .env("HOME", outside.path())
        .env("ZDOTDIR", outside.path())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    eprintln!("OWNED_HELPER_CHILD started name={name} pid={pid}");
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let output = std::thread::spawn(move || { use std::io::Read; let mut bytes = Vec::new(); stdout.read_to_end(&mut bytes).unwrap(); bytes });
    let errors = std::thread::spawn(move || { use std::io::Read; let mut bytes = Vec::new(); stderr.read_to_end(&mut bytes).unwrap(); bytes });
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() { break status; }
        if started.elapsed() > std::time::Duration::from_secs(300) {
            child.kill().unwrap(); break child.wait().unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let result = std::process::Output { status, stdout: output.join().unwrap(), stderr: errors.join().unwrap() };
    eprintln!("OWNED_HELPER_CHILD reaped name={name} pid={pid} success={}", status.success());
    if status.success() { eprintln!("{}", String::from_utf8_lossy(&result.stderr)); }

    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn owned_full_startup_checkpoint_runs_wal_and_reports_busy_and_alias() {
    in_fixture("owned_full_startup_checkpoint_runs_wal_and_reports_busy_and_alias", |root, outside| {
        let writer = crate::db::open_product_db_shared().unwrap();
        writer.execute_batch("CREATE TABLE startup_checkpoint(value); INSERT INTO startup_checkpoint VALUES (1)").unwrap();
        crate::db::checkpoint_product_db_checked().unwrap();
        assert_eq!(fs::metadata(root.join("penguin.sqlite3-wal")).unwrap().len(), 0);
        let reader = crate::db::open_product_db_shared().unwrap();
        reader.execute_batch("BEGIN; SELECT * FROM startup_checkpoint").unwrap();
        writer.execute("INSERT INTO startup_checkpoint VALUES (2)", []).unwrap();
        assert!(crate::db::checkpoint_product_db_checked().unwrap_err().contains("busy"));
        reader.execute_batch("ROLLBACK").unwrap(); drop(reader);
        crate::db::checkpoint_product_db_checked().unwrap(); drop(writer);
        let canary = outside.join("protected"); fs::write(&canary, b"unchanged-checkpoint").unwrap();
        std::os::unix::fs::symlink(&canary, root.join("penguin.sqlite3-wal")).unwrap();
        assert!(crate::db::checkpoint_product_db_checked().is_err());
        assert_eq!(fs::read(&canary).unwrap(), b"unchanged-checkpoint");
    });
}

#[test]
fn owned_full_startup_entry_rejects_invalid_context_hash_alias_and_home_replacement() {
    in_fixture("owned_full_startup_entry_rejects_invalid_context_hash_alias_and_home_replacement", |root, outside| {
        use sha2::{Digest, Sha256};
        std::env::set_var("BROKER_PHASE_E_NATIVE_FULL_STARTUP", "true");
        assert!(crate::startup::full_startup_enabled().is_err());
        std::env::set_var("BROKER_PHASE_E_NATIVE_FULL_STARTUP", "1");
        assert!(crate::startup::full_startup_enabled().is_err());
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let cli = io.ensure_dir("assets/cli").unwrap();
        let mcp = io.ensure_dir("assets/mcp/dist").unwrap().parent().unwrap().to_path_buf();
        for relative in ["assets/cli/penguin.mjs", "assets/cli/node", "assets/mcp/dist/index.js"] { io.atomic_write(relative, b"synthetic-entry-asset").unwrap(); }
        io.atomic_write(".zprofile", b"export PATH=/synthetic\n").unwrap();
        io.atomic_write(".zshrc", b"# synthetic\n").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"synthetic-entry-asset"));
        io.atomic_write(".owned-startup.json", serde_json::to_string(&serde_json::json!({"version":1,"cliBundle":cli,"mcpBundle":mcp,"cliSha256":hash,"mcpSha256":hash,"nodeSha256":hash})).unwrap().as_bytes()).unwrap();
        io.atomic_write("assets/cli/penguin.mjs", b"wrong-before-first-validation").unwrap();
        assert!(crate::startup::full_startup_enabled().unwrap_err().contains("hash mismatch"));
        io.atomic_write("assets/cli/penguin.mjs", b"synthetic-entry-asset").unwrap();
        assert!(crate::startup::full_startup_enabled().unwrap());
        assert!(crate::startup::full_startup_enabled().unwrap(), "unchanged pinned assets remain usable");
        let asset = cli.join("penguin.mjs");
        let modified = fs::metadata(&asset).unwrap().modified().unwrap();
        fs::write(&asset, b"changed---entry-asset").unwrap();
        fs::File::open(&asset).unwrap().set_times(fs::FileTimes::new().set_modified(modified)).unwrap();
        assert!(crate::startup::full_startup_enabled().unwrap_err().contains("changed after validation"), "same-length in-place write with restored mtime must invalidate the cache through ctime");
        io.atomic_write("assets/cli/penguin.mjs", b"bad-hash").unwrap();
        assert!(crate::startup::full_startup_enabled().unwrap_err().contains("changed after validation"));
        io.atomic_write("assets/cli/penguin.mjs", b"synthetic-entry-asset").unwrap();
        let canary = outside.join("asset"); fs::write(&canary, b"synthetic-entry-asset").unwrap();
        io.remove_file("assets/cli/penguin.mjs").unwrap();
        std::os::unix::fs::symlink(&canary, cli.join("penguin.mjs")).unwrap();
        assert!(crate::startup::full_startup_enabled().is_err());
        assert_eq!(fs::read(&canary).unwrap(), b"synthetic-entry-asset");
        fs::remove_file(cli.join("penguin.mjs")).unwrap();
        io.atomic_write("assets/cli/penguin.mjs", b"synthetic-entry-asset").unwrap();
        fs::rename(root.join("home"), root.join("original-home")).unwrap();
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(root.join("home")).unwrap();
        assert!(crate::app_paths::owned_io::OwnedHomeIo::from_environment().is_err());
        assert!(crate::startup::full_startup_enabled().is_err());
    });
}

#[test]
fn owned_full_startup_package_watcher_observes_native_change_then_joins() {
    in_fixture("owned_full_startup_package_watcher_observes_native_change_then_joins", |_, outside| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let watcher = crate::packages::checked_package_watcher(move || { let _ = send.send(()); }).unwrap();
        io.atomic_write(".penguin/node_modules/synthetic-package.json", b"{}\n").unwrap();
        receive.recv_timeout(std::time::Duration::from_secs(5)).expect("real native package mutation must dispatch packages-changed callback");
        watcher.stop();
        io.atomic_write(".penguin/node_modules/synthetic-package.json", b"{\"second\":true}\n").unwrap();
        assert!(receive.recv_timeout(std::time::Duration::from_millis(750)).is_err());
        let target = outside.join("protected"); fs::write(&target, b"protected-package").unwrap();
        let alias = io.path(".penguin/node_modules/alias").unwrap();
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        assert!(crate::packages::checked_package_watcher(|| {}).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"protected-package");
    });
}

#[test]
fn owned_full_startup_generation_cleanup_retains_current_and_leased_code() {
    in_fixture("owned_full_startup_generation_cleanup_retains_current_and_leased_code", |_, outside| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        for i in 0..6 {
            let build = format!("fixture-{i}"); let relative = format!(".penguin/runtimes/{build}");
            let directory = io.ensure_dir(&relative).unwrap();
            io.atomic_write(&format!("{relative}/.ready"), build.as_bytes()).unwrap();
            io.atomic_write(&format!("{relative}/manifest.json"), serde_json::to_string(&serde_json::json!({"buildId":build,"ready":true})).unwrap().as_bytes()).unwrap();
            if i == 0 { io.atomic_write(&format!("{relative}/.leases/999999999.lease"), b"unknown lease conservatively retains code").unwrap(); }
            let old = std::time::SystemTime::now() - std::time::Duration::from_secs(20 * 86400 + (6-i) * 3600);
            fs::File::open(&directory).unwrap().set_times(fs::FileTimes::new().set_modified(old)).unwrap();
        }
        io.runtime_current(Some("fixture-5")).unwrap();
        io.prune_runtime_generations("fixture-5").unwrap();
        for keep in ["fixture-0", "fixture-3", "fixture-4", "fixture-5"] { assert!(io.directory_exists(&format!(".penguin/runtimes/{keep}")).unwrap()); }
        for gone in ["fixture-1", "fixture-2"] { assert!(!io.directory_exists(&format!(".penguin/runtimes/{gone}")).unwrap()); }
        let target = outside.join("protected-generation"); fs::create_dir(&target).unwrap(); fs::write(target.join("canary"), b"unchanged").unwrap();
        let alias = io.path(".penguin/runtimes/aliased-generation").unwrap(); std::os::unix::fs::symlink(&target, alias).unwrap();
        assert!(io.prune_runtime_generations("fixture-5").is_err());
        assert_eq!(fs::read(target.join("canary")).unwrap(), b"unchanged");
    });
}

#[test]
fn real_node_child_discards_inherited_options_and_writes_only_private_home() {
    in_fixture(
        "real_node_child_discards_inherited_options_and_writes_only_private_home",
        |root, outside| {
            let marker = outside.join("hook-loaded");
            let hook = outside.join("hook.cjs");
            fs::write(
                &hook,
                format!(
                    "require('node:fs').writeFileSync({},'outside');",
                    serde_json::to_string(&marker).unwrap()
                ),
            )
            .unwrap();
            std::env::set_var("NODE_OPTIONS", format!("--require={}", hook.display()));
            std::env::set_var("PENGUIN_SYNTHETIC_SECRET", "fixture-only");
            std::env::set_var("NPM_CONFIG_CACHE", outside.join("cache"));
            let node = crate::mcp::detect_node_path().unwrap();
            let output = crate::app_paths::child_command(node).unwrap().args(["-e", "const fs=require('node:fs'); fs.writeFileSync(process.env.HOME+'/node-output','owned'); console.log(JSON.stringify({home:process.env.HOME,cache:process.env.NPM_CONFIG_CACHE,options:process.env.NODE_OPTIONS,secret:process.env.PENGUIN_SYNTHETIC_SECRET}));"]).output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            let home = fs::canonicalize(root).unwrap().join("home");
            assert_eq!(value["home"], home.to_str().unwrap());
            assert_eq!(
                value["cache"],
                home.join(".penguin/child/npm-cache").to_str().unwrap()
            );
            assert!(value.get("options").is_none() && value.get("secret").is_none());
            assert_eq!(fs::read(home.join("node-output")).unwrap(), b"owned");
            assert!(!marker.exists() && !outside.join("cache").exists());
        },
    );
}

#[test]
fn npm_context_rejects_cache_alias_and_outside_working_directory() {
    in_fixture(
        "npm_context_rejects_cache_alias_and_outside_working_directory",
        |_, outside| {
            let directory = crate::packages::ensure_packages_dir("sdk".into()).unwrap();
            let alias = Path::new(&directory).join(".npm-cache");
            std::os::unix::fs::symlink(outside, alias).unwrap();
            assert!(crate::app_paths::application_child_context(Some(directory)).is_err());
            assert!(crate::app_paths::application_child_context(Some(
                outside.to_str().unwrap().into()
            ))
            .is_err());
            assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
        },
    );
}

#[test]
fn child_context_rejects_user_npmrc_alias_before_launch() {
    in_fixture(
        "child_context_rejects_user_npmrc_alias_before_launch",
        |_, outside| {
            let home = crate::app_paths::home_dir().unwrap();
            let target = outside.join("npmrc");
            fs::write(&target, "fixture-token-only").unwrap();
            std::os::unix::fs::symlink(&target, home.join(".npmrc")).unwrap();
            assert!(crate::app_paths::child_command("/bin/zsh").is_err());
            assert_eq!(fs::read(target).unwrap(), b"fixture-token-only");
        },
    );
}

#[test]
fn node_storage_context_uses_held_fixture_metadata() {
    in_fixture(
        "node_storage_context_uses_held_fixture_metadata",
        |root, _| {
            use std::os::unix::fs::MetadataExt;
            let value = serde_json::to_value(
                crate::app_paths::application_child_context(None)
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(value["env"]["PENGUIN_OWNED_MODE"], "1");
            let context: serde_json::Value = serde_json::from_str(
                value["env"]["PENGUIN_OWNED_CONTEXT"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(context["version"], 1);
            let canonical_root = fs::canonicalize(root).unwrap();
            let home = canonical_root.join("home");
            assert_eq!(context["root"], canonical_root.to_str().unwrap());
            assert_eq!(context["home"], home.to_str().unwrap());
            for (path, key) in [
                (canonical_root.as_path(), "rootIdentity"),
                (home.as_path(), "homeIdentity"),
            ] {
                let metadata = fs::symlink_metadata(path).unwrap();
                assert_eq!(context[key]["dev"], metadata.dev().to_string());
                assert_eq!(context[key]["ino"], metadata.ino().to_string());
                assert_eq!(context[key]["uid"], metadata.uid().to_string());
            }
        },
    );
}

#[test]
fn actual_context_environment_matches_fixture_shell_scope() {
    in_fixture(
        "actual_context_environment_matches_fixture_shell_scope",
        |_, _| {
            let value = serde_json::to_value(
                crate::app_paths::application_child_context(None)
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            let environment = value["env"].as_object().unwrap();
            let capability: serde_json::Value = serde_json::from_str(include_str!(
                "../fixture-capabilities/owned-child-shell.json"
            ))
            .unwrap();
            for permission in capability["permissions"].as_array().unwrap() {
                for command in permission["allow"].as_array().unwrap() {
                    let arguments = command["args"].as_array().unwrap();
                    assert_eq!(arguments[0], "-i");
                    for (i, (key, content)) in environment.iter().enumerate() {
                        let expression = arguments[i + 1]["validator"].as_str().unwrap();
                        assert!(
                            regex::Regex::new(expression)
                                .unwrap()
                                .is_match(&format!("{key}={}", content.as_str().unwrap())),
                            "scope rejected {key}"
                        );
                    }
                    assert!(
                        arguments[environment.len() + 1].is_string(),
                        "environment scope has extra/missing entries"
                    );
                }
            }
        },
    );
}

#[test]
fn node_probe_does_not_load_outside_login_profiles() {
    const CHILD: &str = "PENGUIN_OWNED_CHILD_PROBE_TEST";
    if std::env::var_os(CHILD).is_some() {
        let marker = std::env::var_os("PENGUIN_OWNED_CHILD_PROBE_MARKER").unwrap();
        assert!(
            crate::mcp::detect_node_path().is_some(),
            "owned system Node probe failed"
        );
        assert!(
            !Path::new(&marker).exists(),
            "probe executed the outside fake login profile"
        );
        return;
    }
    let root = OwnedFixture::new();
    let outside = OwnedFixture::new();
    let marker = outside.path().join("profile-loaded");
    fs::write(
        outside.path().join(".zshenv"),
        format!("/usr/bin/touch '{}'\n", marker.display()),
    )
    .unwrap();
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "penguin_cli::owned_child_tests::node_probe_does_not_load_outside_login_profiles",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .env("HOME", outside.path())
        .env("ZDOTDIR", outside.path())
        .env("PENGUIN_OWNED_CHILD_PROBE_MARKER", &marker)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[cfg(target_os = "macos")]
#[test]
fn owned_child_has_an_actual_utf8_locale() {
    in_fixture("owned_child_has_an_actual_utf8_locale", |_, _| {
        let output = crate::app_paths::child_command("/usr/bin/locale")
            .unwrap()
            .arg("charmap")
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "UTF-8");
    });
}

#[cfg(target_os = "macos")]
#[test]
fn caffeinate_ignores_inherited_executables_and_rejects_invalid_owned_home() {
    in_fixture(
        "caffeinate_ignores_inherited_executables_and_rejects_invalid_owned_home",
        |root, outside| {
            use crate::runtime::controller::{MacosCaffeinateController, SleepController};
            use std::os::unix::fs::PermissionsExt;
            crate::app_paths::home_dir().unwrap();
            let bin = outside.join("bin");
            fs::create_dir(&bin).unwrap();
            let marker = outside.join("inherited-caffeinate-loaded");
            let fake = bin.join("caffeinate");
            fs::write(
                &fake,
                format!(
                    "#!/bin/sh\n/usr/bin/touch '{}'\nexec /bin/sleep 10\n",
                    marker.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
            std::env::set_var("PATH", format!("{}:/usr/bin:/bin", bin.display()));
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                let controller = MacosCaffeinateController::new();
                controller.engage().await.unwrap();
                assert!(controller.is_active().await);
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                controller.release().await.unwrap();
                assert!(!controller.is_active().await);
                assert!(
                    !marker.exists(),
                    "inherited PATH launched an outside executable"
                );
                fs::rename(root.join("home"), root.join("saved-home")).unwrap();
                std::os::unix::fs::symlink(outside, root.join("home")).unwrap();
                let invalid = controller.engage().await;
                if invalid.is_ok() {
                    controller.release().await.unwrap();
                }
                assert!(
                    invalid.is_err(),
                    "invalid owned home must reject before launch"
                );
                assert!(!controller.is_active().await);
            });
        },
    );
}

#[test]
fn owned_startup_launcher_rejects_leaf_alias_without_removing_it() {
    in_fixture("owned_startup_launcher_rejects_leaf_alias_without_removing_it", |_, outside| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let bin = io.ensure_dir(".local/bin").unwrap();
        let protected = outside.join("protected-launcher");
        fs::write(&protected, "synthetic protected bytes").unwrap();
        let alias = bin.join("penguin");
        std::os::unix::fs::symlink(&protected, &alias).unwrap();
        assert!(super::write_launcher_script(&alias, "#!/bin/sh\nexit 0\n").is_err());
        assert!(fs::symlink_metadata(&alias).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&protected).unwrap(), b"synthetic protected bytes");
    });
}
#[test]
fn owned_startup_path_uses_only_checked_synthetic_profiles() {
    in_fixture("owned_startup_path_uses_only_checked_synthetic_profiles", |_, outside| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        io.atomic_write(".zprofile", b"export PATH=/synthetic-owned-profile:/usr/bin:/bin\n").unwrap();
        io.atomic_write(".zshrc", b"export PATH=/synthetic-owned-interactive:$PATH\n").unwrap();
        fs::write(outside.join(".zshrc"), "export PATH=/unowned-profile\n").unwrap();
        assert_eq!(crate::capture_user_path().as_deref(), Some("/synthetic-owned-interactive:/synthetic-owned-profile:/usr/bin:/bin"));
        io.remove_file(".zshrc").unwrap();
        assert!(crate::capture_user_path().is_none());
    });
}

#[test]
fn owned_full_startup_config_copy_boundaries_preserve_canaries() {
    in_fixture("owned_full_startup_config_copy_boundaries_preserve_canaries", |_, outside| {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        use std::io::Write;
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let home = crate::app_paths::home_dir().unwrap();
        let protected = outside.join("protected");
        let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&protected).unwrap();
        file.write_all(b"protected-config").unwrap(); drop(file);
        let identity = fs::symlink_metadata(&protected).unwrap();
        let tools = vec!["penguin_guide".to_string(), "mcp_health".to_string()];
        for relative in [".claude.json", "Library/Application Support/Claude/claude_desktop_config.json", ".codex/config.toml"] {
            let path = home.join(relative);
            let merge = || {
                if relative.ends_with("toml") { crate::mcp::write_codex_mcp_config_at(&path, Path::new("/synthetic/node"), Path::new("/synthetic/mcp"), &tools) }
                else { crate::mcp::write_claude_desktop_mcp_config_at(&path, Path::new("/synthetic/node"), Path::new("/synthetic/mcp")) }
            };
            // Refused by the guard under test, not by the required-tool check that runs first.
            let refused = |case: &str| { let error = merge().err().unwrap_or_else(|| panic!("{relative}: {case} accepted")); assert!(!error.contains("missing required Penguin tools"), "{relative}: {case}: {error}"); };
            io.atomic_write(relative, b"{ broken config").unwrap();
            refused("broken config"); assert_eq!(io.read(relative).unwrap().unwrap(), b"{ broken config");
            io.remove_file(relative).unwrap();
            std::os::unix::fs::symlink(&protected, &path).unwrap(); refused("symlink"); fs::remove_file(&path).unwrap();
            fs::hard_link(&protected, &path).unwrap(); refused("hard link"); fs::remove_file(&path).unwrap();
        }
        let source = io.ensure_dir("assets/copy-source").unwrap();
        io.atomic_write_mode("assets/copy-source/node", b"synthetic-executable", 0o700).unwrap();
        fs::hard_link(source.join("node"), source.join("readonly-alias")).unwrap();
        io.copy_bundle(&source, ".penguin/copy-positive", false).unwrap();
        for relative in [".penguin/copy-positive/node", ".penguin/copy-positive/readonly-alias"] {
            let meta = fs::symlink_metadata(home.join(relative)).unwrap(); assert_eq!(meta.nlink(), 1); assert_eq!(meta.mode() & 0o777, 0o700);
        }
        std::os::unix::fs::symlink(&protected, source.join("external")).unwrap();
        assert!(io.copy_bundle(&source, ".penguin/copy-negative", false).is_err());
        fs::remove_file(source.join("external")).unwrap();
        io.ensure_dir(".penguin/copy-destination").unwrap();
        std::os::unix::fs::symlink(&protected, home.join(".penguin/copy-destination/node")).unwrap();
        assert!(io.copy_bundle(&source, ".penguin/copy-destination", false).is_err());
        assert_eq!(fs::read(&protected).unwrap(), b"protected-config");
        let after = fs::symlink_metadata(&protected).unwrap();
        assert_eq!((identity.dev(),identity.ino(),identity.mode(),identity.len(),identity.mtime(),identity.mtime_nsec()), (after.dev(),after.ino(),after.mode(),after.len(),after.mtime(),after.mtime_nsec()));
    });
}

#[test]
fn owned_full_startup_login_interactive_profiles_keep_source_semantics() {
    in_fixture("owned_full_startup_login_interactive_profiles_keep_source_semantics", |_, outside| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        io.atomic_write(".zshenv", b"export PATH=/synthetic/env:/usr/bin:/bin\n").unwrap();
        io.atomic_write(".zprofile", b"[[ -o login ]] || return 23\nexport PATH=/synthetic/login:$PATH\nreturn 0\nexport PATH=/bad/profile-tail\n").unwrap();
        io.atomic_write(".zshrc", b"[[ -o interactive ]] || return 24\nexport PATH=/synthetic/interactive:$PATH\nreturn 0\nexport PATH=/bad/rc-tail\n").unwrap();
        io.atomic_write(".zlogin", b"export PATH=/synthetic/last:$PATH\n").unwrap();
        io.atomic_write(".zlogout", br#"printf logout > "$HOME/logout-observed""#).unwrap();
        fs::write(outside.join(".zshenv"), br#"printf touched > "$HOME/outside-sentinel""#).unwrap();
        let value = crate::capture_user_path();
        assert!(!outside.join("outside-sentinel").exists());
        assert_eq!(value.as_deref(), Some("/synthetic/last:/synthetic/interactive:/synthetic/login:/synthetic/env:/usr/bin:/bin"));
        assert_eq!(io.read_text("logout-observed").unwrap().as_deref(), Some("logout"));
        io.remove_file(".zshrc").unwrap();
        assert!(crate::capture_user_path().is_none());
        std::os::unix::fs::symlink(outside.join(".zshenv"), io.path(".zshrc").unwrap()).unwrap();
        assert!(crate::capture_user_path().is_none());
        assert!(!outside.join("outside-sentinel").exists());
        fs::remove_file(io.path(".zshrc").unwrap()).unwrap();
        io.atomic_write(".zshrc", b"export PATH=/private-only\n").unwrap();
        for profile in [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"] {
            let bytes = io.read(profile).unwrap().unwrap();
            io.remove_file(profile).unwrap();
            let path = io.path(profile).unwrap();
            std::os::unix::fs::symlink(outside.join(".zshenv"), &path).unwrap();
            assert!(crate::capture_user_path().is_none(), "aliased startup file: {profile}");
            fs::remove_file(&path).unwrap(); io.atomic_write(profile, &bytes).unwrap();
            let compiled = format!("{profile}.zwc");
            io.atomic_write(&compiled, b"untrusted compiled profile").unwrap();
            assert!(crate::capture_user_path().is_none(), "compiled startup bypass: {profile}");
            io.remove_file(&compiled).unwrap();
            std::os::unix::fs::symlink(outside.join(".zshenv"), io.path(&compiled).unwrap()).unwrap();
            assert!(crate::capture_user_path().is_none(), "aliased compiled startup file: {profile}");
            fs::remove_file(io.path(&compiled).unwrap()).unwrap();
        }
        assert!(!outside.join("outside-sentinel").exists());
    });
}

#[test]
fn owned_full_startup_executable_mode_rejects_external_hardlink() {
    in_fixture("owned_full_startup_executable_mode_rejects_external_hardlink", |_, outside| {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let bin = io.ensure_dir(".local/bin").unwrap();
        let canary = outside.join("chmod-canary");
        fs::write(&canary, b"synthetic executable canary").unwrap();
        fs::set_permissions(&canary, fs::Permissions::from_mode(0o600)).unwrap();
        let alias = bin.join("penguin"); fs::hard_link(&canary, &alias).unwrap();
        let metadata = |path: &Path| { let m = fs::symlink_metadata(path).unwrap(); (m.dev(), m.ino(), m.nlink(), m.mode(), m.len(), m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec()) };
        let before = metadata(&canary);
        assert!(super::ensure_executable(&alias).is_err(), "actual production mode caller must propagate the hardlink rejection");
        assert_eq!(metadata(&canary), before); assert_eq!(metadata(&alias), before);
        assert_eq!(fs::read(&canary).unwrap(), b"synthetic executable canary");
        fs::remove_file(alias).unwrap();
        io.atomic_write(".local/bin/regular", b"private executable").unwrap();
        let regular = bin.join("regular"); let before = metadata(&regular);
        assert_eq!(before.3 & 0o777, 0o600);
        super::ensure_executable(&regular).unwrap();
        let after = metadata(&regular); assert_eq!((after.0, after.1, after.2), (before.0, before.1, 1)); assert_eq!(after.3 & 0o777, 0o700);
        eprintln!("OWNED_EXECUTABLE_MODE hardlinkRejected=true canaryUnchanged=true regularMode=700");
    });
}

// A scheduling seam only: the real acquisition/liveness/mutation decisions
// still run unchanged. Each participating process is retained by its creator.
pub(super) fn lease_stale_barrier() {
    use std::io::Write;
    if std::env::var_os("PENGUIN_LEASE_TEST_ROLE").is_none() { return; }
    println!("\nOWNED_LEASE_TEST STALE"); std::io::stdout().flush().unwrap();
    let mut line = String::new(); std::io::stdin().read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "CONTINUE");
}


fn process_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 { return false; }
    (unsafe { libc::kill(pid as i32, 0) == 0 }) || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

fn terminate_gracefully(mut child: std::process::Child) {
    if matches!(child.try_wait(), Ok(Some(_))) { return; }
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM); }
    for _ in 0..40 {
        if let Ok(Some(_)) = child.try_wait() { return; }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}
