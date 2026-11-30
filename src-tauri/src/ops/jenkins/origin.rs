//! What a build deployed, read from its console: the images it built, the manifest files it changed, the GitOps
//! commit it pushed (and branch), and the app commit it built from. The build list has only its inputs (CP UAT
//! 2026-11-29: #1641 showed the input version, its console the real tag and the GitOps commit eec65eb).
//! Shortcut: read by the lines Penguin's pipelines print (docker / BuildKit, `git commit`, `git push`, the
//! `project_git_url` / `git SHA` lines); a pipeline printing otherwise yields less, never a guess.
use std::sync::LazyLock;

use crate::ai_bridge::BridgeError;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Deploy {
    pub images: Vec<String>,
    pub manifests: Vec<String>,
    pub gitops_repo: Option<String>,
    pub gitops_branch: Option<String>,
    pub gitops_commit: Option<String>,
    pub app_repo: Option<String>,
    pub app_commit: Option<String>,
    /// 服务清单更新 / Argo 刷新 / 构建收尾 (and any other failed stage), each ok or failed with why (`stages`).
    #[serde(default)]
    pub steps: Vec<super::stages::Step>,
    /// The services whose manifests the build changed.
    #[serde(default)]
    pub services: Vec<String>,
    /// Child jobs it asked Jenkins to run, with a number and result only as the console prints them (`stages`).
    #[serde(default)]
    pub children: Vec<super::stages::Child>,
    /// The (full image name, Rollout) pairs it wrote: what decides whether two builds overwrite each other.
    #[serde(default)]
    pub targets: Vec<super::stages::Target>,
    /// 总耗时 / 排队耗时 / 阶段耗时 from Jenkins (`super::timing`); filled by `jenkins_builds`, not from the console.
    #[serde(default)]
    pub timing: Option<super::Timing>,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("console pattern")
}

static IMAGE: LazyLock<Regex> = LazyLock::new(|| re(r"(?:Building Docker image:|naming to|Successfully tagged|pushing manifest for)\s+([^\s@]+:[^\s@]+)"));
static MANIFEST: LazyLock<Regex> = LazyLock::new(|| re(r"(?:^|\s)((?:[\w.-]+/)*[\w.-]+\.ya?ml)\b"));
static PUSH_TO: LazyLock<Regex> = LazyLock::new(|| re(r"^To\s+(\S+)$"));
static PUSHED: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*\+?[0-9a-f]{7,40}\.\.\.?([0-9a-f]{7,40})\s+\S+\s+->\s+(\S+)"));
static APP_REPO: LazyLock<Regex> = LazyLock::new(|| re(r"project_git_url:\s*(\S+)"));
static APP_SHA: LazyLock<Regex> = LazyLock::new(|| re(r"git SHA:\s*([0-9a-f]{7,40})\b"));

pub fn deploy_of(text: &str) -> Deploy {
    let text = &super::stages::without_agent_specs(text);
    let mut d = Deploy::default();
    let mut to: Option<String> = None;
    for line in text.lines().map(str::trim_end) {
        if let Some(c) = IMAGE.captures(line) {
            d.images.push(c[1].to_owned());
        }
        // The files a `git add` / `sed -i` on the manifests named.
        if line.contains("git add") || line.contains("sed -i") || line.trim_start().starts_with("modified:") {
            for c in MANIFEST.captures_iter(line) {
                if !d.manifests.contains(&c[1].to_owned()) {
                    d.manifests.push(c[1].to_owned());
                }
            }
        }
        if let Some(c) = PUSH_TO.captures(line.trim()) {
            to = Some(c[1].to_owned());
        } else if let Some(c) = PUSHED.captures(line) {
            d.gitops_commit = Some(c[1].to_owned());
            d.gitops_branch = Some(c[2].to_owned());
            d.gitops_repo = to.clone();
        }
        if d.app_repo.is_none() {
            d.app_repo = APP_REPO.captures(line).map(|c| c[1].to_owned());
        }
        if d.app_commit.is_none() {
            d.app_commit = APP_SHA.captures(line).map(|c| c[1].to_owned());
        }
    }
    for path in super::stages::status_manifests(text) {
        if !d.manifests.contains(&path) {
            d.manifests.push(path);
        }
    }
    d.targets = super::stages::targets_of(text);
    d.images.extend(d.targets.iter().map(|t| format!("{}:{}", t.repo, t.tag)));
    // One image named several ways (`repo:tag`, `registry/ns/repo:tag`): the fullest name once.
    let all = d.images.clone();
    d.images = Vec::new();
    for name in &all {
        let fuller = all.iter().any(|o| o != name && o.ends_with(&format!("/{name}")));
        if !fuller && !d.images.contains(name) {
            d.images.push(name.clone());
        }
    }
    d.steps = super::stages::steps_of(text);
    d.services = super::stages::services_of(&d.manifests);
    d.children = super::stages::children_of(text);
    d
}

/// Whether Argo CD synced the GitOps commit: only a history entry with that revision says deployed. `history`: the
/// revisions Argo CD keeps (its last few syncs only), all of which are checked and counted.
pub fn deployed(d: &Deploy, history: &[String]) -> Value {
    let Some(commit) = d.gitops_commit.as_deref() else {
        return json!({ "state": "no_push_found", "zh": "控制台里没有找到推送清单的记录", "en": "no manifest push found in the console" });
    };
    let same = |rev: &str| rev.len() >= 7 && (rev.starts_with(commit) || commit.starts_with(rev));
    if history.iter().any(|r| same(r)) {
        json!({ "state": "deployed", "zh": format!("已部署（Argo 同步记录里有 {commit}）"), "en": format!("deployed (Argo CD's sync history has {commit})"), "history_checked": history.len() })
    } else {
        json!({
            "state": "pushed_not_synced",
            "zh": format!("清单已推送，未找到对应的 Argo 同步记录（查了最近 {} 条）", history.len()),
            "en": format!("manifest pushed; no matching Argo CD sync found (checked the last {} entries)", history.len()),
            "history_checked": history.len(),
        })
    }
}

/// Console bytes read for one build at most (pages of 4 MB).
const MAX_CONSOLE: u64 = 16 * 1024 * 1024;

/// A build's console read whole (at most `MAX_CONSOLE`); `true` when more was left.
async fn console_text(t: &super::Target, job: &str, build: u64) -> Result<(String, bool), BridgeError> {
    let (mut text, mut next) = (String::new(), 0u64);
    loop {
        let chunk = super::console(t, job, build, next, 4 * 1024 * 1024).await?;
        text.push_str(&chunk.text);
        next = chunk.next;
        if !chunk.more_log || next >= MAX_CONSOLE {
            return Ok((text, chunk.more_log));
        }
    }
}

/// A build's console read whole (at most `MAX_CONSOLE`; `cut` says more was left) and what it deployed.
pub async fn read_deploy(t: &super::Target, job: &str, build: u64) -> Result<(Deploy, bool), BridgeError> {
    let (text, cut) = console_text(t, job, build).await?;
    Ok((deploy_of(&text), cut))
}

// --- a Pod's image back to its build (`crate::ops::pod_origin`) ---------------------------------------------

/// One image a build's console built, with the app repo and commit printed in its own block: the `project_git_url` and
/// `git SHA` lines since the image before it (Penguin's pipelines print them per service, before its docker build). A
/// block without them has none, never the block before's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Built {
    pub image: String,
    pub repo: Option<String>,
    pub commit: Option<String>,
}

pub fn images_built(text: &str) -> Vec<Built> {
    let (mut repo, mut commit): (Option<String>, Option<String>) = (None, None);
    let mut out: Vec<Built> = Vec::new();
    for line in text.lines().map(str::trim_end) {
        if let Some(c) = APP_REPO.captures(line) {
            repo = Some(c[1].to_owned());
        }
        if let Some(c) = APP_SHA.captures(line) {
            commit = Some(c[1].to_owned());
        }
        let Some(c) = IMAGE.captures(line) else { continue };
        let name = c[1].to_owned();
        // One image named several ways (`repo:tag`, `registry/ns/repo:tag`): one entry, under the fullest name.
        match out.iter_mut().find(|b| b.image == name || name.ends_with(&format!("/{}", b.image)) || b.image.ends_with(&format!("/{name}"))) {
            Some(b) => {
                if name.len() > b.image.len() {
                    b.image = name;
                }
            }
            None => out.push(Built { image: name, repo: repo.take(), commit: commit.take() }),
        }
    }
    out
}

/// What a build built: read once per build (a finished build's console never changes), at most 256 kept.
pub async fn built_by(t: &super::Target, job: &str, build: u64, finished: bool) -> Result<Vec<Built>, BridgeError> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    static SEEN: OnceLock<Mutex<HashMap<String, Vec<Built>>>> = OnceLock::new();
    let seen = SEEN.get_or_init(Default::default);
    let key = format!("{}\u{0}{job}\u{0}{build}", t.key());
    if let Some(hit) = seen.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(hit.clone());
    }
    let (text, _) = console_text(t, job, build).await?;
    let built = images_built(&text);
    if finished {
        let mut map = seen.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= 256 {
            map.clear();
        }
        map.insert(key, built.clone());
    }
    Ok(built)
}

/// One build in the instance-wide list.
#[derive(Debug, Clone)]
pub struct Listed {
    pub job: String,
    pub number: u64,
    pub timestamp: i64,
    pub duration_ms: i64,
    pub building: bool,
    pub result: Option<String>,
}

/// Every job's newest builds (start time and number only), every job and every folder, as the account sees them.
#[derive(Clone, Default)]
pub struct Listing {
    pub builds: Vec<Listed>,
    pub folders: Vec<String>,
    /// Every job (full path), builds read or not.
    pub jobs: Vec<String>,
    /// Jobs that would have been read for their builds but were not (`pod_origin`'s cap or time ran out).
    pub unread: usize,
}

/// Builds listed per job: Jenkins' own `builds` holds 100 at most; an older build is "none", said as such.
pub const LISTED_PER_JOB: u32 = 100;
const LISTING_DEPTH: u32 = 4;

fn builds_tree() -> String {
    format!("builds[number,timestamp,duration,building,result]{{0,{LISTED_PER_JOB}}}")
}

/// The job tree `LISTING_DEPTH` levels deep, with each job's newest builds or names only.
fn listing_tree(builds: bool) -> String {
    let b = if builds { format!(",{}", builds_tree()) } else { String::new() };
    let mut tree = format!("name,_class{b}");
    for _ in 1..LISTING_DEPTH {
        tree = format!("name,_class{b},jobs[{tree}]");
    }
    format!("jobs[{tree}]")
}

fn listed(job: &str, builds: Option<&Value>, out: &mut Vec<Listed>) {
    for b in builds.and_then(Value::as_array).into_iter().flatten() {
        out.push(Listed {
            job: job.to_owned(),
            number: b.get("number").and_then(Value::as_u64).unwrap_or(0),
            timestamp: b.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
            duration_ms: b.get("duration").and_then(Value::as_i64).unwrap_or(0),
            building: b.get("building").and_then(Value::as_bool).unwrap_or(false),
            result: b.get("result").and_then(Value::as_str).map(str::to_owned),
        });
    }
}

fn walk(jobs: &Value, prefix: &str, out: &mut Listing) {
    for job in jobs.as_array().into_iter().flatten() {
        let Some(name) = job.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()) else { continue };
        let full = if prefix.is_empty() { name.to_owned() } else { format!("{prefix}/{name}") };
        if let Some(children) = job.get("jobs") {
            out.folders.push(full.clone());
            walk(children, &full, out);
        } else {
            out.jobs.push(full.clone());
        }
        listed(&full, job.get("builds"), &mut out.builds);
    }
}

type Kept<T> = std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, T)>>>;

/// What was read under `key` within `ttl`, else `read` (kept when it succeeds).
async fn kept<T: Clone>(map: &'static Kept<T>, key: String, ttl: std::time::Duration, read: impl std::future::Future<Output = Result<T, BridgeError>>) -> Result<T, BridgeError> {
    let map = map.get_or_init(Default::default);
    if let Some((at, hit)) = map.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        if at.elapsed() < ttl {
            return Ok(hit.clone());
        }
    }
    let value = read.await?;
    let mut m = map.lock().unwrap_or_else(|e| e.into_inner());
    m.retain(|_, (at, _)| at.elapsed() < ttl);
    m.insert(key, (std::time::Instant::now(), value.clone()));
    Ok(value)
}

async fn read_tree(t: &super::Target, builds: bool) -> Result<Listing, BridgeError> {
    let answer = super::get_json(t, super::at(t, &[], &["api", "json"]), &listing_tree(builds)).await?;
    let mut out = Listing::default();
    walk(answer.get("jobs").unwrap_or(&Value::Null), "", &mut out);
    Ok(out)
}

/// One read of the whole job tree with each job's newest builds, kept a minute: the fallback when no job can be picked
/// by name or folder. shortcut: a Jenkins of ~1,000+ jobs nears the 16 MB answer cap here and says TOO_LARGE.
pub async fn listing(t: &super::Target) -> Result<Listing, BridgeError> {
    static KEPT: Kept<Listing> = Kept::new();
    kept(&KEPT, t.key(), std::time::Duration::from_secs(60), read_tree(t, true)).await
}

/// Every job and folder by name only (no builds: small even for thousands of jobs), kept 5 minutes.
pub async fn job_names(t: &super::Target) -> Result<Listing, BridgeError> {
    static KEPT: Kept<Listing> = Kept::new();
    kept(&KEPT, t.key(), std::time::Duration::from_secs(300), read_tree(t, false)).await
}

/// One job's newest `LISTED_PER_JOB` builds, kept a minute.
pub async fn job_builds(t: &super::Target, job: &str) -> Result<Vec<Listed>, BridgeError> {
    static KEPT: Kept<Vec<Listed>> = Kept::new();
    let url = super::at(t, &super::job_segments(job)?, &["api", "json"]);
    kept(&KEPT, format!("{}\u{0}{job}", t.key()), std::time::Duration::from_secs(60), async {
        let answer = super::get_json(t, url, &builds_tree()).await?;
        let mut out = Vec::new();
        listed(job, answer.get("builds"), &mut out);
        Ok(out)
    })
    .await
}

/// A build's page in Jenkins (`…/job/a/job/b/406/`).
pub fn build_url(t: &super::Target, job: &str, build: u64) -> Result<String, BridgeError> {
    Ok(super::at(t, &super::job_segments(job)?, &[&build.to_string(), ""]).to_string())
}
