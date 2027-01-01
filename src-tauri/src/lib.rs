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
mod app_icon;
// 强制更新: the remembered required version, the bridge's UPDATE_REQUIRED and ~/.penguin/update-state.json.
pub(crate) mod app_update;
// 使用须知: the per-Lark-account acceptance, ~/.penguin/terms-state.json and the bridge's TERMS_REQUIRED.
pub(crate) mod terms;
mod app_paths;
#[cfg(all(not(fuzzing), test))]
mod app_paths_tests;
#[cfg(not(fuzzing))]
pub mod db;
#[cfg(not(fuzzing))]
mod penguin_cli;
// Built-in Lark app (企鹅APP); used by the Lark login only, never by a command or MCP tool.
#[cfg(not(fuzzing))]
mod lark_app;
// 用 Lark 登录: the gate in front of the whole app, every command and every AI call.
#[cfg(not(fuzzing))]
pub(crate) mod lark_login;
#[cfg(not(fuzzing))]
mod mcp;
// 菜单栏: the menu bar icon, the window that hides instead of quitting, `--background` and the login item.
#[cfg(not(fuzzing))]
mod menu_bar;
#[cfg(not(fuzzing))]
mod client_signing;
#[cfg(not(fuzzing))]
mod node_sidecar;
#[cfg(all(test, unix))]
mod owned_packages_tests;
#[cfg(not(fuzzing))]
mod package_assets;
#[cfg(not(fuzzing))]
mod packages;
#[cfg(not(fuzzing))]
mod png_clipboard;
#[cfg(not(fuzzing))]
mod process_group;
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
mod secret_store;
#[cfg(not(fuzzing))]
mod settings_transfer;
#[cfg(not(fuzzing))]
mod startup;
#[cfg(not(fuzzing))]
// packaged-e2e only: the run's own keychain file (see Cargo.toml).
#[cfg(all(not(fuzzing), target_os = "macos", feature = "packaged-e2e"))]
mod packaged_e2e_keychain;
// packaged-e2e only: the test app runs behind other windows, never activated (see the module).
#[cfg(all(not(fuzzing), target_os = "macos", feature = "packaged-e2e"))]
mod packaged_e2e_background;
// == stream modules (each stream adds its `mod` lines under its own marker) ==
// -- sites-settings --
#[cfg(not(fuzzing))]
pub mod sites;
// -- mcp-bridge --
#[cfg(not(fuzzing))]
pub(crate) mod ai_bridge;
#[cfg(not(fuzzing))]
pub(crate) mod sase_gate;
// -- ops-vault-argo-jenkins --
#[cfg(not(fuzzing))]
pub(crate) mod ops;
// -- overnight-rest-coverage --
#[cfg(not(fuzzing))]
pub(crate) mod rest_store;
// -- agent tasks (the owner's agent CLIs, read-only) --
#[cfg(not(fuzzing))]
pub(crate) mod agent_tasks;
// -- Penguin Skill (SKILL.md in the AI clients' own skill folders; installed and removed by the user only) --
#[cfg(not(fuzzing))]
pub(crate) mod penguin_skill;
// -- 配置结构对比 (SRE keys-only medusa exports; read-only report) --
#[cfg(not(fuzzing))]
pub(crate) mod config_structure;

#[cfg(not(fuzzing))]
pub use packages::{InstalledPackage, ProtoFile};
#[cfg(not(fuzzing))]
pub use proxy::{HttpProxyRequest, HttpProxyResponse};

#[cfg(not(fuzzing))]
#[tauri::command]
fn read_config<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<String, String> {
    #[cfg(any(feature = "owned-fixture-db", test))]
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
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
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

    // Tauri's restart runs this launch's arguments again: without `--background` (only the visible window restarts).
    let builder = tauri::Builder::default().manage(menu_bar::restart_env());
    let background = menu_bar::wants_background(std::env::args_os());
    // "Open in Penguin" links (penguin://open/...). A second launch (a link clicked while Penguin runs, on systems
    // that start the app again for it) hands its link to this one and quits: the plugin's deep-link feature passes
    // it to the deep-link handler set in `setup`. Registered first, as the plugin requires. Not in fixture builds,
    // which must run beside the owner's Penguin.
    #[cfg(not(feature = "owned-fixture-db"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        // A second launch that asks for the background (the login item, an AI client) leaves the window as it is.
        if !menu_bar::wants_background(&argv) {
            menu_bar::show_main_window(app);
        }
    }));
    let builder = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(png_clipboard::OwnedClipboard::default())
        .manage(runtime::new_state());
    // packaged-e2e only: the embedded WebDriver server that e2e/packaged drives the WKWebView through.
    #[cfg(all(not(fuzzing), target_os = "macos", feature = "packaged-e2e"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    // One page-load hook (Tauri keeps only the last one set). A page loading again in a webview ends the live
    // views and searches its last page held: its Readers would otherwise run on for a page that is gone.
    let builder = builder.on_page_load(|webview, payload| {
        broker::live::page_load(webview.label(), payload.event());
    });

    let app = builder
        .setup(move |app| {
            #[cfg(all(target_os = "macos", feature = "packaged-e2e"))]
            packaged_e2e_background::after_launch(app)?;
            // 菜单栏 (product builds): the icon, the login item, and no Dock icon for `--background`. The window starts
            // hidden (tauri.conf.json) and is shown here, unless this is a background start with the icon up.
            #[cfg(not(feature = "packaged-e2e"))]
            {
                startup::run_product_services(|| menu_bar::start(app, background));
                if !(background && menu_bar::active()) {
                    menu_bar::show_main_window(app.handle());
                }
            }

            // "Open in Penguin": the link Penguin was started with, and every later one, go to the page's queue.
            ai_bridge::open_link::set_app(app.handle().clone());
            ops::argo_notice::set_app(app.handle().clone());
            ops::platform::watch::start(app.handle().clone());
            ops::jenkins::notice::set_app(app.handle().clone());
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    for url in urls {
                        ai_bridge::open_link::deliver(url.as_str(), "link");
                    }
                }
                app.deep_link().on_open_url(|event| {
                    for url in event.urls() {
                        ai_bridge::open_link::deliver(url.as_str(), "link");
                    }
                });
            }

            // WAL maintenance off the main thread: fold + truncate the WAL
            // once per launch so it can't silently grow to multiples of the
            // main DB again (checkpoint starvation under long-lived readers).
            startup::run_product_services(|| {
                // Before the WebView reads any environment: plaintext signing
                // keys move into the keychain (synchronous; it touches the
                // keychain only when such a key or an orphaned entry exists).
                client_signing::migrate_at_start();
                std::thread::spawn(db::checkpoint_product_db);
                // Credentials a build before this one kept in the keychain come over once (off the main thread:
                // macOS may ask about each item this one time).
                std::thread::spawn(secret_store::move_everything_once);
                // An import's plaintext backup lives a week at most (settings_transfer::BACKUP_LIFETIME_MS).
                std::thread::spawn(|| {
                    if let Err(e) = settings_transfer::prune_old_backups() {
                        eprintln!("[settings import] pruning old backups: {e}");
                    }
                });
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
            // launcher migration can resolve it.
            startup::run_product_services(|| {
                penguin_cli::sync_runtime_on_startup(app.handle().clone());
            });
            // What an older Penguin wrote into the AI clients' own files (its marked instruction blocks and Claude Code
            // hooks) comes out; nothing else is touched.
            startup::run_product_services(penguin_cli::remove_retired_agent_integration_at_start);
            // Auto-install the `penguin` CLI onto ~/.local/bin so a fresh user can
            // use it in a terminal without any manual step (no chicken-and-egg
            // `penguin install`). Idempotent, off-main-thread, self-healing.
            startup::run_product_services(|| penguin_cli::install_cli_command(app.handle().clone()));
            // Refresh ~/.penguin/mcp/ from the installed bundle on every launch
            // so app updates reach Claude/Codex without the user opening
            // Settings. Idempotent (copy-if-different), off the main thread.
            startup::run_product_services(|| {
                mcp::sync_stable_mcp_server_on_startup(app.handle().clone());
            });
            // An installed Penguin Skill is brought up to the one this version bundles (never installed by itself; one the
            // owner uninstalled stays out). Off the main thread.
            {
                let version = app.package_info().version.to_string();
                startup::run_product_services(move || {
                    std::thread::spawn(move || penguin_skill::refresh_on_start(&version));
                });
            }
            // 防止休眠: switches reach the page as events, and the last on/off choice comes back in the
            // background (startup stays fast; only product builds restore it).
            runtime::commands::start(app.handle().clone());
            // New version: make macOS drop its cached (old) Dock icon.
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || app_icon::refresh_on_version_change(&handle));
            }
            // 强制更新: what was remembered comes back before any window asks (product builds only).
            app_update::start(&app.package_info().version.to_string());
            // 用 Lark 登录: the gate starts here, before any window asks, in every build (fixture builds keep it off).
            lark_login::start(app.handle().clone());
            // The AI bridge listens from the start (a background start has no page to start it): a call before the
            // sign-in is answered LOGIN_REQUIRED by the gate, as from the window.
            startup::run_product_services(|| ai_bridge::start(app.handle().clone()));
            // 阿里云账号（IDaaS）: the window hears `aliyun-idaas-changed`.
            ops::aliyun_idaas::start(app.handle().clone());
            let _ = app; // keep closure signature; nothing to spawn yet.
            Ok(())
        })
        // A closed window's live views and searches end, and their Readers close with them.
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed => broker::live::close_window(window.label()),
            // 菜单栏: the close button hides the window; Penguin keeps running (⌘Q and 退出 Penguin quit).
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" && menu_bar::active() => {
                api.prevent_close();
                menu_bar::hide_main_window(window);
            }
            _ => {}
        })
        // Closed by the Lark sign-in: only the commands lark_login::ALLOWED_WHILE_LOCKED names run while locked.
        .invoke_handler(lark_login::gate_invokes(tauri::generate_handler![
            app_icon::refresh_app_icon_cache,
            app_update::commands::app_update_state,
            app_update::commands::app_update_record_check,
            app_update::commands::app_update_set_phase,
            app_update::commands::app_update_busy,
            app_update::commands::app_update_stop_busy,
            terms::commands::terms_status,
            terms::commands::terms_accept,
            app_paths::application_child_context,
            node_sidecar::node_sidecar_run,
            node_sidecar::node_sidecar_cancel,
            client_signing::signing_write_identity,
            client_signing::signing_key_status,
            client_signing::signing_key_value,
            client_signing::signing_delete,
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
            penguin_skill::penguin_skill_status,
            penguin_skill::penguin_skill_install,
            penguin_skill::penguin_skill_uninstall,
            config_structure::config_structure_report,
            config_structure::config_structure_pick,
            config_structure::config_structure_save_text,
            config_structure::config_structure_save_fill,
            config_structure::config_structure_print,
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
            runtime::commands::runtime_get_status,
            runtime::commands::runtime_set_prevent_sleep,
            broker::commands::broker_list_connections,
            broker::commands::broker_upsert_connection,
            broker::commands::broker_delete_connection,
            broker::commands::broker_test_connection,
            broker::commands::broker_check_draft,
            broker::commands::broker_find_local,
            broker::commands::broker_list_connection_extras,
            broker::commands::broker_stop_connection,
            broker::commands::broker_resume_connection,
            broker::commands::broker_archive_connection,
            broker::commands::broker_set_connection_masks,
            broker::commands::broker_set_connection_token,
            broker::commands::broker_connection_token_value,
            broker::commands::broker_view_messages,
            broker::live::broker_live_open,
            broker::live::broker_search_open,
            broker::live::broker_live_ack,
            broker::live::broker_live_close,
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
            broker::commands::broker_queue_snapshot,
            broker::commands::broker_get_overview,
            broker::commands::broker_send_prepare,
            broker::commands::broker_send_execute,
            broker::commands::broker_cancel_send,
            broker::commands::broker_list_send_history,
            broker::commands::broker_list_sends,
            broker::commands::broker_get_send,
            broker::commands::broker_resolve_send,
            broker::commands::broker_send_journey,
            broker::commands::broker_preview_diagnostics,
            broker::commands::broker_export_diagnostics,
            // == stream sites-settings commands ==
            sites::commands::sites_list,
            sites::commands::sites_recheck,
            sites::commands::sites_upsert,
            sites::commands::sites_reorder,
            sites::commands::site_envs_reorder,
            sites::commands::sites_delete,
            sites::commands::site_env_upsert,
            sites::commands::site_env_delete,
            sites::commands::site_env_land,
            sites::commands::sites_pulsar_bind,
            sites::commands::vault_default_mount_set,
            sites::commands::site_env_sls_add,
            sites::commands::site_env_sls_set,
            sites::commands::site_env_grafana_add,
            sites::commands::site_env_grafana_set,
            sites::commands::jenkins_tag_offset_get,
            sites::commands::jenkins_tag_offset_set,
            sites::commands::sls_default_project_set,
            sites::commands::sites_merge,
            sites::commands::jenkins_url_get,
            sites::commands::jenkins_url_set,
            sites::commands::grafana_url_get,
            sites::commands::grafana_url_set,
            sites::commands::platform_url_get,
            sites::commands::platform_url_set,
            sites::commands::platform_status,
            sites::commands::platform_route_set,
            ops::platform::platform_state,
            ops::platform::capability::ops_capabilities,
            sites::commands::grafana_ca_get,
            sites::commands::grafana_ca_set,
            sites::commands::grafana_argo_link_get,
            sites::commands::grafana_argo_link_set,
            // == stream overnight-settings-coverage ==
            ai_bridge::tools::settings::settings_ai_ready,
            ai_bridge::tools::settings::settings_ai_applied,
            // == stream mcp-bridge commands ==
            ai_bridge::ai_permissions_list,
            ai_bridge::ai_permission_set,
            ai_bridge::ai_permission_reset,
            ai_bridge::ai_audit_list,
            ai_bridge::ai_audit_summary,
            ai_bridge::ai_confirm_ready,
            ai_bridge::ai_confirm_respond,
            ai_bridge::ai_bridge_status,
            ai_bridge::open_link::open_link_take,
            ai_bridge::ai_calls::ai_call_get,
            ai_bridge::client_tools::client_package_install,
            ai_bridge::client_tools::client_package_uninstall,
            lark_login::commands::lark_login_status,
            lark_login::commands::lark_login_begin,
            lark_login::commands::lark_login_open_browser,
            lark_login::commands::lark_login_cancel,
            lark_login::commands::lark_login_recheck,
            lark_login::commands::lark_login_sign_out,
            sase_gate::sase_gate_status,
            sase_gate::sase_gate_recheck,
            sase_gate::sase_gate_config_get,
            sase_gate::sase_gate_config_set,
            sase_gate::sase_gate_diagnostics,
            sase_gate::sase_gate_open_anyway,
            // == stream ops-vault-argo-jenkins commands ==
            ops::commands::vault_mounts,
            ops::commands::vault_list,
            ops::commands::vault_read,
            ops::commands::vault_versions,
            ops::commands::vault_write,
            ops::commands::vault_patch,
            ops::commands::vault_patch_preview,
            ops::commands::vault_patch_apply,
            ops::commands::vault_delete,
            ops::commands::vault_undelete,
            ops::commands::vault_destroy,
            ops::commands::vault_compare_keys,
            ops::commands::argocd_list_apps,
            ops::commands::argocd_app,
            ops::commands::argocd_diff,
            ops::commands::argocd_history,
            ops::commands::argocd_pod,
            ops::commands::sls_pod_logs,
            ops::commands::argocd_events,
            ops::commands::argocd_workload,
            ops::commands::jenkins_image_origin,
            ops::commands::grafana_coverage,
            ops::commands::argocd_manifest,
            ops::commands::argocd_links,
            ops::commands::argocd_logs,
            ops::commands::argocd_sync,
            ops::commands::argocd_sync_resource,
            ops::commands::argocd_restart,
            ops::commands::argocd_restart_pod,
            ops::commands::argocd_rollback,
            ops::commands::jenkins_list_jobs,
            ops::commands::jenkins_builds,
            ops::commands::jenkins_console,
            ops::commands::jenkins_queue,
            ops::commands::jenkins_trigger,
            ops::commands::jenkins_abort,
            ops::commands::grafana_health,
            ops::commands::grafana_alerts,
            ops::commands::grafana_search,
            ops::commands::grafana_dashboard,
            ops::commands::grafana_datasources,
            ops::commands::grafana_label_values,
            ops::commands::grafana_pod_termination,
            ops::commands::grafana_query,
            ops::commands::grafana_dashboard_read,
            ops::commands::grafana_compare,
            ops::commands::grafana_alert_summary,
            ops::commands::grafana_find_panels,
            ops::commands::grafana_panels,
            ops::commands::grafana_annotations,
            ops::commands::sls_find,
            ops::commands::grafana_ca_read,
            ops::commands::sls_projects,
            ops::commands::sls_logstores,
            ops::commands::sls_index,
            ops::commands::sls_histogram,
            ops::commands::sls_logs,
            ops::commands::sls_field_values,
            ops::commands::sls_context,
            ops::commands::ops_investigate,
            ops::commands::ops_pod_triage,
            ops::commands::ops_env_changes,
            ops::commands::sls_validate_query,
            ops::commands::sls_error_summary,
            ops::commands::sls_patterns,
            ops::commands::sls_compare,
            ops::commands::sls_settings_get,
            ops::commands::sls_settings_set,
            ops::commands::sls_credential_set,
            ops::commands::sls_regions,
            ops::commands::sls_local_key,
            ops::aliyun_idaas::commands::aliyun_idaas_status,
            ops::aliyun_idaas::commands::aliyun_idaas_start_login,
            ops::aliyun_idaas::commands::aliyun_idaas_open_login_link,
            ops::aliyun_idaas::commands::aliyun_idaas_cancel_login,
            ops::aliyun_idaas::commands::aliyun_idaas_list_roles,
            ops::aliyun_idaas::commands::aliyun_idaas_select_role,
            ops::aliyun_idaas::commands::aliyun_idaas_set_domain,
            ops::aliyun_idaas::commands::aliyun_idaas_sign_out,
            ops::aliyun_idaas::commands::sls_set_auth_mode,
            ops::commands::ops_credential_status,
            ops::commands::ops_credential_set,
            ops::commands::ops_credential_clear,
            ops::commands::ops_check,
            // == stream overnight-rest-coverage commands ==
            rest_store::rest_store_load,
            rest_store::rest_store_apply,
            rest_store::rest_draft_discard,
            // == agent tasks (the owner's agent CLIs, read-only) ==
            agent_tasks::commands::agent_task_start,
            agent_tasks::commands::agent_task_stop,
            agent_tasks::commands::agent_task_runs,
            agent_tasks::commands::agent_task_run,
            agent_tasks::commands::agent_task_run_delete,
            agent_tasks::commands::agent_task_templates,
            agent_tasks::commands::agent_task_template_save,
            agent_tasks::commands::agent_task_template_delete,
            agent_tasks::commands::agent_task_tools,
            agent_tasks::commands::agent_cli_status,
            agent_tasks::commands::agent_default_set,
            // == settings export / import (owner only) ==
            settings_transfer::settings_export_all,
            settings_transfer::settings_import_preview,
            settings_transfer::settings_import_apply,
            settings_transfer::settings_export_text,
            settings_transfer::settings_import_preview_text,
            settings_transfer::settings_import_undo,
            settings_transfer::settings_import_backup_latest,
            // == stream shell-look commands ==
        ]))
        .build({
            let mut context = tauri::generate_context!();
            package_assets::install(&mut context);
            context
        })
        .expect("error while building tauri application");
    #[cfg(all(target_os = "macos", feature = "packaged-e2e"))]
    let app = packaged_e2e_background::before_launch(app);
    // A background start must not take the focus: macOS activates a new app once at launch, which a Prohibited app
    // ignores; setup then makes it an Accessory app (menu bar only).
    #[cfg(all(target_os = "macos", not(feature = "owned-fixture-db")))]
    let app = {
        let mut app = app;
        if background {
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
        }
        app
    };
    app.run(|app_handle, event| {
            // Penguin.app opened again (Finder, Spotlight, the Dock) while it runs in the menu bar: show the window.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if menu_bar::active() {
                    menu_bar::show_main_window(app_handle);
                }
            }
            // Children the app started stop with it.
            if let tauri::RunEvent::Exit = event {
                agent_tasks::service::stop_all();
                broker::live::close_all();
                if let Some(watcher) = app_handle.try_state::<packages::PackageWatcher>() { watcher.stop(); }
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
