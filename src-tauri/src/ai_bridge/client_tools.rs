//! Client tools that need the app: an HMAC-signed native gRPC call (the key
//! stays in the keychain; the same `node_sidecar_run` the Client UI uses), and
//! installing / removing @snsoft packages (the same commands the UI uses).
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::{authorize, BridgeError, ConfirmSummary, FnTool};

pub(crate) const CALL_SIGNED: super::Capability = crate::capability!(client, call_signed, Allow);
pub(crate) const MANAGE_PACKAGES: super::Capability = crate::capability!(client, manage_packages, Ask);

const PROTOCOLS: [&str; 3] = ["grpc-web", "grpc", "sdk"];
const MAX_SIDECAR_INPUT: usize = 1024 * 1024;
const NPM_TIMEOUT: Duration = Duration::from_secs(300);
/// A pinned @snsoft dependency can land on the registry minutes after the
/// package that pins it (a publish race): ETARGET then clears by itself.
pub(crate) const ETARGET_RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(30), Duration::from_secs(60)];

// --- package specs (the same rules as packages/core/src/package-spec.ts) ---------------------

fn snsoft_name_ok(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("@snsoft/") else { return false };
    if rest == "js-sdk" {
        return true;
    }
    let base = rest.strip_suffix("-grpc-web").or_else(|| rest.strip_suffix("-grpc"));
    base.is_some_and(|b| !b.is_empty() && b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
}

/// `@snsoft/<name>-(grpc-web|grpc)@<version>` or `@snsoft/js-sdk@<version>`. The version is a pinned one
/// (it starts with a digit), never a dist-tag such as `latest` that the registry may move.
pub(crate) fn valid_package_spec(spec: &str) -> bool {
    let spec = spec.trim();
    let Some(at) = spec.rfind('@').filter(|&i| i > 0) else { return false };
    let (name, version) = (&spec[..at], &spec[at + 1..]);
    snsoft_name_ok(name)
        && version.bytes().next().is_some_and(|c| c.is_ascii_digit())
        && version.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

pub(crate) fn valid_package_name(name: &str) -> bool {
    snsoft_name_ok(name.trim())
}

fn valid_protocol(protocol: &str) -> bool {
    PROTOCOLS.contains(&protocol)
}

// --- install / uninstall (shared by the UI command and the tool) ----------------------------

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NpmOutcome {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub output: String,
    pub attempts: u32,
    pub dir: String,
}

fn protocol_lock(protocol: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(protocol.to_string())
        .or_default()
        .clone()
}

fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

#[cfg(unix)]
async fn npm(dir: &str, args: &[&str]) -> Result<crate::process_group::Output, String> {
    let owned = crate::app_paths::application_child_context(None)?.is_some();
    let mut command = if owned {
        // Revalidates the fixture and applies only its environment and home.
        let mut command = crate::app_paths::child_command("npm")?;
        command.args(args);
        command
    } else {
        let mut command = std::process::Command::new("/bin/zsh");
        let line = args.iter().map(|a| quote(a)).collect::<Vec<_>>().join(" ");
        command.args(["-l", "-c", &format!("{}; cd {} && npm {line}", crate::node_sidecar::node_path_setup(), quote(dir))]);
        command
    };
    command.current_dir(dir);
    let message = format!("npm timed out after {} s; the process was stopped", NPM_TIMEOUT.as_secs());
    crate::process_group::run(command, None, NPM_TIMEOUT, "npm", &message).await
}

#[cfg(not(unix))]
async fn npm(_: &str, _: &[&str]) -> Result<crate::process_group::Output, String> {
    Err("package installs need a Unix host".into())
}

fn is_likely_stale_packument(output: &str) -> bool {
    output.contains("ETARGET") || output.contains("No matching version found")
}

fn joined(output: &crate::process_group::Output) -> String {
    let mut text = output.stdout.clone();
    if !output.stderr.is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&output.stderr);
    }
    text
}

/// `npm install --save <spec>` in the protocol's package directory, with an
/// app-owned cache, bounded fetches, a fresh manifest and the ETARGET retries.
pub(crate) async fn install_package(protocol: &str, spec: &str) -> Result<NpmOutcome, String> {
    if !valid_protocol(protocol) {
        return Err(format!("unknown protocol {protocol:?}"));
    }
    let spec = spec.trim();
    if !valid_package_spec(spec) {
        return Err(format!("Invalid package spec: {spec}. Expected a versioned @snsoft/*-(grpc-web|grpc) or @snsoft/js-sdk package."));
    }
    let lock = protocol_lock(protocol);
    let _guard = lock.lock().await;
    let dir = crate::packages::ensure_packages_dir(protocol.to_string())?;
    let cache = format!("{dir}/.npm-cache");
    let args = [
        // --ignore-scripts: no package's lifecycle script runs as the user (the Client only loads their code).
        "install", "--save", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-timeout=30000", "--fetch-retries=1",
        "--cache", cache.as_str(), "--prefer-online", spec,
    ];
    let mut attempts = 1;
    let mut output = npm(&dir, &args).await?;
    let mut log = joined(&output);
    let mut retry = 0;
    while output.code != Some(0) && is_likely_stale_packument(&log) && retry < ETARGET_RETRY_DELAYS.len() {
        let wait = ETARGET_RETRY_DELAYS[retry];
        log.push_str(&format!(
            "\nA pinned dependency isn't on the registry yet (likely a publish still in progress). Waiting {}s, then retry {}/{}...\n",
            wait.as_secs(),
            retry + 1,
            ETARGET_RETRY_DELAYS.len()
        ));
        tokio::time::sleep(wait).await;
        output = npm(&dir, &args).await?;
        log.push_str(&joined(&output));
        attempts += 1;
        retry += 1;
    }
    Ok(NpmOutcome { ok: output.code == Some(0), exit_code: output.code, output: log, attempts, dir })
}

pub(crate) async fn uninstall_package(protocol: &str, name: &str) -> Result<NpmOutcome, String> {
    if !valid_protocol(protocol) {
        return Err(format!("unknown protocol {protocol:?}"));
    }
    let name = name.trim();
    if !valid_package_name(name) {
        return Err(format!("Invalid package name: {name}. Expected an @snsoft/*-(grpc-web|grpc) or @snsoft/js-sdk package."));
    }
    let lock = protocol_lock(protocol);
    let _guard = lock.lock().await;
    let dir = crate::packages::ensure_packages_dir(protocol.to_string())?;
    let output = npm(&dir, &["uninstall", "--save", "--ignore-scripts", "--no-audit", "--no-fund", name]).await?;
    Ok(NpmOutcome { ok: output.code == Some(0), exit_code: output.code, output: joined(&output), attempts: 1, dir })
}

/// The Client UI's install (src/lib/package-manager.ts).
#[tauri::command]
pub(crate) async fn client_package_install(protocol: String, package_spec: String) -> Result<NpmOutcome, String> {
    install_package(&protocol, &package_spec).await
}

/// The Client UI's uninstall (src/lib/package-manager.ts).
#[tauri::command]
pub(crate) async fn client_package_uninstall(protocol: String, package_name: String) -> Result<NpmOutcome, String> {
    uninstall_package(&protocol, &package_name).await
}

fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

fn npm_result(outcome: NpmOutcome) -> Value {
    json!({
        "ok": outcome.ok,
        "exitCode": outcome.exit_code,
        "attempts": outcome.attempts,
        "dir": outcome.dir,
        "output": super::redact::scrub_text(&tail(&outcome.output, 16 * 1024)),
    })
}

// --- the signed call ---------------------------------------------------------------------

/// `HMAC_<ALIAS>_KEY` -> `HMAC_<ALIAS>_SERVICE` (or `<PREFIX>_HMAC_KEY` -> `<PREFIX>_HMAC_SERVICE`).
fn service_variable(key_variable: &str) -> Option<String> {
    let lower = key_variable.to_ascii_lowercase();
    if lower.starts_with("hmac_") && lower.ends_with("_key") {
        return Some(format!("{}_SERVICE", &key_variable[..key_variable.len() - 4]));
    }
    lower.ends_with("_hmac_key").then(|| format!("{}_SERVICE", &key_variable[..key_variable.len() - 4]))
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

async fn call_signed(args: Value) -> Result<Value, BridgeError> {
    let input = str_arg(&args, "input").ok_or_else(|| BridgeError::invalid("input is required"))?;
    if input.len() > MAX_SIDECAR_INPUT {
        return Err(BridgeError::invalid("input is larger than 1 MiB"));
    }
    let env_name = str_arg(&args, "environmentName").ok_or_else(|| BridgeError::invalid("environmentName is required"))?;
    let variable = str_arg(&args, "variable").ok_or_else(|| BridgeError::invalid("variable is required"))?.to_string();
    if !crate::client_signing::is_key_variable(&variable) {
        return Err(BridgeError::invalid(format!("{variable} is not a signing key variable (HMAC_<NAME>_KEY)")));
    }
    let mut parsed: Value = serde_json::from_str(input).map_err(|_| BridgeError::invalid("input is not JSON"))?;
    if !parsed.is_object() {
        return Err(BridgeError::invalid("input is not a JSON object"));
    }
    // The child loads packages only from the app's own gRPC directory.
    let packages_dir = crate::packages::get_packages_dir("grpc".into()).map_err(BridgeError::failed)?;
    parsed["packagesDir"] = Value::String(packages_dir);
    let timeout_ms = args.get("timeoutMs").and_then(Value::as_u64);
    let url = parsed["url"].as_str().unwrap_or("").to_string();
    let path = parsed["servicePath"].as_str().unwrap_or("").to_string();
    let site = str_arg(&args, "site");
    let body = parsed.get("body").map(|b| b.as_str().map(str::to_owned).unwrap_or_else(|| b.to_string())).unwrap_or_default();
    let summary = ConfirmSummary {
        title: format!("HMAC 签名调用 {path}"),
        target: format!("{} ({}{env_name})", super::tools::client_env::origin_text(&url), site.map(|s| format!("{s}/")).unwrap_or_default()),
        operation: format!("signed native gRPC call with the environment's {variable}"),
        // The 环境 cell says the site and environment the target names (the AI's words: nothing is read yet).
        readable: Some(super::tools::client_env::call_card((format!("HMAC 签名调用 {path}"), format!("Signed call {path}")), site, Some(env_name), false, &body)),
        payload_preview: body,
        diff: None,
        ai_reason: None,
        never_remember: false,
        facts: None,
    };
    // Checked before anything is read from the app's data.
    authorize(&CALL_SIGNED, None, None, summary).await?;
    // The key is the environment's: the call goes only to that environment's own address.
    let (env, _) = super::tools::client_env::find_env("grpc", super::tools::client_env::Want::of(&args))?;
    super::tools::client_env::same_origin(&url, &env)?;
    let given: Vec<(String, String)> = parsed["metadata"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect();
    super::tools::client_env::refuse_empty_headers(&args, Some(&env), &given)?;
    let (env_id, vars) = (env.id.clone(), env.vars.clone());
    let service = match str_arg(&args, "service") {
        Some(s) => s.to_string(),
        None => {
            let name = service_variable(&variable).ok_or_else(|| BridgeError::invalid("cannot derive the service variable; pass service"))?;
            vars.iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(&name))
                .map(|(_, v)| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| BridgeError::invalid(format!("environment {env_name} does not define {name}; pass service")))?
        }
    };
    // The wire holds the signature and the environment's credentials: the AI reads it masked, and an echo of the
    // environment's credentials or the signing key itself is removed.
    let secrets = super::tools::client_env::carried_secrets(Some(&env), Some(&variable));
    let signing = crate::client_signing::SigningRef { service, env_id: Some(env_id), variable: Some(variable) };
    let output = crate::node_sidecar::node_sidecar_run(crate::node_sidecar::SidecarKind::GrpcNative, parsed.to_string(), timeout_ms, None, Some(signing)).await;
    // The owner can open this call in Penguin: the input as sent and the whole answer (its wire shows the signature
    // headers the child added; the key itself is never in either).
    if let Some(map) = parsed.as_object_mut() {
        map.remove("packagesDir");
    }
    let got = match &output {
        Ok(o) => json!({ "code": o.code, "stdout": o.stdout, "stderr": o.stderr }),
        Err(error) => json!({ "error": error }),
    };
    super::ai_calls::record("client", json!({ "protocol": "grpc", "signed": true, "environment": { "environmentId": env.env_id, "site": env.site, "name": env.name }, "input": parsed, "output": got }));
    super::tools::client_env::sidecar_answer(output, &secrets)
}

async fn install_tool(args: Value) -> Result<Value, BridgeError> {
    let protocol = str_arg(&args, "protocol").unwrap_or("");
    let spec = str_arg(&args, "packageSpec").unwrap_or("");
    if !valid_protocol(protocol) || !valid_package_spec(spec) {
        return Err(BridgeError::invalid(format!("Invalid package spec: {spec}. Expected a versioned @snsoft/*-(grpc-web|grpc) or @snsoft/js-sdk package.")));
    }
    let summary = ConfirmSummary {
        title: format!("安装 {spec}"),
        target: format!("Client {protocol} packages"),
        operation: format!("npm install {spec}"),
        readable: Some(super::readable::install_package(protocol, spec)),
        ..Default::default()
    };
    authorize(&MANAGE_PACKAGES, None, None, summary).await?;
    install_package(protocol, spec).await.map(npm_result).map_err(BridgeError::failed)
}

pub(crate) fn register() {
    super::register_tool(
        "client_call_signed",
        CALL_SIGNED,
        FnTool {
            description: "Run one HMAC-signed native gRPC call through the Penguin app: the signing key stays in the app. Used by call_method when hmac is set.",
            schema: || {
                json!({
                    "type": "object",
                    "required": ["input", "environmentName", "variable"],
                    "additionalProperties": false,
                    "properties": {
                        "input": { "type": "string", "minLength": 2, "maxLength": MAX_SIDECAR_INPUT, "description": "The native gRPC sidecar input (JSON text)" },
                        "environmentName": { "type": "string", "minLength": 1, "maxLength": 128, "description": "gRPC environment name, as list_environments returns it (protocol grpc)" },
                        "site": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Site key from sites_list; narrows environmentName when names repeat across sites" },
                        "environmentId": { "type": "string", "minLength": 1, "maxLength": 200, "description": "The environment's environmentId from list_environments (wins over environmentName and site)" },
                        "variable": { "type": "string", "minLength": 1, "maxLength": 128, "description": "The environment's signing key variable, HMAC_<NAME>_KEY (or <PREFIX>_HMAC_KEY)" },
                        "service": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Requester id to sign as; default: the environment's HMAC_<NAME>_SERVICE value" },
                        "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 3_600_000, "description": "Call timeout in milliseconds (max 1 hour); default: the sidecar's own timeout" },
                        "refuseEmptyHeaders": { "type": "boolean", "description": "Refuse, before sending, a header the environment declares but whose variable is empty (call_method with trace)" }
                    }
                })
            },
            ui_command: "node_sidecar_run",
            example: || json!({ "input": "{\"url\":\"http://127.0.0.1:1\",\"servicePath\":\"/a.B/C\",\"body\":\"{}\",\"metadata\":[]}", "environmentName": "QAT", "variable": "HMAC_DEMO_KEY", "service": "demo" }),
            mcp_name: Some("call_method"),
            timeout: Duration::from_secs(3600),
            run: |args| Box::pin(call_signed(args)),
        },
    );
    super::register_tool(
        "install_package",
        MANAGE_PACKAGES,
        FnTool {
            description: "Install a versioned @snsoft npm package into Penguin's package directory for a protocol (npm install --save). Runs inside the Penguin app; the Client refreshes automatically.",
            schema: || {
                json!({
                    "type": "object",
                    "required": ["protocol", "packageSpec"],
                    "additionalProperties": false,
                    "properties": {
                        "protocol": { "type": "string", "enum": PROTOCOLS, "description": "Package directory to install into: grpc-web, grpc or sdk (js-sdk)" },
                        "packageSpec": { "type": "string", "minLength": 3, "maxLength": 200, "description": "Pinned package spec name@version, e.g. @snsoft/auth-grpc-web@1.2.3 (no dist-tags)" }
                    }
                })
            },
            ui_command: "client_package_install",
            example: || json!({ "protocol": "grpc-web", "packageSpec": "@snsoft/demo-grpc-web@1.0.0" }),
            mcp_name: None,
            timeout: Duration::from_secs(1200),
            run: |args| Box::pin(install_tool(args)),
        },
    );
}
