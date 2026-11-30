//! How each step of a build went, read from its console: 服务清单更新 / Argo 刷新 / 构建收尾 (and any other stage that
//! failed), each ok or failed with the line that says why, and the services whose manifests it changed. CP UAT r5
//! 2026-11-29: UNSTABLE #1640 updated four manifests, then the Argo refresh failed on auth and the end-of-build log
//! pull on DNS; #1641 refreshed fine but covered one service. The build result alone said none of it.
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::ai_bridge::redact::scrub_text;

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Step {
    /// manifests, argo_refresh, finish, stage (another stage that failed, `name` its own) or other (outside stages).
    pub kind: String,
    pub name: String,
    pub ok: bool,
    /// A failed step's first error line (secrets scrubbed, at most 300 characters).
    pub reason: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Manifests,
    Argo,
    Finish,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Kind::Manifests => "manifests",
            Kind::Argo => "argo_refresh",
            Kind::Finish => "finish",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Kind::Manifests => "服务清单更新",
            Kind::Argo => "Argo 刷新",
            Kind::Finish => "构建收尾",
        }
    }
}

const OTHER: &str = "其他步骤";
const REASON_CHARS: usize = 300;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("console pattern")
}

static STAGE_OPEN: LazyLock<Regex> = LazyLock::new(|| re(r"^\[Pipeline\] \{ \((.+)\)\s*$"));
static ERROR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b(error|failed|failure|exception|denied|fatal|cannot|could not|unauthenticated|unauthorized|forbidden|no such host|timed out)\b|\bERR!|\bFATA\["));
static NOT_ERROR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^Finished: |\b0 (errors?|failures?)\b|Failures: 0\b"));
// The Argo CD CLI or its name, not any word starting argo (a GitOps repo named argo-gitops is the manifests').
static ARGO: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\bargocd\b|\bargo[ -]cd\b"));
static ARGO_STAGE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\bargo"));
static SKIPPED: LazyLock<Regex> = LazyLock::new(|| re(r#"^Stage "[^"]*" skipped"#));
static POST: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)post actions|\bpost\b|cleanup|finally|收尾"));
static MANIFEST_EDIT: LazyLock<Regex> = LazyLock::new(|| re(r"^\+ (sed -i|git (add|commit|push))\b"));

// A status YAML's empty error field (`error-message: ""`) says there was none.
static EMPTY_FIELD: LazyLock<Regex> = LazyLock::new(|| re(r#"^\s*[\w-]+:\s*(?:""|''|null|~)?\s*$"#));

/// A line that says something failed (Jenkins' own `Finished:` line, pipeline steps, echoed commands, a script's own
/// `echo "…"` text and empty YAML fields do not).
fn is_error(line: &str) -> bool {
    !line.starts_with("[Pipeline] ")
        && !line.starts_with("+ ")
        && !line.trim_start().starts_with("echo ")
        && !EMPTY_FIELD.is_match(line)
        && ERROR.is_match(line)
        && !NOT_ERROR.is_match(line)
}

/// The console without the Pod templates the Kubernetes agent prints (`Agent … is provisioned from template …` up
/// to `Running on …`): their YAML holds scripts' text (`echo "Could not check disk"`), not what ran.
pub fn without_agent_specs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_spec = false;
    for line in text.lines() {
        if line.starts_with("Agent ") && line.contains(" is provisioned from template ") {
            in_spec = true;
        } else if in_spec && line.starts_with("Running on ") {
            in_spec = false;
        }
        if !in_spec {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// The step an echoed shell command (`+ …`) starts; `None` for any other command.
fn command_kind(line: &str) -> Option<Kind> {
    if ARGO.is_match(line) && !MANIFEST_EDIT.is_match(line) {
        Some(Kind::Argo)
    } else if MANIFEST_EDIT.is_match(line) {
        Some(Kind::Manifests)
    } else {
        None
    }
}

/// A pipeline stage's step: by its name (post actions, Argo), else by what it ran (manifest edits).
fn stage_kind(name: &str, lines: &[&str]) -> Option<Kind> {
    if POST.is_match(name) {
        Some(Kind::Finish)
    } else if ARGO_STAGE.is_match(name) {
        Some(Kind::Argo)
    } else if lines.iter().any(|l| MANIFEST_EDIT.is_match(l)) {
        Some(Kind::Manifests)
    } else {
        None
    }
}

fn reason(line: &str) -> String {
    let clean = scrub_text(line.trim());
    if clean.chars().count() > REASON_CHARS {
        format!("{}…", clean.chars().take(REASON_CHARS).collect::<String>())
    } else {
        clean
    }
}

/// The console's steps in the order they first ran. A stage none of the three steps knows is listed (by its name, or
/// 其他步骤 outside stages) only when it failed.
/// shortcut: steps are recognized by the lines Penguin's pipelines print (stage names, `+ sed -i` / `git push`,
/// `argocd`); a pipeline printing otherwise yields fewer steps, never a guess. Upgrade with its console if one is seen.
pub fn steps_of(text: &str) -> Vec<Step> {
    // The console cut at stage openings (the part before the first stage, or a console with none, is unnamed).
    let mut parts: Vec<(Option<String>, Vec<&str>)> = vec![(None, Vec::new())];
    for line in text.lines().map(str::trim_end) {
        if let Some(c) = STAGE_OPEN.captures(line) {
            parts.push((Some(c[1].to_owned()), Vec::new()));
        } else if line == "[Pipeline] // stage" {
            parts.push((None, Vec::new()));
        } else {
            parts.last_mut().expect("a part").1.push(line);
        }
    }
    let mut steps: Vec<Step> = Vec::new();
    let mut note = |kind: Option<Kind>, name: &str, error: Option<&str>| match steps.iter_mut().find(|s| s.name == name) {
        Some(s) => {
            if let (true, Some(e)) = (s.ok, error) {
                s.ok = false;
                s.reason = Some(reason(e));
            }
        }
        None => steps.push(Step { kind: kind.map_or(if name == OTHER { "other" } else { "stage" }, Kind::key).to_owned(), name: name.to_owned(), ok: error.is_none(), reason: error.map(reason) }),
    };
    for (name, lines) in &parts {
        // A stage Jenkins skipped did not run: not listed as ok.
        if lines.iter().any(|l| SKIPPED.is_match(l)) {
            continue;
        }
        let known = name.as_deref().and_then(|n| stage_kind(n, lines));
        if let Some(kind) = known {
            note(Some(kind), kind.name(), None);
        }
        let mut current = known;
        for line in lines {
            if known.is_none() && line.starts_with("+ ") {
                current = command_kind(line);
                if let Some(kind) = current {
                    note(Some(kind), kind.name(), None);
                }
            }
            if !is_error(line) {
                continue;
            }
            // An Argo error inside a manifest stage (one script doing both) is the refresh's.
            let kind = if current != Some(Kind::Finish) && ARGO.is_match(line) { Some(Kind::Argo) } else { current };
            let step = match kind {
                Some(k) => k.name(),
                None => name.as_deref().unwrap_or(OTHER),
            };
            note(kind, step, Some(line));
        }
    }
    steps
}

/// Generic manifest file names: the service is the folder they are in.
const GENERIC: &[&str] = &["rollout", "deployment", "deploy", "values", "kustomization", "service", "app", "application", "manifest", "chart"];
const SUFFIXES: &[&str] = &["-rollout", "-deployment", "-deploy", "-values"];

/// The services a build's changed manifest files are for: the file's name without `.yaml` and a kind suffix
/// (`svc-b-rollout.yaml` → svc-b), or its folder for a generic name (`svc-a/rollout.yaml` → svc-a); each once.
pub fn services_of(manifests: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in manifests {
        let mut parts = path.rsplit('/');
        let file = parts.next().unwrap_or_default();
        let stem = file.trim_end_matches(".yaml").trim_end_matches(".yml");
        let lower = stem.to_ascii_lowercase();
        // `values-uat.yaml` is a values file like `values.yaml`.
        let name = if GENERIC.contains(&lower.as_str()) || lower.starts_with("values-") {
            parts.next().unwrap_or(stem)
        } else {
            SUFFIXES.iter().find_map(|s| stem.strip_suffix(s)).unwrap_or(stem)
        };
        if !name.is_empty() && !out.iter().any(|o| o == name) {
            out.push(name.to_owned());
        }
    }
    out
}

/// A child job the build asked Jenkins to run, as its console tells it. Its number and result only when the console
/// prints them; the parent's own result is never the child's (CP UAT 2026-11-29 #15).
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Child {
    pub job: String,
    pub number: Option<u64>,
    pub result: Option<String>,
    pub zh: String,
}

// A line may start with a timestamp (`timestamps {}`: `[2026-11-29T10:35:01.123Z] ` or `10:35:01 `); a failed child's
// line with `ERROR: `.
const LEAD: &str = r"^(?:\[[^\]]*\]\s*|\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+)?";
static CHILD_ASKED: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{LEAD}(?:Scheduling project|Triggering a new build of):? (.+?)(?: #\d+)?\s*$")));
static CHILD_STARTED: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{LEAD}Starting building: (.+?) #(\d+)\s*$")));
static CHILD_DONE: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"{LEAD}(?:ERROR: )?(?:Build )?(.+?) #(\d+) (?:completed: |completed with status |completed\. Result was )([A-Z_]+)")));

/// The child jobs a console names, in the order first named (`A » b` is written `A/b`).
pub fn children_of(text: &str) -> Vec<Child> {
    let mut out: Vec<Child> = Vec::new();
    let job = |name: &str| name.trim().replace(" » ", "/");
    for line in text.lines().map(str::trim_end) {
        if let Some(c) = CHILD_STARTED.captures(line) {
            let (name, n) = (job(&c[1]), c[2].parse().ok());
            match out.iter_mut().find(|ch| ch.job == name && ch.number.is_none()) {
                Some(ch) => ch.number = n,
                None => out.push(Child { job: name, number: n, ..Default::default() }),
            }
        } else if let Some(c) = CHILD_DONE.captures(line) {
            let (name, n) = (job(&c[1]), c[2].parse().ok());
            match out.iter_mut().find(|ch| ch.job == name && (ch.number == n || ch.number.is_none())) {
                Some(ch) => {
                    ch.number = n;
                    ch.result = Some(c[3].to_owned());
                }
                None => out.push(Child { job: name, number: n, result: Some(c[3].to_owned()), ..Default::default() }),
            }
        } else if let Some(c) = CHILD_ASKED.captures(line) {
            out.push(Child { job: job(&c[1]), ..Default::default() });
        }
    }
    for ch in &mut out {
        ch.zh = match (ch.number, ch.result.as_deref()) {
            (Some(n), Some(r)) => format!("子任务 {} #{n}：{r}", ch.job),
            (Some(n), None) => format!("子任务 {} #{n} 已开始，子任务结果未知", ch.job),
            _ => format!("子任务 {}：已请求调度，子任务结果未知", ch.job),
        };
    }
    out
}

/// One image a build wrote into one Rollout's manifest: the image's full name without its tag, the tag, the Rollout
/// (the service its manifest is for) and the manifest's path (which tells `uat/x-rollout.yaml` from `qat/x-rollout.yaml`).
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Target {
    pub repo: String,
    pub tag: String,
    pub rollout: String,
    pub manifest: String,
}

static IMAGE_EDIT: LazyLock<Regex> = LazyLock::new(|| re(r"^\+ sed -i .*image: ?([^\s#:@]+(?::\d+)?/[^\s#:@]+|[^\s#:@]+):([^\s#@]+)#\S*\s+((?:[\w.-]+/)*[\w.-]+\.ya?ml)\b"));

static STATUS_FIELD: LazyLock<Regex> = LazyLock::new(|| re(r"^\s+(filepath|manifest_kind|url|namespace|image):\s*(\S+)\s*$"));
static UPDATED_IMAGE: LazyLock<Regex> = LazyLock::new(|| re(r"^Updated image:\s*(\S+):([^\s:/@]+)\s*$"));

/// One service of the status YAML some pipelines print (`service: <name>: filepath / manifest_kind /
/// target-image-registry url + namespace / image`).
#[derive(Default, Clone)]
struct StatusEntry {
    filepath: String,
    kind: String,
    url: String,
    namespace: String,
    image: String,
}

/// The status YAML's services, each once by manifest (later prints only repeat them). `filepath` loses its `./`.
fn status_entries(text: &str) -> Vec<StatusEntry> {
    let mut out: Vec<StatusEntry> = Vec::new();
    let mut cur = StatusEntry::default();
    let mut flush = |cur: &mut StatusEntry| {
        if !cur.filepath.is_empty() && !out.iter().any(|e| e.filepath == cur.filepath) {
            out.push(cur.clone());
        }
        *cur = StatusEntry::default();
    };
    for line in text.lines().map(str::trim_end) {
        let Some(c) = STATUS_FIELD.captures(line) else {
            // A field-less line ends the entry; a service's own `name:` line starts the next.
            if !line.starts_with("    ") {
                flush(&mut cur);
            }
            continue;
        };
        let value = c[2].trim_matches('"').to_owned();
        match &c[1] {
            "filepath" => {
                if !cur.filepath.is_empty() {
                    flush(&mut cur);
                }
                cur.filepath = value.trim_start_matches("./").to_owned();
            }
            "manifest_kind" => cur.kind = value,
            "url" => cur.url = value,
            "namespace" if !cur.url.is_empty() => cur.namespace = value,
            "image" => cur.image = value,
            _ => {}
        }
    }
    flush(&mut cur);
    out
}

/// The manifest files a status YAML names.
pub fn status_manifests(text: &str) -> Vec<String> {
    status_entries(text).into_iter().map(|e| e.filepath).collect()
}

/// The (image, Rollout) pairs a console wrote, each once: its `sed -i … image: <name>:<tag># <manifest>` lines, or a
/// status YAML's Rollout entries with the `Updated image: <name>:<tag>` of the same image (full name as printed, else
/// the entry's registry and namespace).
pub fn targets_of(text: &str) -> Vec<Target> {
    let mut out: Vec<Target> = Vec::new();
    let mut add = |t: Target| {
        if !out.contains(&t) {
            out.push(t);
        }
    };
    for line in text.lines().map(str::trim_end) {
        let Some(c) = IMAGE_EDIT.captures(line) else { continue };
        let Some(rollout) = services_of(&[c[3].to_owned()]).pop() else { continue };
        add(Target { repo: c[1].to_owned(), tag: c[2].to_owned(), rollout, manifest: c[3].to_owned() });
    }
    let entries: Vec<StatusEntry> = status_entries(text).into_iter().filter(|e| e.kind == "Rollout").collect();
    if entries.is_empty() {
        return out;
    }
    for c in text.lines().filter_map(|l| UPDATED_IMAGE.captures(l.trim_end())) {
        let printed = &c[1];
        let short = printed.rsplit('/').next().unwrap_or(printed);
        for e in entries.iter().filter(|e| e.image == short) {
            let repo = if printed.contains('/') {
                printed.to_owned()
            } else if !e.url.is_empty() && !e.namespace.is_empty() {
                format!("{}/{}/{short}", e.url, e.namespace)
            } else {
                continue;
            };
            let Some(rollout) = services_of(std::slice::from_ref(&e.filepath)).pop() else { continue };
            add(Target { repo, tag: c[2].to_owned(), rollout, manifest: e.filepath.clone() });
        }
    }
    out
}

/// Whether builds wrote over each other: only the same full image name into the same Rollout counts, never an overlap
/// in time or an equal tag alone (CP UAT 2026-11-29 #10: #1637 / #1638 ran 278 s together with the same tag, one
/// public and one private repo and Rollout: no conflict). A build whose console names no pair cannot be judged.
pub fn overlaps(builds: &[(u64, &[Target])]) -> serde_json::Value {
    let mut pairs = Vec::new();
    let unknown: Vec<u64> = builds.iter().filter(|(_, t)| t.is_empty()).map(|(n, _)| *n).collect();
    for (i, (a, ta)) in builds.iter().enumerate() {
        for (b, tb) in &builds[i + 1..] {
            // The same Rollout is the same manifest file (one service in another environment's folder is another).
            let same: Vec<&Target> = ta.iter().filter(|x| tb.iter().any(|y| y.repo == x.repo && y.manifest == x.manifest)).collect();
            if ta.is_empty() || tb.is_empty() {
                continue;
            }
            let zh = if same.is_empty() {
                format!("#{a} 与 #{b} 不会互相覆盖：镜像全名或目标 Rollout 都不相同")
            } else {
                format!("#{a} 与 #{b} 会互相覆盖：{}", same.iter().map(|t| format!("{} → {}", t.repo, t.rollout)).collect::<Vec<_>>().join("、"))
            };
            pairs.push(serde_json::json!({ "builds": [a, b], "overwrite": !same.is_empty(), "same": same, "zh": zh }));
        }
    }
    serde_json::json!({
        "rule_zh": "只按镜像全名（仓库）+ 目标 Rollout 判断，不看时间重叠，也不只看 tag",
        "pairs": pairs,
        "unknown": unknown,
        "unknown_zh": (!unknown.is_empty()).then(|| format!("{} 的控制台没有写出镜像与 Rollout 的对应，无法判断", unknown.iter().map(|n| format!("#{n}")).collect::<Vec<_>>().join("、"))),
    })
}

#[cfg(test)]
mod tests {
    use super::super::origin::deploy_of;
    use super::*;

    fn step(name: &str, reason: Option<&str>) -> Step {
        let kind = match name {
            "服务清单更新" => "manifests",
            "Argo 刷新" => "argo_refresh",
            "构建收尾" => "finish",
            "其他步骤" => "other",
            _ => "stage",
        };
        Step { kind: kind.into(), name: name.into(), ok: reason.is_none(), reason: reason.map(str::to_owned) }
    }

    #[test]
    fn an_unstable_build_says_which_step_failed_and_why() {
        let d = deploy_of(include_str!("testdata/console-unstable.txt"));
        assert_eq!(d.steps, vec![
            step("服务清单更新", None),
            // `session: token` is prose (a plain lowercase word), not a session id: kept as written.
            step("Argo 刷新", Some("time=\"2026-11-28T07:42:11Z\" level=fatal msg=\"rpc error: code = Unauthenticated desc = invalid session: token has invalid claims: token is expired\"")),
            step("构建收尾", Some("curl: (6) Could not resolve host: jenkins.example.invalid")),
        ]);
        assert_eq!(d.services, ["svc-alpha", "svc-beta", "svc-gamma", "svc-delta"]);
    }

    #[test]
    fn the_next_build_shows_it_covered_one_service_and_every_step_went_fine() {
        let d = deploy_of(include_str!("testdata/console-one-service.txt"));
        assert_eq!(d.steps, vec![step("服务清单更新", None), step("Argo 刷新", None), step("构建收尾", None)]);
        assert_eq!(d.services, ["svc-alpha"]);
    }

    #[test]
    fn without_stages_the_shell_commands_say_which_step_a_line_is_in() {
        let text = "Started by user dev\n+ git clone https://git.example.invalid/argo-gitops.git\n+ sed -i s#a#b# deploy/svc-one-deployment.yml\n+ git push origin HEAD:uat\nerror: failed to push some refs to 'https://git.example.invalid/argo-gitops.git'\n+ argocd app get svc-one --refresh\nFATA[0000] rpc error: code = Unauthenticated\n+ make report\nerror: report token=abc123secret refused\nFinished: UNSTABLE\n";
        let steps = steps_of(text);
        // A push to a repo named argo-gitops failed: the manifests' step, not Argo's; the clone is neither.
        assert_eq!(steps[0], step("服务清单更新", Some("error: failed to push some refs to 'https://git.example.invalid/argo-gitops.git'")));
        assert_eq!(steps[1], step("Argo 刷新", Some("FATA[0000] rpc error: code = Unauthenticated")));
        assert_eq!((steps[2].name.as_str(), steps[2].kind.as_str()), ("其他步骤", "other"));
        assert!(!steps[2].ok && !steps[2].reason.as_deref().unwrap().contains("abc123secret"), "{steps:?}");
        let files = ["deploy/svc-one-deployment.yml", "k8s/svc-two/values.yaml", "svc-three.yaml", "charts/svc-four/values-uat.yaml", "charts/svc-five/Chart.yaml"].map(str::to_owned);
        assert_eq!(services_of(&files), ["svc-one", "svc-two", "svc-three", "svc-four", "svc-five"]);
        // A stage Jenkins skipped is not reported as ok.
        let skipped = "[Pipeline] { (Argo Refresh)\nStage \"Argo Refresh\" skipped due to when conditional\n[Pipeline] // stage\n";
        assert!(steps_of(skipped).is_empty());
        // Nothing the steps know, and no errors: nothing said.
        assert!(steps_of("Started\nhello\nFinished: SUCCESS\n").is_empty());
    }

    #[test]
    fn a_child_job_with_no_number_or_result_is_only_requested() {
        let text = "Scheduling project: FPMS_NT » FPMS_NT_UAT_DEPLOY\n[Pipeline] echo\nScheduling project: FPMS_NT » other\nStarting building: FPMS_NT » other #12\nScheduling project: FPMS_NT » third\nStarting building: FPMS_NT » third #7\nBuild FPMS_NT » third #7 completed: FAILURE\nFinished: SUCCESS\n";
        let kids = children_of(text);
        assert_eq!(kids.iter().map(|c| c.zh.as_str()).collect::<Vec<_>>(), [
            "子任务 FPMS_NT/FPMS_NT_UAT_DEPLOY：已请求调度，子任务结果未知",
            "子任务 FPMS_NT/other #12 已开始，子任务结果未知",
            "子任务 FPMS_NT/third #7：FAILURE",
        ]);
        assert!(kids.iter().all(|c| c.result.as_deref() != Some("SUCCESS")), "the parent's SUCCESS is never a child's");
        assert!(children_of(include_str!("testdata/console-unstable.txt")).is_empty());
        // A failed child reported with `ERROR: `, and lines with timestamps, are the same child.
        let failed = "[2026-11-29T10:35:01.123Z] Starting building: FPMS_NT » fourth #9\nERROR: FPMS_NT » fourth #9 completed with status FAILURE (propagate: false to ignore)\n";
        assert_eq!(children_of(failed).iter().map(|c| c.zh.as_str()).collect::<Vec<_>>(), ["子任务 FPMS_NT/fourth #9：FAILURE"]);
    }

    /// CP UAT 2026-11-29: SUCCESS #1637 read as failed on `error-message: ""` and on an `echo` inside the Pod
    /// template its agent printed, with no manifests or targets: its pipeline prints a status YAML (`filepath:`,
    /// `manifest_kind:`) and `Updated image:` instead of `sed -i` lines.
    #[test]
    fn a_status_yaml_console_gives_its_rollout_and_no_false_failures() {
        let d = deploy_of(include_str!("testdata/console-status-yaml.txt"));
        assert!(d.steps.iter().all(|s| s.ok), "{:?}", d.steps);
        assert_eq!(d.manifests, ["fpms-uat/manifests/fpms-nt/player-public-rollout-test/player-public-rollout.yaml"]);
        assert_eq!(d.services, ["player-public"]);
        let full = "registry.example.invalid/uat/fpms-nt-player-public-distroless";
        assert_eq!(d.targets, [Target { repo: full.into(), tag: "v2.0.63__master__20261113-1519-29".into(), rollout: "player-public".into(), manifest: d.manifests[0].clone() }]);
        assert!(d.images.contains(&format!("{full}:v2.0.63__master__20261113-1519-29")), "{:?}", d.images);
        // `Updated image:` naming the full image, and no Skopeo line, gives the same pair.
        let text = include_str!("testdata/console-status-yaml.txt").lines().filter(|l| !l.starts_with("Skopeo")).collect::<Vec<_>>().join("\n");
        let text = text.replace("Updated image: fpms-nt", &format!("Updated image: {}", full.trim_end_matches("fpms-nt-player-public-distroless").to_owned() + "fpms-nt"));
        assert_eq!(deploy_of(&text).targets, d.targets);
        // A manifest that is not a Rollout is listed, but makes no (image, Rollout) pair.
        let job = include_str!("testdata/console-status-yaml.txt").replace("manifest_kind: Rollout", "manifest_kind: CronJob");
        assert!(deploy_of(&job).targets.is_empty());
    }

    #[test]
    fn builds_overwrite_each_other_only_with_the_same_image_and_rollout() {
        let public = "+ sed -i s#image: .*#image: registry.example.invalid/public/promotion:uat-1# manifests/uat/promotion-public-rollout.yaml\n";
        let private = "+ sed -i s#image: .*#image: registry.example.invalid/private/promotion:uat-1# manifests/uat/promotion-private-rollout.yaml\n";
        let (a, b) = (targets_of(public), targets_of(private));
        assert_eq!(a, [Target { repo: "registry.example.invalid/public/promotion".into(), tag: "uat-1".into(), rollout: "promotion-public".into(), manifest: "manifests/uat/promotion-public-rollout.yaml".into() }]);
        let other = targets_of(&public.replace("uat-1", "uat-2"));
        let out = overlaps(&[(1637, &a), (1638, &b), (1639, &other), (1640, &[])]);
        let pairs = out["pairs"].as_array().unwrap();
        // Same tag, other repo and Rollout: no conflict. Same repo and Rollout, other tag: they overwrite.
        assert_eq!((pairs[0]["builds"].clone(), pairs[0]["overwrite"].clone()), (serde_json::json!([1637, 1638]), serde_json::json!(false)));
        assert_eq!((pairs[1]["builds"].clone(), pairs[1]["overwrite"].clone()), (serde_json::json!([1637, 1639]), serde_json::json!(true)));
        assert_eq!(pairs.len(), 3, "a build with no pair is not judged: {out}");
        assert_eq!(out["unknown"], serde_json::json!([1640]));
        // The same service and image in another environment's folder is another Rollout.
        let qat = targets_of(&public.replace("manifests/uat/", "manifests/qat/"));
        assert_eq!(overlaps(&[(1, &a), (2, &qat)])["pairs"][0]["overwrite"], serde_json::json!(false));
        assert_eq!(targets_of(include_str!("testdata/console-deploy.txt"))[0].rollout, "auth");
    }
}
