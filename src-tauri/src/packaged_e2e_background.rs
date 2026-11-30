//! packaged-e2e only (never in a product build): the test app runs behind the owner's windows and never takes focus.
//! A covered window is reported hidden by WebKit (document.hidden, throttled timers), so occlusion detection and
//! App Nap are switched off for this build; e2e/packaged/check-release-bundle.mjs checks none of this ships.
use objc2::runtime::AnyObject;
use objc2::{msg_send, sel};
use objc2_app_kit::{NSWindow, NSWindowOrderingMode};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
use tauri::{ActivationPolicy, App, Manager};

/// Before the event loop starts: tao activates the app once at launch (activateIgnoringOtherApps), and a Prohibited
/// app cannot be activated. `after_launch` then makes it an Accessory app (no Dock icon, still never active).
pub fn before_launch(mut app: App) -> App {
    app.set_activation_policy(ActivationPolicy::Prohibited);
    app
}

/// From setup (after launch, the main window created hidden and unfocused by the e2e config overlay).
pub fn after_launch(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    app.set_activation_policy(ActivationPolicy::Accessory);
    // App Nap off for the whole process: the activity is never ended.
    let activity = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiated | NSActivityOptions::LatencyCritical,
        &NSString::from_str("packaged-e2e background run"),
    );
    std::mem::forget(activity);

    let window = app.get_webview_window("main").ok_or("packaged-e2e background: no main window")?;
    window.with_webview(|webview| unsafe {
        let wk_webview = webview.inner() as *mut AnyObject;
        let setter = sel!(_setWindowOcclusionDetectionEnabled:);
        let supported: bool = msg_send![wk_webview, respondsToSelector: setter];
        // Fail closed: without it a covered window is a hidden page, the very failure this build exists to avoid.
        assert!(supported, "packaged-e2e background: WKWebView has no _setWindowOcclusionDetectionEnabled:");
        let _: () = msg_send![wk_webview, _setWindowOcclusionDetectionEnabled: false];
        let enabled: bool = msg_send![wk_webview, _windowOcclusionDetectionEnabled];
        assert!(!enabled, "packaged-e2e background: occlusion detection still enabled");
        // On screen, behind every other window, without becoming key or main (never makeKeyAndOrderFront).
        let ns_window = &*(webview.ns_window() as *mut NSWindow);
        ns_window.orderWindow_relativeTo(NSWindowOrderingMode::Below, 0);
        eprintln!("[packaged-e2e background] occlusion detection off, window ordered behind, App Nap off");
    })?;
    Ok(())
}
