//! Rows that decide what the AI may do (the `ai_permissions` table, the network check config) live in the app's
//! SQLite file, which any process of the same user can write. Each such row carries an HMAC-SHA256 whose key is kept
//! in that same database (app value `KEY_NAME`, never sent to the page, never exported), so a row edited by hand
//! without the key does not verify and is treated as refused. The owner's decision (2026-11-25): no keychain at all,
//! so no build ever asks for the login password. The boundary is the OS user: a process of this user can read the
//! key and forge rows, as it can read the credentials (`crate::secret_store`).
//!
//! The key of the builds that kept it in the keychain is never read (that would ask). The first start without a
//! key makes a new one and signs again, once, the rows that are there at that moment.
use std::sync::OnceLock;

use hmac::{Hmac, Mac};
use sha2::Sha256;

/// The app value holding the key (a reserved prefix: the page can neither read nor write it, `crate::db`).
#[cfg(not(test))]
pub(crate) const KEY_NAME: &str = "penguin-ai:integrity-key";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 32 bytes from the OS generator (two v4 UUIDs: 244 random bits).
fn random_key() -> Result<Vec<u8>, String> {
    Ok([uuid::Uuid::new_v4(), uuid::Uuid::new_v4()].iter().flat_map(|u| *u.as_bytes()).collect())
}

fn decode(text: &str) -> Option<Vec<u8>> {
    let text = text.trim();
    if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..64).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// Tests never touch a keychain: one random key per test process.
#[cfg(test)]
fn load_or_create() -> Result<Vec<u8>, String> {
    random_key()
}

#[cfg(not(test))]
fn load_or_create() -> Result<Vec<u8>, String> {
    // Two first uses at once make one key.
    static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _waiting = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(stored) = crate::db::app_value_get_internal(KEY_NAME.into())? {
        return decode(&stored).ok_or_else(|| "the AI permission key in Penguin's database is damaged".to_string());
    }
    let key = random_key()?;
    // Signed again before the key is stored: a start that stops half-way makes a new key and signs them again.
    if let Err(error) = adopt(&key) {
        eprintln!("[ai permissions] signing the stored rows with the new key: {error}");
    }
    crate::db::app_value_set_internal(KEY_NAME.into(), hex(&key))?;
    Ok(key)
}

/// The rows signed with the keychain's key, signed again with `key`: the AI permissions and the network check config.
/// What is there now is taken as Penguin's, once (an "撤销导入" backup made before stays unsigned and is refused).
#[cfg(not(test))]
fn adopt(key: &[u8]) -> Result<(), String> {
    let mut conn = crate::ai_bridge::store::open()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let rows: Vec<[String; 5]> = tx
        .prepare("SELECT module, op, site, env, perm FROM ai_permissions")
        .map_err(|e| e.to_string())?
        .query_map([], |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?]))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())?;
    for row in rows {
        let parts: Vec<&str> = row.iter().map(String::as_str).collect();
        tx.execute(
            "UPDATE ai_permissions SET mac = ?1 WHERE module = ?2 AND op = ?3 AND site = ?4 AND env = ?5",
            rusqlite::params![mac_of(key, super::permissions::DOMAIN, &parts), row[0], row[1], row[2], row[3]],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    crate::sase_gate::sign_config_again(|domain, parts| mac_of(key, domain, parts))
}

fn key() -> Result<&'static [u8], String> {
    static KEY: OnceLock<Vec<u8>> = OnceLock::new();
    if let Some(key) = KEY.get() {
        return Ok(key);
    }
    let loaded = load_or_create()?;
    Ok(KEY.get_or_init(|| loaded))
}

fn mac_of(key: &[u8], domain: &str, parts: &[&str]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(domain.as_bytes());
    for part in parts {
        // Length-prefixed, so ("ab","c") and ("a","bc") differ.
        mac.update(&(part.len() as u64).to_be_bytes());
        mac.update(part.as_bytes());
    }
    hex(&mac.finalize().into_bytes())
}

/// The MAC for one row of `domain` (e.g. "ai_permissions").
pub(crate) fn sign(domain: &str, parts: &[&str]) -> Result<String, String> {
    Ok(mac_of(key()?, domain, parts))
}

/// Whether `mac` is this row's. A key that cannot be read verifies nothing.
pub(crate) fn verify(domain: &str, parts: &[&str], mac: &str) -> bool {
    let Ok(key) = key() else { return false };
    let expected = mac_of(key, domain, parts);
    // Constant time over equal-length hex.
    expected.len() == mac.len() && expected.bytes().zip(mac.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_row_verifies_only_unchanged() {
        let mac = sign("t", &["vault", "read_value", "", "", "deny"]).unwrap();
        assert!(verify("t", &["vault", "read_value", "", "", "deny"], &mac));
        assert!(!verify("t", &["vault", "read_value", "", "", "allow"], &mac));
        assert!(!verify("other", &["vault", "read_value", "", "", "deny"], &mac));
        assert!(!verify("t", &["vaultr", "ead_value", "", "", "deny"], &mac), "parts are length-prefixed");
        assert!(!verify("t", &["vault", "read_value", "", "", "deny"], ""));
        assert_eq!(decode(&hex(&[7u8; 32])), Some(vec![7u8; 32]));
        assert_eq!(decode("zz"), None);
    }
}
