use std::ffi::OsString;
use std::path::{Path, PathBuf};

use super::login_item;
use super::{status_lines, wants_background, without_background, Snapshot};

const ID: &str = "com.pengvi.app";

fn temp_home(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("penguin-menu-bar-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn background_argument_is_read_after_the_program_only() {
    assert!(wants_background(["/Applications/Penguin.app/Contents/MacOS/penguin", "--background"]));
    assert!(wants_background(["penguin", "-psn_0_12345", "--background"]));
    assert!(!wants_background(["penguin"]));
    assert!(!wants_background(Vec::<String>::new()));
    // The program's own path never counts, and only the exact flag does.
    assert!(!wants_background(["--background"]));
    assert!(!wants_background(["penguin", "--background=1", "--backgrounds", "background"]));
    // The single-instance callback hands over a second launch's argv as Strings.
    let argv: Vec<String> = vec!["penguin".into(), "penguin://open/client".into(), "--background".into()];
    assert!(wants_background(&argv));
}

#[test]
fn a_restart_never_keeps_the_background_argument() {
    let args: Vec<OsString> = ["penguin", "--background", "penguin://open/x", "--background"].iter().map(OsString::from).collect();
    assert_eq!(without_background(args), vec![OsString::from("penguin"), OsString::from("penguin://open/x")]);
    let plain: Vec<OsString> = vec!["penguin".into()];
    assert_eq!(without_background(plain.clone()), plain);
    assert!(super::restart_env().args_os.iter().all(|arg| arg != "--background"));
}

fn ready() -> Snapshot {
    Snapshot { bridge: true, update_blocked: false, signed_in: true, checking: false, terms: true, net_up: 7, net_total: 9, net_checked: true }
}

#[test]
fn status_lines_say_what_the_ai_and_the_sign_in_can_do() {
    assert_eq!(status_lines(&ready()), ["在运行 · AI 工具可用".to_string(), "Lark 已登录 · 网络 7/9".to_string()]);
    assert_eq!(status_lines(&Snapshot { net_checked: false, ..ready() })[1], "Lark 已登录 · 网络检查中");
    assert_eq!(status_lines(&Snapshot { net_up: 0, net_total: 0, ..ready() })[1], "Lark 已登录 · 网络 0/0");
    let out = Snapshot { signed_in: false, ..ready() };
    assert_eq!(status_lines(&out), ["在运行 · AI 工具等待登录".to_string(), "Lark 未登录 · 请打开窗口登录".to_string()]);
    assert_eq!(status_lines(&Snapshot { checking: true, ..out })[1], "Lark 正在确认登录…");
    assert_eq!(status_lines(&Snapshot { terms: false, ..ready() })[0], "在运行 · 请在窗口里同意使用须知");
    assert_eq!(status_lines(&Snapshot { bridge: false, ..ready() })[0], "在运行 · AI 工具准备中");
    // 强制更新 comes first: nothing else works until the update.
    assert_eq!(status_lines(&Snapshot { update_blocked: true, bridge: false, signed_in: false, ..ready() })[0], "在运行 · 需要更新，请打开窗口");
}

#[test]
fn login_item_is_on_unless_the_owner_turned_it_off() {
    assert!(login_item::wanted(None));
    assert!(login_item::wanted(Some("on")));
    assert!(!login_item::wanted(Some("off")));
    assert_eq!(login_item::SETTING_KEY, "menuBar.launchAtLogin");
}

#[test]
fn login_item_label_and_path() {
    assert_eq!(login_item::label(ID), "com.pengvi.app.login");
    assert_eq!(
        login_item::plist_path(Path::new("/Users/someone"), ID),
        PathBuf::from("/Users/someone/Library/LaunchAgents/com.pengvi.app.login.plist")
    );
}

#[test]
fn login_item_starts_the_bundle_in_the_background() {
    let bundle = Path::new("/Applications/Penguin.app");
    assert_eq!(
        login_item::program_arguments(bundle),
        ["/usr/bin/open", "-g", "-j", "-a", "/Applications/Penguin.app", "--args", "--background"]
    );
    let body = login_item::plist(ID, bundle);
    for needle in [
        "<key>Label</key>\n\t<string>com.pengvi.app.login</string>",
        "<string>/usr/bin/open</string>",
        "<string>/Applications/Penguin.app</string>",
        "<string>--background</string>",
        "<key>RunAtLoad</key>\n\t<true/>",
        "<key>KeepAlive</key>\n\t<false/>",
        "<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>",
        "<key>AssociatedBundleIdentifiers</key>\n\t<array>\n\t\t<string>com.pengvi.app</string>",
    ] {
        assert!(body.contains(needle), "missing {needle:?} in\n{body}");
    }
    // A path with XML's own characters stays one well-formed string.
    let odd = login_item::plist(ID, Path::new("/Users/a&b/<x> \"q\"/Penguin.app"));
    assert!(odd.contains("<string>/Users/a&amp;b/&lt;x&gt; &quot;q&quot;/Penguin.app</string>"), "{odd}");
}

#[cfg(target_os = "macos")]
#[test]
fn login_item_plist_passes_plutil_lint() {
    let home = temp_home("lint");
    for bundle in ["/Applications/Penguin.app", "/Users/a&b/<x> \"q\"/Penguin 测试.app"] {
        login_item::apply(&home, ID, Some(Path::new(bundle)), true).unwrap();
        let path = login_item::plist_path(&home, ID);
        let out = std::process::Command::new("/usr/bin/plutil").arg("-lint").arg(&path).output().unwrap();
        assert!(out.status.success(), "plutil -lint failed for {bundle}: {}", String::from_utf8_lossy(&out.stdout));
        // And it reads back as the same arguments.
        let json = std::process::Command::new("/usr/bin/plutil").args(["-convert", "json", "-o", "-"]).arg(&path).output().unwrap();
        let value: serde_json::Value = serde_json::from_slice(&json.stdout).unwrap();
        assert_eq!(value["Label"], "com.pengvi.app.login");
        assert_eq!(value["ProgramArguments"], serde_json::json!(login_item::program_arguments(Path::new(bundle))));
        assert_eq!(value["RunAtLoad"], true);
    }
    std::fs::remove_dir_all(&home).unwrap();
}

#[test]
fn login_item_toggle_writes_and_removes_only_its_own_file() {
    let home = temp_home("toggle");
    let agents = home.join("Library/LaunchAgents");
    std::fs::create_dir_all(&agents).unwrap();
    let neighbour = agents.join("com.example.other.plist");
    std::fs::write(&neighbour, "keep me").unwrap();
    let bundle = Path::new("/Applications/Penguin.app");

    assert!(!login_item::installed(&home, ID));
    login_item::apply(&home, ID, Some(bundle), true).unwrap();
    assert!(login_item::installed(&home, ID));
    let path = login_item::plist_path(&home, ID);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o644);
    }
    // The same text again is not rewritten; a moved app is.
    assert!(!login_item::write(&path, &login_item::plist(ID, bundle)).unwrap());
    assert!(login_item::write(&path, &login_item::plist(ID, Path::new("/Users/x/Applications/Penguin.app"))).unwrap());
    // Off removes it, twice is fine, and the neighbour stays.
    login_item::apply(&home, ID, Some(bundle), false).unwrap();
    login_item::apply(&home, ID, None, false).unwrap();
    assert!(!login_item::installed(&home, ID));
    assert_eq!(std::fs::read_to_string(&neighbour).unwrap(), "keep me");
    // No leftovers from the temporary file.
    let names: Vec<_> = std::fs::read_dir(&agents).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, vec![std::ffi::OsString::from("com.example.other.plist")]);
    // Turning it on needs the bundle (a dev build has none).
    assert!(login_item::apply(&home, ID, None, true).is_err());
    assert!(!login_item::installed(&home, ID));
    std::fs::remove_dir_all(&home).unwrap();
}

#[test]
fn bundle_of_finds_the_app_and_skips_dev_and_translocated_runs() {
    assert_eq!(
        login_item::bundle_of(Path::new("/Applications/Penguin.app/Contents/MacOS/penguin")),
        Some(PathBuf::from("/Applications/Penguin.app"))
    );
    assert_eq!(login_item::bundle_of(Path::new("/repo/src-tauri/target/debug/penguin")), None);
    assert_eq!(login_item::bundle_of(Path::new("/x/Penguin.app/Contents/Resources/penguin")), None);
    assert_eq!(
        login_item::bundle_of(Path::new("/private/var/folders/ab/T/AppTranslocation/1234/d/Penguin.app/Contents/MacOS/penguin")),
        None
    );
}

#[tokio::test]
async fn a_call_waits_for_the_page_only_until_its_deadline() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    let ready = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&ready);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        flag.store(true, Ordering::SeqCst);
    });
    let started = Instant::now();
    assert!(crate::ai_bridge::wait_until(|| ready.load(Ordering::SeqCst), started + Duration::from_secs(5)).await);
    assert!(started.elapsed() < Duration::from_secs(2));
    // Never ready: false at the deadline, not later.
    let started = Instant::now();
    assert!(!crate::ai_bridge::wait_until(|| false, started + Duration::from_millis(400)).await);
    assert!(started.elapsed() < Duration::from_millis(1_000));
    // No bridge started in this process (unit tests): no wait at all.
    let started = Instant::now();
    assert!(!crate::ai_bridge::wait_for_window(|| false).await);
    assert!(started.elapsed() < Duration::from_millis(100));
}
