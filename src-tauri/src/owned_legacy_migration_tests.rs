//! Actual startup migration dispatch in re-executed children. Environment
//! overrides are child-only; every root and outside canary is private synthetic data.
use crate::{app_paths, packages};
use std::fs::{self, Metadata};
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub(crate) struct Fixture {
    path: PathBuf,
    identity: (u64, u64),
}

impl Fixture {
    pub(crate) fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "penguin-phase-e-migration-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let metadata = fs::symlink_metadata(&path).unwrap();
        Self {
            path,
            identity: (metadata.dev(), metadata.ino()),
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let named = fs::symlink_metadata(&self.path).expect("fixture root must retain its name");
        assert!(named.is_dir() && !named.file_type().is_symlink());
        assert_eq!(
            (named.dev(), named.ino()),
            self.identity,
            "refuse substituted fixture cleanup"
        );
        fs::remove_dir_all(&self.path).expect("remove exact owned fixture root");
        assert_eq!(
            fs::symlink_metadata(&self.path).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        eprintln!(
            "MIGRATION_FIXTURE_CLEANUP {}",
            serde_json::json!({
                "path": self.path.to_string_lossy(),
                "device": named.dev(),
                "inode": named.ino(),
                "verifiedIdentity": true,
                "removed": true
            })
        );
    }
}

fn isolated(name: &str, owned: bool, body: impl FnOnce(&Path, &Path)) {
    const CHILD: &str = "PENGUIN_OWNED_MIGRATION_TEST_CHILD";
    const ROOT: &str = "PENGUIN_OWNED_MIGRATION_TEST_ROOT";
    const OUTSIDE: &str = "PENGUIN_OWNED_MIGRATION_TEST_OUTSIDE";
    if std::env::var_os(CHILD).is_some() {
        let root = std::env::var_os(ROOT).unwrap();
        let outside = std::env::var_os(OUTSIDE).unwrap();
        assert_eq!(app_paths::uses_owned_home(), owned);
        body(Path::new(&root), Path::new(&outside));
        return;
    }
    let root = Fixture::new();
    let outside = Fixture::new();
    let mut child = std::process::Command::new("rtk");
    child
        .arg("proxy")
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("packages::owned_legacy_migration_tests::{name}"),
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env(ROOT, root.path())
        .env(OUTSIDE, outside.path())
        .env("HOME", root.path())
        .env_remove("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT");
    if owned {
        child.env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path());
    }
    let output = child.output().unwrap();
    assert!(
        output.status.success(),
        "migration probe {name} failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    eprintln!(
        "migration child {name}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

pub(crate) fn unchanged(path: &Path, before: &Metadata, bytes: &[u8]) {
    let after = fs::symlink_metadata(path).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert_eq!(
        (
            before.dev(),
            before.ino(),
            before.len(),
            before.mode(),
            before.nlink(),
            before.mtime(),
            before.mtime_nsec(),
            before.ctime(),
            before.ctime_nsec()
        ),
        (
            after.dev(),
            after.ino(),
            after.len(),
            after.mode(),
            after.nlink(),
            after.mtime(),
            after.mtime_nsec(),
            after.ctime(),
            after.ctime_nsec()
        )
    );
}

pub(crate) struct DeepTree(Vec<(PathBuf, Metadata)>);

impl DeepTree {
    pub(crate) fn new(root: &Path, directory_depth: usize) -> Self {
        fs::DirBuilder::new().mode(0o700).create(root).unwrap();
        let mut paths = vec![root.to_path_buf()];
        let mut directory = root.to_path_buf();
        for level in 1..=directory_depth {
            directory.push("d");
            fs::DirBuilder::new()
                .mode(if level % 2 == 0 { 0o700 } else { 0o750 })
                .create(&directory)
                .unwrap();
            paths.push(directory.clone());
        }
        let leaf = directory.join("config");
        fs::write(&leaf, b"deep owned legacy bytes\n").unwrap();
        fs::set_permissions(&leaf, fs::Permissions::from_mode(0o640)).unwrap();
        paths.push(leaf);
        // Snapshot after creation, including each directory's final topology.
        let entries = paths
            .into_iter()
            .map(|path| {
                let before = fs::symlink_metadata(&path).unwrap();
                (path.strip_prefix(root).unwrap().to_path_buf(), before)
            })
            .collect();
        eprintln!(
            "MIGRATION_DEPTH_FIXTURE {}",
            serde_json::json!({
                "rootLevel": 0,
                "deepestDirectoryLevel": directory_depth,
                "directoryCount": directory_depth + 1,
                "regularFileCount": 1
            })
        );
        Self(entries)
    }

    pub(crate) fn check_at(&self, root: &Path, renamed: bool) {
        for (relative, before) in &self.0 {
            let path = root.join(relative);
            let after = fs::symlink_metadata(&path).unwrap();
            assert_eq!(
                (
                    before.dev(),
                    before.ino(),
                    before.len(),
                    before.mode(),
                    before.uid(),
                    before.gid(),
                    before.nlink(),
                    before.mtime(),
                    before.mtime_nsec()
                ),
                (
                    after.dev(),
                    after.ino(),
                    after.len(),
                    after.mode(),
                    after.uid(),
                    after.gid(),
                    after.nlink(),
                    after.mtime(),
                    after.mtime_nsec()
                ),
                "deep tree identity or metadata changed at {relative:?}"
            );
            if !(renamed && relative.as_os_str().is_empty()) {
                assert_eq!(
                    (before.ctime(), before.ctime_nsec()),
                    (after.ctime(), after.ctime_nsec()),
                    "deep tree ctime changed at {relative:?}"
                );
            }
            if before.is_file() {
                unchanged(&path, before, b"deep owned legacy bytes\n");
            }
        }
    }
}

#[test]
fn dispatch_depth_65_is_rejected_without_changing_tree_or_canary() {
    isolated(
        "dispatch_depth_65_is_rejected_without_changing_tree_or_canary",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = home.join(".pengvi");
            let tree = DeepTree::new(&source, 65);
            let canary = outside.join("canary");
            fs::write(&canary, b"deep migration outside canary").unwrap();
            let before = fs::metadata(&canary).unwrap();
            packages::migrate_legacy_pengvi_dir();
            let target = home.join(".penguin");
            let migrated = target.is_dir();
            // The unsafe RED/mutant still checks every inode and canary before
            // reporting that it wrongly committed this over-depth directory.
            tree.check_at(if migrated { &target } else { &source }, migrated);
            unchanged(&canary, &before, b"deep migration outside canary");
            eprintln!(
                "MIGRATION_DEPTH_STATE {}",
                serde_json::json!({
                    "deepestDirectoryLevel": 65,
                    "migrated": migrated,
                    "treeInodesBytesModesPreserved": true,
                    "outsideCanaryUnchanged": true
                })
            );
            assert!(
                source.is_dir() && !migrated,
                "owned migration accepted directory depth 65 beyond maximum 64"
            );
        },
    );
}

#[test]
fn dispatch_depth_64_preserves_deepest_regular_file_and_directory_tree() {
    isolated(
        "dispatch_depth_64_preserves_deepest_regular_file_and_directory_tree",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = home.join(".pengvi");
            let tree = DeepTree::new(&source, 64);
            let canary = outside.join("canary");
            fs::write(&canary, b"depth boundary outside canary").unwrap();
            let before = fs::metadata(&canary).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(
                !source.exists(),
                "depth 64 directory and its regular file must remain migratable"
            );
            tree.check_at(&home.join(".penguin"), true);
            unchanged(&canary, &before, b"depth boundary outside canary");
        },
    );
}

#[test]
fn dispatch_rejects_source_directory_alias_without_moving_it() {
    isolated(
        "dispatch_rejects_source_directory_alias_without_moving_it",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let canary = outside.join("canary");
            fs::write(&canary, b"outside synthetic directory").unwrap();
            let before = fs::metadata(&canary).unwrap();
            let legacy = home.join(".pengvi");
            symlink(outside, &legacy).unwrap();
            let alias = fs::symlink_metadata(&legacy).unwrap();
            packages::migrate_legacy_pengvi_dir();
            unchanged(&canary, &before, b"outside synthetic directory");
            assert!(
                !home.join(".penguin").exists(),
                "owned migration moved a directory alias"
            );
            assert_eq!(fs::symlink_metadata(&legacy).unwrap().ino(), alias.ino());
        },
    );
}

fn legacy(home: &Path) -> PathBuf {
    let source = home.join(".pengvi");
    fs::DirBuilder::new().mode(0o750).create(&source).unwrap();
    fs::DirBuilder::new()
        .mode(0o700)
        .create(source.join("nested"))
        .unwrap();
    fs::write(source.join("nested/config"), b"owned legacy bytes\n").unwrap();
    fs::set_permissions(
        source.join("nested/config"),
        fs::Permissions::from_mode(0o640),
    )
    .unwrap();
    source
}

#[test]
fn dispatch_migrates_real_tree_preserving_inodes_bytes_modes_and_idempotency() {
    isolated(
        "dispatch_migrates_real_tree_preserving_inodes_bytes_modes_and_idempotency",
        true,
        |root, _| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let source_before = fs::metadata(&source).unwrap();
            let child_before = fs::metadata(source.join("nested")).unwrap();
            let file_before = fs::metadata(source.join("nested/config")).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(
                !source.exists(),
                "positive guard: owned migration cannot remain a no-op"
            );
            let target = home.join(".penguin");
            for (path, before) in [
                (&target, &source_before),
                (&target.join("nested"), &child_before),
            ] {
                let after = fs::metadata(path).unwrap();
                assert_eq!(
                    (after.dev(), after.ino(), after.mode()),
                    (before.dev(), before.ino(), before.mode())
                );
            }
            unchanged(
                &target.join("nested/config"),
                &file_before,
                b"owned legacy bytes\n",
            );
            let target_before = fs::metadata(&target).unwrap();
            packages::migrate_legacy_pengvi_dir();
            let after = fs::metadata(&target).unwrap();
            assert_eq!(
                (
                    after.ino(),
                    after.mtime(),
                    after.ctime(),
                    after.ctime_nsec()
                ),
                (
                    target_before.ino(),
                    target_before.mtime(),
                    target_before.ctime(),
                    target_before.ctime_nsec()
                )
            );
        },
    );
}

#[test]
fn dispatch_absent_source_and_existing_safe_destination_are_noops() {
    isolated(
        "dispatch_absent_source_and_existing_safe_destination_are_noops",
        true,
        |root, _| {
            let home = app_paths::owned_home_at(root).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(fs::read_dir(&home).unwrap().next().is_none());
            let source = legacy(&home);
            let source_before = fs::metadata(&source).unwrap();
            let target = home.join(".penguin");
            fs::create_dir(&target).unwrap();
            fs::write(target.join("existing"), b"existing destination").unwrap();
            let before = fs::metadata(target.join("existing")).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert_eq!(fs::metadata(&source).unwrap().ino(), source_before.ino());
            unchanged(&target.join("existing"), &before, b"existing destination");
        },
    );
}

#[test]
fn dispatch_rejects_nested_symlink_without_moving_tree() {
    isolated(
        "dispatch_rejects_nested_symlink_without_moving_tree",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let canary = outside.join("canary");
            fs::write(&canary, b"outside nested alias").unwrap();
            let before = fs::metadata(&canary).unwrap();
            symlink(&canary, source.join("nested/alias")).unwrap();
            packages::migrate_legacy_pengvi_dir();
            unchanged(&canary, &before, b"outside nested alias");
            assert!(source.is_dir() && !home.join(".penguin").exists());
        },
    );
}

#[test]
fn dispatch_rejects_hardlink_without_moving_tree_or_changing_canary() {
    isolated(
        "dispatch_rejects_hardlink_without_moving_tree_or_changing_canary",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let canary = outside.join("canary");
            fs::write(&canary, b"outside hardlink").unwrap();
            fs::hard_link(&canary, source.join("nested/alias")).unwrap();
            let before = fs::metadata(&canary).unwrap();
            packages::migrate_legacy_pengvi_dir();
            unchanged(&canary, &before, b"outside hardlink");
            assert!(source.is_dir() && !home.join(".penguin").exists());
        },
    );
}

#[test]
fn dispatch_rejects_fifo_without_blocking_or_moving_tree() {
    isolated(
        "dispatch_rejects_fifo_without_blocking_or_moving_tree",
        true,
        |root, _| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let value =
                std::ffi::CString::new(source.join("nested/fifo").to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(value.as_ptr(), 0o600) }, 0);
            packages::migrate_legacy_pengvi_dir();
            assert!(source.is_dir() && !home.join(".penguin").exists());
        },
    );
}

#[test]
fn dispatch_rejects_writable_source_file_and_directory() {
    isolated(
        "dispatch_rejects_writable_source_file_and_directory",
        true,
        |root, _| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let input = source.join("nested/config");
            fs::set_permissions(&input, fs::Permissions::from_mode(0o666)).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(source.is_dir() && !home.join(".penguin").exists());
            fs::set_permissions(&input, fs::Permissions::from_mode(0o600)).unwrap();
            fs::set_permissions(source.join("nested"), fs::Permissions::from_mode(0o777)).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(source.is_dir() && !home.join(".penguin").exists());
        },
    );
}

#[test]
fn dispatch_never_overwrites_dangling_target_alias_or_regular_file() {
    isolated(
        "dispatch_never_overwrites_dangling_target_alias_or_regular_file",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = legacy(&home);
            let target = home.join(".penguin");
            symlink(outside.join("missing"), &target).unwrap();
            let alias = fs::symlink_metadata(&target).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(
                source.is_dir(),
                "owned migration replaced a dangling target alias"
            );
            assert_eq!(fs::symlink_metadata(&target).unwrap().ino(), alias.ino());
            fs::remove_file(&target).unwrap();
            fs::write(&target, b"target regular file").unwrap();
            let before = fs::metadata(&target).unwrap();
            packages::migrate_legacy_pengvi_dir();
            unchanged(&target, &before, b"target regular file");
            assert!(source.is_dir());
        },
    );
}

#[test]
fn dispatch_rejects_regular_source_and_aliased_home() {
    isolated(
        "dispatch_rejects_regular_source_and_aliased_home",
        true,
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let source = home.join(".pengvi");
            fs::write(&source, b"legacy is a file").unwrap();
            let before = fs::metadata(&source).unwrap();
            packages::migrate_legacy_pengvi_dir();
            unchanged(&source, &before, b"legacy is a file");
            assert!(!home.join(".penguin").exists());
            fs::rename(&home, root.join("retained-home")).unwrap();
            let outside_source = legacy(outside);
            let canary = outside_source.join("nested/config");
            let before = fs::metadata(&canary).unwrap();
            symlink(outside, &home).unwrap();
            packages::migrate_legacy_pengvi_dir();
            let unchanged_alias = fs::symlink_metadata(&home)
                .unwrap()
                .file_type()
                .is_symlink();
            fs::remove_file(&home).unwrap();
            fs::rename(root.join("retained-home"), &home).unwrap();
            unchanged(&canary, &before, b"owned legacy bytes\n");
            assert!(
                unchanged_alias && outside_source.exists() && !outside.join(".penguin").exists()
            );
        },
    );
}

#[test]
#[cfg(not(any(feature = "phase-e-native-harness", feature = "owned-fixture-db")))]
fn product_dispatch_preserves_existing_npm_symlink_migration_behavior() {
    isolated(
        "product_dispatch_preserves_existing_npm_symlink_migration_behavior",
        false,
        |root, outside| {
            let source = legacy(root);
            fs::write(outside.join("bundle"), b"private npm symlink target").unwrap();
            let before = fs::metadata(outside.join("bundle")).unwrap();
            symlink(outside.join("bundle"), source.join("nested/npm-link")).unwrap();
            let alias = fs::symlink_metadata(source.join("nested/npm-link")).unwrap();
            packages::migrate_legacy_pengvi_dir();
            assert!(!source.exists() && root.join(".penguin").is_dir());
            assert_eq!(
                fs::symlink_metadata(root.join(".penguin/nested/npm-link"))
                    .unwrap()
                    .ino(),
                alias.ino()
            );
            unchanged(
                &outside.join("bundle"),
                &before,
                b"private npm symlink target",
            );
        },
    );
}
