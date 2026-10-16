//! Exercise the actual package/registry commands in isolated child processes.
//! The parent never changes HOME or the fixture-root environment of other tests.
use crate::{app_paths, packages, registry, startup::test_support::OwnedFixture};
use std::fs;
use std::os::unix::fs::{symlink, MetadataExt};
use std::path::Path;

fn isolated(name: &str, body: impl FnOnce(&Path, &Path)) {
    const CHILD: &str = "PENGUIN_OWNED_PACKAGE_TEST_CHILD";
    const OUTSIDE: &str = "PENGUIN_OWNED_PACKAGE_TEST_OUTSIDE";
    if std::env::var_os(CHILD).is_some() {
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap();
        let outside = std::env::var_os(OUTSIDE).unwrap();
        body(Path::new(&root), Path::new(&outside));
        return;
    }
    let root = OwnedFixture::new();
    let outside = OwnedFixture::new();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("owned_packages_tests::{name}"),
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .env(OUTSIDE, outside.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "owned command probe {name} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn scaffold(root: &Path, protocol: &str) -> std::path::PathBuf {
    let home = app_paths::owned_home_at(root).unwrap();
    let base = home.join(".penguin").join(protocol);
    fs::create_dir_all(&base).unwrap();
    base
}

fn registry_write() -> Result<String, String> {
    registry::write_registry_npmrc(
        "https://registry.fixture.invalid/npm/".into(),
        "fixture-user".into(),
        "fixture-password".into(),
    )
}

fn unchanged(path: &Path, before: &fs::Metadata, bytes: &[u8]) {
    let after = fs::metadata(path).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert_eq!(
        (
            before.dev(),
            before.ino(),
            before.len(),
            before.mtime(),
            before.mtime_nsec()
        ),
        (
            after.dev(),
            after.ino(),
            after.len(),
            after.mtime(),
            after.mtime_nsec()
        )
    );
}

#[test]
fn rejects_protocol_paths_before_creating_or_reading_outside_files() {
    isolated(
        "rejects_protocol_paths_before_creating_or_reading_outside_files",
        |root, outside| {
            for protocol in [
                "",
                "../escape",
                "grpc/../sdk",
                "/tmp",
                "grpc\\sdk",
                "GRPC",
                outside.to_str().unwrap(),
            ] {
                assert!(
                    packages::get_packages_dir(protocol.into()).is_err(),
                    "accepted protocol {protocol}"
                );
                assert!(packages::ensure_packages_dir(protocol.into()).is_err());
                assert!(packages::list_installed_packages(protocol.into()).is_err());
                assert!(packages::read_package_bundle(protocol.into(), "fixture".into()).is_err());
            }
            assert!(!root.join("escape").exists());
            assert!(fs::read_dir(outside).unwrap().next().is_none());
        },
    );
}

#[test]
fn rejects_absolute_and_traversing_package_names() {
    isolated(
        "rejects_absolute_and_traversing_package_names",
        |root, outside| {
            let base = scaffold(root, "grpc");
            fs::create_dir_all(outside.join("dist")).unwrap();
            fs::write(outside.join("dist/bundle.esm.js"), b"outside bundle").unwrap();
            fs::create_dir(base.join("node_modules")).unwrap();
            for name in [
                outside.to_str().unwrap(),
                "../..",
                "@snsoft/../../..",
                "@scope",
                "scope/name",
                "@scope//name",
                "name\\other",
                ".",
                "..",
            ] {
                assert!(
                    packages::read_package_bundle("grpc".into(), name.into()).is_err(),
                    "accepted package {name}"
                );
            }
        },
    );
}

#[test]
fn ensure_rejects_global_npmrc_symlink() {
    isolated("ensure_rejects_global_npmrc_symlink", |root, outside| {
        let home = app_paths::owned_home_at(root).unwrap();
        let marker = outside.join("canary");
        fs::write(&marker, b"outside registry").unwrap();
        let before = fs::metadata(&marker).unwrap();
        symlink(&marker, home.join(".npmrc")).unwrap();
        assert!(packages::ensure_packages_dir("grpc".into()).is_err());
        unchanged(&marker, &before, b"outside registry");
    });
}

#[test]
fn ensure_rejects_local_npmrc_symlink_without_overwriting_canary() {
    isolated(
        "ensure_rejects_local_npmrc_symlink_without_overwriting_canary",
        |root, outside| {
            let base = scaffold(root, "grpc");
            fs::write(root.join("home/.npmrc"), b"owned registry").unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"outside registry").unwrap();
            let before = fs::metadata(&marker).unwrap();
            symlink(&marker, base.join(".npmrc")).unwrap();
            let result = packages::ensure_packages_dir("grpc".into());
            unchanged(&marker, &before, b"outside registry");
            assert!(result.is_err());
        },
    );
}

#[test]
fn ensure_rejects_package_json_symlink() {
    isolated("ensure_rejects_package_json_symlink", |root, outside| {
        let base = scaffold(root, "grpc");
        let marker = outside.join("package.json");
        fs::write(&marker, b"{}").unwrap();
        symlink(&marker, base.join("package.json")).unwrap();
        assert!(packages::ensure_packages_dir("grpc".into()).is_err());
    });
}

#[test]
fn registry_write_rejects_global_npmrc_symlink() {
    isolated(
        "registry_write_rejects_global_npmrc_symlink",
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"outside registry").unwrap();
            let before = fs::metadata(&marker).unwrap();
            symlink(&marker, home.join(".npmrc")).unwrap();
            assert!(registry_write().is_err());
            unchanged(&marker, &before, b"outside registry");
            assert!(fs::symlink_metadata(home.join(".npmrc"))
                .unwrap()
                .file_type()
                .is_symlink());
        },
    );
}

#[test]
fn registry_read_rejects_external_npmrc_credentials() {
    isolated(
        "registry_read_rejects_external_npmrc_credentials",
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"@snsoft:registry=https://registry.fixture.invalid/npm/\n//registry.fixture.invalid/npm/:_auth=Zml4dHVyZS11c2VyOmZpeHR1cmUtcGFzc3dvcmQ=\n").unwrap();
            symlink(&marker, home.join(".npmrc")).unwrap();
            assert!(registry::read_registry_connection().is_none());
            assert_eq!(
                serde_json::to_value(registry::read_registry_npmrc_status().unwrap()).unwrap()
                    ["configured"],
                false
            );
        },
    );
}

#[test]
fn registry_uses_unique_temp_file_and_preserves_old_temp_alias() {
    isolated(
        "registry_uses_unique_temp_file_and_preserves_old_temp_alias",
        |root, outside| {
            let home = app_paths::owned_home_at(root).unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"outside temporary file").unwrap();
            let before = fs::metadata(&marker).unwrap();
            symlink(&marker, home.join(".npmrc.tmp")).unwrap();
            registry_write().unwrap();
            unchanged(&marker, &before, b"outside temporary file");
            assert!(fs::symlink_metadata(home.join(".npmrc.tmp"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                fs::metadata(home.join(".npmrc")).unwrap().mode() & 0o777,
                0o600
            );
        },
    );
}

#[test]
fn bundle_rejects_parent_symlink() {
    isolated("bundle_rejects_parent_symlink", |root, outside| {
        let base = scaffold(root, "grpc");
        fs::create_dir(base.join("node_modules")).unwrap();
        fs::create_dir(outside.join("dist")).unwrap();
        fs::write(outside.join("dist/bundle.js"), b"outside bundle").unwrap();
        symlink(outside, base.join("node_modules/fixture")).unwrap();
        assert!(packages::read_package_bundle("grpc".into(), "fixture".into()).is_err());
    });
}

#[test]
fn bundle_rejects_final_symlink_and_hardlink() {
    isolated(
        "bundle_rejects_final_symlink_and_hardlink",
        |root, outside| {
            let base = scaffold(root, "grpc");
            let dist = base.join("node_modules/fixture/dist");
            fs::create_dir_all(&dist).unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"outside bundle").unwrap();
            symlink(&marker, dist.join("bundle.esm.js")).unwrap();
            assert!(packages::read_package_bundle("grpc".into(), "fixture".into()).is_err());
            fs::remove_file(dist.join("bundle.esm.js")).unwrap();
            fs::hard_link(&marker, dist.join("bundle.esm.js")).unwrap();
            assert!(packages::read_package_bundle("grpc".into(), "fixture".into()).is_err());
        },
    );
}

#[test]
fn list_rejects_malformed_dependency_names() {
    isolated("list_rejects_malformed_dependency_names", |root, _| {
        let base = scaffold(root, "grpc");
        fs::create_dir(base.join("node_modules")).unwrap();
        fs::write(
            base.join("package.json"),
            b"{\"dependencies\":{\"@snsoft/../../escape\":\"1\"}}",
        )
        .unwrap();
        assert!(packages::list_installed_packages("grpc".into()).is_err());
    });
}

#[test]
fn clear_rejects_aliased_tree_without_touching_outside_files() {
    isolated(
        "clear_rejects_aliased_tree_without_touching_outside_files",
        |root, outside| {
            for protocol in ["grpc-web", "grpc", "sdk"] {
                scaffold(root, protocol);
            }
            let marker = outside.join("canary");
            fs::write(&marker, b"outside package").unwrap();
            let before = fs::metadata(&marker).unwrap();
            let link = root.join("home/.penguin/grpc-web/node_modules");
            symlink(outside, &link).unwrap();
            let result = packages::clear_all_packages();
            unchanged(&marker, &before, b"outside package");
            assert!(result.is_err());
            assert!(fs::symlink_metadata(link).unwrap().file_type().is_symlink());
        },
    );
}

#[test]
fn clear_preflights_hardlinks_before_deleting_owned_entries() {
    isolated(
        "clear_preflights_hardlinks_before_deleting_owned_entries",
        |root, outside| {
            for protocol in ["grpc-web", "grpc", "sdk"] {
                scaffold(root, protocol);
            }
            let modules = root.join("home/.penguin/grpc-web/node_modules");
            fs::create_dir_all(modules.join("nested")).unwrap();
            fs::write(modules.join("owned.txt"), b"owned package").unwrap();
            let marker = outside.join("canary");
            fs::write(&marker, b"outside package").unwrap();
            fs::hard_link(&marker, modules.join("nested/alias")).unwrap();
            assert!(packages::clear_all_packages().is_err());
            assert_eq!(
                fs::read(modules.join("owned.txt")).unwrap(),
                b"owned package"
            );
            assert_eq!(fs::metadata(&marker).unwrap().nlink(), 2);
        },
    );
}

#[test]
fn owned_registry_and_package_commands_preserve_normal_data_behavior() {
    isolated(
        "owned_registry_and_package_commands_preserve_normal_data_behavior",
        |root, _| {
            registry_write().unwrap();
            let home = root.join("home");
            let global = fs::read(home.join(".npmrc")).unwrap();
            assert_eq!(
                serde_json::to_value(registry::read_registry_npmrc_status().unwrap()).unwrap()
                    ["configured"],
                true
            );
            for protocol in ["grpc-web", "grpc", "sdk"] {
                let base = home.join(".penguin").join(protocol);
                assert_eq!(fs::read(base.join(".npmrc")).unwrap(), global);
                let before = fs::metadata(base.join(".npmrc"))
                    .unwrap()
                    .modified()
                    .unwrap();
                packages::ensure_packages_dir(protocol.into()).unwrap();
                assert_eq!(
                    fs::metadata(base.join(".npmrc"))
                        .unwrap()
                        .modified()
                        .unwrap(),
                    before
                );
            }
            let base = home.join(".penguin/sdk");
            let dist = base.join("node_modules/@snsoft/fixture/dist");
            fs::create_dir_all(dist.join("interfaces")).unwrap();
            fs::create_dir_all(dist.join("utils")).unwrap();
            fs::write(
                base.join("package.json"),
                b"{\"dependencies\":{\"@snsoft/fixture\":\"1\"}}",
            )
            .unwrap();
            fs::write(
                dist.parent().unwrap().join("package.json"),
                b"{\"version\":\"1.2.3\"}",
            )
            .unwrap();
            fs::write(dist.join("fixture.d.ts"), b"declare class Fixture {}").unwrap();
            fs::write(
                dist.join("interfaces/request.d.ts"),
                b"interface Request {}",
            )
            .unwrap();
            fs::write(
                dist.join("utils/helper.d.ts"),
                b"declare const helper: any;",
            )
            .unwrap();
            fs::write(dist.join("index.d.ts"), b"export {};").unwrap();
            fs::write(dist.join("bundle.esm.js"), b"export const fixture = 1;").unwrap();
            let installed = packages::list_installed_packages("sdk".into()).unwrap();
            assert_eq!(installed.len(), 1);
            assert_eq!(installed[0].version, "1.2.3");
            let mut names: Vec<_> = installed[0]
                .protos
                .iter()
                .map(|p| p.name.as_str())
                .collect();
            names.sort();
            assert_eq!(names, ["fixture.d.ts", "interfaces/request.d.ts"]);
            assert_eq!(
                packages::read_package_bundle("sdk".into(), "@snsoft/fixture".into()).unwrap(),
                "export const fixture = 1;"
            );
            fs::remove_file(home.join(".npmrc")).unwrap();
            packages::ensure_packages_dir("sdk".into()).unwrap();
            assert!(!base.join(".npmrc").exists());
            packages::clear_all_packages().unwrap();
            assert!(!base.join("node_modules").exists());
        },
    );
}

#[test]
#[cfg(target_os = "linux")]
fn owned_home_rejects_non_utf8_root_before_creation() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::PermissionsExt;
    let root = std::env::temp_dir().join(OsString::from_vec(
        format!(
            "penguin-phase-e-nonutf8-{}-{}-",
            std::process::id(),
            uuid::Uuid::new_v4()
        )
        .into_bytes()
        .into_iter()
        .chain([0xff])
        .collect(),
    ));
    fs::create_dir(&root).unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let result = app_paths::owned_home_at(&root);
    let created = root.join("home").exists();
    fs::remove_dir_all(&root).unwrap();
    assert!(result.is_err());
    assert!(!created);
}
