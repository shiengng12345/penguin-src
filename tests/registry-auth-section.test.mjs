import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// The package registry card lives in the Settings section itself (Client › 请求与套件): the old
// components/settings/RegistryAuthSection.tsx went with the redesign of 2026-11-25.
const SETTINGS_SECTION_URL = new URL(
  "../src/workbench/settings/sections/ModuleSections.tsx",
  import.meta.url,
);

test("the registry card is part of Client › 请求与套件, and the old component is gone", async () => {
  const source = await readFile(SETTINGS_SECTION_URL, "utf8");
  assert.match(source, /function RegistryCard\(\): ReactElement/);
  assert.match(source, /<RegistryCard \/>/);
  assert.doesNotMatch(source, /RegistryAuthSection/);
  await assert.rejects(readFile(new URL("../src/components/settings/RegistryAuthSection.tsx", import.meta.url), "utf8"));
});

test("the registry card reads the registry status when it opens", async () => {
  const source = await readFile(SETTINGS_SECTION_URL, "utf8");
  assert.match(source, /invoke<RegistryStatus>\('read_registry_npmrc_status'\)/);
});

test("the registry card saves the address and the credentials together", async () => {
  const source = await readFile(SETTINGS_SECTION_URL, "utf8");
  assert.match(source, /invoke\('write_registry_npmrc', \{ registryUrl: draft\.url\.trim\(\), username: draft\.username, password: draft\.password \}\)/);
});

test("the registry card has an address field, with no text filled in or hinted", async () => {
  const source = await readFile(SETTINGS_SECTION_URL, "utf8");
  const card = source.slice(source.indexOf("function RegistryCard"), source.indexOf("export function ClientRequestsSection"));
  assert.match(card, /s\('registry\.address'\)/);
  // The product names no registry: nothing preset, no placeholder.
  assert.doesNotMatch(card, /placeholder=/);
  assert.doesNotMatch(card, /https?:\/\/[a-z]/);
});

test("the registry status carries the address, the user name and the password as stored", async () => {
  const source = await readFile(SETTINGS_SECTION_URL, "utf8");
  assert.match(source, /interface RegistryStatus \{[^}]*registry_url:\s*string\s*\|\s*null[^}]*password:\s*string\s*\|\s*null[^}]*\}/);
});

test("Settings hosts no Developer Mode", async () => {
  const source = (await Promise.all(["../src/workbench/settings/SettingsPage.tsx", "../src/workbench/settings/sections/GeneralSections.tsx", "../src/workbench/settings/sections/ModuleSections.tsx"]
    .map((path) => readFile(new URL(path, import.meta.url), "utf8")))).join("\n");
  // There is no Developer Mode any more: everyone sees the same Settings.
  assert.doesNotMatch(source, /DeveloperModeSection/);
  assert.doesNotMatch(source, /DeveloperModeModal/);
});

test("App has no Developer Mode: no hidden Cmd+G gesture, no unlock modal", async () => {
  const app = await readFile(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(app, /DeveloperModeModal|setDevModalOpen|down\.has\("g"\)/);
});
