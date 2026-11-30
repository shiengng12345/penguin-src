// A receiver written from the request-signing SPEC (§3, §5, §6) only: it shares
// no code with the sidecar script or @penguin/core, so agreement between them
// means something. It uses the @grpc/grpc-js Penguin installs for native gRPC.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export const GRPC_MODULES = join(homedir(), ".penguin", "grpc", "node_modules");
const require = createRequire(join(GRPC_MODULES, "noop.js"));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const field = (value) => `${Buffer.byteLength(value, "utf8")}:${value}`;

// SPEC §6, in its order. Never throws; `method` and `body` are the receiver's own.
export function verify({ headers, method, body, keysFor, now, maxAgeMs }) {
  const requesterId = headers["x-requester-id"];
  const timestamp = headers["x-hmac-timestamp"];
  const signature = headers["x-hmac-signature"];
  if (!requesterId || !timestamp || !signature) return { ok: false, reason: "MISSING_HEADER" };
  if (!/^v1:[0-9a-f]{64}$/.test(signature) || !/^[0-9]+$/.test(timestamp)) return { ok: false, reason: "BAD_FORMAT" };
  const keys = keysFor(requesterId) ?? [];
  if (keys.length === 0) return { ok: false, reason: "UNKNOWN_REQUESTER" };
  if (maxAgeMs !== null && Math.abs(now - Number(timestamp)) > maxAgeMs) return { ok: false, reason: "TIMESTAMP_EXPIRED" };
  const canonical = [requesterId, timestamp, method, sha256(body)].map(field).join("\n");
  const given = Buffer.from(signature);
  for (const key of keys) {
    const expected = Buffer.from(`v1:${createHmac("sha256", key).update(canonical, "utf8").digest("hex")}`);
    if (timingSafeEqual(expected, given)) return { ok: true, requesterId };
  }
  return { ok: false, reason: "SIGNATURE_MISMATCH" };
}

// Res{balance = 42}. Handlers see the bytes as received: never re-serialized (§5.1 rule 2).
const REPLY = Buffer.from([0x10, 0x2a]);
const identity = (bytes) => bytes;

export async function startReceiver(port) {
  const grpc = require("@grpc/grpc-js");
  const state = {
    keys: {},
    enforce: true,
    maxAgeMs: 60_000,
    clock: () => Date.now(),
    calls: [],
    echo: false,
    // Holds each answer this long (a running call, for the ps check).
    delayMs: 0,
    onCall: null,
  };
  const server = new grpc.Server();
  server.addService(
    {
      Go: {
        path: "/demo.Demo/Go",
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      },
    },
    {
      async Go(call, callback) {
        const headers = {};
        for (const [name, value] of Object.entries(call.metadata.getMap())) headers[name] = String(value);
        const result = verify({
          headers,
          method: "Go",
          body: call.request,
          keysFor: (id) => state.keys[id],
          now: state.clock(),
          maxAgeMs: state.maxAgeMs,
        });
        state.calls.push({ headers, body: call.request, result });
        if (state.onCall) await state.onCall();
        if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
        if (state.echo) {
          callback({ code: grpc.status.UNAUTHENTICATED, details: JSON.stringify(headers) });
          return;
        }
        if (!result.ok && state.enforce) {
          callback({ code: grpc.status.UNAUTHENTICATED, details: `HMAC verification failed: ${result.reason}` });
          return;
        }
        callback(null, REPLY);
      },
    },
  );
  const bound = await new Promise((resolve, reject) => {
    server.bindAsync(`127.0.0.1:${port}`, grpc.ServerCredentials.createInsecure(), (error, value) =>
      error ? reject(error) : resolve(value),
    );
  });
  return { state, port: bound, stop: () => server.forceShutdown() };
}
