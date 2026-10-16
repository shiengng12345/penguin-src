//! Regression tests for the startup watcher migration. Each production call
//! runs in a reaped test subprocess with private fake process tools; neither
//! the test runner's environment nor the machine's process inventory is used.
use super::{cleanup_legacy_orphan_watchers, WatchRegistry};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ROOT: &str = "BROKER_PHASE_E_NATIVE_FIXTURE_ROOT";
const PROBE: &str = "PENGUIN_STARTUP_WATCH_SWEEP_PROBE";
const MARKER_ROOT: &str = "PENGUIN_STARTUP_WATCH_SWEEP_MARKER_ROOT";
const TEST_PREFIX: &str = "knowledge::startup_watch_registry_tests::";
const SYNTHETIC_PROCESS: &str =
    "424242 1 /fixture/bin/knowledge-cli watch /fixture/repo --progress-events\n";

struct Fixture {
    path: PathBuf,
    identity: (u64, u64),
}

impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "penguin-phase-e-startup-watch-sweep-{}-{nonce}",
            std::process::id()
        ));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let metadata = fs::symlink_metadata(&path).unwrap();
        let fixture = Self {
            path,
            identity: (metadata.dev(), metadata.ino()),
        };
        crate::db::owned_fixture_db_path_from_root(fixture.path.clone())
            .expect("the regression fixture must be a valid owned application root");
        fs::DirBuilder::new()
            .mode(0o700)
            .create(fixture.path.join("bin"))
            .unwrap();
        fixture.write_tool(
            "ps",
            r#"#!/bin/sh
umask 077
printf '%s\n' "$*" >> "$PENGUIN_STARTUP_WATCH_SWEEP_MARKER_ROOT/ps.calls"
[ "$#" = 2 ] && [ "$1" = '-axo' ] && [ "$2" = 'pid=,ppid=,command=' ] || exit 23
printf '%s\n' '424242 1 /fixture/bin/knowledge-cli watch /fixture/repo --progress-events'
"#,
        );
        fixture.write_tool(
            "kill",
            r#"#!/bin/sh
umask 077
printf '%s\n' "$*" >> "$PENGUIN_STARTUP_WATCH_SWEEP_MARKER_ROOT/kill.calls"
[ "$#" = 2 ] && [ "$1" = '-TERM' ] && [ "$2" = 424242 ] || exit 24
"#,
        );
        fixture
    }

    fn write_tool(&self, name: &str, script: &str) {
        let path = self.path.join("bin").join(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&path)
            .unwrap();
        use std::io::Write;
        file.write_all(script.as_bytes()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }

    fn command(&self, executable: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut command = Command::new(executable);
        command
            .env("PATH", self.path.join("bin"))
            .env(MARKER_ROOT, &self.path);
        command
    }

    fn run(&self, command: &mut Command) -> String {
        let stdout = self.path.join("child.stdout");
        let stderr = self.path.join("child.stderr");
        let capture = |path: &Path| {
            OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(path)
                .unwrap()
        };
        command
            .stdin(Stdio::null())
            .stdout(capture(&stdout))
            .stderr(capture(&stderr));
        let mut child = ReapedChild {
            child: command.spawn().expect("spawn owned probe"),
            reaped: false,
        };
        let deadline = Instant::now() + Duration::from_secs(20);
        let status = loop {
            if let Some(status) = child.child.try_wait().expect("poll owned probe") {
                // wait() verifies that this exact handle is reaped, including
                // implementations where try_wait() caches the exit status.
                assert_eq!(child.child.wait().expect("reap owned probe"), status);
                child.reaped = true;
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "owned probe exceeded its deadline"
            );
            std::thread::sleep(Duration::from_millis(10));
        };
        let out = fs::read_to_string(stdout).unwrap();
        let err = fs::read_to_string(stderr).unwrap();
        assert!(
            status.success(),
            "owned probe failed: {status}\nstdout:\n{out}\nstderr:\n{err}"
        );
        out
    }

    fn run_probe(&self, test: &str, operation: &str, root: Option<&std::ffi::OsStr>) {
        let mut command = self.command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                &format!("{TEST_PREFIX}{test}"),
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE, operation)
            .env_remove(ROOT);
        if let Some(root) = root {
            command.env(ROOT, root);
        }
        self.run(&mut command);
        let completed = self.path.join("probe.completed");
        assert_eq!(
            fs::read_to_string(&completed).unwrap(),
            operation,
            "the selected subprocess must execute the actual production call"
        );
        fs::remove_file(completed).unwrap();
    }

    #[cfg(not(any(feature = "phase-e-native-harness", feature = "owned-fixture-db")))]
    fn run_product_probe(&self, test: &str, operation: &str) -> PathBuf {
        let task_home = self.path.join("product-home");
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&task_home)
            .unwrap();
        let mut command = self.command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                &format!("{TEST_PREFIX}{test}"),
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE, operation)
            .env_remove(ROOT)
            .env("HOME", &task_home);
        self.run(&mut command);
        let completed = self.path.join("probe.completed");
        assert_eq!(
            fs::read_to_string(&completed).unwrap(),
            operation,
            "the product-mode subprocess must execute the actual production call"
        );
        fs::remove_file(completed).unwrap();
        task_home
    }

    fn assert_no_migration_effects(&self) {
        let effects = (
            self.path.join("ps.calls").exists(),
            self.path.join("kill.calls").exists(),
            self.path.join("home").exists(),
        );
        assert_eq!(
            effects,
            (false, false, false),
            "startup effects (fake ps marker, fake kill marker, owned home access) must all be absent"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let metadata = fs::symlink_metadata(&self.path).expect("owned fixture still exists");
        assert!(metadata.is_dir() && !metadata.file_type().is_symlink());
        assert_eq!(
            (metadata.dev(), metadata.ino()),
            self.identity,
            "cleanup must retain exact owned identity"
        );
        assert_eq!(metadata.uid(), unsafe { libc::geteuid() });
        fs::remove_dir_all(&self.path).expect("remove only the exact owned fixture");
        assert!(!self.path.exists(), "owned fixture cleanup must complete");
    }
}

struct ReapedChild {
    child: Child,
    reaped: bool,
}

impl Drop for ReapedChild {
    fn drop(&mut self) {
        if !self.reaped {
            // This fallback targets only the child returned by our own spawn.
            let _ = self.child.kill();
            self.child
                .wait()
                .expect("reap owned probe after failure or timeout");
            self.reaped = true;
        }
    }
}

fn run_requested_probe(operation: &str) -> bool {
    let Some(requested) = std::env::var_os(PROBE) else {
        return false;
    };
    assert_eq!(requested, operation);
    match operation {
        "constructor" => {
            let registry = WatchRegistry::default();
            assert!(registry.children.lock().unwrap().is_empty());
        }
        "product-constructor" | "product-cleanup" => {
            // dirs 6.0/dirs-sys 0.5 honor nonempty HOME on macOS. Check both
            // actual application routes before the constructor can read any
            // lease directory, so a resolution drift fails without fallback.
            assert!(!crate::app_paths::uses_owned_home());
            let markers = PathBuf::from(std::env::var_os(MARKER_ROOT).unwrap());
            let task_home = markers.join("product-home");
            assert_eq!(crate::app_paths::home_dir(), Some(task_home.clone()));
            assert_eq!(
                crate::app_paths::home_environment(),
                Some(task_home.into_os_string())
            );
            if operation == "product-constructor" {
                let registry = WatchRegistry::default();
                assert!(registry.children.lock().unwrap().is_empty());
            } else {
                cleanup_legacy_orphan_watchers();
            }
        }
        "cleanup" => cleanup_legacy_orphan_watchers(),
        _ => panic!("unknown owned probe operation"),
    }
    let markers = PathBuf::from(std::env::var_os(MARKER_ROOT).unwrap());
    fs::write(markers.join("probe.completed"), operation).unwrap();
    true
}

#[test]
fn fake_process_tools_are_observable_controls_without_system_enumeration_or_signals() {
    let fixture = Fixture::new();
    let out = fixture.run(fixture.command("ps").args(["-axo", "pid=,ppid=,command="]));
    assert_eq!(out, SYNTHETIC_PROCESS);
    fixture.run(fixture.command("kill").args(["-TERM", "424242"]));
    assert_eq!(
        fs::read_to_string(fixture.path.join("ps.calls")).unwrap(),
        "-axo pid=,ppid=,command=\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.path.join("kill.calls")).unwrap(),
        "-TERM 424242\n"
    );
}

#[test]
fn watch_registry_constructor_has_no_global_process_side_effects() {
    if run_requested_probe("constructor") {
        return;
    }
    let fixture = Fixture::new();
    fixture.run_probe(
        "watch_registry_constructor_has_no_global_process_side_effects",
        "constructor",
        Some(fixture.path.as_os_str()),
    );
    fixture.assert_no_migration_effects();
}

#[test]
#[cfg(not(any(feature = "phase-e-native-harness", feature = "owned-fixture-db")))]
fn product_mode_watch_registry_constructor_has_no_global_process_side_effects() {
    if run_requested_probe("product-constructor") {
        return;
    }
    let fixture = Fixture::new();
    let task_home = fixture.run_product_probe(
        "product_mode_watch_registry_constructor_has_no_global_process_side_effects",
        "product-constructor",
    );
    fixture.assert_no_migration_effects();
    assert_eq!(fs::read_dir(task_home).unwrap().count(), 0);
}

#[test]
#[cfg(not(any(feature = "phase-e-native-harness", feature = "owned-fixture-db")))]
fn normal_product_legacy_cleanup_still_runs_once() {
    if run_requested_probe("product-cleanup") {
        return;
    }
    let fixture = Fixture::new();
    let task_home = fixture.run_product_probe(
        "normal_product_legacy_cleanup_still_runs_once",
        "product-cleanup",
    );
    assert!(
        fixture.path.join("ps.calls").exists(),
        "normal product migration must execute fake ps"
    );
    assert!(
        fixture.path.join("kill.calls").exists(),
        "normal product migration must execute fake kill for the synthetic orphan"
    );
    assert_eq!(
        fs::read_to_string(fixture.path.join("ps.calls")).unwrap(),
        "-axo pid=,ppid=,command=\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.path.join("kill.calls")).unwrap(),
        "-TERM 424242\n"
    );
    assert_eq!(fs::read_dir(task_home).unwrap().count(), 0);
    assert!(!fixture.path.join("home").exists());
}

#[test]
fn direct_legacy_cleanup_returns_before_owned_home_or_process_tools() {
    if run_requested_probe("cleanup") {
        return;
    }
    let fixture = Fixture::new();
    fixture.run_probe(
        "direct_legacy_cleanup_returns_before_owned_home_or_process_tools",
        "cleanup",
        Some(fixture.path.as_os_str()),
    );
    fixture.assert_no_migration_effects();
}

#[test]
fn direct_legacy_cleanup_fails_closed_for_invalid_owned_roots() {
    if run_requested_probe("cleanup") {
        return;
    }
    let fixture = Fixture::new();
    let file_root = fixture.path.join("not-a-directory");
    fs::write(&file_root, "owned invalid-root sentinel").unwrap();
    let absent_root = fixture.path.join("absent-root");
    for root in [
        std::ffi::OsStr::new(""),
        std::ffi::OsStr::new("relative-root"),
        file_root.as_os_str(),
        absent_root.as_os_str(),
    ] {
        fixture.run_probe(
            "direct_legacy_cleanup_fails_closed_for_invalid_owned_roots",
            "cleanup",
            Some(root),
        );
        fixture.assert_no_migration_effects();
        assert_eq!(
            fs::read_to_string(&file_root).unwrap(),
            "owned invalid-root sentinel"
        );
        assert!(!absent_root.exists());
    }
}

#[test]
#[cfg(any(feature = "phase-e-native-harness", feature = "owned-fixture-db"))]
fn direct_legacy_cleanup_fails_closed_without_compile_fixture_root() {
    if run_requested_probe("cleanup") {
        return;
    }
    let fixture = Fixture::new();
    fixture.run_probe(
        "direct_legacy_cleanup_fails_closed_without_compile_fixture_root",
        "cleanup",
        None,
    );
    fixture.assert_no_migration_effects();
}

#[test]
fn explicit_migration_wiring_supplements_real_startup_dispatch_coverage() {
    // The real dispatcher closure tests in startup.rs run alongside these
    // subprocess regressions. This source assertion covers only the call-site
    // placement; it does not stand in for an actual native App startup.
    let source = include_str!("lib.rs");
    let run = source.split_once("pub fn run() {").unwrap().1;
    let before_builder = run
        .split_once("let builder = tauri::Builder::default()")
        .unwrap()
        .0;
    assert_eq!(before_builder.matches(
        "startup::run_product_services(knowledge::cleanup_legacy_orphan_watchers);").count(), 1,
        "the normal App must explicitly dispatch its one legacy watcher migration before managing the registry");
    let knowledge = include_str!("knowledge.rs");
    let constructor = knowledge
        .split_once("impl Default for WatchRegistry {")
        .unwrap()
        .1
        .split_once("impl WatchRegistry {")
        .unwrap()
        .0;
    assert!(
        !constructor.contains("cleanup_legacy_orphan_watchers"),
        "registry construction must not hide the global migration"
    );
}
