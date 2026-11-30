use super::*;

fn v(text: &str) -> Version {
    Version::parse(text).unwrap()
}

/// A fresh private folder, removed when dropped.
struct TempDir(std::path::PathBuf);
impl TempDir {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("penguin-update-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn state(current: &str, required: Option<&str>) -> State {
    State { current: v(current), required: required.map(v), ..State::default() }
}

#[test]
fn a_newer_version_is_required_and_blocks() {
    let mut s = state("1.16.0", None);
    apply_check(&mut s, &Check::Found { version: "1.17.0".into() }, 10).unwrap();
    assert_eq!(s.required, Some(v("1.17.0")));
    assert!(blocks(true, &s));
    assert_eq!(s.last_check_ok, Some(true));
    assert_eq!(s.last_check_at, Some(10));
}

#[test]
fn the_same_or_an_older_version_never_blocks() {
    // Build metadata never makes a version newer (SemVer precedence), as in the window and the MCP.
    for remote in ["1.16.0", "1.15.9", "1.16.0-beta.1", "0.9.0", "1.16.0+build.2"] {
        let mut s = state("1.16.0", None);
        apply_check(&mut s, &Check::Found { version: remote.into() }, 1).unwrap();
        assert_eq!(s.required, None, "{remote}");
        assert!(!blocks(true, &s), "{remote}");
    }
    // SemVer, never text: "1.16.10" is newer than "1.16.9".
    let mut s = state("1.16.9", None);
    apply_check(&mut s, &Check::Found { version: "1.16.10".into() }, 1).unwrap();
    assert!(blocks(true, &s));
}

#[test]
fn a_withdrawn_version_clears_the_requirement() {
    let mut s = state("1.16.0", Some("1.17.0"));
    apply_check(&mut s, &Check::None, 5).unwrap();
    assert_eq!(s.required, None);
    let mut s = state("1.16.0", Some("1.17.0"));
    apply_check(&mut s, &Check::Found { version: "1.16.0".into() }, 5).unwrap();
    assert_eq!(s.required, None);
    // Replaced by a lower but still newer version: that one is required now.
    let mut s = state("1.16.0", Some("1.17.1"));
    apply_check(&mut s, &Check::Found { version: "1.17.0".into() }, 5).unwrap();
    assert_eq!(s.required, Some(v("1.17.0")));
}

#[test]
fn a_failed_check_keeps_what_was_seen() {
    let mut s = state("1.16.0", None);
    apply_check(&mut s, &Check::Failed, 7).unwrap();
    assert_eq!(s.required, None);
    assert!(!blocks(true, &s));
    assert_eq!(s.last_check_ok, Some(false));
    let mut s = state("1.16.0", Some("1.17.0"));
    apply_check(&mut s, &Check::Failed, 7).unwrap();
    assert!(blocks(true, &s));
}

#[test]
fn a_bad_version_text_is_refused_and_changes_nothing() {
    let mut s = state("1.16.0", Some("1.17.0"));
    assert!(apply_check(&mut s, &Check::Found { version: "latest".into() }, 1).is_err());
    assert!(apply_check(&mut s, &Check::Found { version: "vv1.18.0".into() }, 1).is_err());
    assert_eq!(s.required, Some(v("1.17.0")));
}

#[test]
fn off_builds_never_block() {
    let s = state("1.16.0", Some("1.17.0"));
    assert!(!blocks(false, &s));
}

#[cfg(unix)]
#[test]
fn the_requirement_survives_a_restart_until_installed() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    let mut s = state("1.16.0", None);
    apply_check(&mut s, &Check::Found { version: "1.17.0".into() }, 1).unwrap();
    write_file(dir.path(), &file_body(true, &s, 1)).unwrap();
    let mode = std::fs::metadata(dir.path().join(FILE)).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);

    // Offline restart, same version: still required.
    let again = load(dir.path(), v("1.16.0"));
    assert_eq!(again.required, Some(v("1.17.0")));
    assert!(blocks(true, &again));
    // Restarted as the new version: met, cleared.
    let updated = load(dir.path(), v("1.17.0"));
    assert_eq!(updated.required, None);
}

#[cfg(unix)]
#[test]
fn a_file_others_can_write_is_not_trusted() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    let path = dir.path().join(FILE);
    std::fs::write(&path, r#"{"version":1,"required":"9.0.0"}"#).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
    assert_eq!(load(dir.path(), v("1.16.0")).required, None);
    // Garbage: nothing remembered.
    std::fs::write(&path, "{").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(load(dir.path(), v("1.16.0")).required, None);
}

#[test]
fn the_phase_takes_only_known_words() {
    let mut s = state("1.16.0", Some("1.17.0"));
    apply_phase(&mut s, "downloading", Some(10), Some(100)).unwrap();
    assert_eq!(s.phase, "downloading");
    assert_eq!(s.downloaded, Some(10));
    assert!(apply_phase(&mut s, "rm -rf", None, None).is_err());
    assert_eq!(s.phase, "downloading");
}

#[test]
fn the_file_says_what_the_mcp_needs_and_nothing_else() {
    let s = state("1.16.0", Some("1.17.0"));
    let body = file_body(true, &s, 42);
    let mut keys: Vec<_> = body.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["current", "downloaded", "enabled", "lastCheckAt", "lastCheckOk", "phase", "pid", "required", "total", "updatedAt", "version"]);
    assert_eq!(body["required"], "1.17.0");
    assert_eq!(body["current"], "1.16.0");
}

#[test]
fn the_bridge_refuses_with_update_required() {
    let error = crate::ai_bridge::BridgeError::update_required();
    assert_eq!(error.code, "UPDATE_REQUIRED");
    assert!(error.retryable);
}

#[test]
fn running_work_is_listed_while_it_runs() {
    let before = busy::list().iter().find(|b| b.kind == "test_work").map_or(0, |b| b.count);
    let one = busy::hold("test_work");
    let two = busy::hold("test_work");
    let listed = busy::list().into_iter().find(|b| b.kind == "test_work").unwrap();
    assert_eq!(listed.count, before + 2);
    drop(one);
    drop(two);
    assert_eq!(busy::list().iter().find(|b| b.kind == "test_work").map_or(0, |b| b.count), before);
}
