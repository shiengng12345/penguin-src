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
fn owned_full_startup_installs_real_runtime_and_clients_then_reaps_worker() {
    in_fixture("owned_full_startup_installs_real_runtime_and_clients_then_reaps_worker", |_, _| {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let home = crate::app_paths::home_dir().unwrap();
        let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()).unwrap();
        let cli = repo.join("packages/knowledge-cli/bundle");
        let mcp = repo.join("packages/mcp/bundle");
        let hash = |path: &Path| {
            let mut file = fs::File::open(path).unwrap();
            let mut hash = Sha256::new(); let mut buffer = [0u8; 65536];
            loop { let n = file.read(&mut buffer).unwrap(); if n == 0 { break; } hash.update(&buffer[..n]); }
            format!("{:x}", hash.finalize())
        };
        let watched = io.ensure_dir("repos/watched").unwrap();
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
        let manager = super::KnowledgeRuntimeManager::new(home.join(".penguin/runtimes"));
        let manifest = super::runtime_manifest_for_version("owned-integration".into(), &cli, &mcp);
        let installed = manager.install_bundled_knowledge_runtime_from_bundles(&cli, &mcp, manifest.clone()).unwrap();
        assert!(installed.ready);
        let generation = manager.active_knowledge_runtime_dir().unwrap();
        verify_runtime_during_real_creator_release(&manager, &generation, &repo);
        let before = fs::read(generation.join("manifest.json")).unwrap();
        manager.install_bundled_knowledge_runtime_from_bundles(&cli, &mcp, manifest).unwrap();
        assert_eq!(before, fs::read(generation.join("manifest.json")).unwrap());
        let launcher = super::install_runtime_cli_launcher(&home).unwrap();
        assert_eq!(launcher, super::install_runtime_cli_launcher(&home).unwrap());
        let output = crate::app_paths::child_command(&launcher).unwrap().arg("capabilities").arg("--json").output().unwrap();
        assert!(output.status.success(), "installed CLI: {}", String::from_utf8_lossy(&output.stderr));
        let capabilities: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(capabilities["capabilityHash"], super::EXPECTED_CAPABILITY_HASH);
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
            super::terminate_gracefully(mcp_child);
            reader.join().unwrap();
            let frames = responses.expect("installed MCP initialize, health, and tools/list must all complete");
            for id in 0..=2 { let response = frames.iter().find(|v| v["id"] == id).unwrap(); assert!(response.get("result").is_some() && response["result"]["isError"] != true, "{response}"); }
            assert!(!frames.iter().find(|v| v["id"] == 2).unwrap()["result"]["tools"].as_array().unwrap().is_empty());
            assert!(leased, "actual execve target must own its generation lease");
            assert!(!lease.exists(), "SIGTERM and exit must release the target process lease once");
            assert!(!super::process_is_alive(mcp_pid));
            eprintln!("OWNED_FULL_STARTUP_HELPERS installedMcpPid={mcp_pid} reaped=true leaseCreated=true leaseReleased=true");
        }
        let failed_child = crate::app_paths::child_command(generation.join("node")).unwrap()
            .arg(home.join(".penguin/bin/penguin-mcp-launcher.mjs"))
            .env("PENGUIN_KNOWLEDGE_OWNED_CONTEXT", "invalid-context")
            .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
        let failed_pid = failed_child.id(); let failed = failed_child.wait_with_output().unwrap();
        assert!(!failed.status.success(), "invalid installed launcher context must fail before exec");
        assert!(!super::process_is_alive(failed_pid));
        assert!(io.files(&format!(".penguin/runtimes/{}/.leases", installed.build_id)).unwrap().is_empty());
        eprintln!("OWNED_FULL_STARTUP_HELPERS failedMcpPid={failed_pid} reaped=true noLease=true");
        let preview = crate::app_paths::child_command(&launcher).unwrap().arg("init").arg(&watched).args(["--dry-run", "--json"]).output().unwrap();
        assert!(preview.status.success(), "installed CLI dry run: {}", String::from_utf8_lossy(&preview.stderr));
        let preview: serde_json::Value = serde_json::from_slice(&preview.stdout).unwrap();
        let confirmation = format!("--confirm={}", preview["operationToken"].as_str().unwrap());
        let initialized = crate::app_paths::child_command(&launcher).unwrap().arg("init").arg(&watched).arg("--json").arg(&confirmation).output().unwrap();
        assert!(initialized.status.success(), "installed CLI init: {}", String::from_utf8_lossy(&initialized.stderr));
        let initial_db = rusqlite::Connection::open(home.join(".penguin/knowledge/knowledge.db")).unwrap();
        let initial_events: i64 = initial_db.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0)).unwrap(); drop(initial_db);
        let core = repo.join("packages/knowledge-core/dist/index.js");
        let seed = format!(r#"import {{ Ledger }} from {}; const p={{dbPath:process.env.HOME+'/.penguin/knowledge/knowledge.db',ledgerPath:process.env.HOME+'/.penguin/knowledge/ledger.jsonl'}}; const event=Ledger.open(p.ledgerPath).ledger.append({{type:'node_alias_added',origin:'system',method:'EXTRACTED',actor:{{type:'system',id:'synthetic'}},target:{{node_id:'collector-node'}},payload:{{alias_key:'collector:startup',alias_type:'qualified_name',reason:'test'}}}}); process.stdout.write(JSON.stringify({{expectedLedgerSeq:event.seq}})+'\n');"#, serde_json::to_string(&format!("file://{}",core.display())).unwrap());
        let seed = crate::app_paths::child_command(generation.join("node")).unwrap().args(["--input-type=module", "-e", &seed]).output().unwrap();
        assert!(seed.status.success(), "seed: {}", String::from_utf8_lossy(&seed.stderr));
        #[cfg(feature="phase-e-native-harness")]
        let independently_seeded:serde_json::Value=serde_json::from_slice(&seed.stdout).unwrap();
        let worker = super::ResidentQueryWorker::spawn_invocation(super::CliInvocation { node: generation.join("node"), cli: generation.join("penguin.mjs"), wasm_dir: Some(generation.join("wasm")), self_contained:true }).unwrap();
        let pid = worker.child.lock().unwrap().id();
        assert!(!worker.is_dead());
        #[cfg(feature="phase-e-native-harness")]
        {
            let mut original=serde_json::json!({});
            let measured=worker.measurement_request("phase-e-warmup-real-retained-child",&std::sync::atomic::AtomicBool::new(false),&mut original);
            eprintln!("OWNED_RESIDENT_REQUEST_OUTCOME result={measured:?} original={original}");measured.unwrap();
            use base64::Engine;
            let decode=|value:&serde_json::Value|base64::engine::general_purpose::STANDARD.decode(value.as_str().unwrap()).unwrap();
            let request=decode(&original["requestBytesBase64"]);let response=decode(&original["responseBytesBase64"]);
            let request_frame:serde_json::Value=serde_json::from_slice(&request).unwrap();let response_frame:serde_json::Value=serde_json::from_slice(&response).unwrap();
            assert_eq!(request_frame["input"]["args"],serde_json::json!(["status","--json"]));
            assert_eq!(response_frame["id"],request_frame["id"]);assert_eq!(response_frame["ok"],true);assert!(response_frame.get("result").is_some());
            assert_eq!(original["originalStdoutLines"][0]["bytesBase64"],original["responseBytesBase64"]);
            assert_eq!(original["writeOutcome"],"flushed");assert_eq!(original["readOutcome"],"matched");assert_eq!(original["outputTruncated"],false);
            assert_eq!(worker.child.lock().unwrap().id(),pid,"probe cannot replace retained original child");
            assert!(worker.measurement_capture.lock().unwrap().is_none());assert!(worker.pending.lock().unwrap().is_empty());
            eprintln!("OWNED_RESIDENT_ORIGINAL {}",original);
            // Keep a fresh actually read unsupported-stats response, including
            // its original JSONL bytes, rather than recreating the prior error.
            let failed_id="phase-e-warmup-observed-stats-error";
            *worker.measurement_capture.lock().unwrap()=Some(super::phase_e_warmup::Capture{id:failed_id.into(),..Default::default()});
            let failed=worker.request("knowledge.cli",serde_json::json!({"args":["stats","--json"]}),Some(failed_id.into()));
            let failed_raw=worker.measurement_capture.lock().unwrap().take().unwrap();
            assert!(failed.as_ref().err().unwrap().contains("CAPABILITY_NOT_IMPLEMENTED"));assert_eq!(failed_raw.lines.len(),1);assert!(failed_raw.error.is_some());
            eprintln!("OWNED_RESIDENT_ACTUAL_STATS_FAILURE result={failed:?} originalLines={}",serde_json::json!(failed_raw.lines));
            // Exercise the original native controller and guarded report sink
            // with the same retained real worker. Startup labels below are
            // explicitly synthetic scheduling evidence, not normal-App proof.
            use std::os::unix::fs::{MetadataExt,PermissionsExt};
            use std::io::Write;
            let reference=|path:&Path|{let m=fs::metadata(path).unwrap();serde_json::json!({"path":path,"sha256":hash(path),"bytes":m.len(),"identity":{"dev":m.dev().to_string(),"ino":m.ino().to_string(),"uid":m.uid().to_string(),"mode":m.mode(),"nlink":m.nlink(),"bytes":m.len().to_string(),"mtimeNs":(m.mtime() as i128*1000000000+m.mtime_nsec() as i128).to_string(),"ctimeNs":(m.ctime() as i128*1000000000+m.ctime_nsec() as i128).to_string()}})};
            let report_path=std::env::temp_dir().join(format!("resident-native-original-{}.jsonl",std::process::id()));
            fs::write(&report_path,b"").unwrap();fs::set_permissions(&report_path,fs::Permissions::from_mode(0o600)).unwrap();
            std::env::set_var("BROKER_PHASE_E_NATIVE_REPORT_FILE",&report_path);std::env::set_var("BROKER_PHASE_E_NATIVE_REPORT_NONCE","resident-native-original");
            io.atomic_write(".owned-warmup-request.json",b"").unwrap();
            let context:serde_json::Value=serde_json::from_str(&io.node_storage_context().unwrap()).unwrap();
            let config=serde_json::json!({"schemaVersion":"phase-e-resident-control-v1","fixtureRoot":context["root"],"fixtureNonce":"real-worker-owned-fixture","reportNonce":"resident-native-original","storageContext":context,"creator":{"pid":std::process::id(),"uid":unsafe{libc::geteuid()}},"requestFile":reference(&home.join(".owned-warmup-request.json")),"reportFile":reference(&report_path),"executable":reference(&std::env::current_exe().unwrap()),"expectedLedgerSeq":independently_seeded["expectedLedgerSeq"],"sourceAssets":[reference(&cli.join("penguin.mjs")),reference(&cli.join("node")),reference(&mcp.join("dist/index.js"))],"sourceModelManifest":null});
            io.atomic_write(".owned-warmup-control.json",serde_json::to_vec(&config).unwrap().as_slice()).unwrap();std::env::set_var("BROKER_PHASE_E_NATIVE_WARMUP_CONTROL_FILE",home.join(".owned-warmup-control.json"));
            let native_root=super::watch_identity(std::process::id()).unwrap();let at=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
            let trigger=serde_json::json!({"schemaVersion":"phase-e-resident-trigger-v1","id":"phase-e-warmup-actual-controller","fixtureNonce":"real-worker-owned-fixture","reportNonce":"resident-native-original","rootIdentity":{"pid":native_root.pid,"uid":native_root.uid,"startSeconds":native_root.start_seconds,"startMicroseconds":native_root.start_micros,"executablePath":native_root.executable},"completedObservedAtMs":at,"completedObservedAtMonotonicNs":"1","requestedAtMs":at,"requestedAtMonotonicNs":"2"});
            // Real controller rejection paths retain native-produced failures.
            // Each restart here is test-only; QueryRuntimeState owns one
            // controller for the entire normal-App measurement lifetime.
            for attack in ["startup-incomplete","wrong-nonce","wrong-root","wrong-order","wrong-monotonic","missing-field"] {
                let mut invalid=trigger.clone();
                match attack {
                    "wrong-nonce"=>invalid["fixtureNonce"]=serde_json::json!("wrong"),
                    "wrong-root"=>invalid["rootIdentity"]["pid"]=serde_json::json!(std::process::id()+1),
                    "wrong-order"=>invalid["completedObservedAtMs"]=serde_json::json!(at+1000),
                    "wrong-monotonic"=>invalid["requestedAtMonotonicNs"]=serde_json::json!("0"),
                    "missing-field"=>{invalid.as_object_mut().unwrap().remove("id");},
                    _=>{}
                }
                let rejected=super::phase_e_warmup::start(worker.clone()).unwrap().unwrap();
                let mut request=fs::OpenOptions::new().write(true).open(home.join(".owned-warmup-request.json")).unwrap();request.write_all(format!("{}\n",invalid).as_bytes()).unwrap();request.sync_all().unwrap();drop(request);
                let deadline=std::time::Instant::now()+std::time::Duration::from_secs(2);
                let failure=loop{let raw=fs::read(&report_path).unwrap();if raw.ends_with(b"\n"){break serde_json::from_slice::<serde_json::Value>(&raw).unwrap();}assert!(std::time::Instant::now()<deadline,"native controller rejection must settle");std::thread::sleep(std::time::Duration::from_millis(10));};
                drop(rejected);assert_eq!(failure["status"],"blocked");assert!(failure.get("requestBytesBase64").is_none());assert!(worker.pending.lock().unwrap().is_empty());assert_eq!(worker.child.lock().unwrap().id(),pid);eprintln!("OWNED_RESIDENT_NATIVE_REJECT attack={attack} original={failure}");
                fs::write(home.join(".owned-warmup-request.json"),b"").unwrap();fs::write(&report_path,b"").unwrap();
                if attack=="startup-incomplete" {for name in ["migrate_legacy_pengvi_dir","capture_user_path","checkpoint_product_db","start_package_watcher","sync_knowledge_runtime_on_startup","prewarm","install_cli_command","sync_stable_mcp_server_on_startup","restore_watch_autostart"]{crate::startup::task(name,||Ok(())).unwrap();}}
            }
            let controller=super::phase_e_warmup::start(worker.clone()).unwrap().unwrap();
            // Update the held original leaf, never atomic-replace the mailbox.
            let mut request=fs::OpenOptions::new().write(true).open(home.join(".owned-warmup-request.json")).unwrap();request.write_all(format!("{}\n",trigger).as_bytes()).unwrap();request.sync_all().unwrap();drop(request);
            let deadline=std::time::Instant::now()+std::time::Duration::from_secs(15);let native=loop{let raw=fs::read(&report_path).unwrap();if raw.ends_with(b"\n"){break serde_json::from_slice::<serde_json::Value>(&raw).unwrap();}assert!(std::time::Instant::now()<deadline,"original native producer did not complete");std::thread::sleep(std::time::Duration::from_millis(10));};
            assert_eq!(native["status"],"pass","{native}");assert_eq!(native["workerIdentity"]["pid"],pid);assert_eq!(native["requestId"],trigger["id"]);assert_eq!(native["originalStdoutLines"][0]["bytesBase64"],native["responseBytesBase64"]);assert_eq!(native["controllerOutcome"],"completed");
            eprintln!("OWNED_RESIDENT_NATIVE_SINK_BYTES {}",base64::engine::general_purpose::STANDARD.encode(fs::read(&report_path).unwrap()));
            drop(controller);assert_eq!(worker.child.lock().unwrap().id(),pid);assert!(worker.measurement_capture.lock().unwrap().is_none());assert!(worker.pending.lock().unwrap().is_empty());
            let module=generation.join("node_modules/better-sqlite3/build/Release/better_sqlite3.node");let readback=serde_json::json!({"schemaVersion":"phase-e-resident-readback-input-v1","fixtureRoot":context["root"],"fixtureNonce":"real-worker-owned-fixture","reportNonce":"resident-native-original","rootIdentity":context["rootIdentity"],"homeIdentity":context["homeIdentity"],"rootPid":std::process::id(),"expectedLedgerSeq":independently_seeded["expectedLedgerSeq"],"databasePath":home.join(".penguin/knowledge/knowledge.db"),"nativeModule":reference(&module)});
            io.atomic_write(".owned-readback.json",serde_json::to_vec(&readback).unwrap().as_slice()).unwrap();
            let result=crate::app_paths::child_command(generation.join("node")).unwrap().arg(repo.join("scripts/broker-phase-e-resident-readback.mjs")).arg(home.join(".owned-readback.json")).output().unwrap();
            assert!(result.status.success(),"actual bundled readonly readback: {}",String::from_utf8_lossy(&result.stderr));let result:serde_json::Value=serde_json::from_slice(&result.stdout).unwrap();assert_eq!(result["expectedLedgerSeq"],independently_seeded["expectedLedgerSeq"]);assert_eq!(result["connectionsClosed"],true);assert_eq!(result["alias"]["alias_key"],"collector:startup");
            eprintln!("OWNED_RESIDENT_NATIVE_ORIGINAL {}",native);eprintln!("OWNED_RESIDENT_READONLY_ORIGINAL {}",result);
            // Independently seeded seq remains fixed. A higher claim cannot
            // make the readonly observer replay or fabricate a passing alias.
            let mut gap=readback.clone();gap["expectedLedgerSeq"]=serde_json::json!(independently_seeded["expectedLedgerSeq"].as_u64().unwrap()+1000);
            io.atomic_write(".owned-readback.json",serde_json::to_vec(&gap).unwrap().as_slice()).unwrap();
            let rejected=crate::app_paths::child_command(generation.join("node")).unwrap().arg(repo.join("scripts/broker-phase-e-resident-readback.mjs")).arg(home.join(".owned-readback.json")).output().unwrap();assert!(!rejected.status.success());assert!(String::from_utf8_lossy(&rejected.stderr).contains("replay sequence"));eprintln!("OWNED_RESIDENT_READONLY_GAP exit={:?} stdout={} stderr={}",rejected.status.code(),String::from_utf8_lossy(&rejected.stdout),String::from_utf8_lossy(&rejected.stderr));
            // Actual waiting controller cancellation joins before returning,
            // keeping the same retained child alive until its owner drops it.
            fs::write(home.join(".owned-warmup-request.json"),b"").unwrap();fs::write(&report_path,b"").unwrap();
            let waiting=super::phase_e_warmup::start(worker.clone()).unwrap().unwrap();let stopped=std::time::Instant::now();drop(waiting);assert!(stopped.elapsed()<std::time::Duration::from_secs(1));let cancelled:serde_json::Value=serde_json::from_slice(&fs::read(&report_path).unwrap()).unwrap();assert_eq!(cancelled["status"],"blocked");assert_eq!(cancelled["controllerOutcome"],"cancelled");assert!(!worker.is_dead());eprintln!("OWNED_RESIDENT_CONTROLLER_CANCELLED {}",cancelled);
            fs::remove_file(&report_path).unwrap();std::env::remove_var("BROKER_PHASE_E_NATIVE_WARMUP_CONTROL_FILE");
        }
        let db = rusqlite::Connection::open(home.join(".penguin/knowledge/knowledge.db")).unwrap();
        assert_eq!(db.query_row("SELECT COUNT(*) FROM events", [], |r| r.get::<_,i64>(0)).unwrap(), initial_events + 1);
        drop(db); drop(worker);
        assert!(!super::process_is_alive(pid));
        let autostart = serde_json::json!({"first":watched,"duplicate":watched,"missing":home.join("repos/missing")});
        io.atomic_write(".penguin/watch-autostart.json", serde_json::to_string(&autostart).unwrap().as_bytes()).unwrap();
        let registry = super::WatchRegistry::default();
        let (events, received) = std::sync::mpsc::channel();
        super::restore_watch_entries(&registry, |repo_id, root| {
            let events = events.clone();
            super::start_watch_invocation(Ok(super::CliInvocation { node:generation.join("node"),cli:generation.join("penguin.mjs"),wasm_dir:Some(generation.join("wasm")),self_contained:true }), &registry, repo_id, root, move |event| { let _ = events.send(event); })
        }).unwrap();
        assert_eq!(registry.children.lock().unwrap().len(), 1, "canonical root lease dedupes persisted aliases");
        assert!(!super::read_watch_autostart_checked().unwrap().contains_key("missing"));
        assert_eq!(received.recv_timeout(std::time::Duration::from_secs(10)).unwrap()["phase"], "watch-started");
        io.atomic_write("repos/watched/index.ts", b"export function changedStartupSymbol() { return 2; }\n").unwrap();
        let report = received.recv_timeout(std::time::Duration::from_secs(20)).expect("changed file must finish a real incremental index");
        assert_eq!(report["phase"], "watch-run");
        assert_eq!(report["report"]["errors"], 0);
        let check = rusqlite::Connection::open(home.join(".penguin/knowledge/knowledge.db")).unwrap();
        assert!(check.query_row("SELECT COUNT(*) FROM nodes WHERE title='changedStartupSymbol'", [], |r| r.get::<_,i64>(0)).unwrap() > 0); drop(check);
        let watch_pid = registry.children.lock().unwrap().values().next().unwrap().child.id();
        registry.stop_all();
        assert!(!super::process_is_alive(watch_pid));
        assert_eq!(io.files(".penguin/watch-locks").unwrap().len(), 0);
        eprintln!("OWNED_FULL_STARTUP_HELPERS watchPid={watch_pid} watchReaped=true nativeIncremental=true");
        eprintln!("OWNED_FULL_STARTUP_HELPERS runtime={} workerPid={} workerReaped=true clients=3", installed.build_id, pid);
    });
}

fn verify_runtime_during_real_creator_release(manager: &super::KnowledgeRuntimeManager, generation: &Path, repo: &Path) {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    let module = repo.join("packages/knowledge-core/dist/owned-runtime-files.js");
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
    }, || manager.verify_knowledge_runtime(generation));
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
            &format!("knowledge::owned_child_tests::{name}"),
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
fn owned_full_startup_persisted_pid_never_authorizes_signalling_unowned_child() {
    in_fixture("owned_full_startup_persisted_pid_never_authorizes_signalling_unowned_child", |_, _| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let root = io.ensure_dir("repos/lease-negative").unwrap();
        io.atomic_write(".penguin/owned-repositories.json", b"[\"repos/lease-negative\"]").unwrap();
        let lease_path = super::watch_lease_path(&super::watch_lease_dir().unwrap(), &root).unwrap();
        let mut child = crate::app_paths::child_command("/bin/sleep").unwrap().arg("30").spawn().unwrap();
        let pid = child.id();
        let result = (|| {
            let registry = super::WatchRegistry::default();
            let mut lease = super::WatchLease { lease_token:None, repo_id:"unowned-negative".into(), root_path:root, child_pid:pid, owner_pid:std::process::id(), child_identity:None, owner_identity:None };
            io.atomic_write(&io.relative(&lease_path).unwrap(), &serde_json::to_vec(&lease).unwrap()).unwrap();
            registry.stop("unowned-negative");
            assert!(child.try_wait().unwrap().is_none(), "legacy PID-only record must not signal a live child");
            let mut wrong = super::watch_identity(pid).unwrap(); wrong.start_seconds += 1;
            lease.child_identity = Some(wrong);
            io.atomic_write(&io.relative(&lease_path).unwrap(), &serde_json::to_vec(&lease).unwrap()).unwrap();
            registry.stop("unowned-negative");
            assert!(child.try_wait().unwrap().is_none(), "wrong start identity must never authorize a signal");
        });
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(result));
        child.kill().unwrap(); child.wait().unwrap();
        assert!(!super::process_is_alive(pid));
        eprintln!("OWNED_FULL_STARTUP_HELPERS negativePid={pid} unownedSignal=false creatorReaped=true");
        outcome.unwrap();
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
            let node = super::probe_node().unwrap();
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
fn node_cache_alias_never_reads_or_removes_outside_file() {
    in_fixture(
        "node_cache_alias_never_reads_or_removes_outside_file",
        |_, outside| {
            let home = crate::app_paths::home_dir().unwrap();
            fs::create_dir_all(home.join(".penguin")).unwrap();
            let target = outside.join("node-cache");
            fs::write(&target, "/unexpected/outside/node").unwrap();
            let cache = home.join(".penguin/node-path");
            std::os::unix::fs::symlink(&target, &cache).unwrap();
            assert!(super::resolve_node().is_none());
            super::clear_node_cache();
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                "/unexpected/outside/node"
            );
            assert!(fs::symlink_metadata(cache)
                .unwrap()
                .file_type()
                .is_symlink());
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
            assert_eq!(value["env"]["PENGUIN_KNOWLEDGE_OWNED_MODE"], "1");
            let context: serde_json::Value = serde_json::from_str(
                value["env"]["PENGUIN_KNOWLEDGE_OWNED_CONTEXT"]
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
            super::probe_node().is_some(),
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
            "knowledge::owned_child_tests::node_probe_does_not_load_outside_login_profiles",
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
fn owned_full_startup_config_copy_and_autostart_boundaries_preserve_canaries() {
    in_fixture("owned_full_startup_config_copy_and_autostart_boundaries_preserve_canaries", |_, outside| {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        use std::io::Write;
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let home = crate::app_paths::home_dir().unwrap();
        let protected = outside.join("protected");
        let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&protected).unwrap();
        file.write_all(b"protected-config").unwrap(); drop(file);
        let identity = fs::symlink_metadata(&protected).unwrap();
        let tools = vec!["knowledge_capabilities".to_string(), "knowledge_context".to_string()];
        for relative in [".claude.json", "Library/Application Support/Claude/claude_desktop_config.json", ".codex/config.toml"] {
            let path = home.join(relative);
            let merge = || {
                if relative.ends_with("toml") { crate::mcp::write_codex_mcp_config_at(&path, Path::new("/synthetic/node"), Path::new("/synthetic/mcp"), &tools) }
                else { crate::mcp::write_claude_desktop_mcp_config_at(&path, Path::new("/synthetic/node"), Path::new("/synthetic/mcp")) }
            };
            io.atomic_write(relative, b"{ broken config").unwrap();
            assert!(merge().is_err()); assert_eq!(io.read(relative).unwrap().unwrap(), b"{ broken config");
            io.remove_file(relative).unwrap();
            std::os::unix::fs::symlink(&protected, &path).unwrap(); assert!(merge().is_err()); fs::remove_file(&path).unwrap();
            fs::hard_link(&protected, &path).unwrap(); assert!(merge().is_err()); fs::remove_file(&path).unwrap();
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
        let allowed = io.ensure_dir("repos/allowed").unwrap();
        io.atomic_write(".penguin/owned-repositories.json", b"[\"repos/allowed\"]").unwrap();
        io.atomic_write(".penguin/watch-autostart.json", serde_json::to_vec(&serde_json::json!({"outside":outside})).unwrap().as_slice()).unwrap();
        let registry = super::WatchRegistry::default();
        assert!(super::restore_watch_entries(&registry, |_, _| panic!("out-of-allowlist entry reached spawn")).is_err());
        io.atomic_write(".penguin/watch-autostart.json", b"broken").unwrap(); assert!(super::read_watch_autostart_checked().is_err());
        io.remove_file(".penguin/watch-autostart.json").unwrap();
        std::os::unix::fs::symlink(&protected, home.join(".penguin/watch-autostart.json")).unwrap(); assert!(super::read_watch_autostart_checked().is_err());
        let lease = super::watch_lease_path(&super::watch_lease_dir().unwrap(), &allowed).unwrap();
        std::os::unix::fs::symlink(&protected, &lease).unwrap();
        assert!(super::write_watch_lease(&super::WatchReservation { path:lease,token:Some("negative".into()) }, &super::WatchLease { lease_token:Some("negative".into()), repo_id:"negative".into(),root_path:allowed, child_pid:0,owner_pid:0,child_identity:None,owner_identity:None }).is_err());
        assert_eq!(fs::read(&protected).unwrap(), b"protected-config");
        let after = fs::symlink_metadata(&protected).unwrap();
        assert_eq!((identity.dev(),identity.ino(),identity.mode(),identity.len(),identity.mtime(),identity.mtime_nsec()), (after.dev(),after.ino(),after.mode(),after.len(),after.mtime(),after.mtime_nsec()));
    });
}

#[test]
fn owned_full_startup_registry_replacement_reaps_both_reserved_children() {
    in_fixture("owned_full_startup_registry_replacement_reaps_both_reserved_children", |_, _| {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        io.ensure_dir(".penguin/watch-locks").unwrap();
        let first_lease = io.path(".penguin/watch-locks/first.json").unwrap();
        let second_lease = io.path(".penguin/watch-locks/second.json").unwrap();
        let registry = super::WatchRegistry::default();
        let first = crate::app_paths::child_command("/bin/sleep").unwrap().arg("30").spawn().unwrap();
        let first_pid = first.id(); let first_identity = super::watch_identity(first_pid);
        registry.insert("same-repo".into(), first, super::WatchReservation { path:first_lease,token:None }, None);
        let second = crate::app_paths::child_command("/bin/sleep").unwrap().arg("30").spawn().unwrap();
        let second_pid = second.id();
        registry.insert("same-repo".into(), second, super::WatchReservation { path:second_lease,token:None }, None);
        let reaped = !super::process_is_alive(first_pid);
        registry.stop_all();
        if !reaped && first_identity.is_some() && super::watch_identity(first_pid) == first_identity {
            unsafe { libc::kill(first_pid as i32, libc::SIGKILL); libc::waitpid(first_pid as i32, std::ptr::null_mut(), 0); }
        }
        assert!(reaped, "replacement must reap the previous reserved Child");
        assert!(!super::process_is_alive(second_pid));
        eprintln!("OWNED_FULL_STARTUP_HELPERS replacementPids={first_pid},{second_pid} bothReaped=true");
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

#[test]
fn owned_full_startup_lease_contenders_preserve_one_live_owner() {
    in_fixture("owned_full_startup_lease_contenders_preserve_one_live_owner", |_, _| {
        use std::io::{BufRead, BufReader, Write};
        use std::os::fd::AsRawFd;
        use std::process::{Child, ChildStdout, Command, Stdio};
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let home = crate::app_paths::home_dir().unwrap();
        let root = home.join("repos/concurrent");
        let lease_dir = home.join(".penguin/watch-locks");
        if let Ok(role) = std::env::var("PENGUIN_LEASE_TEST_ROLE") {
            println!("\nOWNED_LEASE_TEST READY"); std::io::stdout().flush().unwrap();
            let mut line = String::new(); std::io::stdin().read_line(&mut line).unwrap(); assert_eq!(line.trim(), "START");
            let result = super::try_acquire_watch_lease(&lease_dir, &role, &root, std::process::id());
            if let Ok(reservation) = &result {
                let live = super::read_watch_lease(reservation).unwrap();
                assert!(reservation.token.is_some());
                assert_eq!(live.lease_token, reservation.token);
                assert_eq!(live.owner_identity, super::watch_identity(std::process::id()));
            }
            println!("\nOWNED_LEASE_TEST {}", if result.is_ok() { "ACQUIRED" } else { "REJECTED" }); std::io::stdout().flush().unwrap();
            line.clear(); std::io::stdin().read_line(&mut line).unwrap(); assert_eq!(line.trim(), "FINISH");
            return;
        }
        io.ensure_dir("repos/concurrent").unwrap();
        io.atomic_write(".penguin/owned-repositories.json", b"[\"repos/concurrent\"]").unwrap();
        let path = super::watch_lease_path(&lease_dir, &root).unwrap();
        io.atomic_write(&io.relative(&path).unwrap(), serde_json::to_string(&serde_json::json!({"repo_id":"stale","root_path":root,"child_pid":0,"owner_pid":0})).unwrap().as_bytes()).unwrap();
        let guard_relative = format!(".penguin/watch-lease-guards/{:016x}.lock", super::stable_watch_hash(path.to_str().unwrap()));
        io.atomic_write(&guard_relative, b"").unwrap();
        struct Contender { child: Child, output: BufReader<ChildStdout> }
        impl Contender {
            fn spawn(role: &str) -> Self {
                let mut child = Command::new(std::env::current_exe().unwrap()).args(["--exact", "knowledge::owned_child_tests::owned_full_startup_lease_contenders_preserve_one_live_owner", "--nocapture"])
                    .env("PENGUIN_LEASE_TEST_ROLE", role).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
                let output = BufReader::new(child.stdout.take().unwrap()); Self { child, output }
            }
            fn send(&mut self, value: &str) { writeln!(self.child.stdin.as_mut().unwrap(), "{value}").unwrap(); }
            fn receive(&mut self) -> String {
                loop {
                    if self.output.buffer().is_empty() {
                        let mut fd = libc::pollfd { fd: self.output.get_ref().as_raw_fd(), events: libc::POLLIN, revents: 0 };
                        assert!(unsafe { libc::poll(&mut fd, 1, 15000) } > 0, "owned contender handshake timed out");
                    }
                    let mut line = String::new(); assert!(self.output.read_line(&mut line).unwrap() > 0, "contender exited before handshake");
                    if let Some(value) = line.trim().strip_prefix("OWNED_LEASE_TEST ") { return value.to_string(); }
                }
            }
            fn finish(&mut self) { self.send("FINISH"); let status = self.child.wait().unwrap(); eprintln!("OWNED_LEASE_CHILD pid={} reaped=true status={status}", self.child.id()); assert!(status.success()); }
        }
        impl Drop for Contender {
            fn drop(&mut self) { if self.child.try_wait().ok().flatten().is_none() { let _ = self.child.kill(); let _ = self.child.wait(); } }
        }
        let mut a = Contender::spawn("A"); assert_eq!(a.receive(), "READY"); a.send("START"); assert_eq!(a.receive(), "STALE");
        let guard = fs::OpenOptions::new().read(true).write(true).open(home.join(&guard_relative)).unwrap();
        let locked = unsafe { libc::flock(guard.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0;
        if locked { assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EWOULDBLOCK)); }
        else { assert_eq!(unsafe { libc::flock(guard.as_raw_fd(), libc::LOCK_UN) }, 0); }
        drop(guard);
        let mut b = Contender::spawn("B"); assert_eq!(b.receive(), "READY"); b.send("START");
        // Old unlocked code lets both processes read stale S. With the fixed
        // protocol A really holds flock, so B cannot reach this seam yet.
        if !locked { assert_eq!(b.receive(), "STALE"); }
        a.send("CONTINUE"); let result_a = a.receive();
        if !locked { b.send("CONTINUE"); }
        let result_b = b.receive();
        let live: super::WatchLease = serde_json::from_str(&io.read_text(&io.relative(&path).unwrap()).unwrap().unwrap()).unwrap();
        let winner_is_a = live.owner_pid == a.child.id() && super::lease_is_live(&live);
        a.finish(); b.finish();
        eprintln!("OWNED_LEASE_RACE a={result_a} b={result_b} actualGuardLocked={locked} winnerPid={}", live.owner_pid);
        assert_eq!([&result_a, &result_b].iter().filter(|v| v.as_str() == "ACQUIRED").count(), 1, "two legitimate stale contenders must not both acquire");
        assert_eq!(result_a, "ACQUIRED"); assert_eq!(result_b, "REJECTED"); assert!(winner_is_a);
    });
}

#[test]
fn owned_full_startup_lease_tokens_and_guard_error_cleanup() {
    in_fixture("owned_full_startup_lease_tokens_and_guard_error_cleanup", |_, outside| {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
        let root = io.ensure_dir("repos/token").unwrap();
        io.atomic_write(".penguin/owned-repositories.json", b"[\"repos/token\"]").unwrap();
        let dir = super::watch_lease_dir().unwrap();
        let first = super::try_acquire_watch_lease(&dir, "token", &root, std::process::id()).unwrap();
        let mut first_live = super::read_watch_lease(&first).unwrap();
        // Exercise the actual reservation -> live-child update with a retained
        // direct child; stale release/update must not affect the next token.
        let mut child = crate::app_paths::child_command("/bin/sleep").unwrap().arg("30").spawn().unwrap();
        let pid = child.id();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            first_live.child_pid = pid; first_live.child_identity = super::watch_identity(pid);
            assert!(first_live.child_identity.is_some());
            super::write_watch_lease(&first, &first_live).unwrap();
            super::remove_watch_lease(&first).unwrap();
            let second = super::try_acquire_watch_lease(&dir, "token", &root, std::process::id()).unwrap();
            assert_ne!(first.token, second.token);
            let second_body = io.read(&io.relative(&second).unwrap()).unwrap().unwrap();
            let before = fs::metadata(&second).unwrap();
            super::remove_watch_lease(&first).unwrap();
            super::remove_matching_watch_lease(&first, pid);
            assert!(super::write_watch_lease(&first, &first_live).is_err());
            assert_eq!(io.read(&io.relative(&second).unwrap()).unwrap().unwrap(), second_body);
            let after = fs::metadata(&second).unwrap();
            assert_eq!((before.dev(),before.ino(),before.len(),before.mtime(),before.mtime_nsec()), (after.dev(),after.ino(),after.len(),after.mtime(),after.mtime_nsec()));
            assert!(super::lease_is_live(&super::read_watch_lease(&second).unwrap()));
            super::remove_watch_lease(&second).unwrap();
        }));
        child.kill().unwrap(); child.wait().unwrap(); assert!(!super::process_is_alive(pid));
        eprintln!("OWNED_LEASE_TOKEN childPid={pid} reaped=true staleReleasePreservedNew=true");
        outcome.unwrap();

        let guard = ".penguin/watch-lease-guards/error.lock";
        let mut closed_fd = -1;
        let result: Result<(), String> = io.with_exclusive_lock(guard, |file| {
            closed_fd = file.as_raw_fd();
            assert_ne!(unsafe { libc::fcntl(closed_fd, libc::F_GETFD) } & libc::FD_CLOEXEC, 0);
            Err("intentional operation error".into())
        });
        assert_eq!(result.unwrap_err(), "intentional operation error");
        assert_eq!(unsafe { libc::fcntl(closed_fd, libc::F_GETFD) }, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
        let unlocked = fs::OpenOptions::new().read(true).write(true).open(io.path(guard).unwrap()).unwrap();
        assert_eq!(unsafe { libc::flock(unlocked.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
        drop(unlocked);
        io.with_exclusive_lock(guard, |_| Ok(())).unwrap();

        let canary = outside.join("guard-canary"); fs::write(&canary, b"guard canary").unwrap(); fs::set_permissions(&canary, fs::Permissions::from_mode(0o600)).unwrap();
        let guard_path = io.path(guard).unwrap();
        io.remove_file(guard).unwrap(); fs::hard_link(&canary, &guard_path).unwrap();
        let metadata = |path: &Path| { let m = fs::metadata(path).unwrap(); (m.dev(),m.ino(),m.nlink(),m.mode(),m.len(),m.mtime(),m.mtime_nsec(),m.ctime(),m.ctime_nsec()) };
        let before = metadata(&canary);
        assert!(io.with_exclusive_lock::<()>(guard, |_| panic!("hardlink reached protected operation")).is_err());
        assert_eq!(metadata(&canary), before); assert_eq!(fs::read(&canary).unwrap(), b"guard canary");
        fs::remove_file(&guard_path).unwrap(); std::os::unix::fs::symlink(&canary, &guard_path).unwrap();
        assert!(io.with_exclusive_lock::<()>(guard, |_| panic!("alias reached protected operation")).is_err());
        fs::remove_file(&guard_path).unwrap();
        let alias_parent = io.path(".penguin/guard-parent-alias").unwrap(); std::os::unix::fs::symlink(outside, &alias_parent).unwrap();
        assert!(io.with_exclusive_lock::<()>(".penguin/guard-parent-alias/new.lock", |_| panic!("aliased parent reached operation")).is_err());
        assert!(!outside.join("new.lock").exists());
        fs::remove_file(alias_parent).unwrap();
        let lease_path = super::watch_lease_path(&dir, &root).unwrap();
        let production_guard = format!(".penguin/watch-lease-guards/{:016x}.lock", super::stable_watch_hash(lease_path.to_str().unwrap()));
        io.remove_file(&production_guard).unwrap();
        std::os::unix::fs::symlink(&canary, io.path(&production_guard).unwrap()).unwrap();
        assert!(super::try_acquire_watch_lease(&dir, "token", &root, std::process::id()).is_err());
        assert!(!lease_path.exists());
        fs::remove_file(io.path(&production_guard).unwrap()).unwrap();
        fs::hard_link(&canary, io.path(&production_guard).unwrap()).unwrap();
        let before = metadata(&canary);
        assert!(super::try_acquire_watch_lease(&dir, "token", &root, std::process::id()).is_err());
        assert_eq!(metadata(&canary), before); assert!(!lease_path.exists());
        fs::remove_file(io.path(&production_guard).unwrap()).unwrap();
        eprintln!("OWNED_LEASE_GUARD cloexec=true errorFdClosed=true lockReleased=true aliasRejected=true hardlinkRejected=true");
    });
}
