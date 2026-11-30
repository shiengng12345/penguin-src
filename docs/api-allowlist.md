# Pulsar Admin API Allowlist（源码真实调用清单）

## Phase B0 runtime registry contract

Phase B0 introduces a fail-closed, read-only operation registry in
`src-tauri/src/broker/observe.rs`. The adapter no longer accepts an arbitrary
raw path: every Admin request must use a registered operation ID, `GET`
method, exact path template, encoded path segments, registered query profile,
10-second operation budget, 16 MiB response limit, and resource scope.

The stable operation IDs are:

| Operation ID | Method | Path template | Query profile | Scope |
|---|---|---|---|---|
| `brokerVersion` | GET | `/admin/v2/brokers/version` | none | broker |
| `listClusters` | GET | `/admin/v2/clusters` | none | topology |
| `listTenants` | GET | `/admin/v2/tenants` | none | topology |
| `listNamespaces` | GET | `/admin/v2/namespaces/{tenant}` | none | topology |
| `listPersistentTopics` | GET | `/admin/v2/persistent/{tenant}/{namespace}` | none | topology |
| `listPersistentPartitionedTopics` | GET | `/admin/v2/persistent/{tenant}/{namespace}/partitioned` | none | topology |
| `listNonPersistentTopics` | GET | `/admin/v2/non-persistent/{tenant}/{namespace}` | none | topology |
| `topicStats` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/stats` | all five safe flags explicit: `getEarliestTimeInBacklog=true` (Phase 1; `false` in the no-age fallback), the other four `false` | topic |
| `topicInternalStats` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/internalStats` | none | topic |
| `topicPartitionedInternalStats` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-internalStats` | none | topic |
| `topicPartitions` | GET | `/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions` | `checkAllowAutoCreation=false` | topic |
| `topicPartitionedStats` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats` | mode-specific `perPartition=false` or `perPartition=true`, each followed by the five `/stats` flags (`getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false`: never Pulsar's REST default, which computes every subscription's backlog size on every partition); the opened-topic aggregate asks `getEarliestTimeInBacklog=true` (or `false` in the no-age fallback) | topic |
| `latestSchema` | GET | `/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema` | none | schema |
| `schemaVersion` | GET | `/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}` | none | schema |
| `namespaceRetention` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/retention` | none | namespace policy |
| `namespaceMessageTtl` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/messageTTL` | none | namespace policy |
| `namespaceBacklogQuotaMap` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/backlogQuotaMap` | none | namespace policy |

The registry rejects unregistered paths or query keys, a method other than
the operation's registered one (GET everywhere except the Phase 1 create-topic
PUT, see "The single write verb" at the end), raw
query/fragment delimiters, duplicate query keys, and literal or once-decoded
dot-segment traversal. This is a runtime boundary, not only a documentation
list. B1 may add endpoint implementations, but it must reuse these operation
IDs and builders rather than reintroducing raw paths. The table is the
registry view; the B1 matrix below separately records whether the adapter
currently implements each registered operation.

## Phase B1 adapter evidence matrix

This section is the B1 evidence boundary. **Registry: registered** means the
operation already has a static `AdminOperationId`, exact `GET` path template,
query profile, resource scope, 10-second operation budget, and 16 MiB response
budget in `observe.rs`. **Adapter: implemented** means the `PulsarAdminRest`
method calls that typed `AdminRequest` builder and reaches the shared
`get_raw` path; it does not mean a real target Broker has been contacted.

Every fixture named below is `synthetic-unverified`: it is a local contract
input, not a captured response. Every row remains `external deferred` until an
SRE-whitelisted target Broker proves the route, version-specific query
semantics, permissions, response shape, and scale budget.

| Operation | Registry | Adapter | Method and exact path | Query | Local fixture/evidence | Budget | Reason and external status |
|---|---|---|---|---|---|---|---|
| `listNonPersistentTopics` | registered | implemented | `GET /admin/v2/non-persistent/{tenant}/{namespace}` | `none` | success, empty, invalid JSON, missing-shape `synthetic-unverified` fixtures; exact request line test | 10s; 16 MiB | Separate non-persistent discovery; capability-gated and `external deferred`; `synthetic-unverified` |
| `topicPartitions` | registered | implemented | `GET /admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions` | `checkAllowAutoCreation=false` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; exact request line test | 10s; 16 MiB | Explicitly disables auto-creation probing in the query; `external deferred`; `synthetic-unverified` |
| `topicPartitionedStats` (aggregate) | registered | implemented | `GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats` | `perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false` | aggregate success/empty/missing-fields/invalid JSON `synthetic-unverified` fixtures; exact request line test | 10s; 16 MiB; max 256 partitions; max concurrency 1 | Aggregate is requested explicitly; no sum/inference from partitions; a response declaring/returning >256 partitions is rejected at parse time, never truncated; `external deferred`; `synthetic-unverified` |
| `topicPartitionedStats` (perPartition) | registered | implemented | `GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats` | `perPartition=true&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false` | per-partition success/empty/missing-fields/invalid JSON `synthetic-unverified` fixtures; exact request line test | 10s; 16 MiB; max 256 partitions; max concurrency 1 | Per-partition mode is requested explicitly; returned partition count remains observable for B2 coverage; >256 is rejected, not truncated; the queue view polls it (every 5 s, 3 s while a send is followed), so the per-subscription backlog size stays unasked; a partition Pulsar leaves out (it sends no `failedPartitions`) is a partial answer, not a malformed one; `external deferred`; `synthetic-unverified` |
| `latestSchema` | registered | implemented | `GET /admin/v2/schemas/{tenant}/{namespace}/{topic}/schema` | `none` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; raw-preservation test | 10s; 16 MiB | Raw schema and missing version are preserved until version/shape proof; `external deferred`; `synthetic-unverified` |
| `schemaVersion` | registered | implemented | `GET /admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}` | `none` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; raw-preservation test | 10s; 16 MiB | Only an explicitly requested version is sent; no default version is invented; `external deferred`; `synthetic-unverified` |
| `namespaceRetention` | registered | implemented | `GET /admin/v2/namespaces/{tenant}/{namespace}/retention` | `none` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; namespace/raw-preservation test | 10s; 16 MiB | Namespace policy is labelled as namespace-scoped, not topic-owned; `external deferred`; `synthetic-unverified` |
| `namespaceMessageTtl` | registered | implemented | `GET /admin/v2/namespaces/{tenant}/{namespace}/messageTTL` | `none` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; raw-preservation test | 10s; 16 MiB | Scalar or missing policy payload is retained without default `0`; `external deferred`; `synthetic-unverified` |
| `namespaceBacklogQuotaMap` | registered | implemented | `GET /admin/v2/namespaces/{tenant}/{namespace}/backlogQuotaMap` | `none` | success, empty, missing-fields, invalid JSON `synthetic-unverified` fixtures; raw-preservation test | 10s; 16 MiB | Quota map is retained without default empty entries; `external deferred`; `synthetic-unverified` |

The adapter evidence is shared by every row through `AdminRequest` and
`get_raw`: all requests are `GET` only, the endpoint guard sees the complete
URL, redirects are not followed, 304 is rejected as `not-modified`, and the
body budget is enforced for declared, chunked, and close-delimited responses.
The local mapping is: HTTP 401 → `AuthenticationFailed` / `unauthorized`; 403
→ `Forbidden` / `forbidden`; 404 → `NotFound` / `unknown` unless a separate
capability/version fact establishes `unsupported`; 429 → `RateLimited`; 503
→ `SourceUnavailable`; transport timeout → `Timeout`; invalid JSON or an
oversized body → `MalformedResponse`. Redirect/304 are `ReadOnlyBlocked`.
These are adapter/error-mapping facts, not evidence of target-Broker behavior.

The error precedence is deterministic. Transport failure or timeout wins before
there is an HTTP response. For a received 3xx, the read-only redirect/304
policy wins. For a received non-2xx status, the HTTP status wins over a
malformed, non-UTF-8, or oversized diagnostic body (the body is only used for a
redacted reason when it is safe to parse). For a successful response, the order
is response-size budget, UTF-8 validation, JSON decoding, then endpoint-specific
shape parsing. Thus a successful oversized body is `MalformedResponse`, while a
401 with an oversized body remains `AuthenticationFailed`.

The wire contract also keeps schema `requestedVersion` and `reportedVersion`
as decimal strings (or `null`) across IPC. Rust accepts the legacy numeric
request form for compatibility, while the TypeScript request contract emits
the precision-safe string form.

URL/path encoding is applied to raw tenant/namespace/topic values as one
opaque canonical segment, including `%`, `/`, `?`, `#`, non-ASCII, and dot
segments; no caller can inject a query, fragment, or traversal path. The
Observe product path creates no Consumer, Reader, Producer, or Subscription and
does not send, receive, ACK/NACK, or write messages.

Observe availability and freshness are orthogonal. The status set is
`known`, `unknown`, `notRequested`, `unsupported`, `forbidden`, and
`unauthorized`; partition `partial` is represented by `coverage` with
`covered/total/failed`; freshness is `live`, `stale`, or `skewed`. A known
numeric zero remains a value, while a missing field remains invalid/unknown.
HTTP 401 remains `unauthorized`, HTTP 403 remains `forbidden`, and HTTP 404
is only `unsupported` when the capability probe has already established that
the operation is unsupported; otherwise it remains `unknown`.

Observe request identity and the persisted SQLite topology-cache key are
separate layers. The B0 `ObserveCacheIdentity` helper validates request-level
dimensions; B2 now wires environment isolation into the existing
`broker_topology_snapshots` read-through cache. The tenant, namespace, and
topic-list builders in `src-tauri/src/broker/cache.rs` include `connection`,
the deterministic environment fingerprint, `domain`/`resource`, every
applicable tenant/namespace/topic dimension, an explicit operation label, and
the fixed `query=profile:v1` fetch profile. A list operation uses
`topic=none`; pagination, search, and sort are render-time operations over the
one full-list snapshot and are not part of the fetch key. User-controlled
identity components use a length-prefixed form, so separators cannot create an
ambiguous key. The fingerprint includes target/security context and the
secret-handle identifier, never the secret value itself. Editing a connection
from A to B produces a different key; editing it back to A reproduces the A
key. Existing rows under the old bare keys are not deleted or migrated: they
miss naturally and are replaced by a fresh read. Live stats and partition
diagnostics do not use this topology cache.

## Phase B2 normalization evidence

`topic_folding.rs` and `packages/broker-core/src/topic-folding.ts` use the
same logical rule: a parent is folded only when it appears in the
`/partitioned` set; duplicate parent/partition names are counted once;
malformed `-partition-N` suffixes stay explicit; persistent and
non-persistent domains never cross-fold. Both implementations accept only
decimal partition indexes within `u64`, and both use explicit UTF-8 byte-order
sorting rather than locale collation. The TypeScript and Rust focused tests
cover the same duplicate, missing-parent, malformed-suffix, empty-partition,
mixed-case/separator/non-ASCII ordering, oversized partition index, and
non-persistent cases. `tests/fixtures/broker/topic-folding-parity.json` is
consumed by both implementations and mechanically compares the same
input/expected output. This remains local parity evidence, not external
Broker proof.

For `partitioned-stats`, aggregate mode preserves only the Broker-provided
aggregate and never sums per-partition values. Per-partition mode preserves
the returned map and reports `coverage`: `covered` is the returned partition
count; `total` is `metadata.partitions` when present, otherwise
`returned + failed`; `failed` contains unique, non-empty partition identities.
If the response cannot account for the missing partition identities, parsing
fails closed instead of presenting a fabricated complete sample. Aggregate
coverage is intentionally one logical aggregate observation (`1/1`) and is
not a claim that every physical partition was independently observed. This
coverage definition is verified against local synthetic payloads only; the
real target Broker response shape remains `EXTERNAL_DEFERRED`.

The local partition budget accepts 255 and 256 entries and rejects 257 without
truncation. Counter reset/decrease and zero elapsed time do not create a
negative or fabricated rate. Existing B0 contract tests separately prove that
`known`/`unknown`/`notRequested`/`unsupported`/`forbidden`/`unauthorized` and
`live`/`stale`/`skewed` remain distinct; B2 does not reinterpret those states.

## Phase B4 pause/stale/non-persistent/diagnostic contract

The Topic Detail hook uses the product's 10-second auto-refresh interval.
Pause is a refresh control, not a data reset: it stops the timer, keeps the
last accepted Topic snapshot, shows the last envelope `observedAt`, and marks
the view `stale`. Resuming triggers one fresh read immediately; the retained
snapshot stays stale until that response is accepted. Same-topic refresh
failures retain the last explainable snapshot with a warning. A connection or
Topic identity change clears the old snapshot before the new request, and a
monotonic request sequence ignores late responses from the old identity. The
UI environment fingerprint includes target/security context and the opaque
`secretHandleId`, strips URL userinfo, and never includes the secret value;
this prevents an edited connection with the same persisted id from inheriting
the previous target's snapshot.

Persistent and non-persistent domains are carried from the selected Topic row;
the UI does not copy persistent storage/backlog fields into a non-persistent
Topic. Missing fields remain `Unknown`, and Observe statuses remain explicit
(`unsupported`, `unknown`, `forbidden`, `unauthorized`, or `notRequested`).
The domain note is explanatory only; it never infers an Observe result.

The Phase B diagnostic contract is `phase-b-topic-v1`, implemented by
`buildTopicDiagnosticSnapshot` and intentionally summary-only. Its allowlisted
fields are Topic identity (`tenant`, `namespace`, `shortName`, `persistent`),
envelope source/time/freshness, state, warnings after redaction, and each
Observe value's status/freshness/time/coverage/reason. It does not serialize
raw schema/policy payloads, publisher metadata, `adminUrl`, `brokerUrl`, query
credentials, tokens, `Authorization` headers, or secret values. Warning and
reason text is redacted for bearer/basic credentials, cookies, token/password/
secret/api-key fields, bare JWTs, HTTP/Pulsar/ws/wss URLs, IPv4/IPv6 and
host:port values. Phase D
may build export UI only on top of this contract; B4 does not implement export,
file sharing, history, or replay.

The B-local B4 evidence covers same-topic envelope and network rejection,
initial rejection, paused manual rejection, pause/resume, topic/environment
switches, late-response sequence guards, diagnostic redaction and environment
fingerprint isolation. It is local contract/UI evidence only; the real target
Broker response shape and SRE-whitelisted network remain `EXTERNAL_DEFERRED`.

The Observe product path is Admin GET-only. **No Consumer, Reader, Producer,
subscription, or message is created** by this product path. Existing binary test-only
Consumer/Reader fixtures are outside this boundary. Real Pulsar and SRE
whitelist/external environment evidence remains **DEFERRED**; this document
does not claim that gate passed.

## Phase B5 polling budget and slow-observe boundary

Topic Detail, topology, and topic-list reads share the module-level FIFO
`withBrokerPollingSlot` scheduler. Its local ceiling is four concurrent
WebView-to-Rust IPC reads; this is intentionally documented as an IPC budget,
not as proof that the Rust adapter issued exactly four Admin HTTP requests per
connection. Schema/Policies are requested on first Topic Detail load and kept
for five minutes per Topic/environment identity; an explicit manual refresh
forces a new slow read. Partition metadata and per-partition stats remain
`notRequested` until the Partitions view is opened, and opening a different
Topic resets that on-demand state.

401/403 stops the corresponding Topic Detail, Topic List, or tenant/namespace
chain from automatic polling across initial, scheduled, manual, and resume
paths; Topic Detail and Topic List stop responses immediately invalidate their
scheduler epoch, while topology uses independent tenant/namespace latches and
a timer guard to prevent another read on the stopped chain.
429/503/TIMEOUT uses bounded exponential backoff with jitter, with a total
delay cap of five minutes including jitter. Hidden or
offline activity increments request sequences so late IPC responses are
ignored; Tauri `invoke` currently has no `AbortSignal`, so this is logical
invalidation rather than transport-level abort. Real Broker/SDK behavior,
permissions, response shape, scale, network jitter, and SRE-whitelisted
connectivity remain **DEFERRED（Blocked/Not run）**. A logically invalidated
IPC read still occupies its slot until `invoke` returns; the four-slot budget
therefore limits admission, not cancellation latency.

> **状态**：当前代码的只读 HTTP 调用清单；最后按代码快照核对：2026-09-18。
> 本文回答“代码实际请求了什么”，不代表 Phase A–E 已完成，也不代表目标 Broker 已按请求参数执行了相同语义。阶段状态见 [`pulsar-panel-progress.md`](pulsar-panel-progress.md)，实施依据见 [`penguin-pulsar-panel-conformance.md`](superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md)。

## 这份文档是什么

这不是把产品规格 §12.2 的表格抄一遍。规格里的表格是**意图**——预先设计的允许清单；本文档记录的是**代码实际发出的每一个 HTTP 请求**，逐条对照规格，写明两者一致或分歧的地方。分歧不是缺陷报告，只要是有意为之并留了理由，就照实记下来，让 reviewer 和授权凭据的 SRE 都能核对。

来源（只读，未执行任何写操作）：

- `src-tauri/src/broker/ports.rs` —— `BrokerAdmin` trait，一个方法对应一个端点
- `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` —— 实际拼接的路径与 Query 参数
- `src-tauri/src/broker/capability.rs` —— `discover()` 在建立连接时额外发出的探测调用
- `src-tauri/src/broker/stats.rs`（`TOPIC_STATS_REQUEST_SCOPE`）—— `/stats` 五个 Query 参数的取值来源
- `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md` §1.3 (B-01~B-10)、§1.4、§2.5、§7、§12.2、§12.3、§12.4 —— 对照的规格条款

D0 / Stage 0 的 canonical runner 是 `scripts/broker-d0-gate.mjs`。它消费本清单对应的只读 capability 契约，但本清单本身仍以源码为准，不把一次 gate 通过扩大解释为目标环境已验证。

方法论：先列 trait 的每一个方法，再看 adapter 里它实际发出什么请求，再回头核对规格表格里有没有对应行。B1 端点在上方矩阵中明确拆分“registry 已登记”和“adapter 已实现”；只有真正没有代码实现的规格项才标注“未实现”。

## 1. 实际调用的端点（`BrokerAdmin` trait，`PulsarAdminRest` 实现）

| Trait 方法 | HTTP | 路径模板 | Query 参数 | 产品用途 | 规格 §12.2 是否列出 |
|---|---|---|---|---|---|
| `broker_version` | GET | `/admin/v2/brokers/version` | 无 | 版本识别；`capability::discover` 的第一步，失败即终止发现流程 | 未列出（§12.2 表格没有这一行，但属于同一批只读拓扑调用） |
| `list_clusters` | GET | `/admin/v2/clusters` | 无 | 见下方「2. `list_clusters` 的双重用途」 | **未列出**（§12.2 表格全文搜索不到 `clusters`） |
| `list_tenants` | GET | `/admin/v2/tenants` | 无 | Tenant 列表 | 是（"Tenants 列表"一行，路径与用途逐字匹配） |
| `list_namespaces` | GET | `/admin/v2/namespaces/{tenant}` | 无 | 指定 Tenant 下的 Namespace 列表 | 是（"Tenant 下 Namespaces"一行，逐字匹配） |
| `list_topics` | GET | `/admin/v2/persistent/{tenant}/{namespace}` | 无 | 展开列出该 Namespace 下的 Persistent Topic（含分区展开，折叠为逻辑 Topic 是调用方的工作） | 是（"Persistent Topics"一行，逐字匹配）—— non-persistent discovery 由 B1 的独立 capability-gated 操作负责 |
| `list_partitioned_topics` | GET | `/admin/v2/persistent/{tenant}/{namespace}/partitioned` | 无 | 该 Namespace 下已分区 Topic 的名称列表，供列表页做"逻辑 Topic 归一化" | 是（"Partitioned Topics"一行，路径与用途逐字匹配） |
| `get_topic_stats` | GET | `/admin/v2/persistent/{tenant}/{namespace}/{topic}/stats` | `getPreciseBacklog`、`subscriptionBacklogSize`、`getEarliestTimeInBacklog`、`excludePublishers`、`excludeConsumers`（`getEarliestTimeInBacklog=true`，其余显式 `false`，见第 3 节） | Topic/Subscription/Consumer/Producer 页面的主要数据来源 | 是（"普通 Topic Stats"一行） |
| `get_topic_internal_stats` | GET | `/admin/v2/persistent/{tenant}/{namespace}/{topic}/internalStats` | 无 | 见下方「2. `internalStats`：调用了但 §12.2 没列」 | **未列出**（有意为之，理由见下节） |
| ~~`list_subscriptions`~~ | — | ~~`/admin/v2/persistent/{tenant}/{namespace}/{topic}/subscriptions`~~ | — | **已删除**（D0 / Stage 0 任务 5 发现其为死代码，见 §5.1）。`stats` 响应已携带完整订阅列表，规格 §12.2 亦要求不重复请求。 |

`TopicRef::rest_path()`（`ports.rs`）根据 `persistent: bool` 决定 domain 前缀（`persistent` 或 `non-persistent`）。B1 已补上独立的 `list_non_persistent_topics` discovery 路径；它仍然必须经过 capability gate，未知版本不能任意试探。`get_topic_stats`/`get_topic_internal_stats` 等按 Topic 寻址的调用是否适用于 non-persistent Topic，则继续由各自的注册范围和目标 Broker 版本证据决定，不能从 domain 前缀机械推断。

## 1.1 调用边界与场景覆盖

这些请求由 Rust 的 `BrokerAdmin` / `PulsarAdminRest` 发出，前端没有任意 HTTP 能力，也不直接持有 Secret。下面的场景表覆盖当前清单中的每个实际调用；它记录已从源码确认的行为，不补写未核验的精确响应 JSON。

| 方法/请求 | 正常场景 | 其他有意义的场景与语义 |
|---|---|---|
| `broker_version` → `GET /admin/v2/brokers/version` | 返回 Broker 版本，供 capability discovery 使用 | 请求失败时不能伪造版本；具体错误交给统一错误映射 |
| `list_clusters` → `GET /admin/v2/clusters` | 返回 cluster 名称列表，并作为只读能力发现的一部分 | `401/403` 只证明该读操作被拒绝，不能推断独立的 Producer/topic-write ACL；D0 的 `can_write` 保持未测量 |
| `list_tenants` → `GET /admin/v2/tenants` | 返回 Tenant 名称列表；空列表是有效结果 | Forbidden、网络失败或解析失败必须显示错误/未知，不能渲染成空集群 |
| `list_namespaces` → `GET /admin/v2/namespaces/{tenant}` | 返回指定 Tenant 的 Namespace 列表 | Tenant 不存在、无权限、网络失败均保持错误语义；不能把失败降级为空列表 |
| `list_topics` → `GET /admin/v2/persistent/{tenant}/{namespace}` | 返回 Persistent Topic 名称，随后由调用方做分区折叠 | 空列表是有效空结果；non-persistent discovery 由 B1 的独立 capability-gated 操作负责 |
| `list_partitioned_topics` → `GET /admin/v2/persistent/{tenant}/{namespace}/partitioned` | 返回 namespace 级逻辑分区 Topic 名称 | 失败不能让普通 Topic 列表假装“没有分区”；需要保留失败/部分状态 |
| `get_topic_stats` → `GET .../{topic}/stats` | 返回 Topic / Subscription / Consumer / Producer 观察数据，并携带 `StatsRequestScope` | 参数对应字段未请求时显示 `notRequested` 语义；未知字段可忽略，错误类型不能静默变成 0；Forbidden/网络失败不是空 Stats |
| `get_topic_internal_stats` → `GET .../{topic}/internalStats` | 三个调用方（见 §2.1）：Topic 工作区按需读一次 cursor/ledger 诊断信息；消息视图按订阅取第 N 条未确认消息时每次读一次；队列视图读非分区 Topic 的订阅游标（跟踪一条已发出消息时约每 3 秒一次、每条最多 10 分钟；按下发送时立即读一次；队列视图每次打开后的第一次读也带游标，直到这次运行里有一次读数出过这个 Topic 某一个分区每条消息合多少条目，之后再打开不再读；每个 Topic 在应用这次运行里第一次被队列读时也读一次）；MCP 的 `broker_queue_snapshot`（`cursors: true`）和 `broker_message_progress` 每次调用读一次 | 未支持、Forbidden 或网络失败必须标为能力/请求失败；它不进入默认首页或列表的刷新；队列视图读不到游标时只说读不到，不推断任何进度 |
| `get_topic_partitioned_internal_stats` → `GET .../{topic}/partitioned-internalStats` | 队列视图读分区 Topic 的订阅游标，一次请求拿到所有分区；读的时机和 MCP 调用同上一行的队列视图 | 某个分区没有游标（解析失败或 Pulsar 没返回）只影响那个分区，`cursorError` 写明是哪个分区；一个分区都读不到才是 `failed`；未支持、Forbidden 或网络失败同上一行 |
| capability discovery → `GET {admin_url}/metrics/` | 成功只记录 `has_metrics=true` 这一信息性能力 | 任意失败只记录 `false`；不能把失败解释为 Broker 不健康，也不能把它当作 Admin API 成功 |

共同规则：所有请求都受 `EndpointGuard`、URL/重定向约束、响应大小限制和统一错误映射保护；本文没有记录真实 Token、Cookie 或可复用的认证头。精确的目标环境状态码与字段形状仍需通过受控契约测试确认。

## 2. 两个"调用了但 §12.2 没列"的端点

### 2.1 `internalStats`（任务本身要记录的重点）

`GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/internalStats` 有三个调用方，都只读、都只对本会话已打开的 Topic：

- Topic 工作区按需读取：`src-tauri/src/broker/commands/workspace_query.rs`（`request.internalStats`）和 `commands/topic_detail.rs` 的 `build_topic_detail`。只在要看 Ledger / Cursor 详情时读一次，不自动刷新。
- 消息视图按订阅取第 N 条未确认消息（`commands/messages.rs`，`ViewRead::Peek`）：每次请求读一次。
- 队列视图（`commands/queue.rs`）：非分区 Topic 的订阅游标从这里读（分区 Topic 改读 `partitioned-internalStats`，见文末 “Queue view” 一节）。**这是轮询**：页面在以下时候读游标：跟踪你刚发出的消息时约每 3 秒一次，每条最多跟踪 10 分钟，开始跟踪、页面重新显示、确认或重试时会立即多读一次；按下发送时立即读一次（这样证明“已确认读完”的那次“之前”是发送前一刻，而不是打开页面那一刻）；以及队列视图每次打开后的第一次读：只要这次运行里还没有一次读数出过这个 Topic 任何一个分区每条消息合多少条目，就带上游标（数出过一个分区就够了；那次读时还没收过消息的分区，在图上先按一条消息一个条目走，直到下一次带游标的读，比如按下发送或跟踪时；页面上的数字不受影响）。那次读数出每个分区收到的条目数（`entriesAddedCounter`，积压也按条目数，批量发送时一批只算一条），所以队列图从一开始就按条目走，即使这个 Topic 先被 AI 工具读过；这个比例按 Topic 记住整个运行期，之后再打开队列视图不再为它读游标，两次数过条目的读之间按 Broker 的消息计数之差（`msgInCounter`）乘这个比例来走，页面上的数字都不从这里来。凡是 Penguin 记下来的带游标的读（打开后的第一次、按下发送时那次、跟踪时的每一次，以及 MCP 带游标的调用）都会在读游标之前先读一次 stats：两次读之间算不算“确认移动了游标”、读的位置走过的条目有没有超过派发出去的条数，都从前一次读游标之前的数字算起（确认时间、过期条数、派发条数），这样一条在“读游标”和“读 stats”之间才发出、被交给消费者并确认的消息，不会被误判成“已越过，未证实读到”（按下发送时那次读和发送同时进行，最容易碰上）。代价是每次带游标的读多一次 stats（分区 Topic 是 `partitioned-stats`）。在本地 Pulsar 4.2.4 上量过（2026-11-27，单 Broker、没有流量、每个分区 2 个订阅，各 15 次和 25 次取中位数）：3 个分区时 `partitioned-stats` 约 2 ms（15 KB）、`partitioned-internalStats` 约 4 ms（5 KB）；16 个分区约 2–4 ms（66 KB）和 7–10 ms（25 KB）；64 个分区约 4–5 ms（252 KB）和 25–35 ms（99 KB）；128 个分区约 5–7 ms（501 KB）和 30–50 ms（199 KB）。所以一次按下发送多读一次游标和一次 stats，跟踪时每约 3 秒一次的读是 stats、游标、stats 三个请求。QAT 这类多 Broker 集群还要加上网络往返和分区分在不同 Broker 上的转发，没有量过。另外，每个 Topic 在应用这次运行里第一次被队列读（页面或 MCP）时顺带读一次游标，这样你发送之前 Penguin 就见过游标在哪（`queue::CursorMemory`，“已确认读完”只拿 Penguin 自己读到的游标作证据）。MCP 工具 `broker_queue_snapshot`（`cursors: true`）和 `broker_message_progress` 每次调用读一次，按需，没有最小间隔，只受每个连接最多 4 个并发 Admin 请求的限制（`admin_pool.rs`）。

**为什么这不算违规、也不是遗漏：**

- 这是一个合法的只读 GET，不创建、不修改任何资源。
- `stats` 只能回答"这个订阅报告了多少积压、多少速率"；`internalStats` 才能回答"这个订阅的 Cursor 在 Ledger 里到底停在哪"。`src-tauri/src/broker/internal_stats.rs` 模块文档原话："This is what separates 'consuming slowly' from 'not consuming at all': a subscription can report a reasonable backlog in `stats` while its cursor in `internalStats` has not moved in days." 这正是规格 §7.4 诊断表格里"Backlog > 0，在线 Consumer = 0"和"连续多个采样积压增长"两行想要区分、但仅凭 `stats` 区分不了的信息。
- 规格 §12.4（"明确不允许的操作"）把"未审核的 Internal Stats/配置转储"划在默认 Observe 之外，但同一条也留了口子："需要高级 Internal Stats 时，另建明确的只读操作、按需调用、独立负载预算与权限审核；不默认加入首页刷新。"代码符合这个口子的条件：它是独立的只读调用，不在首页/列表的默认刷新里；工作区和消息视图按需各读一次；唯一的轮询是队列视图跟踪一条已发出消息的那段时间（约每 3 秒、每条最多 10 分钟，见上），MCP 则每次调用读一次。
- 结论：不在 §12.2 表格里是因为规格写表格时把它当作"高级操作"单列在 §12.4，而不是因为它是一次未经审视的试探。本文档把它正式补进白名单，是任务本身要求做的事。

### 2.2 `/admin/v2/clusters`（`list_clusters`）——本次核对中发现的第二个分歧

`§12.2` 表格全文搜索不到 `clusters` 这个词；但 `list_clusters` 在 trait 里是独立方法，`capability.rs::discover` 在每次建立连接时都会调用它，且承担两个职责：

1. **信息性**：把返回的 cluster 名称列表塞进 `CapabilitySnapshot.clusters`，用于连接详情抽屉展示。
2. **保持 `can_write` 未测量**（`capability.rs:113-127`，`unmeasured_write_capability`）：这是 D0 / Stage 0 任务 2 的产物——早期版本靠创建/删除一个 `broker-probe-write-*` Topic 来测试写权限，任务 2 把这个真实写操作移除了（详见 `capability.rs` 模块文档）。只读的 `list_clusters` 无论成功还是 `401/403`，都不能替代独立的 Producer/topic-write ACL 测量，因此当前返回 `can_write: false, can_write_probed: false`，并明确警告“未测量”。

这是同一类"合法只读、有明确理由、只是规格表格没单列"的调用，记在这里以保持完整性。

### 2.3 `/metrics/`（Prometheus 抓取路径，不是 Admin REST）

`capability.rs:211-220` 在 `discover()` 里额外探测 `{admin_url}/metrics/`，用途仅仅是把 `has_metrics: bool` 填进 `CapabilitySnapshot`（是否暴露了 Prometheus 指标，纯信息性，界面上目前没有任何功能读它）。这不是 `/admin/v2/*` 路径，严格说不算"Admin API"，但既然是 discovery 阶段真实发出的 HTTP GET，为完整性一并记录。同样走 `EndpointGuard` 校验，同样不写任何东西，请求失败就静默记为 `false`。

## 3. `/stats` 的五个 Query 参数

运行时的 `AdminRequest::topic_stats()`（位于
`src-tauri/src/broker/observe.rs`）固定拼出；adapter 的
`stats_request_path()` 只保留为测试辅助函数：

```
GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/stats
    ?getPreciseBacklog=false
    &subscriptionBacklogSize=false
    &getEarliestTimeInBacklog=true
    &excludePublishers=false
    &excludeConsumers=false
```

取值全部来自 `src-tauri/src/broker/stats.rs` 里的常量 `TOPIC_STATS_REQUEST_SCOPE`（D0 / Stage 0 任务 1 的产物）。除 `getEarliestTimeInBacklog` 外，其余四个参数与规格 §12.3 的参考请求逐字段一致；`getEarliestTimeInBacklog` 自 Phase 1 起有意改为 `true`（规格 §6.1，Phase 0 V4b），只用于已打开 Topic 的读取——旧版 Namespace 概览对未打开 Topic 的抽样读取使用无年龄范围（`false`，Ruling B13）。五个参数为什么都显式写出（Phase 1 起 `getEarliestTimeInBacklog` 为 `true`，其余为 `false`），而不是干脆不传、让 broker 走它自己的默认值：

| 参数 | 取值 | 理由 |
|---|---|---|
| `getPreciseBacklog` | `false` | 精确计算走 Ledger 遍历，代价高；规格 §12.3 把它定为"仅手动、低频"，默认轮询不用。 |
| `subscriptionBacklogSize` | `false` | **规格 §12.3 明确警告**：v4.0.0 的 REST 实现里，这个参数可能对繁忙 Topic 取 Ledger 锁（源码注释本身提醒高流量时要谨慎）。这是它被设为 `false` 的直接原因，而不是随手挑的默认值。 |
| `getEarliestTimeInBacklog` | `true`（Phase 1） | 已打开 Topic 的工作区读取需要每个订阅的 `earliestMsgPublishTimeInBacklog`（规格 §6.1，Phase 0 V4b）；单次读取慢于刷新间隔时，该 Topic 改用 `false` 的无年龄范围（`TOPIC_STATS_NO_AGE_SCOPE`）。Topic 级 `oldestBacklogMessageAgeSeconds` 从不被采信（V1）。 |
| `excludePublishers` | `false` | 规格默认策略是"精简视图可 true，需要实例详情时 false"——本产品的 Topic 详情页需要完整的 Publisher 实例信息，所以显式要求 `false`。 |
| `excludeConsumers` | `false` | 同上是"需要实例详情"的选择，但这里还有一层更关键的理由：**`excludeConsumers=true` 时 Pulsar 返回 `consumers: []`，这与"这个订阅真的一个 Consumer 都没有"在响应形状上完全无法区分**（`stats.rs` 模块文档 fix round 2 的记录）。`broker::anomaly` 的异常引擎正是从"空数组"这一事实推导出 `BacklogWithNoConsumer`（积压且无 Consumer）这条告警的。如果为了减小响应体而把这个参数设成 `true`，就会把"我们没请求这份数据"伪造成"broker confirmed 没有 Consumer"，凭空制造一次不存在的故障。这正是它被显式钉在 `false` 的理由，也是为什么 `StatsRequestScope`（下方）要把这个标志一路带进异常判断逻辑，而不是让 `anomaly.rs` 自己再猜一次。 |

之所以把这五个值做成一个类型（`stats.rs` 的 `StatsRequestScope`），而不是散落在各处的字面量或注释，是为了让"这次请求实际问了 broker 什么"和"UI/异常引擎被告知可以信任什么"永远不会走散——同一个 `TOPIC_STATS_REQUEST_SCOPE` 常量既拼进 URL，也原样序列化进 `TopicStats.stats_request_scope` 字段（`rename_all = "camelCase"`，与 `packages/broker-contracts/src/topic-detail.ts` 的 `StatsRequestScope` 逐字段镜像）。

## 4. 这份清单记录的是"我们问了什么"，不是"broker 做了什么"

规格 §12.3 原话："未知版本可能忽略不认识的 Query 参数；不能仅凭返回 200 就认定危险选项已被关闭。无法证明安全行为时，降为手动低频读取或停用该操作，并请求版本契约。"

本文档同样只能证明代码在 URL 里写了 `subscriptionBacklogSize=false`，**不能**证明连接的目标 broker（版本未知、可能不是本项目验证过的 4.2.4/v4.0.0）真的按这个参数关闭了 Ledger 锁行为——一个不认识这个参数的旧版本或魔改版本完全可能直接忽略它，behave as if it were `true` or its own default。把这份清单当成"代码请求了什么"的记录是准确的；把它读成"broker 一定照做了"的保证，就是过度承诺，是这份文档明确要避免的读法。

## 5. 有意不调用的端点/操作

| 操作 | 状态 | 理由 |
|---|---|---|
| `POST /admin/v2/brokers/health`（主动健康检查） | **不调用** | 规格 §2.5：Pulsar v4.0.0 的实现会创建 Producer 和 Reader、发送并读取探测消息，"不适合本产品的被动连接检查"。约束 B-06："连接成功检查不得通过发送再接收消息完成"。代码改用两种被动方式代替：`capability.rs` 用一次裸的 `pulsar::Pulsar::builder(broker_url, ..).build()` 握手测二进制协议可达性（不碰任何 Topic），以及用 `list_clusters` 这个已有的只读 Admin 调用侧面证明"Admin API 可访问"。两者都不创建 Producer/Reader，也不发送任何探测消息。 |
| 任何写动词（`PUT`/`POST`/`DELETE` 创建或删除 Topic） | **删除及其他写动词：已移除，不残留；创建：见文末 "The single write verb"** | `capability.rs` 模块文档记录：早期版本（任务 14 的 `probe_write`）会 PUT 一个 `broker-probe-write-<pid>-<ts>` Topic 再 DELETE 掉，用来测写权限；D0 / Stage 0 任务 2 把这段逻辑整段删除，当前只保留“未测量”，永远不再尝试真实写入，符合 B-07（不提供 Topic 创建/删除）、§11.9（禁止自动创建）、§14.3。Phase 1 例外：用户显式发起的 Topic **创建**已由 console 设计规格 §7 重新批准（仅创建，删除仍禁止），见文末 "The single write verb"。 |
| Peek / 按 Message ID 读正文 | **未实现，非本阶段范围** | 规格 §1.4："Admin API 本身存在 Peek、按 Message ID 读取正文等接口……但它们属于另一类数据访问能力，当前产品不调用这些接口，也不把它们混进普通状态查询。"代码里唯一涉及 peek 语义的地方是 `docs/broker/retry-dlq-contract.md` 记录的一次性诊断脚本（`broker_sim` 调试用二进制，不是产品运行时代码路径），生产 `BrokerAdmin` trait 没有任何 peek 方法。 |
| Schema 相关端点（`/schemas/{tenant}/{namespace}/{topic}/schema`、`/schema/{version}`） | **B1：registry 已登记；adapter 已实现** | 路径、版本参数和 `GET` 预算见上方 `latestSchema`/`schemaVersion` 行；本地响应仅为 `synthetic-unverified`，真实版本/shape/权限保持 `external deferred`。 |
| Namespace Retention / TTL / Backlog Quota（`/retention`、`/messageTTL`、`/backlogQuotaMap`） | **B1：registry 已登记；adapter 已实现** | 三个 namespace-scoped `GET` 均保留 raw payload；本地响应仅为 `synthetic-unverified`，真实 policy shape 保持 `external deferred`。 |
| 分区元数据（`/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions`） | **B1：registry 已登记；adapter 已实现** | 使用 `checkAllowAutoCreation=false`，并有缺字段/raw/预算证据；真实 Broker 路由保持 `external deferred`，本地 payload 为 `synthetic-unverified`。 |
| 分区 Topic Stats（`/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats`） | **B1：registry 已登记；adapter 已实现** | aggregate 与 perPartition 分别使用显式 query，受 partition/响应预算约束；真实聚合 shape 保持 `external deferred`，本地 payload 为 `synthetic-unverified`。 |

### 5.1 `/subscriptions`：本文档发现它是死代码，已随即删除

历史版本曾同时存在 `BrokerAdmin::list_subscriptions`、`PulsarAdminRest` 实现和 `/admin/v2/.../subscriptions` 测试桩，但**从任何生产命令到这个方法之间没有调用点**；本轮已将这段死代码从 trait、adapter 和测试替身删除，当前源码不再提供该方法。

这正是旧 Console 切片审核时发现的那个缺陷形态的孪生：旧 Phase 0 发布过一个 `source: "cache"` 值，而没有任何代码路径能产生它；这里是一段完整实现的代码，没有任何路径会执行到它。

规格 §12.2 对「已有订阅名称」一行写的使用规则是「已有 Stats 包含时不重复请求」——**规格自己就认为不该调用它**，因为 `stats` 响应已经带着完整的订阅列表和每个订阅的 Consumer。`topic_detail.rs` 的模块文档也记录了同一判断：设计文档原本规划的第五个命令 `broker_list_subscriptions` 被刻意没有构建。

所以它与 `WriteGuard`/`WritePermit` 的情况不同。后者同样暂无生产调用方，但有**明确的未来消费者**（Phase C 的 `send.execute`），因此裁决 R39 选择保留并在 `security.rs` 顶部写明原因。`list_subscriptions` 没有计划中的消费者，而且它的存在还向每一个测试替身征税——五个 mock 各写了一个没人调用的桩。

**处置：已从 trait 与 adapter 中删除**（连同五个测试桩）。若将来真的需要「不取 stats 只要订阅名」的能力，重新加一个 trait 方法是响亮的改动，比留着一个永不执行的实现诚实；当前 B1 回归以 fresh `cargo test --lib broker::` 证据为准。

## 附：五个「不做」的硬性约束覆盖情况（规格 §1.3）

本文档聚焦 Admin REST 的 GET 调用清单，不重复整张 B-01~B-10 表格；仅指出与本清单直接相关的三条已在上文验证：B-06（不用发消息再收消息做连接检查——见第 5 节）、B-07（不提供创建/删除等写操作——见第 5 节）、B-08（"不把读取成功包装成整个集群健康"——`capability.rs` 的 `CapabilitySnapshot` 字段与警告文案均以"未测量"而非"健康"措辞，例如 `can_write_probed` 的三态设计）。其余约束（B-01~B-05、B-09、B-10）涉及 Producer/Consumer 二进制协议与部署环境，不在 Admin REST 端点清单的范围内。

## Phase 1 console registry additions (2026-10-16)

Spec: `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` §6.1–§6.2, §9 Invariant 9.
Every operation now carries a load class (Phase 0 V6c). Non-loading reads leave the broker's set of
loaded topics unchanged; loading reads are issued only for a topic opened in this session. A per-topic
read V6c did not prove non-loading is classified loading. The golden list is
`src-tauri/tests/fixtures/broker/admin-operation-registry.json`, mirrored by `ADMIN_OPERATION_LOAD_CLASS`.

| Operation ID | Method | Path template | Query profile | Load class |
|---|---|---|---|---|
| `brokerStatsTopics` | GET | `/admin/v2/broker-stats/topics` | none; one broker's slice per answer, so behind a load-balanced admin address it is read over new connections and merged until every active broker's slice is seen (at most 3 × the active brokers); a topic a partial merge does not list is unknown, never idle (CP UAT 2026-11-29) | non-loading (V6c) |
| `activeBrokers` | GET | `/admin/v2/brokers/{cluster}` | none; only how many brokers are active (for the merge above), read when the connection lists exactly one cluster | non-loading |
| `brokerRuntimeConfiguration` | GET | `/admin/v2/brokers/configuration/runtime` | none; reduced in Rust to seven named keys (the seventh, `topicLevelPoliciesEnabled`, is Ruling F5), never logged, cached or exported. The Add Pulsar check (`broker_check_draft`, `admin_rest::authorization_enabled`) reads it through its own path and keeps one key only, `authorizationEnabled`, once per typed token: readable with authorization on means that token is a superuser; a 401/403 means "not verified" | non-loading |
| `namespaceInactiveTopicPolicies` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/inactiveTopicPolicies` | none; 200 with an empty body means unset | non-loading |
| `namespacePermissions` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/permissions` | none; read only by the Add Pulsar check (`broker_check_draft`) to see whether the send token's role may produce and the reading token's role may consume; tenant admins only, a 401/403 means "not verified" | non-loading |
| `topicInactiveTopicPoliciesApplied` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/inactiveTopicPolicies` | `applied=true` | loading (unprobed) |

### The single write verb (B-07 superseded for create only)

Spec §6.2, §7: the user approved topic **creation** only; deletion stays forbidden and no delete
endpoint exists. The allowlist contains exactly one write verb, `PUT` (Invariant 7), asserted by
`the_allowlist_has_exactly_one_write_verb_and_no_peek_route` in `observe_tests.rs`. The PUT lives in
`src-tauri/src/broker/adapters/pulsar/admin_write.rs`, requires a `WritePermit` issued for
`broker.topic.create` (read-only connections cannot mint one; a permit for any other action is refused
before anything is sent), and is never retried. Its one production caller is `broker_create_topic`
(`src-tauri/src/broker/commands/create_topic.rs`): a read-only connection is refused from the stored
row before its secret is read; then name and partition validation; then the list-based existence check
(plain and partitioned lists, both non-loading); then the one PUT.

| Operation ID | Method | Path template | Body | Status mapping (Phase 0 V6/V6b) |
|---|---|---|---|---|
| `createNonPartitionedTopic` | PUT | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}` | none | see the table below |
| `createPartitionedTopic` | PUT | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions` | `N` (JSON integer) | see the table below (409 includes metadata-only after GC) |

How far the request got decides what may be said (Rulings B14, B19, B20, G1); only a definite answer
says "not created":

| What came back | Result (`code` for a failure) |
|---|---|
| any 2xx (204 from Pulsar; 200/201/202 from a proxy), even if the body then fails to arrive | `created` |
| 409 | `alreadyExists` |
| 412 | `invalidName` |
| 401 / 403 | `forbidden` (credentials / permission denied) |
| any other 4xx | `transport` — "The topic was not created: …" |
| 3xx | refused as a redirect (never followed) — `transport`, nothing created |
| connection never opened (nothing was sent) | `transport` — "The topic was not created: …" |
| any 5xx, or no status back (timeout, reset, unreadable response) | one non-loading list read: listed → `created` with the listed layout (`partitioned`, listed partition count, possibly 0); absent or unreadable → `outcomeUnknown` — "The topic may have been created; refresh the list to check." Never re-sent. |

No `subscription/*/position/*` (peek) route is registered (Invariant 8).

## Queue view: `topicPartitionedInternalStats` (added 2026-11-27)

`GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-internalStats`, no query, scope topic,
load class **loading**. Reason: the Broker queue view (and the MCP tools `broker_queue_snapshot` /
`broker_message_progress`) must say whether a subscription has really read a message you sent. The only
evidence Pulsar gives without consuming is each subscription's cursor in every partition
(`markDeletePosition`: everything at or before it is acknowledged, or was skipped, cleared, reset or expired
past; `readPosition`: where its dispatcher reads next, so what lies before it has been read from storage,
which puts it in a consumer's hands only while one is attached, the subscription is not Key_Shared and
nothing waits for redelivery). The plain `internalStats` read gives that for one partition per request; this
route gives every partition in one GET (a plain topic's cursors come from `internalStats`, §2.1). Both are
read only for a topic opened in this session (Invariant 9). The page reads them on the first queue read of a
view until a read in this run has counted the entries per message of any one of the topic's partitions (one
`partitioned-internalStats`, or `internalStats` for a plain topic; so once per topic per run, not once per
view; a partition that had no message at that read moves one entry per message in the picture until the next
read with the cursors, and no number on the page changes), at once when Send is pressed (so the look a read is
proven against is from just before the message landed), and while one of its sends is still followed: about
every 3 seconds, at most 10 minutes per send, plus one read at once when following starts, when the view is
shown again and on confirm or retry. A read with the cursors counts each partition's entries
(`entriesAddedCounter`, the unit its backlog counts: a producer's batch is one entry), so a lane moves by
entries from the first read, even when another reader (an AI tool) was the topic's first; between such reads
it moves by the broker's message count (Δ `msgInCounter`) times the entries per message the partition last
showed (kept per topic for the run), and no number on the page comes from that. Any queue read (page or MCP)
also reads them once on the first read of a topic in the app's run, so Penguin has seen the cursors before
the next send.
The MCP tools read them on demand, once per
call (`broker_queue_snapshot` with `cursors: true`, every `broker_message_progress`), with no minimum gap; a
call without a `sessionId` also opens and closes the topic. Only the admin pool's 4 concurrent requests per
connection bound them. When cursors are read they are read first and the per-partition stats right after,
so a subscription's numbers are never older than its cursor; every read Penguin keeps that reads the cursors
(a view's first read, the read at a press of Send, each follow read, an MCP call) also reads the stats once
just before them, and the next window starts from those numbers (acknowledgement time, expiries, dispatch
count), so an acknowledgement or a dispatch landing between this read's cursors and its stats counts in the
window it moved the position in. The read at a press of Send runs while the message is sent, so it is the one
most likely to see that. Cost: one more stats or partitioned-stats per read of the cursors. Measured on the
local Pulsar 4.2.4 (2026-11-27; one broker, no traffic, 2 subscriptions per partition; medians of 15 and 25
runs): `partitioned-stats` (per partition) about 2 ms / 15 KB at 3 partitions, 2-4 ms / 66 KB at 16, 4-5 ms
/ 252 KB at 64, 5-7 ms / 501 KB at 128; `partitioned-internalStats` about 4 ms / 5 KB, 7-10 ms / 25 KB,
25-35 ms / 99 KB and 30-50 ms / 199 KB. A press of Send therefore costs one cursor read and one stats read
more, and a follow read (about every 3 s, at most 10 minutes per send) is stats, cursors, stats. A
multi-broker cluster such as QAT adds the round trips and the fan-out to each partition's owner; it was not
measured. It changes no cursor and creates nothing
(Pulsar answers it from the managed ledgers already loaded by the open).

What the cursors can and cannot prove (stated in `src-tauri/src/broker/queue.rs` and the tools' notes):
an acknowledged position at or past a message proves a read only against Penguin's own earlier reads
(`CursorMemory`, kept for the app's run per connection and config version; nothing a caller passes counts):
one read saw the position behind the message, and by a later one an acknowledgement moved it
(`lastMarkDeleteAdvancedTimestamp` went up, `totalMsgExpired` did not, `msgOutCounter` did not restart)
while the message was in a consumer's hands (handed out at the earlier read, or read since by a read
position that moved over no more entries than `msgOutCounter` grew). Otherwise it is `passed`: skip,
clear-backlog and reset-cursor move the acknowledged position with no acknowledgement and the read position
with nothing dispatched, an expiry counts itself, and a subscription created later has no earlier read
(measured on 4.2.4: `tests/fixtures/broker/queue/skip-probe.json`). Out of reach of Pulsar's numbers, and
said in the notes: a message already handed to a consumer, then skipped or cleared while another
acknowledgement moves the position, reads as read; redeliveries and batched entries in the same window can
hide a jump of the read position no longer than theirs. `delivered` needs Pulsar to report `msgInReplay` 0.
`waiting.aheadEstimate` counts the entries between the acknowledged position and the message in the
partition's ledgers as the cursors' read listed them (across a rollover too; none when a ledger between them
is not listed), never more than the backlog.
A Reader's temporary cursor and `__compaction` are never counted as subscriptions; a message id outside its
partition's ledgers is never placed.
