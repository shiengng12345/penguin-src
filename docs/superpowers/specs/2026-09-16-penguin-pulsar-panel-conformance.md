# Penguin Pulsar Panel —— 产品规格符合性审计与实施计划

> Status: 现行实施依据 · 文档审阅：2026-09-19 · 代码/测试快照：2026-09-19 · Module: `broker`
>
> **上游规格**：[`2026-09-16-penguin-pulsar-panel-product-spec.md`](./2026-09-16-penguin-pulsar-panel-product-spec.md)（1861 行，用户提供）
>
> **本文档的作用**：上游规格定义产品「要什么」，本文档定义在**这个代码库里**它对应什么 —— 哪些已经存在（附文件行号）、哪些违反了、哪些还没有、按什么顺序补。
>
> **本文档取代** `2026-09-16-penguin-broker-phaseA-design.md` 作为后续工作的依据。该文档保留为 Phase A 的历史记录，其 D-A1/D-A2/D-A3 三条裁决仍然有效。

### 阶段命名规则

产品规格 §20 的 `Phase A–E` 是当前唯一的产品阶段命名：A=协议与安全、B=Observe 核心、C=发送闭环、D=Developer UX、E=性能与发布。

仓库中的 `Stage 0` 现在统一称为 **D0 实施前置**；旧文档中的 `Phase 0` 是历史验证阶段，旧文档中的 `Phase A` 是 Console 控制塔历史切片。`StatsRequestScope` 是 D0 的裁决结果，不是产品 `Phase D` 已完成。后续状态不再使用“Phase A 95%”这类无法说明证据等级的总体百分比。

---

## 进度总览（截至 2026-09-18，分支 `feat/broker-module`）

| 阶段 | 内容 | 完成度 | 阻塞于 |
|---|---|---:|---|
| **D0 / Stage 0** | 合规修复 + 本机 JWT/TLS 模拟 | **实现 DELIVERED；runtime closure PASS — Task 5 完整矩阵已通过** | D0 closure 已通过；Phase A external/other-OS/目标版本与 GUI gate 仍独立开放 |
| **旧 Console 切片** | Topic / Subscription / Consumer 观察塔 | **实现已交付；GUI gate 未关闭** | 用户的桌面 GUI 走查 |
| **Phase A** | 协议与安全验证（JWT + TLS） | **`A-local PASS`；`A-external DEFERRED`（`Blocked/Not run`，等待 SRE whitelist，用户已知悉）；整体 gate 未关闭** | A-external：Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS；Linux/Windows runtime 是否属于目标矩阵待定 |
| **Phase B** | Observe 核心补齐 | **`B-local Complete`；B0–B5 本机 gate 与双 reviewer closure 已通过** | 真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模/网络和 SRE whitelist 仍 `DEFERRED（Blocked/Not run）` |
| **Phase C** | Send Message 发送闭环 | **`C-local` 实现、本机证据与双 reviewer 终审已完成；`C4 external` DEFERRED** | 真实发送、权限、目标 Broker/SDK、Proxy/Lookup/SASE 仍依赖 A-external / SRE whitelist |
| **Phase D** | Developer UX | **启动评审 `CONDITIONAL GO`；`D-local` 可先行，PD0 尚未开始；`D-external` DEFERRED** | 先冻结 Phase D 契约；C4/SRE whitelist 仍阻塞 external evidence |
| **Phase E** | 性能与发布 | **未开始** | 预算、兼容矩阵、故障与发布证据 |

**当前 focused evidence**：`broker_secure_tls` **4 passed + 1 filtered**（direct Pulsar client，只证明本机 fixture 与 crate-level TLS/auth 分类；cold-start 由 60s/250ms bounded liveness loop 等待 secure Admin HTTP response + binary listener，实际 TLS/auth 仍由测试主体断言）；`broker_phase_a_binary` **16 passed + 2 filtered**（shipped binary adapter 的本机 supplemental evidence，含实际分区回读与 producer cancellation）；`broker_capability_discovery` **2 passed + 6 filtered**（同样具备 per-probe timeout 的 bounded liveness loop，实际 Admin/auth/version 仍由测试主体断言）；real lifecycle tests **3 passed**（Shared holder、in-flight hard restart 与 holder SIGKILL）；full Rust `cargo test` **390 passed + 26 ignored**；keychain unit **9 passed + 1 ignored**；macOS secure-store runtime **1 passed + 315 filtered**。这些 focused 证据各自有效；D0 是由 canonical gate 与完整矩阵共同关闭，不是由 focused suites 单独关闭，且它们仍不能关闭 Phase A。
**测试层边界**：`pnpm test:ui` 的 **19 files / 185 tests** 是 React/jsdom 组件测试，只证明组件契约，不是真实 Tauri/WebView UI/E2E；它不证明核心排查流程、键盘、环境切换或确认失效。`broker_secure_tls` 是 D0 direct Pulsar client 证据，**不计入 shipped binary adapter 的 Phase A gate**；Phase A 本机 adapter 证据以 `broker_phase_a_binary` 与 lifecycle gates 为准。规格 §19 的属性/模糊、性能/耐久、发布回归及未运行的 SAFE/DATA/SEND/SEC 条目不会因这些 focused evidence 自动变成 verified，具体映射见 Phase A 执行计划 §3.1。
浏览器层补充：当前 `pnpm test:e2e` **4 passed**，使用真实 Chromium 验证 Broker 页面 DOM、键盘、Topics → Topic Detail 流程，以及 Phase C accepted/unknown terminal UI；Tauri IPC 是 in-memory stub，因此它不证明 live Pulsar、Tauri native WebView 或桌面尺寸矩阵。`pnpm typecheck:e2e` 将 harness/config/test 纳入独立 TypeScript 检查。
属性层补充：`tests/broker-property.test.mjs` 当前 **4 passed**，固定 seed 完成 250/500/300/300 次 fast-check runs；它覆盖 partition ownership、HTTP error taxonomy、非法 transport kind fallback 和分页边界；Rust `security --lib` 当前 **35 passed**，补充同源 URL/随机凭据脱敏 property；`admin_rest` **19 passed** 覆盖 path-segment、实际 HTTP wire dot-segment、四种 redirect、304、server reason redaction、chunked exact boundary 与 adversarial HTTP property/limit，`stats` **42 passed** 覆盖 256 KiB future JSON，`batch_frame` **8 passed** 覆盖 256 KiB payload；production-shared binary payload/key/properties/topic bounds 也有单元测试。`src-tauri/fuzz` 的 `stats_json`、`batch_frame`、`rest_path`、`producer_input` 四个 ASAN target 各固定 seed smoke 1,000 runs 无 crash，入口为 `pnpm broker:fuzz:smoke`；`tests/broker-performance.test.mjs` 的 **10,000-topic** 本机合成预算也通过；这些仍不等价于持续 fuzz/corpus 回归、完整资源/大小限制、query/body 参数注入或真实 Broker 性能/耐久测试。

ignored/skipped 审计：Rust `26 ignored` 明确分解为 Phase A secure adapter 16、direct TLS 4、capability 2、real lifecycle 3、macOS Keychain runtime 1；Node `8 skipped` 明确分解为 secure fixture 2、D0 simulator fixture/data 2、installed artifact 1、built Tauri app 1、Vault 加密 push 暂停 2。它们的原因均保留在测试源码/输出中，不把缺失的真实环境伪装成通过。

**Historical full-matrix snapshot**：较早快照记录 `cargo test --lib --tests` **333 passed + 19 ignored**、`pnpm test` **exit 0**、`pnpm test:ui` **181 passed**、`pnpm typecheck` **0**、`pnpm build` **0**，以及旧 `pnpm broker:gate` capability 6 + DLQ 2、10 个业务 Topic 零残留。它早于当前 Task 1–4 closure diff，不能作为当前 runtime closure；Task 5 必须串行重跑 canonical gate 和完整矩阵。

当前 D0 runner 是 `scripts/broker-d0-gate.mjs`；它顺序执行 open-only 四项 capability、secure-only 两项 auth，再恢复并等待 open readiness 后进入 cargo/DLQ，禁止两个 broker 在任何时刻并行。旧文件名仅为兼容入口，不是 historical Phase 0 的重新启用。

**旧 Console gate 尚未关闭**：gate 明文要求「GUI 走查确实执行了，或明确列出未完成步骤」。清单在
`.superpowers/sdd/2026-09-16-penguin-broker-phaseA/task-14-report.md`，11 步，约十分钟。控制者无法启动桌面应用点击，这一项只能由用户关闭。

**Phase A gate 解释**：当前状态是 `A-local PASS / A-external DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）/ overall NOT PASSED`。用户已确认当前无法提供 external Pulsar，本轮不等待或尝试连接它；`A-local` 负责本机协议、安全、错误分类、adapter 一次发送和回收证据；`A-external` 负责公司 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS。A-local 通过后可以进入 Phase B 的实现/验证，但 A-external 通过前不能宣称真实环境 ready 或 production-ready。

### D0 / Stage 0 交付清单

| # | 任务 | 提交 |
|---|---|---|
| 2 | 移除建删 topic 的写探测 | `9292b9bd` |
| 1 | `/stats` 五个安全参数 + `StatsRequestScope` | `4d5b189c` `ad5eabfc` |
| 3 | 64-bit 计数器改十进制字符串传输 | `4e01c231` |
| 3.1 | 拆分超出 400 行上限的 `stats.rs` | `dfa55d5f` |
| 4 | `read_without_ack` 移出 lib | `f1efef09` |
| 5 | `docs/api-allowlist.md` | `5e010a0f` |
| — | 删除死代码 `list_subscriptions` | `992fe87b` |
| 6 | 本机 TLS（JWT + `pulsar+ssl://`） | `3fe07edc` |
| — | 全量审核四项修复 | `a0efb8ed` `e2412739` `249a2290` `40906dea` |

### D0 / Stage 0 全量审核发现的问题（实现修复已交付）

七个任务里只有一个做过独立审核，补做全量审核后发现三条，其中一条**当时正在线上生效**：

1. **【高】订阅表的 Backlog 列每一行都显示「未查询」。** `subscriptionBacklogSize` 实测**不管** `msgBacklog`（两种取值下同为 `0`），它管的是订阅级 `backlogSize`（`-1` → `0`），而本代码库根本没映射那个字段。这是 R42 隔壁字段的重演，且**在同一个提交里发布**。还有一个测试断言真实积压数**不许出现**，把缺陷锁死了。
2. **【高】异常引擎信任了界面已判定不可信的值。** `BacklogOlderThanThreshold` 在线上配置下结构上不可达，且不显示为「无法判定」——空结果读作「每项检查都跑了」。
3. **【中】`excludeConsumers` 只串到异常引擎，没串到 DTO/UI。** 规格那句话的后半句「DTO 必须标记 `notRequested`」被漏掉。

**根因**：171 个 UI 测试的 fixture 全部使用 `true,true,true`，而生产配置是 `false,false,false` ——
**没有任何一个测试按应用实际发布的配置渲染过界面**。已引入 `SHIPPED_SCOPE` 作为默认 fixture，并有契约测试钉住它与 Rust 常量一致。

### 遗留给产品负责人的问题

修复第 2 条之后，`BacklogOlderThanThreshold` 在线上**永远是「无法判定」**，因为 `earliestTimeInBacklog` 恒为 `false`。现在的行为是诚实的（不再假称已检查），但这项能力等于不存在。上游 §12.3 对该参数写的是「需要时按需读取」——建议 Phase B 提供一个按需动作，只为那一次调用打开它，并在界面说明代价。


## 0. 来历，必须说清楚

旧 Console 控制塔的 14 个任务**不是**照上游规格做的 —— 那份规格在 14 个任务全部完成后才出现。旧 Console 切片依据的是 `2026-09-16-penguin-broker-phaseA-design.md`，由 brainstorm 会话产出；它不能被重新命名成产品规格的协议安全 `Phase A`。

两者方向高度一致（上游 §13.1 推荐的技术栈正好是本项目在用的 React + TS + Rust + Tauri 2），但**不是同一份文档，不能假装是**。本文档逐条核对后给出结论。

历史审计基线：分支 `feat/broker-module`，旧 Console 十四任务完成，`cargo test` 302 / `pnpm test:ui` 142 / `pnpm typecheck` 0。另一个 **historical full-matrix snapshot** 是 `333 passed + 19 ignored` 与 `181 UI tests`；当前状态以本文顶部的 focused evidence、runtime closure 和 Phase A 未完成项为准，不能把该旧快照当作当前证据。

---

## 1. 产品边界（采纳上游 §1.3，逐条落到本仓库）

| 编号 | 约束 | 本仓库落实情况 |
|---|---|---|
| B-01 | 运行时不调用创建 Consumer / Reader / TableView | ✅ 生产 `src-tauri/src/` 不定义 `read_without_ack`；仅 `src-tauri/tests/broker_binary.rs` 保留测试专用 helper，产品 lib 在编译边界上不可调用 |
| B-02 | 不创建/删除/修改 Subscription，不移动 Cursor | ✅ 无此路径 |
| B-03 | 不接收消息、不 ACK/NACK、不订阅 | ✅ |
| B-04 | Observe 不初始化 Producer | ✅ `capability.rs` 通过 `binary::probe(BinaryClientConfig)` 做配置一致的连接握手；不碰 topic、不建 producer。状态语义固定为 `binary handshake reachable; Producer permission not measured` |
| B-05 | 只有明确发送操作可创建 Producer | ⏳ 尚无发送功能 |
| B-06 | 连接检查不得「发了再收」 | ✅ 同 B-04。**且未调用 `/admin/v2/brokers/health`** —— 上游 §2.5 警告 v4.0.0 该实现会创建 Producer 和 Reader |
| B-07 | 不提供 Topic 创建/删除等 | ✅ 已移除历史 write probe；`capability.rs` 只执行只读 Admin 调用与 binary handshake，`broker_capability_discovery.rs` 验证探测前后不产生写路径 |
| B-08 | 不把读取成功包装成集群健康 | ✅ `CapabilitySnapshot` 区分「已测量」与「未测量」，`can_write_probed` 即为此 |
| B-09 | 遵守公司权限与网络要求 | ⏳ SASE / 代理通路未验证 |
| B-10 | 安全限制落在可信执行层 | ✅ `security.rs` 的 `WritePermit` 不可伪造（私有字段，无 `Default`/`Clone`/`From`），闸门在 Rust 侧 |

**B-01 的补充说明**：上游 §1.3 特别指出 Pulsar 的 Reader 底层仍是 Consumer + 非持久订阅，TableView 底层是 Reader，因此不能用它们绕过承诺。D0 已将 `read_without_ack` 移出生产 lib；它只作为 `src-tauri/tests/broker_binary.rs` 的测试 helper 存在，产品代码在编译边界上不可调用。

---

## 2. 已符合的部分（旧 Console 切片的工作有效）

| 上游要求 | 本仓库实现 | 位置 |
|---|---|---|
| 不重复统计父 Topic 与子 Partition（§23） | 分区折叠 | `broker/topic_folding.rs` |
| 区分 Broker 接收 ≠ 业务成功（§2.4、§11.5） | `DeliveryNotice` 单一文案来源 | `components/broker/DeliveryNotice.tsx` |
| 出站速率不得命名为「业务处理成功速度」（§4.3） | 全局约束，审核逐条读过每一句用户可见文案 | — |
| Loading/Empty/Forbidden/Stale/Partial/Unknown 分开（§4.5） | `DataTableState` 六态 | `components/ui/data-table-types.ts` |
| 缺失、未请求、无权限与真实 0 分开（§23） | 见下 | — |
| 大整数不因 JSON 往返丢精度（§14.1） | ✅ 十进制字符串线格式，历史缺陷见 §3.3 | `broker/wire_u64.rs`、`broker/stats_tests.rs`、`broker/internal_stats.rs`、`broker-contracts/src/topic-detail.ts` |
| 只调用审核过的操作白名单（§2.4、§12） | `EndpointGuard` + `BrokerAdmin` 固定只读方法 | `broker/security.rs`、`broker/ports.rs`、`docs/api-allowlist.md` |
| Secret 不入 URL / 前端存储 / 日志 / 导出（§16.3） | token 只以 handle 过 IPC；`redact()` 覆盖 Bearer/Basic/userinfo/7 个查询参数 | `broker/security.rs` |

### 2.1 「未知 ≠ 0」这条链，是旧 Console 切片最有价值的产出

上游 §23「数据正确性」整节要求缺失值与真实 0 分开。本仓库为此建立了三个三态类型，且**每一个都是在实测中发现 Pulsar 用 in-band 哨兵值编码「未知」之后补的**：

| 字段 | Pulsar 的哨兵 | 本仓库类型 | 位置 |
|---|---|---|---|
| `oldestBacklogMessageAgeSeconds` | `-1` = 从未有过 backlog | `BacklogAge { Seconds, NoBacklog, Unknown }` | `broker/stats.rs` |
| `lastAckedTimestamp` / `lastConsumedTimestamp` | `0` = 从未 ack | `ConsumerTimestamp { Millis, Never, Unknown }` | `broker/stats.rs` |
| `subscriptions[].type` | `"None"` = 未设置 | `SubscriptionType { Named, Unset, Unknown }` | `broker/stats.rs` |

三者的线格式均由测试钉死，TS 侧是判别联合，消费端是穷尽 `switch`（新增状态会编译失败而非静默落空）。其中 `SubscriptionType` 的修复历史仍保留在 §3.4；不要把那一节的旧代码片段读成当前实现。

---

## 3. 历史违反项 —— **修复已交付，证据状态见顶部**

> 本节保留原始诊断，因为「为什么这是个问题」比「它已经修好了」更值得下次读到。
> 下面的路径、代码片段和旧字段类型描述的是修复前形态，不是当前代码状态。每条下方标注了修复提交。其中三条**在本机永远不会变红** —— 只能靠对着规格读代码找出来。

### 3.1 【高】✅ 已修 `9292b9bd` —— `broker_test_connection` 曾会在目标集群建 topic 再删

**位置**：`src-tauri/src/broker/capability.rs:301`（PUT 建 `broker-probe-write-<pid>-<ts>`）、`:319`（DELETE）

**违反**：B-07（不提供 topic 创建/删除）、§11.9（严格禁止自动创建）、§14.3（`connections.testObserve` 明写「不创建 Producer / Consumer」）

**为什么现在才严重**：本机 Pulsar 无认证，这个探测一直「能跑通」。用户的 QAT token 是 **super-admin scope**，所以在 QAT 上它**会真的执行** —— 在别人的集群上建一个 topic 再删掉。`read_only` 标记能挡，但不是默认值。

**修法**：D0 直接报告「未测量」。只读 Admin API 的响应形状（包括 401/403）不能替代独立的 Producer/topic-write ACL 测量。**绝不能靠实际写一次来证明。** `can_write_probed: false` 这个字段本来就是为「没测过」准备的。

### 3.2 【中】✅ 已修 `4d5b189c` `ad5eabfc` —— `/stats` 曾未带安全参数

**位置**：`src-tauri/src/broker/adapters/pulsar/admin_rest.rs:220`

**违反**：§12.3 —— v4.0.0 的 REST 实现中 `subscriptionBacklogSize` **可能涉及 Ledger 锁**，源码特别提醒高流量时谨慎，且 **REST 默认值与 CLI 默认值不同**。

**修法**：显式带 `?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false`，需要精确值时再按需开启并在 UI 标明代价。

**为什么本机测不出来**：historical snapshot 中的 10 个空 topic 没有 Ledger 压力。QAT 有真实流量时才会显现。

### 3.3 【中】✅ 已修 `4e01c231` —— 64-bit 计数器曾用 JS Number 传，静默丢精度

**违反**：§14.1（「64-bit Counter、Ledger ID、大尺寸字节量等通过十进制字符串或无损结构传给前端」）、§23（「大整数与 Message ID 保持精度和完整性」）

| Rust | TypeScript | 位置 |
|---|---|---|
| `msg_in_counter: Option<u64>` | `msgInCounter: number \| null` | `stats.rs:153` / `topic-detail.ts:127` |
| `storage_size: Option<u64>` | `storageSize: number \| null` | `stats.rs:151` / `topic-detail.ts:125` |
| `backlog_size: Option<u64>` | `backlogSize: number \| null` | `stats.rs:152` / `topic-detail.ts:126` |
| `entries_added_counter: Option<u64>` | `entriesAddedCounter: number \| null` | `internal_stats.rs:123` |
| `messages_consumed_counter: Option<u64>` | `messagesConsumedCounter: number \| null` | `internal_stats.rs:138` |

JS 安全整数上限 2⁵³−1 ≈ 9.007×10¹⁵；`u64` 上限 1.8×10¹⁹。长期运行的高流量 topic 的累计计数器会越过这条线，然后**数字静默变错，没有报错**。

这与本阶段一直在防的是同一类问题 ——「看起来像答案但不是」—— 只是换成了精度形式。

**修法**：serde 侧以十进制字符串序列化，TS 侧类型为 `string`，UI 格式化时用 `BigInt` 或字符串分组。

### 3.4 【高】✅ 已修 `d162be2a` —— `subType` 曾是第三个被压平的同形状哨兵

**位置**：`src-tauri/src/broker/stats.rs`，`normalize_sub_type`

```rust
fn normalize_sub_type(sub_type: Option<String>) -> Option<String> {
    sub_type.filter(|value| value != "None")
}
```

**实测确认**：用户真实的 `fpms_topup` 两个订阅当前均为 `type='None'`，界面 Type 列显示 **"Unknown"** —— 声称 broker 没回答，而 broker 答了。

**违反**：§23（缺失与真实值分开）；并与本仓库自己的裁决 **R22**、**R29** 矛盾 —— 那两条分别为 backlog 年龄和时间戳修过同一个缺陷。

**修法**：`SubscriptionType { Named { name }, Unset, Unknown }`，照 `BacklogAge` 的形状（内部标记、线格式钉测试、TS 判别联合、穷尽 switch）。**不要抽泛型 `Tri<T>`** —— 三者 payload 与领域含义不同，ledger 已就此裁决。

### 3.5 【低】✅ 已处理 `5e010a0f` —— `internalStats` 曾不在白名单内，现已列入 `docs/api-allowlist.md` 并说明理由

**位置**：`admin_rest.rs:223`、`ports.rs`

不算违规 —— 它是合法只读接口，且是区分「消费慢」与「完全没消费」的**唯一**手段（上游 §7 本身也要这个能力）。但 §12.2 结尾要求「暂时未验证的能力显示 Unsupported，而不是调用任意路径试探」。

**修法**：补进白名单文档并写明理由与版本适用范围，或在能力矩阵里标注为待 SRE 确认。

---

## 4. 差距（上游要求，尚未建）

### 4.1 ✅ 已完成 `f1efef09` —— 边界加固
将 `binary::read_without_ack` 移出 lib（仅测试可见），使 B-01/B-03 从「无人调用」变为「编译期不可能」。上游 §1.3 明确警告 Reader 底层即 Consumer。

### 4.2 Observe 补齐

| 能力 | 上游章节 | 备注 |
|---|---|---|
| Producers 视图（跨 Topic 索引） | §3、§8 | stats 已含 `publishers`，未取用 |
| Schema 查看 | §10、§12.2 | `/admin/v2/schemas/...` |
| 只读 Policies（retention / TTL / backlogQuota） | §10、§12.2 | 需标明配置层级 |
| 分区下钻 / `partitioned-stats` | §9、§12.2 | 现仅折叠，不可下钻 |
| non-persistent topic | §12.2 | 现仅 persistent |
| `observe.pause` | §14.3、§4.5 | 暂停刷新，UI 明示非实时 |
| `diagnostics.export`（脱敏） | §14.3、§16.6 | CSV 需处理公式注入 |

### 4.3 Send Message（§11 全文）

状态机八态：`Draft → Validated → AwaitingConfirmation → Sending → Accepted / Rejected / CancelledBeforeSend / UnknownOutcome`

关键约束，按难度排序：

1. **`UnknownOutcome` 不得自动重发**（§11.7）。超时不等于没发出去。重发必须用户明确点击，并提示可能重复。
2. **`confirmationToken` 由可信层生成**（§14.2），绑定内容指纹、权限、会话与有效期，一次性使用。不是前端写个 `confirmed: true`。
3. **仅 Shared Producer**（§11.8）。禁止 Exclusive / WaitForExclusive / ExclusiveWithFencing —— 不能驱逐现有 Producer。冲突只报告。
4. **发送前 Topic 必须已存在**（§11.9），且客户端预检不能单独保证不自动创建，需部署侧配置配合。
5. **最终字节在可信层冻结**（§14.2）。用户确认后不得再格式化或改序列化 —— 金额、大整数、签名字段尤其。
6. 默认 1 条 / 次，1 次/秒/连接，每 Topic 并发 1（§11.11）。

### 4.4 本地存储与审计（§14.4、§16.5）
`favorites`、`payload_templates`、`send_history`、`metric_samples`、`audit_events`。发送历史默认不存 Payload 正文。

### 4.5 `Metric<T>` 结构性改造（§14.1）—— **R34 已裁决为不在当前范围照搬**

上游要求每个字段自带质量标记：

```ts
interface Metric<T> {
  value: T | null;
  quality: "fresh" | "stale" | "partial" | "notRequested" | "unsupported" | "forbidden" | "unknown";
  observedAt: string | null;
  reason?: string;
}
```

本仓库现状：`T | null` + envelope 级 `warnings[]` + `source` + `freshnessMs`，并通过 `StatsRequestScope` 显式表达这次 `/stats` 实际请求了哪些高成本字段。**方向一致，粒度不同**：当前能区分“未知 / 真实 0 / 未请求的 stats 字段”，但还没有把七态质量封装到每个 `Metric<T>`。

R34 的裁决是：当前不照搬完整 `Metric<T>`，避免在 A–C 期间扩大契约返工；`unsupported`、`forbidden`、部分响应等能力在 Phase B 的能力矩阵中按字段/能力显式表示。这个裁决是前置范围控制，不等于产品 Phase D 已完成；如果未来需要逐字段七态，应另开变更并补全契约与测试。

---

## 5. 接口映射（上游 §14.3 → 本仓库）

| 上游接口 | 本仓库命令 | 状态 |
|---|---|---|
| `connections.list` | `broker_list_connections` | ✅ |
| `connections.save` | `broker_upsert_connection` | ✅ |
| （连接删除） | `broker_delete_connection` | ✅ |
| `connections.testObserve` | `broker_test_connection` | ✅ 已移除写探测；仍需通过 Phase A 的认证/TLS 运行证据 |
| `topics.list` | `broker_list_topics` | ✅ |
| `topics.snapshot` | `broker_get_topic_detail` | ✅ 缺预算控制 |
| （Overview 异常面板） | `broker_get_overview` | ✅ |
| （拓扑导航） | `broker_list_tenants` / `broker_list_namespaces` | ✅ |
| `topics.partitions` | — | ❌ |
| `schemas.read` | — | ❌ |
| `policies.read` | — | ❌ |
| `observe.pause` | — | ❌ |
| `send.validateLocal` | `broker_send_prepare` 内 Rust validation | ✅ local |
| `send.prepare` | `broker_send_prepare` | ✅ local |
| `send.execute` | `broker_send_execute` | ✅ local；external 未验证 |
| `history.list` | `broker_list_send_history` | ✅ local |
| `diagnostics.export` | §14.3、§16.6 | ⚠️ `D-local` 已有完整脱敏 summary（scope/time/backlog/instances/errors/versions）、独立 Rust preview/save renderer、JSON/Markdown format gate、IPC serde fixture 和 Rust final redaction；native Tauri walkthrough、Windows runtime 与 external Pulsar evidence 仍未关闭，故整体仍 conditional |

上表把“已有命令”“只读但尚未接入的能力”和“发送链路缺口”分开记录；不再用一个命令数量百分比代表产品阶段完成度。

---

## 6. 实施阶段

以下阶段名称严格沿用上游 §20。`D0 / Stage 0` 是仓库为了关闭合规问题增加的实施前置，不替代产品 Phase A–E；旧 Console 的已交付查询能力归入 Phase B 的资产，不代表 Phase B gate 已关闭。

### D0 / Stage 0 — 收尾与合规

**D0 实现状态：DELIVERED；runtime closure：PASS（Task 5 完整矩阵已通过）。** canonical gate、secure-only suites、full Rust/Node、UI、typecheck、build、docs、零残留、diff/rustfmt 与最终容器状态均通过。D0 的 direct `broker_secure_tls` focused suite 已验证本机 secure fixture 的正确 CA/JWT、错误 CA/无 CA和错误 token 分类，但不证明 shipped adapter。Phase A 的 `broker_phase_a_binary`、`broker_capability_discovery` 和连接契约/secure-store 测试提供 shipped-adapter 的本机 supplemental evidence；它们不能替代 D0 canonical live gate，也不能关闭 Phase A 的外部环境矩阵。

| # | 内容 | 依据 |
|---|---|---|
| 0.1 | 旧 Console 切片最终审核三条发现 | 旧计划 + §4.5 / §23 |
| 0.2 | **移除建删 topic 的写探测** | §3.1 |
| 0.3 | `/stats` 补安全参数 | §3.2 |
| 0.4 | 64-bit 计数器改字符串传输 | §3.3 |
| 0.5 | `SubscriptionType` 三态 | §3.4 |
| 0.6 | `internalStats` 补白名单 | §3.5 |
| 0.7 | `read_without_ack` 移出 lib | §4.1 |

**0.2 是硬前置**：未完成前，QAT 连接不得点「测试连接」。D0 的实现已经移除这条危险路径；证据状态仍须按顶部的“实现交付 / 证据状态”分开记录。

### Phase A — 协议与安全验证 ✅ **`A-local PASS`；`A-external DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）`；整体 gate 尚未关闭**

Phase A 采用两个独立 gate：

| Gate | 范围 | 当前状态 | 关闭影响 |
|---|---|---|---|
| `A-local` | 本机 secure fixture 的连接安全、错误分类、binary adapter 一次发送、资源回收和诊断 | **PASS（本机）** | 允许进入 Phase B 的实现/验证 |
| `A-external` | 公司 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS 的兼容性 | `DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）` | 当前不阻塞 A-local / 本机开发；仍阻塞真实环境 ready、Phase A overall Complete 和 production-ready 声明 |

只有两个 gate 都通过，Phase A 才能标记 `Complete`。当前 `A-local PASS / A-external DEFERRED（Blocked/Not run）` 仍然是整体 `NOT PASSED`；延期不等于通过。

上游 §13.3 的 SDK 验证表：TLS / 证书链 / 主机名校验、Token 与过期刷新、Proxy / Lookup / SASE 可达、Partitioned Topic、**Shared Producer 不 fencing**、Key / Properties 字节语义、Raw / Schema 编码、**Receipt / Timeout 三态可分**、Reconnect 内部重试、Close 回收、**运行路径无隐式 Reader / Consumer**。

当前 shipped binary adapter 已通过 `BinaryClientConfig` 应用 JWT、CA、hostname verification、超时与 bounded retry；`discover_with_config` 对 Admin REST 和 binary handshake 分开记录 endpoint 结果。探针**只连接、不发消息、不建订阅**。Raw/Key/Properties/Receipt/Shared/close 的本机 producer 测试使用隔离 Topic 和测试专用 Reader；Reader 不在产品运行路径中。

| 能力 | 当前证据状态 | 仍需补的 gate |
|---|---|---|
| 正确 CA + hostname + JWT | shipped adapter 本机 secure fixture 已通过 | 可达但不在 SAN 的 hostname 负向也已通过 |
| 错误 CA、invalid/expired JWT | shipped adapter 已分类为 TLS/Authentication | 受控目标环境错误形状矩阵 |
| `jwt + pulsar://` | **策略已固定并测试**：binary JWT + `pulsar://` 直接拒绝；Admin JWT 仅允许 HTTPS，只有不依赖 DNS 的 literal loopback IP 才可使用 HTTP；`localhost`、`localhost.`、远端 hostname、IPv4 尾点与 IPv4-mapped IPv6 的 HTTP 均拒绝，IPv4/IPv6 literal loopback 通过 | 目标环境的真实错误形状仍需外部矩阵 |
| Admin/binary 分离 | Admin 成功/binary 失败、Admin 失败/binary 成功和双失败均保留独立 endpoint evidence 与 `DiscoveryStatus` | 最终在批准环境串行重跑并保留报告 |
| Partitioned / Topic existence | 已存在 2-partition Topic 路由、不存在 topic 不自动创建和 cleanup residue 归零均已有本机 live evidence | 目标版本兼容矩阵 |
| Shared Producer | fake peer 同时 publishers、access mode 0 与 receipt 已验证；secure shared 路径通过；holder process 真实 SIGKILL 回收通过 | 目标环境的长期 Producer / 不 fencing 矩阵 |
| Authorization denied | secure fixture live 已进入 `Authorization`/Rejected，不泛化为 `UnknownOutcome` | 目标环境最小权限矩阵 |
| Raw / Key / Properties / Receipt / close | 本机 secure fixture 已覆盖；Schema'd topic 的 Schema snapshot 在 raw send 前后不变 | 目标版本兼容矩阵 |
| Receipt timeout / response loss / reconnect / restart / cancellation | fake peer 已验证 timeout、response-loss、单次 Send、握手 cancellation 和 close failure；SDK 6.9 source audit 记录 bounded reconnect；secure fixture 已完成 restart → readiness → 新 shipped binary suite；真实已有 Producer 在 pause-before-send + hard restart 下通过 production send/receipt core 得到 `UnknownOutcome`，durable Reader 回读 0 条 | 目标环境兼容矩阵；用户级 pending-record 不属于 Phase A |
| Proxy / Lookup / SASE | `A-external DEFERRED（Blocked/Not run）` | 等待 SRE whitelist 后，使用公司批准的 URL、权限、网络路径和目标版本 |
| Schema | adapter API 仅 Raw bytes，不接收 Schema 参数 | Schema encoding 另立后续阶段契约，不得静默换编码 |
| Secret migration | migration、delete-failure、retry/surfacing unit + fresh macOS secure-store runtime 已覆盖 | Linux/Windows runtime 与目标环境 secret store |
| 平台 secure store | 代码/静态/Mock 测试 + macOS 临时 item runtime 已覆盖 | 明确目标 OS 列表及每个 OS 的运行验证 |
| Error taxonomy | invalid/expired JWT、Authorization live、TLS/Timeout/UnknownOutcome fake、good JWT + non-auth unit 反向分类已验证 | 目标环境错误形状矩阵 |

**外部环境资料状态**：external Pulsar 当前需要 SRE whitelist，用户已知悉并选择本轮暂缓提供/运行；因此受控 token（建议最小权限而非 super-admin）、QAT/目标 Broker URL、Admin URL、Broker/SDK 版本、SASE/代理路径和允许的隔离 Topic 暂不进入本轮验证。`A-external` 记录为 `DEFERRED（Blocked/Not run）`，不能用本机 rig 假装完成；这不阻塞 `A-local` 的文档和本机实现，但会阻塞真实环境 ready 与 Phase A overall Complete。收到 whitelist 后再恢复该 gate。

### Phase B — Observe 核心补齐（`B-local Complete`；external matrix deferred）

§4.2 的 Observe 缺口按 B0–B5 执行。旧 Console 已交付 Topic、Subscription、Consumer、Overview 的部分观察链路，只能作为资产，不能替代 Phase B gate。

Phase B 保留 Producers、分区下钻 / `partitioned-stats`、persistent/non-persistent 识别、Schema 最新版本和 Policies 的最低限度只读数据契约/基础展示、`pause` / `stale` / `partial` / `notRequested` 语义，以及 capability probe 和 diagnostic redaction 的底层契约。能力矩阵展示、脱敏诊断导出 UI、Schema/Policies 版本 diff 与字段解释、历史/回放、快捷键、Payload 模板和短期曲线移交 Phase D；这只是实施拆分，不修改上游 product spec 的产品阶段定义。

执行顺序为：B0 固定状态语义、Admin allowlist、环境/缓存 identity、No Consumer 边界；B1 接入只读 adapter；B2 完成数据正规化、partition coverage 和缓存隔离；B3 补 Topic Detail 核心 UI 与浏览器 E2E；B4 收口 pause/stale、non-persistent 和诊断契约；B5 建立 `B-local` evidence matrix 并完成 handoff。以上 B0–B5 本机 gate 已闭合，且 DeepSeek/Claude Code scoped closure review 均为 `ACCEPT`。完整文件映射、门禁和 SRE whitelist 外部缺口见 [`Phase B 执行计划`](../plans/2026-09-18-penguin-pulsar-panel-phaseB.md)。

B5 本机组合 evidence：Rust `cargo test --manifest-path src-tauri/Cargo.toml` **449 passed / 26 ignored**；Node `pnpm test` exit 0；UI `23 files / 260 tests`；workspace build、e2e typecheck、`cargo fmt --check`、`git diff --check` 通过；Chromium broker-panel E2E **2 passed**；Phase B folding/docs/boundary/parity tests **30/30**。新增 focused hook/component/polling/diagnostic/environment tests **121/121** 覆盖 slow Observe 五分钟缓存、失败 tagged status 缓存、Partitions 按需/Topic 切换 reset、401/403 stop、429 backoff、手动恢复自动轮询和 hidden/offline late-response guard，以及无快照 offline Panel 的 activity notice；Observe sections 为 **18/18**。auth stop 后的分页/Partitions 按需读取保持 stopped，显式 Refresh 或 Topic Detail Resume 是恢复入口。slow section 单节失败状态也按五分钟 snapshot cache 处理，逻辑失效但尚未返回的 IPC 仍占用 slot；Tauri `invoke` 无 transport abort。Rust ignored、fixture/mock、localhost 与 in-memory IPC stub 均按本机或前置条件记录，未被升级为 external 证据。真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模预算、网络抖动和 SRE whitelist 仍为 `DEFERRED（Blocked/Not run）`。

§15.2 的本机调度边界也必须单独记录：Topic Detail、Topology、Topic List 共用最多四个 WebView→Rust IPC read slot；这不是 Rust 内部 Admin HTTP 并发数的实测证明。401/403 会停止对应 surface/tenant/namespace chain 在首次、自动、手动和 resume 入口的后续自动轮询；Topic Detail/Topic List 通过 scheduler epoch 立即失效 timer，Topology 通过独立 chain latch 和 timer guard 阻止 stopped chain 的下一次读取；429/503/TIMEOUT 进入总延迟不超过五分钟（含 jitter）的 bounded exponential backoff。Schema/Policies 首次读取后按 Topic/environment 缓存五分钟，手动 Refresh 强制刷新；Partitions 默认 `notRequested`，打开视图才请求，切换 Topic 会重置。hidden/offline 使用 request sequence 逻辑失效 late response；Tauri `invoke` 无 `AbortSignal`，因此 transport-level abort 仍是未提供的能力边界。

Phase B 的 `Complete` 只能表示 `B-local Complete`：本机 Rust/TS/IPC/UI/浏览器证据、allowlist negative、No Consumer 三层证据、partition coverage、缓存隔离和状态矩阵全部通过；不能把本机 fixture、mock 或 IPC stub升级为 external/production-ready。真实 Broker/SDK 版本、权限、Proxy/Lookup/SASE、规模预算和网络抖动仍在 `A-external`/外部矩阵中保持未验证。

### Phase C — Send Message
§4.3 全部。当前状态为 **`C-local complete / C4 external deferred`**；Rust/IPC/UI/浏览器 stub 本机链路已落地，prepare/execute 均有 latest-schema raw guard，CC 与 DS 独立终审均为 `ACCEPT`，但不等于真实 Broker 发送已验证。

依赖 `A-local` 的 binary auth/TLS、错误分类、Receipt/timeout、Rejected/UnknownOutcome 与回收证据，Phase B、发送 Topic/Namespace allowlist、Observe/Produce 凭据模型，以及审计/历史和 confirmation token 生命周期决策。真实环境发送和 production-ready 声明还依赖 `A-external`。

#### Phase C 启动评审（2026-09-19）

Claude Code 与 DeepSeek 的启动评审曾分别完成只读、独立 review，结论为 **`CONDITIONAL GO`**；第二轮 C-local 终审均为 **`ACCEPT`**，C3 local 已关闭：

- 当前可以开始 C0 决策/契约冻结，以及不产生发送副作用的本机准备工作。
- C0 的 allowlist、凭据、禁止自动创建、审计/历史、token 生命周期和错误分类未冻结前，不打开真实 `send.execute`。
- external Pulsar 仍因 SRE whitelist 为 `DEFERRED（Blocked/Not run）`；本机 mock、fixture 或 IPC stub 不得升级为 external/production-ready 证据。
- review 输出属于计划评审输入，不是代码、设备运行或真实 Broker 证据。

#### Phase C 子阶段与门禁

| 子阶段 | 范围 | 门禁/证据 |
|---|---|---|
| `C0` | 冻结 Topic/Namespace allowlist、Observe/Produce 凭据模型、禁止自动创建、latest-schema raw guard、审计/历史字段、confirmation token 的一次性/TTL/重启语义、Exclusive Producer 冲突分类、SDK retry/timeout/batching 策略 | 决策记录完成；没有“所有可发现 Topic 默认可写”的隐式放行；Schema-producing 类型不会静默按 raw 发送；安全边界无未决阻塞项 |
| `C1` | `send.prepare` 的 Rust/IPC/UI 契约、本地校验、topic/schema 只读复核、内容指纹和 Rust-side confirmation token；不创建 Producer、不发送、不调用 Consumer | fake/mock 证明 prepare 只有注册 GET 读取且零发送副作用；token 字段绑定、过期和重放拒绝通过 |
| `C2` | mock/fake peer 下的 `send.execute` 状态机、确认后字节冻结、raw-schema guard、Accepted/Rejected/CancelledBeforeSend/`UnknownOutcome`、限流和审计 | 所有已实现合法/非法状态转移有测试；响应丢失/timeout 不自动重发；一次发送尝试和 UnknownOutcome 语义可追溯 |
| `C3` | C-local Rust/IPC/UI/浏览器 stub/full matrix 收口；真实发送路径默认不可达；external runbook | C-local evidence matrix 完成；local 与 external 证据分离；未把 mock/fixture 写成 production-ready |
| `C4` | SRE whitelist 后的 external Pulsar 验证：批准的隔离 Topic、最小 Produce 权限、目标 Broker/SDK、Proxy/Lookup/SASE、真实错误和回收 | `A-external PASS`、SRE/目标配置确认、隔离资源批准和真实 evidence 完整；否则保持 `DEFERRED` |

当前已完成 C0、C1、C2、C3 local；C4 仍因 SRE whitelist 保持 `DEFERRED`，不得因本机 fixture/mock/stub 通过而提前关闭。

#### Phase C local evidence（2026-09-19）

- Rust：`cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast` → **476 passed / 26 ignored**；canonical `pnpm broker:gate` → **PASSED**。
- Node/UI：`pnpm test` → **exit 0**；`pnpm test:ui` → **25 files / 268 tests passed**；typecheck、E2E、build、fmt、diff hygiene 均通过。
- `pnpm test:e2e` 的 **4 passed** 是 Chromium + in-memory IPC stub（含 accepted 与 unknown terminal）；它和本机 Pulsar fixture 只证明 `C-local`，不证明 live external Pulsar/ACL/Proxy/Lookup/SASE/目标版本。
- 机器可读证据：[`Phase C local evidence`](../plans/2026-09-19-penguin-pulsar-panel-phaseC-evidence.json)。

### Phase D — Developer UX

当前状态为 **`CONDITIONAL GO`：可以先做 `D-local`，但 `D-external` 必须等待 C4 external Pulsar 与 SRE whitelist**。Phase D 承接 Phase B 已固定的 Schema/Policies 只读契约、capability probe、diagnostic redaction、stale/partial/unsupported 文案和 environment identity；不得重新发明 Phase B 数据语义。R34 的 `StatsRequestScope` 是 D0 的范围裁决，不是本阶段完成标志。

Claude Code 的实际仓库只读 review 与 DeepSeek 的独立计划 review 均同意：C4 不阻塞本机 Developer UX，但 local fixture/mock/IPC stub/Chromium E2E 不能升级为 external 或 production-ready 证据。详细子阶段、契约和证据分层见 [`Phase D 执行计划`](../plans/2026-09-19-penguin-pulsar-panel-phaseD.md)。

Phase D 采用 `PD0–PD6` 实施子阶段，避免与既有 `D0 / Stage 0` 重名：

| 子阶段 | 范围 | local gate | external 边界 |
|---|---|---|---|
| `PD0` | 契约、证据和基线冻结 | environment identity、capability、Schema/Policies、export、template、history/replay、curve 语义冻结 | 不需要 C4，但不产生 external 证据 |
| `PD1` | Capability Matrix + Schema/Policies UX | 已有快照、字段解释和来源/可用性状态不混淆 | 真实 API 响应形状和能力分支留给 external |
| `PD2` | Diagnostics Export + redaction | 导出契约、写文件、脱敏 parity 和无 Secret/payload 证据 | 真实网络错误文本覆盖留给 external |
| `PD3` | Template + History + 只读 Replay | environment/Topic/Schema 重新校验；Replay 不调用 `send.execute` | 模板触发真实发送仍属 C4 |
| `PD4` | Keyboard 与交互 UX | 快捷键不绕过校验；Chromium 与 native 证据分层 | native 走查不能由 IPC stub 代替 |
| `PD5` | Short-term Curves | gap、counter reset、采样范围和预算通过 | 真实流量/网络抖动留给 external/Phase E |
| `PD6` | `D-local` closure | full local matrix、native 走查、文档和 reviewer closure | `D-external` 继续 `DEFERRED` |

PD0 必须把 Policies 的来源层级（Topic、Namespace、Broker default、Effective）与可用性/证据状态（unset、no-permission、unknown、已读取值）分开建模，不得未经定义地称为“六态/七态”。Template、History、Diagnostics 和 Metrics Sample 必须共享 environment identity；短期曲线不补零、不插值；Replay 固定为只读回看，不得自动重发。

### Phase E — Performance + Release

对应上游缓存/预算、长跑、兼容性矩阵、故障演练、打包升级和发布检查。必须在实现和验证证据都齐全后才可关闭。

---

## 7. 待用户确认（2026-09-16 已答部分标注在内）

| # | 问题 | 状态 |
|---|---|---|
| 1 | 是否照搬完整 `Metric<T>` 七态？ | ✅ **用户委托控制者决定** → R34：当前收窄为 `StatsRequestScope`；`unsupported` 排进 Phase B 能力矩阵。该裁决不等于产品 Phase D 已完成 |
| 2 | QAT token 与 broker URL | ✅ **用户决定不提供** —— 用户已说明 external Pulsar 需要 SRE whitelist，本轮暂不提供、暂不连接；凭据由用户手动填入连接 CRUD，控制者只测本机。因此 D0 任务 6 建了本机 JWT+TLS rig；这使 `A-local` 不被阻塞，但 `A-external` 记录为 `DEFERRED（Blocked/Not run）`，不能因此宣称 Phase A overall Complete |
| 3 | 阶段顺序 | ✅ **用户选 A**：D0 → Phase A → Phase B → Phase C（先补完 Observe，再做 Send） |
| 4 | 获准发送的 Topic / Namespace 范围（§11.10） | ✅ **已冻结** —— 只允许 Rust 强制的精确 namespace/topic allowlist；可发现不等于可写入，空 allowlist fail closed |
| 5 | Observe 与 Produce 是否分开凭据（§16.1） | ✅ **已冻结** —— 独立 keychain handle；没有 Produce 凭据时发送关闭，绝不回退 Observe credential |
| 6 | **GUI 走查**（旧 Console gate 最后一项） | ⬜ **只能由用户执行** —— 控制者无法启动桌面应用点击。清单见 `task-14-report.md`，11 步 |
| 7 | `BacklogOlderThanThreshold` 现在永远「无法判定」 | ⬜ 未答。是接受现状，还是 Phase B 增加按需读取动作（§12.3「需要时按需读取」） |
| 8 | Phase C confirmation token 的字段绑定、TTL、一次性使用和进程重启语义 | ✅ **已冻结** —— Rust 生成、哈希保存、5 分钟 TTL、一次性消费；Sending 重启归 `UnknownOutcome`，未执行的 AwaitingConfirmation 丢弃为不可重放的 Rejected，不得自动恢复 |
| 9 | Phase C 审计/发送历史的最小字段 | ✅ **已冻结** —— Connection/config/topic、长度与 SHA-256、结果/错误/时间/message id 元数据；不存 payload/token/credential |
| 10 | Topic/Schema 自动创建、Exclusive Producer 冲突、SDK retry/timeout/batching | ✅ **已冻结** —— 不自动创建；Shared/no batching；冲突单独分类；产品层不自动 retry；真实 SDK/网络行为留给 C4 |

上游 §25 另列了 11 项需 SRE 确认的配置（版本、网关前缀、重定向主机、Schema 现状、自动创建策略等），未确认前一律标 Unknown，不猜测。

---

## 8. 凭据事故记录

用户曾在会话中粘贴一个**有效的 StreamNative QAT JWT**，scope 为 `["admin","access"]`。已建议吊销重发。**该 token 未写入任何文件、ledger 或 memory，且不得写入。**

上游 §16.3 对此有明确要求：「截图中出现过的认证令牌不应继续复制到示例或文档；建议按团队流程评估换发/吊销与传播范围。不要把 Token 粘贴到公开的 JWT 调试网站。」

---

## 附：本文档与既有文档的关系

| 文档 | 状态 |
|---|---|
| `2026-09-16-penguin-pulsar-panel-product-spec.md` | **上游权威**，用户提供，定义「要什么」 |
| 本文档 | **现行实施依据**，定义「在本仓库怎么做」 |
| `2026-09-18-penguin-pulsar-panel-phaseB.md` | Phase B B0–B5 的实施顺序、契约、证据和 Phase D handoff |
| `2026-09-19-penguin-pulsar-panel-phaseD.md` | Phase D `PD0–PD6` 的契约冻结、local gate 和 external handoff |
| `2026-09-16-penguin-broker-phaseA-design.md` | 历史记录。D-A1/D-A2/D-A3 三条裁决仍有效 |
| `2026-09-15-penguin-broker-phase0-design.md` | 历史记录。全阶段验证矩阵（V-A1…V-F4）仍是实测证据来源 |
| `.superpowers/sdd/2026-09-16-penguin-broker-phaseA/progress.md` | 33 条裁决的推理与代价记录，R18/R22/R29/R31 与本文档 §3 直接相关 |
