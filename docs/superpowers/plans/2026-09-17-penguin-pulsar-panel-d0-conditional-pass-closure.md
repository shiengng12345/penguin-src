# Penguin Pulsar Panel D0 Conditional-Pass Closure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Turn the current D0 / Stage 0 `CONDITIONAL PASS` into an evidence-strong, unambiguous gate without claiming that product Phase A is complete.

**Architecture:** Keep D0 limited to compliance fixes and the isolated JWT + TLS broker fixture. Harden the gate so every recorded cleanup/restoration failure produces a non-zero exit, strengthen the direct TLS fixture assertions with observable error classification, and correct the capability/documentation contracts so reachability is never presented as write permission. Existing Phase A external gates remain separate and open; external Pulsar is currently deferred pending SRE whitelist, as acknowledged by the user.

**Tech Stack:** Node.js `node:test`, Rust/Tokio, `pulsar` 6.9, Tauri IPC serde contracts, React/Vitest, Docker Compose, macOS Keychain runtime test.

**Spec:** `docs/superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md` and `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md`

## Global Constraints

- D0 / Stage 0 is the scope; do not use this plan to close product Phase A, Phase B, or the old Console GUI gate.
- Do not create, delete, or modify topics on the user's `pulsar` business broker except the existing broker gate's isolated `broker-sim-*` fixtures; compare against the live baseline before and after.
- Run secure-fixture and cargo work serially; never run the open `pulsar` broker and `broker-pulsar-secure` simultaneously. The canonical gate must sequence open-only capability checks, secure-only capability checks, and restore the open broker before cargo/DLQ work. Stop `broker-pulsar-secure` after the final secure evidence run.
- Keep Rust as the only outbound Pulsar boundary and keep plaintext credentials out of DTOs, logs, SQLite, URLs, and Git.
- Preserve the full test standard: backend, frontend, contract, IPC/DB, security, real fixture, cleanup, typecheck, build, and static checks all need current evidence.
- Do not commit, push, tag, publish, or alter release workflows without explicit user approval.
- If a gate cannot prove a behavior, report it as `Not run` or `Evidence weak`; never silently downgrade the assertion.

## Evidence Baseline and Non-Goals

Current evidence already exists for the implementation of the five large-integer fields, test-only `read_without_ack`, and the API allowlist. The reviewers did not see all of those source files in their narrow review scopes; this plan adds direct references and keeps the implementation unless a verification command disproves it.

This plan does not add Schema support, Producer permission probing, Proxy/Lookup/SASE integration, in-flight Producer reconnect, process-crash recovery, or other target-OS testing. Those remain Phase A gates.

## File Map

- Create `scripts/broker-phase0-gate-logic.mjs`: pure gate-result validation with no Docker or network side effects.
- Modify `scripts/broker-phase0-gate.mjs` first, then make `scripts/broker-d0-gate.mjs` the canonical D0 entry point and retain a compatibility shim only if existing callers require it.
- Create `tests/broker-phase0-gate-logic.test.mjs`: deterministic tests proving recorded cleanup/restoration failures cannot produce a passing gate.
- Modify `src-tauri/tests/broker_secure_tls.rs`: capture the Pulsar crate's specific TLS/auth log cause while preserving the no-Producer/no-Consumer boundary.
- Modify `src-tauri/src/broker/capability.rs`, `packages/broker-contracts/src/capability.ts`, connection command DTOs, and capability tests: separate binary reachability from measured Producer permission.
- Modify `src-tauri/tests/broker_capability_discovery.rs` and affected UI contract tests for the corrected capability semantics.
- Modify `docs/superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md`, `docs/pulsar-panel-progress.md`, `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md`, and `docs/api-allowlist.md` so current evidence and historical plans cannot contradict one another.

---

### Task 1: Make the D0 gate fail closed on cleanup and broker-restoration errors

**Files:**

- Create: `scripts/broker-phase0-gate-logic.mjs`
- Create: `tests/broker-phase0-gate-logic.test.mjs`
- Modify: `scripts/broker-phase0-gate.mjs`

**Interfaces:**

- Produce `failedGateResults(results) -> Array<{name: string, ok: false, detail: string | null}>`.
- Produce `assertNoRecordedGateFailures(results) -> void`; throw a message containing every failed gate name and detail.
- The executable gate must call this assertion after its `finally` cleanup and before printing `broker:gate PASSED`.

- [ ] **Step 1: Write the failing pure logic tests.**

```js
import assert from "node:assert/strict";
import test from "node:test";
import { assertNoRecordedGateFailures, failedGateResults } from "../scripts/broker-phase0-gate-logic.mjs";

test("a clean result set is accepted", () => {
  assert.deepEqual(failedGateResults([{ name: "restore", ok: true, detail: null }]), []);
  assert.doesNotThrow(() => assertNoRecordedGateFailures([{ name: "restore", ok: true, detail: null }]));
});

test("a secure-broker restore failure is a gate failure", () => {
  const results = [{ name: "restore broker-pulsar-secure", ok: false, detail: "docker start failed" }];
  assert.deepEqual(failedGateResults(results), results);
  assert.throws(
    () => assertNoRecordedGateFailures(results),
    /restore broker-pulsar-secure.*docker start failed/
  );
});

test("a fixture cleanup failure is not hidden by a matching final topic list", () => {
  const results = [{ name: "delete broker-sim-source", ok: false, detail: "HTTP 500" }];
  assert.throws(() => assertNoRecordedGateFailures(results), /delete broker-sim-source/);
});
```

- [ ] **Step 2: Run the focused test and confirm it fails because the helper does not exist.**

Run: `rtk proxy node --test tests/broker-phase0-gate-logic.test.mjs`

Expected: FAIL with an import/module-not-found error.

- [ ] **Step 3: Implement the pure helper.**

```js
export function failedGateResults(results) {
  return results.filter((result) => result.ok === false);
}

export function assertNoRecordedGateFailures(results) {
  const failures = failedGateResults(results);
  if (failures.length === 0) return;
  const detail = failures
    .map(({ name, detail: reason }) => `${name}: ${reason ?? "no detail"}`)
    .join("; ");
  throw new Error(`gate recorded failure(s): ${detail}`);
}
```

- [ ] **Step 4: Integrate the helper and stop swallowing cleanup failures.**

  - Import `assertNoRecordedGateFailures` into the executable gate.
  - Make `safeDeleteTopic` inspect the HTTP response: accept `2xx` and an already-absent `404`; throw for every other status or transport error.
  - Wrap each fixture delete in `try/catch` inside `finally` and call `record("delete <topic>", false, error.message)` on failure.
  - Keep the secure-container restore in `finally`, but after residue checking call `assertNoRecordedGateFailures(results)` before the success message.
  - Preserve the existing live baseline comparison; a matching topic list does not erase a failed cleanup or failed broker restore.

- [ ] **Step 5: Run the focused tests and static gate check.**

Run: `rtk proxy node --test tests/broker-phase0-gate-logic.test.mjs`

Expected: all focused tests pass.

Run: `rtk grep -n "assertNoRecordedGateFailures\|broker:gate PASSED\|restore" scripts/broker-phase0-gate.mjs scripts/broker-phase0-gate-logic.mjs`

Expected: the assertion is visibly executed before the success exit path.

---

### Task 2: Make D0 direct TLS negative evidence type-specific

**Files:**

- Modify: `src-tauri/tests/broker_secure_tls.rs`
- Test: `src-tauri/tests/broker_secure_tls.rs`

**Interfaces:**

- Keep the direct Pulsar-crate fixture tests handshake-only.
- Add a test-only log collector that exposes `clear_logs()` and `logs_contain(pattern)` without emitting credentials.
- Wrong CA and no CA must observe a TLS-specific log event; invalid JWT must observe an authentication-specific log event; timeout remains a distinct failure.

- [ ] **Step 1: Write the failing assertions against the current logger.**

For each negative test, clear the collector before `.build()` and add assertions after the `Ok(Err(_))` branch:

```rust
assert!(logs_contain("Tls("), "negative CA case was not classified as TLS: {logs:?}");
```

For the invalid-token case:

```rust
assert!(
    logs_contain("AuthenticationError"),
    "invalid token was not classified as authentication failure: {logs:?}"
);
```

Run: `rtk cargo test --test broker_secure_tls -- --ignored --nocapture --test-threads=1`

Expected before implementation: the new collector/assertion is unavailable or the current logger provides no inspectable entries.

- [ ] **Step 2: Implement serialized, in-memory log capture.**

  - Keep `StderrLogger` output for diagnostics.
  - Add `OnceLock<Mutex<Vec<String>>>` for log records and a separate test mutex so the four tests do not clear one another's records while running.
  - In `log()`, append only the formatted level/message; never append token contents or full connection configuration.
  - Add `clear_logs()` and `logs_contain()` helpers.
  - Acquire the test mutex for each test before clearing and hold it through the handshake assertion.

- [ ] **Step 3: Run the direct secure suite serially.**

Run: `rtk cargo test --test broker_secure_tls -- --ignored --nocapture --test-threads=1`

Expected: `4 passed`; output shows TLS-specific negative observations for wrong/no CA and authentication-specific observation for invalid JWT.

- [ ] **Step 4: Preserve the stronger shipped-adapter evidence.**

Run: `rtk cargo test --test broker_phase_a_binary -- --ignored --nocapture`

Expected: the typed `BinaryError::Tls` / `BinaryError::Authentication` assertions remain passing; this suite remains supplemental Phase A evidence and is not used to rename Phase A as complete.

---

### Task 3: Correct the capability contract so reachability is not Producer permission

**Files:**

- Modify: `src-tauri/src/broker/capability.rs`
- Modify: `packages/broker-contracts/src/capability.ts`
- Modify: `src-tauri/src/broker/commands/connection.rs` if the IPC default snapshot needs the new field
- Modify: `src-tauri/tests/broker_capability_discovery.rs`
- Modify: `src/components/broker/__tests__/ConnectionTable.test.tsx` if the UI renders the capability row

**Interfaces:**

- Add `canProduceProbed` / `can_produce_probed: bool` with the same semantics as `canWriteProbed`.
- `binaryProtocolReachable` remains the measured handshake result.
- During D0, `canProduce` / `can_produce` must be `false` and `canProduceProbed` / `can_produce_probed` must be `false`, with a warning that Producer permission was not measured.
- Do not add a write probe or Producer creation to capability discovery.

- [ ] **Step 1: Add a failing contract test.**

Update the successful-read capability test to assert the honest state:

```rust
assert!(snapshot.binary_protocol_reachable);
assert!(!snapshot.can_produce);
assert!(!snapshot.can_produce_probed);
assert!(snapshot.warnings.iter().any(|warning| warning.contains("produce")));
```

Run: `rtk cargo test --test broker_capability_discovery -- --ignored --nocapture`

Expected before implementation: the current snapshot sets `can_produce` equal to binary reachability, so the assertion fails.

- [ ] **Step 2: Update Rust and TypeScript contracts.**

  - Set `can_produce` to `false` in `discover_with_config`.
  - Add `can_produce_probed: false` and a stable warning such as `Producer permission was not measured; binary handshake reachability is not Producer authorization.`
  - Mirror the field as `canProduceProbed` in the broker contract and default IPC snapshot.
  - Update comments and any UI labels so “binary reachable” and “Producer permission not measured” are separate states.

- [ ] **Step 3: Update the frontend contract test.**

Assert that a successful binary handshake does not render “Producer permission granted”; it may render binary reachability and “not measured” for Producer permission.

Run: `rtk pnpm test:ui -- --run src/components/broker/__tests__/ConnectionTable.test.tsx`

Expected: focused UI tests pass with the corrected contract.

- [ ] **Step 4: Run backend capability tests again.**

Run: `rtk cargo test --test broker_capability_discovery -- --ignored --nocapture`

Expected: all selected capability tests pass, including Admin success/binary failure separation and the new honest Producer state.

---

### Task 4: Remove phase/document contradictions and add direct evidence pointers

**Files:**

- Create: `scripts/broker-d0-gate.mjs` by moving the canonical gate implementation
- Modify: `scripts/broker-phase0-gate.mjs` as a compatibility shim only if existing callers still use it
- Modify: `package.json` (`broker:gate` points to the canonical D0 script)
- Modify: `docs/superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md`
- Modify: `docs/pulsar-panel-progress.md`
- Modify: `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md`
- Modify: `docs/api-allowlist.md`

**Interfaces:**

- The canonical command name remains `pnpm broker:gate` for compatibility, but its output and source path explicitly say `D0 / Stage 0 gate`.
- Historical old Phase 0 remains linked as historical and is never used as the current D0 evidence source.

- [ ] **Step 1: Add a failing documentation consistency check.**

Add a Node test that reads the current conformance and Stage 0 documents and fails if any of these stale claims remain in the current sections:

```js
assert.doesNotMatch(conformance, /B-07.*❌.*违反/);
assert.doesNotMatch(conformance, /B-01.*binary::read_without_ack.*存在但/);
assert.match(stage0, /D0 \/ Stage 0/);
assert.match(gateScript, /D0 \/ Stage 0/);
```

Run: `rtk proxy node --test tests/broker-phase0-docs.test.mjs`

Expected before implementation: the stale conformance statements or old script header make the test fail.

- [ ] **Step 2: Make the gate naming explicit.**

  - Move the implementation to `scripts/broker-d0-gate.mjs`.
  - Change the `package.json` script to `node scripts/broker-d0-gate.mjs`.
  - If retaining the old path, replace its body with a short compatibility import and comment: “Compatibility path; canonical gate is D0 / Stage 0, not historical Phase 0.”
  - Update all current docs to link the canonical D0 path.

- [ ] **Step 3: Correct the conformance truth table.**

  - B-01: say `read_without_ack` is test-only and not compiled into the production lib; remove the stale “exists in lib / suggest moving it” wording.
  - B-07: mark the write-probe removal as satisfied and link the capability tests; do not leave the historical violation marker in the current conformance table.
  - Keep B-09/SASE and other Phase A environment items explicitly open.
  - Keep the old Phase 0 plan labelled historical.

- [ ] **Step 4: Add direct evidence references to the D0 gate table.**

  - D0-1: `admin_rest.rs` + `stats_tests.rs`.
  - D0-2: `capability.rs` + `broker_capability_discovery.rs`.
  - D0-3: `wire_u64.rs`, `stats_tests.rs`, `internal_stats.rs` tests, and `topic-detail.ts`.
  - D0-4: absence from `src-tauri/src/` plus test-only definition in `tests/broker_binary.rs`.
  - D0-5: `docs/api-allowlist.md` and its current source snapshot date.
  - D0-6: `broker_secure_tls.rs` with the new type-specific log assertions.

- [ ] **Step 5: Correct capability wording.**

Update progress/conformance text to say “binary handshake reachable; Producer permission not measured” rather than “can produce” when describing D0 capability discovery.

---

### Task 5: Execute the complete D0 closure matrix

**Files:**

- Verify only after the Task 4 lifecycle correction; the canonical gate source change required to resolve the no-overlap conflict is reviewed as a Task 4 fix round, not counted as new product scope.
- Update the current evidence tables in `docs/pulsar-panel-progress.md` and the Stage 0 plan only after commands finish.

- [ ] **Step 1: Confirm the open broker is running and leave the secure fixture stopped before the gate.**

Run:

```bash
rtk docker ps --format '{{.Names}} {{.Status}}'
rtk docker stop broker-pulsar-secure 2>/dev/null || true
```

Expected: open `pulsar` is running and `broker-pulsar-secure` is stopped. The canonical gate owns the sequential open/secure capability lifecycle.

- [ ] **Step 2: Run the gate and direct D0 secure evidence serially.**

```bash
rtk pnpm broker:gate
rtk docker start broker-pulsar-secure
rtk proxy sh -c 'deadline=$((SECONDS+60)); while [ "$SECONDS" -lt "$deadline" ]; do status=$(rtk proxy curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8081/admin/v2/brokers/version || true); if [ "$status" != "000" ]; then rtk proxy printf "secure-readiness=%s\n" "$status"; exit 0; fi; rtk proxy sleep 1; done; exit 1'
rtk cargo test --test broker_secure_tls -- --ignored --nocapture --test-threads=1
```

Expected: `broker:gate PASSED`, direct TLS suite `4 passed`, and no topic residue.

- [ ] **Step 3: Run the full backend and secure-store matrix.**

```bash
rtk cargo test --lib --tests
rtk cargo test --test broker_capability_discovery -- --ignored --nocapture
rtk cargo test --test broker_phase_a_binary -- --ignored --nocapture
rtk cargo test --lib system_keychain_round_trips_and_removes_a_temporary_item -- --ignored --nocapture
```

Expected: no failures; report ignored counts separately from passed tests.

- [ ] **Step 4: Run the full frontend/Node matrix.**

```bash
rtk pnpm test
rtk pnpm test:ui
rtk pnpm typecheck
rtk pnpm build
```

Expected: Node and UI tests exit 0, UI count recorded, typecheck has no errors, build exits 0. Existing chunk-size warnings are warnings, not evidence of failure.

- [ ] **Step 5: Stop the secure fixture and prove cleanup.**

```bash
rtk docker stop broker-pulsar-secure
rtk docker ps --format '{{.Names}} {{.Status}}'
rtk git diff --check
rtk proxy rustfmt --edition 2021 --check src-tauri/src/broker/adapters/pulsar/binary.rs src-tauri/tests/broker_phase_a_binary.rs src-tauri/src/rest/keychain.rs
```

Expected: secure fixture absent from the final Docker list, only pre-existing containers remain, diff check and targeted formatting pass.

### Task 5 remediation after the first live matrix

The first sequential live run found three bounded blockers before D0 closure can be reconsidered: two cache integration tests still assumed a historical 10-topic broker instead of comparing against the live baseline; the full Node suite attempted secure-only capability tests while the secure fixture was intentionally stopped; and the docs consistency test still required the pre-matrix `PENDING / NOT RUN` wording after the evidence table moved to `NOT SATISFIED`. Resolve and review these test/documentation blockers, then rerun the complete matrix. Do not relabel D0 as `PASS` from the canonical gate alone.

### Final whole-branch review remediation

The final read-only branch review found two safety gaps and several honesty gaps
that had to be fixed before retaining the D0 result:

- the canonical gate now owns an atomic cross-process lock and never removes a
  stale lock automatically;
- simulator topics and subscriptions use a run-scoped prefix, are checked for
  collision before any write, and cleanup only deletes resources owned by that
  run;
- the DLQ proof waits for bounded broker eventual consistency and requires both
  populated-topic tests to pass with zero skips;
- the simulator explicitly creates and validates the exact run-scoped DLQ
  inspection subscription consumed by the evidence test; owned topic cleanup
  uses `force=true` only after collision checks and deletes subscriptions first;
- D0 leaves both write and Producer authorization unmeasured; a read-only
  `401/403` is not treated as a separate Producer/topic-write ACL result;
- binary/TLS/capability diagnostics are static allowlisted classifications;
  CA paths, URLs, tokens, and third-party raw errors are not exposed;
- generic binary handshakes only classify a JWT attempt as Auth after a
  successful TLS route check; non-TLS connection failures remain Connect, and
  TLS/no-auth does not imply credential rejection;
- the connection-list status mapper recognizes the stable `Auth` endpoint
  classification as `unauthorized`, rather than persisting it as
  `unreachable`;
- the legacy capability probe uses run-scoped resources and fails closed on
  create collisions and cleanup HTTP errors; it only force-deletes resources
  whose `204` creation response was observed in the current run, while
  preserving the primary failure;
- old topic/test counts are explicitly historical, and scratch SQLite cleanup
  also covers the rollback journal.

The corrected matrix was rerun on 2026-09-17: canonical gate PASS, direct TLS
4 passed, secure-only capability 2 passed, shipped-adapter supplemental 12
passed, full Rust 339 passed/19 ignored, full Node 1,866 passed/8 skipped,
UI 182 passed, typecheck/build/docs/diff/rustfmt PASS. Phase A external,
in-flight/process-crash/other-OS/version and GUI gates remain open; the
external Pulsar gate is deferred pending SRE whitelist and acknowledged by
the user.

## Closure Criteria

D0 may be changed from `CONDITIONAL PASS` to `PASS` only when all of the following are current and visible in the evidence table:

- A recorded cleanup or secure-broker restoration failure causes a non-zero gate exit and is covered by a deterministic test.
- Direct TLS negative tests distinguish TLS certificate failure from authentication failure; timeouts remain distinct.
- `canProduce` is not used as a synonym for binary reachability; the IPC and frontend contract expose “Producer permission not measured” honestly.
- Current conformance no longer says that removed write probes or test-only `read_without_ack` violate D0.
- D0-1 through D0-6 each link to direct source/test evidence, not only a commit hash or summary sentence.
- The full backend, frontend, Node, contract, DB/IPC, security, fixture, cleanup, typecheck, build, diff, and formatting matrix passes.
- Phase A external/in-flight/process-crash/other-OS items remain explicitly `Not run` or `Blocked` under Phase A and do not get silently relabelled as D0; the external Pulsar item is documented as deferred pending SRE whitelist and remains unverified.

If any item fails, leave the status as `CONDITIONAL PASS` and report the exact failed gate; do not mark the phase complete.
