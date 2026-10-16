// Secrets adapter — platform secure credential store by default.
//
// The Pulsar panel specification requires desktop credentials to use the
// system secure store. The earlier SQLite implementation avoided macOS
// development prompts but put bearer tokens in plaintext app_kv; that was a
// product-security regression, not an acceptable Phase A trade-off. A fresh
// unsigned/dev build may ask macOS for keychain access once; the app must not
// silently downgrade to plaintext to avoid that prompt.

#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex;
use std::sync::OnceLock;

/// Adapter trait — every secret operation goes through this so tests can
/// inject a deterministic backend without touching the user's credential
/// store.
pub trait KeychainAdapter: Send + Sync {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String>;
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    /// Removes the entry entirely — a later `get` must report absence
    /// (`Ok(None)`), not `Ok(Some(""))`). Deleting an entry that was never
    /// saved (or was already deleted) is not an error.
    fn delete(&self, service: &str, account: &str) -> Result<(), String>;
}

/// In-memory mock for unit tests. Production never sees this.
#[cfg(test)]
pub struct MockKeychain {
    items: Mutex<HashMap<String, String>>,
}

#[cfg(test)]
impl MockKeychain {
    pub fn new() -> Self {
        Self {
            items: Mutex::new(HashMap::new()),
        }
    }

    fn key(service: &str, account: &str) -> String {
        format!("{}::{}", service, account)
    }
}

#[cfg(test)]
impl Default for MockKeychain {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
impl KeychainAdapter for MockKeychain {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
        let mut items = self.items.lock().map_err(|e| e.to_string())?;
        items.insert(Self::key(service, account), plaintext.to_string());
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let items = self.items.lock().map_err(|e| e.to_string())?;
        Ok(items.get(&Self::key(service, account)).cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        let mut items = self.items.lock().map_err(|e| e.to_string())?;
        items.remove(&Self::key(service, account));
        Ok(())
    }
}

/// Platform-backed secure credentials. The implementation is compiled only
/// for OSes where the selected `keyring` backend is wired in. Unsupported
/// targets return an explicit error instead of falling back to plaintext.
pub struct SystemKeychain;

impl SystemKeychain {
    pub fn new() -> Self {
        Self
    }

    /// Legacy releases stored secrets under this key in app_kv. We keep the
    /// exact lookup only as a one-time migration path: after a successful
    /// secure-store write the plaintext row is deleted.
    fn legacy_key(service: &str, account: &str) -> String {
        format!("rest:secret:{service}::{account}")
    }
}

/// Delete the legacy value only after a secure-store write has been read back
/// and compared. Keeping this tiny operation separate makes the retry
/// contract explicit: if deletion fails, the caller returns the error and a
/// later secure read invokes the same cleanup again.
fn cleanup_legacy_after_secure_read(
    delete_legacy: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    delete_legacy()
}

fn migrate_legacy_value(
    legacy: Option<String>,
    save_secure: impl FnOnce(&str) -> Result<(), String>,
    read_secure: impl FnOnce() -> Result<Option<String>, String>,
    delete_legacy: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    let Some(value) = legacy else {
        return Ok(None);
    };

    // The ordering is security-critical: never delete the only known copy
    // until the platform credential store has accepted and returned the exact
    // value. This closes the crash/corrupt-write window in migration.
    save_secure(&value)?;
    let stored = read_secure()?
        .ok_or_else(|| "secure credential write could not be verified".to_string())?;
    if stored != value {
        return Err("secure credential write verification did not match".to_string());
    }
    cleanup_legacy_after_secure_read(delete_legacy)?;
    Ok(Some(value))
}

fn read_secure_or_migrate(
    secure_value: Result<Option<String>, String>,
    read_legacy: impl FnOnce() -> Result<Option<String>, String>,
    save_secure: impl FnOnce(&str) -> Result<(), String>,
    read_secure: impl FnOnce() -> Result<Option<String>, String>,
    delete_legacy: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    match secure_value? {
        Some(value) => {
            // This is also the retry path after a previous migration wrote the
            // secure entry but could not remove app_kv.
            cleanup_legacy_after_secure_read(delete_legacy)?;
            Ok(Some(value))
        }
        None => migrate_legacy_value(read_legacy()?, save_secure, read_secure, delete_legacy),
    }
}

impl Default for SystemKeychain {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
fn read_platform_secure_value(service: &str, account: &str) -> Result<Option<String>, String> {
    let service = crate::app_paths::keychain_service(service)?;
    match keyring::Entry::new(&service, account)
        .map_err(|e| format!("secure credential entry failed: {e}"))?
        .get_password()
    {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!("secure credential read failed: {error}")),
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
fn write_and_verify_platform_secure_value(
    service: &str,
    account: &str,
    plaintext: &str,
) -> Result<(), String> {
    let service = crate::app_paths::keychain_service(service)?;
    let entry = keyring::Entry::new(&service, account)
        .map_err(|e| format!("secure credential entry failed: {e}"))?;
    entry
        .set_password(plaintext)
        .map_err(|e| format!("secure credential write failed: {e}"))?;
    let stored = entry
        .get_password()
        .map_err(|e| format!("secure credential write verification failed: {e}"))?;
    if stored != plaintext {
        return Err("secure credential write verification did not match".to_string());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
impl KeychainAdapter for SystemKeychain {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
        write_and_verify_platform_secure_value(service, account, plaintext)?;
        cleanup_legacy_after_secure_read(|| {
            crate::db::app_value_delete_internal(Self::legacy_key(service, account))
        })
        .map_err(|e| format!("secure credential migration cleanup failed: {e}"))
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let secure_value = read_platform_secure_value(service, account);
        read_secure_or_migrate(
            secure_value,
            || crate::db::app_value_get_internal(Self::legacy_key(service, account)),
            |value| write_and_verify_platform_secure_value(service, account, value),
            || read_platform_secure_value(service, account),
            || crate::db::app_value_delete_internal(Self::legacy_key(service, account)),
        )
        .map_err(|e| format!("secure credential migration failed: {e}"))
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        let secure_service = crate::app_paths::keychain_service(service)?;
        match keyring::Entry::new(&secure_service, account)
            .map_err(|e| format!("secure credential entry failed: {e}"))?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                crate::db::app_value_delete_internal(Self::legacy_key(service, account))
                    .map_err(|e| format!("legacy credential cleanup failed: {e}"))
            }
            Err(error) => Err(format!("secure credential delete failed: {error}")),
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
impl KeychainAdapter for SystemKeychain {
    fn save(&self, _service: &str, _account: &str, _plaintext: &str) -> Result<(), String> {
        Err(
            "platform secure credential store is unavailable; plaintext fallback is disabled"
                .to_string(),
        )
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err(
            "platform secure credential store is unavailable; plaintext fallback is disabled"
                .to_string(),
        )
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<(), String> {
        Err(
            "platform secure credential store is unavailable; plaintext fallback is disabled"
                .to_string(),
        )
    }
}

// Process-wide active adapter. Tests override this before first use with
// `set_adapter_for_tests`; production always uses the platform store above.
static ADAPTER: OnceLock<Box<dyn KeychainAdapter>> = OnceLock::new();

pub fn active_adapter() -> &'static dyn KeychainAdapter {
    ADAPTER
        .get_or_init(|| Box::new(SystemKeychain::new()) as Box<dyn KeychainAdapter>)
        .as_ref()
}

#[cfg(test)]
#[allow(dead_code)]
pub fn set_adapter_for_tests(adapter: Box<dyn KeychainAdapter>) {
    let _ = ADAPTER.set(adapter);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mock_keychain_round_trips() {
        let kc = MockKeychain::new();
        kc.save("penguin-rest", "test-key", "s3cr3t").unwrap();
        assert_eq!(
            kc.get("penguin-rest", "test-key").unwrap(),
            Some("s3cr3t".to_string())
        );
        kc.delete("penguin-rest", "test-key").unwrap();
        assert_eq!(kc.get("penguin-rest", "test-key").unwrap(), None);
    }

    #[test]
    fn mock_keychain_isolates_by_service_account() {
        let kc = MockKeychain::new();
        kc.save("svc-a", "user", "value-a").unwrap();
        kc.save("svc-b", "user", "value-b").unwrap();
        assert_eq!(
            kc.get("svc-a", "user").unwrap(),
            Some("value-a".to_string())
        );
        assert_eq!(
            kc.get("svc-b", "user").unwrap(),
            Some("value-b".to_string())
        );
    }

    #[test]
    fn legacy_migration_writes_secure_store_before_deleting_legacy_value() {
        let mut saved = None;
        let mut deleted = false;
        let migrated = migrate_legacy_value(
            Some("legacy-secret".to_string()),
            |value| {
                saved = Some(value.to_string());
                Ok(())
            },
            || Ok(Some("legacy-secret".to_string())),
            || {
                deleted = true;
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(migrated, Some("legacy-secret".to_string()));
        assert_eq!(saved.as_deref(), Some("legacy-secret"));
        assert!(deleted, "legacy cleanup must happen after secure save");
    }

    #[test]
    fn legacy_delete_failure_is_returned_and_a_later_secure_read_retries_cleanup() {
        let mut saved = None;
        let mut delete_attempts = 0;
        let migration = migrate_legacy_value(
            Some("legacy-secret".to_string()),
            |value| {
                saved = Some(value.to_string());
                Ok(())
            },
            || Ok(Some("legacy-secret".to_string())),
            || {
                delete_attempts += 1;
                Err("legacy database is temporarily locked".to_string())
            },
        );

        assert_eq!(
            migration,
            Err("legacy database is temporarily locked".to_string())
        );
        assert_eq!(saved.as_deref(), Some("legacy-secret"));
        assert_eq!(delete_attempts, 1);

        cleanup_legacy_after_secure_read(|| {
            delete_attempts += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(delete_attempts, 2, "a later secure read must retry cleanup");
    }

    #[test]
    fn secure_store_write_failure_never_deletes_the_legacy_value() {
        let mut deleted = false;
        let migration = migrate_legacy_value(
            Some("legacy-secret".to_string()),
            |_value| Err("secure store unavailable".to_string()),
            || panic!("secure read-back must not run after a failed write"),
            || {
                deleted = true;
                Ok(())
            },
        );

        assert_eq!(migration, Err("secure store unavailable".to_string()));
        assert!(!deleted, "legacy value must remain when secure save failed");
    }

    #[test]
    fn secure_store_read_back_failure_never_deletes_the_legacy_value() {
        let mut deleted = false;
        let migration = migrate_legacy_value(
            Some("legacy-secret".to_string()),
            |_value| Ok(()),
            || Err("secure store read-back unavailable".to_string()),
            || {
                deleted = true;
                Ok(())
            },
        );

        assert_eq!(
            migration,
            Err("secure store read-back unavailable".to_string())
        );
        assert!(!deleted, "legacy value must remain when read-back failed");
    }

    #[test]
    fn secure_store_read_back_mismatch_never_deletes_the_legacy_value() {
        let mut deleted = false;
        let migration = migrate_legacy_value(
            Some("legacy-secret".to_string()),
            |_value| Ok(()),
            || Ok(Some("different-secret".to_string())),
            || {
                deleted = true;
                Ok(())
            },
        );

        assert_eq!(
            migration,
            Err("secure credential write verification did not match".to_string())
        );
        assert!(
            !deleted,
            "legacy value must remain when read-back mismatched"
        );
    }

    #[test]
    fn secure_read_path_retries_legacy_cleanup_after_a_previous_failure() {
        let mut delete_attempts = 0;
        let first = read_secure_or_migrate(
            Ok(Some("secure-secret".to_string())),
            || panic!("a readable secure value must not read legacy plaintext"),
            |_value| panic!("a readable secure value must not rewrite secure storage"),
            || panic!("a readable secure value must not read secure storage twice"),
            || {
                delete_attempts += 1;
                Err("legacy database is temporarily locked".to_string())
            },
        );
        assert_eq!(
            first,
            Err("legacy database is temporarily locked".to_string())
        );
        assert_eq!(delete_attempts, 1);

        let second = read_secure_or_migrate(
            Ok(Some("secure-secret".to_string())),
            || panic!("a readable secure value must not read legacy plaintext"),
            |_value| panic!("a readable secure value must not rewrite secure storage"),
            || panic!("a readable secure value must not read secure storage twice"),
            || {
                delete_attempts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(second, Some("secure-secret".to_string()));
        assert_eq!(delete_attempts, 2);
    }

    #[test]
    #[ignore = "writes and removes a temporary item in the platform secure store"]
    fn system_keychain_round_trips_and_removes_a_temporary_item() {
        // Fail before any secure-store or legacy-DB operation if the test
        // would resolve the user's global database.
        let owned_root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT")
            .map(std::path::PathBuf::from)
            .expect("system Keychain test requires an explicitly owned SQLite root");
        let owned_root = std::fs::canonicalize(owned_root).expect("owned SQLite root exists");
        assert_eq!(
            crate::db::product_db_path_for_tests().unwrap(),
            owned_root.join("penguin.sqlite3"),
            "system Keychain test must never resolve user-global SQLite"
        );
        let keychain = SystemKeychain::new();
        let service = format!(
            "penguin-phase-e-keychain-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let account = "temporary-test-item";
        let secret = format!("phase-a-test-secret-{}", std::process::id());
        let secure_service = crate::app_paths::keychain_service(&service).unwrap();
        println!(
            "owned-keychain-fixture service={secure_service} account={account} root={}",
            owned_root.display()
        );

        // This service is unique to the run; only this temporary item is used.
        let _ = keychain.delete(&service, account);
        let legacy_key = SystemKeychain::legacy_key(&service, account);
        // Seed an old-release row only in this explicitly owned test database;
        // the secure adapter never writes plaintext through the app-value API.
        let fixture_db = crate::db::open_owned_test_db(&owned_root).unwrap();
        fixture_db
            .execute(
                "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, 0)",
                rusqlite::params![&legacy_key, &secret],
            )
            .unwrap();
        drop(fixture_db);
        let migrated = keychain.get(&service, account);
        let legacy_after_migration = crate::db::app_value_get_internal(legacy_key);
        let save = keychain.save(&service, account, &secret);
        let observed = keychain.get(&service, account);
        let delete = keychain.delete(&service, account);
        let after_delete = keychain.get(&service, account);

        // Cleanup above happens before asserting any secure-store result.
        assert_eq!(migrated, Ok(Some(secret.clone())));
        assert_eq!(legacy_after_migration, Ok(None));
        assert!(save.is_ok(), "secure-store save failed: {save:?}");
        assert_eq!(observed, Ok(Some(secret.clone())));
        assert!(delete.is_ok(), "secure-store delete failed: {delete:?}");
        assert_eq!(after_delete, Ok(None));
    }
}
