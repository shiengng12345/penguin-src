import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const b1Operations = [
  {
    id: 'listNonPersistentTopics',
    path: '/admin/v2/non-persistent/{tenant}/{namespace}',
    query: 'none',
  },
  {
    id: 'topicPartitions',
    path: '/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions',
    query: 'checkAllowAutoCreation=false',
  },
  {
    id: 'topicPartitionedStats',
    path: '/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats',
    query: ['perPartition=false', 'perPartition=true'],
  },
  {
    id: 'latestSchema',
    path: '/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema',
    query: 'none',
  },
  {
    id: 'schemaVersion',
    path: '/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}',
    query: 'none',
  },
  {
    id: 'namespaceRetention',
    path: '/admin/v2/namespaces/{tenant}/{namespace}/retention',
    query: 'none',
  },
  {
    id: 'namespaceMessageTtl',
    path: '/admin/v2/namespaces/{tenant}/{namespace}/messageTTL',
    query: 'none',
  },
  {
    id: 'namespaceBacklogQuotaMap',
    path: '/admin/v2/namespaces/{tenant}/{namespace}/backlogQuotaMap',
    query: 'none',
  },
];

test('B1 docs distinguish registry registration from adapter implementation', () => {
  const docs = read('docs/api-allowlist.md');
  const sectionStart = docs.indexOf('## Phase B1');
  assert.notEqual(sectionStart, -1, 'B1 evidence section is required');
  const section = docs.slice(sectionStart, docs.indexOf('\n## ', sectionStart + 6));
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('|') && !line.startsWith('|---'));

  for (const operation of b1Operations) {
    const matchingRows = rows.filter((row) => row.includes(`\`${operation.id}\``));
    assert.ok(matchingRows.length > 0, `missing B1 matrix row for ${operation.id}`);
    for (const row of matchingRows) {
      assert.match(row, /registered/i);
      assert.match(row, /implemented/i);
      assert.match(row, /synthetic-unverified/i);
      assert.match(row, /external\s+deferred/i);
      assert.match(row, /10s|10\s*seconds?/i);
      assert.match(row, /16\s*MiB/i);
      assert.ok(row.split('|').length >= 9, `B1 row has no reason/evidence column: ${row}`);
    }
    assert.match(section, new RegExp('\\|\\s*`' + escapeRegExp(operation.id) + '`', 'i'));
    assert.match(section, new RegExp(escapeRegExp(operation.path), 'i'));
    const queries = Array.isArray(operation.query) ? operation.query : [operation.query];
    for (const query of queries) {
      assert.match(section, new RegExp(escapeRegExp(query), 'i'));
    }
  }

  assert.match(section, /registry\s*[:：]\s*registered/i);
  assert.match(section, /adapter\s*[:：]\s*implemented/i);
  assert.match(section, /synthetic-unverified/i);
  assert.match(section, /external\s+deferred/i);
  assert.match(section, /10\s*seconds?|10s/i);
  assert.match(section, /16\s*MiB/i);
  assert.match(section, /401.*unauthorized.*403.*forbidden.*404.*unknown.*429.*rateLimited.*503.*sourceUnavailable/is);
  assert.match(section, /timeout/i);
  assert.match(section, /redirect/i);
  assert.match(section, /304|not-modified/i);
  assert.match(section, /URL.*encoding|path.*encoding|encoded.*segment/i);
  assert.match(section, /no\s+Consumer.*Reader.*Producer.*Subscription/is);
});

test('B1 synthetic fixture matrix covers every endpoint and transport boundary', () => {
  const fixtureDir = path.join(root, 'tests/fixtures/broker/observe-b1');
  const fixtureNames = new Set(fs.readdirSync(fixtureDir));
  const endpointPrefixes = [
    'non-persistent-topics',
    'partition-metadata',
    'partitioned-stats',
    'latest-schema',
    'schema-version',
    'namespace-retention',
    'namespace-message-ttl',
    'namespace-backlog-quota',
  ];

  for (const prefix of endpointPrefixes) {
    for (const suffix of ['success', 'empty', 'missing-fields']) {
      assert.ok(
        fixtureNames.has(`${prefix}-${suffix}-synthetic-unverified.json`),
        `missing ${prefix} ${suffix} fixture`,
      );
    }
  }
  for (const name of [
    'invalid-json-synthetic-unverified.txt',
    'errors-401-synthetic-unverified.json',
    'errors-403-synthetic-unverified.json',
    'errors-404-synthetic-unverified.json',
    'errors-429-synthetic-unverified.json',
    'errors-503-synthetic-unverified.json',
  ]) {
    assert.ok(fixtureNames.has(name), `missing transport fixture ${name}`);
  }

  const readme = read('tests/fixtures/broker/observe-b1/README.md');
  assert.match(readme, /synthetic-unverified/);
  assert.match(readme, /external.*deferred|deferred.*external/i);
  assert.match(readme, /not.*captured|not.*target|not.*evidence/i);
});

test('B1 TypeScript contracts accept the current Rust wire shapes without defaults', () => {
  const topicDetail = path.join(root, 'packages/broker-contracts/src/topic-detail.ts');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'penguin-b1-contract-'));
  const consumer = path.join(tempDir, 'contract-consumer.ts');
  const topicDetailImport = JSON.stringify(topicDetail);
  fs.writeFileSync(
    consumer,
    `import type {
  NamespacePolicyDto,
  PartitionedTopicStats,
  PublisherStats,
  SchemaObservationDto,
  TopicObserveDto,
  TopicObserveRequestDto,
  TopicStats,
} from ${topicDetailImport};
import type { ObserveValue } from ${JSON.stringify(path.join(root, 'packages/broker-contracts/src/observe.ts'))};

const known = <T>(value: T): ObserveValue<T> => ({
  status: 'known',
  value,
  freshness: 'live',
  observedAt: '2026-09-18T00:00:00Z',
});

const publisher: PublisherStats = {
  producerId: 7,
  producerName: null,
  address: null,
  clientVersion: null,
  accessMode: null,
  msgRateIn: null,
  msgThroughputIn: null,
  averageMsgSize: null,
  connectedSince: null,
  metadata: { region: 'synthetic' },
};

const stats: TopicStats = {
  msgRateIn: null,
  msgRateOut: null,
  msgThroughputIn: null,
  msgThroughputOut: null,
  averageMsgSize: null,
  storageSize: null,
  backlogSize: null,
  msgInCounter: null,
  msgOutCounter: null,
  ownerBroker: null,
  publishers: [publisher],
  oldestBacklogMessageAge: { state: 'unknown' },
  subscriptions: [],
  statsRequestScope: {
    preciseBacklog: false,
    subscriptionBacklogSize: false,
    earliestTimeInBacklog: false,
    excludePublishers: false,
    excludeConsumers: false,
  },
};

const partitioned: PartitionedTopicStats = {
  mode: 'perPartition',
  partitionCount: null,
  returnedPartitionCount: null,
  aggregate: null,
  perPartition: { 'partition-0': stats },
  coverage: { covered: 1, total: 1, failed: [] },
  observation: {
    source: 'adminRest',
    units: { msgRateIn: 'msg/s' },
    observedAt: '2026-09-18T00:00:00Z',
  },
};

const schema: SchemaObservationDto = {
  requestedVersion: null,
  reportedVersion: null,
  raw: { type: 'JSON' },
};

const policy: NamespacePolicyDto = {
  scope: 'namespace',
  kind: 'backlogQuotaMap',
  raw: {},
  set: true,
};
// An empty Pulsar answer: not set on the namespace (Rust adds the plain-words zh / en).
const unsetPolicy: NamespacePolicyDto = { scope: 'namespace', kind: 'retention', raw: null, set: false, zh: '命名空间没有单独设置，用的是 broker 的默认值', en: "Not set on the namespace: the broker's default applies" };
void unsetPolicy;

const observe: TopicObserveDto = {
  nonPersistentTopics: known(['non-persistent://public/default/ephemeral']),
  partitionMetadata: known({ partitions: null, deleted: null }),
  partitionedStats: known(partitioned),
  latestSchema: known(schema),
  schemaVersion: known({ ...schema, requestedVersion: '7' }),
  namespaceRetention: known({ ...policy, kind: 'retention' }),
  namespaceMessageTtl: known({ ...policy, kind: 'messageTtl' }),
  namespaceBacklogQuotaMap: known(policy),
};

const request: TopicObserveRequestDto = {
  nonPersistentTopics: true,
  nonPersistentCapabilityKnown: true,
  partitionMetadata: true,
  partitionedStatsMode: 'perPartition',
  schemaCapabilityKnown: true,
  latestSchema: true,
  schemaVersion: '7',
  namespacePolicies: true,
};

void observe;
void request;
`,
  );

  try {
    execFileSync(
      'pnpm',
      [
        'exec',
        'tsc',
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--target',
        'ES2022',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--allowImportingTsExtensions',
        consumer,
      ],
      { cwd: root, stdio: 'pipe' },
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
