# Penguin Pulsar Panel — Phase C Send Message Execution Plan

**日期**：2026-09-19  
**分支**：`feat/broker-module`  
**范围**：产品规格 Phase C（Send Message）；只关闭本机 `C-local`，不伪装关闭需要 SRE whitelist 的 external gate。

## 目标与不可变边界

Phase C 的交付物是一个 Rust-owned、显式确认、可审计的 Pulsar 单消息发送闭环：

`observed topic selection → local prepare → immutable preview → explicit confirmation → one Shared Producer attempt → receipt/Rejected/UnknownOutcome → history`

以下边界不可因测试方便而放宽：

- WebView 永远不能直接访问 Pulsar、携带 Producer 或携带持久化 token。
- Topic 只能从 Admin REST 返回的现有 topic 中选择；UI 不提供自由 Topic 输入；Rust 在 prepare 阶段再次确认 topic 存在。
- `send.prepare` 不创建 Producer、不发送消息、不创建 Consumer/Reader/Subscription，也不自动创建 Topic。
- Observe credential 与 Produce credential 分开；发送绝不回退使用 Observe credential。
- Produce allowlist 在 Rust 可信层强制：允许精确的 `persistent://tenant/namespace/topic`，或显式批准的精确 `tenant/namespace` namespace；两个 allowlist 都为空时 fail closed。
- 默认 Shared Producer、显式关闭 batching、显式 producer name；Exclusive/Fencing 不作为发送策略。Producer conflict 映射为 `producerConflict`，不重试。
- Send 结果不会被解释成业务完成：只有 Pulsar receipt 才是 `Accepted`；timeout、连接中断、receipt 丢失、进程退出中的 in-flight 发送都是 `UnknownOutcome`，禁止自动重发。
- SQLite 只保存审计/历史元数据、内容长度和 SHA-256 指纹；不保存 payload 明文、token、Produce credential 或确认 token。
- C4 external Pulsar 需要 SRE whitelist、批准的隔离 Topic、最小 Produce 权限、目标 Broker/SDK/网络矩阵；本机 fixture/mock/stub 不能替代它。

## C0 决策冻结

| 决策 | 冻结结果 |
|---|---|
| Target selection | 由已观察 Topic 列表产生的不可编辑 `TopicRef`；Rust 只接受结构化 tenant/namespace/topic/domain，不接受任意 Admin path |
| Topic existence | prepare 只读调用 Admin list；不存在、权限未知、Admin 失败或缓存陈旧均阻止 execute |
| Payload | `utf8`、`json`、`base64` 三种本地编码；prepare 与 execute 都只读查询 latest schema；无 schema（404）或 `NONE`/`BYTES` 允许 raw，其余 Schema-producing 类型明确返回 `unsupported`，读取失败阻止发送 |
| Message key | `null` 表示 unset；`""` 表示显式空 key；key 支持 utf8/base64，字节在 prepare 后冻结 |
| Properties | 有序 key/value；空 key、超限、重复 key 均拒绝，避免 SDK map 覆盖语义 |
| Confirmation | Rust 生成一次性随机 token；只保存 SHA-256；绑定 connection config version、完整 Topic、encoding、key、event time、properties、payload length/fingerprint；TTL 5 分钟；过期/重放/重启后不可用 |
| Restart | 下一次发送相关 broker command/recovery 时，`Sending` 转为 `UnknownOutcome`，`AwaitingConfirmation` 丢弃为不可重放的 `Rejected`；绝不自动恢复或重发 |
| Audit/history | request id、session/producer name、connection/config version、完整 Topic、开始/结束时间、allow rule、结果、错误分类、message id、partition、close 状态；不存 payload/token |
| Retry/timeout | 产品层一次发送尝试；SDK operation retry 为 0；连接重连不能把缺失 receipt 当成功；同一 request 不自动 retry |
| Rate/serialization | 同一 connection + Topic 只允许一个 in-flight execute；同一 connection 的发送使用 bounded local rate gate；policy rejection 在发出网络请求前记录 |

## 实施顺序与证据

### C1 — prepare contract and fail-closed policy

1. [x] Extend connection storage with Produce handle and explicit namespace/topic allowlists; migrate existing rows with empty allowlists and no Produce handle.
2. [x] Add shared TS/Rust send contracts, payload/key/property validation, canonical fingerprint, confirmation binding and token lifecycle.
3. [x] Add `broker_send_prepare` and `broker_cancel_send`. Prepare performs only registered read-only Admin topic-existence and latest-schema verification; no binary client construction.
4. [x] Add Rust unit/property tests for byte preservation, ambiguous-field-resistant fingerprints, duplicate properties, allowlist boundaries, token TTL/replay/restart, no secret/payload persistence and no Producer/Consumer path.
5. [x] Add frontend contract/client tests proving no free-form Topic input and that the immutable preview is derived from the prepare response.

**C1 gate**: **PASS local** — pure Rust/TS tests pass; local Admin trace tests show prepare emits only registered GET reads; no Producer/Reader/Consumer is constructed; invalid or unapproved targets fail closed.

### C2 — execute state machine and local UI

1. [x] Add durable pending intent before the binary send and terminal history transitions: `AwaitingConfirmation`, `Sending`, `Accepted`, `Rejected`, `CancelledBeforeSend`, `UnknownOutcome`.
2. [x] Extend the binary adapter with an explicit one-shot options path: producer name, event time, key bytes, properties, batching disabled, Shared access mode, full opaque message id and bounded close evidence.
3. [x] Add `broker_send_execute` and `broker_list_send_history`; consume confirmation atomically before any network send.
4. [x] Add a Send tab that selects only observed topics, supports UTF-8/JSON/base64 input, renders an immutable preview, requires a separate confirmation click, surfaces UnknownOutcome without a retry button that silently resends, and shows redacted history.
5. [x] Add Rust domain/adapter error-mapping and raw-schema-guard tests, SQLite atomic-claim/terminal-state tests, execute preflight tests, React/client tests, and IPC-stub browser tests for accepted/unknown/no-implicit-resend paths. Rejected/cancelled/duplicate-confirmation/conflict/timeout/response-loss remain represented by their local Rust error/state tests; external receipt/fault coverage remains C4.

**C2 gate**: **PASS local** — every implemented transition is tested; exactly one send attempt per request; no automatic resend; pending intent is durable before adapter invocation; secrets and payload are absent from DB, UI history and logs.

### C3 — local closure and external handoff

1. [x] Run the full Rust, TypeScript, UI, browser, docs, format, build and diff hygiene matrix.
2. [x] Add a machine-readable Phase C evidence manifest separating local fake/fixture evidence from external evidence.
3. [x] Run independent scoped Claude Code and DeepSeek reviews; remediate every finding and repeat until both return `ACCEPT` for `C-local`.
4. [x] Update progress/conformance documents with exact commands, counts, remaining external gates and the SRE whitelist handoff runbook.

**C3 gate**: **PASS local** — full local evidence/documentation is complete and both independent reviewers returned `ACCEPT` for `C-local`. C4 remains explicitly deferred until external prerequisites exist.

### C4 — external Pulsar (deferred)

Run only after SRE confirms whitelist, approved isolated resources, minimum Produce permissions, target Broker/SDK versions, proxy/lookup/SASE path and target OS secure-store/runtime. Record real receipt, authorization denial, timeout/response-loss/restart/close and no-residue evidence. Until then C4 is `DEFERRED`, not passed.

#### C4 SRE handoff runbook (not executable until access is approved)

1. SRE supplies the whitelist window, target Broker/SDK versions, Admin and binary endpoints, proxy/lookup/SASE route, target OS, and an isolated namespace/topic whose auto-topic-creation policy is explicitly confirmed.
2. SRE supplies the minimum Observe and Produce permissions and confirms that the Produce credential is separate from the Observe credential; no production business Topic is used.
3. Before the run, record the baseline for the approved namespace/topic and confirm that no previous Phase C request is pending. Do not substitute `broker:gate`, local fixture, fake peer, or Chromium IPC evidence.
4. Run the approved external matrix: prepare-only GET trace; accepted receipt with key/properties/event-time; authorization denial; Producer conflict; timeout/response-loss; process restart/close; and final no-residue check. Use the approved SRE runner and redacted output location; this repository does not invent external credentials or endpoints.
5. After each case, reconcile request ID, full Topic, message ID/partition, payload SHA-256 and terminal status. Never retry an `UnknownOutcome` request automatically; use the approved external readback/audit process.
6. Remove or expire the isolated fixture resources, restore the approved baseline, attach redacted logs and SRE approval, then update only the C4 evidence manifest. Until every prerequisite and evidence item is attached, keep C4 `DEFERRED`.

## Required verification matrix

| Layer | Required evidence |
|---|---|
| Rust domain | validation, fingerprint, allowlist, token, status transition, redaction, error mapping |
| Rust persistence | migration, old-row compatibility, pending-before-send, restart recovery, no payload/token columns/values |
| Rust adapter | producer options, Shared/no batching, event/key/properties bytes, full message id, close and unknown outcome |
| Tauri IPC | command registration, structured responses, connection/produce credential separation, no arbitrary path |
| TypeScript | public contract, client serialization, local byte validation, immutable preview/status mapping |
| React | observed-topic-only selection, confirmation UX, rejected/unknown/conflict/history states, accessibility |
| Browser | fake IPC accepted/unknown and no implicit resend; rejected/cancelled/duplicate-confirmation remain local Rust state evidence |
| Repository | full Rust + Node + UI + E2E + typecheck + build + fmt + diff check + docs gate |
| External | SRE whitelist and approved real Pulsar matrix only; never inferred from local tests |
