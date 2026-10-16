//! Product startup work is dispatched through one boundary so fixture builds
//! can exercise the UI without maintaining or installing user-global state.

pub(crate) fn run_product_services(start: impl FnOnce()) {
    let full = full_startup_enabled().expect("invalid owned full-startup context");
    if !cfg!(any(
        feature = "phase-e-native-harness",
        feature = "owned-fixture-db"
    )) || full {
        start();
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FullStartupAssets {
    version: u32,
    pub(crate) cli_bundle: std::path::PathBuf,
    pub(crate) mcp_bundle: std::path::PathBuf,
    cli_sha256: String,
    mcp_sha256: String,
    node_sha256: String,
}

pub(crate) fn full_startup_enabled() -> Result<bool, String> {
    match std::env::var_os("BROKER_PHASE_E_NATIVE_FULL_STARTUP") {
        None => Ok(false),
        Some(value) if value == "1" => {
            if !crate::app_paths::uses_owned_home() { return Err("full owned startup requires a fixture build/context".into()); }
            full_startup_assets()?;
            Ok(true)
        }
        Some(_) => Err("BROKER_PHASE_E_NATIVE_FULL_STARTUP must be exactly 1 or absent".into()),
    }
}

pub(crate) fn full_startup_assets() -> Result<FullStartupAssets, String> {
    #[cfg(all(unix, any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)))]
    {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        use sha2::{Digest, Sha256};
        // The first validated entry hashes bytes once. Later dispatch boundaries
        // reopen each asset without following links and reject any identity,
        // permission, size, mtime or ctime change. This is not OS race confinement.
        type Identity = (u64, u64, u64, u32, u32, i64, i64, i64, i64);
        static VERIFIED: std::sync::Mutex<Option<Vec<(std::path::PathBuf, String, Identity)>>> = std::sync::Mutex::new(None);
        let mut verified = VERIFIED.lock().map_err(|_| "startup asset validation poisoned")?;
        let mut identities = Vec::new();
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").ok_or("full startup root absent")?;
        if !std::path::Path::new(&root).join("home").exists() { return Err("full startup requires an existing private home".into()); }
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
        let assets: FullStartupAssets = serde_json::from_str(&io.read_text(".owned-startup.json")?.ok_or("full startup asset context absent")?).map_err(|e| e.to_string())?;
        if assets.version != 1 { return Err("unsupported full startup context version".into()); }
        for (path, expected) in [(assets.cli_bundle.join("penguin.mjs"), &assets.cli_sha256), (assets.cli_bundle.join("node"), &assets.node_sha256), (assets.mcp_bundle.join("dist/index.js"), &assets.mcp_sha256)] {
            if std::fs::canonicalize(&path).map_err(|e| e.to_string())? != path { return Err("owned startup asset alias".into()); }
            let mut file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&path).map_err(|e| e.to_string())?;
            let before = file.metadata().map_err(|e| e.to_string())?;
            if !before.is_file() || before.uid() != unsafe { libc::geteuid() } || before.mode() & 0o022 != 0 { return Err("unsafe owned startup asset".into()); }
            let identity = |m: &std::fs::Metadata| (m.dev(), m.ino(), m.len(), m.uid(), m.mode(), m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec());
            let key = (path.clone(), expected.clone(), identity(&before));
            if let Some(previous) = verified.as_ref() {
                if !previous.contains(&key) { return Err("owned startup asset changed after validation".into()); }
            } else {
            let mut hash = Sha256::new(); let mut buffer = [0u8; 65536];
            loop { let count = file.read(&mut buffer).map_err(|e| e.to_string())?; if count == 0 { break; } hash.update(&buffer[..count]); }
            if format!("{:x}", hash.finalize()) != *expected { return Err("owned startup asset hash mismatch".into()); }
            }
            let after = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if after.file_type().is_symlink() || identity(&before) != identity(&after) { return Err("owned startup asset changed".into()); }
            identities.push(key);
        }
        for profile in [".zprofile", ".zshrc"] { io.read_text(profile)?.ok_or("owned startup profile absent")?; }
        io.repository_roots()?;
        io.pin_full_startup()?;
        if verified.is_none() { *verified = Some(identities); }
        Ok(assets)
    }
    #[cfg(not(all(unix, any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test))))]
    Err("full owned startup is unavailable in this build".into())
}

pub(crate) fn task<T>(name: &str, run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let enabled = std::env::var_os("BROKER_PHASE_E_NATIVE_FULL_STARTUP").is_some();
    if enabled { eprintln!("PENGUIN_STARTUP {}", serde_json::json!({"task":name,"state":"begin","branch":"owned-full"})); }
    let result = run();
    #[cfg(all(unix,feature="phase-e-native-harness"))]
    if enabled {
        if let Ok(mut tasks)=MEASUREMENT_TASKS.lock() {
            let entry=tasks.entry(name.to_owned()).or_insert((0,true));entry.0+=1;entry.1 &= result.is_ok();
        }
    }
    if enabled { eprintln!("PENGUIN_STARTUP {}", serde_json::json!({"task":name,"state":if result.is_ok() {"done"} else {"error"},"branch":"owned-full","error":result.as_ref().err()})); }
    result
}

#[cfg(all(unix,feature="phase-e-native-harness"))]
static MEASUREMENT_TASKS:std::sync::Mutex<std::collections::BTreeMap<String,(u32,bool)>>=std::sync::Mutex::new(std::collections::BTreeMap::new());

#[cfg(all(unix,feature="phase-e-native-harness"))]
pub(crate) fn measurement_tasks_completed()->bool {
    let required=["migrate_legacy_pengvi_dir","capture_user_path","checkpoint_product_db","start_package_watcher","sync_knowledge_runtime_on_startup","prewarm","install_cli_command","sync_stable_mcp_server_on_startup","restore_watch_autostart"];
    MEASUREMENT_TASKS.lock().map(|tasks|required.iter().all(|name|tasks.get(*name)==Some(&(1,true)))).unwrap_or(false)
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    pub(crate) struct OwnedFixture(PathBuf);

    impl OwnedFixture {
        pub(crate) fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("penguin-phase-e-{}-{nonce}", std::process::id()));
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&path).expect("create owned test directory");
            Self(path)
        }

        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for OwnedFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::run_product_services;
    use super::test_support::OwnedFixture;

    #[test]
    #[cfg(feature = "owned-fixture-db")]
    fn owned_fixture_build_never_runs_product_startup() {
        let started = std::sync::atomic::AtomicBool::new(false);
        run_product_services(|| started.store(true, std::sync::atomic::Ordering::SeqCst));
        assert!(
            !started.load(std::sync::atomic::Ordering::SeqCst),
            "owned fixture builds must not install or maintain user-global services"
        );
    }

    #[test]
    fn native_fixture_product_services_write_only_in_product_builds() {
        let directory = OwnedFixture::new();
        let marker = directory.path().join("product-startup.txt");
        run_product_services(|| std::fs::write(&marker, "started").unwrap());
        if cfg!(any(
            feature = "phase-e-native-harness",
            feature = "owned-fixture-db"
        )) {
            assert!(
                !marker.exists(),
                "native fixture must not run product startup"
            );
        } else {
            assert_eq!(std::fs::read_to_string(marker).unwrap(), "started");
        }
    }
}
