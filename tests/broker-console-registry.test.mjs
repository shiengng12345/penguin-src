import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ADMIN_OPERATION_IDS, ADMIN_OPERATION_LOAD_CLASS } from "@penguin/broker-contracts";

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "../src-tauri/tests/fixtures/broker/admin-operation-registry.json"),
    "utf8",
  ),
);

test("TypeScript operation ids equal the Rust registry fixture", () => {
  assert.deepEqual([...ADMIN_OPERATION_IDS].sort(), fixture.map((row) => row.id).sort());
});

test("TypeScript load classes equal the Rust registry fixture", () => {
  for (const row of fixture) {
    assert.equal(ADMIN_OPERATION_LOAD_CLASS[row.id], row.loadClass, row.id);
  }
});
