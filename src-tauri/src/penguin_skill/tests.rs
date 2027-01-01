use super::*;
use std::fs;

/// A fresh fake home under the (sandboxed) temp dir; never the real one.
fn fake_home(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let home = std::env::temp_dir().join(format!("penguin-skill-test-{name}-{}-{nanos}", std::process::id()));
    if let Some(real) = dirs::home_dir() {
        assert!(!home.starts_with(real.join(".claude")) && !home.starts_with(real.join(".agents")));
    }
    fs::create_dir_all(&home).unwrap();
    home
}

fn skill(home: &Path, client: &str) -> PathBuf {
    skill_dir(home, super::client(client).unwrap())
}

fn status(home: &Path, version: &str, client: &str) -> SkillStatus {
    status_at(home, version).into_iter().find(|s| s.client == client).unwrap()
}

fn tree(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    fn walk(root: &Path, at: &Path, out: &mut Vec<String>) {
        for entry in fs::read_dir(at).into_iter().flatten().flatten() {
            let path = entry.path();
            out.push(path.strip_prefix(root).unwrap().to_string_lossy().into_owned());
            if path.is_dir() && !is_symlink(&path) {
                walk(root, &path, out);
            }
        }
    }
    walk(dir, dir, &mut out);
    out.sort();
    out
}

const SKILL_MD: &str = BUNDLED[0].1;

#[test]
fn install_writes_only_the_skill_and_its_manifest() {
    let home = fake_home("install");
    fs::create_dir_all(home.join(".claude/skills/other")).unwrap();
    fs::write(home.join(".claude/skills/other/SKILL.md"), "mine").unwrap();
    fs::write(home.join(".claude/CLAUDE.md"), "my rules").unwrap();
    let before = status(&home, "2.0.0", "claude_code");
    assert!(before.client_detected && !before.installed && !before.conflict);

    let after = install_at(&home, "2.0.0", "claude_code", false).unwrap();
    assert!(after.installed && !after.out_of_date && after.modified_files.is_empty() && after.missing_files.is_empty());
    assert_eq!(after.installed_version.as_deref(), Some(bundled_version("2.0.0").as_str()));
    assert!(after.path.ends_with(".claude/skills/penguin"));
    assert_eq!(fs::read_to_string(skill(&home, "claude_code").join("SKILL.md")).unwrap(), SKILL_MD);
    assert_eq!(tree(&skill(&home, "claude_code")), vec![".penguin-managed.json", "SKILL.md"]);
    // Nothing else changed: the user's own skill and instructions files, and no AGENTS.md / GEMINI.md anywhere.
    assert_eq!(fs::read_to_string(home.join(".claude/skills/other/SKILL.md")).unwrap(), "mine");
    assert_eq!(fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(), "my rules");
    assert!(tree(&home).iter().all(|p| !p.ends_with("AGENTS.md") && !p.ends_with("GEMINI.md")));
    assert!(!home.join(".agents").exists(), "the other client is untouched");
    // Installing again with nothing changed is a no-op that still succeeds.
    install_at(&home, "2.0.0", "claude_code", false).unwrap();
}

#[test]
fn agents_folder_serves_codex_and_gemini_and_detects_them() {
    let home = fake_home("agents");
    assert!(!status(&home, "2.0.0", "agents").client_detected);
    fs::create_dir_all(home.join(".codex")).unwrap();
    assert!(status(&home, "2.0.0", "agents").client_detected);
    let s = install_at(&home, "2.0.0", "agents", false).unwrap();
    assert!(s.installed && s.path.ends_with(".agents/skills/penguin"));
    assert!(!home.join(".gemini/skills").exists(), "one copy only: Gemini CLI reads ~/.agents/skills too");
}

#[test]
fn refresh_replaces_only_an_older_installed_copy() {
    let home = fake_home("refresh");
    // Not installed: refresh writes nothing.
    assert!(refresh_on_start_at(&home, "2.0.1").iter().all(|(_, o)| o == "not_installed"));
    assert!(!home.join(".claude").exists() && !home.join(".agents").exists());

    install_at(&home, "2.0.0", "claude_code", false).unwrap();
    let file = skill(&home, "claude_code").join("SKILL.md");
    // Same version: untouched.
    let outcome = refresh_on_start_at(&home, "2.0.0");
    assert!(outcome.contains(&("claude_code", "up_to_date".to_string())));
    // Make the installed copy an older Penguin's, with older content Penguin wrote.
    let old = "---\nname: penguin\ndescription: old\n---\nold\n";
    fs::write(&file, old).unwrap();
    let mut m = read_manifest(&skill(&home, "claude_code")).unwrap();
    m.version = "1.9.0+aaaaaaaaaaaa".into();
    m.files.insert("SKILL.md".into(), sha256_hex(old.as_bytes()));
    fs::write(skill(&home, "claude_code").join(MANIFEST), serde_json::to_string(&m).unwrap()).unwrap();
    assert!(status(&home, "2.0.0", "claude_code").out_of_date);

    // An older app never downgrades it.
    assert!(refresh_on_start_at(&home, "1.8.0").contains(&("claude_code", "up_to_date".to_string())));
    assert_eq!(fs::read_to_string(&file).unwrap(), old);

    // A newer one replaces it, and only it.
    let outcome = refresh_on_start_at(&home, "2.0.0");
    assert!(outcome.contains(&("claude_code", "updated".to_string())), "{outcome:?}");
    assert!(outcome.contains(&("agents", "not_installed".to_string())));
    assert_eq!(fs::read_to_string(&file).unwrap(), SKILL_MD);
    let s = status(&home, "2.0.0", "claude_code");
    assert!(!s.out_of_date && s.installed_version.as_deref() == Some(bundled_version("2.0.0").as_str()));
    assert!(!home.join(".agents").exists());
    assert!(tree(&skill(&home, "claude_code")).iter().all(|p| !p.contains("penguin-tmp")), "no temp file left");
}

#[test]
fn refresh_removes_a_file_the_new_bundle_dropped_only_when_unchanged() {
    let home = fake_home("dropped");
    install_at(&home, "2.0.0", "claude_code", false).unwrap();
    let dir = skill(&home, "claude_code");
    fs::create_dir_all(dir.join("references")).unwrap();
    fs::write(dir.join("references/old.md"), "old ref").unwrap();
    fs::write(dir.join("references/edited.md"), "edited by the user").unwrap();
    let mut m = read_manifest(&dir).unwrap();
    m.version = "1.0.0+aaaaaaaaaaaa".into();
    m.files.insert("references/old.md".into(), sha256_hex(b"old ref"));
    m.files.insert("references/edited.md".into(), sha256_hex(b"what penguin wrote"));
    fs::write(dir.join(MANIFEST), serde_json::to_string(&m).unwrap()).unwrap();

    // The edited one blocks the refresh: nothing is replaced silently.
    let outcome = refresh_on_start_at(&home, "2.0.0");
    assert!(outcome.iter().any(|(c, o)| *c == "claude_code" && o.starts_with("skipped") && o.contains("references/edited.md")), "{outcome:?}");
    assert!(dir.join("references/old.md").exists());

    // Once the user lets Penguin overwrite (the window's install with overwriteModified), the stale file goes.
    install_at(&home, "2.0.0", "claude_code", true).unwrap();
    assert!(!dir.join("references/old.md").exists());
}

#[test]
fn uninstall_removes_only_our_files_and_sticks_across_refresh() {
    let home = fake_home("uninstall");
    install_at(&home, "2.0.0", "claude_code", false).unwrap();
    let dir = skill(&home, "claude_code");
    fs::write(dir.join("notes.txt"), "the user's own file").unwrap();
    fs::create_dir_all(home.join(".claude/skills/other")).unwrap();
    fs::write(home.join(".claude/skills/other/SKILL.md"), "mine").unwrap();

    let result = uninstall_at(&home, "2.0.0", "claude_code").unwrap();
    assert_eq!(result.removed_files, vec!["SKILL.md"]);
    assert!(result.kept_files.is_empty());
    assert_eq!(tree(&dir), vec!["notes.txt"], "only Penguin's files went");
    assert!(home.join(".claude/skills/other/SKILL.md").exists());
    assert!(result.status.uninstalled_by_user && !result.status.installed);

    // A refresh (newer app) never puts it back.
    let outcome = refresh_on_start_at(&home, "3.0.0");
    assert!(outcome.contains(&("claude_code", "uninstalled_by_user".to_string())));
    assert!(!dir.join("SKILL.md").exists());

    // Only the user installs it again, which clears the flag.
    let s = install_at(&home, "3.0.0", "claude_code", false).unwrap();
    assert!(s.installed && !s.uninstalled_by_user);
    assert!(fs::read_to_string(dir.join("notes.txt")).is_ok());
}

#[test]
fn uninstall_of_a_lone_skill_removes_the_folder() {
    let home = fake_home("uninstall-empty");
    install_at(&home, "2.0.0", "agents", false).unwrap();
    uninstall_at(&home, "2.0.0", "agents").unwrap();
    assert!(!skill(&home, "agents").exists());
    assert!(home.join(".agents/skills").is_dir(), "the client's skills folder itself stays");
}

#[test]
fn a_user_edited_skill_is_reported_and_never_clobbered_silently() {
    let home = fake_home("edited");
    install_at(&home, "2.0.0", "claude_code", false).unwrap();
    let file = skill(&home, "claude_code").join("SKILL.md");
    fs::write(&file, "my own tweaks").unwrap();

    let s = status(&home, "2.0.1", "claude_code");
    assert_eq!(s.modified_files, vec!["SKILL.md"]);
    assert!(s.out_of_date);
    let outcome = refresh_on_start_at(&home, "2.0.1");
    assert!(outcome.iter().any(|(c, o)| *c == "claude_code" && o.starts_with("skipped")), "{outcome:?}");
    assert_eq!(fs::read_to_string(&file).unwrap(), "my own tweaks");

    let err = install_at(&home, "2.0.1", "claude_code", false).unwrap_err();
    assert!(err.contains("SKILL.md"), "{err}");
    assert_eq!(fs::read_to_string(&file).unwrap(), "my own tweaks");

    // Uninstall keeps the edit too.
    let result = uninstall_at(&home, "2.0.1", "claude_code").unwrap();
    assert_eq!(result.kept_files, vec!["SKILL.md"]);
    assert_eq!(fs::read_to_string(&file).unwrap(), "my own tweaks");
    assert!(result.status.conflict, "what is left is the user's own skill");

    // Explicit overwrite (the window asked the user) replaces it.
    install_at(&home, "2.0.1", "claude_code", true).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), SKILL_MD);
}

#[test]
fn a_penguin_skill_penguin_did_not_install_is_a_conflict() {
    let home = fake_home("foreign");
    let dir = skill(&home, "claude_code");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), "someone else's penguin skill").unwrap();
    let s = status(&home, "2.0.0", "claude_code");
    assert!(s.conflict && !s.installed && s.modified_files == vec!["SKILL.md"]);
    assert!(install_at(&home, "2.0.0", "claude_code", false).is_err());
    assert_eq!(refresh_on_start_at(&home, "9.0.0")[0], ("claude_code", "not_installed".to_string()));
    assert_eq!(fs::read_to_string(dir.join("SKILL.md")).unwrap(), "someone else's penguin skill");
}

#[test]
fn a_tampered_manifest_cannot_reach_outside_the_skill_folder() {
    let home = fake_home("traversal");
    let victim = home.join("victim.txt");
    fs::write(&victim, "keep me").unwrap();
    install_at(&home, "2.0.0", "claude_code", false).unwrap();
    let dir = skill(&home, "claude_code");
    let mut m = read_manifest(&dir).unwrap();
    m.version = "1.0.0".into();
    for evil in ["../../../victim.txt", "/etc/hosts", victim.to_str().unwrap(), "", "a/../../x"] {
        m.files.insert(evil.into(), sha256_hex(b"keep me"));
    }
    fs::write(dir.join(MANIFEST), serde_json::to_string(&m).unwrap()).unwrap();

    let _ = status_at(&home, "2.0.0");
    let _ = refresh_on_start_at(&home, "2.0.0");
    m.version = "1.0.0".into();
    fs::write(dir.join(MANIFEST), serde_json::to_string(&m).unwrap()).unwrap();
    uninstall_at(&home, "2.0.0", "claude_code").unwrap();
    assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");
}

#[test]
fn penguin_never_writes_through_a_symbolic_link() {
    let home = fake_home("symlink");
    let elsewhere = home.join("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    fs::create_dir_all(home.join(".claude/skills")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, skill(&home, "claude_code")).unwrap();
    assert!(status(&home, "2.0.0", "claude_code").conflict);
    assert!(install_at(&home, "2.0.0", "claude_code", true).is_err());
    assert!(fs::read_dir(&elsewhere).unwrap().next().is_none(), "nothing written into the link's target");

    // A link at the file's own path is not written through either.
    let home = fake_home("symlink-file");
    install_at(&home, "2.0.0", "agents", false).unwrap();
    let dir = skill(&home, "agents");
    let target = home.join("target.md");
    fs::write(&target, "outside").unwrap();
    fs::remove_file(dir.join("SKILL.md")).unwrap();
    std::os::unix::fs::symlink(&target, dir.join("SKILL.md")).unwrap();
    assert!(install_at(&home, "2.0.0", "agents", false).is_err());
    assert!(install_at(&home, "2.0.0", "agents", true).is_err());
    let result = uninstall_at(&home, "2.0.0", "agents").unwrap();
    assert!(result.removed_files.is_empty());
    assert_eq!(fs::read_to_string(&target).unwrap(), "outside");
}

#[test]
fn unknown_clients_are_refused() {
    let home = fake_home("unknown");
    assert!(install_at(&home, "2.0.0", "../../etc", false).is_err());
    assert!(uninstall_at(&home, "2.0.0", "claude_desktop").is_err());
    assert!(fs::read_dir(&home).unwrap().next().is_none());
}

#[test]
fn versions_compare_by_app_version_then_content() {
    assert!(is_newer("2.0.1+aaa", "2.0.0+aaa"));
    assert!(is_newer("2.0.0+bbb", "2.0.0+aaa"));
    assert!(!is_newer("2.0.0+aaa", "2.0.0+aaa"));
    assert!(!is_newer("1.9.9+bbb", "2.0.0+aaa"));
    assert!(is_newer("2.0.0+aaa", "garbage"));
    assert!(bundled_version("2.0.0").starts_with("2.0.0+") && bundled_version("2.0.0").len() == "2.0.0+".len() + 12);
}

#[test]
fn skill_content_follows_the_plan() {
    let (front, body) = SKILL_MD.strip_prefix("---\n").and_then(|s| s.split_once("\n---\n")).expect("YAML frontmatter");
    assert!(front.lines().any(|l| l == "name: penguin"));
    let description = front.lines().find_map(|l| l.strip_prefix("description: ")).expect("description");
    assert!(description.len() <= 1024 && description.contains("用 Penguin"));
    assert!(body.contains("Simplified Chinese"));
    // The tools session speed Phase 2 shipped (2026-12-01) are named, and nothing is marked planned any more.
    for shipped in ["trace: true", "ops_pod_triage", "ops_env_changes", "environmentId", "retryLogs", "fallback: \"full_text\"", "penguin_tools"] {
        assert!(body.contains(shipped), "{shipped}");
    }
    assert!(!body.contains("[planned]"));
    // `sls_logs` with `at`: a page of 20, so its answer fits what the client reads (SLSPOS fix round 1).
    for rule in ["page_choices: true", "\"<id>\"", "site` + `env`", "openInPenguin", "pass `line: 20`"] {
        assert!(body.contains(rule), "{rule}");
    }
    // Each playbook has at most 3 steps.
    for section in body.split("\n## ").skip(1) {
        let steps = section.lines().filter(|l| l.chars().next().is_some_and(|c| c.is_ascii_digit()) && l.contains(". ")).count();
        assert!(steps <= 3 || section.starts_with("Rules"), "too many steps in: {}", section.lines().next().unwrap());
    }
    for line in SKILL_MD.lines() {
        assert!(!line.to_ascii_lowercase().contains("http"), "no preset URLs: {line}");
    }
    // The MCP `instructions` guide (Claude Code shows only the first 4,096 chars of instructions).
    let guide = include_str!("../../../packages/mcp/skills/penguin/guide.txt").trim();
    assert!(guide.chars().count() <= 600 && guide.contains("penguin_guide") && !guide.contains('\n'));
}

#[test]
fn mcp_setup_installs_the_skill_for_the_clients_it_configured_unless_uninstalled() {
    let home = fake_home("mcp");
    let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    // Clients without a skill folder here install nothing.
    assert!(install_with_mcp_at(&home, "2.0.1", &names(&["Claude Desktop", "Antigravity"])).is_empty());
    assert!(!home.join(".claude").exists() && !home.join(".agents").exists());

    // Codex and Gemini CLI share one folder: one install.
    let out = install_with_mcp_at(&home, "2.0.1", &names(&["Claude Code", "Codex CLI", "Gemini CLI"]));
    assert_eq!(out, vec![("claude_code", "installed".to_string()), ("agents", "installed".to_string())]);
    assert!(status(&home, "2.0.1", "claude_code").installed && status(&home, "2.0.1", "agents").installed);
    // Already there: left alone (refresh_on_start updates it).
    assert!(install_with_mcp_at(&home, "2.0.1", &names(&["Claude Code", "Codex CLI"])).is_empty());

    // Uninstalled by the user: never put back by MCP setup.
    uninstall_at(&home, "2.0.1", "claude_code").unwrap();
    assert!(install_with_mcp_at(&home, "2.0.1", &names(&["Claude Code"])).is_empty());
    assert!(!skill(&home, "claude_code").join("SKILL.md").exists());

    // Someone else's penguin skill in the folder: skipped, their file kept.
    let other = fake_home("mcp-other");
    fs::create_dir_all(skill(&other, "claude_code")).unwrap();
    fs::write(skill(&other, "claude_code").join("SKILL.md"), "mine").unwrap();
    let out = install_with_mcp_at(&other, "2.0.1", &names(&["Claude Code"]));
    assert!(out[0].1.starts_with("skipped:"), "{out:?}");
    assert_eq!(fs::read_to_string(skill(&other, "claude_code").join("SKILL.md")).unwrap(), "mine");
}
