(() => {
  if (window.__PENGUIN_NATIVE_CLIPBOARD_PROBE_DONE__) {
    return window.__PENGUIN_NATIVE_CLIPBOARD_PROBE_DONE__;
  }
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  const report = (kind, result = {}) => invoke("phase_e_native_report", {
    payload: { kind, phase: "E", stage: "E1", environment: "native-macos", claimClass: "diagnostic", result },
  });
  const observeWindow = () => new Promise((resolve) => setTimeout(resolve, 15_000));
  const run = async () => {
    if (typeof invoke !== "function") throw new Error("native clipboard IPC is unavailable");
    await invoke("copy_text_to_clipboard", { text: "Penguin native IPC Ω🚀\u0000 owned text" });
    await report("native-clipboard-probe-text");
    // The external public-SDK observer reads only this App's reported private
    // board. These observation windows are diagnostics, never timing samples.
    await observeWindow();
    await invoke("copy_png_to_clipboard", { base64Data: "__PENGUIN_NATIVE_PROBE_PNG__" });
    await report("native-clipboard-probe-png");
    await observeWindow();

    let invalidPngError;
    try {
      await invoke("copy_png_to_clipboard", { base64Data: "invalid base64!" });
    } catch (error) {
      invalidPngError = String(error);
    }
    if (invalidPngError === undefined) throw new Error("invalid PNG was unexpectedly accepted");

    let pluginError;
    try {
      // A non-string cannot deserialize into the plugin's String parameter,
      // even if its ACL is accidentally enabled. Never send it valid text.
      await invoke("plugin:clipboard-manager|write_text", { text: { ownedNativeProbe: true } });
    } catch (error) {
      pluginError = String(error);
    }
    // Tauri's packaged command guard uses the plugin IPC command name; its
    // detailed authority diagnostics use plugin.command. Accept only these
    // command-specific denial forms, never a generic argument/plugin error.
    const exactCommandDenied = /^(?:clipboard-manager\.write_text not allowed(?:[.\s]|$)|Command plugin:clipboard-manager\|write_text not allowed by ACL$)/.test(pluginError ?? "");
    const missingCommand = /\b(?:plugin|command) not found\b/i.test(pluginError ?? "");
    if (!exactCommandDenied || missingCommand) {
      throw new Error(`clipboard plugin ACL denial was not proven: ${pluginError ?? "command accepted"}`);
    }
    await report("native-clipboard-probe-negatives", { invalidPngError, pluginError });
    await report("native-clipboard-probe-complete");
    return { status: "complete" };
  };
  const task = run().catch(async (error) => {
    try { await report("native-clipboard-probe-failed", { error: String(error) }); } catch (_) {}
    return { status: "failed" };
  });
  window.__PENGUIN_NATIVE_CLIPBOARD_PROBE_DONE__ = task;
  return task;
})();
