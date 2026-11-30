// A stand-in for the Penguin app on the AI bridge socket, for tests of MCP tools that read the app (list_sls_targets
// reads sites_list). It answers hello for its token and each call with `answer(message)`.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "cd".repeat(32);

/** Sites as the app's sites_list returns them, with one place's SLS 日志 set. */
export const SITES_WITH_SLS = [{ key: "CP", environments: [{ env: "QAT", vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, vaultMount: null, slsLogstores: [{ project: "qat-logs", logstore: "api-qat", region: "ap-southeast-1" }] }] }];

/** Starts the app in a new private directory (SASE gate open). Returns { dir, close }. */
export async function fakePenguinApp(answer = (msg) => (msg.tool === "sites_list" ? { t: "result", ok: true, data: SITES_WITH_SLS } : undefined)) {
  // Short: a Unix socket path must stay under 104 bytes.
  const dir = mkdtempSync(join(tmpdir(), "pga-"));
  chmodSync(dir, 0o700);
  const write = (name, text) => { writeFileSync(join(dir, name), text, { mode: 0o600 }); chmodSync(join(dir, name), 0o600); };
  const server = createServer((socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (!authed) {
          authed = msg.t === "hello" && msg.token === TOKEN;
          socket.write(`${JSON.stringify(authed ? { t: "hello_ok", protocol: 1, app: "test" } : { t: "result", ok: false, error: { code: "UNAUTHORIZED", message_zh: "x", message_en: "x", retryable: false } })}\n`);
          continue;
        }
        const reply = answer(msg) ?? { t: "result", ok: false, error: { code: "NOT_IN_TEST", message_zh: "x", message_en: `the fake app does not answer ${msg.tool}`, retryable: false } };
        socket.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
      }
    });
  });
  write("bridge.token", TOKEN);
  write("gate-state.json", JSON.stringify({ version: 1, phase: "open", open: true, overrideUntil: null, updatedAt: Date.now(), ranges: ["197.18.0.0/15"], targets: ["a.b:80"] }));
  await new Promise((resolve) => server.listen(join(dir, "bridge.sock"), resolve));
  return { dir, close: () => new Promise((resolve) => server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); })) };
}
