//! Runs one agent CLI in its own process group, from an empty working directory, reading its JSON lines into
//! `Event`s; stops it on the owner's 停止, the time limit or the tool-call limit.
//!
//! Stop: the MCP children an agent starts open process groups of their own (Phase 1 probe), so a signal to the
//! agent's group misses them. While the run lasts the runner keeps the process tree it has seen; on stop it sends
//! SIGTERM to the group and to every process of the tree, SIGKILL after the grace period, then checks that none is
//! left. A process that outlived the tree's root (re-parented to launchd) is still in the tree it saw.
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio_util::sync::CancellationToken;

use super::events::{self, Event};
use super::Agent;

pub const GRACE: Duration = Duration::from_secs(5);
const MAX_LINE: usize = 8 * 1024 * 1024;
const STDERR_TAIL: usize = 64 * 1024;

pub struct Spawn {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub dir: PathBuf,
    pub env: Vec<(String, String)>,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_time: Duration,
    pub max_tool_calls: u32,
    pub grace: Duration,
}

#[derive(Clone, Debug, PartialEq)]
pub enum End {
    /// The CLI exited by itself.
    Exited(Option<i32>),
    Stopped,
    TimedOut,
    TooManyCalls,
    /// The agent used a tool outside Penguin's read-only list (a CLI built-in, another server): stopped at once.
    Violation(String),
    SpawnFailed(String),
}



#[derive(Debug)]
pub struct Outcome {
    pub end: End,
    pub tool_calls: u32,
    pub stderr_tail: String,
    /// Processes of the run's tree still alive after the stop (should always be empty).
    pub left: Vec<i32>,
}

// --- the process tree ------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Proc {
    pid: i32,
    ppid: i32,
    zombie: bool,
    /// When it started (`ps` lstart): with the pid, who it is. A pid the system handed to another process since
    /// differs here, and is never signalled.
    start: String,
}

/// The processes of the run's tree seen so far: pid -> start.
type Seen = BTreeMap<i32, String>;

// shortcut: one `ps` per snapshot (a few ms) instead of libproc calls; fine at one snapshot a second, upgrade if runs need finer tracking.
fn processes() -> Vec<Proc> {
    let Ok(out) = std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,stat=,lstart="]).env("LC_ALL", "C").stdin(Stdio::null()).output() else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            let pid = f.next()?.parse().ok()?;
            let ppid = f.next()?.parse().ok()?;
            let zombie = f.next()?.starts_with('Z');
            Some(Proc { pid, ppid, zombie, start: f.collect::<Vec<_>>().join(" ") })
        })
        .collect()
}

/// Adds the live processes below the tree already seen (rooted at `root` while it is not reaped) to `seen`.
fn snapshot(root: Option<i32>, seen: &mut Seen) {
    let all = processes();
    let mut known: BTreeSet<i32> = all.iter().filter(|p| seen.get(&p.pid) == Some(&p.start)).map(|p| p.pid).collect();
    if let Some(root) = root {
        known.insert(root);
        if let Some(p) = all.iter().find(|p| p.pid == root) {
            seen.entry(root).or_insert_with(|| p.start.clone());
        }
    }
    loop {
        let before = known.len();
        for p in &all {
            if !p.zombie && known.contains(&p.ppid) && !known.contains(&p.pid) {
                known.insert(p.pid);
                seen.insert(p.pid, p.start.clone());
            }
        }
        if known.len() == before {
            return;
        }
    }
}

/// Of `seen`, the processes still alive as themselves (same pid, same start).
fn alive(seen: &Seen) -> BTreeSet<i32> {
    processes().into_iter().filter(|p| !p.zombie && seen.get(&p.pid) == Some(&p.start)).map(|p| p.pid).collect()
}

/// `group`: the CLI's own group, only while its leader is not reaped (its id cannot be reused until then).
fn signal(group: Option<i32>, pids: &BTreeSet<i32>, sig: i32) {
    // SAFETY: plain kill(2) calls; a pid that is gone answers ESRCH.
    unsafe {
        if let Some(group) = group {
            libc::kill(-group, sig);
        }
        for pid in pids {
            libc::kill(*pid, sig);
            // An MCP child leads its own group: its own children go with it (it is alive as itself, so is its group id).
            libc::kill(-*pid, sig);
        }
    }
}

async fn stop_tree(child: &mut tokio::process::Child, root: i32, seen: &mut Seen, grace: Duration) -> Vec<i32> {
    let mut reaped = matches!(child.try_wait(), Ok(Some(_)));
    snapshot((!reaped).then_some(root), seen);
    signal((!reaped).then_some(root), &alive(seen), libc::SIGTERM);
    let until = Instant::now() + grace;
    loop {
        reaped = reaped || matches!(child.try_wait(), Ok(Some(_)));
        if alive(seen).is_empty() || Instant::now() >= until {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let left = alive(seen);
    if !left.is_empty() {
        reaped = reaped || matches!(child.try_wait(), Ok(Some(_)));
        signal((!reaped).then_some(root), &left, libc::SIGKILL);
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    for _ in 0..20 {
        if alive(seen).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    alive(seen).into_iter().collect()
}

/// A tool the run may call: Penguin's read-only list, and penguin-mcp's own health and sign-in checks. Anything else
/// (a CLI built-in such as `Bash`, another MCP server, Codex's web search) stops the run.
pub fn allowed_step(tool: &str) -> bool {
    super::readonly::allows(tool) || matches!(tool, "mcp_health" | "penguin_login_status")
}

// --- the run ----------------------------------------------------------------------------------

async fn read_line<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R, buf: &mut Vec<u8>) -> std::io::Result<Option<String>> {
    buf.clear();
    let n = (&mut *reader).take(MAX_LINE as u64).read_until(b'\n', buf).await?;
    if n == 0 {
        return Ok(None);
    }
    if buf.last() != Some(&b'\n') && n == MAX_LINE {
        // The rest of an over-long line is skipped up to its end, a buffer at a time (never held whole).
        loop {
            let chunk = reader.fill_buf().await?;
            if chunk.is_empty() {
                break;
            }
            match chunk.iter().position(|b| *b == b'\n') {
                Some(at) => {
                    reader.consume(at + 1);
                    break;
                }
                None => {
                    let len = chunk.len();
                    reader.consume(len);
                }
            }
        }
    }
    Ok(Some(String::from_utf8_lossy(buf).trim_end().to_owned()))
}

pub async fn run(spawn: Spawn, agent: Agent, limits: Limits, cancel: CancellationToken, mut on_event: impl FnMut(Event) + Send) -> Outcome {
    let mut cmd = tokio::process::Command::new(&spawn.program);
    cmd.args(&spawn.args)
        .current_dir(&spawn.dir)
        .envs(spawn.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return Outcome { end: End::SpawnFailed(e.to_string()), tool_calls: 0, stderr_tail: String::new(), left: Vec::new() },
    };
    let root = child.id().map(|p| p as i32).unwrap_or(0);
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let stderr_task = tokio::spawn(async move {
        let mut tail: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        while let Ok(n) = stderr.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&chunk[..n]);
            if tail.len() > STDERR_TAIL {
                tail.drain(..tail.len() - STDERR_TAIL);
            }
        }
        String::from_utf8_lossy(&tail).into_owned()
    });
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();
    let mut seen = Seen::new();
    snapshot(Some(root), &mut seen);
    let deadline = tokio::time::Instant::now() + limits.max_time;
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    let mut tool_calls = 0u32;
    let mut handle = |line: &str, tool_calls: &mut u32| -> Option<End> {
        let mut end = None;
        for event in events::parse_line(agent, line) {
            if let Event::Step { tool, .. } = &event {
                *tool_calls += 1;
                if !allowed_step(tool) {
                    end = end.or(Some(End::Violation(tool.clone())));
                } else if *tool_calls > limits.max_tool_calls {
                    end = end.or(Some(End::TooManyCalls));
                }
            }
            on_event(event);
        }
        end
    };
    let end = loop {
        tokio::select! {
            _ = cancel.cancelled() => break Some(End::Stopped),
            _ = tokio::time::sleep_until(deadline) => break Some(End::TimedOut),
            _ = ticker.tick() => snapshot(Some(root), &mut seen),
            // The CLI exited while something it started may still hold its output open: what is left is read for a
            // moment, then the tree is stopped.
            status = child.wait() => {
                let code = status.ok().and_then(|s| s.code());
                let drain = async {
                    while let Ok(Some(line)) = read_line(&mut reader, &mut buf).await {
                        if let Some(end) = handle(&line, &mut tool_calls) {
                            return Some(end);
                        }
                    }
                    None
                };
                match tokio::time::timeout(Duration::from_secs(2), drain).await {
                    Ok(Some(end)) => break Some(end),
                    _ => break Some(End::Exited(code)),
                }
            }
            line = read_line(&mut reader, &mut buf) => match line {
                Ok(Some(line)) => {
                    if let Some(end) = handle(&line, &mut tool_calls) {
                        break Some(end);
                    }
                }
                _ => break None,
            },
        }
    };
    let (end, left) = match end {
        Some(end) => (end, stop_tree(&mut child, root, &mut seen, limits.grace).await),
        None => {
            // Output ended: the CLI is exiting. Its leftovers (if any) are stopped like a run's.
            let code = match tokio::time::timeout(limits.grace, child.wait()).await {
                Ok(Ok(status)) => status.code(),
                _ => None,
            };
            (End::Exited(code), stop_tree(&mut child, root, &mut seen, limits.grace).await)
        }
    };
    let stderr_tail = match tokio::time::timeout(Duration::from_secs(2), stderr_task).await {
        Ok(Ok(tail)) => tail,
        _ => String::new(),
    };
    Outcome { end, tool_calls, stderr_tail, left }
}
