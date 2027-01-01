# fixtures/capabilities: answers of the Tauri command `ops_capabilities`

Not a platform answer: what Penguin's own capability table (`src/ops/platform/capability.rs`) answers for each kind
of place. Written by Rust, never by hand:

    UPDATE_CAPABILITY_FIXTURE=1 cargo test --lib the_fixture_the_pages_are_tested_against

The test `the_fixture_the_pages_are_tested_against_is_what_ops_capabilities_answers` fails when the file is stale.
The UI's tests (`src/workbench/vault/platformRoute.test.tsx`) and the screenshot harness (`e2e/sticky/harness.tsx`)
read it, so the numbers, groups and item ids they draw are the table's, and the test that every item has its name
in both languages compares against the real ids.

`places.json` holds one answer per kind of place (made-up place `alpha` × `qat`, linked to 平台环境
`alpha / alpha-shop / qat`). Rust decides each system by itself, so a place set up any other way (Vault 直连 and
Argo CD 经过平台, one direct connection saved and not the other) is two of these, one system from each
(`src/test/capability-fixtures.ts` `capabilitiesAt`):

| Key | Vault and Argo CD | Direct connections saved | Token |
|---|---|---|---|
| `direct` | 直连 | both | may do everything |
| `both` | 经过平台 | both | may do everything |
| `platformOnly` | 经过平台 | none | may do everything |
| `viewOnly` | 经过平台 | none | reads only at this 平台环境 (`viewOnly: true`) |
| `expired` | 经过平台 | both | expired |
| `expiredOnly` | 经过平台 | none | expired |
| `rejected` | 经过平台 | both | refused by the platform (401 before its end) |
| `rejectedOnly` | 经过平台 | none | refused by the platform (401 before its end) |
