//! The agent CLIs on this Mac: where they are, their version, whether they are signed in (their own status
//! commands only; no file under ~/.claude, ~/.codex or ~/.gemini is read), and the exact command line of one
//! read-only run (Phase 1 probe, 2026-11-29). Every argument is passed on its own, never through a shell.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::Agent;

pub const STATUS_TIMEOUT: Duration = Duration::from_secs(10);

/// The command line of one run, and the files it needs in its own empty working directory.
#[derive(Debug, Clone)]
pub struct Plan {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// (file name in the run directory, content)
    pub files: Vec<(String, String)>,
}

pub struct PlanInput<'a> {
    pub prompt: &'a str,
    /// The tools this run may call (Penguin's read-only list, already narrowed by the template).
    pub tools: &'a [String],
    /// Every tool Penguin's bridge serves: the ones not in `tools` are hidden from Claude by name.
    pub all_tools: &'a [String],
    pub run_id: &'a str,
    pub run_dir: &'a Path,
    pub launcher: &'a Path,
    pub max_turns: u32,
}

/// Claude's MCP config for one run: only Penguin, tagged with the run id (penguin-mcp and the bridge then refuse
/// any tool outside the read-only list).
pub fn claude_mcp_config(launcher: &Path, run_id: &str) -> String {
    json!({ "mcpServers": { "penguin": { "command": launcher.display().to_string(), "args": [], "env": { "PENGUIN_AGENT_RUN_ID": run_id } } } }).to_string()
}

/// A TOML value for Codex's `-c key=value`: a JSON string or array of strings is valid TOML too.
fn toml(value: &Value) -> String {
    value.to_string()
}

pub fn plan(agent: Agent, program: &Path, input: &PlanInput) -> Result<Plan, String> {
    match agent {
        Agent::Claude => {
            let config = input.run_dir.join("mcp.json");
            let allowed: Vec<String> = input.tools.iter().map(|t| format!("mcp__penguin__{t}")).collect();
            let hidden: Vec<String> = input.all_tools.iter().filter(|t| !input.tools.contains(t)).map(|t| format!("mcp__penguin__{t}")).collect();
            let mut args: Vec<String> = vec![
                "-p".into(),
                input.prompt.into(),
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
                "--mcp-config".into(),
                config.display().to_string(),
                "--strict-mcp-config".into(),
                // No built-in tool (files, shell, web): only Penguin's.
                "--tools".into(),
                String::new(),
                "--allowedTools".into(),
                allowed.join(","),
            ];
            if !hidden.is_empty() {
                args.extend(["--disallowedTools".into(), hidden.join(",")]);
            }
            args.extend([
                "--permission-mode".into(),
                "dontAsk".into(),
                "--setting-sources".into(),
                String::new(),
                "--max-turns".into(),
                input.max_turns.to_string(),
                "--no-session-persistence".into(),
                "--disable-slash-commands".into(),
            ]);
            Ok(Plan { program: program.to_path_buf(), args, files: vec![("mcp.json".into(), claude_mcp_config(input.launcher, input.run_id))] })
        }
        Agent::Codex => {
            let mut args: Vec<String> = [
                "exec", "--json", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--strict-config", "-s", "read-only", "-C",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
            args.push(input.run_dir.display().to_string());
            for feature in [
                "shell_tool", "unified_exec", "apps", "plugins", "hooks", "memories", "view_image", "multi_agent", "skill_search", "skill_mcp_dependency_install",
            ] {
                args.extend(["--disable".into(), feature.into()]);
            }
            for setting in [
                format!("mcp_servers.penguin.command={}", toml(&json!(input.launcher.display().to_string()))),
                "mcp_servers.penguin.args=[]".to_owned(),
                format!("mcp_servers.penguin.env.PENGUIN_AGENT_RUN_ID={}", toml(&json!(input.run_id))),
                format!("mcp_servers.penguin.enabled_tools={}", toml(&json!(input.tools))),
                // Without it Codex refuses the allowed tools too ("requires approval, but approval policy is never").
                "mcp_servers.penguin.default_tools_approval_mode=\"approve\"".to_owned(),
            ] {
                args.extend(["-c".into(), setting]);
            }
            // The prompt last, as the probe ran it. It always starts with Penguin's own words (templates::prompt), never "-".
            debug_assert!(!input.prompt.starts_with('-'));
            args.push(input.prompt.into());
            Ok(Plan { program: program.to_path_buf(), args, files: Vec::new() })
        }
        // shortcut: Gemini CLI was not installed when the flags were probed, so its headless run is not built; probe it once installed.
        Agent::Gemini => Err("GEMINI_NOT_SUPPORTED".into()),
    }
}

/// Where Penguin looks for an agent CLI: a GUI app's PATH misses ~/.local/bin and the npm / brew bins.
pub fn search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = home {
        for d in [".local/bin", ".npm-global/bin", ".volta/bin", ".bun/bin", "bin"] {
            dirs.push(home.join(d));
        }
        // The newest nvm Node's bin (npm -g installs land there).
        if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node")) {
            let mut found: Vec<PathBuf> = entries.flatten().map(|e| e.path().join("bin")).collect();
            found.sort();
            dirs.extend(found.into_iter().rev());
        }
    }
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].iter().map(PathBuf::from));
    dirs
}

pub fn binary_name(agent: Agent) -> &'static str {
    match agent {
        Agent::Claude => "claude",
        Agent::Codex => "codex",
        Agent::Gemini => "gemini",
    }
}

pub fn locate(agent: Agent, dirs: &[PathBuf]) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let name = binary_name(agent);
    dirs.iter().map(|d| d.join(name)).find(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub agent: Agent,
    pub path: Option<String>,
    pub version: Option<String>,
    /// None: not asked (not installed, or a CLI whose status command is not known).
    pub signed_in: Option<bool>,
    /// Penguin can run tasks with it (installed, signed in, its headless flags known).
    pub can_run: bool,
    /// The terminal line that signs in, shown when it is not.
    pub sign_in_command: Option<String>,
}

async fn output(program: &Path, args: &[&str], path_env: &str) -> Option<std::process::Output> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).env("PATH", path_env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    tokio::time::timeout(STATUS_TIMEOUT, cmd.output()).await.ok()?.ok()
}

/// PATH for an agent CLI and what it starts: its own directory first, then the usual bins.
pub fn path_env(program: &Path, dirs: &[PathBuf]) -> String {
    let mut parts: Vec<String> = program.parent().map(|p| vec![p.display().to_string()]).unwrap_or_default();
    parts.extend(dirs.iter().map(|d| d.display().to_string()));
    parts.extend(["/bin".to_owned(), "/usr/sbin".to_owned(), "/sbin".to_owned()]);
    parts.dedup();
    parts.join(":")
}

pub async fn status(agent: Agent, dirs: &[PathBuf]) -> AgentStatus {
    let mut s = AgentStatus { agent, path: None, version: None, signed_in: None, can_run: false, sign_in_command: None };
    let Some(program) = locate(agent, dirs) else { return s };
    s.path = Some(program.display().to_string());
    let path = path_env(&program, dirs);
    s.version = output(&program, &["--version"], &path)
        .await
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8_lossy(&o.stdout).lines().next().map(|l| super::events::cut(l.trim(), 80)));
    s.signed_in = match agent {
        // Only `loggedIn` is read: the account's e-mail and organisation are never kept.
        Agent::Claude => output(&program, &["auth", "status", "--json"], &path)
            .await
            .map(|o| serde_json::from_slice::<Value>(&o.stdout).ok().and_then(|v| v["loggedIn"].as_bool()).unwrap_or(false) && o.status.success()),
        Agent::Codex => output(&program, &["login", "status"], &path).await.map(|o| o.status.success()),
        Agent::Gemini => None,
    };
    s.sign_in_command = match (agent, s.signed_in) {
        (Agent::Claude, Some(false)) => Some("claude auth login".into()),
        (Agent::Codex, Some(false)) => Some("codex login".into()),
        _ => None,
    };
    s.can_run = s.signed_in == Some(true) && agent != Agent::Gemini;
    s
}
