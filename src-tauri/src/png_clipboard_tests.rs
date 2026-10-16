use super::*;
use crate::startup::test_support::OwnedFixture;
use base64::Engine;
use std::{cell::Cell, path::Path, process::Command};

const PNG: &[u8] = include_bytes!("../testdata/clipboard/rgba16-metadata.png");

fn in_fixture(name: &str, run: impl FnOnce(&Path)) {
    if std::env::var("PENGUIN_PNG_CLIPBOARD_CASE").ok().as_deref() == Some(name) {
        let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap();
        run(Path::new(&root));
        eprintln!("png-clipboard-case-completed:{name}");
        return;
    }
    let fixture = OwnedFixture::new();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            &format!("png_clipboard::tests::{name}"),
            "--nocapture",
        ])
        .env("PENGUIN_PNG_CLIPBOARD_CASE", name)
        .env_remove("PENGUIN_PNG_OWNERSHIP_BOARD")
        .env_remove("PENGUIN_PNG_CLIPBOARD_PEER")
        .env_remove("PENGUIN_TEXT_OWNERSHIP_BOARD")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", fixture.path());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // The synthetic exception RED may abort its owned child. Keep core
        // dumps disabled without changing the parent or any other process.
        unsafe {
            command.pre_exec(|| {
                let limit = libc::rlimit {
                    rlim_cur: 0,
                    rlim_max: 0,
                };
                if libc::setrlimit(libc::RLIMIT_CORE, &limit) == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
        }
    }
    let output = command.output().unwrap();
    assert_completed_case(name, &output);
}

fn assert_completed_case(name: &str, output: &std::process::Output) {
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let marker = format!("png-clipboard-case-completed:{name}");
    assert_eq!(
        String::from_utf8_lossy(&output.stderr)
            .lines()
            .filter(|line| *line == marker)
            .count(),
        1,
        "child did not execute the requested PNG clipboard case"
    );
}

#[test]
#[should_panic(expected = "child did not execute the requested PNG clipboard case")]
fn unknown_child_case_never_reports_success() {
    in_fixture("unknown_child_case", |_| {
        panic!("the nonexistent child case must not execute")
    });
}

#[test]
fn transport_preserves_rgba16_and_metadata_bytes() {
    in_fixture("transport_preserves_rgba16_and_metadata_bytes", |_| {
        let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
        let mut received = Vec::new();
        copy_png_with(&encoded, |bytes| {
            received.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        assert_eq!(received, PNG);
    });
}

#[test]
fn large_binary_payload_does_not_require_an_argument_or_file_path() {
    in_fixture(
        "large_binary_payload_does_not_require_an_argument_or_file_path",
        |_| {
            let payload: Vec<u8> = (0..3 * 1024 * 1024).map(|i| (i % 256) as u8).collect();
            let encoded = base64::engine::general_purpose::STANDARD.encode(&payload);
            copy_png_with(&encoded, |bytes| {
                assert_eq!(bytes, payload);
                Ok(())
            })
            .unwrap();
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn owned_text_preserves_unicode_controls_and_empty_content() {
    in_fixture(
        "owned_text_preserves_unicode_controls_and_empty_content",
        |_| {
            let clipboard = OwnedClipboard::default();
            let normal_called = Cell::new(false);
            for text in ["合成文本 🐧\nCafe\u{301}\tend\0after", ""] {
                copy_text(text, &clipboard, |_| {
                    normal_called.set(true);
                    Err("general clipboard must not be used".into())
                })
                .unwrap();
                let name = clipboard.state.lock().unwrap().names[0].clone();
                let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                    &objc2_foundation::NSString::from_str(&name),
                );
                assert_eq!(
                    board
                        .stringForType(unsafe { objc2_app_kit::NSPasteboardTypeString })
                        .unwrap()
                        .to_string(),
                    text
                );
                assert_eq!(clipboard.state.lock().unwrap().names.len(), 1);
            }
            assert!(!normal_called.get());
            clipboard.cleanup().unwrap();
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn text_and_png_replace_each_other_within_one_private_name() {
    in_fixture(
        "text_and_png_replace_each_other_within_one_private_name",
        |_| {
            let clipboard = OwnedClipboard::default();
            let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
            copy_png(&encoded, &clipboard).unwrap();
            let name = clipboard.state.lock().unwrap().names[0].clone();
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&name),
            );
            copy_text("synthetic private text", &clipboard, |_| {
                panic!("normal backend called")
            })
            .unwrap();
            assert!(board
                .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                .is_none());
            assert_eq!(
                board
                    .stringForType(unsafe { objc2_app_kit::NSPasteboardTypeString })
                    .unwrap()
                    .to_string(),
                "synthetic private text"
            );
            copy_png(&encoded, &clipboard).unwrap();
            assert!(board
                .stringForType(unsafe { objc2_app_kit::NSPasteboardTypeString })
                .is_none());
            assert_eq!(
                board
                    .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                    .unwrap()
                    .to_vec(),
                PNG
            );
            assert_eq!(clipboard.state.lock().unwrap().names, vec![name]);
            clipboard.cleanup().unwrap();
        },
    );
}

#[test]
fn owned_text_rejects_invalid_root_without_general_fallback() {
    in_fixture(
        "owned_text_rejects_invalid_root_without_general_fallback",
        |root| {
            let clipboard = OwnedClipboard::default();
            std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.join("missing"));
            let called = Cell::new(false);
            let error = copy_text("synthetic text", &clipboard, |_| {
                called.set(true);
                Ok(())
            })
            .unwrap_err();
            assert!(error.contains("invalid owned clipboard home"), "{error}");
            assert!(!called.get());
            assert!(clipboard.state.lock().unwrap().names.is_empty());
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn owned_text_rejects_writes_after_cleanup() {
    in_fixture("owned_text_rejects_writes_after_cleanup", |_| {
        let clipboard = OwnedClipboard::default();
        copy_text("synthetic private text", &clipboard, |_| {
            panic!("normal backend called")
        })
        .unwrap();
        let name = clipboard.state.lock().unwrap().names[0].clone();
        let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(&name),
        );
        clipboard.cleanup().unwrap();
        assert!(board
            .stringForType(unsafe { objc2_app_kit::NSPasteboardTypeString })
            .is_none());
        let called = Cell::new(false);
        let error = copy_text("late synthetic text", &clipboard, |_| {
            called.set(true);
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("clipboard scope has closed"), "{error}");
        assert!(!called.get());
    });
}

#[cfg(not(any(feature = "owned-fixture-db", feature = "phase-e-native-harness")))]
#[test]
fn normal_text_uses_product_backend_and_preserves_failure() {
    in_fixture(
        "normal_text_uses_product_backend_and_preserves_failure",
        |_| {
            std::env::remove_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT");
            assert!(!crate::app_paths::uses_owned_home());
            let clipboard = OwnedClipboard::default();
            let captured = std::cell::RefCell::new(String::new());
            copy_text("synthetic normal text", &clipboard, |text| {
                captured.replace(text.to_owned());
                Ok(())
            })
            .unwrap();
            assert_eq!(*captured.borrow(), "synthetic normal text");
            let error = copy_text("synthetic normal text", &clipboard, |_| {
                Err("synthetic native denial".into())
            })
            .unwrap_err();
            assert_eq!(error, "synthetic native denial");
            assert!(clipboard.state.lock().unwrap().names.is_empty());
        },
    );
}

#[cfg(any(feature = "owned-fixture-db", feature = "phase-e-native-harness"))]
#[test]
fn fixture_text_stays_owned_without_a_root_and_rejects_general_backend() {
    in_fixture(
        "fixture_text_stays_owned_without_a_root_and_rejects_general_backend",
        |_| {
            std::env::remove_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT");
            assert!(crate::app_paths::uses_owned_home());
            let clipboard = OwnedClipboard::default();
            let called = Cell::new(false);
            let error = copy_text("synthetic text", &clipboard, |_| {
                called.set(true);
                Ok(())
            })
            .unwrap_err();
            assert!(error.contains("invalid owned clipboard home"), "{error}");
            assert!(!called.get());
            assert!(clipboard.state.lock().unwrap().names.is_empty());
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn text_commit_preserves_a_real_competing_writer() {
    const CASE: &str = "text_commit_preserves_a_real_competing_writer";
    const COMPETING: &str = "synthetic text from a competing process 🐧";
    in_fixture(CASE, |_| {
        if let Some(name) = std::env::var_os("PENGUIN_TEXT_OWNERSHIP_BOARD") {
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(name.to_str().unwrap()),
            );
            write_text(&board, COMPETING).unwrap();
            return;
        }
        let board = PrivatePasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
        let kind = unsafe { objc2_app_kit::NSPasteboardTypeString };
        let types = objc2_foundation::NSArray::from_slice(&[kind]);
        let claimed = unsafe { board.0.declareTypes_owner(&types, None) };
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("png_clipboard::tests::{CASE}"),
                "--nocapture",
            ])
            .env("PENGUIN_TEXT_OWNERSHIP_BOARD", board.0.name().to_string())
            .output()
            .unwrap();
        assert_completed_case(CASE, &child);
        assert_ne!(board.0.changeCount(), claimed);
        let text = objc2_foundation::NSString::from_str("synthetic intended text");
        let error = commit_text(&board.0, &text, claimed).unwrap_err();
        assert!(
            error.contains("clipboard changed before text copy completed"),
            "{error}"
        );
        assert_eq!(board.0.stringForType(kind).unwrap().to_string(), COMPETING);
    });
}

#[cfg(target_os = "macos")]
#[test]
fn invalid_png_payload_keeps_the_first_validated_root_for_text() {
    in_fixture(
        "invalid_png_payload_keeps_the_first_validated_root_for_text",
        |_| {
            let clipboard = OwnedClipboard::default();
            let error = copy_png("not-base64!", &clipboard).unwrap_err();
            assert!(!error.contains("invalid owned clipboard home"), "{error}");
            assert!(clipboard.state.lock().unwrap().names.is_empty());
            let second_root = OwnedFixture::new();
            std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", second_root.path());
            assert!(crate::app_paths::home_dir().is_some());
            let called = Cell::new(false);
            let error = copy_text("synthetic text after rejected PNG", &clipboard, |_| {
                called.set(true);
                Ok(())
            })
            .unwrap_err();
            assert!(error.contains("owned clipboard scope changed"), "{error}");
            assert!(!called.get());
            assert!(clipboard.state.lock().unwrap().names.is_empty());
            clipboard.cleanup().unwrap();
        },
    );
}

#[test]
fn invalid_base64_never_calls_the_backend() {
    in_fixture("invalid_base64_never_calls_the_backend", |_| {
        let called = Cell::new(false);
        let error = copy_png_with("not a base64 image!", |_| {
            called.set(true);
            Ok(())
        })
        .unwrap_err();
        assert!(!called.get());
        assert!(!error.contains("not implemented"), "{error}");
    });
}

#[test]
fn native_backend_error_is_preserved() {
    in_fixture("native_backend_error_is_preserved", |_| {
        let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
        let error =
            copy_png_with(&encoded, |_| Err("synthetic clipboard denial".into())).unwrap_err();
        assert_eq!(error, "synthetic clipboard denial");
    });
}

#[test]
fn missing_owned_root_rejects_before_clipboard_access() {
    in_fixture(
        "missing_owned_root_rejects_before_clipboard_access",
        |root| {
            std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.join("missing"));
            let called = Cell::new(false);
            let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
            let error = copy_png_with(&encoded, |_| {
                called.set(true);
                Ok(())
            })
            .unwrap_err();
            assert!(!called.get());
            assert!(error.contains("owned clipboard home"), "{error}");
        },
    );
}

#[cfg(unix)]
#[test]
fn owned_root_alias_rejects_before_clipboard_access() {
    in_fixture("owned_root_alias_rejects_before_clipboard_access", |root| {
        let alias = root.join("alias");
        std::os::unix::fs::symlink(root, &alias).unwrap();
        std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", &alias);
        let called = Cell::new(false);
        let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
        let error = copy_png_with(&encoded, |_| {
            called.set(true);
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("owned clipboard home"), "{error}");
        assert!(!called.get());
    });
}

#[cfg(target_os = "macos")]
struct PrivatePasteboard(objc2::rc::Retained<objc2_app_kit::NSPasteboard>);

#[cfg(target_os = "macos")]
impl Drop for PrivatePasteboard {
    fn drop(&mut self) {
        self.0.clearContents();
        // Public AppKit NSPasteboard.h declares this oneway method. The
        // generated binding omits oneway; request release only for our board.
        unsafe {
            let _: () = objc2::msg_send![&*self.0, releaseGlobally];
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
fn actual_private_pasteboard_round_trip_preserves_encoded_png() {
    in_fixture(
        "actual_private_pasteboard_round_trip_preserves_encoded_png",
        |_| {
            let board = PrivatePasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
            write_png(&board.0, PNG).unwrap();
            let received = board
                .0
                .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                .unwrap();
            assert_eq!(received.to_vec(), PNG);
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn distinct_private_pasteboards_do_not_overwrite_each_other() {
    in_fixture(
        "distinct_private_pasteboards_do_not_overwrite_each_other",
        |_| {
            let a = PrivatePasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
            let b = PrivatePasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
            assert_ne!(a.0.name(), b.0.name());
            write_png(&a.0, PNG).unwrap();
            write_png(&b.0, b"synthetic alternate PNG bytes").unwrap();
            let png_type = unsafe { objc2_app_kit::NSPasteboardTypePNG };
            assert_eq!(a.0.dataForType(png_type).unwrap().to_vec(), PNG);
            assert_eq!(
                b.0.dataForType(png_type).unwrap().to_vec(),
                b"synthetic alternate PNG bytes"
            );
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn ownership_change_rejects_commit_and_preserves_competing_writer() {
    let case = "ownership_change_rejects_commit_and_preserves_competing_writer";
    in_fixture(case, |_| {
        const COMPETING: &[u8] = b"synthetic PNG data from the competing owned process";
        if let Some(name) = std::env::var_os("PENGUIN_PNG_OWNERSHIP_BOARD") {
            let name = objc2_foundation::NSString::from_str(name.to_str().unwrap());
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(&name);
            write_png(&board, COMPETING).unwrap();
            return;
        }

        let board = PrivatePasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
        let png_type = unsafe { objc2_app_kit::NSPasteboardTypePNG };
        let types = objc2_foundation::NSArray::from_slice(&[png_type]);
        // The public owner callback parameter is optional; no callback owner
        // is used because the PNG bytes will be provided immediately.
        let claimed = unsafe { board.0.declareTypes_owner(&types, None) };
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("png_clipboard::tests::{case}"),
                "--nocapture",
            ])
            .env("PENGUIN_PNG_OWNERSHIP_BOARD", board.0.name().to_string())
            .output()
            .unwrap();
        assert_completed_case(case, &child);
        assert_ne!(board.0.changeCount(), claimed);

        let data = objc2_foundation::NSData::with_bytes(PNG);
        let error = commit_png(&board.0, &data, claimed).unwrap_err();
        assert!(
            error.contains("clipboard changed before PNG copy completed"),
            "{error}"
        );
        assert_eq!(board.0.dataForType(png_type).unwrap().to_vec(), COMPETING);
    });
}

#[cfg(target_os = "macos")]
#[test]
fn native_objc_exception_returns_error_without_aborting_process() {
    in_fixture(
        "native_objc_exception_returns_error_without_aborting_process",
        |_| {
            let name = objc2_foundation::NSString::from_str("SyntheticClipboardException");
            let reason =
                objc2_foundation::NSString::from_str("synthetic clipboard communication failure");
            let exception = unsafe {
                objc2_foundation::NSException::exceptionWithName_reason_userInfo(
                    &name,
                    Some(&reason),
                    None,
                )
            };
            let exception = unsafe { objc2::rc::Retained::cast_unchecked(exception) };
            let error =
                native_clipboard_call::<()>(|| objc2::exception::throw(exception)).unwrap_err();
            assert_eq!(error, "native clipboard communication failed");
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn owned_copy_writes_only_its_registered_private_board() {
    in_fixture(
        "owned_copy_writes_only_its_registered_private_board",
        |_| {
            let clipboard = OwnedClipboard::default();
            let name = owned_board_name(clipboard.state.lock().unwrap().instance_id).unwrap();
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&name),
            );
            let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
            copy_png(&encoded, &clipboard).unwrap();
            copy_png(&encoded, &clipboard).unwrap();
            assert_eq!(clipboard.state.lock().unwrap().names, vec![name]);
            assert_eq!(
                board
                    .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                    .unwrap()
                    .to_vec(),
                PNG
            );
            clipboard.cleanup().unwrap();
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn distinct_owned_roots_have_distinct_command_clipboards() {
    in_fixture(
        "distinct_owned_roots_have_distinct_command_clipboards",
        |_| {
            let clipboard = OwnedClipboard::default();
            let first_name = owned_board_name(clipboard.state.lock().unwrap().instance_id).unwrap();
            let first = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&first_name),
            );
            copy_png(
                &base64::engine::general_purpose::STANDARD.encode(PNG),
                &clipboard,
            )
            .unwrap();

            let second_root = OwnedFixture::new();
            std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", second_root.path());
            let second_clipboard = OwnedClipboard::default();
            let second_name =
                owned_board_name(second_clipboard.state.lock().unwrap().instance_id).unwrap();
            assert_ne!(first_name, second_name);
            let second = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&second_name),
            );
            let alternate = b"synthetic second owned PNG payload";
            copy_png(
                &base64::engine::general_purpose::STANDARD.encode(alternate),
                &second_clipboard,
            )
            .unwrap();
            let png_type = unsafe { objc2_app_kit::NSPasteboardTypePNG };
            assert_eq!(first.dataForType(png_type).unwrap().to_vec(), PNG);
            assert_eq!(second.dataForType(png_type).unwrap().to_vec(), alternate);
            assert_eq!(clipboard.state.lock().unwrap().names.len(), 1);
            assert_eq!(second_clipboard.state.lock().unwrap().names.len(), 1);
            clipboard.cleanup().unwrap();
            second_clipboard.cleanup().unwrap();
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn owned_cleanup_clears_data_and_rejects_later_writes() {
    in_fixture("owned_cleanup_clears_data_and_rejects_later_writes", |_| {
        let clipboard = OwnedClipboard::default();
        let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
        let name = owned_board_name(clipboard.state.lock().unwrap().instance_id).unwrap();
        let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(&name),
        );
        copy_png(&encoded, &clipboard).unwrap();
        clipboard.cleanup().unwrap();
        assert!(clipboard.state.lock().unwrap().closed);
        assert!(clipboard.state.lock().unwrap().names.is_empty());
        assert!(board
            .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
            .is_none());
        let error = copy_png(&encoded, &clipboard).unwrap_err();
        assert!(error.contains("clipboard scope has closed"), "{error}");
    });
}

#[cfg(target_os = "macos")]
struct ClipboardPeer(Option<std::process::Child>);

#[cfg(target_os = "macos")]
impl ClipboardPeer {
    fn finish(&mut self) -> std::process::Output {
        let child = self.0.as_mut().unwrap();
        drop(child.stdin.take());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() {
            assert!(
                std::time::Instant::now() < deadline,
                "clipboard peer did not exit"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        self.0.take().unwrap().wait_with_output().unwrap()
    }
}

#[cfg(target_os = "macos")]
impl Drop for ClipboardPeer {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            drop(child.stdin.take());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
fn same_owned_root_has_distinct_process_clipboards() {
    const CASE: &str = "same_owned_root_has_distinct_process_clipboards";
    const PEER_DATA: &[u8] = b"synthetic same-root peer PNG bytes";
    in_fixture(CASE, |root| {
        use std::io::Read;
        use std::process::Stdio;
        let clipboard = OwnedClipboard::default();
        let ready = root.join("png-clipboard-peer-ready.json");
        if std::env::var("PENGUIN_PNG_CLIPBOARD_PEER").as_deref() == Ok("1") {
            copy_png(
                &base64::engine::general_purpose::STANDARD.encode(PEER_DATA),
                &clipboard,
            )
            .unwrap();
            let name = clipboard.state.lock().unwrap().names[0].clone();
            let pending = root.join("png-clipboard-peer-pending.json");
            std::fs::write(&pending, serde_json::to_vec(&name).unwrap()).unwrap();
            std::fs::rename(&pending, &ready).unwrap();
            // Remain alive while the parent observes both native boards.
            // EOF also permits orderly cleanup if the parent test unwinds.
            let _ = std::io::stdin().read(&mut [0_u8]);
            clipboard.cleanup().unwrap();
            return;
        }

        copy_png(
            &base64::engine::general_purpose::STANDARD.encode(PNG),
            &clipboard,
        )
        .unwrap();
        let parent_name = clipboard.state.lock().unwrap().names[0].clone();
        let parent_board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(&parent_name),
        );
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("png_clipboard::tests::{CASE}"),
                "--nocapture",
            ])
            .env("PENGUIN_PNG_CLIPBOARD_PEER", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut peer = ClipboardPeer(Some(child));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !ready.exists() {
            assert!(peer.0.as_mut().unwrap().try_wait().unwrap().is_none());
            assert!(
                std::time::Instant::now() < deadline,
                "clipboard peer never became ready"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let peer_name: String = serde_json::from_slice(&std::fs::read(&ready).unwrap()).unwrap();
        let peer_board = objc2_app_kit::NSPasteboard::pasteboardWithName(
            &objc2_foundation::NSString::from_str(&peer_name),
        );
        let png_type = unsafe { objc2_app_kit::NSPasteboardTypePNG };
        let parent_during_peer = parent_board.dataForType(png_type).map(|data| data.to_vec());
        let peer_bytes = peer_board.dataForType(png_type).map(|data| data.to_vec());
        let peer_alive = peer.0.as_mut().unwrap().try_wait().unwrap().is_none();
        let output = peer.finish();
        let parent_after_peer = parent_board.dataForType(png_type).map(|data| data.to_vec());
        let peer_after_exit = peer_board.dataForType(png_type).map(|data| data.to_vec());
        clipboard.cleanup().unwrap();
        std::fs::remove_file(ready).unwrap();

        assert_completed_case(CASE, &output);
        assert!(
            peer_alive,
            "peer was not live during the native observations"
        );
        assert_ne!(
            parent_name, peer_name,
            "same-root processes shared a private board"
        );
        assert_eq!(parent_during_peer.as_deref(), Some(PNG));
        assert_eq!(peer_bytes.as_deref(), Some(PEER_DATA));
        assert_eq!(parent_after_peer.as_deref(), Some(PNG));
        assert!(peer_after_exit.is_none());
    });
}

#[cfg(target_os = "macos")]
#[test]
fn changing_owned_root_rejects_without_clearing_original_board() {
    in_fixture(
        "changing_owned_root_rejects_without_clearing_original_board",
        |_| {
            let clipboard = OwnedClipboard::default();
            let encoded = base64::engine::general_purpose::STANDARD.encode(PNG);
            copy_png(&encoded, &clipboard).unwrap();
            let name = clipboard.state.lock().unwrap().names[0].clone();
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&name),
            );
            let alternate = OwnedFixture::new();
            std::env::set_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", alternate.path());
            let result = copy_png(&encoded, &clipboard);
            let bytes = board
                .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                .map(|data| data.to_vec());
            let names = clipboard.state.lock().unwrap().names.clone();
            clipboard.cleanup().unwrap();
            assert_eq!(result.unwrap_err(), "owned clipboard scope changed");
            assert_eq!(bytes.as_deref(), Some(PNG));
            assert_eq!(names, vec![name]);
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn cleanup_rejects_another_scope_name_without_touching_its_data() {
    in_fixture(
        "cleanup_rejects_another_scope_name_without_touching_its_data",
        |_| {
            let owner = OwnedClipboard::default();
            copy_png(
                &base64::engine::general_purpose::STANDARD.encode(PNG),
                &owner,
            )
            .unwrap();
            let name = owner.state.lock().unwrap().names[0].clone();
            let board = objc2_app_kit::NSPasteboard::pasteboardWithName(
                &objc2_foundation::NSString::from_str(&name),
            );
            let other = OwnedClipboard::default();
            other.state.lock().unwrap().names.push(name.clone());
            let result = other.cleanup();
            let bytes = board
                .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                .map(|data| data.to_vec());
            let retained = other.state.lock().unwrap().names.clone();
            let retried = other.cleanup();
            drop(other);
            let after_retry_and_drop = board
                .dataForType(unsafe { objc2_app_kit::NSPasteboardTypePNG })
                .map(|data| data.to_vec());
            owner.cleanup().unwrap();
            assert_eq!(
                result.unwrap_err(),
                "invalid private clipboard cleanup name"
            );
            assert_eq!(bytes.as_deref(), Some(PNG));
            assert_eq!(
                retried.unwrap_err(),
                "invalid private clipboard cleanup name"
            );
            assert_eq!(after_retry_and_drop.as_deref(), Some(PNG));
            assert_eq!(retained, vec![name]);
        },
    );
}

#[cfg(target_os = "macos")]
#[test]
fn removing_owned_mode_rejects_before_decoding_or_native_access() {
    in_fixture(
        "removing_owned_mode_rejects_before_decoding_or_native_access",
        |_| {
            let clipboard = OwnedClipboard::default();
            std::env::remove_var("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT");
            let error = copy_png("invalid base64!", &clipboard).unwrap_err();
            if crate::app_paths::uses_owned_home() {
                // The dedicated owned-fixture feature forces owned mode;
                // without a root it must still fail validation before decode.
                assert!(error.contains("invalid owned clipboard home"), "{error}");
            } else {
                assert_eq!(error, "clipboard mode changed during its lifetime");
            }
            assert!(clipboard.state.lock().unwrap().names.is_empty());
        },
    );
}
