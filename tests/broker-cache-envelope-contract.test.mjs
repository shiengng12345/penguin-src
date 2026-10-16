import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

test("cache provenance is optional, typed and permits unknown clock-skew age", () => {
  const dir = mkdtempSync(join(tmpdir(), "penguin-cache-envelope-"));
  try {
    const contract = resolve("packages/broker-contracts/src/envelope.ts");
    const fixture = join(dir, "contract.ts");
    writeFileSync(fixture, `import type { CacheObservation, ResultEnvelope } from ${JSON.stringify(contract)};
const legacy: ResultEnvelope<string> = { data: 'old', source: 'cache', observedAt: '2026-01-01T00:00:00Z', freshnessMs: 0, warnings: [] };
const skew: CacheObservation = { servedAt: '2026-01-01T00:00:00Z', freshness: 'skewed', ageMs: null, identity: 'revision=2' };
const current: ResultEnvelope<string> = { ...legacy, cacheObservation: skew };
const fresh: CacheObservation = { ...skew, freshness: 'fresh', ageMs: 30 };
// @ts-expect-error unknown freshness is not evidence
const invalidFreshness: CacheObservation = { ...skew, freshness: 'live' };
// @ts-expect-error age is a number or explicitly null
const invalidAge: CacheObservation = { ...skew, ageMs: '0' };
void current; void fresh; void invalidFreshness; void invalidAge;
`);
    const result = spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--moduleResolution", "Bundler", "--module", "ESNext", "--target", "ES2022", fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
