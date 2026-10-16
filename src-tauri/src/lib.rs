#[cfg(not(fuzzing))]
use std::fs;
#[cfg(not(fuzzing))]
use tauri::Manager;

// The production library is also the Tauri desktop crate, whose cdylib/staticlib
// outputs cannot be linked with libFuzzer's coverage runtime on macOS. Fuzz
// targets still compile the exact production broker parser sources, but expose
// only their dependency-light module graph under cfg(fuzzing). This keeps the
// fuzz harness focused on parser behavior instead of forcing WebKit/AppKit and
// every desktop command into the fuzz binary.
#[cfg(not(fuzzing))]
pub mod broker;
#[cfg(fuzzing)]
pub mod broker {
    #[path = "adapters/pulsar/batch_frame.rs"]
    pub mod batch_frame;
    #[path = "envelope.rs"]
    pub mod envelope;
    #[path = "ports.rs"]
    pub mod ports;
    #[path = "adapters/pulsar/producer_input.rs"]
    pub mod producer_input;
    #[path = "stats.rs"]
    pub mod stats;
    #[path = "stats_sentinels.rs"]
    mod stats_sentinels;
    #[path = "stats_wire.rs"]
    mod stats_wire;
    #[path = "wire_u64.rs"]
    mod wire_u64;
}

#[cfg(not(fuzzing))]
mod app_paths;
#[cfg(all(not(fuzzing), test))]
mod app_paths_tests;
#[cfg(not(fuzzing))]
pub mod db;
#[cfg(not(fuzzing))]
mod inline_webview;
#[cfg(not(fuzzing))]
mod knowledge;
#[cfg(not(fuzzing))]
mod mcp;
#[cfg(all(test, unix))]
mod owned_packages_tests;
#[cfg(not(fuzzing))]
mod packages;
#[cfg(not(fuzzing))]
mod png_clipboard;
#[cfg(not(fuzzing))]
mod proxy;
#[cfg(not(fuzzing))]
mod registry;
#[cfg(not(fuzzing))]
mod registry_search;
#[cfg(not(fuzzing))]
mod rest;
#[cfg(not(fuzzing))]
mod runtime;
#[cfg(not(fuzzing))]
mod startup;
#[cfg(not(fuzzing))]
mod wallpaper;

#[cfg(not(fuzzing))]
pub use packages::{InstalledPackage, ProtoFile};
#[cfg(not(fuzzing))]
pub use proxy::{HttpProxyRequest, HttpProxyResponse};

#[cfg(not(fuzzing))]
#[tauri::command]
fn read_config<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<String, String> {
    #[cfg(any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test))]
    if app_paths::uses_owned_home() {
        // Missing/invalid fixture inputs must never fall through to product,
        // bundled, cwd or executable-adjacent configuration.
        return app_paths::owned_configuration_response(app_paths::read_owned_configuration());
    }
    let paths_to_try = app_paths::configuration_candidates(
        app_paths::home_dir(),
        app.path().resource_dir().ok(),
        std::env::current_dir().ok(),
        std::env::current_exe().ok(),
    );

    for path in &paths_to_try {
        if path.exists() {
            if let Ok(content) = fs::read_to_string(path) {
                return Ok(content);
            }
        }
    }

    Ok(String::new())
}

#[cfg(not(fuzzing))]
#[tauri::command]
fn copy_png_to_clipboard(
    base64_data: String,
    clipboard: tauri::State<'_, png_clipboard::OwnedClipboard>,
) -> Result<(), String> {
    png_clipboard::copy_png(&base64_data, clipboard.inner())
}

#[cfg(not(fuzzing))]
#[tauri::command]
fn copy_text_to_clipboard(
    app: tauri::AppHandle,
    text: String,
    clipboard: tauri::State<'_, png_clipboard::OwnedClipboard>,
) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;

    png_clipboard::copy_text(&text, clipboard.inner(), |text| {
        app.clipboard()
            .write_text(text)
            .map_err(|error| error.to_string())
    })
}

// Tauri-spawned processes inherit launchd's bare PATH, missing tools like
// lark-cli / pnpm global / nvm-installed npm. Login shells (`zsh -l`) source
// .zprofile but not .zshrc, where most users put PATH/nvm/fnm init — so we
// run an interactive+login shell once at startup and pin the result.
#[cfg(not(fuzzing))]
fn capture_user_path() -> Option<String> {
    #[cfg(all(unix, any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)))]
    if app_paths::uses_owned_home() {
        let io = app_paths::owned_io::OwnedHomeIo::from_environment().ok()?;
        // Use zsh's actual independently sourced login/interactive profiles.
        // -d suppresses later system rc files; /etc/zshenv is an unavoidable
        // system-tool startup dependency. HOME/ZDOTDIR remain the checked home.
        let mut profiles = Vec::new();
        for profile in [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"] {
            // zsh can prefer a newer compiled sidecar over the checked text.
            if io.read(&format!("{profile}.zwc")).ok()?.is_some() { return None; }
            let bytes = io.read(profile).ok()?;
            if bytes.is_none() && (profile == ".zprofile" || profile == ".zshrc") { return None; }
            profiles.push((profile, bytes));
        }
        let output = app_paths::child_command("/bin/zsh").ok()?.args(["-d", "-ilc", "printf %s \"$PATH\""]).output().ok()?;
        for (profile, before) in profiles {
            if io.read(profile).ok()? != before || io.read(&format!("{profile}.zwc")).ok()?.is_some() { return None; }
        }
        if !output.status.success() { return None; }
        let value = String::from_utf8(output.stdout).ok()?;
        return (!value.trim().is_empty()).then(|| value.trim().to_string());
    }
    let output = std::process::Command::new("zsh")
        .args(["-ilc", "printf %s \"$PATH\""])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8(output.stdout).ok()?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(all(not(fuzzing), feature = "phase-e-native-harness"))]
const PHASE_E_NATIVE_DIAGNOSTIC_SCRIPT: &str = r#"
(() => {
    if (window.__PENGUIN_PHASE_E_NATIVE_DIAGNOSTICS__) return;
    window.__PENGUIN_PHASE_E_NATIVE_DIAGNOSTICS__ = true;

    const report = async (kind, details = {}) => {
        try {
            const invoke = window.__TAURI_INTERNALS__?.invoke;
            if (typeof invoke !== "function") {
                console.error("native-js-invoke-unavailable", kind);
                return false;
            }
            await invoke("phase_e_native_report", {
                payload: {
                    kind,
                    phase: "E",
                    stage: "E1",
                    environment: "native-macos",
                    claimClass: "diagnostic",
                    ...details,
                },
            });
            return true;
        } catch (_) {
            console.error("native-js-report-failed", kind);
            return false;
        }
    };

    window.addEventListener("error", (event) => {
        void report("native-js-error", {
            message: String(event?.message ?? "unknown"),
            filename: String(event?.filename ?? ""),
            line: Number(event?.lineno ?? 0),
            column: Number(event?.colno ?? 0),
        });
    });
    window.addEventListener("unhandledrejection", (event) => {
        void report("native-js-unhandled-rejection", {
            reason: String(event?.reason ?? "unknown"),
        });
    });

    const bootstrap = (attempt = 0) => {
        if (typeof window.__TAURI_INTERNALS__?.invoke !== "function") {
            if (attempt < 40) {
                window.setTimeout(() => bootstrap(attempt + 1), 25);
            } else {
                console.error("native-js-invoke-unavailable", "native-js-bootstrap");
            }
            return;
        }
        void report("native-js-bootstrap");
    };
    bootstrap();
})();
"#;

#[cfg(not(fuzzing))]
pub fn run() {
    startup::full_startup_enabled().expect("invalid owned full-startup context");
    startup::run_product_services(packages::migrate_legacy_pengvi_dir);
    startup::run_product_services(|| match startup::task("capture_user_path", || capture_user_path().ok_or_else(|| "PATH profile capture failed".into())).ok() {
        Some(user_path) => std::env::set_var("PATH", user_path),
        None => eprintln!(
            "[pengvi] warning: could not capture user PATH from zsh -ilc; \
             subprocess will use bundled NODE_PATH_SETUP fallback only"
        ),
    });
    startup::run_product_services(knowledge::cleanup_legacy_orphan_watchers);
    #[cfg(feature = "phase-e-native-harness")]
    broker::phase_e_native::phase_e_native_process_started();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(png_clipboard::OwnedClipboard::default())
        .manage(knowledge::WatchRegistry::default())
        .manage(knowledge::QueryRuntimeState::default())
        .manage(runtime::new_state())
        .manage(wallpaper::WallpaperManager::default());

    #[cfg(feature = "phase-e-native-harness")]
    let builder = builder.on_page_load(|webview, payload| {
        broker::phase_e_native::phase_e_native_page_load(
            webview.label(),
            &format!("{:?}", payload.event()),
            payload.url().as_str(),
        );
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            if let Err(error) = webview.eval(PHASE_E_NATIVE_DIAGNOSTIC_SCRIPT) {
                broker::phase_e_native::phase_e_native_eval_failed(&error.to_string());
            }
            if let Some(script) = broker::phase_e_native::clipboard_probe_script(webview.label()) {
                if let Err(error) = webview.eval(&script) {
                    broker::phase_e_native::phase_e_native_eval_failed(&error.to_string());
                }
            }
        }
    });

    builder
        .setup(|app| {
            // The native Phase E runner normally starts the unsigned app through
            // LaunchServices, but a fresh WebView can still attach in a
            // background application state even though the process and page
            // are alive. Make the measurement window genuinely visible and
            // focused; this is feature-gated and therefore cannot change the
            // shipped product startup behavior.
            #[cfg(feature = "phase-e-native-harness")]
            if let Some(window) = app.get_webview_window("main") {
                window.show()?;
                window.set_focus()?;
            }

            // WAL maintenance off the main thread: fold + truncate the WAL
            // once per launch so it can't silently grow to multiples of the
            // main DB again (checkpoint starvation under long-lived readers).
            startup::run_product_services(|| {
                std::thread::spawn(db::checkpoint_product_db);
            });

            // macOS' default menu binds ⌘W to "Close Window", which quits this
            // single-window app before the webview ever sees the key. Replace it
            // with the standard menu minus every close_window item so ⌘W falls
            // through to the frontend handler (App.tsx → close the active tab).
            // The red traffic-light button and ⌘Q still quit. Other platforms
            // keep Tauri's default menu untouched.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{AboutMetadata, Menu, PredefinedMenuItem, Submenu};
                let h = app.handle();
                let pkg = h.package_info();
                let about = AboutMetadata {
                    name: Some(pkg.name.clone()),
                    version: Some(pkg.version.to_string()),
                    ..Default::default()
                };
                let app_menu = Submenu::with_items(
                    h,
                    pkg.name.clone(),
                    true,
                    &[
                        &PredefinedMenuItem::about(h, None, Some(about))?,
                        &PredefinedMenuItem::separator(h)?,
                        &PredefinedMenuItem::services(h, None)?,
                        &PredefinedMenuItem::separator(h)?,
                        // NOTE: `hide` (⌘H) is intentionally omitted so ⌘H
                        // falls through to the webview → App.tsx opens History
                        // (its intended binding). `hide_others` (⌥⌘H) stays.
                        &PredefinedMenuItem::hide_others(h, None)?,
                        &PredefinedMenuItem::separator(h)?,
                        &PredefinedMenuItem::quit(h, None)?,
                    ],
                )?;
                let edit_menu = Submenu::with_items(
                    h,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(h, None)?,
                        &PredefinedMenuItem::redo(h, None)?,
                        &PredefinedMenuItem::separator(h)?,
                        &PredefinedMenuItem::cut(h, None)?,
                        &PredefinedMenuItem::copy(h, None)?,
                        &PredefinedMenuItem::paste(h, None)?,
                        &PredefinedMenuItem::select_all(h, None)?,
                    ],
                )?;
                let view_menu = Submenu::with_items(
                    h,
                    "View",
                    true,
                    &[&PredefinedMenuItem::fullscreen(h, None)?],
                )?;
                // Window submenu WITHOUT close_window — this frees ⌘W.
                let window_menu = Submenu::with_items(
                    h,
                    "Window",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(h, None)?,
                        &PredefinedMenuItem::maximize(h, None)?,
                    ],
                )?;
                let menu = Menu::with_items(h, &[&app_menu, &edit_menu, &view_menu, &window_menu])?;
                app.set_menu(menu)?;
            }
            startup::run_product_services(|| {
                packages::start_package_watcher(app.handle().clone());
            });
            // Install one verified, immutable CLI+MCP generation before the
            // background warmup and launcher migration can resolve it.
            startup::run_product_services(|| {
                knowledge::sync_knowledge_runtime_on_startup(app.handle().clone());
            });
            // Warm the knowledge CLI (node resolution + cold-start + DB) in the
            // background so first entry into the Wiki isn't slow (perf).
            startup::run_product_services(|| knowledge::prewarm(app.handle().clone()));
            // Auto-install the `penguin` CLI onto ~/.local/bin so a fresh user can
            // use it in a terminal without any manual step (no chicken-and-egg
            // `penguin install`). Idempotent, off-main-thread, self-healing.
            startup::run_product_services(|| knowledge::install_cli_command(app.handle().clone()));
            // Refresh ~/.penguin/mcp/ from the installed bundle on every launch
            // so app updates reach Claude/Codex without the user opening
            // Settings. Idempotent (copy-if-different), off the main thread.
            startup::run_product_services(|| {
                mcp::sync_stable_mcp_server_on_startup(app.handle().clone());
            });
            // Bring back the repos the user chose to live-index — watchers are
            // killed on app exit, and before this nothing restarted them, so
            // every launch silently ran with a progressively staler graph.
            startup::run_product_services(|| {
                knowledge::restore_watch_autostart(app.handle().clone())
            });
            // Runtime Manager: if the persisted policy is "on startup", the
            // frontend calls runtime_set_prevent_sleep after hydrating settings.
            // No blocking DB read here — startup stays fast. (Frontend drives.)
            let _ = app; // keep closure signature; nothing to spawn yet.
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_paths::application_child_context,
            app_paths::owned_lark_command,
            knowledge::knowledge_query,
            knowledge::knowledge_query_once,
            knowledge::knowledge_query_canonical,
            knowledge::knowledge_query_cancel,
            knowledge::knowledge_reindex,
            knowledge::knowledge_corpus_start,
            knowledge::knowledge_corpus_status,
            knowledge::knowledge_corpus_control,
            knowledge::knowledge_corpus_reconcile,
            knowledge::knowledge_db_status,
            knowledge::knowledge_cli_status,
            knowledge::knowledge_cli_setup,
            knowledge::knowledge_agent_guidance_setup,
            knowledge::knowledge_agent_hook_setup,
            knowledge::knowledge_watch_toggle,
            knowledge::knowledge_watch_status,
            knowledge::knowledge_runtime_sync,
            knowledge::knowledge_runtime_health,
            knowledge::knowledge_runtime_restart_required,
            packages::ensure_packages_dir,
            packages::get_packages_dir,
            packages::list_installed_packages,
            read_config,
            proxy::http_proxy,
            proxy::http_proxy_abort,
            packages::read_package_bundle,
            packages::clear_all_packages,
            copy_png_to_clipboard,
            copy_text_to_clipboard,
            db::db_set_app_value,
            db::db_get_app_value,
            db::db_list_app_values,
            db::db_delete_app_value,
            db::db_upsert_saved_request,
            db::db_list_saved_requests,
            db::db_delete_saved_request,
            db::db_rename_saved_request,
            db::db_put_history_entry,
            db::db_list_history,
            db::db_count_history,
            db::db_clear_history,
            db::db_record_error_log,
            db::db_list_error_log,
            db::db_count_error_log_since,
            db::db_clear_error_log,
            mcp::mcp_status,
            mcp::mcp_server_health,
            mcp::mcp_install_to_local_clients,
            registry::write_registry_npmrc,
            registry::read_registry_npmrc_status,
            registry_search::registry_search_packages,
            registry_search::registry_package_versions,
            rest::commands::rest_send_request,
            rest::commands::rest_save_secret,
            rest::commands::rest_resolve_secret_masked,
            rest::commands::rest_resolve_secret_plain,
            rest::commands::rest_get_cookies,
            rest::commands::rest_clear_cookies,
            rest::commands::rest_save_cookie,
            rest::commands::rest_delete_cookie,
            inline_webview::inline_webview_open,
            inline_webview::inline_webview_set_bounds,
            inline_webview::inline_webview_set_visible,
            inline_webview::inline_webview_set_zoom,
            inline_webview::inline_webview_reload,
            inline_webview::inline_webview_navigate,
            inline_webview::inline_webview_back,
            inline_webview::inline_webview_forward,
            inline_webview::inline_webview_close,
            inline_webview::inline_webview_eval,
            inline_webview::inline_webview_list,
            inline_webview::inline_webview_close_all,
            inline_webview::inline_webview_hide_all,
            inline_webview::inline_webview_purge_all_data,
            inline_webview::inline_webview_delete_data_dir,
            runtime::commands::runtime_get_status,
            runtime::commands::runtime_set_prevent_sleep,
            runtime::commands::runtime_set_mode,
            runtime::commands::runtime_register_source,
            runtime::commands::runtime_unregister_source,
            wallpaper::wallpaper_set_enabled,
            wallpaper::wallpaper_get_status,
            broker::commands::broker_list_connections,
            broker::commands::broker_upsert_connection,
            broker::commands::broker_delete_connection,
            broker::commands::broker_test_connection,
            broker::commands::broker_list_topics,
            broker::commands::broker_list_non_persistent_topics,
            broker::commands::broker_list_tenants,
            broker::commands::broker_list_namespaces,
            broker::commands::broker_get_topic_summaries,
            broker::commands::broker_find_topic,
            broker::commands::broker_list_topic_names,
            broker::commands::broker_begin_topic_session,
            broker::commands::broker_close_topic,
            broker::commands::broker_open_topic,
            broker::commands::broker_get_topic_workspace,
            broker::commands::broker_create_topic,
            broker::commands::broker_get_create_topic_policy,
            broker::commands::broker_get_topic_detail,
            broker::commands::broker_get_topic_detail_observe,
            broker::commands::broker_get_overview,
            broker::commands::broker_send_prepare,
            broker::commands::broker_send_execute,
            broker::commands::broker_cancel_send,
            broker::commands::broker_list_send_history,
            broker::commands::broker_preview_diagnostics,
            broker::commands::broker_export_diagnostics,
            #[cfg(feature = "phase-e-native-harness")]
            broker::phase_e_native::phase_e_native_report,
            #[cfg(feature = "phase-e-native-harness")]
            broker::phase_e_native::phase_e_normal_control,
            #[cfg(feature = "phase-e-native-harness")]
            broker::phase_e_native::phase_e_native_activate,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // A macOS app can create a healthy window without becoming the
            // frontmost application. Run the activation again after Tauri has
            // entered its event loop so WebKit reports the real visible state
            // to the native harness. This is strictly measurement-only and is
            // not compiled into the product binary.
            #[cfg(all(target_os = "macos", feature = "phase-e-native-harness"))]
            if let tauri::RunEvent::Ready = event {
                if let Some(mtm) = objc2::MainThreadMarker::new() {
                    #[allow(deprecated)]
                    objc2_app_kit::NSApplication::sharedApplication(mtm)
                        .activateIgnoringOtherApps(true);
                }
                #[allow(deprecated)]
                let _ = objc2_app_kit::NSRunningApplication::currentApplication()
                    .activateWithOptions(
                    objc2_app_kit::NSApplicationActivationOptions::ActivateAllWindows
                        | objc2_app_kit::NSApplicationActivationOptions::ActivateIgnoringOtherApps,
                );
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }

            // An orphaned `penguin watch` child would otherwise keep running
            // (and writing to the DB) after the app that started it quits.
            if let tauri::RunEvent::Exit = event {
                #[cfg(all(unix, feature = "phase-e-native-harness"))]
                app_handle.state::<knowledge::QueryRuntimeState>().stop_measurement();
                if let Some(watcher) = app_handle.try_state::<packages::PackageWatcher>() { watcher.stop(); }
                app_handle.state::<knowledge::WatchRegistry>().stop_all();
                if let Err(error) = app_handle
                    .state::<png_clipboard::OwnedClipboard>()
                    .cleanup()
                {
                    eprintln!("Owned clipboard cleanup failed: {error}");
                }

                let runtime_state = app_handle.state::<runtime::RuntimeState>();
                let rt = runtime_state.inner().clone();
                // Block briefly to ensure caffeinate is killed before exit.
                tauri::async_runtime::block_on(async move {
                    let _ = rt.shutdown().await;
                });
            }
        });
}
