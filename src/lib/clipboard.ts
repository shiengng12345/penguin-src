// Clipboard write helper.
//
// `navigator.clipboard.writeText()` in Tauri's WKWebView fails after any
// `await` between the click and the call because the user-gesture
// token is consumed by the first microtask boundary — MDN spec calls
// this "transient activation", macOS Safari is strict about it. The
// symptom is the cryptic error: "Clipboard write failed: The request
// is not allowed by the user agent or the platform in the current
// context, possibly because the user denied permission."
//
// Desktop writes use the managed Rust command, which chooses the normal
// product clipboard or the private validation clipboard. A desktop failure
// must propagate; the browser fallback is reserved for web-only builds.

import { invoke, isTauri } from "@tauri-apps/api/core";
import { writeText as tauriWriteText } from "@tauri-apps/plugin-clipboard-manager";

// Capture the injected desktop marker before callers can change it. Checking
// it again after an IPC failure could turn an owned write into a global one.
const desktopClipboard = isTauri();

export async function writeClipboard(text: string): Promise<void> {
  if (desktopClipboard) {
    try {
      await invoke("copy_text_to_clipboard", { text });
      return;
    } catch (e) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  try {
    await tauriWriteText(text);
    return;
  } catch (e) {
    // Plain-browser builds retain their existing fallback.
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Re-throw the Tauri error for a more informative message.
      }
    }
    throw e instanceof Error ? e : new Error(String(e));
  }
}
