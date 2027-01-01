use super::*;

const OLD_CLAUDE_MD: &str = include_str!("../../tests/fixtures/upgrade-from-2.0.1/CLAUDE.md");
const OLD_AGENTS_MD: &str = include_str!("../../tests/fixtures/upgrade-from-2.0.1/AGENTS.md");
const OLD_SETTINGS: &str = include_str!("../../tests/fixtures/upgrade-from-2.0.1/settings.json");
/// Files of user data a 2.0.1 install has under ~/.penguin, one path per line.
const OLD_USER_DATA_FILES: &str = include_str!("../../tests/fixtures/upgrade-from-2.0.1/user-data-files.txt");

fn tmp_dir(name: &str) -> PathBuf {
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("penguin-cli-{name}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Every file under `root` with its bytes, to prove a cleanup deleted nothing it was not asked to change.
fn snapshot(root: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let path = entry.path();
            if std::fs::symlink_metadata(&path).unwrap().is_dir() {
                stack.push(path);
            } else {
                out.insert(path.clone(), std::fs::read(&path).unwrap_or_default());
            }
        }
    }
    out
}

#[test]
fn upgrade_from_2_0_1_takes_out_only_penguins_block_and_hooks_and_deletes_nothing() {
    let home = tmp_dir("upgrade");
    for dir in [".claude", ".codex", ".penguin/runtimes", ".local/bin"] {
        std::fs::create_dir_all(home.join(dir)).unwrap();
    }
    std::fs::write(home.join(".claude/CLAUDE.md"), OLD_CLAUDE_MD).unwrap();
    std::fs::write(home.join(".codex/AGENTS.md"), OLD_AGENTS_MD).unwrap();
    std::fs::write(home.join(".claude/settings.json"), OLD_SETTINGS).unwrap();
    // The user's data from 2.0.1: evidence notes, previews, the old store. None of it may move or go.
    let data_files: Vec<&str> = OLD_USER_DATA_FILES.lines().filter(|l| !l.is_empty()).collect();
    assert_eq!(data_files.len(), 3);
    for (i, rel) in data_files.iter().enumerate() {
        let path = home.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, format!("user data {i}")).unwrap();
    }
    let before = snapshot(&home);

    let changed = retired_integration_cleanup_at(&home).unwrap();
    assert_eq!(changed.len(), 3, "{changed:?}");

    assert_eq!(std::fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(), "# mine\n\nkeep this\n");
    assert_eq!(std::fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap(), "", "a file the setup created stays, empty");
    let settings: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap();
    assert_eq!(settings["theme"], "dark");
    assert_eq!(settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"], "rtk hook claude");
    assert_eq!(settings["hooks"]["UserPromptSubmit"].as_array().unwrap().len(), 1, "the user's own prompt hook stays");
    assert_eq!(settings["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"], "codegraph prompt-hook");
    assert!(settings["hooks"].get("SessionStart").is_none(), "an event left with no hook goes");
    assert!(!settings.to_string().contains(HOOK_MARKER));

    // Nothing else changed, nothing was deleted.
    let after = snapshot(&home);
    assert_eq!(before.keys().collect::<Vec<_>>(), after.keys().collect::<Vec<_>>(), "no file appeared or disappeared");
    for (path, bytes) in &before {
        let touched = changed.iter().any(|c| Path::new(c) == path);
        assert!(touched || after[path] == *bytes, "{} changed", path.display());
    }
    // Idempotent: a second start finds nothing.
    assert!(retired_integration_cleanup_at(&home).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn clean_install_has_nothing_to_clean_and_creates_nothing() {
    let home = tmp_dir("clean");
    assert!(retired_integration_cleanup_at(&home).unwrap().is_empty());
    assert!(snapshot(&home).is_empty(), "no AI client files are scaffolded");
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    let mine = "{\n  \"theme\": \"dark\"\n}";
    std::fs::write(home.join(".claude/settings.json"), mine).unwrap();
    std::fs::write(home.join(".claude/CLAUDE.md"), "# only mine\n").unwrap();
    assert!(retired_integration_cleanup_at(&home).unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(home.join(".claude/settings.json")).unwrap(), mine, "byte for byte");
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn managed_block_removal_takes_exactly_the_marker_region() {
    let block = |name: &str| format!("<!-- BEGIN PENGUIN {name} (auto-managed) -->\nbody\n<!-- END PENGUIN {name} (auto-managed) -->");
    let b = block("NOTES");
    // Between the user's lines: both sides stay, blank line included.
    assert_eq!(remove_managed_blocks(&format!("# a\n\n{b}\n# b\n")).unwrap(), "# a\n\n# b\n");
    // A file the setup created holds nothing else.
    assert_eq!(remove_managed_blocks(&format!("{b}\n")).unwrap(), "");
    // Appended to text without a final newline.
    assert_eq!(remove_managed_blocks(&format!("# mine\n\n{b}\n")).unwrap(), "# mine\n");
    // Two blocks of different names both go.
    assert_eq!(remove_managed_blocks(&format!("x\n{b}\ny\n{}\nz\n", block("OTHER"))).unwrap(), "x\ny\nz\n");
    // No block, a lone marker, mismatched names, markers out of order, a marker quoted in prose without its END:
    // untouched.
    assert!(remove_managed_blocks("# mine\n").is_none());
    assert!(remove_managed_blocks("<!-- BEGIN PENGUIN NOTES (auto-managed) -->\nmine\n").is_none());
    assert!(remove_managed_blocks("<!-- BEGIN PENGUIN A (auto-managed) -->\n<!-- END PENGUIN B (auto-managed) -->\n").is_none());
    assert!(remove_managed_blocks("<!-- END PENGUIN A (auto-managed) -->\nx\n<!-- BEGIN PENGUIN A (auto-managed) -->\n").is_none());
    // Someone else's managed block is not Penguin's.
    assert!(remove_managed_blocks("<!-- BEGIN CODEGRAPH (auto-managed) -->\nx\n<!-- END CODEGRAPH (auto-managed) -->\n").is_none());
}

#[test]
fn managed_hook_removal_keeps_everything_else_and_never_rewrites_without_cause() {
    // No Penguin hook, an empty group, the marker outside a hook, broken JSON, a non-object: no change at all.
    for text in [
        r#"{"hooks":{"SessionStart":[{"hooks":[]}]}}"#,
        r#"{"note":"--managed-by=penguin","hooks":{}}"#,
        r#"{ "hooks": "penguin hook session-start --managed-by=penguin""#,
        "[]",
    ] {
        assert!(remove_managed_hooks(text).unwrap().is_none(), "{text}");
    }
    // A group holding a Penguin hook and the user's own keeps the user's.
    let mixed = r#"{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"mine"},{"type":"command","command":"penguin hook session-start --managed-by=penguin"}]}]}}"#;
    let next: serde_json::Value = serde_json::from_str(&remove_managed_hooks(mixed).unwrap().unwrap()).unwrap();
    assert_eq!(next["hooks"]["SessionStart"][0]["hooks"], serde_json::json!([{"type":"command","command":"mine"}]));
    assert_eq!(next["hooks"]["SessionStart"][0]["matcher"], "");
}

#[cfg(unix)]
#[test]
fn symlinked_instruction_files_stay_links_and_their_targets_are_cleaned() {
    let home = tmp_dir("symlink");
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    let dotfiles = home.join("dotfiles");
    std::fs::create_dir_all(&dotfiles).unwrap();
    std::fs::write(dotfiles.join("CLAUDE.md"), OLD_CLAUDE_MD).unwrap();
    std::fs::write(dotfiles.join("settings.json"), OLD_SETTINGS).unwrap();
    std::os::unix::fs::symlink(dotfiles.join("CLAUDE.md"), home.join(".claude/CLAUDE.md")).unwrap();
    std::os::unix::fs::symlink(dotfiles.join("settings.json"), home.join(".claude/settings.json")).unwrap();
    assert_eq!(retired_integration_cleanup_at(&home).unwrap().len(), 2);
    for name in ["CLAUDE.md", "settings.json"] {
        assert!(std::fs::symlink_metadata(home.join(".claude").join(name)).unwrap().file_type().is_symlink());
    }
    assert_eq!(std::fs::read_to_string(dotfiles.join("CLAUDE.md")).unwrap(), "# mine\n\nkeep this\n");
    assert!(!std::fs::read_to_string(dotfiles.join("settings.json")).unwrap().contains(HOOK_MARKER));
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn native_runtime_dependencies_are_the_node_binary_only() {
    let names = native_runtime_dependencies(Path::new("/nonexistent/penguin-bundle")).into_iter().map(|d| d.name).collect::<Vec<_>>();
    assert_eq!(names, vec!["bundled-node"]);
}

#[test]
fn runtime_manifest_carries_no_fields_beyond_the_runtime() {
    let manifest = runtime_manifest_for_version("9.9.9".into(), Path::new("/nonexistent/cli"), Path::new("/nonexistent/mcp"));
    assert!(manifest.build_id.starts_with("9.9.9-"));
    assert!(manifest.capability_hash.is_empty(), "the install probe fills it in");
    let json = serde_json::to_value(&manifest).unwrap();
    let keys = json.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys, ["appVersion", "architecture", "buildId", "capabilityHash", "cliEntry", "createdAt", "fileHashes", "mcpEntry", "nativeDependencies", "nodePath", "platform", "ready", "schemaVersion", "signing"]);
    assert_eq!(json["schemaVersion"], 2);
}

#[test]
fn runtime_fingerprint_is_content_stable_across_install_paths() {
    let root = tmp_dir("fingerprint");
    let left = root.join("build/runtime.bin");
    let right = root.join("Applications/Penguin/runtime.bin");
    std::fs::create_dir_all(left.parent().unwrap()).unwrap();
    std::fs::create_dir_all(right.parent().unwrap()).unwrap();
    std::fs::write(&left, b"same packaged runtime").unwrap();
    std::fs::write(&right, b"same packaged runtime").unwrap();
    assert_eq!(runtime_source_fingerprint(&[&left]), runtime_source_fingerprint(&[&right]));
    std::fs::write(&right, b"other packaged runtime").unwrap();
    assert_ne!(runtime_source_fingerprint(&[&left]), runtime_source_fingerprint(&[&right]));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn launcher_scripts_are_installed_and_idempotent() {
    let home = tmp_dir("launchers");
    install_launcher_scripts(&home).unwrap();
    let mcp = home.join(".penguin/bin/penguin-mcp-launcher.mjs");
    let cli = home.join(".penguin/bin/penguin-cli-launcher.mjs");
    assert_eq!(std::fs::read_to_string(&mcp).unwrap(), MCP_LAUNCHER_SCRIPT);
    assert_eq!(std::fs::read_to_string(&cli).unwrap(), CLI_LAUNCHER_SCRIPT);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(std::fs::metadata(&mcp).unwrap().permissions().mode() & 0o111, 0);
    }
    let modified = std::fs::metadata(&mcp).unwrap().modified().unwrap();
    install_launcher_scripts(&home).unwrap();
    assert_eq!(std::fs::metadata(&mcp).unwrap().modified().unwrap(), modified, "no rewrite when current");
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn writes_fresh_launcher_and_replaces_a_symlink_without_touching_its_target() {
    let d = tmp_dir("fresh");
    let target = d.join("penguin");
    let wrapper = "#!/bin/sh\nexec node bin.js\n";
    write_launcher_script(&target, wrapper).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), wrapper);
    write_launcher_script(&target, wrapper).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), wrapper);
    #[cfg(unix)]
    {
        let real = d.join("bin.js");
        std::fs::write(&real, "real cli").unwrap();
        std::fs::remove_file(&target).unwrap();
        std::os::unix::fs::symlink(&real, &target).unwrap();
        write_launcher_script(&target, wrapper).unwrap();
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "real cli");
        assert!(!std::fs::symlink_metadata(&target).unwrap().file_type().is_symlink());
    }
    let _ = std::fs::remove_dir_all(d);
}
