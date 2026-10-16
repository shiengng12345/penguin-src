import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function executableSource(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

test('B0 Observe sources expose orthogonal availability and freshness contracts', () => {
  const rust = read('src-tauri/src/broker/observe.rs');
  const typescript = read('packages/broker-contracts/src/observe.ts');

  for (const status of ['known', 'unknown', 'notRequested', 'unsupported', 'forbidden', 'unauthorized']) {
    assert.match(rust, new RegExp(`\\b${status.replace(/[A-Z]/g, (letter) => letter)}\\b`, 'i'));
    assert.match(typescript, new RegExp(`['"]${status}['"]`));
  }
  for (const freshness of ['live', 'stale', 'skewed']) {
    assert.match(rust, new RegExp(`\\b${freshness}\\b`, 'i'));
    assert.match(typescript, new RegExp(`['"]${freshness}['"]`));
  }
  assert.match(rust, /covered/);
  assert.match(rust, /total/);
  assert.match(rust, /failed/);
  assert.match(typescript, /parseObserveValue/);
});

test('B0 docs enumerate runtime registry, cache identity, and safety boundary', () => {
  const docs = read('docs/api-allowlist.md');
  const observe = executableSource(read('src-tauri/src/broker/observe.rs'));
  for (const operation of [
    'brokerVersion',
    'listClusters',
    'listTenants',
    'listNamespaces',
    'listPersistentTopics',
    'listPersistentPartitionedTopics',
    'topicStats',
    'topicInternalStats',
    'listNonPersistentTopics',
    'topicPartitions',
    'topicPartitionedStats',
    'latestSchema',
    'schemaVersion',
    'namespaceRetention',
    'namespaceMessageTtl',
    'namespaceBacklogQuotaMap',
  ]) {
    assert.match(docs, new RegExp(operation));
  }
  assert.match(docs, /connection(Id)?|connection fingerprint/i);
  assert.match(docs, /environment/i);
  assert.match(docs, /query profile/i);
  assert.match(docs, /fail[- ]closed/i);
  assert.match(docs, /No Consumer/i);
  assert.match(docs, /external.*deferred|deferred.*external/i);
  assert.doesNotMatch(observe, /open_product_db|put_snapshot|get_snapshot|sqlite/i);
});

test('B0 boundary test scans only Observe/Admin product paths for Consumer and Reader creation', () => {
  const paths = [
    'src-tauri/src/broker/observe.rs',
    'src-tauri/src/broker/adapters/pulsar/admin_rest.rs',
    'src-tauri/src/broker/ports.rs',
    'src-tauri/src/broker/commands/topic_detail.rs',
    'src-tauri/src/broker/commands/cache_read.rs',
    'src-tauri/src/broker/capability.rs',
  ];
  for (const relativePath of paths) {
    const source = executableSource(read(relativePath));
    assert.doesNotMatch(source, /(?:^|[^A-Za-z])(?:create_)?consumer(?:[^A-Za-z]|$)|into_reader|Reader::|Consumer::|subscribe\s*\(/i);
    assert.doesNotMatch(source, /\.(?:post|put|delete|patch)\s*\(/i);
  }
});

test('TypeScript Observe parser preserves zero and rejects missing/stale-invalid values', () => {
  const observeUrl = pathToFileURL(path.join(root, 'packages/broker-contracts/src/observe.ts')).href;
  const script = `
    import { encodeObserveValue, parseObserveValue } from ${JSON.stringify(observeUrl)};
    const zero = parseObserveValue({
      status: 'known', value: 0, freshness: 'live', observedAt: '2026-09-18T00:00:00Z'
    });
    if (zero.value !== 0) throw new Error('known zero was changed');
    const roundTrip = JSON.parse(encodeObserveValue(zero));
    if (roundTrip.value !== 0 || roundTrip.status !== 'known') throw new Error('zero round-trip failed');
    let missingRejected = false;
    try { parseObserveValue({ status: 'known', freshness: 'live', observedAt: '2026-09-18T00:00:00Z' }); }
    catch { missingRejected = true; }
    if (!missingRejected) throw new Error('missing known value was accepted');
    let nullRejected = false;
    try { parseObserveValue({ status: 'known', value: null, freshness: 'live', observedAt: '2026-09-18T00:00:00Z' }); }
    catch { nullRejected = true; }
    if (!nullRejected) throw new Error('explicit null known value was accepted');
    for (const explicitNull of [
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', reason: null },
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', coverage: null },
      { status: 'known', value: 1, freshness: 'skewed', observedAt: '2026-09-18T00:00:00Z', ageMs: null, reason: 'clock skew' },
      { status: 'unsupported', reason: 'not available', brokerVersion: null },
    ]) {
      let rejected = false;
      try { parseObserveValue(explicitNull); }
      catch { rejected = true; }
      if (!rejected) throw new Error('explicit null optional field was accepted');
    }
    for (const malformed of [
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', extra: true },
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', coverage: { covered: 0, total: 1, failed: [''] } },
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', coverage: { covered: 0, total: 2, failed: ['partition-1', 'partition-1'] } },
      { status: 'known', value: 1, freshness: 'live', observedAt: '2026-09-18T00:00:00Z', coverage: { covered: 1, total: 1, failed: [], extra: true } },
    ]) {
      let rejected = false;
      try { parseObserveValue(malformed); }
      catch { rejected = true; }
      if (!rejected) throw new Error('malformed Observe shape was accepted');
    }
    for (const unsupported of [
      { status: 'unsupported', reason: 'not available', brokerVersion: 42 },
      { status: 'unsupported', reason: 'not available', sdkVersion: {} },
      { status: 'unsupported', reason: 'not available', brokerVersion: '' },
    ]) {
      let rejected = false;
      try { parseObserveValue(unsupported); }
      catch { rejected = true; }
      if (!rejected) throw new Error('invalid unsupported version evidence was accepted');
    }
    let staleRejected = false;
    try { parseObserveValue({ status: 'known', value: 1, freshness: 'stale' }); }
    catch { staleRejected = true; }
    if (!staleRejected) throw new Error('stale metadata was accepted');
    parseObserveValue({
      status: 'known', value: ['partition-0'], freshness: 'live',
      observedAt: '2026-09-18T00:00:00Z',
      coverage: { covered: 1, total: 2, failed: ['partition-1'] }
    });
    parseObserveValue({ status: 'known', value: 0, freshness: 'skewed', observedAt: '2026-09-18T00:00:00Z', reason: 'clock skew' });
    for (const unavailable of [
      { status: 'notRequested', reason: 'not requested' },
      { status: 'forbidden', reason: 'HTTP 403' },
      { status: 'unauthorized', reason: 'HTTP 401' },
      { status: 'unsupported', reason: 'unsupported by known version', brokerVersion: '4.2.4' },
      { status: 'unknown', reason: 'missing field' },
    ]) parseObserveValue(unavailable);
  `;
  execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: root,
    stdio: 'pipe',
  });
});

test('Rust and TypeScript accept the same shared Observe wire fixtures', () => {
  const fixture = JSON.parse(read('src-tauri/tests/fixtures/broker/observe-values.json'));
  const observeUrl = pathToFileURL(path.join(root, 'packages/broker-contracts/src/observe.ts')).href;
  const script = `
    import { parseObserveValue } from ${JSON.stringify(observeUrl)};
    const fixtures = ${JSON.stringify(fixture)};
    for (const value of fixtures) parseObserveValue(value);
  `;
  execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: root,
    stdio: 'pipe',
  });
});

test('B2 docs keep local completion, reviewer status, and external deferral separate', () => {
  const progress = read('docs/pulsar-panel-progress.md');
  const plan = read('docs/superpowers/plans/2026-09-18-penguin-pulsar-panel-phaseB.md');
  const allowlist = read('docs/api-allowlist.md');

  assert.match(progress, /`B-local Complete`/);
  assert.match(progress, /B2 reviewer.*follow-up 为 `ACCEPT`/);
  assert.match(progress, /449 passed \/ 26 ignored/);
  assert.match(progress, /23 files \/ 260 tests/);
  assert.match(progress, /focused tests `121\/121`/);
  assert.match(progress, /Schema \/ Policies.*缓存 5 分钟/);
  assert.match(progress, /最多 4 个并发 IPC read slot/);
  assert.match(progress, /401\/403.*停止/);
  assert.match(progress, /Tauri `invoke`.*AbortSignal/);
  assert.match(progress, /Claude Code 首轮指出 B4 network rejection 测试缺口/);
  assert.match(progress, /Phase B external follow-up/);
  assert.doesNotMatch(progress, /B2 formal status.*`B-local CONDITIONAL`/);
  assert.match(progress, /EXTERNAL_DEFERRED/);
  assert.match(plan, /B2 门禁：[\s\S]*B-local Complete/);
  assert.match(plan, /topic-folding-parity\.json/);
  assert.match(plan, /B5 组合 gate evidence/);
  assert.match(plan, /最多 4 个并发 IPC read slot/);
  assert.match(plan, /逻辑取消\/late-response/);
  assert.match(plan, /DeepSeek 与 Claude Code 独立 scoped reviewer 均返回 `ACCEPT`/);
  assert.match(allowlist, /Phase B2 normalization evidence/);
  assert.match(allowlist, /metadata\.partitions/);
  assert.match(allowlist, /Aggregate\s+coverage is intentionally one logical aggregate observation/);
});

test('B3/B4 docs preserve the local-only refresh and diagnostic boundaries', () => {
  const progress = read('docs/pulsar-panel-progress.md');
  const plan = read('docs/superpowers/plans/2026-09-18-penguin-pulsar-panel-phaseB.md');
  const allowlist = read('docs/api-allowlist.md');

  assert.match(progress, /B-local Complete/);
  assert.match(plan, /B-local Complete/);
  for (const source of [progress, plan, allowlist]) {
    assert.match(source, /pause|暂停/);
    assert.match(source, /late response|late-arrival|late response/);
    assert.match(source, /non-persistent/);
    assert.match(source, /phase-b-topic-v1/);
    assert.match(source, /Authorization/);
    assert.match(source, /external|EXTERNAL_DEFERRED/i);
  }
  assert.match(allowlist, /buildTopicDiagnosticSnapshot/);
  assert.match(allowlist, /does not serialize[\s\S]*raw schema\/policy payloads/);
  assert.match(allowlist, /Phase D/);
  assert.match(plan, /B5 组合 gate evidence/);
});
