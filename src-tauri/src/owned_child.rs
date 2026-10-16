//! Environment policy for fixture children. The parent environment is never
//! changed; production children keep their original inheritance behavior.
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::process::Command;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OwnedChildContext {
    pub(super) home: String,
    pub(super) env: BTreeMap<String, String>,
}

pub(crate) fn application_child_context(
    cwd: Option<String>,
) -> Result<Option<OwnedChildContext>, String> {
    let _ = &cwd;
    if !super::uses_owned_home() {
        return Ok(None);
    }
    #[cfg(all(
        unix,
        any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
    ))]
    {
        use super::owned_io::OwnedHomeIo;
        let io = OwnedHomeIo::from_environment()?;
        let home = super::owned_home_from_environment()?;
        let exact = |path: std::path::PathBuf| {
            path.into_os_string()
                .into_string()
                .map_err(|_| "owned child path must be UTF-8".to_string())
        };
        let home = exact(home)?;
        if let Some(cwd) = cwd {
            let base = ["grpc-web", "grpc", "sdk"]
                .into_iter()
                .map(|protocol| format!(".penguin/{protocol}"))
                .find(|base| cwd == format!("{home}/{base}"))
                .ok_or("owned npm cwd must be one of this fixture's package directories")?;
            if !io.directory_exists(&base)? {
                return Err("owned npm cwd is absent".into());
            }
            io.read(&format!("{base}/.npmrc"))?;
            io.ensure_dir(&format!("{base}/.npm-cache"))?;
            io.validate_tree(&format!("{base}/.npm-cache"))?;
        }
        let mut env = BTreeMap::new();
        env.insert("PENGUIN_KNOWLEDGE_OWNED_MODE".into(), "1".into());
        let roots = io.repository_roots()?.iter().map(|path| exact(path.clone())).collect::<Result<Vec<_>, _>>()?.join("\n");
        env.insert("PENGUIN_KNOWLEDGE_ALLOWED_ROOTS".into(), roots.clone());
        env.insert("PENGUIN_MCP_WORKSPACE_ROOTS".into(), roots);
        env.insert(
            "PENGUIN_KNOWLEDGE_OWNED_CONTEXT".into(),
            io.node_storage_context()?,
        );
        for (key, value) in [
            ("HOME", home.as_str()),
            ("ZDOTDIR", home.as_str()),
            (
                "PATH",
                "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            ),
            ("LANG", "en_US.UTF-8"),
            ("LC_ALL", "en_US.UTF-8"),
            ("TERM", "dumb"),
            ("TZ", "UTC"),
        ] {
            env.insert(key.into(), value.into());
        }
        for (keys, directory) in [
            (&["TMPDIR", "TMP", "TEMP"][..], ".penguin/child/tmp"),
            (&["XDG_CONFIG_HOME"][..], ".penguin/child/config"),
            (&["XDG_CACHE_HOME"][..], ".penguin/child/cache"),
            (&["XDG_DATA_HOME"][..], ".penguin/child/data"),
            (&["NPM_CONFIG_CACHE"][..], ".penguin/child/npm-cache"),
            (&["NPM_CONFIG_PREFIX"][..], ".penguin/child/npm-prefix"),
            (&["PENGUIN_RUNTIME_ROOT"][..], ".penguin/runtimes"),
        ] {
            let path = exact(io.ensure_dir(directory)?)?;
            for key in keys {
                env.insert((*key).into(), path.clone());
            }
        }
        // Read validation rejects aliases/special files before npm can open
        // these paths. Preserve the app's own registry configuration.
        io.read(".npmrc")?;
        if io.read(".penguin/child/global.npmrc")?.is_none() {
            io.atomic_write(".penguin/child/global.npmrc", b"")?;
        }
        env.insert("NPM_CONFIG_USERCONFIG".into(), exact(io.path(".npmrc")?)?);
        env.insert(
            "NPM_CONFIG_GLOBALCONFIG".into(),
            exact(io.path(".penguin/child/global.npmrc")?)?,
        );
        env.insert(
            "NODE_REPL_HISTORY".into(),
            exact(io.path(".penguin/child/node-repl-history")?)?,
        );
        Ok(Some(OwnedChildContext { home, env }))
    }
    #[cfg(not(all(
        unix,
        any(feature = "phase-e-native-harness", feature = "owned-fixture-db", test)
    )))]
    Err("owned child execution requires Unix no-follow validation".into())
}

pub(crate) fn child_command(program: impl AsRef<OsStr>) -> Result<Command, String> {
    let mut command = Command::new(program);
    if let Some(context) = application_child_context(None)? {
        command
            .env_clear()
            .envs(context.env)
            .current_dir(context.home);
    }
    Ok(command)
}
