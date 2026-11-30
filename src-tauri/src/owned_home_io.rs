//! Directory-handle operations for an owned fixture home. No operation falls
//! back to a path-based read/write after validation fails.
use super::owned_unix;

static FULL_STARTUP_IDENTITY: std::sync::OnceLock<(String, String)> = std::sync::OnceLock::new();

use std::ffi::{CStr, CString};
use std::fs::{File, Metadata};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

#[cfg(test)]
#[path = "owned_home_io_tests.rs"]
mod tests;

pub(crate) struct OwnedHomeIo {
    root_path: PathBuf,
    home_path: PathBuf,
    root: File,
    home: File,
}

struct DirectoryChain {
    // Each handle is opened relative to its predecessor. Keep the complete
    // chain alive and recheck its named bindings around each operation.
    handles: Vec<File>,
    names: Vec<String>,
}

#[cfg(test)]
type EnumerationHook = Box<dyn FnMut(&str)>;

#[cfg(test)]
thread_local! {
    static RUNTIME_ENUMERATION_HOOK: std::cell::RefCell<Option<EnumerationHook>> = std::cell::RefCell::new(None);
}

#[cfg(test)]
pub(crate) fn with_runtime_enumeration_hook<T>(hook: impl FnMut(&str) + 'static, operation: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { RUNTIME_ENUMERATION_HOOK.with(|slot| *slot.borrow_mut() = None); } }
    RUNTIME_ENUMERATION_HOOK.with(|slot| { assert!(slot.borrow().is_none()); *slot.borrow_mut() = Some(Box::new(hook)); });
    let _reset = Reset;
    operation()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LegacyMigration {
    SourceAbsent,
    DestinationExists,
    Migrated,
}

// Hold every opened descendant through the commit, so validation cannot lose
// a previously checked binding while traversing a different subtree.
struct MigrationEntry {
    file: File,
    before: Metadata,
    binding: Option<(usize, String)>,
    children: Option<Vec<String>>,
}

struct MigrationTree(Vec<MigrationEntry>);

// The migration directory root is level 0. Allow directories through level 64,
// including their regular files; reject a deeper directory before recursion.
const MAX_MIGRATION_DIRECTORY_DEPTH: usize = 64;

impl MigrationTree {
    fn open(file: File) -> Result<Self, String> {
        let mut tree = Self(Vec::new());
        tree.collect(file, None, 0)?;
        Ok(tree)
    }

    fn collect(
        &mut self,
        file: File,
        binding: Option<(usize, String)>,
        directory_depth: usize,
    ) -> Result<(), String> {
        let before = file.metadata().map_err(|error| error.to_string())?;
        let children = if before.is_dir() {
            owned_unix::check_directory(&file, false)?;
            Some(names(&file)?)
        } else {
            owned_unix::check_regular_configuration(&before)?;
            None
        };
        let index = self.0.len();
        self.0.push(MigrationEntry {
            file,
            before,
            binding,
            children: children.clone(),
        });
        for value in children.into_iter().flatten() {
            let parent = &self.0[index].file;
            let child = owned_unix::open_relative(parent, &value, false)?
                .ok_or("owned migration descendant disappeared")?;
            check_named(parent, &value, &child)?;
            let child_depth = if child
                .metadata()
                .map_err(|error| error.to_string())?
                .is_dir()
            {
                if directory_depth == MAX_MIGRATION_DIRECTORY_DEPTH {
                    return Err("owned migration directory depth exceeds maximum 64".into());
                }
                directory_depth + 1
            } else {
                directory_depth
            };
            self.collect(child, Some((index, value)), child_depth)?;
        }
        Ok(())
    }

    fn check(&self, home: &File, named: &str, renamed: bool) -> Result<(), String> {
        check_named(home, named, &self.0[0].file)?;
        for (index, entry) in self.0.iter().enumerate() {
            let after = entry.file.metadata().map_err(|error| error.to_string())?;
            if let Some(children) = &entry.children {
                owned_unix::check_directory(&entry.file, false)?;
                if names(&entry.file)? != *children {
                    return Err("owned migration directory entries changed".into());
                }
            } else {
                owned_unix::check_regular_configuration(&after)?;
            }
            // Renaming the root changes its ctime. All other metadata and all
            // descendant metadata must still match the retained preimage.
            let unchanged = if index == 0 && renamed {
                same_identity(&entry.before, &after)
                    && entry.before.len() == after.len()
                    && entry.before.mode() == after.mode()
                    && entry.before.uid() == after.uid()
                    && entry.before.gid() == after.gid()
                    && entry.before.nlink() == after.nlink()
                    && entry.before.mtime() == after.mtime()
                    && entry.before.mtime_nsec() == after.mtime_nsec()
            } else {
                owned_unix::same_file(&entry.before, &after)
            };
            if !unchanged {
                return Err("owned migration descendant metadata changed".into());
            }
            if let Some((parent, name)) = &entry.binding {
                check_named(&self.0[*parent].file, name, &entry.file)?;
            }
        }
        check_named(home, named, &self.0[0].file)
    }
}

fn exclusive_legacy_rename(home: &File) -> Result<(), String> {
    // A trailing slash requires the kernel source to remain a directory,
    // including on Unix implementations without a rename no-follow flag.
    let source = name(".pengvi/")?;
    let target = name(".penguin")?;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let result = unsafe {
        // RENAME_NOFOLLOW_ANY is in the macOS 14 SDK's sys/stdio.h, but
        // libc does not expose it. Unsupported filesystem flags fail closed.
        const RENAME_NOFOLLOW_ANY: libc::c_uint = 0x00000010;
        libc::renameatx_np(
            home.as_raw_fd(),
            source.as_ptr(),
            home.as_raw_fd(),
            target.as_ptr(),
            libc::RENAME_EXCL | RENAME_NOFOLLOW_ANY,
        )
    };
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            home.as_raw_fd(),
            source.as_ptr(),
            home.as_raw_fd(),
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        let _ = (home, source, target);
        return Err("owned legacy migration requires a supported kernel exclusive rename".into());
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux",
        target_os = "android"
    ))]
    if result != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux",
        target_os = "android"
    ))]
    Ok(())
}

fn components(relative: &str) -> Result<Vec<&str>, String> {
    let parts: Vec<_> = relative.split('/').collect();
    if relative.contains(['\0', '\\'])
        || parts
            .iter()
            .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err("owned path must contain only nonempty relative components".into());
    }
    Ok(parts)
}

fn name(value: &str) -> Result<CString, String> {
    CString::new(value).map_err(|error| error.to_string())
}

fn same_identity(a: &Metadata, b: &Metadata) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

fn check_named(parent: &File, value: &str, opened: &File) -> Result<(), String> {
    let value = name(value)?;
    let mut named = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            value.as_ptr(),
            named.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let named = unsafe { named.assume_init() };
    let metadata = opened.metadata().map_err(|error| error.to_string())?;
    if named.st_mode & libc::S_IFMT == libc::S_IFLNK
        || named.st_dev as u64 != metadata.dev()
        || named.st_ino != metadata.ino()
    {
        return Err("owned descendant changed its named identity".into());
    }
    Ok(())
}

impl OwnedHomeIo {
    // Kernel exclusivity prevents destination replacement. Unix rename has no
    // source-inode/ancestor compare-and-rename predicate: a same-UID writer can
    // substitute another real directory after the final check, commit a rename,
    // and then cause the retained binding checks to return Err. Postcommit Err
    // does not imply no mutation occurred. Never attempt an unsafe rollback.
    pub(crate) fn migrate_legacy_pengvi_dir(&self) -> Result<LegacyMigration, String> {
        self.check_root()?;
        let source = owned_unix::open_relative(&self.home, ".pengvi", true)?
            .map(MigrationTree::open)
            .transpose()?;
        let destination = owned_unix::open_relative(&self.home, ".penguin", true)?
            .map(MigrationTree::open)
            .transpose()?;
        self.check_root()?;
        if let Some(source) = &source {
            source.check(&self.home, ".pengvi", false)?;
        }
        if let Some(destination) = &destination {
            destination.check(&self.home, ".penguin", false)?;
            self.check_root()?;
            return Ok(LegacyMigration::DestinationExists);
        }
        let Some(source) = source else {
            self.check_root()?;
            return Ok(LegacyMigration::SourceAbsent);
        };
        #[cfg(test)]
        tests::migration_checkpoint(tests::MigrationCheckpoint::BeforeCommit);
        self.check_root()?;
        source.check(&self.home, ".pengvi", false)?;
        // This check improves diagnostics; exclusivity is enforced by the
        // kernel even if any destination appears immediately after it.
        if owned_unix::open_relative(&self.home, ".penguin", true)?.is_some() {
            return Err("owned migration destination appeared before commit".into());
        }
        self.check_root()?;
        check_named(&self.home, ".pengvi", &source.0[0].file)?;
        #[cfg(test)]
        tests::migration_checkpoint(tests::MigrationCheckpoint::BeforeRename);
        let result = exclusive_legacy_rename(&self.home);
        #[cfg(test)]
        if result.is_ok() {
            tests::migration_checkpoint(tests::MigrationCheckpoint::AfterRename);
        }
        self.check_root()?;
        match result {
            Ok(()) => {
                source.check(&self.home, ".penguin", true)?;
                self.check_root()?;
                Ok(LegacyMigration::Migrated)
            }
            Err(error) => {
                source.check(&self.home, ".pengvi", false)?;
                self.check_root()?;
                Err(error)
            }
        }
    }

    pub(crate) fn from_environment() -> Result<Self, String> {
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT")
            .map(PathBuf::from)
            .ok_or("owned filesystem requires an owned fixture root")?;
        Self::from_root(&root)
    }

    pub(crate) fn from_root(root: &Path) -> Result<Self, String> {
        let home_path = super::owned_home_at(root)?;
        let root_path = home_path
            .parent()
            .ok_or("owned home has no root")?
            .to_path_buf();
        let value = Self {
            root: owned_unix::open_directory(&root_path, true)?,
            home: owned_unix::open_directory(&home_path, true)?,
            root_path,
            home_path,
        };
        value.check_root()?;
        value.check_full_startup_pin()?;
        Ok(value)
    }

    fn full_startup_identity(&self) -> Result<(String, String), String> {
        Ok((self.node_storage_context()?, self.read_text(".owned-startup.json")?.ok_or("owned startup context disappeared")?))
    }

    fn check_full_startup_pin(&self) -> Result<(), String> {
        if let Some(expected) = FULL_STARTUP_IDENTITY.get() {
            if &self.full_startup_identity()? != expected { return Err("validated full startup context identity changed".into()); }
        }
        Ok(())
    }

    pub(crate) fn pin_full_startup(&self) -> Result<(), String> {
        let identity = self.full_startup_identity()?;
        let expected = FULL_STARTUP_IDENTITY.get_or_init(|| identity.clone());
        if *expected != identity { return Err("validated full startup context identity changed".into()); }
        Ok(())
    }

    fn check_root(&self) -> Result<(), String> {
        owned_unix::check_directory(&self.root, true)?;
        owned_unix::check_directory(&self.home, true)?;
        owned_unix::check_path_identity(&self.root_path, &self.root)?;
        owned_unix::check_path_identity(&self.home_path, &self.home)?;
        check_named(&self.root, "home", &self.home)
    }

    /// Emit identities from the held no-follow handles, not a later path stat.
    pub(crate) fn node_storage_context(&self) -> Result<String, String> {
        self.check_root()?;
        let identity = |file: &File| -> Result<serde_json::Value, String> {
            let metadata = file.metadata().map_err(|error| error.to_string())?;
            Ok(
                serde_json::json!({ "dev": metadata.dev().to_string(), "ino": metadata.ino().to_string(), "uid": metadata.uid().to_string() }),
            )
        };
        let root = self
            .root_path
            .to_str()
            .ok_or("owned Node root must be UTF-8")?;
        let home = self
            .home_path
            .to_str()
            .ok_or("owned Node home must be UTF-8")?;
        let value = serde_json::json!({ "version": 1, "root": root, "home": home, "rootIdentity": identity(&self.root)?, "homeIdentity": identity(&self.home)?, "repositoryRoots": self.repository_roots()? });
        self.check_root()?;
        serde_json::to_string(&value).map_err(|error| error.to_string())
    }

    fn check_chain(&self, chain: &DirectoryChain) -> Result<(), String> {
        self.check_root()?;
        for (index, value) in chain.names.iter().enumerate() {
            owned_unix::check_directory(&chain.handles[index + 1], false)?;
            check_named(&chain.handles[index], value, &chain.handles[index + 1])?;
        }
        Ok(())
    }

    fn directory(&self, parts: &[&str], create: bool) -> Result<Option<DirectoryChain>, String> {
        self.check_root()?;
        let mut chain = DirectoryChain {
            handles: vec![self.home.try_clone().map_err(|error| error.to_string())?],
            names: Vec::new(),
        };
        for part in parts {
            self.check_chain(&chain)?;
            let parent = chain.handles.last().unwrap();
            let mut next = owned_unix::open_relative(parent, part, true)?;
            if next.is_none() && create {
                let value = name(part)?;
                if unsafe { libc::mkdirat(parent.as_raw_fd(), value.as_ptr(), 0o700) } != 0 {
                    let error = std::io::Error::last_os_error();
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(error.to_string());
                    }
                }
                next = owned_unix::open_relative(parent, part, true)?;
                if next.is_none() {
                    return Err("created owned directory disappeared".into());
                }
            }
            let Some(next) = next else {
                self.check_chain(&chain)?;
                return Ok(None);
            };
            owned_unix::check_directory(&next, false)?;
            check_named(parent, part, &next)?;
            chain.names.push((*part).to_string());
            chain.handles.push(next);
        }
        self.check_chain(&chain)?;
        Ok(Some(chain))
    }

    pub(crate) fn ensure_dir(&self, relative: &str) -> Result<PathBuf, String> {
        self.directory(&components(relative)?, true)?;
        Ok(self.home_path.join(relative))
    }

    pub(crate) fn directory_exists(&self, relative: &str) -> Result<bool, String> {
        Ok(self.directory(&components(relative)?, false)?.is_some())
    }

    pub(crate) fn path(&self, relative: &str) -> Result<PathBuf, String> {
        let parts = components(relative)?;
        self.directory(&parts[..parts.len() - 1], false)?;
        self.check_root()?;
        Ok(self.home_path.join(relative))
    }

    pub(crate) fn relative(&self, path: &Path) -> Result<String, String> {
        self.check_root()?;
        let relative = path.strip_prefix(&self.home_path)
            .map_err(|_| "owned path is outside the held home")?
            .to_str().ok_or("owned path must be UTF-8")?;
        components(relative)?;
        Ok(relative.to_string())
    }

    pub(crate) fn repository_roots(&self) -> Result<Vec<PathBuf>, String> {
        let roots: Vec<String> = match self.read_text(".penguin/owned-repositories.json")? {
            Some(raw) => serde_json::from_str(&raw).map_err(|error| format!("invalid owned repository allowlist: {error}"))?,
            None => Vec::new(),
        };
        let mut result = Vec::new();
        for relative in roots {
            let parts = components(&relative)?;
            if parts.len() < 2 || parts[0] != "repos" {
                return Err("owned repository must be below home/repos".into());
            }
            // Absent roots are retained for autostart's missing-root removal.
            if self.directory_exists(&relative)? { self.validate_tree(&relative)?; }
            let path = self.home_path.join(relative);
            if !result.contains(&path) { result.push(path); }
        }
        Ok(result)
    }

    pub(crate) fn ensure_path_directory(&self, path: &Path) -> Result<(), String> {
        if path.as_os_str() == self.home_path.as_os_str() { return self.check_root(); }
        self.ensure_dir(&self.relative(path)?)?;
        Ok(())
    }

    pub(crate) fn check_repository(&self, path: &Path) -> Result<(), String> {
        if !self.repository_roots()?.iter().any(|root| root.as_os_str() == path.as_os_str()) {
            return Err("owned repository is outside the explicit allowlist".into());
        }
        let relative = self.relative(path)?;
        if !self.directory_exists(&relative)? { return Err("owned repository is absent".into()); }
        self.validate_tree(&relative)
    }

    pub(crate) fn read(&self, relative: &str) -> Result<Option<Vec<u8>>, String> {
        let parts = components(relative)?;
        let Some(chain) = self.directory(&parts[..parts.len() - 1], false)? else {
            return Ok(None);
        };
        let parent = chain.handles.last().unwrap();
        let value = parts.last().unwrap();
        let Some(mut file) = owned_unix::open_relative(parent, value, false)? else {
            self.check_chain(&chain)?;
            return Ok(None);
        };
        let before = file.metadata().map_err(|error| error.to_string())?;
        owned_unix::check_regular_configuration(&before)?;
        // This fixture-only input bound does not alter any performance budget.
        if before.len() > 8 * 1024 * 1024 {
            return Err("owned input exceeds the fixture byte limit".into());
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(before.len() + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        let after = file.metadata().map_err(|error| error.to_string())?;
        if !owned_unix::same_file(&before, &after) || bytes.len() as u64 != before.len() {
            return Err("owned input changed while reading".into());
        }
        check_named(parent, value, &file)?;
        self.check_chain(&chain)?;
        Ok(Some(bytes))
    }

    pub(crate) fn read_text(&self, relative: &str) -> Result<Option<String>, String> {
        self.read(relative)?
            .map(|bytes| String::from_utf8(bytes).map_err(|error| error.to_string()))
            .transpose()
    }

    pub(crate) fn atomic_write(&self, relative: &str, bytes: &[u8]) -> Result<(), String> {
        self.atomic_write_mode(relative, bytes, 0o600)
    }

    pub(crate) fn atomic_write_mode(&self, relative: &str, bytes: &[u8], mode: u32) -> Result<(), String> {
        self.atomic_replace(relative, mode, |file| file.write_all(bytes).map_err(|error| error.to_string()))
    }

    fn atomic_replace(&self, relative: &str, mode: u32, write: impl FnOnce(&mut File) -> Result<(), String>) -> Result<(), String> {
        if mode != 0o600 && mode != 0o700 { return Err("owned file mode must be private".into()); }
        let parts = components(relative)?;
        let chain = self
            .directory(&parts[..parts.len() - 1], true)?
            .ok_or("owned parent disappeared")?;
        let parent = chain.handles.last().unwrap();
        let target = parts.last().unwrap();
        let existing = owned_unix::open_relative(parent, target, false)?;
        if let Some(file) = &existing {
            owned_unix::check_regular_configuration(
                &file.metadata().map_err(|error| error.to_string())?,
            )?;
            check_named(parent, target, file)?;
        }
        let temporary = name(&format!(".penguin-owned-write-{}", uuid::Uuid::new_v4()))?;
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                temporary.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let mut file = unsafe { File::from_raw_fd(fd) };
        let result = (|| {
            write(&mut file)?;
            if unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } != 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            file.sync_all().map_err(|error| error.to_string())?;
            self.check_chain(&chain)?;
            if let Some(old) = &existing {
                owned_unix::check_regular_configuration(
                    &old.metadata().map_err(|error| error.to_string())?,
                )?;
                check_named(parent, target, old)?;
            } else if owned_unix::open_relative(parent, target, false)?.is_some() {
                return Err("owned write target appeared during the write".into());
            }
            check_named(
                parent,
                temporary.to_str().map_err(|error| error.to_string())?,
                &file,
            )?;
            let target_name = name(target)?;
            if unsafe {
                libc::renameat(
                    parent.as_raw_fd(),
                    temporary.as_ptr(),
                    parent.as_raw_fd(),
                    target_name.as_ptr(),
                )
            } != 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
            check_named(parent, target, &file)?;
            self.check_chain(&chain)
        })();
        // Only the freshly created random entry is eligible for cleanup. Never
        // unlink an entry that another writer substituted under that name.
        if result.is_err() && check_named(parent, temporary.to_str().unwrap(), &file).is_ok() {
            unsafe {
                libc::unlinkat(parent.as_raw_fd(), temporary.as_ptr(), 0);
            }
        }
        result
    }

    /// Persistent per-resource guards must never be unlinked: all cooperating
    /// owners lock the same inode, including across lease replacement.
    pub(crate) fn with_exclusive_lock<T>(&self, relative: &str, operation: impl FnOnce(&File) -> Result<T, String>) -> Result<T, String> {
        let parts = components(relative)?;
        let chain = self.directory(&parts[..parts.len()-1], true)?.ok_or("owned guard parent missing")?;
        let parent = chain.handles.last().unwrap();
        let value = parts.last().unwrap();
        let cname = name(value)?;
        let fd = unsafe { libc::openat(parent.as_raw_fd(), cname.as_ptr(), libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK, 0o600) };
        if fd < 0 { return Err(std::io::Error::last_os_error().to_string()); }
        let file = unsafe { File::from_raw_fd(fd) };
        owned_unix::check_regular_configuration(&file.metadata().map_err(|e| e.to_string())?)?;
        self.check_chain(&chain)?;
        check_named(parent, value, &file)?;
        loop {
            if unsafe { libc::flock(fd, libc::LOCK_EX) } == 0 { break; }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EINTR) { return Err(error.to_string()); }
        }
        // File's RAII close releases flock on every success/error/unwind path.
        owned_unix::check_regular_configuration(&file.metadata().map_err(|e| e.to_string())?)?;
        self.check_chain(&chain)?;
        check_named(parent, value, &file)?;
        let result = operation(&file);
        owned_unix::check_regular_configuration(&file.metadata().map_err(|e| e.to_string())?)?;
        check_named(parent, value, &file)?;
        self.check_chain(&chain)?;
        result
    }

    pub(crate) fn executable(&self, relative: &str) -> Result<(), String> {
        let parts = components(relative)?;
        let chain = self.directory(&parts[..parts.len()-1], false)?.ok_or("owned executable parent missing")?;
        let parent = chain.handles.last().unwrap();
        let value = parts.last().unwrap();
        let file = owned_unix::open_relative(parent, value, false)?.ok_or("owned executable missing")?;
        owned_unix::check_regular_configuration(&file.metadata().map_err(|e| e.to_string())?)?;
        self.check_chain(&chain)?;
        check_named(parent, value, &file)?;
        if unsafe { libc::fchmod(file.as_raw_fd(), 0o700) } != 0 { return Err(std::io::Error::last_os_error().to_string()); }
        check_named(parent, value, &file)?;
        self.check_chain(&chain)
    }

    /// Copy trusted bundle assets through no-follow source handles into private
    /// destination files. Read-only hardlinked bundle files are legitimate;
    /// copied destinations never inherit their links or broad permissions.
    pub(crate) fn copy_bundle(&self, source: &Path, target: &str, skip_runtime: bool) -> Result<(), String> {
        if std::fs::canonicalize(source).map_err(|e| e.to_string())? != source {
            return Err("owned bundle source must have its canonical spelling".into());
        }
        let directory = owned_unix::open_directory(source, false)?;
        self.copy_bundle_directory(&directory, target, skip_runtime, 0)?;
        owned_unix::check_path_identity(source, &directory)
    }

    fn copy_bundle_directory(&self, source: &File, target: &str, skip_runtime: bool, depth: usize) -> Result<(), String> {
        if depth > 64 { return Err("owned bundle exceeds directory depth limit".into()); }
        owned_unix::check_directory(source, false)?;
        self.ensure_dir(target)?;
        for value in names(source)? {
            if skip_runtime && matches!(value.as_str(), "node" | "node_modules") { continue; }
            let mut file = owned_unix::open_relative(source, &value, false)?.ok_or("bundle entry disappeared")?;
            let before = file.metadata().map_err(|e| e.to_string())?;
            check_named(source, &value, &file)?;
            let destination = format!("{target}/{value}");
            if before.is_dir() {
                self.copy_bundle_directory(&file, &destination, false, depth + 1)?;
            } else {
                if !before.is_file() || before.uid() != unsafe { libc::geteuid() } || before.mode() & 0o022 != 0 {
                    return Err("unsafe owned bundle source file".into());
                }
                self.atomic_replace(&destination, if before.mode() & 0o111 != 0 { 0o700 } else { 0o600 }, |out| {
                    std::io::copy(&mut file, out).map_err(|e| e.to_string())?;
                    Ok(())
                })?;
                if !owned_unix::same_file(&before, &file.metadata().map_err(|e| e.to_string())?) {
                    return Err("bundle source changed during copy".into());
                }
            }
            check_named(source, &value, &file)?;
        }
        owned_unix::check_directory(source, false)?;
        self.validate_tree(target)
    }

    pub(crate) fn publish_directory(&self, source: &str, target: &str) -> Result<(), String> {
        self.validate_tree(source)?;
        let from = components(source)?;
        let to = components(target)?;
        if from[..from.len()-1] != to[..to.len()-1] { return Err("owned generation publication requires the same parent".into()); }
        let chain = self.directory(&from, false)?.ok_or("owned staging missing")?;
        let parent = &chain.handles[chain.handles.len()-2];
        if owned_unix::open_relative(parent, to.last().unwrap(), false)?.is_some() { return Err("owned immutable generation already exists".into()); }
        self.check_chain(&chain)?;
        let source = name(from.last().unwrap())?;
        let target_name = name(to.last().unwrap())?;
        #[cfg(target_os = "macos")]
        let result = unsafe { libc::renameatx_np(parent.as_raw_fd(), source.as_ptr(), parent.as_raw_fd(), target_name.as_ptr(), libc::RENAME_EXCL | 0x00000010) };
        #[cfg(not(target_os = "macos"))]
        let result = { return Err("owned generation publication requires supported exclusive rename".into()); #[allow(unreachable_code)] 0 };
        if result != 0 { return Err(std::io::Error::last_os_error().to_string()); }
        check_named(parent, to.last().unwrap(), chain.handles.last().unwrap())?;
        self.check_root()?;
        self.validate_tree(target)
    }

    /// The sole authorized storage symlink is runtimes/current, pointing to a
    /// single sibling generation. Every other IO method continues rejecting links.
    pub(crate) fn runtime_current(&self, activate: Option<&str>) -> Result<Option<PathBuf>, String> {
        let chain = self.directory(&[".penguin", "runtimes"], activate.is_some())?;
        let Some(chain) = chain else { return Ok(None); };
        let parent = chain.handles.last().unwrap();
        let current_name = name("current")?;
        let mut link: libc::stat = unsafe { std::mem::zeroed() };
        let link_present = unsafe { libc::fstatat(parent.as_raw_fd(), current_name.as_ptr(), &mut link, libc::AT_SYMLINK_NOFOLLOW) } == 0;
        if link_present {
            if link.st_mode & libc::S_IFMT != libc::S_IFLNK || link.st_uid != unsafe { libc::geteuid() } || link.st_nlink != 1 { return Err("unsafe owned current link".into()); }
        } else if std::io::Error::last_os_error().kind() != std::io::ErrorKind::NotFound { return Err(std::io::Error::last_os_error().to_string()); }
        let mut buffer = vec![0u8; 4096];
        let size = unsafe { libc::readlinkat(parent.as_raw_fd(), current_name.as_ptr(), buffer.as_mut_ptr().cast(), buffer.len()) };
        let prior = if size < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::NotFound { return Err(error.to_string()); }
            None
        } else {
            if size as usize == buffer.len() { return Err("owned current link is too long".into()); }
            let value = String::from_utf8(buffer[..size as usize].to_vec()).map_err(|e| e.to_string())?;
            if components(&value)?.len() != 1 { return Err("owned current must name one sibling generation".into()); }
            if !self.directory_exists(&format!(".penguin/runtimes/{value}"))? { return Err("owned current generation missing".into()); }
            if self.read_text(&format!(".penguin/runtimes/{value}/.ready"))?.as_deref() != Some(value.as_str()) { return Err("owned current generation is not ready".into()); }
            let mut after: libc::stat = unsafe { std::mem::zeroed() };
            if !link_present || unsafe { libc::fstatat(parent.as_raw_fd(), current_name.as_ptr(), &mut after, libc::AT_SYMLINK_NOFOLLOW) } != 0 || after.st_dev != link.st_dev || after.st_ino != link.st_ino { return Err("owned current link changed".into()); }
            Some(value)
        };
        if let Some(build) = activate {
            if components(build)?.len() != 1 { return Err("invalid owned build ID".into()); }
            self.validate_runtime_tree(&format!(".penguin/runtimes/{build}"))?;
            if !self.directory_exists(&format!(".penguin/runtimes/{build}"))? { return Err("owned generation missing".into()); }
            if self.read_text(&format!(".penguin/runtimes/{build}/.ready"))?.as_deref() != Some(build) { return Err("owned generation is not ready".into()); }
            if prior.as_deref() != Some(build) {
                let temporary = name(&format!(".current-{}", uuid::Uuid::new_v4()))?;
                let target = name(build)?;
                self.check_chain(&chain)?;
                if unsafe { libc::symlinkat(target.as_ptr(), parent.as_raw_fd(), temporary.as_ptr()) } != 0 { return Err(std::io::Error::last_os_error().to_string()); }
                if unsafe { libc::renameat(parent.as_raw_fd(), temporary.as_ptr(), parent.as_raw_fd(), current_name.as_ptr()) } != 0 {
                    let error = std::io::Error::last_os_error().to_string();
                    unsafe { libc::unlinkat(parent.as_raw_fd(), temporary.as_ptr(), 0); }
                    return Err(error);
                }
            }
            self.check_chain(&chain)?;
            let activated = self.runtime_current(None)?;
            if activated.as_ref().and_then(|path| path.file_name()) != Some(std::ffi::OsStr::new(build)) { return Err("owned activation pointer changed".into()); }
            return Ok(activated);
        }
        self.check_chain(&chain)?;
        Ok(prior.map(|build| self.home_path.join(".penguin/runtimes").join(build)))
    }

    pub(crate) fn prune_runtime_generations(&self, keep: &str) -> Result<(), String> {
        let Some(chain) = self.directory(&[".penguin", "runtimes"], false)? else { return Ok(()); };
        let parent = chain.handles.last().unwrap();
        let current = self.runtime_current(None)?;
        let mut candidates = Vec::new();
        for leaf in names(parent)? {
            if leaf == "current" { continue; }
            let file = owned_unix::open_relative(parent, &leaf, false)?.ok_or("runtime entry disappeared")?;
            let metadata = file.metadata().map_err(|e| e.to_string())?;
            if !metadata.is_dir() { owned_unix::check_regular_configuration(&metadata)?; continue; }
            let relative = format!(".penguin/runtimes/{leaf}");
            self.validate_runtime_tree(&relative)?;
            if leaf == keep || leaf.starts_with('.') || current.as_ref().is_some_and(|path| path.file_name() == Some(std::ffi::OsStr::new(&leaf))) { continue; }
            let Some(ready) = self.read_text(&format!("{relative}/.ready"))? else { continue; };
            if ready != leaf { return Err("owned generation ready marker mismatch during cleanup".into()); }
            let Some(raw) = self.read_text(&format!("{relative}/manifest.json"))? else { continue; };
            let manifest: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            if manifest["buildId"].as_str() != Some(leaf.as_str()) || manifest["ready"] != true { return Err("owned generation manifest mismatch during cleanup".into()); }
            candidates.push((metadata.modified().map_err(|e| e.to_string())?, relative));
        }
        candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.0));
        for (index, (modified, relative)) in candidates.into_iter().enumerate() {
            if index < 2 || std::time::SystemTime::now().duration_since(modified).unwrap_or_default().as_secs() <= 14 * 24 * 60 * 60 { continue; }
            // Any checked lease conservatively retains the generation. PID
            // reuse or unknown records never authorize deleting live code.
            if !self.runtime_lease_files(&relative)?.is_empty() { continue; }
            self.check_chain(&chain)?;
            self.remove_tree(&relative)?;
        }
        self.check_chain(&chain)
    }

    pub(crate) fn remove_file(&self, relative: &str) -> Result<(), String> {
        let parts = components(relative)?;
        let Some(chain) = self.directory(&parts[..parts.len() - 1], false)? else {
            return Ok(());
        };
        let parent = chain.handles.last().unwrap();
        let value = parts.last().unwrap();
        if let Some(file) = owned_unix::open_relative(parent, value, false)? {
            owned_unix::check_regular_configuration(
                &file.metadata().map_err(|error| error.to_string())?,
            )?;
            self.check_chain(&chain)?;
            check_named(parent, value, &file)?;
            unlink(parent, value, false)?;
        }
        self.check_chain(&chain)
    }

    pub(crate) fn create_new(&self, relative: &str, bytes: &[u8]) -> Result<bool, String> {
        let parts = components(relative)?;
        let chain = self.directory(&parts[..parts.len()-1], true)?.ok_or("owned exclusive parent missing")?;
        let parent = chain.handles.last().unwrap();
        let leaf = parts.last().unwrap();
        if let Some(existing) = owned_unix::open_relative(parent, leaf, false)? {
            owned_unix::check_regular_configuration(&existing.metadata().map_err(|e| e.to_string())?)?;
            return Ok(false);
        }
        let leaf_name = name(leaf)?;
        let fd = unsafe { libc::openat(parent.as_raw_fd(), leaf_name.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o600) };
        if fd < 0 { return Err(std::io::Error::last_os_error().to_string()); }
        let mut file = unsafe { File::from_raw_fd(fd) };
        let result = (|| { file.write_all(bytes).map_err(|e| e.to_string())?; file.sync_all().map_err(|e| e.to_string())?; check_named(parent, leaf, &file)?; self.check_chain(&chain) })();
        if result.is_err() && check_named(parent, leaf, &file).is_ok() { let _ = unlink(parent, leaf, false); }
        result.map(|()| true)
    }

    pub(crate) fn files(&self, relative: &str) -> Result<Vec<String>, String> {
        let Some(chain) = self.directory(&components(relative)?, false)? else {
            return Ok(Vec::new());
        };
        let mut files = Vec::new();
        scan(chain.handles.last().unwrap(), relative, &mut files, false, None)?;
        self.check_chain(&chain)?;
        files.sort();
        Ok(files)
    }

    pub(crate) fn validate_tree(&self, relative: &str) -> Result<(), String> {
        let Some(chain) = self.directory(&components(relative)?, false)? else {
            return Ok(());
        };
        scan(
            chain.handles.last().unwrap(),
            relative,
            &mut Vec::new(),
            false,
            None,
        )?;
        self.check_chain(&chain)
    }

    /// Only the exact managed generation's PID lease directory is mutable.
    /// All generic migration/config/removal traversals keep strict semantics.
    pub(crate) fn validate_runtime_tree(&self, relative: &str) -> Result<(), String> {
        let parts = components(relative)?;
        if parts.len() != 3 || parts[0] != ".penguin" || parts[1] != "runtimes" { return Err("invalid managed generation path".into()); }
        let chain = self.directory(&parts, false)?.ok_or("owned generation missing")?;
        let leases = format!("{relative}/.leases");
        scan(chain.handles.last().unwrap(), relative, &mut Vec::new(), false, Some(&leases))?;
        self.check_chain(&chain)
    }

    fn runtime_lease_files(&self, generation: &str) -> Result<Vec<String>, String> {
        let parts = components(generation)?;
        if parts.len() != 3 || parts[0] != ".penguin" || parts[1] != "runtimes" { return Err("invalid managed generation path".into()); }
        let relative = format!("{generation}/.leases");
        let Some(chain) = self.directory(&components(&relative)?, false)? else { return Ok(Vec::new()); };
        let mut files = Vec::new();
        scan(chain.handles.last().unwrap(), &relative, &mut files, false, Some(&relative))?;
        self.check_chain(&chain)?;
        Ok(files)
    }

    pub(crate) fn remove_tree(&self, relative: &str) -> Result<(), String> {
        self.validate_tree(relative)?;
        let parts = components(relative)?;
        let Some(chain) = self.directory(&parts, false)? else {
            return Ok(());
        };
        let directory = chain.handles.last().unwrap();
        scan(directory, relative, &mut Vec::new(), true, None)?;
        self.check_chain(&chain)?;
        unlink(
            &chain.handles[chain.handles.len() - 2],
            parts.last().unwrap(),
            true,
        )?;
        self.check_root()
    }
}

fn unlink(parent: &File, value: &str, directory: bool) -> Result<(), String> {
    let value = name(value)?;
    if unsafe {
        libc::unlinkat(
            parent.as_raw_fd(),
            value.as_ptr(),
            if directory { libc::AT_REMOVEDIR } else { 0 },
        )
    } != 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

struct DirectoryStream(*mut libc::DIR);
impl Drop for DirectoryStream {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.0);
        }
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "dragonfly"
))]
unsafe fn errno_pointer() -> *mut libc::c_int {
    libc::__error()
}
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn errno_pointer() -> *mut libc::c_int {
    libc::__errno_location()
}

fn names(directory: &File) -> Result<Vec<String>, String> {
    // A new open description avoids sharing a readdir offset with the held FD.
    let dot = name(".")?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            dot.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        unsafe {
            libc::close(fd);
        }
        return Err(std::io::Error::last_os_error().to_string());
    }
    let stream = DirectoryStream(stream);
    let mut values = Vec::new();
    loop {
        unsafe {
            *errno_pointer() = 0;
        }
        let entry = unsafe { libc::readdir(stream.0) };
        if entry.is_null() {
            let error = unsafe { *errno_pointer() };
            if error != 0 {
                return Err(std::io::Error::from_raw_os_error(error).to_string());
            }
            break;
        }
        let value = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }
            .to_str()
            .map_err(|error| error.to_string())?;
        if value == "." || value == ".." {
            continue;
        }
        components(value)?;
        values.push(value.to_string());
    }
    values.sort();
    Ok(values)
}

fn scan(
    directory: &File,
    relative: &str,
    files: &mut Vec<String>,
    remove: bool,
    mutable_leases: Option<&str>,
) -> Result<(), String> {
    owned_unix::check_directory(directory, false)?;
    let lease_directory = mutable_leases == Some(relative);
    if lease_directory && directory.metadata().map_err(|e| e.to_string())?.mode() & 0o077 != 0 { return Err("runtime leases directory must be private".into()); }
    let entries = names(directory)?;
    #[cfg(test)]
    RUNTIME_ENUMERATION_HOOK.with(|slot| { if let Some(hook) = slot.borrow_mut().as_mut() { hook(relative); } });
    for value in entries {
        if lease_directory {
            let pid = value.strip_suffix(".lease").ok_or("unexpected runtime lease entry")?;
            if pid.is_empty() || pid.starts_with('0') || !pid.bytes().all(|byte| byte.is_ascii_digit()) { return Err("unexpected runtime lease entry".into()); }
            let Some(file) = owned_unix::open_relative(directory, &value, false)? else { continue; };
            let before = file.metadata().map_err(|e| e.to_string())?;
            if !before.is_file() || before.uid() != unsafe { libc::geteuid() } || before.mode() & 0o077 != 0 || before.nlink() > 1 { return Err("unsafe runtime lease file".into()); }
            // An already-open normal lease can reach nlink=0 as its creator
            // unlinks it. Reopen the name: only actual absence may use that
            // exception; an extant replacement must still match this inode.
            if let Some(named) = owned_unix::open_relative(directory, &value, false)? {
                let named_metadata = named.metadata().map_err(|e| e.to_string())?;
                if !same_identity(&before, &named_metadata) || named_metadata.mode() & 0o077 != 0 { return Err("runtime lease identity changed".into()); }
                if named_metadata.nlink() == 0 {
                    if owned_unix::open_relative(directory, &value, false)?.is_some() {
                        return Err("released runtime lease name was replaced".into());
                    }
                } else {
                    owned_unix::check_regular_configuration(&named_metadata)?;
                }
            } else if file.metadata().map_err(|e| e.to_string())?.nlink() != 0 { return Err("runtime lease binding disappeared without release".into()); }
            // Conservative for pruning even if this checked creator exited.
            files.push(format!("{relative}/{value}"));
            continue;
        }
        let file = owned_unix::open_relative(directory, &value, false)?
            .ok_or("owned tree entry disappeared")?;
        let before = file.metadata().map_err(|error| error.to_string())?;
        check_named(directory, &value, &file)?;
        let child = format!("{relative}/{value}");
        if before.is_dir() {
            owned_unix::check_directory(&file, false)?;
            scan(&file, &child, files, remove, mutable_leases)?;
            owned_unix::check_directory(&file, false)?;
        } else {
            owned_unix::check_regular_configuration(&before)?;
            files.push(child);
            owned_unix::check_regular_configuration(
                &file.metadata().map_err(|error| error.to_string())?,
            )?;
        }
        if !same_identity(
            &before,
            &file.metadata().map_err(|error| error.to_string())?,
        ) {
            return Err("owned tree entry changed identity".into());
        }
        check_named(directory, &value, &file)?;
        if remove {
            unlink(directory, &value, before.is_dir())?;
        }
    }
    owned_unix::check_directory(directory, false)
}
