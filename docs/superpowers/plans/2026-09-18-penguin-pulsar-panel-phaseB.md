# Phase B（Observe 核心补齐）实施计划

> **执行代理要求**：实施本计划时，必须按任务逐项使用 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans`；每个任务都要独立完成测试与证据记录。

**目标：** 在不创建 Consumer / Reader / Subscription、不接收消息、不执行写操作的前提下，补齐 Penguin Pulsar Panel 的 Observe 数据契约、只读 Adapter、Topic Detail 和核心排查 UI，并形成可复现的 `B-local` gate。

**架构：** Phase B 只扩展经过 allowlist 审核的 Admin REST 读路径。Rust 负责请求、响应限制、错误分类、数据正规化和 IPC 契约；TypeScript 只消费 tagged union，不从 `null`、`0` 或空数组推断事实；React 只渲染已标记的证据状态。Schema/Policies 在本阶段完成最低限度的只读数据契约和基础展示，版本差异、字段解释、历史/回放和 Developer UX 留到 Phase D。

**技术栈：** Rust/Tauri、`reqwest`、`serde`、SQLite topology cache、TypeScript、React、Vitest、Node `node:test`、Playwright Chromium E2E、本机 Pulsar fixture/mock transport。

**规格依据：** `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md` §3、§8–§10、§12、§14–§15、§19、§20、§22；`docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md` Phase B 映射；`docs/pulsar-panel-progress.md` 当前路线。

## 独立 review 输入（2026-09-18）

- **Claude Code**：对本阶段摘要和范围做 scoped review，结论为 `CONDITIONAL GO`；建议先完成 B0 语义/allowlist/cache/capability，再做 adapter、数据覆盖、UI/E2E 和 pause/stale，并把导出 UI、历史/回放、快捷键/模板和 capability matrix 展示留到 Phase D。
- **DeepSeek**：独立 review 支持在 `A-local PASS` 后开始本机 Phase B，但要求只声明 `B-local`；重点风险为 No Consumer、allowlist drift、状态压平、partition coverage、cache 环境隔离、取消/预算和 Rust/TS/IPC 一致性；没有把本阶段标记为已完成的正式 verdict。
- 以上是计划评审输入，不是代码实现、设备运行或真实 Broker 证据；Phase B gate 仍只认本计划定义的可复现 evidence matrix。

### Review synthesis and design rulings (2026-09-18)

- **共同结论：** B0 可以开始；B1 必须等待 B0 的运行时 operation registry、状态契约和 cache identity 落地。两次 review 都没有把当前代码或任何未运行测试视为 Phase B 证据。
- **状态模型：** `availability` 与 `freshness` 是两个正交维度。`known` / `unknown` / `notRequested` / `unsupported` / `forbidden` / `unauthorized` 表达可得性；`partial` 通过 `coverage { covered, total, failed[] }` 修饰已返回的数据；`stale` / `skewed` 通过 freshness 修饰，不得把 partial+stale 压成一个互斥标签。旧 `BacklogAge`、`ConsumerTimestamp`、`SubscriptionType` 不变。
- **HTTP 语义：** 401 保留为 `unauthorized`/`AuthenticationFailed`，403 为 `forbidden`；404 不自动等于 unsupported，只有 capability/version 或明确 endpoint-not-found 证据才可标为 `unsupported`，资源不存在保持 `unknown`/资源缺失原因。
- **Allowlist：** 运行时只允许静态注册的 GET operation；路径按结构化 segment 构造和校验，query key/value 使用 operation-specific profile，未登记 operation、额外 query、非 GET 和 path traversal 全部 fail closed。文档清单必须与 registry 有测试锚点。
- **Cache identity：** topology list 继续可缓存，但 key 必须包含 connection、环境 fingerprint、domain、tenant、namespace、topic、operation 和 canonical query profile；更新 Admin URL/TLS/auth 配置时主动失效旧 snapshot。live stats/partition diagnostics 不得被旧 topology cache 冒充。
- **验证边界：** Pulsar 具体响应 shape、404 原因区分和 SRE whitelist 后的真实连通性继续标记 `EXTERNAL_DEFERRED`；本阶段必须用 local mock/fixture 完成本地可验证的契约、错误、预算、取消、并发、缓存和 UI 证据。

### §15.2 本机实现裁决（2026-09-18）

- Schema / Policies 属于 slow Observe sections：首次 Topic Detail 请求后按同一 Topic/environment 缓存 5 分钟；显式 Refresh 设置 force-refresh，立即重新读取。
- Partitions 默认 `notRequested`；只有打开 Partitions view 才把 partition metadata 和 `perPartition` stats 加入请求。切换 Topic、关闭 detail 或 namespace/environment 变化会清除打开状态。
- Topic Detail、Topology、Topic List 共用 FIFO `withBrokerPollingSlot`，最多 4 个并发 IPC read slot。这是 WebView→Rust 的本机预算，不宣称 Rust 内部 Admin HTTP 请求数已被精确观测为 4。
- 401/403 在首次、自动、手动和 resume 入口停止对应 Topic Detail、Topic List 或 tenant/namespace chain 的后续自动轮询；Topic Detail/Topic List 的 stop 响应会立即使 scheduler epoch 失效，Topology 则用 tenant/namespace 独立 latch 和 timer guard 阻止被停止链路的下一次读取。auth stop 后的分页/Partitions 按需读取也保持 stopped；显式 Refresh 或 Topic Detail 的 Resume 是恢复入口，三个 surface 的 auth latch 独立清除。429/503/TIMEOUT 使用 bounded exponential backoff + jitter，总延迟（含 jitter）不超过 5 分钟。页面 hidden/offline 通过 request sequence 逻辑失效 late response；Tauri `invoke` 没有 `AbortSignal`，所以不把它写成 transport abort。
- slow section 的失败 tagged status 也进入五分钟 snapshot cache；手动 Refresh 是强制重取入口。被逻辑失效的在途 IPC 在 invoke 返回前仍占用共享 slot，不能写成底层 HTTP 已取消。

## 全局约束

- `A-local` 已通过，允许开始本机 Phase B；`A-external` 因 external Pulsar 需要 SRE whitelist，保持 `DEFERRED（Blocked/Not run）`，不作为本机实现证据。
- Phase B 的结论只能写成 `B-local`；不得把本机 fixture、mock、浏览器 IPC stub 或静态分析写成真实目标环境通过。
- Observe 只能使用 allowlist 中的 Admin REST 读操作；禁止万能 `adminRequest(method, arbitraryUrl, body)`。
- 产品运行路径不得构造 Consumer、Reader、TableView、Subscription，不接收消息，不 ACK/NACK，不创建/删除 Topic，不修改 Subscription、Cursor 或 Policies。
- 读取成功不等于集群健康、Producer 权限或业务成功；`binary handshake reachable` 不得推导为 `canProduce=true`。
- 现有 `BacklogAge`、`ConsumerTimestamp`、`SubscriptionType` 等 sentinel-specific 类型必须保留；Phase B 不得用通用 `null` 覆盖真实零值、`never`、`noBacklog` 或 `unset`。
- Topic list 可以继续使用结构化 cache；stats、subscriptions、consumers 和 partition 诊断数据必须说明 live/cache/freshness 来源，不能跨 `connection/environment/tenant/namespace/topic/query` 串缓存。
- 每个新增端点都必须有超时、响应体大小、并发/分页预算、逻辑取消/late-response、错误分类和资源回收证据；Tauri IPC 的 transport abort 能力若不存在，必须单独记录为 limitation。
- Phase B 不实现 `send.prepare`、`send.execute`、发送历史、自动重试或用户级 pending-record；这些属于 Phase C 或更后续阶段。

## Phase B 范围边界

| 本阶段保留 | 本阶段不落地；只保留必要契约或记录 | 归属 |
|---|---|---|
| Producers 只读视图 | capability matrix 的底层 probe/data contract | Phase B 数据层；展示界面 Phase D |
| Schema 最新版本只读读取与基础展示 | 脱敏诊断字段规则 | Phase B 契约；导出 UI Phase D |
| Retention / TTL / Backlog Quota 只读读取与层级标识 | 导出文件、分享、历史/回放 | Phase D |
| Partition / `partitioned-stats` 下钻与 coverage | 快捷键、Payload 模板、有限历史 | Phase D |
| persistent / non-persistent 识别与只读展示 | Schema 版本 diff、复杂字段解释 | Phase D |
| `observe.pause`、`stale`、`partial`、`notRequested` 语义 | 长时间历史曲线与性能优化 | Phase E / 独立回归 gate |

> 上游 §20 将完整 Schema/Policies Developer UX 放在 Phase D。本计划只把“读取、正规化、权限/不支持状态、最低限度的 Topic Detail 展示”前移为 Observe 数据闭环；不改变上游产品阶段定义。

## 文件与职责映射

| 文件 | 当前事实 / Phase B 责任 |
|---|---|
| `src-tauri/src/broker/ports.rs` | `BrokerAdmin` 目前已有版本、拓扑、Topic stats、internal stats 读端口；Phase B 只增加审核后的读方法 |
| `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` | Admin REST 的路径编码、请求参数、响应限制和 allowlist 实现边界 |
| `src-tauri/src/broker/commands/topic.rs` | persistent Topic 列表、partition folding、分页和 topology cache 入口 |
| `src-tauri/src/broker/commands/topic_detail.rs` | `broker_get_topic_detail`、`broker_get_overview`、live stats 和 partial sample 现有入口 |
| `src-tauri/src/broker/commands/cache_read.rs`、`cache.rs` | read-through cache 与 `Fresh/Stale/Skewed/Absent` 语义；Phase B 必须保持环境隔离 |
| `src-tauri/src/broker/stats.rs`、`internal_stats.rs`、`envelope.rs`、`capability.rs` | stats sentinel、错误 envelope、能力 probe 和错误来源；Phase B 扩展时不能丢失既有语义 |
| `packages/broker-contracts/src/topic.ts`、`topic-detail.ts`、`capability.ts`、`envelope.ts` | Rust ↔ TS 的 Topic、Stats、Capability、Envelope 线格式；新增状态必须由契约测试钉住 |
| `src/hooks/useBrokerTopology.ts`、`useTopicDetail.ts`、`useBrokerOverview.ts` | 现有 Observe 数据获取、refresh、错误 envelope 和 stale 处理入口 |
| `src/components/broker/TopicTable.tsx`、`TopicDetailPanel.tsx`、`SubscriptionTable.tsx`、`ConsumerTable.tsx`、`BrokerTopicsTab.tsx` | 现有 Topics/Topic Detail/Subscription/Consumer 展示；Producers、Partitions、Schema、Policies 在此边界内扩展 |
| `docs/api-allowlist.md` | 每个新增 Admin REST 路由、Query、理由和版本适用范围的权威清单 |
| `src-tauri/src/broker/*_tests.rs`、`src/hooks/__tests__/*`、`src/components/broker/__tests__/*`、`tests/e2e/broker-panel.spec.ts` | Rust、契约、Hook、组件、浏览器层证据；不得用单层测试代替完整 gate |

## 任务顺序

### Task 1（B0）：Observe 语义、allowlist 与环境边界

**文件：**

- 新建：`src-tauri/src/broker/observe.rs`
- 新建：`packages/broker-contracts/src/observe.ts`
- 修改：`src-tauri/src/broker/mod.rs`、`src-tauri/src/broker/ports.rs`、`src-tauri/src/broker/capability.rs`
- 修改：`packages/broker-contracts/src/index.ts`、`packages/broker-contracts/src/capability.ts`
- 修改：`docs/api-allowlist.md`
- 测试：`src-tauri/src/broker/observe_tests.rs`、`tests/broker-phase-b-docs.test.mjs`

**接口约束：**

- Rust 与 TS 共享 Observe 的 availability 状态：`known`、`unknown`、`notRequested`、`unsupported`、`forbidden`、`unauthorized`；`partial` 由 coverage 修饰，`stale`/`skewed` 由 freshness 修饰。这样 partial+stale 可以同时表达，不覆盖既有 sentinel-specific 类型。
- `known` 可以携带真实 `0`；必须用测试证明“Broker 明确返回 0”和“没有请求/没有字段”不会混淆。
- `partial` 必须携带 `covered/total/failed`；stale/skewed 必须携带 `observedAt/ageMs/reason`（skewed 可明确 age 不可计算）；`unsupported` 必须允许记录 Broker/SDK 版本依据。
- `forbidden` 是 403 权限事实，`unauthorized` 是 401 认证事实，均不得降级为 `unknown` 或 `0`；响应级错误仍保留 `ResultEnvelope` 的原始 error/source。
- 404 不得默认映射为 unsupported：没有 endpoint/version 证据时保持 unknown，并保留资源/响应原因。
- `CapabilitySnapshot` 的 probe 数据留在 Phase B；matrix 的展示和交互留在 Phase D。

- [x] **步骤 1：** Rust/TS tagged-union round-trip 测试已覆盖真实 0、缺字段、显式 null、未请求、403、404/unsupported、partition partial、stale/skewed、未知字段和 coverage 边界。
- [x] **步骤 2：** Rust/TypeScript 契约测试已运行；旧的 `BacklogAge`、`ConsumerTimestamp`、`SubscriptionType` wire shape 保持不变。
- [x] **步骤 3：** 已定义 16 个 Admin operation ID、GET method、精确 path template、query profile、10 秒超时、16 MiB 响应上限、资源 scope，并同步 `docs/api-allowlist.md`。
- [x] **步骤 4：** allowlist 正向/负向测试已覆盖未登记路径、Query、非 GET、非规范编码、dot traversal、重复 key、预算和 delimiter；全部 fail closed。
- [x] **步骤 5：** cache identity 已包含 `connectionId`、environment fingerprint、tenant、namespace、topic、domain、operation、canonical query 和 request path；空隔离维度、维度/path/suffix 不一致均拒绝。
- [x] **步骤 6：** Claude Code 与 DeepSeek 独立复核均为 `ACCEPT（B-local；不含 external）`；真实 Pulsar/SRE whitelist 保持 `EXTERNAL_DEFERRED`。

**B0 门禁：** 已通过本机证据：Observe 26 tests、Admin REST 20 tests、Security 35 tests、`cargo test --lib broker::` 回归、Node B0 5 tests、TypeScript typecheck、No Consumer/Reader 静态边界、cache identity 和 `git diff --check`；外部 Pulsar 证据不在本地门禁内。

### Task 2（B1）：Observe Adapter 与只读端点

**文件：**

- 修改：`src-tauri/src/broker/ports.rs`
- 修改：`src-tauri/src/broker/adapters/pulsar/admin_rest.rs`
- 修改：`src-tauri/src/broker/commands/topic.rs`、`topic_detail.rs`
- 修改：`src-tauri/src/broker/stats.rs`、`internal_stats.rs`
- 修改：`docs/api-allowlist.md`
- 测试：`src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`、`src-tauri/src/broker/stats_tests.rs`、新增 Observe adapter fixture tests

**只读端点范围：**

| 能力 | 参考路径 | 证据要求 |
|---|---|---|
| Non-persistent Topic list | `/admin/v2/non-persistent/{tenant}/{namespace}` | 目标版本未知时返回 `unsupported`，不任意试探 |
| Partition metadata | `/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions` | 明确 `checkAllowAutoCreation=false` 与响应预算 |
| Partition stats | `/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitioned-stats` | 只按需调用，带 partition 数量/并发上限 |
| Latest Schema | `/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema` | 只读，非法/缺失版本不能伪造默认 Schema |
| Schema version | `/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}` | 只在版本明确且能力已知时调用 |
| Retention / TTL / Backlog Quota | Namespace read paths | DTO 标明 policy 层级，不当作 Topic 自身配置 |
| Producers | Topic stats 的 `publishers` | 扩展解析前先固定字段、缺失和权限语义；不创建 Producer |

- [x] **步骤 1：** 为每个端点写成功、空响应、字段缺失、404/unsupported、403/forbidden、超时、超大响应和非法 JSON fixture。
- [x] **步骤 2：** 先运行失败测试，确认新端点未接入或错误分类不完整。
- [x] **步骤 3：** 只通过 `BrokerAdmin` trait 接入 Rust adapter；禁止从 command 直接拼接任意 URL。
- [x] **步骤 4：** 为每个请求固定超时、响应体上限、Query 白名单、重定向策略、逻辑取消/late-response 防护和结构化错误来源；Tauri IPC 无 `AbortSignal` 的边界已记录。
- [x] **步骤 5：** 将 raw response 映射为 B0 状态模型；不能把 403、缺字段、未知版本和空数组压成同一个状态。
- [x] **步骤 6：** 运行 adapter、stats、security 和 allowlist 测试，保存端点到测试用例的 mapping。

**B1 门禁：** `B-local Verified`：所有 8 类端点（partitioned stats 按两个 query mode 计）均有 allowlist、exact request、success/empty/missing/error/budget 证据；Observe 运行路径无 Producer/Consumer/Reader/Subscription 创建调用。外部 Broker/SDK/Proxy 互操作仍为 `EXTERNAL_DEFERRED`，不计入本地通过。

### Task 3（B2）：数据正规化、Partition coverage 与缓存隔离

**文件：**

- 修改：`src-tauri/src/broker/topic_folding.rs`、`stats.rs`、`internal_stats.rs`
- 修改：`src-tauri/src/broker/cache.rs`、`commands/cache_read.rs`、`commands/topic.rs`
- 修改：`packages/broker-contracts/src/topic.ts`、`topic-detail.ts`、`observe.ts`
- 修改：`src/components/broker/broker-value.ts`
- 测试：`src-tauri/src/broker/stats_tests.rs`、`src-tauri/src/broker/stats_sentinels_tests.rs`、`tests/broker-topic-folding.test.mjs`、`tests/broker-pagination.test.mjs`、新增 partition/coverage tests

- [x] **步骤 1：** 固定 logical Topic 与 expanded partition 的唯一归并规则；父 Topic 不得和子 partition 重复计数。Rust/TypeScript 都会跳过已注册 parent、去重 raw topic 和 expanded partition。
- [x] **步骤 2：** 定义 aggregate 与 per-partition 的字段来源、单位、采样时间和 `covered/total/failed` 计算。aggregate 只保留 Broker 提供的 aggregate；per-partition coverage 的 `total` 优先来自 `metadata.partitions`，缺失时为 `returned + failed`；缺少可追溯 failed 集合时 fail closed，不猜测缺失分区。
- [x] **步骤 3：** 覆盖全部成功、单 partition 失败、多个 partition 失败、总览预算边界、persistent/non-persistent、环境切换 A→B→A。超过 256 个 partition 拒绝，不静默截断。
- [x] **步骤 4：** 保留大整数字符串和既有 sentinel；计数器重置不得制造负速率或虚假异常。
- [x] **步骤 5：** 验证 cache key、TTL、stale/skewed 行为；tenant/namespace/topic topology key 现在显式包含 connection、environment、domain/resource、维度、operation 和 query profile；live stats 不走 topology cache。
- [x] **步骤 6：** 已运行 Rust 与 Node property/contract focused tests，并保存聚合样例、coverage 和输出；`tests/fixtures/broker/topic-folding-parity.json` 现在由 Rust 与 TypeScript 两侧共同消费，覆盖 mixed-case/separator/non-ASCII 排序与超出 `u64` 的 partition suffix。

**B2 门禁：** 本机实现与 focused evidence 已通过：没有重复计数、partial coverage 可追溯、环境切换无串数；B0 的 Observe contract tests 已覆盖真实 0、unknown、notRequested、unsupported、forbidden、unauthorized、stale/skewed 的负向与正交性。shared Rust/TS folding fixture 已补齐；B5 full matrix 后，DeepSeek 与 Claude Code scoped follow-up 均为 `ACCEPT`，因此 B2 当前为 **`B-local Complete`**。ignored/external 边界仍单独保留；B3/B4 的实现证据不升级为 external/production-ready。

### B2 本机 evidence（2026-09-18）

- Rust：`cargo test --manifest-path src-tauri/Cargo.toml --lib broker::` 为 `261 passed, 3 ignored`；`broker_cache` `14 passed`；`broker_topology` `8 passed`；`broker_topic_detail` `6 passed`；`cargo fmt --check` 通过。
- Node/TypeScript：topic folding、pagination、property、10,000-topic performance、Phase B docs B0/B1/B2 focused tests 通过；workspace `tsc --noEmit` 通过；`git diff --check` 通过。
- Cache：`A→B→A` fingerprint/key 稳定；tenant/namespace/topic key 的 connection/environment/domain/operation/query profile 维度有断言；TTL、stale、skewed、corrupt/failed-refresh fallback 有本机测试；live stats 没有 read-through topology cache 路径。
- Partition：255/256 接受、257 fail closed；aggregate 不由 per-partition 求和；single failed partition、重复/空 failed identity、counter reset 都有测试。
- 证据边界：上述均为本机源码/fixture/mock 或 localhost fixture 证据；`broker::` 的 3 个 ignored 是 secure Pulsar binary 测试（需要 `broker-pulsar-secure`），不是 B2 绿色证据。真实目标 Pulsar、版本/权限/response shape/Proxy/SRE whitelist 仍为 `EXTERNAL_DEFERRED`。
- Reviewer：DeepSeek 首轮为 `CONDITIONAL`（summary-based，未连接真实 Broker），修复 parity/coverage/边界后 follow-up 为 `ACCEPT`；Claude Code 首轮为 `CONDITIONAL`（指出 B4 network rejection evidence 缺口），补测试与 paused/redaction/environment 修复后 follow-up 为 `ACCEPT`。两者都是 scoped reviewer evidence，不是 external Broker evidence。

### Task 4（B3）：Topic Detail 与核心 Observe UI

**文件：**

- 修改：`src/hooks/useBrokerTopology.ts`、`useTopicDetail.ts`、`useBrokerOverview.ts`
- 修改：`src/components/broker/BrokerTopicsTab.tsx`、`TopicTable.tsx`、`TopicDetailPanel.tsx`、`SubscriptionTable.tsx`、`ConsumerTable.tsx`
- 新建或修改：`src/components/broker/ProducerTable.tsx`、`PartitionTable.tsx`、`SchemaPanel.tsx`、`PolicyPanel.tsx`
- 修改：`src/components/broker/broker-value.ts`
- 测试：`src/hooks/__tests__/useTopicDetail.test.tsx`、`useBrokerOverview.test.tsx`、`src/components/broker/__tests__/*.test.tsx`、`tests/e2e/broker-panel.spec.ts`

- [x] **步骤 1：** Overview、Subscriptions、Consumers、Producers、Partitions、Schema、Policies 均有状态展示测试；新增 Observe sections 组件覆盖全部 tagged status/freshness/coverage。
- [x] **步骤 2：** B2 的 tagged union 直接传到 UI；组件不通过 `null`、空数组、`0` 或错误文案推断可用性。
- [x] **步骤 3：** Producers、Partitions、Schema、Policies 已实现基础只读展示，保留 freshness、采样时间、coverage、source（仅在 observation 提供时）和 forbidden/unsupported/unknown/notRequested。
- [x] **步骤 4：** Topic Detail 复用一个 `TopicDetail` snapshot；Observe sections 不导入 client、不发起第二次 stats 请求。
- [x] **步骤 5：** React focused tests 与真实 Chromium + in-memory IPC stub E2E 已运行；E2E 断言 Observe IPC 无写入、无 Consumer/Reader 路径。
- [x] **步骤 6：** workspace typecheck 与完整 build 已在 B5 组合 gate 通过；e2e typecheck 与 contract package build 同样通过。

**B3 门禁：** 已达到 **`B-local Complete`**；七个 Topic Detail 区域有 UI 证据，Chromium 流程不把读取成功写成集群健康或业务成功。full matrix、No Consumer boundary 和双 reviewer closure 由 B5 记录。

### Task 5（B4）：Pause、Stale、Non-persistent 与诊断契约收口

**文件：**

- 修改：`src/hooks/useTopicDetail.ts`、`useBrokerOverview.ts`、`src/components/broker/BrokerTopicsTab.tsx`、`TopicDetailPanel.tsx`
- 修改：`src-tauri/src/broker/cache.rs`、`src-tauri/src/broker/envelope.rs`
- 修改：`packages/broker-contracts/src/observe.ts`、`envelope.ts`
- 测试：对应 Hook/组件测试、`tests/broker-property.test.mjs`、新增 pause/stale/non-persistent tests
- 文档：`docs/api-allowlist.md`、Phase B evidence report

- [x] **步骤 1：** pause 只停止自动刷新，不清除最后一次可解释数据；界面显示最后 envelope 采样时间和 stale/paused 说明。
- [x] **步骤 2：** 恢复刷新立即发起一次新 response；旧数据在 response 到达前保持 stale；request sequence 丢弃旧环境/Topic 的 late response。
- [x] **步骤 3：** non-persistent Topic 显示 domain 差异；缺失 storage/backlog 等字段保持 `Unknown`，不复制 persistent 值。
- [x] **步骤 4：** 固定 `phase-b-topic-v1` 诊断摘要和 redaction 规则；不实现 Phase D 的导出 UI、文件分享或历史/回放。
- [x] **步骤 5：** Hook/组件/diagnostic tests 已覆盖 pause/resume、快速切换、error envelope/network failure、late arrival、non-persistent 缺失和 secret/URL redaction。

**B4 门禁：** 已达到 **`B-local Complete`**；pause/stale 不显示实时假象，环境切换不串数据，non-persistent 缺字段明确显示 Unknown/Observe status，诊断摘要不包含 token、Authorization header 或敏感 URL。network rejection、paused manual rejection、late response 和 URL userinfo 保护均有测试。

### Task 6（B5）：B-local 收口与 Phase D handoff

**文件：**

- 修改：`docs/pulsar-panel-progress.md`
- 修改：`docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md`
- 修改：本计划的 evidence table 与 known limitations
- 测试：`tests/broker-phase0-docs.test.mjs`、`tests/broker-phase-a-boundary.test.mjs`、新增 Phase B docs contract test

- [x] **步骤 1：** Rust full tests、Node full tests、UI、typecheck、browser E2E、docs contract、diff check 已运行；文档区分 fixture/mock/Chromium IPC stub、本机 localhost 与未运行 external。
- [x] **步骤 2：** No Consumer 静态检查、allowlist negative suite、状态矩阵、partition coverage、cache isolation、逻辑取消/late-response、slow Observe cache、Partitions on-demand、四 slot budget、401/403 stop 和 retry backoff suite 已运行。
- [x] **步骤 3：** 已审计 `#[ignore]` / skipped / external-unverified；secure/lifecycle/keychain 前置条件与 SRE whitelist 缺口没有被写成绿色。
- [x] **步骤 4：** 已形成 `B-local` evidence matrix，分开记录实现、verified、not run 与 blocked/deferred。
- [x] **步骤 5：** 已更新 Phase D handoff；导出 UI、历史/回放、快捷键/模板、capability matrix 展示、Schema/Policies 高级 UX 不计入 B-local Complete。
- [x] **步骤 6：** 最新实现修复后已重新运行 DeepSeek 与 Claude Code 独立 scoped review；两者最终均返回 `ACCEPT`（`B-local`；不含 external），且没有改变 external deferred 状态。

### B5 组合 gate evidence（2026-09-18）

- Rust：`cargo test --manifest-path src-tauri/Cargo.toml` **449 passed / 26 ignored**；`cargo fmt --check` 通过。ignored 是 secure Pulsar、lifecycle 或 macOS Keychain 等显式前置条件，不算 external 通过。
- Node：`pnpm test` **exit 0**；Phase B folding/docs/boundary/parity tests **30/30**；`git diff --check` 通过。
- UI/build：`pnpm test:ui` **23 files / 260 tests passed**；`pnpm exec tsc -p tsconfig.e2e.json --noEmit` 通过；`pnpm build` 通过；contract/core packages build 通过。
- Browser：`pnpm exec playwright test tests/e2e/broker-panel.spec.ts` **2 passed**；使用真实 Chromium + in-memory IPC stub，不是 live Pulsar 或 Tauri native WebView。
- Reviewer：本轮在新增调度实现后已重新取得 DeepSeek 与 Claude Code 的独立 verdict；DeepSeek 与 Claude Code 独立 scoped reviewer 均返回 `ACCEPT`（`B-local`；不含 external）。旧的 `CONDITIONAL` 仅保留为历史 review 输入，未被沿用为 closure evidence。
- External：真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模预算、网络抖动和 SRE whitelist 仍为 `DEFERRED（Blocked/Not run）`，不计入 B-local。

## Phase B Complete 定义

Phase B 只有在以下条件全部满足时，才可以写成 `B-local Complete`：

- B0–B5 的本机证据可复现；
- Topic Detail 的核心 Observe 区域已具备对应 Rust/TS/IPC/UI 契约；
- Producers、Partitions、Schema、Policies、persistent/non-persistent 的最低只读能力已实现；
- 真实 0、unknown、notRequested、unsupported、forbidden、partial、stale 没有被互相混淆；
- Partition coverage、分页/截断、精度、缓存隔离和请求预算均有测试；
- §15.2 的 slow Observe 五分钟缓存、Partitions 按需加载、共享四个 IPC slot、401/403 stop、429/503/TIMEOUT backoff 和 hidden/offline logical invalidation 均有实现与行为测试；
- Admin allowlist 正向/负向测试通过；
- No Consumer 静态、运行时、浏览器三层证据通过；
- UI 不把读取成功宣称为集群健康或业务成功；
- `B-local` 与 `A-external` 的状态分开记录，不能把本机结果升级成 external 或 production-ready。
- transport-level abort 若不由 Tauri IPC 提供，必须明确记录为未验证能力，不能把 request sequence 逻辑失效写成已取消底层请求。

以下任何一项未满足，Phase B 都是 `NOT COMPLETE`：

- 只完成 Topics 页面；
- 只完成 React/jsdom 测试；
- 用 `null` / `0` 代替多个状态；
- 只证明 mock 端点，没有 allowlist/错误/预算测试；
- 只证明一个 partition 或一个环境；
- 把导出 UI、历史、模板或 capability matrix 展示混入并宣称已完成；
- 用本机 fixture 代替 SRE whitelist 后的真实环境证据。

## 初始证据矩阵

本表是 Phase B 开始前的诚实基线；实施过程中只能把有可追溯命令、测试输出、运行范围和 artifact 的项目改为 `Verified`，不能因为代码已写或 mock 已通过就改成绿色。

| Gate | 必须提供的证据 | 当前状态 | 证据范围 |
|---|---|---|---|
| B0 语义 / allowlist / 环境边界 | tagged-union round-trip、旧 sentinel 回归、allowlist 正/负向、No Consumer 静态边界、cache identity、双 reviewer ACCEPT | `Verified (B-local)` | 本机 contract / static；external deferred |
| B1 Admin REST adapter | 每个端点的成功、空、缺字段、401/403/404/429/503、超时、超大响应、非法 JSON/UTF-8、redirect/304、URL encoding、精确 query、10s/16MiB 与 no-write boundary | `Verified (B-local)` | Rust adapter 29 focused tests；`cargo test --lib broker::` 251 passed / 3 ignored；Node B0+B1 docs 通过；workspace `tsc` 通过；`git diff --check` 通过；synthetic-unverified only；external deferred |
| B2 正规化 / partition coverage / cache isolation | 父 Topic 与 partition 不重计、partial coverage、精度、A→B→A 环境切换、stale/skewed | `Complete (B-local)` | shared Rust/TS parity fixture；full Rust 449 passed / 26 ignored；Node/full focused、cache/topology/coverage、fmt/diff check 通过；reviewer closure 以最新复审为准；external deferred |
| B3 Topic Detail UI / E2E | 七个观察区域的状态渲染、Rust/TS/IPC 一致、Chromium 流程、无 Consumer/Reader/写调用 | `Complete (B-local)` | Observe sections 18/18；相关 hook/component/polling/diagnostic/environment focused tests 121/121；UI 23 files / 260 tests；Chromium 2/2；e2e tsc、contract package、workspace build 通过 |
| B4 pause / stale / non-persistent / redaction | pause 恢复、late response、non-persistent 缺字段、敏感字段不出诊断契约 | `Complete (B-local)` | Hook same-topic envelope/rejection/initial rejection/paused rejection、topic/environment late-response tests；diagnostic/environment tests；redaction summary-only contract 通过 |
| B5 `B-local` closure | Rust、Node、UI、typecheck、build、browser、docs、diff、No Consumer、状态矩阵和 reviewer evidence | `Complete (B-local)` | full Rust/Node/UI/build/browser/docs/static gate；ignored/external audit；最新双 reviewer `ACCEPT`；Phase D handoff 已记录 |
| External matrix | 真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模预算、网络抖动 | `DEFERRED（Blocked/Not run）` | 等待 SRE whitelist；不计入 B-local |

## 必须等待 SRE whitelist 的 external 证据

- 真实 Broker/SDK 版本上的 Admin REST 列表、Stats、Partition、Schema、Policies 路径；
- 真实 Proxy / Lookup / SASE 路由、重定向和目标主机限制；
- 真实权限下 `Forbidden` 与 `Unsupported` 的错误形状；
- 真实 Partitioned / non-persistent Topic 的字段和聚合行为；
- 真实规模下的分页、响应大小、超时、并发和资源预算；
- 真实网络抖动下的 pause/stale 表现。

这些项目在 whitelist 前必须继续写成 `DEFERRED（Blocked/Not run）`，不能用本机 fixture 或 mock 替代。

## Phase D handoff

Phase D 接收以下已由 Phase B 固定的基础契约：Schema/Policies 只读数据、capability probe 结果、diagnostic redaction 规则、stale/partial/unsupported 文案和环境 identity。Phase D 再实现版本 diff/解释、能力矩阵展示、脱敏导出 UI、历史/回放、模板、快捷键和短期曲线；不得重新发明 Phase B 的数据语义。

2026-09-19 的 Phase D 启动评审结论为 `CONDITIONAL GO`：可以不等待 Phase C 的 C4 external 先推进 `D-local`，但 `D-external`、真实环境 ready 和 production-ready 声明仍必须等待 C4/SRE whitelist。详细执行计划见 [`Phase D 执行计划`](2026-09-19-penguin-pulsar-panel-phaseD.md)。

Phase D 的第一步不是直接实现 UI，而是执行 `PD0` 契约与基线冻结：统一 environment identity，明确 capability 的证据状态，分离 Schema/Policies 来源层级与可用性状态，冻结 diagnostics export 的可信 redaction 边界，定义 Template 的重新校验、只读 Replay 和短期曲线的 gap/reset 语义。`D0 / Stage 0` 已被占用，因此 Phase D 使用 `PD0–PD6` 作为实施子阶段名称。
