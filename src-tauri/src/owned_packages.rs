//! The actual package commands' owned-home branch. Normal product paths keep
//! their existing behavior in packages.rs.
use super::{InstalledPackage, ProtoFile};
use crate::app_paths::owned_io::OwnedHomeIo;
use std::path::PathBuf;

const PROTOCOLS: [&str; 3] = ["grpc-web", "grpc", "sdk"];

pub(super) fn migrate_legacy_pengvi_dir() -> Result<(), String> {
    let outcome = OwnedHomeIo::from_environment()?.migrate_legacy_pengvi_dir()?;
    eprintln!("Owned ~/.pengvi -> ~/.penguin migration: {outcome:?}");
    Ok(())
}

fn base(protocol: &str) -> Result<String, String> {
    if !PROTOCOLS.contains(&protocol) {
        return Err("unsupported owned package protocol".into());
    }
    Ok(format!(".penguin/{protocol}"))
}

fn package_name(value: &str) -> Result<&str, String> {
    let valid_part = |part: &str| {
        !part.is_empty() && part != "." && part != ".." && !part.contains(['\\', '\0', '/'])
    };
    let parts: Vec<_> = value.split('/').collect();
    let valid = if value.starts_with('@') {
        parts.len() == 2 && parts[0].len() > 1 && parts.iter().all(|part| valid_part(part))
    } else {
        parts.len() == 1 && valid_part(value)
    };
    if !valid {
        return Err("owned package name must be a single name or @scope/name".into());
    }
    Ok(value)
}

fn default_package_json() -> Vec<u8> {
    serde_json::to_vec_pretty(
        &serde_json::json!({"name":"penguin-packages", "version":"1.0.0", "private":true}),
    )
    .unwrap()
}

pub(super) fn package_dir(protocol: &str) -> Result<PathBuf, String> {
    let base = base(protocol)?;
    let io = OwnedHomeIo::from_environment()?;
    io.directory_exists(&base)?;
    io.path(&base)
}

pub(super) fn ensure(protocol: &str) -> Result<String, String> {
    let base = base(protocol)?;
    let io = OwnedHomeIo::from_environment()?;
    let directory = io.ensure_dir(&base)?;
    if io.read(&format!("{base}/package.json"))?.is_none() {
        io.atomic_write(&format!("{base}/package.json"), &default_package_json())?;
    }
    let local = format!("{base}/.npmrc");
    let global_bytes = io.read(".npmrc")?;
    let local_bytes = io.read(&local)?;
    match global_bytes {
        Some(bytes) if local_bytes.as_deref() != Some(bytes.as_slice()) => {
            io.atomic_write(&local, &bytes)?
        }
        None if local_bytes.is_some() => io.remove_file(&local)?,
        _ => {}
    }
    directory
        .to_str()
        .map(str::to_string)
        .ok_or("owned package directory must be UTF-8".into())
}

pub(super) fn bundle(protocol: &str, package: &str) -> Result<String, String> {
    let base = base(protocol)?;
    let package = package_name(package)?;
    let io = OwnedHomeIo::from_environment()?;
    let path = format!("{base}/node_modules/{package}");
    if !io.directory_exists(&path)? {
        return Err(format!("Package {package} not found"));
    }
    for candidate in [
        "bundle.esm.js",
        "bundle.js",
        "bundle.cjs",
        "index.js",
        "index.esm.js",
        "connect.js",
    ] {
        if let Some(text) = io.read_text(&format!("{path}/dist/{candidate}"))? {
            return Ok(text);
        }
    }
    Err(format!("No bundle found for {package} (tried dist/bundle.esm.js, bundle.js, bundle.cjs, index.js, index.esm.js, connect.js)"))
}

pub(super) fn list(protocol: &str) -> Result<Vec<InstalledPackage>, String> {
    let base = base(protocol)?;
    let io = OwnedHomeIo::from_environment()?;
    if !io.directory_exists(&format!("{base}/node_modules"))? {
        return Ok(Vec::new());
    }
    let manifest = io
        .read_text(&format!("{base}/package.json"))?
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let Some(dependencies) = manifest
        .as_ref()
        .and_then(|value| value.get("dependencies"))
        .and_then(|value| value.as_object())
    else {
        return Ok(Vec::new());
    };
    let mut packages = Vec::new();
    for dependency in dependencies
        .keys()
        .filter(|value| value.starts_with("@snsoft/"))
    {
        package_name(dependency)?;
        let package = format!("{base}/node_modules/{dependency}");
        if !io.directory_exists(&package)? {
            continue;
        }
        let Some(child_manifest) = io.read_text(&format!("{package}/package.json"))? else {
            continue;
        };
        let version = serde_json::from_str::<serde_json::Value>(&child_manifest)
            .ok()
            .and_then(|value| {
                value
                    .get("version")
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default();
        let dist = format!("{package}/dist");
        let mut protos = Vec::new();
        for path in io.files(&dist)? {
            let relative = path
                .strip_prefix(&format!("{dist}/"))
                .ok_or("owned discovery escaped dist")?;
            let filename = relative.rsplit('/').next().unwrap();
            let selected = if protocol == "sdk" {
                filename.ends_with(".d.ts")
                    && filename != "index.d.ts"
                    && !relative
                        .split('/')
                        .any(|part| part == "utils" || part == "enum")
            } else {
                (relative.starts_with("protos/") && filename.ends_with(".proto"))
                    || filename.ends_with("_connect.d.ts")
                    || filename.ends_with("_pb.d.ts")
            };
            if !selected {
                continue;
            }
            let content = io
                .read_text(&path)?
                .ok_or("discovered owned package file disappeared")?;
            protos.push(ProtoFile {
                name: if protocol == "sdk" {
                    relative
                } else {
                    filename
                }
                .to_string(),
                path: io
                    .path(&path)?
                    .to_str()
                    .ok_or("owned discovered path must be UTF-8")?
                    .to_string(),
                content,
            });
        }
        packages.push(InstalledPackage {
            name: dependency.to_string(),
            version,
            protos,
        });
    }
    Ok(packages)
}

pub(super) fn clear() -> Result<String, String> {
    let io = OwnedHomeIo::from_environment()?;
    // Reject an unsafe entry in any protocol before deleting earlier trees.
    for protocol in PROTOCOLS {
        let base = base(protocol)?;
        io.directory_exists(&base)?;
        io.validate_tree(&format!("{base}/node_modules"))?;
        io.read(&format!("{base}/package-lock.json"))?;
        io.read(&format!("{base}/package.json"))?;
    }
    for protocol in PROTOCOLS {
        let base = base(protocol)?;
        io.remove_tree(&format!("{base}/node_modules"))?;
        io.remove_file(&format!("{base}/package-lock.json"))?;
        io.atomic_write(&format!("{base}/package.json"), &default_package_json())?;
    }
    Ok(format!("Cleared packages for: {}", PROTOCOLS.join(", ")))
}
