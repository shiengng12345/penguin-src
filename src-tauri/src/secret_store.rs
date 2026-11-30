//! Where Penguin keeps credentials: its own SQLite file (`~/.penguin/secrets.sqlite3`), in plain text.
//!
//! The owner's decision (2026-11-24): no keychain, so a new build never makes macOS ask again, and the pages can
//! show what is stored. The cost is known and accepted: any process of this OS user can read the file. It is
//! readable by this user only (0600), and no AI tool returns a value from it.
//!
//! It is a file of its own, not a table of the app database: callers save a credential next to their own database
//! writes, sometimes while holding that database's write lock, and a second connection to the same file would
//! wait on it.
//!
//! What a build that still used the keychain stored (and the plain `rest:secret:` rows of a Penguin before that)
//! is brought over the first time each item is read, and each item is asked for once, ever (`Earlier`).
//! `move_everything_once` reads them all at start, so the keychain is asked on the first launch only.
// Test builds install `MockKeychain`, so the product wiring below is unused there.
#![cfg_attr(test, allow(dead_code))]
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};

use crate::rest::keychain::KeychainAdapter;

const FILE: &str = "secrets.sqlite3";
/// The row that ends the move: once it is there, nothing earlier is asked again.
const MOVED: (&str, &str) = ("penguin", "moved-from-keychain");

/// What an earlier build stored for the same service and account.
pub(crate) trait Earlier: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    /// The value is safely in the store now.
    fn forget(&self, service: &str, account: &str);
}

/// The keychain of the builds that used it, and before that the plain rows of the app database.
struct KeychainAndPlainRows;

impl Earlier for KeychainAndPlainRows {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        if let Some(value) = crate::db::app_value_get_internal(crate::rest::keychain::legacy_key(service, account))? {
            return Ok(Some(value));
        }
        crate::rest::keychain::platform_value(service, account)
    }

    fn forget(&self, service: &str, account: &str) {
        // The keychain item is left where it is: removing it would make macOS ask once more.
        let _ = crate::db::app_value_delete_internal(crate::rest::keychain::legacy_key(service, account));
    }
}

pub struct SecretStore {
    /// None: the product file, found on each call (tests move the home folder).
    path: Option<PathBuf>,
    earlier: Box<dyn Earlier>,
}

fn err(error: impl std::fmt::Display) -> String {
    format!("credential store: {error}")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Next to the app database.
fn product_path() -> Result<PathBuf, String> {
    Ok(crate::db::product_db_path()?.with_file_name(FILE))
}

fn open(path: &Path) -> Result<Connection, String> {
    #[cfg(test)]
    crate::app_paths::assert_not_real_penguin(path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    // Private from the first byte; one made wider by hand is narrowed again.
    if crate::db::private_file(path).is_err() {
        crate::db::keep_private(path);
    }
    let conn = Connection::open(path).map_err(err)?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
    // `value` is NULL for an item known to be absent (see `SecretStore::delete` and `take_from_earlier`).
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS secrets (
            service    TEXT NOT NULL,
            account    TEXT NOT NULL,
            value      TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (service, account)
        ) WITHOUT ROWID;",
    )
    .map_err(err)?;
    Ok(conn)
}

/// None: never stored and never looked for. Some(None): known to be absent. Some(Some(value)): stored.
fn row(conn: &Connection, service: &str, account: &str) -> Result<Option<Option<String>>, String> {
    conn.query_row("SELECT value FROM secrets WHERE service = ?1 AND account = ?2", params![service, account], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map_err(err)
}

fn put(conn: &Connection, service: &str, account: &str, value: Option<&str>) -> Result<(), String> {
    conn.execute(
        "INSERT INTO secrets (service, account, value, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(service, account) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![service, account, value, now_ms()],
    )
    .map(drop)
    .map_err(err)
}

fn moved(conn: &Connection) -> Result<bool, String> {
    Ok(row(conn, MOVED.0, MOVED.1)?.is_some())
}

impl SecretStore {
    /// The store the app uses.
    pub fn product() -> Self {
        Self { path: None, earlier: Box::new(KeychainAndPlainRows) }
    }

    #[cfg(test)]
    fn at(path: PathBuf, earlier: Box<dyn Earlier>) -> Self {
        Self { path: Some(path), earlier }
    }

    fn open(&self) -> Result<Connection, String> {
        match &self.path {
            Some(path) => open(path),
            None => open(&product_path()?),
        }
    }

    /// Looks where an earlier build kept this item, once: what it finds is stored, and "nothing" is remembered
    /// too. A store that refuses (the owner clicked Deny, or it is locked) counts as nothing: the owner enters
    /// the credential again, rather than being asked on every launch.
    fn take_from_earlier(&self, conn: &Connection, service: &str, account: &str) -> Result<Option<String>, String> {
        static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
        let _waiting = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        // Another caller may have brought it over while this one waited.
        if let Some(known) = row(conn, service, account)? {
            return Ok(known);
        }
        let found = self.earlier.get(service, account).unwrap_or(None);
        // A lost write is not a lost credential: the next read looks again.
        if put(conn, service, account, found.as_deref()).is_ok() && found.is_some() {
            self.earlier.forget(service, account);
        }
        Ok(found)
    }
}

impl KeychainAdapter for SecretStore {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
        put(&self.open()?, service, account, Some(plaintext))
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let conn = self.open()?;
        match row(&conn, service, account)? {
            Some(known) => Ok(known),
            None if moved(&conn)? => Ok(None),
            None => self.take_from_earlier(&conn, service, account),
        }
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        let conn = self.open()?;
        if moved(&conn)? {
            conn.execute("DELETE FROM secrets WHERE service = ?1 AND account = ?2", params![service, account]).map(drop).map_err(err)
        } else {
            // Until the move is over, "absent" is remembered: a later read must not bring the cleared item back.
            put(&conn, service, account, None)
        }
    }
}

/// Modules Penguin no longer has (GitHub, Meegle): what they stored is removed, so no session outlives its page.
const RETIRED_SERVICES: &[&str] = &["penguin-github", "penguin-meegle"];

fn forget_retired(conn: &Connection) -> Result<usize, String> {
    let mut gone = 0;
    for service in RETIRED_SERVICES {
        gone += conn.execute("DELETE FROM secrets WHERE service = ?1", params![service]).map_err(err)?;
    }
    Ok(gone)
}

/// Brings over, once, everything an earlier build kept elsewhere: reading every credential the app knows of does
/// it (`SecretStore::get`). Runs at start, off the main thread; macOS may ask about each keychain item this once.
pub(crate) fn move_everything_once() {
    let done = (|| -> Result<(), String> {
        let conn = open(&product_path()?)?;
        forget_retired(&conn)?;
        if moved(&conn)? {
            return Ok(());
        }
        crate::settings_transfer::read_every_secret()?;
        put(&conn, MOVED.0, MOVED.1, Some("1"))
    })();
    if let Err(error) = done {
        eprintln!("[credentials] bringing earlier credentials over: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retired_modules_leave_no_credential_behind() {
        let dir = std::env::temp_dir().join(format!("pg-retired-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("secrets.sqlite3")).unwrap();
        put(&conn, "penguin-meegle", "session", Some("x")).unwrap();
        put(&conn, "penguin-github", "token", Some("y")).unwrap();
        put(&conn, "penguin-vault", "QAT", Some("kept")).unwrap();
        assert_eq!(forget_retired(&conn).unwrap(), 2);
        assert_eq!(row(&conn, "penguin-vault", "QAT").unwrap(), Some(Some("kept".into())));
        assert_eq!(row(&conn, "penguin-meegle", "session").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// An earlier store with one item, counting how often it is asked and told to forget.
    #[derive(Default)]
    struct Before {
        items: Mutex<std::collections::HashMap<(String, String), Result<String, String>>>,
        asked: AtomicUsize,
        forgotten: AtomicUsize,
    }

    impl Earlier for Arc<Before> {
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            self.items.lock().unwrap().get(&(service.to_string(), account.to_string())).cloned().transpose()
        }
        fn forget(&self, _service: &str, _account: &str) {
            self.forgotten.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn store(name: &str, items: &[(&str, &str, Result<&str, &str>)]) -> (SecretStore, Arc<Before>, PathBuf) {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("penguin-secrets-{name}-{nonce}")).join(FILE);
        let before = Arc::new(Before::default());
        for (service, account, value) in items {
            before.items.lock().unwrap().insert((service.to_string(), account.to_string()), value.map(str::to_string).map_err(str::to_string));
        }
        (SecretStore::at(path.clone(), Box::new(before.clone())), before, path)
    }

    fn end_the_move(path: &Path) {
        put(&open(path).unwrap(), MOVED.0, MOVED.1, Some("1")).unwrap();
    }

    #[test]
    fn a_credential_is_kept_by_service_and_account_and_cleared_for_good() {
        let (store, before, path) = store("round-trip", &[]);
        end_the_move(&path);
        store.save("penguin-ops", "vault/CP/QAT", "one").unwrap();
        store.save("penguin-ops", "vault/CP/UAT", "two").unwrap();
        store.save("penguin-rest", "vault/CP/QAT", "three").unwrap();
        assert_eq!(store.get("penguin-ops", "vault/CP/QAT").unwrap().as_deref(), Some("one"));
        assert_eq!(store.get("penguin-ops", "vault/CP/UAT").unwrap().as_deref(), Some("two"));
        assert_eq!(store.get("penguin-rest", "vault/CP/QAT").unwrap().as_deref(), Some("three"));
        store.save("penguin-ops", "vault/CP/QAT", "replaced").unwrap();
        assert_eq!(store.get("penguin-ops", "vault/CP/QAT").unwrap().as_deref(), Some("replaced"));
        store.delete("penguin-ops", "vault/CP/QAT").unwrap();
        store.delete("penguin-ops", "never-there").unwrap();
        assert_eq!(store.get("penguin-ops", "vault/CP/QAT").unwrap(), None);
        // After the move nothing earlier is asked, and a cleared item leaves no row.
        assert_eq!(before.asked.load(Ordering::SeqCst), 0);
        let rows: i64 = open(&path).unwrap().query_row("SELECT count(*) FROM secrets WHERE service = 'penguin-ops'", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn what_an_earlier_build_stored_comes_over_on_the_first_read_and_is_asked_for_once() {
        let (store, before, path) = store("move", &[("penguin-ops", "jenkins", Ok("from-keychain")), ("penguin-ops", "locked", Err("denied"))]);
        // Found: stored, and the earlier store is told.
        assert_eq!(store.get("penguin-ops", "jenkins").unwrap().as_deref(), Some("from-keychain"));
        assert_eq!(store.get("penguin-ops", "jenkins").unwrap().as_deref(), Some("from-keychain"));
        assert_eq!((before.asked.load(Ordering::SeqCst), before.forgotten.load(Ordering::SeqCst)), (1, 1));
        // Not there, or refused: nothing, remembered, so macOS is not asked on every launch.
        for account in ["missing", "locked"] {
            assert_eq!(store.get("penguin-ops", account).unwrap(), None);
            assert_eq!(store.get("penguin-ops", account).unwrap(), None);
        }
        assert_eq!((before.asked.load(Ordering::SeqCst), before.forgotten.load(Ordering::SeqCst)), (3, 1));
        // The same from a second store on the same file (the next launch).
        let again = SecretStore::at(path.clone(), Box::new(Arc::new(Before::default())));
        assert_eq!(again.get("penguin-ops", "jenkins").unwrap().as_deref(), Some("from-keychain"));
        assert_eq!(again.get("penguin-ops", "locked").unwrap(), None);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_credential_cleared_or_replaced_before_the_move_ends_does_not_come_back() {
        let (store, before, path) = store("no-return", &[("penguin-ops", "jenkins", Ok("old")), ("penguin-ops", "argocd/CP/QAT", Ok("old"))]);
        store.delete("penguin-ops", "jenkins").unwrap();
        assert_eq!(store.get("penguin-ops", "jenkins").unwrap(), None);
        store.save("penguin-ops", "argocd/CP/QAT", "new").unwrap();
        assert_eq!(store.get("penguin-ops", "argocd/CP/QAT").unwrap().as_deref(), Some("new"));
        assert_eq!(before.asked.load(Ordering::SeqCst), 0, "neither read went back to the earlier store");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn after_the_move_ends_nothing_earlier_is_asked_again() {
        let (store, before, path) = store("ended", &[("penguin-ops", "jenkins", Ok("late"))]);
        end_the_move(&path);
        assert_eq!(store.get("penguin-ops", "jenkins").unwrap(), None);
        assert_eq!(before.asked.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn readers_at_the_same_time_ask_the_earlier_store_once() {
        let (store, before, path) = store("together", &[("penguin-ops", "jenkins", Ok("from-keychain"))]);
        let store = Arc::new(store);
        let threads: Vec<_> = (0..8).map(|_| { let store = store.clone(); std::thread::spawn(move || store.get("penguin-ops", "jenkins").unwrap()) }).collect();
        for thread in threads {
            assert_eq!(thread.join().unwrap().as_deref(), Some("from-keychain"));
        }
        assert_eq!(before.asked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_readable_by_this_user_only() {
        use std::os::unix::fs::PermissionsExt;
        let (store, _, path) = store("private", &[]);
        store.save("penguin-ops", "jenkins", "value").unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        // Made wider by hand: narrowed again on the next use.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(store.get("penguin-ops", "jenkins").unwrap().as_deref(), Some("value"));
        assert_eq!(mode(&path), 0o600);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
