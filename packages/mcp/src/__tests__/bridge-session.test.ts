// Every request of one MCP process says the same session in its hello, so the app lets only this session read or
// close the streams it opens (CP UAT 2026-11-29: another client read and closed one).
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { bridgeCall, bridgeRead } from "../bridge-client.js";

const dir = mkdtempSync(join(tmpdir(), "pb-"));
writeFileSync(join(dir, "bridge.token"), "a".repeat(64), { mode: 0o600 });
const hellos: Record<string, unknown>[] = [];
const server = createServer((socket) => {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const msg = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>;
      buffer = buffer.slice(at + 1);
      if (msg.t === "hello") {
        hellos.push(msg);
        socket.write(`${JSON.stringify({ t: "hello_ok", protocol: 1 })}\n`);
      } else {
        socket.write(`${JSON.stringify({ t: "result", id: msg.id, ok: true, data: {} })}\n`);
      }
    }
  });
});
afterAll(() => server.close());

test("a call and a stream read carry the same session", async () => {
  await new Promise<void>((done) => server.listen(join(dir, "bridge.sock"), done));
  await bridgeCall("jenkins_console", { job: "a", build: 1, follow: true }, { dir });
  await bridgeRead("s-00000000-0000-0000-0000-000000000000", 0, 10, { dir });
  expect(hellos).toHaveLength(2);
  expect(hellos[0].session).toMatch(/^[0-9a-f-]{36}$/);
  expect(hellos[1].session).toBe(hellos[0].session);
});
