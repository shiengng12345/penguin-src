fn main() {
    // cargo-fuzz supplies this configuration to build the dependency-light
    // broker parser graph from lib.rs. Declare it to rustc so normal builds
    // do not emit an "unexpected cfg" warning for the intentional gate.
    println!("cargo::rustc-check-cfg=cfg(fuzzing)");
    let owned = std::env::var_os("CARGO_FEATURE_OWNED_FIXTURE_DB").is_some();
    if owned {
        // Extra shell aliases are compiled into explicit fixture builds only.
        // Keeping them outside capabilities/ prevents Tauri's default scan
        // from granting them to the normal product.
        println!("cargo:rerun-if-changed=capabilities");
        println!("cargo:rerun-if-changed=fixture-capabilities");
        let destination = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("owned-child-capabilities");
        if destination.exists() {
            std::fs::remove_dir_all(&destination).expect("remove stale fixture capabilities");
        }
        std::fs::create_dir_all(&destination).expect("create fixture capability directory");
        // packaged-e2e builds also load the WebDriver plugin's capability.
        let packaged_e2e = std::env::var_os("CARGO_FEATURE_PACKAGED_E2E").is_some();
        println!("cargo:rerun-if-changed=e2e-capabilities");
        let directories: &[&str] = if packaged_e2e {
            &["capabilities", "fixture-capabilities", "e2e-capabilities"]
        } else {
            &["capabilities", "fixture-capabilities"]
        };
        for directory in directories {
            for entry in std::fs::read_dir(directory).expect("read capability directory") {
                let entry = entry.expect("read capability entry");
                assert!(
                    entry.file_type().unwrap().is_file(),
                    "capability entries must be files"
                );
                // Owned builds route text/PNG through the managed command.
                // The global plugin must not remain as a second write path.
                let bytes = std::fs::read(entry.path()).expect("read capability");
                let mut capability: serde_json::Value =
                    serde_json::from_slice(&bytes).expect("project capabilities must be JSON");
                let permissions = capability
                    .get_mut("permissions")
                    .and_then(serde_json::Value::as_array_mut)
                    .expect("project capability permissions must be an array");
                permissions.retain(|permission| {
                    let identifier = permission
                        .as_str()
                        .or_else(|| {
                            permission
                                .get("identifier")
                                .and_then(serde_json::Value::as_str)
                        })
                        .expect("capability permission must have an identifier");
                    !identifier.starts_with("clipboard-manager:")
                });
                let target = destination.join(entry.file_name());
                assert!(
                    !target.exists(),
                    "fixture capability file names must be unique"
                );
                std::fs::write(
                    target,
                    serde_json::to_vec_pretty(&capability).expect("serialize owned capability"),
                )
                .expect("write owned capability");
            }
        }
        let pattern = format!(
            "{}/*",
            destination.to_str().expect("capability path must be UTF-8")
        );
        tauri_build::try_build(
            tauri_build::Attributes::new()
                .capabilities_path_pattern(Box::leak(pattern.into_boxed_str())),
        )
        .expect("build fixture capabilities");
    } else {
        tauri_build::build()
    }
}
