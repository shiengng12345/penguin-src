use super::*;

/// A fresh private folder under the OS temp dir (never the real home), removed when dropped.
struct TempDir(std::path::PathBuf);
impl TempDir {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("penguin-terms-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn an_accepted_person_is_remembered_with_the_current_version() {
    let dir = TempDir::new();
    let mut users = load(&dir.0);
    assert!(current(&users, "ou_a").is_none());
    let record = accept_into(&mut users, "ou_a", Some("张三".into()), 42);
    write_file(&dir.0, &users).unwrap();
    let back = load(&dir.0);
    assert_eq!(current(&back, "ou_a"), Some(&record));
    assert_eq!(record.terms_version, TERMS_VERSION);
    assert_eq!(record.accepted_at, 42);
    assert_eq!(record.app_version, env!("CARGO_PKG_VERSION"));
}

#[test]
fn another_person_on_the_same_mac_is_not_accepted() {
    let mut users = Users::new();
    accept_into(&mut users, "ou_a", None, 1);
    assert!(current(&users, "ou_b").is_none());
    accept_into(&mut users, "ou_b", None, 2);
    assert!(current(&users, "ou_a").is_some(), "accepting keeps the others");
}

#[test]
fn a_new_terms_version_asks_again() {
    let mut users = Users::new();
    accept_into(&mut users, "ou_a", None, 1);
    users.get_mut("ou_a").unwrap().terms_version = "2026-01".into();
    assert!(current(&users, "ou_a").is_none());
    accept_into(&mut users, "ou_a", None, 2);
    assert!(current(&users, "ou_a").is_some());
}

/// The acceptance text changed on 2026-12-23 (Vault values may reach the AI when the owner allows it).
#[test]
fn the_2026_12_acceptance_is_asked_again() {
    let mut users = Users::new();
    accept_into(&mut users, "ou_a", None, 1);
    users.get_mut("ou_a").unwrap().terms_version = "2026-12".into();
    assert!(current(&users, "ou_a").is_none());
}

#[cfg(unix)]
#[test]
fn the_file_is_private_and_a_shared_one_is_ignored() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    let mut users = Users::new();
    accept_into(&mut users, "ou_a", None, 1);
    write_file(&dir.0, &users).unwrap();
    let path = dir.0.join(FILE);
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(std::fs::read_dir(&dir.0).unwrap().count() == 1, "no temp file left behind");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load(&dir.0).is_empty(), "a file others can read or write is not trusted");
    std::fs::write(&path, "not json").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(load(&dir.0).is_empty());
}

#[test]
fn tests_never_use_the_real_home() {
    let home = dir().unwrap();
    // The account's real home, not $HOME (a sandboxed run points $HOME at a temp folder on purpose).
    let real = crate::app_paths::real_home().expect("real home");
    assert!(!home.starts_with(real.join(".penguin")), "{home:?}");
}

#[test]
fn the_rule_needs_a_signed_in_person_with_a_record() {
    force_for_tests(None);
    assert!(!accepted_for(None));
    assert!(!accepted_for(Some("ou_nobody_accepted_this")));
    force_for_tests(Some(false));
    assert!(!accepted());
    force_for_tests(Some(true));
    assert!(accepted());
}

#[test]
fn an_ai_call_cannot_accept_or_read() {
    // The commands refuse inside a bridge call (the AI never accepts for the person).
    assert!(crate::ai_bridge::registry::manifest()["aiForbiddenCommands"].as_array().unwrap().iter().any(|c| c == "terms_accept"));
}
