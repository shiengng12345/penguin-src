use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(not(feature = "owned-fixture-db"))]
fn penguin_db_path() -> Result<PathBuf, String> {
    // Unit-test binaries may use the same validated owned fixture as native
    // experiments. This branch does not exist in a shipped product build.
    #[cfg(test)]
    if std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").is_some() {
        return owned_fixture_db_path();
    }
    // In test builds this is the per-process temp home, never the real one.
    let home = crate::app_paths::home_dir().ok_or("Could not determine home directory")?;
    let dir = home.join(".penguin");
    let path = dir.join(DB_FILE);
    own_database(&dir.join(EARLIER_DB_FILE), &path)?;
    Ok(path)
}

/// The database an earlier Penguin (up to 1.16) reads and writes. This build only ever copies from it.
#[cfg(any(not(feature = "owned-fixture-db"), test))]
const EARLIER_DB_FILE: &str = "penguin.sqlite3";
/// This build's own database.
#[cfg(any(not(feature = "owned-fixture-db"), test))]
const DB_FILE: &str = "penguin-2.sqlite3";

/// Gives this build its own database. An earlier Penguin shares `~/.penguin` and rewrites whole lists in its
/// database on its own schedule (its bundled environments on every start), so the two must not share one file.
/// The first time this build runs next to an earlier database, that database is copied; after that neither sees
/// the other's writes. Checked once per path per launch.
#[cfg(not(feature = "owned-fixture-db"))]
fn own_database(earlier: &Path, path: &Path) -> Result<(), String> {
    static SETTLED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> = std::sync::OnceLock::new();
    let mut settled = SETTLED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if !settled.contains(path) {
        copy_earlier_database(earlier, path)?;
        settled.insert(path.to_path_buf());
    }
    Ok(())
}

/// Copies `earlier` to `path` when `path` is not there yet and `earlier` is; true when it copied. `VACUUM INTO`
/// gives a consistent copy even while the earlier Penguin is running, and never changes what the earlier file
/// holds. The copy is made under another name and renamed into place, so a failed or interrupted copy leaves no
/// half-written database: the next launch tries again.
#[cfg(any(not(feature = "owned-fixture-db"), test))]
fn copy_earlier_database(earlier: &Path, path: &Path) -> Result<bool, String> {
    if path.exists() || !earlier.is_file() {
        return Ok(false);
    }
    #[cfg(test)]
    crate::app_paths::assert_not_real_penguin(earlier);
    let staging = path.with_extension(format!("sqlite3.copying-{}", std::process::id()));
    let copied = (|| {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let _ = fs::remove_file(&staging);
        // Made empty and private first: VACUUM INTO fills an empty file and keeps its mode.
        private_file(&staging).map_err(|e| e.to_string())?;
        // Not read-only: a read-only connection cannot open a WAL database whose -shm file is not there.
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let source = Connection::open_with_flags(earlier, flags).map_err(|e| e.to_string())?;
        source.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        source.execute("VACUUM INTO ?1", [staging.to_string_lossy()]).map_err(|e| e.to_string())?;
        drop(source);
        fs::rename(&staging, path).map_err(|e| e.to_string())
    })();
    if let Err(error) = copied {
        let _ = fs::remove_file(&staging);
        return Err(format!("could not copy the earlier Penguin's database: {error}"));
    }
    Ok(true)
}

/// A new, empty file only this user can read. The database holds credentials in plain text.
pub(crate) fn private_file(path: &Path) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path).map(drop)
}

/// Narrows a database file made before this rule (or by another tool) to this user. SQLite gives its -wal,
/// -shm and -journal files the mode of the database file.
pub(crate) fn keep_private(path: &Path) {
    #[cfg(unix)]
    for file in [path.to_path_buf(), PathBuf::from(format!("{}-wal", path.display())), PathBuf::from(format!("{}-shm", path.display()))] {
        use std::os::unix::fs::PermissionsExt;
        if file.exists() {
            let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(feature = "owned-fixture-db")]
fn penguin_db_path() -> Result<PathBuf, String> {
    owned_fixture_db_path()
}

#[cfg(any(feature = "owned-fixture-db", test))]
pub(crate) fn owned_fixture_db_path() -> Result<PathBuf, String> {
    // Keep an executable-content marker on the required-root error path so a
    // fixture binary cannot be relabeled as a normal product release artifact.
    let required_root_error = if cfg!(feature = "owned-fixture-db") {
        "penguin-owned-fixture-db-only: fixture database requires an owned root"
    } else {
        "native fixture database requires an owned root"
    };
    let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT")
        .map(PathBuf::from)
        .ok_or(required_root_error)?;
    owned_fixture_db_path_from_root(root)
}

#[cfg(any(feature = "owned-fixture-db", test))]
pub(crate) fn owned_fixture_db_path_from_root(root: PathBuf) -> Result<PathBuf, String> {
    use std::path::Component;

    if !root.is_absolute() || root.components().any(|part| part == Component::ParentDir) {
        return Err("native fixture root must be absolute without parent traversal".into());
    }
    let metadata = fs::symlink_metadata(&root).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("native fixture root must be a real directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if metadata.permissions().mode() & 0o077 != 0
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err("native fixture root must be private to its owner".into());
        }
    }
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    if root.to_str().is_none() {
        return Err("native fixture root must have an exact UTF-8 path".into());
    }
    let temp = fs::canonicalize(std::env::temp_dir()).map_err(|error| error.to_string())?;
    if root.parent() != Some(temp.as_path())
        || !root
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("penguin-phase-e-"))
    {
        return Err("native fixture root must be an owned directory directly under OS temp".into());
    }
    for name in [
        "penguin.sqlite3",
        "penguin.sqlite3-wal",
        "penguin.sqlite3-shm",
        "penguin.sqlite3-journal",
    ] {
        match fs::symlink_metadata(root.join(name)) {
            Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
                return Err("native fixture database files must be regular files".into());
            }
            Ok(metadata) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if metadata.nlink() != 1 || metadata.uid() != unsafe { libc::geteuid() } {
                        return Err(
                            "native fixture database files must be singly linked and owned".into(),
                        );
                    }
                }
                #[cfg(not(unix))]
                let _ = metadata;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(root.join("penguin.sqlite3"))
}

const SCHEMA: &str = r#"
        PRAGMA journal_mode = WAL;
        -- Auto-truncate the WAL at checkpoint time. Without a limit it once
        -- grew to 4x the main DB (167MB vs 40MB) under checkpoint starvation.
        PRAGMA journal_size_limit = 67108864;
        CREATE TABLE IF NOT EXISTS app_kv (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS saved_requests (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            saved_at INTEGER NOT NULL,
            protocol TEXT NOT NULL,
            method_full_name TEXT NOT NULL,
            service_name TEXT NOT NULL,
            package_name TEXT NOT NULL,
            url TEXT NOT NULL,
            entry_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_saved_requests_saved_at
            ON saved_requests(saved_at DESC);
        CREATE TABLE IF NOT EXISTS request_history (
            id TEXT PRIMARY KEY,
            timestamp INTEGER NOT NULL,
            protocol TEXT NOT NULL,
            method_full_name TEXT NOT NULL,
            service_name TEXT NOT NULL,
            package_name TEXT NOT NULL,
            url TEXT NOT NULL,
            entry_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_request_history_timestamp
            ON request_history(timestamp DESC);
        -- Sprint 10 Phase 10A — REST module 4 tables (DEC #196). parent_id
        -- on rest_collections is nullable to support future folder nesting
        -- without breaking the schema (UI doesn't expose folder add in MVP).
        CREATE TABLE IF NOT EXISTS rest_collections (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            env_id TEXT,
            parent_id TEXT,
            name TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rest_collections_project
            ON rest_collections(project_id);
        CREATE INDEX IF NOT EXISTS idx_rest_collections_parent
            ON rest_collections(parent_id);
        CREATE TABLE IF NOT EXISTS rest_requests (
            id TEXT PRIMARY KEY,
            collection_id TEXT NOT NULL,
            name TEXT NOT NULL,
            method TEXT NOT NULL,
            url TEXT NOT NULL,
            headers_json TEXT NOT NULL,
            query_params_json TEXT NOT NULL,
            body_json TEXT,
            auth_json TEXT,
            timeout_ms INTEGER,
            follow_redirects INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rest_requests_collection
            ON rest_requests(collection_id);
        CREATE TABLE IF NOT EXISTS rest_env_vars (
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            key TEXT NOT NULL,
            value TEXT,
            is_secret INTEGER NOT NULL DEFAULT 0,
            secret_handle_id TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rest_env_vars_scope
            ON rest_env_vars(scope, scope_id);
        CREATE TABLE IF NOT EXISTS rest_cookies (
            id TEXT PRIMARY KEY,
            collection_id TEXT NOT NULL,
            domain TEXT NOT NULL,
            name TEXT NOT NULL,
            value TEXT NOT NULL,
            path TEXT,
            expires_at INTEGER,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rest_cookies_collection
            ON rest_cookies(collection_id);
        -- Sprint 12 — unified FE+BE error log. Capped at ERROR_LOG_MAX_ROWS
        -- (see error_log.rs) with oldest-first trim on each insert. Columns:
        --   source:   'fe' | 'be'
        --   severity: 'error' | 'warn'
        --   scope:    'rest' | 'vault' | 'package-installer' | …  (nullable)
        --   details:  JSON string — stack trace, context object, etc.
        CREATE TABLE IF NOT EXISTS error_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp INTEGER NOT NULL,
            source TEXT NOT NULL,
            severity TEXT NOT NULL,
            scope TEXT,
            message TEXT NOT NULL,
            details TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_error_log_timestamp
            ON error_log(timestamp DESC);
        -- Broker module (Phase 0). Two tables:
        --   broker_connections       — one row per configured broker. NEVER holds a
        --                              plaintext credential: `secret_handle_id` is an
        --                              opaque reference to the platform credential
        --                              store.
        --   broker_topology_snapshots — cached topology. Exists because Pulsar's Admin
        --                              REST ignores pagination entirely, so we page in
        --                              Rust over a snapshot rather than per request.
        CREATE TABLE IF NOT EXISTS broker_connections (
            id                TEXT PRIMARY KEY,
            kind              TEXT NOT NULL,
            environment_kind  TEXT NOT NULL DEFAULT 'unknown',
            config_version    INTEGER NOT NULL DEFAULT 1,
            name              TEXT NOT NULL,
            color             TEXT NOT NULL,
            admin_url         TEXT NOT NULL,
            broker_url        TEXT NOT NULL,
            auth_type         TEXT NOT NULL,
            secret_handle_id  TEXT,
            default_tenant    TEXT NOT NULL,
            default_namespace TEXT NOT NULL,
            read_only         INTEGER NOT NULL DEFAULT 1,
            tls_verify        INTEGER NOT NULL DEFAULT 1,
            tls_ca_path       TEXT,
            timeout_ms        INTEGER NOT NULL DEFAULT 10000,
            last_status       TEXT NOT NULL DEFAULT 'unknown',
            last_checked_at   INTEGER,
            broker_version    TEXT,
            capabilities_json TEXT,
            created_at        INTEGER NOT NULL,
            updated_at        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_broker_connections_updated
            ON broker_connections(updated_at DESC);
        -- Produce policy is deliberately separate from the Observe connection
        -- row. Existing connections therefore migrate to an empty, fail-closed
        -- write policy, and a Produce credential can never be mistaken for the
        -- Observe credential by a generic connection reader.
        CREATE TABLE IF NOT EXISTS broker_produce_policies (
            connection_id                 TEXT PRIMARY KEY,
            produce_secret_handle_id      TEXT,
            namespace_allowlist_json      TEXT NOT NULL DEFAULT '[]',
            topic_allowlist_json          TEXT NOT NULL DEFAULT '[]',
            updated_at                    INTEGER NOT NULL,
            FOREIGN KEY(connection_id) REFERENCES broker_connections(id) ON DELETE CASCADE
        );
        -- Send history deliberately stores metadata only. There is no payload
        -- or plaintext confirmation-token column; prepared bytes live only in
        -- the Rust process until the one-shot execute call.
        CREATE TABLE IF NOT EXISTS broker_send_records (
            request_id                    TEXT PRIMARY KEY,
            status                        TEXT NOT NULL,
            connection_id                 TEXT NOT NULL,
            config_version                INTEGER NOT NULL DEFAULT 0,
            environment_fingerprint      TEXT NOT NULL DEFAULT '',
            tenant                        TEXT NOT NULL DEFAULT '',
            namespace                     TEXT NOT NULL DEFAULT '',
            topic                         TEXT NOT NULL DEFAULT '',
            persistent                    INTEGER NOT NULL DEFAULT 1,
            payload_encoding              TEXT NOT NULL DEFAULT 'utf8',
            payload_length                INTEGER NOT NULL DEFAULT 0,
            payload_sha256                TEXT NOT NULL DEFAULT '',
            request_fingerprint            TEXT NOT NULL DEFAULT '',
            key_present                   INTEGER NOT NULL DEFAULT 0,
            key_length                    INTEGER NOT NULL DEFAULT 0,
            property_count                INTEGER NOT NULL DEFAULT 0,
            event_time_ms                 INTEGER,
            producer_name                 TEXT,
            allow_rule                    TEXT,
            confirmation_hash             TEXT,
            confirmation_expires_at      INTEGER,
            created_at                    INTEGER NOT NULL DEFAULT 0,
            started_at                    INTEGER,
            ended_at                      INTEGER,
            message_id                    TEXT,
            partition_id                 INTEGER,
            close_confirmed              INTEGER,
            error_code                    TEXT,
            error_message                 TEXT,
            error_retryable               INTEGER,
            error_may_have_published      INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_broker_send_records_created
            ON broker_send_records(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_broker_send_records_status
            ON broker_send_records(status, created_at DESC);
        CREATE TABLE IF NOT EXISTS broker_topology_snapshots (
            id            TEXT PRIMARY KEY,
            connection_id TEXT NOT NULL,
            scope         TEXT NOT NULL,
            scope_key     TEXT NOT NULL,
            payload_json  TEXT NOT NULL,
            observed_at   INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_broker_snapshot_key
            ON broker_topology_snapshots(connection_id, scope, scope_key);
        "#;

/// Applies the full schema. Idempotent — every statement is CREATE ... IF NOT EXISTS.
pub fn apply_schema(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    crate::sites::apply_schema(conn)?;
    crate::sites::retire_default(conn)?;
    crate::bots::store::apply_schema(conn)?;
    crate::ops::grafana::push::store::apply_schema(conn)?;
    migrate_broker_connection_columns(conn)?;
    // Once per launch, before any command reads a row: a token-less Broker-pages Pulsar saved under the old rule sends.
    crate::broker::connection_extras::fix_token_less_read_only(conn).map_err(|e| e.message)?;
    migrate_broker_send_record_columns(conn)
}

/// Adds columns introduced after the first broker-module schema without
/// requiring a destructive database reset. `CREATE TABLE IF NOT EXISTS` does
/// not alter an existing user's table, so every new connection field needs an
/// explicit idempotent migration here.
fn migrate_broker_connection_columns(conn: &rusqlite::Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_table_info('broker_connections')")
        .map_err(|e| e.to_string())?;
    let columns: std::collections::HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())?;

    if !columns.contains("tls_ca_path") {
        // Multiple commands can open the product DB during startup. Two
        // connections may both observe the old schema before either ALTER
        // commits; the loser reports a duplicate-column error, which is a
        // successful outcome for an idempotent migration, not corruption.
        if let Err(error) = conn.execute(
            "ALTER TABLE broker_connections ADD COLUMN tls_ca_path TEXT",
            [],
        ) {
            if !error.to_string().contains("duplicate column name") {
                return Err(error.to_string());
            }
        }
    }
    if !columns.contains("environment_kind") {
        if let Err(error) = conn.execute(
            "ALTER TABLE broker_connections ADD COLUMN environment_kind TEXT NOT NULL DEFAULT 'unknown'",
            [],
        ) {
            if !error.to_string().contains("duplicate column name") {
                return Err(error.to_string());
            }
        }
    }
    if !columns.contains("config_version") {
        if let Err(error) = conn.execute(
            "ALTER TABLE broker_connections ADD COLUMN config_version INTEGER NOT NULL DEFAULT 1",
            [],
        ) {
            if !error.to_string().contains("duplicate column name") {
                return Err(error.to_string());
            }
        }
    }
    Ok(())
}

fn migrate_broker_send_record_columns(conn: &rusqlite::Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_table_info('broker_send_records')")
        .map_err(|e| e.to_string())?;
    let columns: std::collections::HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())?;

    if !columns.contains("environment_fingerprint") {
        if let Err(error) = conn.execute(
            "ALTER TABLE broker_send_records ADD COLUMN environment_fingerprint TEXT NOT NULL DEFAULT ''",
            [],
        ) {
            if !error.to_string().contains("duplicate column name") {
                return Err(error.to_string());
            }
        }
    }
    Ok(())
}

fn open_product_db_at(path: &Path) -> Result<Connection, String> {
    #[cfg(test)]
    crate::app_paths::assert_not_real_penguin(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // A new database starts private (an existing one is narrowed below); losing the race to create it is fine.
    let _ = private_file(path);
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    // Wait for writer locks instead of failing instantly with SQLITE_BUSY —
    // the startup wal_checkpoint(TRUNCATE) can hold the writer lock for a
    // while on a large WAL, and every command opens its own connection.
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    // The schema runs once per database file per launch (it cost ~2 ms of every command and AI call). A new
    // or replaced file (empty, or another identity) gets it again.
    let applied = || schema_applied().lock().unwrap_or_else(|e| e.into_inner());
    let pending = || {
        let identity = file_identity(path);
        identity.is_none() || !applied().contains(&(path.to_path_buf(), identity.unwrap_or_default()))
    };
    if pending() {
        // One thread at a time, and the others look again once it is done. Every command opens its own
        // connection, and two of them switching a new file to WAL at the same moment are both told "database is
        // locked" at once: SQLite does not wait there, whatever the busy timeout.
        static APPLYING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = APPLYING.lock().unwrap_or_else(|e| e.into_inner());
        if pending() {
            apply_schema(&conn)?;
            keep_private(path);
            if let Some(identity) = file_identity(path) {
                applied().insert((path.to_path_buf(), identity));
            }
        }
    }
    Ok(conn)
}

/// Database files (path, device and inode) whose schema ran in this launch.
type AppliedSchemas = std::sync::Mutex<std::collections::HashSet<(PathBuf, (u64, u64))>>;

fn schema_applied() -> &'static AppliedSchemas {
    static APPLIED: std::sync::OnceLock<AppliedSchemas> = std::sync::OnceLock::new();
    APPLIED.get_or_init(Default::default)
}

/// The file's (device, inode); none for an empty file (just created: its schema is not there yet).
fn file_identity(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok().filter(|m| m.len() > 0)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

fn open_product_db() -> Result<Connection, String> {
    let path = penguin_db_path()?;
    open_product_db_at(&path)
}

#[cfg(test)]
pub(crate) fn open_owned_test_db(root: &Path) -> Result<Connection, String> {
    open_product_db_at(&root.join("penguin.sqlite3"))
}

#[cfg(test)]
pub(crate) fn product_db_path_for_tests() -> Result<PathBuf, String> {
    penguin_db_path()
}

/// The product database file (settings import keeps its backups next to it).
pub(crate) fn product_db_path() -> Result<PathBuf, String> {
    penguin_db_path()
}

// Re-exported for sibling modules (e.g. rest::cookie_store) that need a
// connection but don't want to re-implement the path / migration plumbing.
pub(crate) fn open_product_db_shared() -> Result<Connection, String> {
    open_product_db()
}

// One-shot WAL maintenance at app start: fold the WAL back into the main DB
// and truncate it. Best-effort — TRUNCATE needs no active readers, so a busy
// moment just means the next launch gets it.
pub(crate) fn checkpoint_product_db() {
    let _ = crate::startup::task("checkpoint_product_db", checkpoint_product_db_checked);
}

pub(crate) fn checkpoint_product_db_checked() -> Result<(), String> {
        let conn = open_product_db()?;
        let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0)).map_err(|e| e.to_string())?;
        if busy != 0 { return Err("WAL checkpoint busy with active reader".into()); }
        Ok(())
    }

fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

// `lark-login:` holds the signed Lark sign-in rows (design §6.4): the page's generic app-value commands never read or write them.
const SENSITIVE_APP_VALUE_PREFIXES: &[&str] = &["rest:secret:", "redis:secret:", "penguin-ai:", "lark-login:"];

/// Broker secrets happen to also start with `rest:secret:` today, because
/// Legacy keychain migrations used a `rest:` prefix for every service (see
/// `rest::keychain`). Broker keys get their own explicit, prefix-independent
/// check as well, so a future credential-store refactor cannot accidentally
/// stream a broker token to the renderer.
const BROKER_SECRET_KEY_MARKER: &str = "penguin-broker";

fn is_sensitive_app_value_key(key: &str) -> bool {
    SENSITIVE_APP_VALUE_PREFIXES
        .iter()
        .any(|prefix| key.starts_with(prefix))
        || key.contains(BROKER_SECRET_KEY_MARKER)
}

fn reject_sensitive_app_value_key(key: &str) -> Result<(), String> {
    if is_sensitive_app_value_key(key) {
        return Err("reserved app value key".to_string());
    }
    Ok(())
}

pub(crate) fn app_value_set_internal(key: String, value: String) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("app value key is required".to_string());
    }
    let conn = open_product_db()?;
    conn.execute(
        r#"
        INSERT INTO app_kv (key, value, updated_at)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        "#,
        params![key, value, unix_millis()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn app_value_get_internal(key: String) -> Result<Option<String>, String> {
    let conn = open_product_db()?;
    conn.query_row(
        "SELECT value FROM app_kv WHERE key = ?1",
        params![key],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub(crate) fn app_value_delete_internal(key: String) -> Result<(), String> {
    app_value_delete_at(&penguin_db_path()?, &key)
}

fn app_value_delete_at(path: &Path, key: &str) -> Result<(), String> {
    let conn = open_product_db_at(path)?;
    // Read first: a DELETE takes the writer lock even when nothing matches, and the
    // keychain's legacy cleanup runs while a broker send claim holds that lock.
    let present = conn
        .query_row("SELECT 1 FROM app_kv WHERE key = ?1", params![key], |_| Ok(()))
        .optional()
        .map_err(|e| e.to_string())?
        .is_some();
    if present {
        conn.execute("DELETE FROM app_kv WHERE key = ?1", params![key])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub(crate) fn db_set_app_value(key: String, value: String) -> Result<(), String> {
    reject_sensitive_app_value_key(&key)?;
    let before = crate::settings_transfer::holds_credentials(&key).then(|| app_value_get_internal(key.clone())).transpose()?;
    app_value_set_internal(key.clone(), value.clone())?;
    if let Some(before) = before {
        crate::settings_transfer::app_value_written(&key, before.as_deref(), Some(&value));
    }
    Ok(())
}

// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub(crate) fn db_get_app_value(key: String) -> Result<Option<String>, String> {
    reject_sensitive_app_value_key(&key)?;
    app_value_get_internal(key)
}

// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub(crate) fn db_list_app_values() -> Result<HashMap<String, String>, String> {
    let conn = open_product_db()?;
    // The `rest:secret:%` guard below happens to also cover broker tokens
    // Legacy app_kv entries used a `rest:` prefix, but broker secrets also
    // get an explicit service marker clause so old and future formats cannot
    // stream broker tokens to the webview.
    let query = format!(
        "SELECT key, value FROM app_kv \
         WHERE key NOT LIKE 'rest:secret:%' \
         AND key NOT LIKE 'redis:secret:%' \
         AND key NOT LIKE '%{BROKER_SECRET_KEY_MARKER}%'"
    );
    let mut stmt = conn.prepare(&query).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;

    let mut values = HashMap::new();
    for row in rows {
        let (key, value) = row.map_err(|e| e.to_string())?;
        values.insert(key, value);
    }
    Ok(values)
}

// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub(crate) fn db_delete_app_value(key: String) -> Result<(), String> {
    reject_sensitive_app_value_key(&key)?;
    let before = crate::settings_transfer::holds_credentials(&key).then(|| app_value_get_internal(key.clone())).transpose()?;
    app_value_delete_internal(key.clone())?;
    if let Some(before) = before {
        crate::settings_transfer::app_value_written(&key, before.as_deref(), None);
    }
    Ok(())
}

fn json_text(entry: &serde_json::Value, key: &str) -> String {
    entry
        .get(key)
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string()
}

fn json_i64(entry: &serde_json::Value, key: &str) -> i64 {
    entry
        .get(key)
        .and_then(|value| value.as_i64())
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) fn db_upsert_saved_request(entry: serde_json::Value) -> Result<(), String> {
    if json_text(&entry, "id").trim().is_empty() {
        return Err("saved request id is required".to_string());
    }
    upsert_saved_request_on(&open_product_db()?, &entry)
}

/// One saved request row from its entry (the page's shape), on the caller's connection.
pub(crate) fn upsert_saved_request_on(conn: &Connection, entry: &serde_json::Value) -> Result<(), String> {
    let id = json_text(entry, "id");
    if id.trim().is_empty() {
        return Err("saved request id is required".to_string());
    }
    let entry_json = serde_json::to_string(entry).map_err(|e| e.to_string())?;
    conn.execute(
        r#"
        INSERT INTO saved_requests (
            id, name, saved_at, protocol, method_full_name,
            service_name, package_name, url, entry_json
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            saved_at = excluded.saved_at,
            protocol = excluded.protocol,
            method_full_name = excluded.method_full_name,
            service_name = excluded.service_name,
            package_name = excluded.package_name,
            url = excluded.url,
            entry_json = excluded.entry_json
        "#,
        params![
            id,
            json_text(entry, "name"),
            json_i64(entry, "savedAt"),
            json_text(entry, "protocol"),
            json_text(entry, "methodFullName"),
            json_text(entry, "serviceName"),
            json_text(entry, "packageName"),
            json_text(entry, "url"),
            entry_json,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn db_list_saved_requests() -> Result<Vec<serde_json::Value>, String> {
    let conn = open_product_db()?;
    let mut stmt = conn
        .prepare("SELECT entry_json FROM saved_requests ORDER BY saved_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;

    let mut entries = Vec::new();
    for row in rows {
        let raw = row.map_err(|e| e.to_string())?;
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
            entries.push(value);
        }
    }
    Ok(entries)
}

#[tauri::command]
pub(crate) fn db_delete_saved_request(id: String) -> Result<(), String> {
    let conn = open_product_db()?;
    conn.execute("DELETE FROM saved_requests WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn db_rename_saved_request(id: String, name: String) -> Result<(), String> {
    let conn = open_product_db()?;
    let raw: String = conn
        .query_row(
            "SELECT entry_json FROM saved_requests WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut entry: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if let Some(obj) = entry.as_object_mut() {
        obj.insert("name".to_string(), serde_json::Value::String(name.clone()));
    }
    let entry_json = serde_json::to_string(&entry).map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE saved_requests SET name = ?1, entry_json = ?2 WHERE id = ?3",
        params![name, entry_json, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// History lives in its own table (one row per request, full response JSON in
// entry_json) instead of a single app_kv blob, so the frontend can page and
// search without hydrating the entire archive at boot.
fn put_history_entry_at(
    conn: &Connection,
    entry: &serde_json::Value,
    max_size: i64,
) -> Result<(), String> {
    let id = json_text(entry, "id");
    if id.trim().is_empty() {
        return Err("history entry id is required".to_string());
    }
    let entry_json = serde_json::to_string(entry).map_err(|e| e.to_string())?;
    conn.execute(
        r#"
        INSERT INTO request_history (
            id, timestamp, protocol, method_full_name,
            service_name, package_name, url, entry_json
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(id) DO UPDATE SET
            timestamp = excluded.timestamp,
            protocol = excluded.protocol,
            method_full_name = excluded.method_full_name,
            service_name = excluded.service_name,
            package_name = excluded.package_name,
            url = excluded.url,
            entry_json = excluded.entry_json
        "#,
        params![
            id,
            json_i64(entry, "timestamp"),
            json_text(entry, "protocol"),
            json_text(entry, "methodFullName"),
            json_text(entry, "serviceName"),
            json_text(entry, "packageName"),
            json_text(entry, "url"),
            entry_json,
        ],
    )
    .map_err(|e| e.to_string())?;

    if max_size > 0 {
        conn.execute(
            r#"
            DELETE FROM request_history WHERE id NOT IN (
                SELECT id FROM request_history ORDER BY timestamp DESC LIMIT ?1
            )
            "#,
            params![max_size],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn db_put_history_entry(entry: serde_json::Value, max_size: i64) -> Result<(), String> {
    let conn = open_product_db()?;
    put_history_entry_at(&conn, &entry, max_size)
}

fn history_like_pattern(query: &str) -> String {
    format!("%{}%", query.trim().to_lowercase())
}

#[tauri::command]
pub(crate) fn db_list_history(
    limit: i64,
    offset: i64,
    query: Option<String>,
) -> Result<Vec<serde_json::Value>, String> {
    let conn = open_product_db()?;
    let limit = limit.clamp(1, 500);
    let offset = offset.max(0);

    let mut entries = Vec::new();
    let mut push_row = |raw: String| {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
            entries.push(value);
        }
    };

    match query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
        Some(q) => {
            let pattern = history_like_pattern(q);
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT entry_json FROM request_history
                    WHERE lower(method_full_name) LIKE ?1
                       OR lower(service_name) LIKE ?1
                       OR lower(package_name) LIKE ?1
                       OR lower(url) LIKE ?1
                    ORDER BY timestamp DESC LIMIT ?2 OFFSET ?3
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![pattern, limit, offset], |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                push_row(row.map_err(|e| e.to_string())?);
            }
        }
        None => {
            let mut stmt = conn
                .prepare(
                    "SELECT entry_json FROM request_history ORDER BY timestamp DESC LIMIT ?1 OFFSET ?2",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![limit, offset], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for row in rows {
                push_row(row.map_err(|e| e.to_string())?);
            }
        }
    }
    Ok(entries)
}

/// How many history entries `db_list_history` with this `query` pages through (all of them without one).
pub(crate) fn db_count_history_matching(query: Option<String>) -> Result<i64, String> {
    let Some(q) = query.as_deref().map(str::trim).filter(|q| !q.is_empty()).map(str::to_owned) else {
        return db_count_history();
    };
    let conn = open_product_db()?;
    conn.query_row(
        "SELECT COUNT(*) FROM request_history WHERE lower(method_full_name) LIKE ?1 OR lower(service_name) LIKE ?1 OR lower(package_name) LIKE ?1 OR lower(url) LIKE ?1",
        params![history_like_pattern(&q)],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_count_history() -> Result<i64, String> {
    let conn = open_product_db()?;
    conn.query_row("SELECT COUNT(*) FROM request_history", [], |row| row.get(0))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_clear_history() -> Result<(), String> {
    let conn = open_product_db()?;
    conn.execute("DELETE FROM request_history", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// --- Error log ---
//
// Unified FE + BE error sink. Capped at ERROR_LOG_MAX_ROWS; oldest rows
// dropped on every insert. The frontend hits db_list_error_log on
// dialog open and slices in-memory (1k rows is ~1MB worst-case JSON).

const ERROR_LOG_MAX_ROWS: i64 = 1000;

fn insert_error_log_at(
    conn: &Connection,
    timestamp: i64,
    source: &str,
    severity: &str,
    scope: Option<&str>,
    message: &str,
    details: Option<&str>,
) -> Result<(), String> {
    conn.execute(
        r#"
        INSERT INTO error_log (timestamp, source, severity, scope, message, details)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        "#,
        params![timestamp, source, severity, scope, message, details],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        r#"
        DELETE FROM error_log WHERE id NOT IN (
            SELECT id FROM error_log ORDER BY timestamp DESC LIMIT ?1
        )
        "#,
        params![ERROR_LOG_MAX_ROWS],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Frontend-facing command. Source typically "fe" but we accept any
/// short string so Rust callers can route through the same SQL path.
#[tauri::command]
pub(crate) fn db_record_error_log(
    source: String,
    severity: String,
    scope: Option<String>,
    message: String,
    details: Option<String>,
) -> Result<(), String> {
    if source.trim().is_empty() || message.trim().is_empty() {
        return Err("source and message are required".to_string());
    }
    let conn = open_product_db()?;
    insert_error_log_at(
        &conn,
        unix_millis(),
        &source,
        &severity,
        scope.as_deref(),
        &message,
        details.as_deref(),
    )
}

/// Rust-side shortcut so internal failure points can record without
/// going through the IPC layer. Errors here are swallowed — logging
/// must never tank the caller.
pub(crate) fn record_be_error_log(
    severity: &str,
    scope: &str,
    message: &str,
    details: Option<&str>,
) {
    if let Ok(conn) = open_product_db() {
        let _ = insert_error_log_at(
            &conn,
            unix_millis(),
            "be",
            severity,
            Some(scope),
            message,
            details,
        );
    }
}

#[tauri::command]
pub(crate) fn db_list_error_log() -> Result<Vec<serde_json::Value>, String> {
    let conn = open_product_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, timestamp, source, severity, scope, message, details \
             FROM error_log ORDER BY timestamp DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![ERROR_LOG_MAX_ROWS], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?,
                "timestamp": row.get::<_, i64>(1)?,
                "source": row.get::<_, String>(2)?,
                "severity": row.get::<_, String>(3)?,
                "scope": row.get::<_, Option<String>>(4)?,
                "message": row.get::<_, String>(5)?,
                "details": row.get::<_, Option<String>>(6)?,
            }))
        })
        .map_err(|e| e.to_string())?;

    let mut entries = Vec::new();
    for row in rows {
        entries.push(row.map_err(|e| e.to_string())?);
    }
    Ok(entries)
}

#[tauri::command]
pub(crate) fn db_count_error_log_since(since: i64) -> Result<i64, String> {
    let conn = open_product_db()?;
    conn.query_row(
        "SELECT COUNT(*) FROM error_log WHERE timestamp > ?1",
        params![since],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn db_clear_error_log() -> Result<(), String> {
    let conn = open_product_db()?;
    conn.execute("DELETE FROM error_log", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod product_db_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db_path(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("penguin-db-{name}-{nonce}"))
            .join("penguin.sqlite3")
    }

    #[test]
    fn the_schema_runs_once_per_file_and_again_for_a_replaced_one() {
        let path = temp_db_path("schema-once");
        let has_kv = |conn: &Connection| conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = 'app_kv'", [], |r| r.get::<_, i64>(0)).unwrap() == 1;
        assert!(has_kv(&open_product_db_at(&path).unwrap()));
        assert!(schema_applied().lock().unwrap().iter().any(|(p, _)| p == &path), "remembered for this file");
        // A later open does not run it again: a table dropped by hand stays dropped until the file changes.
        open_product_db_at(&path).unwrap().execute_batch("DROP TABLE app_kv").unwrap();
        assert!(!has_kv(&open_product_db_at(&path).unwrap()));
        // A replaced (new) file gets its schema.
        fs::remove_file(&path).unwrap();
        for extra in ["-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{extra}", path.display()));
        }
        assert!(has_kv(&open_product_db_at(&path).unwrap()));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn absent_app_value_delete_does_not_wait_on_a_held_writer() {
        let path = temp_db_path("delete-under-writer");
        let mut writer = open_product_db_at(&path).unwrap();
        writer
            .execute(
                "INSERT INTO app_kv(key,value,updated_at) VALUES ('present','x',1)",
                [],
            )
            .unwrap();
        let held = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        held.execute("UPDATE app_kv SET updated_at = 2 WHERE key = 'present'", [])
            .unwrap();
        let started = std::time::Instant::now();
        app_value_delete_at(&path, "rest:secret:absent::handle").unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "an absent key must not wait for the writer lock"
        );
        held.commit().unwrap();
        app_value_delete_at(&path, "present").unwrap();
        let left: i64 = writer
            .query_row("SELECT COUNT(*) FROM app_kv WHERE key='present'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn history_rows_round_trip_with_response_and_trim() {
        let path = temp_db_path("history");
        let conn = open_product_db_at(&path).unwrap();

        for i in 0..5 {
            let entry = serde_json::json!({
                "id": format!("hist_{i}"),
                "timestamp": i * 10,
                "protocol": "grpc",
                "methodFullName": format!("pkg.Svc.Method{i}"),
                "serviceName": "Svc",
                "packageName": "@snsoft/pkg",
                "url": "http://localhost:5006",
                "requestBody": "{}",
                "response": { "status": "OK", "statusCode": 200, "body": "{\"x\":1}" },
            });
            put_history_entry_at(&conn, &entry, 3).unwrap();
        }

        // Trimmed to max_size=3, newest first.
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM request_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 3);

        let newest: String = conn
            .query_row(
                "SELECT entry_json FROM request_history ORDER BY timestamp DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&newest).unwrap();
        assert_eq!(parsed["id"], "hist_4");
        // Full response archived with the row.
        assert_eq!(parsed["response"]["statusCode"], 200);

        // Upsert by id replaces instead of duplicating.
        let updated = serde_json::json!({
            "id": "hist_4",
            "timestamp": 40,
            "protocol": "grpc",
            "methodFullName": "pkg.Svc.Method4",
            "serviceName": "Svc",
            "packageName": "@snsoft/pkg",
            "url": "http://localhost:5006",
            "response": { "status": "ERROR", "statusCode": 500 },
        });
        put_history_entry_at(&conn, &updated, 3).unwrap();
        let count_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM request_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count_after, 3);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn product_db_schema_can_store_app_values() {
        let path = temp_db_path("kv");
        let conn = open_product_db_at(&path).unwrap();
        conn.execute(
            r#"
            INSERT INTO app_kv (key, value, updated_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at
            "#,
            params!["penguin-theme", "dark", 10_i64],
        )
        .unwrap();

        let value: String = conn
            .query_row(
                "SELECT value FROM app_kv WHERE key = ?1",
                params!["penguin-theme"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value, "dark");

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn app_kv_sensitive_key_guard_covers_rest_redis_and_broker_secrets() {
        assert!(is_sensitive_app_value_key(
            "rest:secret:penguin-rest::req-1"
        ));
        assert!(is_sensitive_app_value_key("redis:secret:redis-123"));
        // Broker secrets are shaped `rest:secret:penguin-broker::conn:<id>` today
        // (see `BROKER_SECRET_KEY_MARKER`'s doc comment) — asserted independent of
        // that `rest:` prefix so the guard doesn't silently regress if the shape
        // changes.
        assert!(is_sensitive_app_value_key(
            "rest:secret:penguin-broker::conn:1"
        ));
        assert!(!is_sensitive_app_value_key("penguin-theme"));
        assert!(reject_sensitive_app_value_key("rest:secret:x").is_err());
        assert!(reject_sensitive_app_value_key("redis:secret:x").is_err());
        assert!(reject_sensitive_app_value_key("rest:secret:penguin-broker::conn:1").is_err());
        assert!(reject_sensitive_app_value_key("penguin-history").is_ok());
    }

    #[test]
    fn product_db_schema_can_store_saved_requests() {
        let path = temp_db_path("saved");
        let conn = open_product_db_at(&path).unwrap();
        conn.execute(
            r#"
            INSERT INTO saved_requests (
                id, name, saved_at, protocol, method_full_name,
                service_name, package_name, url, entry_json
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            "#,
            params![
                "saved_1",
                "Auth.login",
                10_i64,
                "grpc-web",
                "Auth.login",
                "Auth",
                "@snsoft/auth-grpc-web",
                "{{URL}}",
                r#"{"id":"saved_1","name":"Auth.login","savedAt":10}"#,
            ],
        )
        .unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM saved_requests", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    /// An earlier Penguin's database in its own folder: one table, one row.
    fn earlier_db(name: &str, wal: bool) -> (PathBuf, PathBuf) {
        let earlier = temp_db_path(name);
        fs::create_dir_all(earlier.parent().unwrap()).unwrap();
        let conn = Connection::open(&earlier).unwrap();
        if wal {
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
        }
        conn.execute_batch("CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO app_kv VALUES ('list', 'earlier');").unwrap();
        drop(conn);
        let own = earlier.with_file_name(DB_FILE);
        (earlier, own)
    }

    fn list_of(path: &Path) -> String {
        Connection::open(path).unwrap().query_row("SELECT value FROM app_kv WHERE key = 'list'", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn the_first_run_copies_the_earlier_database_and_then_the_two_part() {
        for wal in [false, true] {
            let (earlier, own) = earlier_db(if wal { "own-wal" } else { "own" }, wal);
            let before = fs::read(&earlier).unwrap();
            assert!(copy_earlier_database(&earlier, &own).unwrap());
            assert_eq!(fs::read(&earlier).unwrap(), before, "the earlier file is only read");
            assert_eq!(list_of(&own), "earlier");
            // The earlier Penguin rewrites its list (as it does on every start): this build does not see it,
            Connection::open(&earlier).unwrap().execute("UPDATE app_kv SET value = 'rewritten'", []).unwrap();
            assert!(!copy_earlier_database(&earlier, &own).unwrap(), "copied once only");
            assert_eq!(list_of(&own), "earlier");
            // and what this build writes stays out of the earlier file.
            Connection::open(&own).unwrap().execute("UPDATE app_kv SET value = 'own'", []).unwrap();
            assert_eq!(list_of(&earlier), "rewritten");
            let leftovers: Vec<String> = fs::read_dir(own.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.contains("copying")).collect();
            assert!(leftovers.is_empty(), "{leftovers:?}");
            let _ = fs::remove_dir_all(own.parent().unwrap());
        }
    }

    #[test]
    fn a_new_install_copies_nothing_and_a_failed_copy_leaves_nothing() {
        let (earlier, own) = earlier_db("own-none", false);
        fs::remove_file(&earlier).unwrap();
        assert!(!copy_earlier_database(&earlier, &own).unwrap());
        assert!(!own.exists());
        // Not a database: the copy fails, says so, and no half-written file is taken for this build's database.
        fs::write(&earlier, b"not a database, only text ".repeat(64)).unwrap();
        let error = copy_earlier_database(&earlier, &own).unwrap_err();
        assert!(error.contains("could not copy the earlier Penguin's database"), "{error}");
        let names: Vec<String> = fs::read_dir(own.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec![EARLIER_DB_FILE.to_string()]);
        let _ = fs::remove_dir_all(own.parent().unwrap());
    }

    #[cfg(not(feature = "owned-fixture-db"))]
    #[test]
    fn opening_from_many_threads_copies_once() {
        let (earlier, own) = earlier_db("own-threads", true);
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let (earlier, own) = (earlier.clone(), own.clone());
                std::thread::spawn(move || own_database(&earlier, &own).and_then(|()| open_product_db_at(&own).map(drop)))
            })
            .collect();
        for thread in threads {
            thread.join().unwrap().unwrap();
        }
        assert_eq!(list_of(&own), "earlier");
        let _ = fs::remove_dir_all(own.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn the_database_is_readable_by_this_user_only() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        // A copy of an earlier database,
        let (earlier, own) = earlier_db("own-private", false);
        fs::set_permissions(&earlier, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(copy_earlier_database(&earlier, &own).unwrap());
        assert_eq!(mode(&own), 0o600);
        // a new one,
        let fresh = temp_db_path("private-new");
        drop(open_product_db_at(&fresh).unwrap());
        assert_eq!(mode(&fresh), 0o600);
        // and one made wider before this rule.
        let wide = temp_db_path("private-wide");
        fs::create_dir_all(wide.parent().unwrap()).unwrap();
        drop(Connection::open(&wide).unwrap().execute_batch("CREATE TABLE t (x)"));
        fs::set_permissions(&wide, fs::Permissions::from_mode(0o644)).unwrap();
        drop(open_product_db_at(&wide).unwrap());
        assert_eq!(mode(&wide), 0o600);
        for path in [&own, &fresh, &wide] {
            let _ = fs::remove_dir_all(path.parent().unwrap());
        }
    }
}

#[cfg(all(
    test,
    feature = "owned-fixture-db"
))]
mod native_fixture_tests {
    use super::penguin_db_path;
    use crate::startup::test_support::OwnedFixture;
    use std::env;
    use std::path::PathBuf;

    const ROOT_ENV: &str = "BROKER_PHASE_E_NATIVE_FIXTURE_ROOT";
    static ROOT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    struct RestoreRoot(Option<std::ffi::OsString>);
    impl Drop for RestoreRoot {
        fn drop(&mut self) {
            if let Some(value) = &self.0 {
                env::set_var(ROOT_ENV, value);
            } else {
                env::remove_var(ROOT_ENV);
            }
        }
    }

    #[test]
    fn native_fixture_database_never_falls_back_to_user_home() {
        let _lock = ROOT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = RestoreRoot(env::var_os(ROOT_ENV));
        env::remove_var(ROOT_ENV);
        assert!(
            penguin_db_path().is_err(),
            "missing fixture root must fail closed"
        );
        env::set_var(ROOT_ENV, "relative-fixture");
        assert!(penguin_db_path().is_err());
        env::set_var(ROOT_ENV, env::temp_dir());
        assert!(
            penguin_db_path().is_err(),
            "shared temp root is not an owned fixture"
        );
    }

    #[test]
    fn native_fixture_database_is_confined_to_owned_temp_root() {
        let _lock = ROOT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = RestoreRoot(env::var_os(ROOT_ENV));
        let root = OwnedFixture::new();
        env::set_var(ROOT_ENV, root.path());
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        assert_eq!(
            penguin_db_path().unwrap(),
            canonical.join("penguin.sqlite3")
        );
        let outside = OwnedFixture::new();
        let alias = root.path().join("penguin.sqlite3");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path().join("user-data.sqlite3"), alias).unwrap();
            assert!(
                penguin_db_path().is_err(),
                "fixture database symlink must be rejected"
            );
        }
        env::set_var(ROOT_ENV, PathBuf::from(root.path()).join(".."));
        assert!(penguin_db_path().is_err());
    }

    #[test]
    #[cfg(unix)]
    fn native_fixture_database_rejects_aliased_files_and_shared_roots() {
        use std::os::unix::fs::PermissionsExt;
        let _lock = ROOT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = RestoreRoot(env::var_os(ROOT_ENV));
        let root = OwnedFixture::new();
        let outside = OwnedFixture::new();
        let source = outside.path().join("untouched.sqlite3");
        std::fs::write(&source, b"outside marker").unwrap();
        env::set_var(ROOT_ENV, root.path());
        let target = root.path().join("penguin.sqlite3");
        std::fs::hard_link(&source, &target).unwrap();
        assert!(
            penguin_db_path().is_err(),
            "hard links can alias an outside database"
        );
        std::fs::remove_file(&target).unwrap();
        for name in [
            "penguin.sqlite3-wal",
            "penguin.sqlite3-shm",
            "penguin.sqlite3-journal",
        ] {
            let alias = root.path().join(name);
            std::os::unix::fs::symlink(&source, &alias).unwrap();
            assert!(
                penguin_db_path().is_err(),
                "SQLite sidecars must stay owned"
            );
            std::fs::remove_file(alias).unwrap();
        }
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            penguin_db_path().is_err(),
            "shared root is not a private fixture"
        );
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let alias = outside.path().join("penguin-phase-e-alias");
        std::os::unix::fs::symlink(root.path(), &alias).unwrap();
        env::set_var(ROOT_ENV, &alias);
        assert!(penguin_db_path().is_err(), "root symlink must be rejected");
        assert_eq!(std::fs::read(source).unwrap(), b"outside marker");
    }

    #[test]
    fn native_fixture_database_schema_and_rows_stay_in_owned_root() {
        let _lock = ROOT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = RestoreRoot(env::var_os(ROOT_ENV));
        let root = OwnedFixture::new();
        env::set_var(ROOT_ENV, root.path());
        let path = penguin_db_path().unwrap();
        assert_eq!(
            path.parent().unwrap(),
            std::fs::canonicalize(root.path()).unwrap()
        );
        {
            let db = super::open_product_db().unwrap();
            db.execute(
                "INSERT INTO app_kv(key,value,updated_at) VALUES ('fixture','owned',1)",
                [],
            )
            .unwrap();
        }
        let db = super::open_product_db().unwrap();
        let value: String = db
            .query_row("SELECT value FROM app_kv WHERE key='fixture'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(value, "owned");
        assert!(path.is_file());
    }
}
