// packaged-e2e only: its keychain file returns first, leaving the platform path unreachable there.
#![cfg_attr(all(target_os = "macos", feature = "packaged-e2e"), allow(unreachable_code))]
// Test builds install `MockKeychain` by default, so the real-store code is unused there (and refuses if reached).
#![cfg_attr(test, allow(dead_code))]
// Secrets adapter: every credential read and write goes through `active_adapter`.
//
// The app's store is `crate::secret_store::SecretStore`: a plain-text SQLite file. That is the owner's decision
// of 2026-11-24 (no keychain prompts on a new build; the pages show stored values), made knowing that any process
// of the OS user can read the file. It reverses the earlier rule that put credentials in the platform store.
// Nothing is written to the keychain any more: it is only read, once, to bring over what an older build kept there
// (`platform_value`, used by `secret_store`).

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

/// The app_kv key a Penguin before the keychain kept this item under.
pub(crate) fn legacy_key(service: &str, account: &str) -> String {
    format!("rest:secret:{service}::{account}")
}

/// What the platform store holds for this item; nothing is changed (`secret_store` brings items over with it).
pub(crate) fn platform_value(service: &str, account: &str) -> Result<Option<String>, String> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        read_platform_secure_value(service, account)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (service, account);
        Ok(None)
    }
}

/// Test builds never reach the owner's login keychain; they use `MockKeychain`.
#[cfg(test)]
fn refuse_real_store_in_tests(service: &str) -> Result<(), String> {
    Err(format!("test builds never use the real secure store ({service})"))
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
fn read_platform_secure_value(service: &str, account: &str) -> Result<Option<String>, String> {
    let service = crate::app_paths::keychain_service(service)?;
    #[cfg(test)]
    refuse_real_store_in_tests(&service)?;
    #[cfg(all(target_os = "macos", feature = "packaged-e2e"))]
    return crate::packaged_e2e_keychain::get(&service, account);
    match keyring::Entry::new(&service, account)
        .map_err(|e| format!("secure credential entry failed: {e}"))?
        .get_password()
    {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!("secure credential read failed: {error}")),
    }
}

// Process-wide active adapter. Tests override this before first use with
// `set_adapter_for_tests`; production always uses the app's own store.
static ADAPTER: OnceLock<Box<dyn KeychainAdapter>> = OnceLock::new();

#[cfg(not(test))]
fn default_adapter() -> Box<dyn KeychainAdapter> {
    Box::new(crate::secret_store::SecretStore::product())
}

// Test builds default to the in-memory store, so a test that forgets to install one still never reaches the keychain.
#[cfg(test)]
fn default_adapter() -> Box<dyn KeychainAdapter> {
    Box::new(MockKeychain::new())
}

pub fn active_adapter() -> &'static dyn KeychainAdapter {
    ADAPTER
        .get_or_init(default_adapter)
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

}
