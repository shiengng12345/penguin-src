import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

async function loadConfigSyncModule() {
  const source = await readFile(new URL("../src/lib/config-sync.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const encoded = Buffer.from(outputText).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const localQat = {
  id: "local-qat",
  name: "QAT",
  color: "pink",
  variables: [
    { key: "URL", value: "https://local.example.test" },
    { key: "TOKEN", value: "local-token" },
  ],
};

const remoteQat = {
  name: "QAT",
  color: "blue",
  variables: {
    URL: "https://remote.example.test",
    TOKEN: "remote-token",
  },
};

const remoteUat = {
  name: "UAT",
  color: "amber",
  variables: {
    URL: "https://uat.example.test",
    TOKEN: "",
    X_ENV_TAG: "UAT",
  },
};

test("safe config merge adds missing remote environments without overwriting local ones", async () => {
  const { mergeConfigEnvironments } = await loadConfigSyncModule();

  const result = mergeConfigEnvironments([localQat], [remoteQat, remoteUat], "grpc-web");

  assert.equal(result.environments.length, 2);
  assert.deepEqual(result.added, ["UAT"]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.conflicts.map((item) => item.name), ["QAT"]);
  assert.equal(result.environments[0].id, "local-qat");
  assert.equal(result.environments[0].color, "pink");
  assert.deepEqual(result.environments[0].variables, localQat.variables);
  assert.equal(result.environments[1].id, "remote-grpc-web-uat");
  assert.deepEqual(result.environments[1].variables, [
    { key: "URL", value: "https://uat.example.test" },
    { key: "TOKEN", value: "" },
    { key: "X_ENV_TAG", value: "UAT" },
  ]);
});

test("safe config merge skips same-name environments when variables already match", async () => {
  const { mergeConfigEnvironments } = await loadConfigSyncModule();
  const localMatchingRemote = {
    id: "local-uat",
    name: "UAT",
    color: "orange",
    variables: [
      { key: "TOKEN", value: "" },
      { key: "X_ENV_TAG", value: "UAT" },
      { key: "URL", value: "https://uat.example.test" },
    ],
  };

  const result = mergeConfigEnvironments([localMatchingRemote], [remoteUat], "grpc-web");

  assert.equal(result.environments.length, 1);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.skipped, ["UAT"]);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.environments[0].color, "orange");
});

test("safe config merge never deletes local environments missing from remote config", async () => {
  const { mergeConfigEnvironments } = await loadConfigSyncModule();

  const result = mergeConfigEnvironments([localQat], [], "grpc-web");

  assert.deepEqual(result.environments, [localQat]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.conflicts, []);
});

test("remote config parser rejects non-object top-level JSON", async () => {
  const { parseConfig } = await loadConfigSyncModule();

  assert.deepEqual(parseConfig(JSON.stringify([{ "grpc-web": { environments: [remoteUat] } }])), {});
  assert.deepEqual(parseConfig(JSON.stringify(null)), {});
});

test("remote config environments filter malformed entries before merge", async () => {
  const { configEnvsForProtocol, mergeConfigEnvironments } = await loadConfigSyncModule();
  const config = {
    "grpc-web": {
      environments: [
        remoteUat,
        { color: "red", variables: { URL: "https://missing-name.example.test" } },
        { name: "   ", variables: { URL: "https://blank-name.example.test" } },
        { name: "Bad Variables", variables: "URL=https://bad-vars.example.test" },
      ],
    },
  };

  const envs = configEnvsForProtocol(config, "grpc-web");
  const result = mergeConfigEnvironments([], envs, "grpc-web");

  assert.deepEqual(envs, [remoteUat]);
  assert.deepEqual(result.added, ["UAT"]);
  assert.equal(result.environments.length, 1);
});

test("startup pre-fills nothing and still releases the initial send gate", async () => {
  const source = await readFile(new URL("../src/hooks/useEnvironments.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /read_config|mergeConfigEnvironments|mergeSharedSites/);
  assert.match(source, /configSynced:\s*true/);
});

test("remote config carries sites, and the same environment name on another site stays its own", async () => {
  const sync = await loadConfigSyncModule();
  assert.deepEqual(sync.configSites({ sites: [{ key: "CP", environments: [{ env: "QAT", vaultUrl: "http://v" }, { env: "x y" }] }, { key: "-bad" }] }), [
    { key: "CP", environments: [{ env: "QAT", vaultUrl: "http://v", argoUrl: null }] },
  ]);
  const merged = sync.mergeConfigEnvironments([{ id: "a", name: "QAT", color: "green", variables: [] }], [{ name: "QAT", site: "CP", variables: {} }], "grpc");
  assert.deepEqual(merged.added, ["QAT"]);
  assert.equal(merged.environments[1].site, "CP");
  // A site that is not one plain word is not an environment of the config.
  assert.deepEqual(sync.configEnvsForProtocol({ grpc: { environments: [{ name: "QAT", site: "C P" }] } }, "grpc"), []);
});

test("remote config never imports a request-signing key", async () => {
  const sync = await loadConfigSyncModule();
  const env = sync.configEnvToEnvironment({
    name: "QAT",
    variables: {
      URL: "https://qat",
      HMAC_PAYMENT_SERVICE: "payment",
      HMAC_PAYMENT_KEY: "a".repeat(64),
      hmac_admin_key: "b".repeat(64),
      " PAYMENT_HMAC_KEY ": "c".repeat(64),
      TOKEN: "kept",
    },
  }, "grpc");
  assert.deepEqual(env.variables, [
    { key: "URL", value: "https://qat" },
    { key: "HMAC_PAYMENT_SERVICE", value: "payment" },
    { key: "TOKEN", value: "kept" },
  ]);
  const merged = sync.mergeConfigEnvironments([], [{ name: "UAT", variables: { HMAC_X_KEY: "d".repeat(64) } }], "grpc");
  assert.deepEqual(merged.environments[0].variables, []);
});
