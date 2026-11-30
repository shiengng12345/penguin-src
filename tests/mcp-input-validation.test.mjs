import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

async function load() {
  const source = await readFile(new URL("../packages/mcp/src/mcp-input-validation.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}

const { serviceNameMatches, validateCompareEnvironmentNames, serviceCallability } = await load();

test("service short and full names match case-insensitively", () => {
  const service = { name: "BackendService", fullName: "example.backend.BackendService" };
  assert.equal(serviceNameMatches(service, "backendservice"), true);
  assert.equal(serviceNameMatches(service, "EXAMPLE.BACKEND.BACKENDSERVICE"), true);
  assert.equal(serviceNameMatches(service, "OtherService"), false);
});

test("compare environments requires at least two names", () => {
  assert.throws(() => validateCompareEnvironmentNames(["QAT"]), (error) => error.code === "INVALID_ARGS" && /at least two/i.test(error.message));
  assert.throws(() => validateCompareEnvironmentNames(undefined), (error) => error.code === "INVALID_ARGS");
  assert.doesNotThrow(() => validateCompareEnvironmentNames(["QAT", "UAT"]));
});

test("health service is visible but explicitly not gateway-routable", () => {
  assert.deepEqual(serviceCallability("grpc.health.v1.Health"), {
    routable: false,
    reason: "gateway does not route grpc.health.v1.Health",
  });
  assert.deepEqual(serviceCallability("promotion.v2.FrontendService"), { routable: true });
});

test("call_method signs only through the app, and never sends a malformed signing request unsigned", async () => {
  const mod = await load();
  for (const hmac of [true, "yes", 1, {}, { variable: "TOKEN" }, { variable: "HMAC_A_KEY", key: "x" }, { variable: "HMAC_A_KEY", service: " " }, []]) {
    assert.throws(() => mod.signingRequest(hmac), (error) => error.message === mod.MCP_SIGNING_REFUSAL, JSON.stringify(hmac));
  }
  for (const hmac of [undefined, false]) assert.equal(mod.signingRequest(hmac), undefined);
  assert.deepEqual(mod.signingRequest({ variable: "HMAC_PAY_KEY" }), { variable: "HMAC_PAY_KEY" });
  assert.deepEqual(mod.signingRequest({ variable: "old_hmac_key", service: " svc " }), { variable: "old_hmac_key", service: "svc" });
  assert.match(mod.MCP_SIGNING_REFUSAL, /only inside the Penguin app/);
  assert.match(mod.MCP_SIGNING_REFUSAL, /Nothing was sent\.$/);
});

// Fake package data only: GetPlayerProfileByJwt lives in two services, as it does on the real player packages.
const svc = (fullName, ...methods) => ({ name: fullName.split(".").pop(), fullName, methods: methods.map((name) => ({ name })) });
const PLAYER = { packageName: "@snsoft/player-grpc-web", services: [svc("player.PlayerService", "GetPlayerProfileByJwt", "GetBalance"), svc("player.FrontendPlayerService", "GetPlayerProfileByJwt")] };
const OTHER = { packageName: "@snsoft/other-grpc-web", services: [svc("a.PlayerService", "Ping"), svc("b.PlayerService", "Ping")] };
const BOTH = [
  { packageName: "@snsoft/player-grpc-web", serviceName: "player.PlayerService", method: "GetPlayerProfileByJwt" },
  { packageName: "@snsoft/player-grpc-web", serviceName: "player.FrontendPlayerService", method: "GetPlayerProfileByJwt" },
];

function assertAmbiguous(fn, candidates) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, "AMBIGUOUS_METHOD");
    assert.deepEqual(error.details.candidates, candidates);
    for (const c of candidates) assert.ok(error.message.includes(JSON.stringify(c)), error.message);
    assert.match(error.message, /pass packageName and serviceName/i);
    assert.match(error.remediation, /packageName and serviceName/);
    return true;
  });
}

test("a method name in more than one service errors with every {packageName, serviceName, method}", async () => {
  const { findMethodTarget } = await load();
  assertAmbiguous(() => findMethodTarget([PLAYER], "GetPlayerProfileByJwt"), BOTH);
  // across packages, as call_method discovers with no packageName
  const elsewhere = { packageName: "@snsoft/front-grpc-web", services: [svc("front.Frontend", "getPlayerProfileByJwt")] };
  assertAmbiguous(() => findMethodTarget([PLAYER, elsewhere], "getplayerprofilebyjwt"), [...BOTH, { packageName: "@snsoft/front-grpc-web", serviceName: "front.Frontend", method: "getPlayerProfileByJwt" }]);
  // a short service name two proto packages share is ambiguous too (it used to silently pick the first)
  assertAmbiguous(() => findMethodTarget([OTHER], "Ping", "PlayerService"), [
    { packageName: "@snsoft/other-grpc-web", serviceName: "a.PlayerService", method: "Ping" },
    { packageName: "@snsoft/other-grpc-web", serviceName: "b.PlayerService", method: "Ping" },
  ]);
});

test("an exact single match still resolves, and no match is undefined", async () => {
  const { findMethodTarget } = await load();
  assert.deepEqual(findMethodTarget([PLAYER], "GetPlayerProfileByJwt", "player.FrontendPlayerService"), BOTH[1]);
  assert.deepEqual(findMethodTarget([PLAYER, OTHER], "getPlayerProfileByJwt", "PlayerService"), BOTH[0]);
  assert.deepEqual(findMethodTarget([PLAYER, OTHER], "GetBalance"), { packageName: "@snsoft/player-grpc-web", serviceName: "player.PlayerService", method: "GetBalance" });
  assert.deepEqual(findMethodTarget([OTHER], "Ping", "a.PlayerService"), { packageName: "@snsoft/other-grpc-web", serviceName: "a.PlayerService", method: "Ping" });
  assert.equal(findMethodTarget([PLAYER], "Missing"), undefined);
});

test("the same service parsed twice (a _connect.d.ts in dist/cjs and dist/esm) is one candidate, not ambiguous", async () => {
  const { findMethodTarget } = await load();
  const dup = { packageName: "@snsoft/dup", services: [svc("dup.DupService", "Ping"), svc("dup.DupService", "Ping")] };
  const one = { packageName: "@snsoft/dup", serviceName: "dup.DupService", method: "Ping" };
  assert.deepEqual(findMethodTarget([dup], "Ping", "dup.DupService"), one);
  assert.deepEqual(findMethodTarget([dup], "Ping"), one);
});

test("tool argument check: null and an object option's false mean not given; wrong input is INVALID_ARGS", async () => {
  const { validateToolArgs } = await load();
  const schema = { required: ["methodName"], properties: { methodName: { type: "string", maxLength: 5 }, hmac: { type: "object" }, protocol: { type: "string", enum: ["grpc"] } } };
  assert.doesNotThrow(() => validateToolArgs("t", schema, { methodName: "Ping", hmac: false, protocol: null }));
  assert.throws(() => validateToolArgs("t", schema, { methodName: "Ping", hmac: true }), (e) => e.code === "INVALID_ARGS" && /hmac/.test(e.message));
  assert.throws(() => validateToolArgs("t", schema, { method: "Ping" }), (e) => e.code === "INVALID_ARGS" && /methodName/.test(e.message) && /`method`/.test(e.message));
  assert.throws(() => validateToolArgs("t", schema, { methodName: "TooLong" }), (e) => /at most 5/.test(e.message));
  assert.throws(() => validateToolArgs("t", schema, { methodName: "Ping", protocol: "soap" }), (e) => /one of grpc/.test(e.message));
});
