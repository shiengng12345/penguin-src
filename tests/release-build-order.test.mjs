import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

test("release build compiles api-doc-generator before its consumers", () => {
  const build = packageJson.scripts.build;
  const generator = build.indexOf("@penguin/api-doc-generator build");
  const cli = build.indexOf("@penguin/cli build");
  const bundle = build.indexOf("pnpm runtime:bundle");
  assert.notEqual(generator, -1);
  assert.notEqual(cli, -1);
  assert.ok(generator < cli);
  assert.ok(cli < bundle, "the CLI is compiled before the runtime bundle that packs it");
});
