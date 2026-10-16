# D0 / Stage 0 — 合规修复与本机 QAT 模拟

> **实现状态**：`DELIVERED` —— D0 实现与 focused tests 已写入当前未提交工作树。
>
> **运行时关闭状态**：`PASS` —— 当前工作树已完成 canonical gate、secure-only suites、full Rust/Node、UI、typecheck、build、docs、cleanup 和 diff；当前 full Rust 为 `390 passed / 26 ignored`，full Node 为 `1,884 tests / 1,876 passed / 8 skipped / 0 failed`，最终 `broker-pulsar-local` healthy、secure stopped，live baseline 为 0，probe residue 0。全仓库 `cargo fmt --check` 当前通过。本文仍是 D0/Stage 0 原始执行计划，不替代产品 Phase A–E 路线。
>
> **历史证据**：2026-09-17 较早快照曾记录 direct TLS 4 passed、旧 gate 10 个业务 Topic 零残留；它只作为 historical snapshot，不是当前 diff 的运行时关闭证据。后续 Phase A 的 shipped-adapter supplemental evidence 也不能替代 D0 Task 5 closure。

> **Canonical gate**：`pnpm broker:gate` → `scripts/broker-d0-gate.mjs`。它从 open `broker-pulsar-local` running + secure stopped 开始，先跑四个 open capability tests，再停 open、启动 secure 跑两个 auth tests，最后停 secure、恢复并等待 open readiness 后才进入 cargo/DLQ；两个 broker 绝不并行。旧文件名只保留兼容入口；[`2026-09-15-penguin-broker-phase0.md`](./2026-09-15-penguin-broker-phase0.md) 是 historical Phase 0 计划，不是当前 D0 证据源。

> **执行方式**：REQUIRED SUB-SKILL — superpowers:subagent-driven-development
>
> **Spec**：[`2026-09-16-penguin-pulsar-panel-conformance.md`](../specs/2026-09-16-penguin-pulsar-panel-conformance.md)
> **上游**：[`2026-09-16-penguin-pulsar-panel-product-spec.md`](../specs/2026-09-16-penguin-pulsar-panel-product-spec.md)

**目标**：关闭符合性审计发现的全部违反项，并让本机环境能模拟用户 QAT 的连接形态（JWT + TLS），使后续的协议验证不必碰用户的真实集群。

**Historical snapshot（非当前 D0 证据）**：`cargo test` 306 · `pnpm test:ui` 147 · `pnpm typecheck` 0 · 业务 topic 10 个。当前 D0 证据见下方 2026-09-17 closure matrix。

---

## Global Constraints

- **本阶段仍然全部只读。** 除任务 2 明确移除的写探测外，不新增任何写路径。
- 用户的 open broker（localhost:8080）可能装着**真实业务 topic**。先捕获 exact live baseline（本次 run 为 0；旧快照中的 12 仅是历史值）；只允许 gate 的隔离 `broker-probe-` / `broker-sim-` fixture topic；**禁止 `docker exec -d`**；结束时必须逐项恢复 exact baseline。
- **任何时刻不得同时运行两个 broker** —— 这台 6.2 GB 的 VM 已经因此 OOM 杀过 `pulsar` 容器一次。需要 secure broker 时，必须先停 open；secure 用完并确认停止后，才能恢复 open 并等待 readiness，之后才允许 cargo/DLQ。
- 磁盘紧张：**禁止 `cargo clean`、禁止 release 构建**。
- Rust 与 TypeScript 逐字段一致，线上 camelCase。
- 新建源文件 ≤ 400 行。
- 所有验证命令在**前台**执行。`pnpm typecheck` 的退出码要**直接检查**（Vitest 转译时不做类型检查，UI 全绿证明不了类型对）。
- `pnpm test` 在 open-only 下运行；secure-only tests 仅在 endpoint transport-unreachable 时显式 skip，不能把这些 skip 当作 secure-live evidence。secure-live 由 canonical gate 与单独 secure-only suites 提供。
- **每一条行为变更都要先红后绿，失败输出要贴进报告。**

---

## 任务 1 — `/stats` 安全参数 + `StatsRequestScope`（裁决 R34）

**依据**：上游 §12.3、§14.1、§23；符合性 §3.2

**问题**：`admin_rest.rs` 调 `/stats` 不带任何查询参数。v4.0.0 的 REST 实现中 `subscriptionBacklogSize` 可能涉及 Ledger 锁，且 **REST 默认值与 CLI 默认值不同**。Historical snapshot 中的本机 10 个空 topic 测不出来，QAT 有真实流量时会。

**同时解决的第二个问题**：一旦传 `subscriptionBacklogSize=false`，对应字段就**永远是 null**。界面会显示「未知」，而真相是**我们自己故意没问**。这是本阶段一直在防的同一类谎话，换了个形式。

**要做的**：

1. `PulsarAdminRest::get_topic_stats` 显式带
   `?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false`
2. 新增 `StatsRequestScope { precise_backlog: bool, subscription_backlog_size: bool, earliest_time_in_backlog: bool }`，随 `TopicStats` 一起返回，镜像到 TS。
3. 界面对**受这些开关影响的字段**显示「未查询」而非「未知」，靠编译期已知的字段↔开关映射。
   - **不要**在响应里塞字符串列表让界面去匹配 —— 那是 Finding 1 刚修掉的毛病（面板只能显示、不能推理）。

**测试**（先红后绿）：
- 参数确实出现在请求 URL 上（对 `EndpointGuard` 放行的 URL 断言）
- `StatsRequestScope` 的线格式由测试钉死，照 `BacklogAge` 的先例
- 界面：某字段在 `subscription_backlog_size: false` 时显示「未查询」，在 `true` 且值确实缺失时显示「未知」——**两者必须渲染成不同的字符串**
- 变异验证：把「未查询」折回「未知」，上一条测试必须变红

---

## 任务 2 — 移除建删 topic 的写探测

**依据**：上游 B-07、§11.9、§14.3；符合性 §3.1 —— **本阶段优先级最高**

**问题**：`capability.rs` 的 `probe_write` 会 PUT 建一个 `broker-probe-write-<pid>-<ts>` 再 DELETE。用户 QAT 的 token 是 super-admin scope，所以**在那边它会真的执行** —— 在别人的集群上建一个 topic 再删掉。

`read_only` 能挡，但那不是默认值，而且规格 §14.3 对 `connections.testObserve` 的要求是明确的：**不创建 Producer / Consumer**，更不用说 topic。

**要做的**：

1. 删除 `probe_write` 及其 PUT/DELETE 调用。
2. 写能力改为从**已有的只读响应**推断：
   - Admin 端点返回 401/403 → 只证明该读操作被拒绝，不能替代 Producer/topic-write ACL 测量；D0 的 `can_write` 保持未测量
   - 读成功 → **不足以推断能写**，`can_write` 保持 `false`、`can_write_probed: false`，并带一条说明「未测量」的警告
3. `WriteGuard`/`WritePermit` 保留 —— Stage C 的发送要用。但本阶段**不应再有任何 `authorize()` 调用点**。

**测试**（先红后绿）：
- 全仓库 grep：`capability.rs` 里不再有 `.put(` / `.delete(`
- 探测在 `read_only: true` 与 `false` 下**都不发起任何写请求**
- `can_write_probed` 为 `false` 时，UI 文案读作「未测量」，不读作「不可写」
- 对着**本机真实 broker** 跑一次 `broker_test_connection`，前后 topic 列表逐字相同

---

## 任务 3 — 64-bit 计数器改无损传输

**依据**：上游 §14.1、§23；符合性 §3.3

**问题**：五个 `u64` 字段以 JSON number 过 IPC，JS 安全整数上限 2⁵³−1 ≈ 9.007×10¹⁵，`u64` 上限 1.8×10¹⁹。长期运行的高流量 topic 的累计计数器会越线，然后**数字静默变错，没有报错**。

| Rust | 位置 |
|---|---|
| `msg_in_counter` `storage_size` `backlog_size` | `stats.rs` |
| `entries_added_counter` `messages_consumed_counter` | `internal_stats.rs` |

**要做的**：serde 以十进制字符串序列化，TS 侧类型改 `string`，UI 格式化用字符串分组或 `BigInt`。

**测试**（先红后绿）：
- 一个大于 2⁵³ 的值往返后**逐位相同**（这条在改之前必须是红的 —— 证明问题真实存在）
- 线格式由测试钉死
- UI 渲染大数不出现科学计数法、不截断

---

## 任务 4 — `read_without_ack` 移出 lib

**依据**：上游 B-01/B-03、§1.3；符合性 §4.1

**问题**：它现在编译进 lib（`adapters/pulsar/mod.rs` 的 `pub mod binary`），只是没有命令可达。上游 §1.3 特别警告 Reader 底层仍是 Consumer + 非持久订阅。

**要做的**：让「面板不消费」这条保证从**「没人调用」升级为「编译期不可能」**。`produce_one` 保留（Stage C 要用），`read_without_ack` 仅测试可见（`#[cfg(test)]` 或移入 `tests/`）。

**测试**：`cargo build` 后的 lib 里不存在该符号；`broker_sim` 与现有 binary 测试仍能编译运行。

---

## 任务 5 — `internalStats` 补入白名单文档

**依据**：上游 §12.2；符合性 §3.5

不算违规 —— 它是合法只读接口，且是区分「消费慢」与「完全没消费」的**唯一**手段（上游 §7 自己也要这个能力）。但 §12.2 要求未验证能力显示 Unsupported，不得试探任意路径。

**要做的**：在 `docs/` 下建立 `api-allowlist.md`（上游 §22.1 的目录结构里本来就有这个文件），列出本产品调用的每一个 Admin 端点、用途、以及 `internalStats` 为何在列的理由。

---

## 任务 6 — 本机 QAT 模拟：给 secure broker 加 TLS

**依据**：用户明确要求「local need to 模拟 qat」；上游 §13.3 的 SDK 验证表

**现状**：`broker-pulsar-secure` 有 JWT（`AuthenticationProviderToken`），但**没有 TLS** —— 6651 映射的是容器内的明文 6650。用户 QAT 用 `pulsar+ssl://`。

**要做的**：

1. 生成自签 CA + broker 证书（放 `infra/broker/secure/`，**加进 `.gitignore`**）
2. compose 增加 TLS 配置，暴露 TLS 端口
3. 记录客户端连接所需的参数（CA 路径、hostname 校验开关）

**注意**：`docker-compose.secure.yml` 里那条 `bin/apply-config-from-env.py` 是**承重的** —— 该镜像没有 ENTRYPOINT 会自动应用 `PULSAR_PREFIX_*`，少了它所有配置会被静默忽略、认证根本没开，而探测**看起来全部通过**。加 TLS 时同一个陷阱适用。

**测试**：
- `pulsar+ssl://localhost:<port>` 能握手成功（**只连接，不建 producer、不建订阅**）
- 用错误的 CA 连接**必须失败**（否则等于没验证 TLS）
- 带无效 token 连接返回可识别的认证错误，不是超时

**完成后必须停掉 secure 容器** —— 两个 broker 同时跑会 OOM。

---

## D0 / Stage 0 Gate（当前证据回填）

当前 canonical live matrix：**EXECUTED / PASS**。2026-09-18 已在当前工作树重跑 Task 5 closure：执行 `scripts/broker-d0-gate.mjs`、secure-only suites、完整回归、残留检查和最终容器状态检查。下表把“实现/focused evidence”“历史快照”和“当前 runtime closure”分开；D0 PASS 不改变 Phase A 独立 gate 的开放状态。

| ID | Gate | 实现 / focused evidence | 当前 runtime closure | 直接 source / test evidence |
|---|---|---|---|---|
| D0-1 | `/stats` 安全参数 | **Verified** | **PASS**：full Rust 当前重跑覆盖并通过 | `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` + `src-tauri/src/broker/stats_tests.rs` |
| D0-2 | 无 Topic 写探测；binary 与 Producer 权限分离 | **Verified** | **PASS**：canonical capability open 4 + secure 2；Rust secure capability 2 passed、4 filtered | `src-tauri/src/broker/capability.rs` + `src-tauri/tests/broker_capability_discovery.rs`；语义是 `binary handshake reachable; Producer permission not measured` |
| D0-3 | 大于 2⁵³ 的计数器无损传输 | **Verified** | **PASS**：full Rust 当前重跑覆盖并通过 | `src-tauri/src/broker/wire_u64.rs` + `src-tauri/src/broker/stats_tests.rs` + `src-tauri/src/broker/internal_stats.rs` tests + `packages/broker-contracts/src/topic-detail.ts` |
| D0-4 | 生产 lib 不暴露 `read_without_ack` | **Verified** | **PASS**：full Rust 当前重跑覆盖并通过 | `src-tauri/src/` 不存在该定义；测试专用定义位于 `src-tauri/tests/broker_binary.rs` |
| D0-5 | Admin API allowlist | **Verified** | **PASS**：docs contract 14 passed；full Node exit 0 | `docs/api-allowlist.md`；historical source snapshot：2026-09-17；current source snapshot：2026-09-18 |
| D0-6 | `pulsar+ssl://` 正向与错误 CA、无 CA、无效 token 分类 | **Verified** | **PASS**：direct TLS 4 passed、1 filtered；timeout 与 `Tls(`/`AuthenticationError` 分类保持独立 | `src-tauri/tests/broker_secure_tls.rs`；负向断言钉住 allowlisted `Tls(` / `AuthenticationError` logger markers，且不保存原始敏感日志 |
| D0-FULL | `cargo test` / Node / UI / typecheck / build | Rust 390 passed、26 ignored；keychain unit 9 passed、1 ignored；Node 1,884 tests（1,876 passed、8 skipped）；UI 185 passed；typecheck/build exit 0；docs contract 14 passed | **PASS**：secure Node tests 在 open-only 下 0 fail / 2 explicit skip；secure-live 由 gate 与 secure-only suites 单独证明 | full Rust 与 full Node 均在当前工作树重新执行并通过 |
| D0-LIVE | canonical `pnpm broker:gate` + 业务 Topic 零残留 | capability open 4 + secure 2；DLQ 2 passed；3 个 run-scoped fixture | **PASS**：本次 live baseline 0；cleanup 后逐项相同；`broker-sim-*` 残留 0 | canonical runner exit 0，`broker:gate PASSED — D0 / Stage 0` |
| D0-CLEANUP | secure broker 最终停止状态 | 当前 final-state check | **PASS**：secure stopped；open `broker-pulsar-local` healthy；baseline 0 intact；`git diff --check` 与全仓库 `cargo fmt --check` 均 pass | 最终 `docker ps` 显示 `broker-pulsar-local` running、`broker-pulsar-secure` stopped |
| D0-CLOSE | 全部 closure matrix 通过 | live/full/cleanup/hygiene 全部当前通过 | **PASS** | Phase A external/in-flight/process-crash/other-OS/目标版本与 GUI 项仍独立开放；external Pulsar 因等待 SRE whitelist 按用户确认延期，不因 D0 PASS 被重标 |
