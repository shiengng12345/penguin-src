import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

// The desktop app's CSP has no 'unsafe-eval'. The proto parser must resolve nested messages, maps and
// enums without protobufjs generating code from strings, so it is run here with that disallowed.
const PROBE = `
const { parseProtoContent } = await import(${JSON.stringify(new URL("../packages/core/dist/index.js", import.meta.url).href)});
const content = 'syntax = "proto3"; package a; enum Kind { K0 = 0; K1 = 1; }' +
  ' message Inner { string id = 1; } message Req { Inner inner = 1; repeated Inner many = 2; map<string, Inner> m = 3; Kind kind = 4; }' +
  ' service S { rpc Get (Req) returns (Inner); }';
const [service] = parseProtoContent([{ name: "a.proto", content }]);
process.stdout.write(JSON.stringify(service.methods[0].requestFields));
`;

test("proto parsing resolves nested types with code generation from strings disallowed", () => {
  const out = execFileSync(process.execPath, ["--disallow-code-generation-from-strings", "--input-type=module", "-e", PROBE], { encoding: "utf8" });
  const fields = Object.fromEntries(JSON.parse(out).map((field) => [field.name, field]));
  assert.deepEqual(fields.inner.fields.map((field) => field.name), ["id"]);
  assert.equal(fields.inner.presence, "optional");
  assert.deepEqual(fields.many.fields.map((field) => field.name), ["id"]);
  assert.deepEqual(fields.m.map.valueFields.map((field) => field.name), ["id"]);
  assert.deepEqual(fields.kind.enumValues, ["K0", "K1"]);
});
