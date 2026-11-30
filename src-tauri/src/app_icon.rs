//! macOS keeps a cached copy of the app icon (LaunchServices + Dock). An update
//! that replaces the .app in place does not invalidate it, so the Dock can keep
//! showing the previous version's icon. Touching the bundle and re-registering
//! it with LaunchServices makes macOS read the new icon.

#[cfg(target_os = "macos")]
const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/// `.../Penguin.app/Contents/MacOS/penguin` -> `.../Penguin.app`; None for dev builds.
#[cfg(target_os = "macos")]
fn bundle_path() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bundle = exe.parent()?.parent()?.parent()?.to_path_buf();
    (bundle.extension()? == "app").then_some(bundle)
}

#[cfg(target_os = "macos")]
fn refresh() -> Result<(), String> {
    let Some(bundle) = bundle_path() else { return Ok(()) };
    for (bin, args) in [("/usr/bin/touch", vec![]), (LSREGISTER, vec!["-f"])] {
        let status = std::process::Command::new(bin)
            .args(args)
            .arg(&bundle)
            .status()
            .map_err(|e| format!("{bin}: {e}"))?;
        if !status.success() {
            return Err(format!("{bin} exited with {status}"));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn refresh() -> Result<(), String> {
    Ok(())
}

/// Called by the updater right before relaunch, so the relaunched app's Dock tile
/// is drawn from the new bundle.
#[tauri::command]
pub fn refresh_app_icon_cache() -> Result<(), String> {
    refresh()
}

/// Startup path: covers updates installed by an older version (which lacks the
/// pre-relaunch call) and manual drag-to-Applications installs. Runs once per version.
pub fn refresh_on_version_change(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let marker = dir.join("icon-cache-version");
    let version = app.package_info().version.to_string();
    if std::fs::read_to_string(&marker).ok().as_deref() == Some(version.as_str()) {
        return;
    }
    if refresh().is_ok() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(&marker, version);
    }
}
