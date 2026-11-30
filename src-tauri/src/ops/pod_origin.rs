//! A Pod's 「来源」: which Jenkins build made each of its images, from which app commit, and what the deploy before it
//! was. Penguin's pipelines tag an image `<branch>__<YYYYMMDD-HHMM-SS>[_<suffix>]` with the time the build started
//! (Jenkins' clock, UTC+8 unless Settings says otherwise), so the build is the one that started just before that time
//! AND whose console built this very image; its block of the console names the app repo and commit. No build number is
//! in the tag: a build Jenkins discarded is "none", never a guess. One answer for the Pod popup and `jenkins_image_origin`.
//! Links are plain GitHub web pages (owner 2026-11-29: no GitHub module, no token).
use std::sync::LazyLock;

use chrono::{Datelike, NaiveDate, Timelike};
use regex::Regex;
use serde_json::{json, Value};

use super::jenkins::origin::{build_url, built_by, job_builds, job_names, listing, Listed, Listing, LISTED_PER_JOB};
use super::jenkins::Target;
use crate::ai_bridge::BridgeError;


/// Jenkins' clock when Settings says nothing: UTC+8 (seen on the shared Jenkins, 2026-11-28).
pub const DEFAULT_OFFSET_MINUTES: i32 = 8 * 60;
/// A build is looked for among those that started this long before the tag's time (the tag is set ~30 s after start).
const BEFORE_MS: i64 = 10 * 60_000;
const AFTER_MS: i64 = 60_000;
/// Consoles read at most per image to find its build, and to find the deploy before it.
const CANDIDATES: usize = 10;
const EARLIER: usize = 8;

/// Jobs read for their builds at most, how many at once, and for how long together (the rest count as `unread`).
const JOBS_READ: usize = 24;
const JOBS_AT_ONCE: usize = 6;
const JOBS_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);

/// The builds of only the jobs that can have built these images: named after one of them (`payment-gateway-deploy`),
/// or in a folder named after the Pod's environment (`demo/QAT/demo-qat-update`, which builds many services). The job
/// names are one small read; a Jenkins where neither picks a job is read whole, as before.
async fn narrowed(t: &Target, repos: &[String], env: &str) -> Result<Listing, BridgeError> {
    use futures::StreamExt;
    let names = job_names(t).await?;
    let repos: Vec<String> = repos.iter().map(|r| r.to_ascii_lowercase()).collect();
    // Any part of the path: a multibranch job is `payment-gateway/master`. 0 = a part is the repo, 1 = starts with it,
    // 2 = contains it: the closest first (a short repo name such as `api` is in many job names).
    let closeness = |job: &str| {
        job.split('/').map(str::to_ascii_lowercase).filter_map(|part| repos.iter().filter_map(|r| if part == *r { Some(0) } else if part.starts_with(r.as_str()) { Some(1) } else if part.contains(r.as_str()) { Some(2) } else { None }).min()).min()
    };
    // In a folder named after env, or env a word of the job's own name (`FPMS_NT/FPMS_NT_UAT_BRANCH_UPDATE`, CP UAT
    // 2026-11-29: it built fpms-nt-rust and was never read).
    let words = |s: &str| s.split(['_', '-', '/', ' ']).map(str::to_ascii_lowercase).filter(|w| !w.is_empty()).collect::<Vec<_>>();
    let in_env = |job: &str| {
        let mut parts = job.rsplit('/');
        let name = parts.next().unwrap_or(job);
        parts.any(|f| f.eq_ignore_ascii_case(env)) || words(name).iter().any(|w| w.eq_ignore_ascii_case(env))
    };
    // Of those, the ones sharing more words with the images (fpms, nt) first: JOBS_READ cuts the rest.
    let image_words: Vec<String> = repos.iter().flat_map(|r| words(r)).collect();
    let shared = |job: &str| words(job).iter().filter(|w| image_words.contains(w)).count();
    let mut named: Vec<(u8, &String)> = names.jobs.iter().filter_map(|j| closeness(j).map(|c| (c, j))).collect();
    named.sort_by_key(|(c, _)| *c);
    let mut jobs: Vec<String> = named.into_iter().map(|(_, j)| j.clone()).collect();
    let mut env_jobs: Vec<&String> = names.jobs.iter().filter(|j| closeness(j).is_none() && in_env(j)).collect();
    env_jobs.sort_by_key(|j| std::cmp::Reverse(shared(j)));
    jobs.extend(env_jobs.into_iter().cloned());
    if jobs.is_empty() {
        return listing(t).await;
    }
    let unread = jobs.len().saturating_sub(JOBS_READ);
    let total = jobs.len() - unread;
    jobs.truncate(JOBS_READ);
    let mut reads = futures::stream::iter(jobs).map(|job| async move { job_builds(t, &job).await }).buffer_unordered(JOBS_AT_ONCE);
    let deadline = tokio::time::Instant::now() + JOBS_BUDGET;
    let (mut builds, mut done) = (Vec::new(), 0);
    while let Ok(Some(read)) = tokio::time::timeout_at(deadline, reads.next()).await {
        // A job that cannot be read is one fewer to look in (counted as unread), not a failure of the whole answer.
        if let Ok(read) = read {
            done += 1;
            builds.extend(read);
        }
    }
    Ok(Listing { builds, folders: names.folders, jobs: names.jobs, unread: unread + total - done })
}

pub struct Tag {
    pub repo: String,
    pub branch: String,
    pub tag: String,
    /// Epoch ms the tag names.
    pub built_ms: i64,
}

static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.+)(?:__|--)(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})-(\d{2})(?:_.+)?$").expect("tag pattern"));

/// `registry/ns/repo:<branch>__<YYYYMMDD-HHMM-SS>[_suffix][@digest]` (lanes: `<branch>--<time>`), the time read at `offset_minutes` from UTC.
pub fn parse_tag(image: &str, offset_minutes: i32) -> Option<Tag> {
    let image = image.split('@').next()?;
    let last = image.rsplit('/').next()?;
    let (repo, tag) = last.split_once(':')?;
    let c = TAG.captures(tag)?;
    let n = |i: usize| c[i].parse::<u32>().ok();
    let local = NaiveDate::from_ymd_opt(c[2].parse().ok()?, n(3)?, n(4)?)?.and_hms_opt(n(5)?, n(6)?, n(7)?)?;
    let built_ms = local.and_utc().timestamp_millis() - i64::from(offset_minutes) * 60_000;
    Some(Tag { repo: repo.to_owned(), branch: c[1].to_owned(), tag: tag.to_owned(), built_ms })
}

/// `YYYY-MM-DD HH:MM:SS` at UTC+8 (Penguin shows MYT).
pub(crate) fn myt(ms: i64) -> String {
    let Some(t) = chrono::DateTime::from_timestamp_millis(ms + 8 * 3_600_000) else { return String::new() };
    let t = t.naive_utc();
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", t.year(), t.month(), t.day(), t.hour(), t.minute(), t.second())
}

fn clock(ms: i64) -> String {
    myt(ms).get(11..16).unwrap_or_default().to_owned()
}

/// `org/name` of a GitHub repo address (`https://github.com/org/name[.git]`); None for anything else.
fn github_repo(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("https://github.com/")?.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = rest.split('/');
    let (org, name) = (parts.next()?, parts.next()?);
    let word = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (parts.next().is_none() && word(org) && word(name)).then(|| format!("{org}/{name}"))
}

fn is_sha(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// The commit, the change since `previous` (deleted files show there) and the code at that commit, as GitHub pages.
pub fn web_links(repo_url: &str, commit: &str, previous: Option<&str>) -> Option<Value> {
    let repo = github_repo(repo_url)?;
    if !is_sha(commit) {
        return None;
    }
    let base = format!("https://github.com/{repo}");
    let compare = previous.filter(|p| is_sha(p) && *p != commit).map(|p| format!("{base}/compare/{p}...{commit}"));
    Some(json!({ "commit": format!("{base}/commit/{commit}"), "compare": compare, "tree": format!("{base}/tree/{commit}") }))
}

pub struct Ask<'a> {
    /// The environment the Pod runs in, and the site's other environments: a sibling folder named after one of them with
    /// no folder for this one is a folder this account cannot see.
    pub env: &'a str,
    pub other_envs: &'a [String],
    pub offset_minutes: i32,
}

fn same_image(built: &str, repo: &str, tag: &str) -> bool {
    built.rsplit('/').next() == Some(&format!("{repo}:{tag}"))
}

fn repo_of(built: &str) -> Option<&str> {
    built.rsplit('/').next()?.split(':').next()
}

/// The folder an account cannot see: no folder anywhere is named after `env`, while one beside it is named after another
/// environment of the site (`demo/QAT` seen, no `PROD` folder at all: `demo/PROD`). A `PROD` folder seen anywhere (another
/// site's too) and the build is "none", never "hidden".
fn hidden_folder(folders: &[String], env: &str, others: &[String]) -> Option<String> {
    let last = |f: &str| f.rsplit('/').next().unwrap_or(f).to_owned();
    if folders.iter().any(|f| last(f).eq_ignore_ascii_case(env)) {
        return None;
    }
    let sibling = folders.iter().find(|f| others.iter().any(|o| !o.eq_ignore_ascii_case(env) && last(f).eq_ignore_ascii_case(o)))?;
    Some(match sibling.rsplit_once('/') {
        Some((at, _)) => format!("{at}/{env}"),
        None => env.to_owned(),
    })
}

/// What the search found: the build, or how many builds started in the window and how many of them were read.
enum Found {
    Build(Listed, Option<String>, Option<String>),
    None { in_window: usize, read: usize },
}

async fn find(t: &Target, list: &Listing, tag: &Tag) -> Found {
    let mut near: Vec<&Listed> = list.builds.iter().filter(|b| b.timestamp >= tag.built_ms - BEFORE_MS && b.timestamp <= tag.built_ms + AFTER_MS).collect();
    // The tag is set ~30 s after its build starts: builds that started before it first, nearest first.
    near.sort_by_key(|b| (b.timestamp > tag.built_ms, (tag.built_ms - b.timestamp).abs()));
    let in_window = near.len();
    let mut read = 0;
    for b in near.into_iter().take(CANDIDATES) {
        read += 1;
        // A console that cannot be read is one candidate fewer, not a failure of the whole answer.
        let Ok(built) = built_by(t, &b.job, b.number, !b.building).await else { continue };
        if let Some(one) = built.into_iter().find(|i| same_image(&i.image, &tag.repo, &tag.tag)) {
            return Found::Build(b.clone(), one.repo, one.commit);
        }
    }
    Found::None { in_window, read }
}

/// The newest earlier finished build of the same job that built this service too.
async fn earlier(t: &Target, list: &Listing, this: &Listed, repo: &str) -> Option<(Listed, Option<String>)> {
    // A deploy is a build that succeeded: a failed one may never have shipped its image.
    let mut before: Vec<&Listed> = list.builds.iter().filter(|b| b.job == this.job && b.number < this.number && !b.building && b.result.as_deref() == Some("SUCCESS")).collect();
    before.sort_by_key(|b| std::cmp::Reverse(b.number));
    for b in before.into_iter().take(EARLIER) {
        let Ok(built) = built_by(t, &b.job, b.number, true).await else { continue };
        if let Some(one) = built.into_iter().find(|i| repo_of(&i.image) == Some(repo)) {
            return Some((b.clone(), one.commit));
        }
    }
    None
}

fn short(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

async fn one(t: &Target, list: &Listing, ask: &Ask<'_>, image: &str, tag: Tag) -> Result<Value, BridgeError> {
    let named = format!("{}:{}", tag.repo, tag.tag);
    let built = myt(tag.built_ms);
    let mut out = json!({ "image": image, "name": named, "branch": tag.branch, "builtAt": tag.built_ms, "state": "none",
        "build": null, "code": null, "previous": null, "links": null, "searched": null, "deniedFolder": null });
    let found = find(t, list, &tag).await;
    if let Found::Build(b, repo, commit) = &found {
        let prev = earlier(t, list, b, &tag.repo).await;
        let url = build_url(t, &b.job, b.number)?;
        let result = b.result.clone().unwrap_or_else(|| "BUILDING".into());
        out["state"] = json!("matched");
        out["build"] = json!({ "job": b.job, "number": b.number, "url": url, "result": result, "startedAt": b.timestamp, "durationMs": b.duration_ms });
        if let (Some(repo), Some(commit)) = (&repo, &commit) {
            out["code"] = json!({ "repo": github_repo(repo).unwrap_or_else(|| repo.clone()), "repoUrl": repo, "commit": commit });
        }
        if let Some((p, pc)) = &prev {
            out["previous"] = json!({ "job": p.job, "number": p.number, "url": build_url(t, &p.job, p.number)?, "commit": pc, "startedAt": p.timestamp });
        }
        out["links"] = match (&repo, &commit) {
            (Some(r), Some(c)) => web_links(r, c, prev.as_ref().and_then(|(_, pc)| pc.as_deref())).unwrap_or(Value::Null),
            _ => Value::Null,
        };
        let code_zh = match (&repo, &commit) {
            (Some(r), Some(c)) => format!("代码 {} @ {}", github_repo(r).unwrap_or_else(|| r.clone()), short(c)),
            _ => "构建日志里没有写代码仓库和提交".into(),
        };
        let code_en = match (&repo, &commit) {
            (Some(r), Some(c)) => format!("code {} @ {}", github_repo(r).unwrap_or_else(|| r.clone()), short(c)),
            _ => "the build log names no app repo or commit".into(),
        };
        let prev_zh = prev.as_ref().map(|(p, pc)| format!("；上一次部署 #{}{}", p.number, pc.as_deref().map(|c| format!(" @ {}", short(c))).unwrap_or_default())).unwrap_or_default();
        let prev_en = prev.as_ref().map(|(p, pc)| format!("; previous deploy #{}{}", p.number, pc.as_deref().map(|c| format!(" @ {}", short(c))).unwrap_or_default())).unwrap_or_default();
        let links = if out["links"].is_null() { "" } else { "；链接：这次提交 / 和上次比 / 那时的代码（GitHub 网页）" };
        let links_en = if out["links"].is_null() { "" } else { "; links: the commit / changes since the previous deploy / the code then (GitHub pages)" };
        out["zh"] = json!(format!("来源（{named}）对上了：Jenkins {} #{}（{result}，{} MYT 开始）；分支 {}，打包于 {built} MYT；{code_zh}{prev_zh}{links}", b.job, b.number, myt(b.timestamp).get(11..).unwrap_or_default(), tag.branch));
        out["en"] = json!(format!("Origin of {named}: Jenkins {} #{} ({result}, started {} MYT); branch {}, built {built} MYT; {code_en}{prev_en}{links_en}", b.job, b.number, myt(b.timestamp).get(11..).unwrap_or_default(), tag.branch));
        return Ok(out);
    }
    if let Some(folder) = hidden_folder(&list.folders, ask.env, ask.other_envs) {
        out["state"] = json!("denied");
        out["deniedFolder"] = json!(folder);
        out["zh"] = json!(format!("看不到这个 Pod 的构建：你的 Jenkins 账号看不到「{folder}」文件夹。这是 Jenkins 的权限，不是 Penguin 出错；请 Jenkins 管理员给这个文件夹的读取权限。镜像名里写的：分支 {}，打包于 {built} MYT。", tag.branch));
        out["en"] = json!(format!("This Pod's build cannot be seen: the Jenkins account cannot see the folder {folder} (a Jenkins permission, not a Penguin error; a Jenkins admin can grant Read). From the image name: branch {}, built {built} MYT.", tag.branch));
        return Ok(out);
    }
    let (from, to) = (tag.built_ms - BEFORE_MS, tag.built_ms + AFTER_MS);
    let Found::None { in_window, read } = found else { unreachable!("a build found returned above") };
    // Every build listed started after the tag, and some job listed as many as Jenkins gives: the build may be older than
    // the newest LISTED_PER_JOB (a job with fewer has discarded what is older itself).
    let oldest = list.builds.iter().map(|b| b.timestamp).min();
    let mut per_job: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    for b in &list.builds {
        *per_job.entry(b.job.as_str()).or_default() += 1;
    }
    let full = per_job.values().any(|n| *n >= LISTED_PER_JOB);
    let older = in_window == 0 && full && oldest.is_some_and(|o| o > tag.built_ms);
    out["searched"] = json!({ "from": from, "to": to, "inWindow": in_window, "read": read, "olderThanListed": older, "jobsUnread": list.unread });
    let (unread_zh, unread_en) = if list.unread > 0 {
        (format!("；另有 {} 个 Jenkins 任务没来得及查", list.unread), format!("; {} more Jenkins jobs were not read in time", list.unread))
    } else {
        (String::new(), String::new())
    };
    if list.builds.is_empty() && list.unread > 0 {
        out["zh"] = json!(format!("没查成：{} 个 Jenkins 任务都没来得及读（太慢或读不了），不知道 {named} 是哪个构建打包的。分支 {}，打包于 {built} MYT。", list.unread, tag.branch));
        out["en"] = json!(format!("Not looked up: none of the {} Jenkins jobs could be read in time, so which build made {named} is not known. Branch {}, built {built} MYT.", list.unread, tag.branch));
        return Ok(out);
    }
    if older {
        let o = myt(oldest.unwrap_or_default());
        out["zh"] = json!(format!("没在最近 {LISTED_PER_JOB} 个构建里找到 {named}：查的 Jenkins 任务每个只列最近 {LISTED_PER_JOB} 个构建，最早的是 {o} MYT 开始的，这个镜像 {built} MYT 打包，更早{unread_zh}。分支 {}。", tag.branch));
        out["en"] = json!(format!("Not in the newest {LISTED_PER_JOB} builds: each Jenkins job lists only its newest {LISTED_PER_JOB}, the oldest started {o} MYT, and {named} was built earlier, {built} MYT{unread_en}. Branch {}.", tag.branch));
        return Ok(out);
    }
    let (part_zh, part_en) = if read < in_window {
        (format!("（这段时间有 {in_window} 个构建，查了离得最近的 {read} 个）"), format!(" (of {in_window} builds in that window, the {read} nearest were read)"))
    } else {
        ("（可能 Jenkins 已经把旧构建清掉了）".to_owned(), " (Jenkins may have discarded it)".to_owned())
    };
    out["zh"] = json!(format!("找不到对应的构建：Jenkins 里 {}–{} MYT 开始的构建都没有打包 {named}{part_zh}{unread_zh}。镜像名里写的：分支 {}，打包于 {built} MYT。", clock(from), clock(to), tag.branch));
    out["en"] = json!(format!("No matching build: no Jenkins build started {}–{} MYT built {named}{part_en}{unread_en}. From the image name: branch {}, built {built} MYT.", clock(from), clock(to), tag.branch));
    Ok(out)
}

/// The 「来源」 of each image (in order), read only: one read of Jenkins' job tree, then the consoles of the few builds
/// that started just before each image's time. An image whose tag does not follow the pipeline's grammar is
/// `unknown_tag` (nothing asked of Jenkins for it).
pub async fn origins(t: &Target, ask: &Ask<'_>, images: &[String]) -> Result<Vec<Value>, BridgeError> {
    let tags: Vec<Option<Tag>> = images.iter().map(|i| parse_tag(i, ask.offset_minutes)).collect();
    let repos: Vec<String> = tags.iter().flatten().map(|t| t.repo.clone()).collect();
    let list = if repos.is_empty() { None } else { Some(narrowed(t, &repos, ask.env).await?) };
    let mut out = Vec::with_capacity(images.len());
    for (image, tag) in images.iter().zip(tags) {
        match (tag, &list) {
            (Some(tag), Some(list)) => out.push(one(t, list, ask, image, tag).await?),
            _ => out.push(json!({ "image": image, "state": "unknown_tag",
                "zh": format!("镜像名 {image} 里看不出分支和打包时间（不是「分支__年月日-时分-秒」的写法），Penguin 不去猜。"),
                "en": format!("The image name {image} does not say its branch and build time (not <branch>__<YYYYMMDD-HHMM-SS>); Penguin does not guess.") })),
        }
    }
    Ok(out)
}

/// `jenkins_image_origin` (the Pod popup calls it too): the site's other environments and Jenkins' clock from Settings.
pub async fn run(places: &dyn super::Places, site: &str, env: &str, images: &[String]) -> Result<Value, BridgeError> {
    if images.is_empty() || images.len() > 8 {
        return Err(BridgeError::invalid("images: 1 to 8 container images"));
    }
    if images.iter().any(|i| i.trim().is_empty() || i.len() > 512 || i.chars().any(char::is_control)) {
        return Err(BridgeError::invalid("an image is empty, longer than 512 characters or has a control character"));
    }
    let conn = places.db().ok();
    let others: Vec<String> = conn
        .as_ref()
        .map(crate::sites::list_sites)
        .unwrap_or_default()
        .into_iter()
        .filter(|s| s.key.eq_ignore_ascii_case(site))
        .flat_map(|s| s.environments.into_iter().map(|e| e.env))
        .filter(|e| !e.eq_ignore_ascii_case(env))
        .collect();
    let offset = conn.as_ref().map_or(DEFAULT_OFFSET_MINUTES, crate::sites::jenkins_tag_offset);
    let ask = Ask { env, other_envs: &others, offset_minutes: offset };
    Ok(json!({ "origins": origins(&places.jenkins()?, &ask, images).await?, "utcOffsetMinutes": offset }))
}
