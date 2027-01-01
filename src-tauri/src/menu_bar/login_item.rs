//! 开机时自动在这里启动: one per-user LaunchAgent, `~/Library/LaunchAgents/<identifier>.login.plist`, that starts
//! Penguin in the background at login (`open -g -j -a <Penguin.app> --args --background`: no window, no Dock icon, only
//! the menu bar icon). On by default: the first start of a build with the menu bar turns it on; the owner's choice is
//! kept in app_kv (`SETTING_KEY`, "on" / "off") and the tray's check item changes it. Penguin writes and removes only
//! this one file, and never loads it into launchd itself (that would start a second launch now); launchd reads it at
//! the next login.
use std::path::{Path, PathBuf};

pub(crate) const SETTING_KEY: &str = "menuBar.launchAtLogin";

pub(crate) fn label(identifier: &str) -> String {
    format!("{identifier}.login")
}

pub(crate) fn plist_path(home: &Path, identifier: &str) -> PathBuf {
    home.join("Library").join("LaunchAgents").join(format!("{}.plist", label(identifier)))
}

/// On unless the owner turned it off (nothing stored yet: on).
pub(crate) fn wanted(stored: Option<&str>) -> bool {
    stored != Some("off")
}

pub(crate) fn program_arguments(bundle: &Path) -> Vec<String> {
    let bundle = bundle.to_string_lossy().into_owned();
    ["/usr/bin/open", "-g", "-j", "-a", bundle.as_str(), "--args", super::BACKGROUND_ARG]
        .iter()
        .map(|arg| arg.to_string())
        .collect()
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// The LaunchAgent: run once at login, in the GUI session only, never kept alive (quitting Penguin keeps it quit).
pub(crate) fn plist(identifier: &str, bundle: &Path) -> String {
    let arguments: String = program_arguments(bundle)
        .iter()
        .map(|arg| format!("\t\t<string>{}</string>\n", escape(arg)))
        .collect();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
\t<key>Label</key>\n\
\t<string>{label}</string>\n\
\t<key>AssociatedBundleIdentifiers</key>\n\
\t<array>\n\
\t\t<string>{identifier}</string>\n\
\t</array>\n\
\t<key>ProgramArguments</key>\n\
\t<array>\n\
{arguments}\t</array>\n\
\t<key>RunAtLoad</key>\n\
\t<true/>\n\
\t<key>KeepAlive</key>\n\
\t<false/>\n\
\t<key>LimitLoadToSessionType</key>\n\
\t<string>Aqua</string>\n\
\t<key>ProcessType</key>\n\
\t<string>Interactive</string>\n\
</dict>\n\
</plist>\n",
        label = escape(&label(identifier)),
        identifier = escape(identifier),
    )
}

/// `.../Penguin.app/Contents/MacOS/penguin` -> `.../Penguin.app`. None for a dev build (no bundle) and for a copy
/// macOS runs from a translocated path (a quarantined download), whose path is gone after this launch.
pub(crate) fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let shaped = macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && bundle.extension()? == "app";
    (shaped && !bundle.to_string_lossy().contains("/AppTranslocation/")).then(|| bundle.to_path_buf())
}

/// Writes the agent (only when its text differs): a temporary file in the same folder, then a rename.
pub(crate) fn write(path: &Path, body: &str) -> Result<bool, String> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(body) {
        return Ok(false);
    }
    let dir = path.parent().ok_or("login item: no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("login item: {}: {e}", dir.display()))?;
    let tmp = dir.join(format!(".{}.tmp-{}", path.file_name().and_then(|n| n.to_str()).unwrap_or("plist"), std::process::id()));
    let result = (|| {
        std::fs::write(&tmp, body).map_err(|e| format!("login item: {}: {e}", tmp.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).map_err(|e| format!("login item: {e}"))?;
        }
        std::fs::rename(&tmp, path).map_err(|e| format!("login item: {}: {e}", path.display()))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map(|()| true)
}

/// Removes the agent (absent already: fine).
pub(crate) fn remove(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("login item: {}: {e}", path.display())),
    }
}

/// Puts the agent in the wanted state. Turning it on needs the bundle Penguin runs from.
pub(crate) fn apply(home: &Path, identifier: &str, bundle: Option<&Path>, want: bool) -> Result<(), String> {
    let path = plist_path(home, identifier);
    if !want {
        return remove(&path);
    }
    let bundle = bundle.ok_or("开机启动只能从 Penguin.app 设置 / only Penguin.app can start at login")?;
    write(&path, &plist(identifier, bundle)).map(|_| ())
}

pub(crate) fn installed(home: &Path, identifier: &str) -> bool {
    plist_path(home, identifier).is_file()
}

fn current_bundle() -> Option<PathBuf> {
    bundle_of(&std::env::current_exe().ok()?)
}

/// At start (product builds): the first start turns it on, then the agent follows the stored choice and the bundle
/// Penguin runs from (an app moved or replaced in place is picked up). A dev build (no bundle) leaves the file alone.
pub(crate) fn sync_at_start(identifier: &str) {
    let stored = crate::db::app_value_get_internal(SETTING_KEY.into()).ok().flatten();
    if stored.is_none() {
        if let Err(e) = crate::db::app_value_set_internal(SETTING_KEY.into(), "on".into()) {
            eprintln!("[menu bar] storing the login item choice: {e}");
        }
    }
    let (Some(home), Some(bundle)) = (crate::app_paths::home_dir(), current_bundle()) else { return };
    if let Err(e) = apply(&home, identifier, Some(&bundle), wanted(stored.as_deref())) {
        eprintln!("[menu bar] {e}");
    }
}

/// The tray's check item: change the agent, then keep the choice.
pub(crate) fn set_wanted(identifier: &str, want: bool) -> Result<(), String> {
    let home = crate::app_paths::home_dir().ok_or("login item: no home folder")?;
    apply(&home, identifier, current_bundle().as_deref(), want)?;
    crate::db::app_value_set_internal(SETTING_KEY.into(), if want { "on" } else { "off" }.into())
}

pub(crate) fn installed_now(identifier: &str) -> bool {
    crate::app_paths::home_dir().is_some_and(|home| installed(&home, identifier))
}
