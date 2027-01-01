//! 菜单栏 (approved 2026-12-20, like Snipaste): Penguin keeps running in the macOS menu bar.
//! - The menu bar icon's menu: two status lines (the app and its AI tools; the Lark sign-in and the network check),
//!   打开 Penguin 窗口, 开机时自动在这里启动 (`login_item`) and 退出 Penguin. A left click opens it.
//! - Closing the window hides it and drops the Dock icon (Accessory); the app, the AI bridge and everything it runs
//!   keep going. Opening the window (the menu, the Dock, launching Penguin.app again, a penguin:// link, the AI's
//!   penguin_open, an AI confirmation) brings the Dock icon back (Regular). ⌘Q and 退出 Penguin quit for real.
//! - `--background` (the login item, an AI client starting Penguin): no window and no Dock icon at start.
//!   Only product builds have the menu bar (`active`); fixture and test builds keep the old behaviour (closing quits).
pub(crate) mod login_item;
#[cfg(test)]
mod tests;

use std::ffi::OsStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

pub(crate) const BACKGROUND_ARG: &str = "--background";
const OPEN_ID: &str = "menu-bar.open";
const AT_LOGIN_ID: &str = "menu-bar.at-login";
const QUIT_ID: &str = "menu-bar.quit";
/// How often the status lines are read again while the app runs (they are also read on every click).
const REFRESH_EVERY: Duration = Duration::from_secs(15);
/// A native full-screen window leaves full screen before it hides (macOS' animation), or a black space stays.
const LEAVE_FULLSCREEN: Duration = Duration::from_millis(900);

static ACTIVE: AtomicBool = AtomicBool::new(false);

/// Whether the menu bar icon is up: closing the window hides it instead of quitting.
pub(crate) fn active() -> bool {
    ACTIVE.load(Ordering::Relaxed)
}

/// Whether this launch (or a second launch's argv, the first item being the program) asks for no window.
pub(crate) fn wants_background<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter().skip(1).any(|arg| arg.as_ref() == OsStr::new(BACKGROUND_ARG))
}

/// What Tauri's restart (强制更新's 重新启动) runs again: this launch's arguments without `--background`, since only a
/// click in the visible window restarts Penguin and the new one must show its window. Managed before Tauri's own.
pub(crate) fn restart_env() -> tauri::Env {
    let mut env = tauri::Env::default();
    env.args_os = without_background(std::mem::take(&mut env.args_os));
    env
}

pub(crate) fn without_background(mut args: Vec<std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    args.retain(|arg| arg.as_os_str() != OsStr::new(BACKGROUND_ARG));
    args
}

/// Shows the main window in front, with its Dock icon.
pub(crate) fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    if active() {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
        // A launch with `open -j` starts the app hidden.
        let _ = app.show();
    }
    if let Some(window) = app.get_webview_window("main") {
        // The owner (12-24): every open fills the screen. Only a hidden window is maximized, so a size picked while it
        // is open stays until it is closed.
        let opening = !window.is_visible().unwrap_or(true);
        let _ = window.show();
        let _ = window.unminimize();
        if opening {
            let _ = window.maximize();
        }
        let _ = window.set_focus();
    }
}

/// The window's close button: hide it and the Dock icon; Penguin keeps running in the menu bar.
pub(crate) fn hide_main_window<R: Runtime>(window: &tauri::Window<R>) {
    if window.is_fullscreen().unwrap_or(false) {
        let _ = window.set_fullscreen(false);
        let window = window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(LEAVE_FULLSCREEN);
            finish_hide(&window);
        });
        return;
    }
    finish_hide(window);
}

fn finish_hide<R: Runtime>(window: &tauri::Window<R>) {
    let _ = window.hide();
    #[cfg(target_os = "macos")]
    let _ = window.app_handle().set_activation_policy(tauri::ActivationPolicy::Accessory);
}

// --- the status lines -------------------------------------------------------------------------------

/// What the two status lines say, read from the same state the MCP tools penguin_login_status and network_status use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Snapshot {
    /// The AI bridge listens.
    pub bridge: bool,
    /// 强制更新: a newer Penguin must be installed first.
    pub update_blocked: bool,
    /// The Lark sign-in lets Penguin be used.
    pub signed_in: bool,
    /// The sign-in is being checked.
    pub checking: bool,
    /// 使用须知 accepted by the signed-in person.
    pub terms: bool,
    /// The network check: rows up, rows, and whether a round has run.
    pub net_up: u32,
    pub net_total: u32,
    pub net_checked: bool,
}

pub(crate) fn status_lines(s: &Snapshot) -> [String; 2] {
    let first = if s.update_blocked {
        "在运行 · 需要更新，请打开窗口"
    } else if !s.bridge {
        "在运行 · AI 工具准备中"
    } else if !s.signed_in {
        "在运行 · AI 工具等待登录"
    } else if !s.terms {
        "在运行 · 请在窗口里同意使用须知"
    } else {
        "在运行 · AI 工具可用"
    };
    let second = if s.signed_in {
        if !s.net_checked {
            "Lark 已登录 · 网络检查中".to_string()
        } else {
            format!("Lark 已登录 · 网络 {}/{}", s.net_up, s.net_total)
        }
    } else if s.checking {
        "Lark 正在确认登录…".to_string()
    } else {
        "Lark 未登录 · 请打开窗口登录".to_string()
    };
    [first.to_string(), second]
}

fn snapshot() -> Snapshot {
    let net = crate::sase_gate::status();
    Snapshot {
        #[cfg(unix)]
        bridge: crate::ai_bridge::server::status().0,
        #[cfg(not(unix))]
        bridge: false,
        update_blocked: crate::app_update::blocked(),
        signed_in: crate::lark_login::lets_in(),
        checking: crate::lark_login::checking(),
        terms: crate::terms::accepted(),
        net_up: net.up,
        net_total: net.total,
        net_checked: net.last_round_at.is_some(),
    }
}

// --- the menu bar icon --------------------------------------------------------------------------------

struct Items<R: Runtime> {
    status: MenuItem<R>,
    login: MenuItem<R>,
    at_login: CheckMenuItem<R>,
    shown: Mutex<[String; 2]>,
    identifier: String,
}

/// Reads the status again and changes only what differs. Off the main thread (each change is sent to it).
fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let Some(items) = app.try_state::<Items<R>>() else { return };
    let lines = status_lines(&snapshot());
    {
        let mut shown = items.shown.lock().unwrap_or_else(|e| e.into_inner());
        if shown[0] != lines[0] {
            let _ = items.status.set_text(&lines[0]);
        }
        if shown[1] != lines[1] {
            let _ = items.login.set_text(&lines[1]);
        }
        *shown = lines;
    }
    // The check follows the file (the owner, or another Penguin, may have changed it).
    let on = login_item::installed_now(&items.identifier);
    if items.at_login.is_checked().ok() != Some(on) {
        let _ = items.at_login.set_checked(on);
    }
}

fn refresh_soon<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    std::thread::spawn(move || refresh(&app));
}

fn install_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let identifier = app.config().identifier.clone();
    let lines = status_lines(&snapshot());
    let status = MenuItem::with_id(app, "menu-bar.status", &lines[0], false, None::<&str>)?;
    let login = MenuItem::with_id(app, "menu-bar.login", &lines[1], false, None::<&str>)?;
    let open = MenuItem::with_id(app, OPEN_ID, "打开 Penguin 窗口", true, None::<&str>)?;
    let at_login = CheckMenuItem::with_id(app, AT_LOGIN_ID, "开机时自动在这里启动", true, login_item::installed_now(&identifier), None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT_ID, "退出 Penguin", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&status, &login, &PredefinedMenuItem::separator(app)?, &open, &at_login, &PredefinedMenuItem::separator(app)?, &quit],
    )?;
    app.manage(Items { status, login, at_login, shown: Mutex::new(lines), identifier });
    TrayIconBuilder::with_id("penguin")
        .icon(tauri::include_image!("./icons/tray-template.png"))
        .icon_as_template(true)
        .tooltip("Penguin")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN_ID => show_main_window(app),
            QUIT_ID => app.exit(0),
            AT_LOGIN_ID => {
                // The check item has already flipped itself: apply it off the main thread, undo it if that fails.
                let app = app.clone();
                std::thread::spawn(move || {
                    let Some(items) = app.try_state::<Items<R>>() else { return };
                    let want = items.at_login.is_checked().unwrap_or(false);
                    if let Err(e) = login_item::set_wanted(&items.identifier, want) {
                        eprintln!("[menu bar] {e}");
                    }
                    refresh(&app);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { .. } = event {
                refresh_soon(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// From setup, in product builds: the menu bar icon and its status timer, the login item, and (for `--background`)
/// no Dock icon. Without the icon (it failed) a background start shows its window after all: see lib.rs.
pub(crate) fn start(app: &mut tauri::App, background: bool) {
    let handle = app.handle().clone();
    match install_tray(&handle) {
        Ok(()) => {
            ACTIVE.store(true, Ordering::Relaxed);
            // With its window hidden Penguin would be put in App Nap (timers and work slowed down); the AI's calls must
            // be served as fast as with the window open. The Mac may still go to sleep. Held for the whole process.
            #[cfg(target_os = "macos")]
            {
                use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
                let activity = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                    &NSString::from_str("Penguin serves AI tools from the menu bar"),
                );
                std::mem::forget(activity);
            }
            std::thread::spawn(move || loop {
                std::thread::sleep(REFRESH_EVERY);
                refresh(&handle);
            });
        }
        Err(e) => eprintln!("[menu bar] the menu bar icon could not be made: {e}"),
    }
    #[cfg(target_os = "macos")]
    {
        let identifier = app.config().identifier.clone();
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            login_item::sync_at_start(&identifier);
            refresh(&handle);
        });
        if background {
            app.set_activation_policy(if active() { tauri::ActivationPolicy::Accessory } else { tauri::ActivationPolicy::Regular });
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = background;
}
