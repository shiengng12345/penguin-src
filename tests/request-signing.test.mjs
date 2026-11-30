// Request signing (HMAC, SPEC v1) end to end on the node side: Penguin's own
// native gRPC sidecar script (the body Rust embeds, built from @penguin/core)
// run as every runner runs it, `node -` with script and input on stdin,
// against a local receiver written from the SPEC (request-signing/receiver.mjs).
// All keys here are made up.
// PENGUIN_SIGNING_TEST_PORT picks the receiver's port (default: any free one).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import * as crypto from "node:crypto";
import http2 from "node:http2";
import { gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildSdkScript, callGrpcNative, composeSidecarStdin, signBytes } from "../packages/core/dist/index.js";
import { GRPC_MODULES, startReceiver, verify } from "./request-signing/receiver.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)), "request-signing");
const vectors = JSON.parse(readFileSync(join(here, "vectors.json"), "utf8"));
const hasGrpcRuntime = existsSync(join(GRPC_MODULES, "@grpc", "grpc-js")) && existsSync(join(GRPC_MODULES, "@grpc", "proto-loader"));
// The wire cases need the @grpc runtime Penguin installs for native gRPC; without it they skip and say so.
const wire = hasGrpcRuntime ? {} : { skip: "no @grpc runtime under ~/.penguin/grpc on this machine" };
const require = createRequire(join(GRPC_MODULES, "noop.js"));

const KEY = "a".repeat(64);
const OLD_KEY = "b".repeat(64);
const REQUESTER = "offlineCasino";
const GO = "/demo/demo.Demo/Go";

let receiver;
let work;
let packagesDir;

before(async () => {
  if (!hasGrpcRuntime) return;
  receiver = await startReceiver(Number(process.env.PENGUIN_SIGNING_TEST_PORT ?? 0));
  work = mkdtempSync(join(tmpdir(), "penguin-signing-"));
  packagesDir = join(work, "packages");
  mkdirSync(join(packagesDir, "node_modules/@fixture"), { recursive: true });
  writeFileSync(join(packagesDir, "package.json"), JSON.stringify({ dependencies: { "@fixture/demo-grpc": "1.0.0" } }));
  symlinkSync(join(GRPC_MODULES, "@grpc"), join(packagesDir, "node_modules/@grpc"), "dir");
  symlinkSync(join(here, "fixtures/demo-grpc"), join(packagesDir, "node_modules/@fixture/demo-grpc"), "dir");
});
after(() => {
  receiver?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

// Each case starts from an enforcing receiver that knows the one key.
function reset(overrides = {}) {
  Object.assign(receiver.state, {
    keys: { [REQUESTER]: [KEY] },
    enforce: true,
    maxAgeMs: 60_000,
    clock: () => Date.now(),
    calls: [],
    echo: false,
    delayMs: 0,
    onCall: null,
    ...overrides,
  });
}

// One child, as the desktop's Rust runner and the MCP runner start it: `node -`,
// the composed script and input on stdin, an allowlisted environment.
function nodeDash(stdin, onSpawn) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-"], { cwd: work, env: { HOME: work, PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    onSpawn?.(child);
    child.stdin.end(stdin);
  });
}

// The real sidecar through @penguin/core's callGrpcNative (or the JS-SDK script for protocol "sdk").
async function sidecar(fields, onSpawn) {
  const { protocol = "grpc", signing, ...rest } = fields;
  const params = {
    url: `http://127.0.0.1:${receiver.port}`,
    servicePath: GO,
    body: JSON.stringify({ nickname: "neo" }),
    metadata: [],
    packagesDir,
    ...rest,
  };
  const seen = { stdout: "", stderr: "" };
  const runner = async (script, input) => {
    const output = await nodeDash(composeSidecarStdin(script, input), onSpawn);
    Object.assign(seen, output);
    return output;
  };
  if (protocol === "sdk") {
    const { script, input } = buildSdkScript({ url: params.url, serviceName: "demo", methodName: "Go", body: params.body, metadata: params.metadata, packagesDir });
    const output = await runner(script, JSON.stringify({ ...JSON.parse(input), signing }));
    return { result: JSON.parse(output.stdout.trim().split("\n").pop()), ...seen };
  }
  const result = await callGrpcNative({ ...params, ...(signing === undefined ? {} : { signing }) }, runner);
  return { result, ...seen };
}

const signing = (key = KEY, requesterId = REQUESTER) => ({ requesterId, key });

// --- SPEC §8: all 15 vectors -------------------------------------------------------

for (const vector of vectors.sign) {
  test(`sign vector: ${vector.name}`, () => {
    const out = signBytes(crypto, {
      secret: vector.secret,
      requesterId: vector.requesterId,
      timestamp: vector.timestamp,
      method: vector.method,
      body: Buffer.from(vector.bodyText, "utf8"),
    });
    assert.equal(out.bodyHash, vector.bodyHash);
    assert.equal(out.canonical, vector.canonical);
    assert.equal(out.signature, vector.signature);
  });
}

for (const vector of vectors.verify) {
  test(`verify vector: ${vector.name}`, () => {
    const base = vectors.sign.find((entry) => entry.name === vector.use);
    const headers = { "x-requester-id": base.requesterId, "x-hmac-timestamp": base.timestamp };
    headers["x-hmac-signature"] = vector.overrideSignatureHeader ?? signBytes(crypto, {
      secret: base.secret,
      requesterId: base.requesterId,
      timestamp: base.timestamp,
      method: base.method,
      body: Buffer.from(base.bodyText, "utf8"),
    }).signature;
    if (vector.dropTimestamp) delete headers["x-hmac-timestamp"];
    const out = verify({
      headers,
      method: vector.tamperMethod ?? base.method,
      body: Buffer.from(vector.tamperBody ?? base.bodyText, "utf8"),
      keysFor: () => vector.secrets,
      now: vector.now,
      maxAgeMs: vector.maxAgeMs,
    });
    assert.equal(out.ok, vector.expect.ok);
    if (vector.expect.reason) assert.equal(out.reason, vector.expect.reason);
    if (vector.expect.requesterId) assert.equal(out.requesterId, vector.expect.requesterId);
  });
}

test("the vector count is the SPEC's: 4 sign and 11 verify", () => {
  assert.equal(vectors.sign.length, 4);
  assert.equal(vectors.verify.length, 11);
});

// --- On the wire -------------------------------------------------------------------

test("signed: the receiver verifies the bytes it received, the result says signed", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing() });
  assert.equal(result.status, "OK", JSON.stringify(result));
  assert.equal(result.signed, true);
  assert.equal(JSON.parse(result.body).balance, "42");
  const [call] = receiver.state.calls;
  assert.deepEqual(call.result, { ok: true, requesterId: REQUESTER });
  // Req{nickname = "neo"}: field 1, length 3. The signature covers the bare message (§5).
  assert.deepEqual([...call.body], [0x0a, 0x03, 0x6e, 0x65, 0x6f]);
  assert.equal(call.headers["x-requester-id"], REQUESTER);
  assert.match(call.headers["x-hmac-timestamp"], /^[0-9]{13}$/);
  assert.match(call.headers["x-hmac-signature"], /^v1:[0-9a-f]{64}$/);
});

test("Unicode in the message is signed as sent", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing(), body: JSON.stringify({ nickname: "测试-α-😀" }) });
  assert.equal(result.status, "OK", JSON.stringify(result));
  const [call] = receiver.state.calls;
  assert.equal(call.result.ok, true);
  assert.equal(call.body.subarray(2).toString("utf8"), "测试-α-😀");
});

test("an empty message hashes as sha256 of nothing", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing(), body: "{}" });
  assert.equal(result.status, "OK", JSON.stringify(result));
  const [call] = receiver.state.calls;
  assert.equal(call.body.length, 0);
  assert.equal(createHash("sha256").update(call.body).digest("hex"), vectors.emptyBodySha256);
  assert.equal(call.result.ok, true);
});

test("the method signed is the path's last segment, whichever alias was called", wire, async () => {
  reset();
  // grpc-js also exposes `go` for `Go`; the path on the wire still ends in Go.
  const { result } = await sidecar({ signing: signing(), servicePath: "/demo/demo.Demo/go" });
  assert.equal(result.status, "OK", JSON.stringify(result));
  assert.equal(receiver.state.calls[0].result.ok, true);
});

test("generated headers cannot be overridden by request metadata", wire, async () => {
  reset();
  const { result } = await sidecar({
    signing: signing(),
    metadata: [
      { key: "x-requester-id", value: "someoneElse", enabled: true },
      { key: "X-HMAC-Timestamp", value: "1", enabled: true },
      { key: "x-hmac-signature", value: "v1:forged", enabled: true },
      { key: "x-env-tag", value: "qat1", enabled: true },
    ],
  });
  assert.equal(result.status, "OK", JSON.stringify(result));
  const [call] = receiver.state.calls;
  assert.equal(call.result.ok, true);
  assert.equal(call.headers["x-requester-id"], REQUESTER);
  assert.equal(call.headers["x-env-tag"], "qat1");
});

test("off: nothing generated, the result does not claim signed", wire, async () => {
  reset({ enforce: false });
  const { result } = await sidecar({});
  assert.equal(result.status, "OK", JSON.stringify(result));
  assert.equal(result.signed, undefined);
  const { headers } = receiver.state.calls[0];
  for (const name of ["x-requester-id", "x-hmac-timestamp", "x-hmac-signature"]) assert.equal(headers[name], undefined);
});

// --- SPEC §6.1: the five reasons, as the requester sees them -----------------------

async function assertRejected(reason, fields, overrides = {}) {
  reset(overrides);
  const { result } = await sidecar(fields);
  assert.equal(result.statusCode, 16, JSON.stringify(result));
  assert.equal(JSON.parse(result.body).details, `HMAC verification failed: ${reason}`);
  assert.equal(receiver.state.calls[0].result.reason, reason);
}

test("rejected: MISSING_HEADER", wire, () => assertRejected("MISSING_HEADER", {}));
test("rejected: BAD_FORMAT", wire, async () => {
  // The sidecar cannot produce a bad format, so a raw client does.
  reset();
  const grpc = require("@grpc/grpc-js");
  const client = new grpc.Client(`127.0.0.1:${receiver.port}`, grpc.credentials.createInsecure());
  const metadata = new grpc.Metadata();
  metadata.set("x-requester-id", REQUESTER);
  metadata.set("x-hmac-timestamp", String(Date.now()));
  metadata.set("x-hmac-signature", "v9:nope");
  const error = await new Promise((resolve) => {
    client.makeUnaryRequest("/demo.Demo/Go", (b) => b, (b) => b, Buffer.alloc(0), metadata, (err) => resolve(err));
  });
  client.close();
  assert.equal(error.code, 16);
  assert.equal(error.details, "HMAC verification failed: BAD_FORMAT");
});
test("rejected: UNKNOWN_REQUESTER", wire, () => assertRejected("UNKNOWN_REQUESTER", { signing: signing(KEY, "nobody") }));
test("rejected: TIMESTAMP_EXPIRED", wire, () =>
  assertRejected("TIMESTAMP_EXPIRED", { signing: signing() }, { clock: () => Date.now() + 61_000 }));
test("rejected: SIGNATURE_MISMATCH", wire, () => assertRejected("SIGNATURE_MISMATCH", { signing: signing(OLD_KEY) }));

test("observation mode: a failure reaches only the receiver's log", wire, async () => {
  reset({ enforce: false });
  const { result } = await sidecar({ signing: signing(OLD_KEY) });
  assert.equal(result.status, "OK", JSON.stringify(result));
  assert.equal(result.signed, true);
  assert.equal(receiver.state.calls[0].result.reason, "SIGNATURE_MISMATCH");
});

test("rotation: the new key and the old key both pass, newest first", wire, async () => {
  reset({ keys: { [REQUESTER]: [KEY, OLD_KEY] } });
  for (const key of [KEY, OLD_KEY]) {
    const { result } = await sidecar({ signing: signing(key) });
    assert.equal(result.status, "OK", JSON.stringify(result));
  }
  assert.deepEqual(receiver.state.calls.map((call) => call.result.ok), [true, true]);
});

test("a retry signs again: fresh timestamp, and it still verifies", wire, async () => {
  reset();
  await sidecar({ signing: signing() });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await sidecar({ signing: signing() });
  const [first, second] = receiver.state.calls;
  assert.equal(first.result.ok && second.result.ok, true);
  assert.notEqual(first.headers["x-hmac-timestamp"], second.headers["x-hmac-timestamp"]);
  assert.notEqual(first.headers["x-hmac-signature"], second.headers["x-hmac-signature"]);
});

test("compression: a gzip frame verifies once decompressed", wire, async () => {
  // grpc-js hides grpc-encoding from handlers, so this receiver reads the raw frame.
  const grpc = require("@grpc/grpc-js");
  const protoLoader = require("@grpc/proto-loader");
  const frames = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => {
      const frame = Buffer.concat(chunks);
      const compressed = frame[0] === 1;
      const message = compressed ? gunzipSync(frame.subarray(5)) : frame.subarray(5);
      frames.push({ compressed, encoding: headers["grpc-encoding"], message, result: verify({
        headers, method: "Go", body: message, keysFor: () => [KEY], now: Date.now(), maxAgeMs: 60_000,
      }) });
      stream.respond({ ":status": 200, "content-type": "application/grpc+proto", "grpc-accept-encoding": "identity,gzip" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(Buffer.from([0, 0, 0, 0, 0]));
    });
  });
  const base = Number(process.env.PENGUIN_SIGNING_TEST_PORT ?? 0);
  await new Promise((resolve) => server.listen(base ? base + 1 : 0, "127.0.0.1", resolve));
  const definition = protoLoader.loadSync(join(here, "fixtures/demo-grpc/dist/protos/demo.proto"), { keepCase: true });
  const go = definition["demo.Demo"].Go;
  const body = go.requestSerialize({ nickname: "z".repeat(4096) });
  const client = new grpc.Client(`127.0.0.1:${server.address().port}`, grpc.credentials.createInsecure(), {
    "grpc.default_compression_algorithm": grpc.compressionAlgorithms.gzip,
  });
  const send = () =>
    new Promise((resolve, reject) => {
      const timestamp = String(Date.now());
      const { signature } = signBytes(crypto, { secret: KEY, requesterId: REQUESTER, timestamp, method: "Go", body });
      const metadata = new grpc.Metadata();
      metadata.set("x-requester-id", REQUESTER);
      metadata.set("x-hmac-timestamp", timestamp);
      metadata.set("x-hmac-signature", signature);
      client.makeUnaryRequest(go.path, (b) => b, go.responseDeserialize, body, metadata, (err) => (err ? reject(err) : resolve()));
    });
  // grpc-js compresses only once it has seen what the server accepts.
  await send();
  await send();
  client.close();
  server.close();
  const last = frames.at(-1);
  assert.equal(last.compressed, true, "the second call really was compressed");
  assert.equal(last.encoding, "gzip");
  assert.equal(last.result.ok, true);
  assert.deepEqual(last.message, Buffer.from(body));
});

// --- Blocked, never silently unsigned ----------------------------------------------

test("a stream method is refused before anything is sent", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing(), servicePath: "/penguin.stream/penguin.stream.StreamDemo/Watch" });
  assert.match(result.error, /stream/i);
  assert.equal(result.signed, undefined);
  assert.equal(receiver.state.calls.length, 0);
});

test("a requester id that is not header-safe is refused before anything is sent", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing(KEY, "调用方") });
  assert.match(result.error, /requester id/i);
  assert.equal(result.signed, undefined);
  assert.equal(receiver.state.calls.length, 0);
});

for (const partial of [{ requesterId: REQUESTER }, { key: KEY }, {}]) {
  test(`incomplete signing input is refused: ${Object.keys(partial).join(",") || "empty"}`, wire, async () => {
    reset({ enforce: false });
    const { result } = await sidecar({ signing: partial });
    assert.ok(result.error, JSON.stringify(result));
    assert.equal(receiver.state.calls.length, 0);
  });
}

// gRPC-Web has no node child in Penguin (it runs in the app through the HTTP proxy): its refusal is tested where it
// happens, in src/workbench/client/penguinClientApi.test.ts ("signing on with gRPC-Web is refused, not sent unsigned").
test("signing on with sdk is refused, not sent unsigned", wire, async () => {
  reset({ enforce: false });
  const { result } = await sidecar({ protocol: "sdk", signing: signing() });
  assert.match(result.error, /gRPC/);
  assert.equal(result.signed, undefined);
  assert.equal(receiver.state.calls.length, 0);
});

// --- The key stays in ---------------------------------------------------------------

test("the key is not in output or sent: accepted, rejected, unreachable, unknown service", wire, async () => {
  const cases = [
    { signing: signing() },
    { signing: signing(OLD_KEY) },
    { signing: signing(), url: "http://127.0.0.1:1" },
    { signing: signing(), servicePath: "/demo/demo.Missing/Go" },
    { signing: signing(), servicePath: "/demo/demo.Demo/Missing" },
    { signing: signing(), body: JSON.stringify({ platform_id: "not a number" }) },
  ];
  for (const fields of cases) {
    reset({ keys: { [REQUESTER]: [KEY, OLD_KEY] } });
    const { stdout, stderr, result } = await sidecar(fields);
    for (const key of [KEY, OLD_KEY]) {
      assert.ok(!stdout.includes(key) && !stderr.includes(key) && !JSON.stringify(result).includes(key), JSON.stringify(fields.url ?? fields.servicePath ?? "base"));
    }
    for (const call of receiver.state.calls) assert.ok(!JSON.stringify(call.headers).includes(KEY));
  }
});

test("a receiver echoing every header it got echoes no key", wire, async () => {
  reset({ enforce: false, echo: true });
  const { result, stdout, stderr } = await sidecar({ signing: signing() });
  assert.equal(result.statusCode, 16, JSON.stringify(result));
  assert.match(result.body, /x-hmac-signature/, "the echo did come back");
  for (const text of [stdout, stderr, JSON.stringify(result)]) assert.ok(!text.includes(KEY));
});

// Plan §5: the key reaches the child on stdin only, never on a command line or in an environment.
test("while a signed call runs, no process on this machine shows the key in ps", wire, async () => {
  // Made at run time: a literal would sit in the command line of whoever runs this test.
  const KEY_MARKER = crypto.randomBytes(32).toString("hex");
  reset({ keys: { [REQUESTER]: [KEY_MARKER] }, delayMs: 1500 });
  const ps = (args) => spawnSync("/bin/ps", args, { encoding: "utf8" }).stdout;
  let child;
  let scan = null;
  receiver.state.onCall = async () => {
    // The request is on the wire and the child is waiting for its answer.
    scan = {
      argv: ps(["-ww", "-o", "command=", "-p", String(child.pid)]).trim(),
      hits: (ps(["-axww", "-o", "pid=,command="]) + ps(["-axeww", "-o", "pid=,command="])).split("\n").filter((line) => line.includes(KEY_MARKER)),
    };
  };
  const { result } = await sidecar({ signing: signing(KEY_MARKER) }, (spawned) => { child = spawned; });
  assert.equal(result.status, "OK", JSON.stringify(result));
  assert.equal(result.signed, true);
  assert.ok(scan, "the scan ran while the call was open");
  assert.equal(scan.argv, `${process.execPath} -`);
  assert.deepEqual(scan.hits, [], "the key is visible in ps");
  // Control: the same scan does see a marker that is on a command line.
  const control = spawn("/bin/sh", ["-c", `sleep 5; : ${KEY_MARKER}`]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const seen = ps(["-axww", "-o", "pid=,command="]).includes(KEY_MARKER);
  control.kill();
  assert.ok(seen, "scan self-check failed: an argv marker was not detected");
});

// Expected values from the signing lines of the working Go client, run once with these made-up inputs.
const GO_KEY = "0123456789abcdef".repeat(4);
for (const [requesterId, timestamp, path, body, signature] of [
  ["admin", "1753305600000", "/payment.PaymentService/Credit", [0x0a, 0x03, 0x6e, 0x65, 0x6f], "v1:309759b4ce2349d798101fa203592dd1078634e81caa0201147ca1235f832b2a"],
  ["admin", "1753305600000", "/auth.AuthService/CreatePlayer", [], "v1:d5ba86dc2386e756f51891d945453a9526afb4860093ca190d8f8115fd41c1dd"],
  ["调用方", "1", "/a.B/接口", [0xff, 0x00], "v1:a95cddae6b1ca265193e35c3462020160ef68e88f88ee5ff425fdaa6d47201cb"],
]) {
  test(`same as the Go client: ${path}`, () => {
    const out = signBytes(crypto, { secret: GO_KEY, requesterId, timestamp, method: path.split("/").pop(), body: Buffer.from(body) });
    assert.equal(out.signature, signature);
  });
}

// Independent of signBytes: the HMAC by hand, once, so a bug in the shared helper shows.
test("the basic vector by hand", () => {
  const { secret, canonical, signature } = vectors.sign[0];
  assert.equal(`v1:${createHmac("sha256", secret).update(canonical, "utf8").digest("hex")}`, signature);
});

// The Client's 「请求详情」: the record says every header the call put on the wire, signing included, as received.
test("the wire record lists the headers the receiver got, the transport ones, and the trailers", wire, async () => {
  reset();
  const { result } = await sidecar({ signing: signing(), metadata: [{ key: "platform-id", value: "8", enabled: true }] });
  assert.equal(result.status, "OK");
  const sent = Object.fromEntries(result.wire.request.map((h) => [h.name, h.value]));
  const got = receiver.state.calls.at(-1).headers;
  for (const name of ["platform-id", "x-requester-id", "x-hmac-timestamp", "x-hmac-signature"]) assert.equal(sent[name], got[name], name);
  assert.equal(sent[":path"], "/demo.Demo/Go");
  assert.equal(sent["content-type"], "application/grpc");
  assert.match(sent["user-agent"], /^grpc-node-js\/\d/);
  assert.equal(result.wire.url, `http://127.0.0.1:${receiver.port}/demo.Demo/Go`);
  assert.deepEqual(result.wire.trailers.find((h) => h.name === "grpc-status"), { name: "grpc-status", value: "0" });
});
