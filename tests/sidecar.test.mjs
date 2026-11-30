import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

// Load sidecar.ts and its actual owned-child policy module with the Tauri IPC
// boundary returning the normal-product context. The plugin-shell mock's
// Command.create defers to globalThis.__sidecarMockCreate, so each test can
// script the shell's behavior and record spawns.
async function loadSidecarModule() {
  const source = await readFile(new URL("../src/lib/sidecar.ts", import.meta.url), "utf8");
  const mockSource = "export const Command = { create: (...args) => globalThis.__sidecarMockCreate(...args) };";
  const mockUrl = `data:text/javascript;base64,${Buffer.from(mockSource).toString("base64")}`;
  // application_child_context answers the normal-product context; every other
  // IPC call is recorded and answered by globalThis.__sidecarMockInvoke.
  const ipcSource = "export const invoke = async (name, args) => { if (name === 'application_child_context') return null; (globalThis.__sidecarInvokes ??= []).push({ name, args }); if (!globalThis.__sidecarMockInvoke) throw new Error('Unexpected IPC: ' + name); return globalThis.__sidecarMockInvoke(name, args); };";
  const ipcUrl = `data:text/javascript;base64,${Buffer.from(ipcSource).toString("base64")}`;
  const moduleUrl = (body) => {
    const { outputText } = ts.transpileModule(body, {
      compilerOptions: {
        module: ts.ModuleKind.ES2022,
        target: ts.ScriptTarget.ES2022,
      },
    });
    // Cache-bust per call so each test gets fresh module state.
    return `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}#${Math.random()}`;
  };
  const policy = await readFile(new URL("../src/lib/owned-child.ts", import.meta.url), "utf8");
  const policyUrl = moduleUrl(policy
    .replace('"@tauri-apps/plugin-shell"', JSON.stringify(mockUrl))
    .replace('"@tauri-apps/api/core"', JSON.stringify(ipcUrl)));
  const patched = source
    .replace('"@tauri-apps/plugin-shell"', JSON.stringify(mockUrl))
    .replace('"@tauri-apps/api/core"', JSON.stringify(ipcUrl))
    .replace('"./owned-child"', JSON.stringify(policyUrl));
  return import(moduleUrl(patched));
}

// args is ["-c", script] for plain shells and ["-l", "-c", script] for login
// shells — the script is always last.
function shellScriptOf(args) {
  return args[args.length - 1];
}

// Emulates the plugin-shell Command surface used by sidecar.ts: execute()
// for path resolution, and spawn()/on()/stdout.on()/stderr.on()/kill() for
// script runs. The handler returns {stdout, stderr, code} or {hang: true}.
function mockShell(handler) {
  const calls = [];
  globalThis.__sidecarMockCreate = (name, args) => {
    const call = { name, args, script: shellScriptOf(args), killed: false };
    calls.push(call);
    const handlers = {};
    return {
      stdout: { on: (_ev, cb) => { handlers.stdout = cb; } },
      stderr: { on: (_ev, cb) => { handlers.stderr = cb; } },
      on: (ev, cb) => { handlers[ev] = cb; },
      execute: async () => {
        const r = handler(call) ?? {};
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.code ?? 0 };
      },
      spawn: async () => {
        const r = handler(call) ?? {};
        const child = {
          kill: async () => {
            call.killed = true;
            handlers.close?.({ code: null });
          },
        };
        if (!r.hang) {
          queueMicrotask(() => {
            if (r.stdout) handlers.stdout?.(r.stdout);
            if (r.stderr) handlers.stderr?.(r.stderr);
            handlers.close?.({ code: r.code ?? 0 });
          });
        }
        return child;
      },
    };
  };
  return calls;
}

test("getNodePath resolves via login shell once and caches", async () => {
  const sidecar = await loadSidecarModule();
  const calls = mockShell(() => ({ stdout: "/opt/homebrew/bin/node\n", code: 0 }));

  const first = await sidecar.getNodePath();
  const second = await sidecar.getNodePath();

  assert.equal(first, "/opt/homebrew/bin/node");
  assert.equal(second, "/opt/homebrew/bin/node");
  assert.equal(calls.length, 1, "second call must hit the cache, not spawn another login shell");
  assert.equal(calls[0].name, "node-path", "node resolution must use the dedicated capability command");
  assert.equal(calls[0].args[0], "-l", "resolution must run in a login shell");
});

test("concurrent getNodePath calls share one resolution", async () => {
  const sidecar = await loadSidecarModule();
  const calls = mockShell(() => ({ stdout: "/usr/local/bin/node\n", code: 0 }));

  const [a, b] = await Promise.all([sidecar.getNodePath(), sidecar.getNodePath()]);

  assert.equal(a, "/usr/local/bin/node");
  assert.equal(b, "/usr/local/bin/node");
  assert.equal(calls.length, 1);
});

// Records IPC calls and answers node_sidecar_run / node_sidecar_cancel.
function mockIpc(handler) {
  globalThis.__sidecarInvokes = [];
  globalThis.__sidecarMockInvoke = handler;
  return globalThis.__sidecarInvokes;
}

test("runNodeScript sends only a script kind and input to the Rust sidecar command, never code or a shell", async () => {
  const sidecar = await loadSidecarModule();
  const shellCalls = mockShell(() => ({ code: 0 }));
  const calls = mockIpc(() => ({ code: 0, signal: null, stdout: '{"ok":true}', stderr: "" }));
  const input = JSON.stringify({ metadata: { authorization: "Bearer fixture-secret" } });

  const result = await sidecar.runNodeScript("grpc-native", input, undefined, { timeoutMs: 1234 });

  assert.deepEqual(result, { code: 0, stdout: '{"ok":true}', stderr: "" });
  assert.equal(shellCalls.length, 0, "no plugin-shell command may run a sidecar script");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "node_sidecar_run");
  assert.equal(calls[0].args.kind, "grpc-native");
  assert.equal("script" in calls[0].args, false, "the WebView must not send code");
  assert.equal(calls[0].args.input, input);
  assert.equal(calls[0].args.timeoutMs, 1234);
  assert.match(calls[0].args.requestId, /^[0-9a-f-]{36}$/);
});

test("runNodeScript without a timeout leaves Rust's default in place", async () => {
  const sidecar = await loadSidecarModule();
  const calls = mockIpc(() => ({ code: 0, signal: null, stdout: "", stderr: "" }));
  await sidecar.runNodeScript("sdk", "{}");
  assert.equal(calls[0].args.kind, "sdk");
  assert.equal(calls[0].args.input, "{}");
  assert.equal(calls[0].args.timeoutMs, null);
  assert.equal(calls[0].args.signing, null, "an unsigned call names no signing key");
});

test("a signed call names its key by environment and variable, never by value", async () => {
  const sidecar = await loadSidecarModule();
  const calls = mockIpc(() => ({ code: 0, signal: null, stdout: "", stderr: "" }));
  const signing = { service: "payment", envId: "env_1", variable: "HMAC_PAYMENT_KEY" };
  await sidecar.runNodeScript("grpc-native", "{}", undefined, { signing });
  assert.deepEqual(calls[0].args.signing, signing);
  assert.equal(calls[0].args.input, "{}");
});

test("aborting runNodeScript cancels the Rust run and rejects with AbortError", async () => {
  const sidecar = await loadSidecarModule();
  let finish;
  const calls = mockIpc((name) => {
    if (name === "node_sidecar_run") return new Promise((_, reject) => { finish = reject; });
    if (name === "node_sidecar_cancel") { finish("node sidecar cancelled"); return true; }
    throw new Error("unexpected " + name);
  });
  const controller = new AbortController();
  const pending = sidecar.runNodeScript("sdk", "{}", controller.signal);
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();

  await assert.rejects(pending, (err) => err.name === "AbortError");
  const cancel = calls.find((call) => call.name === "node_sidecar_cancel");
  assert.ok(cancel, "abort must call node_sidecar_cancel");
  assert.equal(cancel.args.requestId, calls[0].args.requestId, "cancel must name the running request");
});

test("an already-aborted signal never starts a sidecar", async () => {
  const sidecar = await loadSidecarModule();
  const calls = mockIpc(() => ({ code: 0, signal: null, stdout: "", stderr: "" }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sidecar.runNodeScript("sdk", "{}", controller.signal), (err) => err.name === "AbortError");
  assert.equal(calls.length, 0);
});

test("Rust errors reject with the Rust message; signal deaths are not success", async () => {
  const sidecar = await loadSidecarModule();
  mockIpc(() => { throw "node sidecar timed out after 50ms"; });
  await assert.rejects(sidecar.runNodeScript("sdk", "{}"), /node sidecar timed out after 50ms/);

  mockIpc(() => ({ code: null, signal: 9, stdout: "", stderr: "" }));
  const killed = await sidecar.runNodeScript("sdk", "{}");
  assert.equal(killed.code, 1);
  assert.match(killed.stderr, /terminated by signal 9/);
});

test("NODE_PATH_SETUP is single-sourced from sidecar.ts", async () => {
  const sidecar = await loadSidecarModule();
  assert.ok(sidecar.NODE_PATH_SETUP.includes("nvm.sh"));
  assert.ok(sidecar.NODE_PATH_SETUP.includes("VOLTA_HOME"));

  // package-manager.ts runs no shell any more (npm runs in Rust); it must not grow its own copy either.
  const packageManager = await readFile(new URL("../src/lib/package-manager.ts", import.meta.url), "utf8");
  assert.ok(!packageManager.includes("const NODE_PATH_SETUP ="));
});

test("grpc-native and sdk clients run through the shared sidecar runner with abort support", async () => {
  for (const rel of ["../src/lib/grpc-native-client.ts", "../src/lib/sdk-client.ts"]) {
    const source = await readFile(new URL(rel, import.meta.url), "utf8");
    assert.ok(source.includes("runNodeScript"), `${rel} must use runNodeScript from sidecar.ts`);
    assert.ok(source.includes("signal?: AbortSignal"), `${rel} must accept an AbortSignal`);
    assert.ok(
      !source.includes('echo "${b64}"'),
      `${rel} must not roll its own base64-pipe runner`,
    );
  }

  // The Client's send path must actually pass its abort controller down.
  const panel = await readFile(new URL("../src/workbench/client/penguinClientApi.ts", import.meta.url), "utf8");
  assert.match(panel, /callGrpcNative\(\{[\s\S]*?\}, controller\.signal[,)]/);
  assert.match(panel, /callSdk\(\{[\s\S]*?\}, controller\.signal\)/);
});
