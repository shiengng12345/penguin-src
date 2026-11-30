use super::OwnedHomeIo;
use crate::startup::test_support::OwnedFixture;
use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum MigrationCheckpoint {
    BeforeCommit,
    BeforeRename,
    AfterRename,
}

type MigrationCallback = Box<dyn FnMut(MigrationCheckpoint)>;

thread_local! {
    static MIGRATION_HOOK: std::cell::RefCell<Option<MigrationCallback>> =
        std::cell::RefCell::new(None);
}

pub(super) fn migration_checkpoint(point: MigrationCheckpoint) {
    MIGRATION_HOOK.with(|hook| {
        if let Some(callback) = hook.borrow_mut().as_mut() {
            callback(point);
        }
    });
}

struct MigrationHook;
impl MigrationHook {
    fn install(callback: impl FnMut(MigrationCheckpoint) + 'static) -> Self {
        MIGRATION_HOOK.with(|hook| {
            assert!(hook.borrow().is_none());
            *hook.borrow_mut() = Some(Box::new(callback));
        });
        Self
    }
}
impl Drop for MigrationHook {
    fn drop(&mut self) {
        MIGRATION_HOOK.with(|hook| *hook.borrow_mut() = None);
    }
}

fn migration_fixture() -> (
    crate::packages::owned_legacy_migration_tests::Fixture,
    OwnedHomeIo,
) {
    let root = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    io.atomic_write(".pengvi/nested/config", b"retained legacy bytes")
        .unwrap();
    (root, io)
}

#[test]
fn migration_depth_limit_applies_to_source_and_existing_destination() {
    use super::LegacyMigration;
    use crate::packages::owned_legacy_migration_tests::{unchanged, DeepTree, Fixture};
    for existing_destination in [false, true] {
        for depth in [64, 65] {
            let root = Fixture::new();
            let outside = Fixture::new();
            let io = OwnedHomeIo::from_root(root.path()).unwrap();
            let home = root.path().join("home");
            let named = home.join(if existing_destination {
                ".penguin"
            } else {
                ".pengvi"
            });
            let tree = DeepTree::new(&named, depth);
            let canary = outside.path().join("canary");
            fs::write(&canary, b"direct depth outside canary").unwrap();
            let before = fs::metadata(&canary).unwrap();
            let result = io.migrate_legacy_pengvi_dir();
            if depth == 65 {
                assert!(result.is_err(), "depth 65 must return a nonfatal error");
                tree.check_at(&named, false);
                assert!(!home
                    .join(if existing_destination {
                        ".pengvi"
                    } else {
                        ".penguin"
                    })
                    .exists());
            } else if existing_destination {
                assert_eq!(result.unwrap(), LegacyMigration::DestinationExists);
                tree.check_at(&named, false);
            } else {
                assert_eq!(result.unwrap(), LegacyMigration::Migrated);
                tree.check_at(&home.join(".penguin"), true);
                assert!(!named.exists());
            }
            unchanged(&canary, &before, b"direct depth outside canary");
        }
    }
}

#[test]
fn migration_reports_explicit_positive_and_idempotent_outcomes() {
    use super::LegacyMigration;
    let root = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    assert_eq!(
        io.migrate_legacy_pengvi_dir().unwrap(),
        LegacyMigration::SourceAbsent
    );
    io.atomic_write(".pengvi/config", b"real positive").unwrap();
    let before = fs::metadata(root.path().join("home/.pengvi/config")).unwrap();
    assert_eq!(
        io.migrate_legacy_pengvi_dir().unwrap(),
        LegacyMigration::Migrated
    );
    crate::packages::owned_legacy_migration_tests::unchanged(
        &root.path().join("home/.penguin/config"),
        &before,
        b"real positive",
    );
    assert_eq!(
        io.migrate_legacy_pengvi_dir().unwrap(),
        LegacyMigration::DestinationExists
    );
}

#[test]
fn migration_rejects_retained_source_replacement_before_commit() {
    let (root, io) = migration_fixture();
    let source = root.path().join("home/.pengvi");
    let retained = root.path().join("home/retained-source");
    let source_copy = source.clone();
    let retained_copy = retained.clone();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeCommit {
            fs::rename(&source_copy, &retained_copy).unwrap();
            fs::create_dir(&source_copy).unwrap();
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    assert!(result.is_err());
    assert!(source.is_dir() && !root.path().join("home/.penguin").exists());
    assert_eq!(
        fs::read(retained.join("nested/config")).unwrap(),
        b"retained legacy bytes"
    );
}

#[test]
fn migration_rejects_retained_home_replacement_before_commit() {
    let (root, io) = migration_fixture();
    let home = root.path().join("home");
    let retained = root.path().join("retained-home");
    let home_copy = home.clone();
    let retained_copy = retained.clone();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeCommit {
            fs::rename(&home_copy, &retained_copy).unwrap();
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&home_copy)
                .unwrap();
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    assert!(result.is_err());
    assert!(!retained.join(".penguin").exists() && !home.join(".penguin").exists());
    assert_eq!(
        fs::read(retained.join(".pengvi/nested/config")).unwrap(),
        b"retained legacy bytes"
    );
}

#[test]
fn migration_rejects_retained_root_replacement_before_commit() {
    let (root, io) = migration_fixture();
    let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let retained = outside.path().join("retained-root");
    let root_copy = root.path().to_path_buf();
    let retained_copy = retained.clone();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeCommit {
            fs::rename(&root_copy, &retained_copy).unwrap();
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&root_copy)
                .unwrap();
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    let moved = retained.join("home/.penguin").exists();
    let original = fs::read(retained.join("home/.pengvi/nested/config")).unwrap();
    fs::remove_dir(root.path()).unwrap();
    fs::rename(&retained, root.path()).unwrap();
    assert!(result.is_err() && !moved);
    assert_eq!(original, b"retained legacy bytes");
}

#[test]
fn migration_exclusive_commit_rejects_destination_appearing_after_final_check() {
    let (root, io) = migration_fixture();
    let target = root.path().join("home/.penguin");
    let target_copy = target.clone();
    let target_identity = std::sync::Arc::new(std::sync::Mutex::new(None));
    let captured = target_identity.clone();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeRename {
            fs::create_dir(&target_copy).unwrap();
            *captured.lock().unwrap() = Some(fs::metadata(&target_copy).unwrap().ino());
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    assert!(
        result.is_err(),
        "kernel must reject a destination created at commit"
    );
    assert_eq!(
        fs::metadata(&target).unwrap().ino(),
        target_identity.lock().unwrap().unwrap()
    );
    assert!(fs::read_dir(&target).unwrap().next().is_none());
    assert_eq!(
        fs::read(root.path().join("home/.pengvi/nested/config")).unwrap(),
        b"retained legacy bytes"
    );
}

#[test]
fn migration_exclusive_commit_preserves_late_destination_alias() {
    let (root, io) = migration_fixture();
    let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let canary = outside.path().join("canary");
    fs::write(&canary, b"late outside canary").unwrap();
    let before = fs::metadata(&canary).unwrap();
    let target = root.path().join("home/.penguin");
    let target_copy = target.clone();
    let outside_path = outside.path().to_path_buf();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeRename {
            symlink(&outside_path, &target_copy).unwrap();
        }
    });
    assert!(io.migrate_legacy_pengvi_dir().is_err());
    assert!(fs::symlink_metadata(&target)
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(root.path().join("home/.pengvi").is_dir());
    crate::packages::owned_legacy_migration_tests::unchanged(
        &canary,
        &before,
        b"late outside canary",
    );
}

#[test]
fn migration_kernel_rejects_late_source_alias_without_moving_it() {
    let (root, io) = migration_fixture();
    let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let canary = outside.path().join("canary");
    fs::write(&canary, b"late source canary").unwrap();
    let before = fs::metadata(&canary).unwrap();
    let source = root.path().join("home/.pengvi");
    let source_copy = source.clone();
    let outside_path = outside.path().to_path_buf();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeRename {
            fs::rename(&source_copy, source_copy.with_file_name("retained-source")).unwrap();
            symlink(&outside_path, &source_copy).unwrap();
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    crate::packages::owned_legacy_migration_tests::unchanged(
        &canary,
        &before,
        b"late source canary",
    );
    assert!(result.is_err());
    assert!(
        !root.path().join("home/.penguin").exists(),
        "kernel moved a late source alias"
    );
    assert!(fs::symlink_metadata(&source)
        .unwrap()
        .file_type()
        .is_symlink());
}

#[test]
fn migration_same_uid_real_directory_swap_can_commit_then_report_error() {
    let (root, io) = migration_fixture();
    let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let canary = outside.path().join("canary");
    fs::write(&canary, b"same uid limitation outside canary").unwrap();
    let canary_before = fs::metadata(&canary).unwrap();
    let source = root.path().join("home/.pengvi");
    let original_file = fs::metadata(source.join("nested/config")).unwrap();
    let source_copy = source.clone();
    let replacement_identity = std::sync::Arc::new(std::sync::Mutex::new(None));
    let captured = replacement_identity.clone();
    let _hook = MigrationHook::install(move |point| {
        if point == MigrationCheckpoint::BeforeRename {
            fs::rename(&source_copy, source_copy.with_file_name("retained-source")).unwrap();
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&source_copy)
                .unwrap();
            fs::write(
                source_copy.join("marker"),
                b"same uid substituted directory",
            )
            .unwrap();
            *captured.lock().unwrap() = Some(fs::metadata(&source_copy).unwrap().ino());
        }
    });
    let result = io.migrate_legacy_pengvi_dir();
    assert!(
        result.is_err(),
        "retained source binding must reject a committed substitution"
    );
    let target = root.path().join("home/.penguin");
    assert_eq!(
        fs::metadata(&target).unwrap().ino(),
        replacement_identity.lock().unwrap().unwrap()
    );
    assert_eq!(
        fs::read(target.join("marker")).unwrap(),
        b"same uid substituted directory"
    );
    assert!(!source.exists());
    crate::packages::owned_legacy_migration_tests::unchanged(
        &root.path().join("home/retained-source/nested/config"),
        &original_file,
        b"retained legacy bytes",
    );
    crate::packages::owned_legacy_migration_tests::unchanged(
        &canary,
        &canary_before,
        b"same uid limitation outside canary",
    );
    eprintln!("PLATFORM_LIMITATION: same-UID real-directory substitution at the last syscall gap committed a migration and returned Err; no rollback; synthetic outside canary unchanged");
}

#[test]
fn migration_rejects_unsafe_existing_destination_before_idempotent_noop() {
    let (root, io) = migration_fixture();
    let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
    let canary = outside.path().join("canary");
    fs::write(&canary, b"unsafe destination canary").unwrap();
    let target = root.path().join("home/.penguin");
    symlink(outside.path(), &target).unwrap();
    assert!(io.migrate_legacy_pengvi_dir().is_err());
    fs::remove_file(&target).unwrap();
    fs::create_dir(&target).unwrap();
    fs::hard_link(&canary, target.join("alias")).unwrap();
    let before = fs::metadata(&canary).unwrap();
    assert!(io.migrate_legacy_pengvi_dir().is_err());
    crate::packages::owned_legacy_migration_tests::unchanged(
        &canary,
        &before,
        b"unsafe destination canary",
    );
    assert!(root.path().join("home/.pengvi").is_dir());
}

#[test]
fn migration_rejects_descendant_substitution_and_new_entry_before_commit() {
    for substitute in [true, false] {
        let (root, io) = migration_fixture();
        let directory = root.path().join("home/.pengvi/nested");
        let _hook = MigrationHook::install(move |point| {
            if point == MigrationCheckpoint::BeforeCommit {
                if substitute {
                    fs::rename(directory.join("config"), directory.join("retained-file")).unwrap();
                    fs::write(directory.join("config"), b"substituted bytes").unwrap();
                } else {
                    fs::write(directory.join("new-entry"), b"unexpected owned bytes").unwrap();
                }
            }
        });
        assert!(io.migrate_legacy_pengvi_dir().is_err());
        assert!(
            root.path().join("home/.pengvi").is_dir()
                && !root.path().join("home/.penguin").exists()
        );
    }
}

#[test]
fn migration_postcommit_rechecks_root_home_and_destination_bindings() {
    for binding in ["root", "home", "destination"] {
        let (root, io) = migration_fixture();
        let outside = crate::packages::owned_legacy_migration_tests::Fixture::new();
        let original = match binding {
            "root" => root.path().to_path_buf(),
            "home" => root.path().join("home"),
            _ => root.path().join("home/.penguin"),
        };
        let retained = outside.path().join("retained");
        let original_copy = original.clone();
        let retained_copy = retained.clone();
        let _hook = MigrationHook::install(move |point| {
            if point == MigrationCheckpoint::AfterRename {
                fs::rename(&original_copy, &retained_copy).unwrap();
                fs::DirBuilder::new()
                    .mode(0o700)
                    .create(&original_copy)
                    .unwrap();
            }
        });
        let result = io.migrate_legacy_pengvi_dir();
        fs::remove_dir(&original).unwrap();
        fs::rename(&retained, &original).unwrap();
        assert!(result.is_err(), "postcommit accepted replaced {binding}");
        assert_eq!(
            fs::read(root.path().join("home/.penguin/nested/config")).unwrap(),
            b"retained legacy bytes"
        );
    }
}

#[test]
fn rejects_lexical_escapes_before_creating_any_entries() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    for path in [
        "",
        "/absolute",
        "../escape",
        "a/../escape",
        "./entry",
        "a//entry",
        "a/",
        "a\\entry",
        "a\0entry",
    ] {
        assert!(io.ensure_dir(path).is_err());
        assert!(io.atomic_write(path, b"fixture").is_err());
        assert!(io.read(path).is_err());
        assert!(io.remove_file(path).is_err());
        assert!(io.remove_tree(path).is_err());
    }
    assert!(fs::read_dir(root.path().join("home"))
        .unwrap()
        .next()
        .is_none());
}

#[test]
fn atomic_replacement_is_private_and_does_not_leave_temporary_entries() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    io.atomic_write(".penguin/grpc/.npmrc", b"first\n").unwrap();
    io.atomic_write(".penguin/grpc/.npmrc", b"second\n")
        .unwrap();
    assert_eq!(
        io.read_text(".penguin/grpc/.npmrc").unwrap(),
        Some("second\n".into())
    );
    let target = root.path().join("home/.penguin/grpc/.npmrc");
    let metadata = fs::metadata(target).unwrap();
    assert_eq!(metadata.mode() & 0o777, 0o600);
    assert_eq!(metadata.nlink(), 1);
    assert_eq!(io.files(".penguin").unwrap(), [".penguin/grpc/.npmrc"]);
    io.remove_file(".penguin/grpc/.npmrc").unwrap();
    assert!(io.read(".penguin/grpc/.npmrc").unwrap().is_none());
    io.remove_tree(".penguin").unwrap();
    assert!(!root.path().join("home/.penguin").exists());
}

#[test]
fn rejects_fifo_directory_invalid_utf8_and_oversized_input() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    let path = root.path().join("home/input");
    let name = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    assert!(io.read("input").is_err());
    assert!(io.atomic_write("input", b"fixture").is_err());
    assert!(io.remove_file("input").is_err());
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(io.read("input").is_err());
    assert!(io.atomic_write("input", b"fixture").is_err());
    fs::remove_dir(&path).unwrap();
    fs::write(&path, [0xff]).unwrap();
    assert!(io.read_text("input").is_err());
    fs::write(&path, vec![b'x'; 8 * 1024 * 1024 + 1]).unwrap();
    assert!(io.read("input").is_err());
}

#[test]
fn rejects_writable_files_and_intermediate_directories() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    io.atomic_write("dir/input", b"fixture").unwrap();
    let path = root.path().join("home/dir/input");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
    assert!(io.read("dir/input").is_err());
    assert!(io.atomic_write("dir/input", b"changed").is_err());
    assert!(io.remove_file("dir/input").is_err());
    assert_eq!(fs::read(&path).unwrap(), b"fixture");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(
        root.path().join("home/dir"),
        fs::Permissions::from_mode(0o777),
    )
    .unwrap();
    assert!(io.read("dir/input").is_err());
    assert!(io.atomic_write("dir/new", b"fixture").is_err());
    assert!(io.files("dir").is_err());
    assert!(!root.path().join("home/dir/new").exists());
}

#[test]
fn rejects_hardlinked_targets_before_read_write_or_delete() {
    let root = OwnedFixture::new();
    let outside = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    let marker = outside.path().join("canary");
    fs::write(&marker, b"outside fixture").unwrap();
    fs::hard_link(&marker, root.path().join("home/alias")).unwrap();
    let before = fs::metadata(&marker).unwrap();
    assert!(io.read("alias").is_err());
    assert!(io.atomic_write("alias", b"changed").is_err());
    assert!(io.remove_file("alias").is_err());
    let after = fs::metadata(&marker).unwrap();
    assert_eq!(fs::read(marker).unwrap(), b"outside fixture");
    assert_eq!(
        (before.nlink(), before.mtime(), before.mtime_nsec()),
        (after.nlink(), after.mtime(), after.mtime_nsec())
    );
}

#[test]
fn rejects_parent_alias_before_creating_or_listing_outside_entries() {
    let root = OwnedFixture::new();
    let outside = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    symlink(outside.path(), root.path().join("home/alias")).unwrap();
    assert!(io.ensure_dir("alias/new").is_err());
    assert!(io.atomic_write("alias/new", b"fixture").is_err());
    assert!(io.files("alias").is_err());
    assert!(io.remove_tree("alias").is_err());
    assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
}

#[test]
fn retained_home_handle_rejects_replacement_between_operations() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    io.atomic_write("input", b"original").unwrap();
    let home = root.path().join("home");
    let moved = root.path().join("moved-home");
    fs::rename(&home, &moved).unwrap();
    fs::create_dir(&home).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    let read = io.read("input");
    let write = io.atomic_write("new", b"fixture");
    let remove = io.remove_file("input");
    let created = home.join("new").exists();
    let original = fs::read(moved.join("input")).unwrap();
    fs::remove_dir_all(&home).unwrap();
    fs::rename(&moved, &home).unwrap();
    assert!(read.is_err() && write.is_err() && remove.is_err());
    assert!(!created);
    assert_eq!(original, b"original");
}

#[test]
fn retained_root_handle_rejects_replacement_between_operations() {
    let root = OwnedFixture::new();
    let io = OwnedHomeIo::from_root(root.path()).unwrap();
    let moved = root
        .path()
        .with_file_name(format!("penguin-phase-e-moved-{}", uuid::Uuid::new_v4()));
    fs::rename(root.path(), &moved).unwrap();
    fs::create_dir(root.path()).unwrap();
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let result = io.atomic_write("input", b"fixture");
    let created = moved.join("home/input").exists();
    fs::remove_dir(root.path()).unwrap();
    fs::rename(&moved, root.path()).unwrap();
    assert!(result.is_err());
    assert!(!created);
}
