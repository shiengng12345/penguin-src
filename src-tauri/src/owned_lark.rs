//! Fixture-only Lark transport. Markdown is streamed over stdin; no shell
//! parses it. A child owns a new POSIX session/process group. Keep its leader
//! unreaped until group cleanup so its group ID cannot be reused for a signal.

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Operation {
    Fetch,
    Update,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct Output {
    pub(crate) code: Option<i32>,
    pub(crate) signal: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

pub(crate) async fn run(
    operation: Operation,
    url: String,
    markdown: Option<String>,
) -> Result<Output, String> {
    #[cfg(all(
        unix,
        any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
    ))]
    {
        let context = super::owned_child::application_child_context(None)?
            .ok_or("owned Lark execution requires an owned fixture")?;
        let (args, input) = arguments(operation, url, markdown)?;
        let mut command = super::owned_child::child_command("lark-cli")?;
        // Validation above and immediately before launch must both succeed.
        command.current_dir(context.home);
        command.args(args);
        run_command(command, input, std::time::Duration::from_secs(30)).await
    }
    #[cfg(not(all(
        unix,
        any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
    )))]
    {
        let _ = (operation, url, markdown);
        Err("owned Lark execution is unavailable in this build".into())
    }
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
fn arguments(
    operation: Operation,
    url: String,
    markdown: Option<String>,
) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    if url.len() > 8192 || url.chars().any(char::is_control) {
        return Err("invalid Lark document URL".into());
    }
    let parsed = reqwest::Url::parse(&url).map_err(|_| "invalid Lark document URL")?;
    let host = parsed.host_str().ok_or("invalid Lark document URL")?;
    if parsed.scheme() != "https"
        || !(host.ends_with(".feishu.cn") || host.ends_with(".larksuite.com"))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some_and(|port| port != 443)
    {
        return Err("invalid Lark document URL".into());
    }
    let (action, tail, input) = match operation {
        Operation::Fetch => {
            if markdown.is_some() {
                return Err("Lark fetch does not accept Markdown".into());
            }
            (
                "+fetch",
                vec!["--doc-format", "markdown", "--format", "pretty"],
                None,
            )
        }
        Operation::Update => (
            "+update",
            vec![
                "--command",
                "overwrite",
                "--doc-format",
                "markdown",
                "--content",
                "-",
            ],
            Some(
                markdown
                    .ok_or("Lark update requires Markdown")?
                    .into_bytes(),
            ),
        ),
    };
    let mut args = vec!["docs".into(), action.into(), "--doc".into(), url];
    args.extend(tail.into_iter().map(String::from));
    Ok((args, input))
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
struct ProcessGroup {
    child: tokio::process::Child,
    pid: libc::pid_t,
    armed: bool,
    group_terminated: bool,
}

#[cfg(all(
    target_os = "macos",
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
fn group_contains_only_exited_members(pid: libc::pid_t) -> bool {
    // Public SDK: PROC_PGRP_ONLY=2, PROC_PIDTBSDINFO, SZOMB=5.
    // Refuse truncated inventories or unreadable/member-changed identities.
    // The unreaped leader still reserves its group ID throughout this check.
    let needed = unsafe { libc::proc_listpids(2, pid as u32, std::ptr::null_mut(), 0) };
    if needed <= 0 {
        return false;
    }
    let capacity = (needed as usize / std::mem::size_of::<libc::pid_t>() + 32).min(16384);
    let mut pids = vec![0 as libc::pid_t; capacity];
    let size = (pids.len() * std::mem::size_of::<libc::pid_t>()) as i32;
    let bytes = unsafe { libc::proc_listpids(2, pid as u32, pids.as_mut_ptr().cast(), size) };
    if bytes <= 0 || bytes >= size || bytes as usize % std::mem::size_of::<libc::pid_t>() != 0 {
        return false;
    }
    pids.truncate(bytes as usize / std::mem::size_of::<libc::pid_t>());
    pids.contains(&pid)
        && pids.into_iter().all(|member| {
            // The caller already proved this held leader exited via WNOWAIT.
            // macOS no longer exposes its BSD info after exit. Do not extend
            // that exception to any other member whose status is unknown.
            if member == pid {
                return true;
            }
            let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of_val(&info) as i32;
            let bytes = unsafe {
                libc::proc_pidinfo(
                    member,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    (&mut info as *mut libc::proc_bsdinfo).cast(),
                    size,
                )
            };
            bytes == size
                && info.pbi_pid == member as u32
                && info.pbi_pgid == pid as u32
                && info.pbi_status == 5
        })
}

#[cfg(all(
    unix,
    not(target_os = "macos"),
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
fn group_contains_only_exited_members(_: libc::pid_t) -> bool {
    false
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
impl ProcessGroup {
    fn kill_group(&mut self) -> Result<(), String> {
        if !self.armed || self.group_terminated {
            return Ok(());
        }
        if unsafe { libc::kill(-self.pid, libc::SIGKILL) } != 0 {
            let error = std::io::Error::last_os_error();
            let macos_zombie_only = error.raw_os_error() == Some(libc::EPERM)
                && self.leader_exited()?
                && group_contains_only_exited_members(self.pid);
            if error.raw_os_error() != Some(libc::ESRCH) && !macos_zombie_only {
                return Err(format!("owned Lark group cleanup failed: {error}"));
            }
        }
        self.group_terminated = true;
        Ok(())
    }

    fn leader_exited(&self) -> Result<bool, String> {
        // siginfo_t contains raw pointers on macOS; never retain it across an
        // await. WNOWAIT observes status without giving up identity ownership.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                self.pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result != 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EINTR) {
                return Ok(false);
            }
            return Err(format!("owned Lark exit observation failed: {error}"));
        }
        Ok((unsafe { info.si_pid() }) == self.pid)
    }

    async fn observe_exit(&mut self) -> Result<(), String> {
        loop {
            if self.leader_exited()? {
                // Descendants can still hold stdout/stderr after the leader
                // exits. Kill the group before awaiting pipe EOF or reaping.
                return self.kill_group();
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        // Also runs when the IPC future is cancelled. The held leader has not
        // been reaped, and tokio's kill_on_drop handles its eventual reaping.
        let _ = self.kill_group();
    }
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
async fn read_output(reader: impl tokio::io::AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    // Explicit fixture transport limit; never silently truncate a document.
    const LIMIT: usize = 16 * 1024 * 1024;
    let mut output = Vec::new();
    reader
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut output)
        .await
        .map_err(|error| format!("owned Lark output failed: {error}"))?;
    if output.len() > LIMIT {
        return Err("owned Lark output exceeds 16 MiB".into());
    }
    Ok(output)
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
fn spawn_group(mut command: std::process::Command) -> Result<ProcessGroup, String> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = tokio::process::Command::from(command)
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("owned Lark launch failed: {error}"))?;
    let pid = child.id().ok_or("owned Lark child has no identity")? as libc::pid_t;
    Ok(ProcessGroup {
        child,
        pid,
        armed: true,
        group_terminated: false,
    })
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
async fn finish_process(
    process: &mut ProcessGroup,
    cleanup: Result<(), String>,
) -> Result<std::process::ExitStatus, String> {
    let mut cleanup_error = cleanup.err();
    // Never return early with a live or unreaped leader. A failed group signal
    // remains an error; terminate only the still-owned leader as a fallback.
    // Disarm before waiting so Drop cannot signal a group ID after reaping.
    process.armed = false;
    if let Some(error) = &mut cleanup_error {
        if let Err(kill_error) = process.child.start_kill() {
            error.push_str(&format!("; owned Lark leader kill failed: {kill_error}"));
        }
    }
    let waited =
        match tokio::time::timeout(std::time::Duration::from_secs(3), process.child.wait()).await {
            Ok(result) => result.map_err(|error| format!("owned Lark wait failed: {error}")),
            Err(_) => Err("owned Lark leader cleanup timed out".into()),
        };
    match (cleanup_error, waited) {
        (Some(error), Ok(_)) => Err(error),
        (Some(error), Err(wait_error)) => Err(format!("{error}; {wait_error}")),
        (None, result) => result,
    }
}

#[cfg(all(
    unix,
    any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
))]
async fn run_command(
    command: std::process::Command,
    input: Option<Vec<u8>>,
    deadline: std::time::Duration,
) -> Result<Output, String> {
    use std::os::unix::process::ExitStatusExt;
    use tokio::io::AsyncWriteExt;
    let mut process = spawn_group(command)?;
    let mut stdin = process
        .child
        .stdin
        .take()
        .ok_or("owned Lark stdin absent")?;
    let stdout = process
        .child
        .stdout
        .take()
        .ok_or("owned Lark stdout absent")?;
    let stderr = process
        .child
        .stderr
        .take()
        .ok_or("owned Lark stderr absent")?;
    let result = tokio::time::timeout(deadline, async {
        tokio::try_join!(
            read_output(stdout),
            read_output(stderr),
            async {
                let result = match input {
                    Some(input) => stdin.write_all(&input).await,
                    None => Ok(()),
                };
                drop(stdin); // EOF is required by --content -.
                Ok::<_, String>(result)
            },
            process.observe_exit(),
        )
    })
    .await;
    let cleanup = process.kill_group();
    let status = finish_process(&mut process, cleanup).await?;
    let (stdout, stderr, input, ()) = match result {
        Ok(joined) => joined?,
        Err(_) => return Err("lark-cli timeout".into()),
    };
    let mut stderr = String::from_utf8(stderr).map_err(|_| "owned Lark stderr is not UTF-8")?;
    if let Err(error) = input {
        let message = format!("owned Lark stdin failed: {error}");
        if status.success() {
            return Err(message);
        }
        // Preserve the CLI's auth/permission error and the transport error.
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr.push_str(&message);
    }
    Ok(Output {
        code: status.code(),
        signal: status.signal(),
        stdout: String::from_utf8(stdout).map_err(|_| "owned Lark stdout is not UTF-8")?,
        stderr,
    })
}

#[cfg(all(test, unix))]
#[path = "owned_lark_tests.rs"]
mod tests;
