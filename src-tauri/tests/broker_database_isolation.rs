//! Exercise the actual compiled integration library while the OS independently
//! denies every read/write under the product data directory. A bad resolver
//! must fail the test without opening or changing the user's database.
#![cfg(all(feature = "owned-fixture-db", target_os = "macos"))]

use penguin_lib::broker::commands::broker_list_connections;
use std::path::{Path, PathBuf};

const ROOT_ENV: &str = "BROKER_PHASE_E_NATIVE_FIXTURE_ROOT";
const CHILD_ENV: &str = "PENGUIN_DB_ISOLATION_SANDBOX_CHILD";

struct OwnedRoot(PathBuf);

impl OwnedRoot {
    fn new() -> Self {
        use std::os::unix::fs::DirBuilderExt;
        let path = std::env::temp_dir().join(format!(
            "penguin-phase-e-integration-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for OwnedRoot {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("remove only this test's owned root");
    }
}

#[tokio::test]
async fn owned_fixture_commands_never_access_product_database() {
    if std::env::var_os(CHILD_ENV).is_none() {
        let product_root = dirs::home_dir().unwrap().join(".penguin");
        let quoted_root = serde_json::to_string(&product_root.to_string_lossy()).unwrap();
        let policy = format!(
            "(version 1) (allow default) (deny file-read* file-write* (subpath {quoted_root}))"
        );
        let output = std::process::Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg(policy)
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "owned_fixture_commands_never_access_product_database",
                "--nocapture",
            ])
            .env(CHILD_ENV, "1")
            .output()
            .expect("start independently protected integration child");
        assert!(
            output.status.success(),
            "protected integration child failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    // Confirm actual OS denial rather than trusting the child environment flag.
    let denied = std::fs::read_dir(dirs::home_dir().unwrap().join(".penguin"))
        .expect_err("the product directory must be inaccessible to this child");
    assert_eq!(denied.kind(), std::io::ErrorKind::PermissionDenied);

    let root = OwnedRoot::new();
    let outside = OwnedRoot::new();
    std::env::set_var(ROOT_ENV, root.path());
    let rows = broker_list_connections()
        .await
        .expect("compiled integration commands must use the owned database");
    assert!(rows.is_empty());
    assert!(root.path().join("penguin.sqlite3").is_file());

    let marker = outside.path().join("untouched.sqlite3");
    std::fs::write(&marker, b"owned outside marker").unwrap();
    for name in [
        "penguin.sqlite3-wal",
        "penguin.sqlite3-shm",
        "penguin.sqlite3-journal",
    ] {
        let alias = root.path().join(name);
        assert!(
            !alias.exists(),
            "the closed connection must release its sidecars"
        );
        std::os::unix::fs::symlink(&marker, &alias).unwrap();
        assert!(broker_list_connections().await.is_err());
        std::fs::remove_file(alias).unwrap();
        assert_eq!(std::fs::read(&marker).unwrap(), b"owned outside marker");
    }

    let database = root.path().join("penguin.sqlite3");
    std::fs::remove_file(&database).unwrap();
    std::fs::hard_link(&marker, &database).unwrap();
    assert!(broker_list_connections().await.is_err());
    std::fs::remove_file(&database).unwrap();
    std::os::unix::fs::symlink(&marker, &database).unwrap();
    assert!(broker_list_connections().await.is_err());
    std::fs::remove_file(&database).unwrap();
    assert_eq!(std::fs::read(&marker).unwrap(), b"owned outside marker");

    for value in [
        PathBuf::from("relative-root"),
        root.path().join(".."),
        PathBuf::new(),
    ] {
        std::env::set_var(ROOT_ENV, value);
        assert!(broker_list_connections().await.is_err());
    }
    std::env::remove_var(ROOT_ENV);
    assert!(
        broker_list_connections().await.is_err(),
        "a fixture build must never fall back to the product database"
    );
}

/// The runner supplies a freshly mounted, owned, bounded volume only after it
/// has observed a real kernel ENOSPC. This is executed explicitly by the fault
/// runner; ordinary tests must not mount images or fill any filesystem.
#[tokio::test]
#[ignore = "requires a controlled real ENOSPC volume and independent product-directory denial"]
async fn compiled_broker_recovers_after_real_owned_volume_disk_full() {
    const FAULT_ROOT_ENV: &str = "PENGUIN_OWNED_ENOSPC_ROOT";
    const FAULT_CHILD_ENV: &str = "PENGUIN_OWNED_ENOSPC_SANDBOX_CHILD";
    if std::env::var_os(FAULT_CHILD_ENV).is_none() {
        let product_root = dirs::home_dir().unwrap().join(".penguin");
        let quoted_root = serde_json::to_string(&product_root.to_string_lossy()).unwrap();
        let policy = format!(
            "(version 1) (allow default) (deny file-read* file-write* (subpath {quoted_root}))"
        );
        let output = std::process::Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg(policy)
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "compiled_broker_recovers_after_real_owned_volume_disk_full",
                "--ignored",
                "--nocapture",
            ])
            .env(FAULT_CHILD_ENV, "1")
            .output()
            .expect("start protected real-filesystem fault child");
        assert!(
            output.status.success(),
            "protected disk-full child failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        print!("{}", String::from_utf8_lossy(&output.stdout));
        return;
    }

    let denied = std::fs::read_dir(dirs::home_dir().unwrap().join(".penguin"))
        .expect_err("product directory must be inaccessible to the fault child");
    assert_eq!(denied.kind(), std::io::ErrorKind::PermissionDenied);
    let root = PathBuf::from(
        std::env::var_os(FAULT_ROOT_ENV)
            .expect("explicit bounded owned ENOSPC mount root required"),
    );
    let canonical = std::fs::canonicalize(&root).unwrap();
    assert_eq!(
        canonical.parent().unwrap(),
        std::fs::canonicalize(std::env::temp_dir()).unwrap()
    );
    assert!(canonical
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("penguin-phase-e-volume-"));
    let metadata = std::fs::symlink_metadata(&root).unwrap();
    use std::os::unix::fs::MetadataExt;
    assert!(!metadata.file_type().is_symlink());
    assert_eq!(metadata.uid(), unsafe { libc::geteuid() });
    assert_eq!(metadata.mode() & 0o777, 0o700);
    assert_ne!(
        metadata.dev(),
        std::fs::metadata(canonical.parent().unwrap())
            .unwrap()
            .dev()
    );
    assert!(root.join("owned-filler").is_file());
    std::env::set_var(ROOT_ENV, &root);

    let error = broker_list_connections()
        .await
        .expect_err("compiled Broker command must report the real full-volume failure");
    assert!(
        error.to_lowercase().contains("database or disk is full"),
        "expected SQLite disk-full failure, observed: {error}"
    );
    std::fs::remove_file(root.join("owned-filler")).unwrap();
    let recovered = broker_list_connections()
        .await
        .expect("compiled Broker command must recover after space is returned");
    assert!(recovered.is_empty());
    println!(
        "{}",
        serde_json::json!({
            "scope": "owned-compiled-broker-real-disk-full",
            "error": error,
            "productDirectoryDenied": true,
            "recoveredEmptyOwnedDatabase": true,
            "databaseCreated": root.join("penguin.sqlite3").is_file()
        })
    );
    std::env::remove_var(ROOT_ENV);
}
