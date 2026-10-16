import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = readFileSync(new URL("../src-tauri/src/broker/phase_e_clipboard_probe.js", import.meta.url), "utf8")
  .replaceAll("__PENGUIN_NATIVE_PROBE_PNG__", Buffer.from("owned-png-fixture").toString("base64"));

async function runProbe({ textError, pluginError = "clipboard-manager.write_text not allowed", pluginAllowed = false } = {}) {
  const calls = [];
  const delays = [];
  const window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    calls.push({ command, args });
    if (command === "copy_text_to_clipboard" && textError) throw textError;
    if (command === "copy_png_to_clipboard" && args.base64Data === "invalid base64!") throw "invalid base64";
    if (command === "plugin:clipboard-manager|write_text" && !pluginAllowed) throw pluginError;
  } } };
  const context = { window, setTimeout: (resolve, ms) => { delays.push(ms); resolve(); } };
  const result = await runInNewContext(source, context);
  return { calls, delays, context, result };
}

test("native clipboard probe exercises real command names and reports each stage without a general clipboard read", async () => {
  const { calls, delays, result } = await runProbe();
  assert.equal(result.status, "complete");
  const writes = calls.filter(({ command }) => ["copy_text_to_clipboard", "copy_png_to_clipboard"].includes(command));
  assert.equal(writes.length, 3);
  assert.equal(writes[0].command, "copy_text_to_clipboard");
  assert.equal(writes[0].args.text, "Penguin native IPC Ω🚀\u0000 owned text");
  assert.equal(writes[1].args.base64Data, Buffer.from("owned-png-fixture").toString("base64"));
  assert.equal(writes[2].args.base64Data, "invalid base64!");
  const negative = calls.find(({ command }) => command === "plugin:clipboard-manager|write_text");
  assert.equal(typeof negative.args.text, "object");
  assert.deepEqual(calls.filter(({ command }) => command === "phase_e_native_report").map(({ args }) => args.payload.kind), [
    "native-clipboard-probe-text", "native-clipboard-probe-png", "native-clipboard-probe-negatives", "native-clipboard-probe-complete",
  ]);
  assert.deepEqual(delays, [15_000, 15_000]);
  assert.equal(calls.some(({ command }) => /read_text|read_image|write_image/.test(command)), false);
});

test("native text failure ends the probe without a fallback or retry", async () => {
  const { calls, result } = await runProbe({ textError: "owned text copy failed" });
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.map(({ command }) => command), ["copy_text_to_clipboard", "phase_e_native_report"]);
  assert.equal(calls.at(-1).args.payload.kind, "native-clipboard-probe-failed");
});

test("a plugin argument rejection cannot count as an ACL denial", async () => {
  const { calls, result } = await runProbe({ pluginError: "invalid type: map, expected a string" });
  assert.equal(result.status, "failed");
  assert.equal(calls.at(-1).args.payload.kind, "native-clipboard-probe-failed");
});

test("the packaged Tauri command guard's exact clipboard ACL rejection proves denial", async () => {
  const { calls, result } = await runProbe({
    pluginError: "Command plugin:clipboard-manager|write_text not allowed by ACL",
  });
  assert.equal(result.status, "complete");
  assert.equal(calls.at(-1).args.payload.kind, "native-clipboard-probe-complete");
});

test("generic, unrelated and missing-plugin errors cannot prove clipboard write ACL denial", async () => {
  for (const pluginError of [
    "command not allowed on any window/webview/URL context",
    "shell.execute command not allowed",
    "request denied by clipboard-manager telemetry",
    "clipboard-manager.write_text not allowed. Plugin not found",
    "clipboard-manager.write_text not allowed. Command not found",
    "clipboard-manager.read_text not allowed",
    "Command plugin:clipboard-manager|read_text not allowed by ACL",
    "Command plugin:shell|execute not allowed by ACL",
    "Command plugin:clipboard-manager|write_text not allowed by ACL. Plugin not found",
    "Command plugin:clipboard-manager|write_text not allowed by ACL argument deserialization failed",
  ]) {
    const { calls, result } = await runProbe({ pluginError });
    assert.equal(result.status, "failed", pluginError);
    assert.equal(calls.at(-1).args.payload.kind, "native-clipboard-probe-failed");
  }
});

test("unexpected plugin acceptance fails rather than writing a valid general clipboard payload", async () => {
  const { calls, result } = await runProbe({ pluginAllowed: true });
  assert.equal(result.status, "failed");
  const pluginCalls = calls.filter(({ command }) => command.startsWith("plugin:clipboard-manager|"));
  assert.equal(pluginCalls.length, 1);
  assert.equal(typeof pluginCalls[0].args.text, "object");
});

test("re-evaluating the probe in one WebView cannot repeat clipboard writes", async () => {
  const { calls, context, result } = await runProbe();
  const count = calls.length;
  const again = await runInNewContext(source, context);
  assert.equal(result.status, "complete");
  assert.equal(again.status, "complete");
  assert.equal(calls.length, count);
});
