# Penguin Pulsar Panel —— Phase A 执行计划：协议与安全验证

> **状态**：`A-local PASS`（本机 gate，2026-09-18）；`A-external DEFERRED`（`Blocked/Not run`，等待 SRE whitelist，用户已知悉）；整体 Phase A gate 仍为 `NOT PASSED`。本计划不把本机 PASS 扩大为真实环境 ready。
>
> 这是当前产品路线的 Phase A。D0 / Stage 0 已关闭，但它只是实施前置，不等于本阶段完成。
> 当前证据必须严格区分：已实现、已验证、未运行、环境阻塞。
>
> 这里的“执行中”不是“已完成”：Phase A 已经开始并已有本机 supplemental evidence，但在所有必需 gate 关闭前，不能写成 Phase A Complete。

### 独立 review 状态（2026-09-18 MYT）

- **DeepSeek**：最终 scoped review 为 `PASS`（无 P0/P1/P2 blocking finding；A-local 代码/测试可接受），仍要求保留 A-external/overall `NOT PASSED`；A-external 已按用户确认延期，Phase C IPC、持续 fuzz/corpus、完整资源耗尽和目标环境证据仍是后续条件。
- **Claude Code**：CLI 可达（`2.1.274`）；broad read-only review 曾因约 300 秒 timeout 无 verdict，但拆分后的 code-scope 与 docs-scope review 均已给出 `PASS`；timeout 本身不视为批准。

这两个结果是 review evidence，不替代测试、目标网络、目标 OS 或真实 Tauri runtime evidence。

## 1. 目标与边界

Phase A 要证明面板的两条远端路径是可诊断且安全分离的：

```text
Observe / capability  → Admin REST + binary handshake（只连接，不写入）
Send adapter          → binary Producer（Shared、一次发送、Receipt、显式 close）
```

### 1.1 Gate 拆分

Phase A 分为两个可独立判定的 gate。这样本机可闭环的协议/安全证据不会被公司网络资料阻塞，但也不会把本机 fixture 结果误报成真实环境可用。

| Gate | 证明什么 | 当前状态 | 对后续的影响 |
|---|---|---|---|
| `A-local` | 在本机 secure fixture 上证明连接安全、错误分类、binary adapter 一次发送语义、资源回收和本地诊断 | **PASS（本机；Claude code/docs review = PASS；DeepSeek final review = PASS）** | 允许进入 Phase B 的实现/验证；仍不能宣称真实环境可用 |
| `A-external` | 在批准的 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS 上证明兼容性 | **DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）** | 当前不阻塞 A-local / 本机开发；仍阻塞“真实环境 ready”、Phase A overall Complete 以及后续真实环境发送声明 |

`A-local PASS` 与 `A-external PASS` 都完成后，Phase A 才能标记 `Complete`。当前应写为 `A-local PASS / A-external DEFERRED（Blocked/Not run；等待 SRE whitelist）/ Phase A NOT PASSED`；延期不等于通过。

用户已确认当前无法提供 external Pulsar，因为目标通路需要 SRE whitelist。本轮不等待或尝试连接 external Pulsar，也不使用本机 fixture 代替；收到 whitelist 后再按批准的目标矩阵恢复 A-external 验证。

本阶段包含：

- `pulsar://` / `pulsar+ssl://` 配置校验、JWT、CA、hostname verification 和超时；
- Admin REST 与 binary protocol 分开测量，Admin 成功不能掩盖 binary TLS/auth 失败；
- Producer-only adapter 的 Raw payload、Key、Properties、Partitioned Topic、Shared producer、Receipt、明确拒绝、`UnknownOutcome` 和资源回收；
- 观察/能力探针不创建 Topic、Producer、Reader、Consumer、Subscription，也不使用消息读取来证明连接成功；
- 凭据只进平台 secure store；旧 `app_kv` secret 只有在新存储可读、切换成功后才允许一次性迁移并删除，失败时必须保留旧值或明确暴露失败；
- 明确 `jwt + pulsar://` 的安全策略，不能把明文信道上的 JWT 当作普通成功配置；
- 本机 secure broker 隔离夹具，以及独立的真实受控环境 Proxy / Lookup / SASE 门禁。

本阶段不偷偷提前完成 Phase C：没有用户可点击的 Prepare/Confirm/Execute 发送状态机，也不把测试夹具 Reader 当作产品运行路径。Schema 编码、Policies、模板和发送历史分别按后续阶段的契约推进；如果 Phase A 需要声明能力，必须明确列出 Raw 已支持、Schema 尚未支持。

Producer command boundary 也保持在 Phase C：当前 `src-tauri/src/broker/commands` 没有 `send.prepare` / `send.execute` Tauri command；`produce_one` 只存在于 binary adapter、`broker_sim` 和测试调用。Phase A 的 payload/key/properties 限制因此锁在 Rust adapter 边界，并不声称当前已有 IPC 发送入口；Phase C 新增发送 command 时必须复用同一验证器，并补 command-level oversized-input / IPC evidence。这是 Phase C 的进入门禁，不是当前 Phase A 的绕过项。

本阶段也不把旧 Console 的人工 GUI 走查重复算作 Phase A gate；旧 Console gate 单独跟踪。A5 只负责 Phase A 诊断状态和错误分类契约。

## 2. 当前实现落点

| 工作包 | 当前落点 | 状态 |
|---|---|---|
| A1 连接契约 | `BinaryClientConfig`、`tlsCaPath`、SQLite 迁移、Admin CA | 已实现；JWT binary 必须使用 TLS；Admin JWT 仅允许 HTTPS，literal loopback IP 的 HTTP 是明确例外；认证/授权/非认证反向分类已有单元与 live 证据，其他目标环境仍未运行 |
| A2 凭据 | `SystemKeychain` + macOS/Windows/Linux native backend；legacy 只读迁移 | 已实现；migration、delete-failure、retry/surfacing 单元测试通过，macOS fresh runtime 通过，Linux/Windows runtime 未运行 |
| A3 binary adapter | `src-tauri/src/broker/adapters/pulsar/binary.rs` + `vendor/pulsar-6.9.0` | 已实现；本机 live 路径已覆盖 auto-create、授权拒绝、Raw/Schema 负向、Partitioned（adapter 记录实际选中分区）、Receipt/close；vendored SDK 已锁定单次 data-plane send；真实 Shared holder、在途 restart 与 holder process SIGKILL residue gate 已通过 |
| A4 capability | `discover_with_config`，Admin/binary endpoint 分开持久化 | 已实现；Admin 成功/binary 失败、Admin 失败/binary 成功和双失败均保持独立快照与明确 `DiscoveryStatus` |
| A5 UI 诊断 | CA path、binary status、TLS/auth/authorization 失败不再显示总体 OK | UI、typecheck、build 已通过；诊断文本与共享 contract 已更新，旧 Console GUI 走查另行跟踪 |
| A6 本机协议矩阵 | `tests/broker_phase_a_binary.rs` + binary adapter real-lifecycle tests | secure ignored suite `16 passed, 2 filtered`；另有真实 Shared holder、in-flight restart、holder SIGKILL 三项各 `1 passed`（在途结果严格为 `UnknownOutcome`，holder 为 `publishers=0`、durable Reader `0` 条）；run-scoped ownership、auto-create、授权拒绝、Schema 不变、Raw/Key/Properties、Partitioned、Shared、Receipt/close、timeout/response-loss/cancellation 均有证据；三项 lifecycle 强制 secure-only/open-only |
| A7 受控外部环境 | Proxy / Lookup / SASE、真实目标版本与权限矩阵 | `A-external DEFERRED（Blocked/Not run；等待 SRE whitelist）`；尚未运行，不能用本机 fixture 代替 |

### 2.1 本轮本机证据快照

| 命令/套件 | 结果 |
|---|---|
| `cargo test --manifest-path src-tauri/Cargo.toml` | **PASS**；`390 passed, 26 ignored`；topic-detail、console e2e、topic-list 已改为显式 run-scoped fixture，不依赖或创建 `fpms_topup` 等业务 Topic；正常 Tauri `cargo build` 同样通过 |
| `broker_phase_a_binary --ignored --nocapture` | **16 passed，2 filtered**；含正确 CA、错误 CA、hostname、invalid/expired JWT、Raw/Key/Properties、Receipt/close、Partitioned 实际分区回读、auto-create 负向、授权拒绝、Schema 不变、run-scoped cleanup、受控 timeout/response-loss/cancellation/close-failure |
| real lifecycle ignored tests | **3 passed**；真实 Shared holder 证明 A 持有、B 加入、A 在 B 关闭后继续发送；secure Broker pause-before-send + hard restart 时 production send/receipt core 严格得到 `UnknownOutcome`、durable Reader 回读 `0` 条；holder process SIGKILL 后 `publishers=0`、durable Reader `0` 条，topic cleanup 通过 |
| `broker_capability_discovery --ignored --nocapture` | **2 passed，6 filtered**；Admin 成功/binary 失败、Admin 失败/binary 成功和双失败均保留独立 endpoint evidence 与 `DiscoveryStatus`；冷启动由 60s/250ms bounded liveness loop（每次 probe 1–2s timeout）等待 secure Admin HTTP response + binary listener，实际 Admin/auth/version 仍由测试主体断言 |
| `broker_secure_tls --ignored --nocapture` | 4 passed，1 filtered；**D0 direct Pulsar client 证据，不计入 shipped binary adapter 的 Phase A gate**；冷启动由同一 bounded liveness loop 等待 secure Admin HTTP response + binary listener，不把 listener 探测计为 TLS/auth 成功 |
| `cargo test --lib keychain` | **9 passed，1 ignored**；migration/delete-failure/read-back verification/retry 单元证据 |
| `cargo test --lib system_keychain... -- --ignored` | **1 passed，315 filtered**；临时 macOS Keychain item 已读回并删除 |
| `pnpm test` | **1,884 tests：1,876 passed，8 skipped，0 failed**；secure-only Node tests按环境跳过，不计作 secure-live evidence |
| `pnpm test:ui` | **19 files / 185 tests passed**；这是 React/jsdom 组件级测试，**不是真实 UI/E2E 证据** |
| `pnpm test:e2e` | **2 passed**；真实 Chromium DOM、键盘 Tab/Enter/Space、连接表单和 Topics → Topic Detail 流程；Tauri IPC 使用显式 in-memory stub，不计作 live Pulsar 或 Tauri native evidence |
| `pnpm typecheck:e2e` | **0 errors**；Playwright 配置、E2E harness 和测试代码纳入独立 TypeScript 检查 |
| `tests/broker-property.test.mjs` | **4 passed**；250/500/300/300 次可复现 fast-check runs，覆盖 partition ownership、HTTP error taxonomy、畸形 transport kind fallback、分页 total/slice/clamp；另有 `cargo test ... security --lib` **35 passed**，覆盖 URL/redaction property |
| `tests/broker-performance.test.mjs` | **1 passed**；10,000-topic fold + filter/sort/page 的本机合成预算通过；这是算法预算，不是 live Broker 吞吐或耐久证据 |
| Rust parser/path hardening | **PASS**；`admin_rest` **19 passed**（含四种 redirect、304、401、server reason redaction、UTF-8、Content-Length/chunked/close-delimited response limit、single/chunked exact boundary、base URL suffix、path-segment property 与实际 HTTP wire dot-segment 检查）、`stats` **42 passed**（256 KiB future JSON）、`batch_frame` **8 passed**（256 KiB payload）；路径分隔符注入、较大响应与较大单条 payload 有本机证据 |
| Binary producer / fuzz smoke | **PASS（本机 smoke）**；production-shared validator 覆盖 full topic shape、完整控制字符/Unicode 行分隔符、payload 16 MiB、key 64 KiB、property 数量/单项/总量上限；`cargo +nightly fuzz build --fuzz-dir src-tauri/fuzz -O --sanitizer address` 成功，`stats_json` / `batch_frame` / `rest_path` / `producer_input` 各固定 seed 运行 1,000 次无 crash；持续 fuzz、corpus/回归 artifact 和完整资源耗尽预算仍未关闭 |
| Admin REST adversarial HTTP harness | **PASS（本机）**；redirect 不转发 Bearer、401 不重试成请求风暴、Content-Length/chunked 超限在缓冲前拒绝、非法 UTF-8 不伪造 broker version；不等价于目标环境网络/代理验证 |
| `pnpm typecheck` | **0 errors** |
| `pnpm build` | **exit 0** |
| `pnpm broker:gate` | PASS；open capability 4/4、secure auth 2/2、DLQ 2/2，当前 live baseline 为 0，3 个 run-scoped fixture cleanup 后逐项相同且零残留 |

Admin adversarial harness 的可追溯 mapping：

| 安全不变量 | 当前用例 |
|---|---|
| 301/302/307/308 不跟随、不向目标转发 Bearer | `a_redirect_is_rejected_without_forwarding_the_bearer_token` |
| 304 不伪装成 redirect | `a_not_modified_response_is_not_described_as_a_redirect` |
| Content-Length 超限先拒绝；exactly 16 MiB 允许 | `a_declared_oversized_response_is_rejected_before_buffering_the_body`、`a_response_exactly_at_the_body_limit_is_accepted` |
| chunked 与 close-delimited 超限均受同一上限 | `a_chunked_response_is_bounded_even_without_content_length`、`a_single_oversized_close_delimited_body_is_bounded` |
| 401 不形成 retry storm；成功 body 必须 UTF-8 | `a_401_response_is_not_retried_into_a_request_storm`、`invalid_utf8_in_a_success_body_is_not_reported_as_a_broker_version` |
| dot-segment 经实际 HTTP wire 仍不改变结构 | `encoded_dot_segments_remain_opaque_on_the_http_wire` |

Fuzz smoke 可用 `PULSAR_FUZZ_LOG_DIR=<dir> pnpm broker:fuzz:smoke` 生成每个 target 的 stdout/stderr 与 `summary.json`；默认仍只做 fixed-seed smoke，不把它升级为持续 fuzz/corpus gate。

这些结果关闭了本机协议实现、secure fixture、secure fixture restart 后新连接、真实已有 Producer restart/process-crash、受控协议故障夹具和 macOS secure-store runtime 证据；Linux/Windows runtime 以及 A-external 的 Proxy/Lookup/SASE、目标 Broker/SDK、目标 OS 仍未运行。A-external 因等待 SRE whitelist 已按用户确认延期，不作为当前本机开发 blocker。

> 证据层边界：`pnpm test:ui` 只证明组件级 React/jsdom 契约；`pnpm test:e2e` 进一步证明真实 Chromium DOM、键盘和 Broker 页面流程，但 IPC 是显式 stub，不证明 live Pulsar、Tauri native WebView 或桌面窗口尺寸矩阵。当前已补 browser-stub E2E、fast-check、Rust security/path property、Admin REST adversarial HTTP harness、binary input bounds、4 个 ASAN native fuzz smoke target、256 KiB JSON/payload parser cases 与 10,000-topic 本机合成性能预算；这些仍不替代持续 fuzz/corpus 回归、完整大小限制/资源耗尽、query/body injection、live Broker 性能/耐久和发布回归，均分别记录为 `partial` 或 `not run`，不被 `A-local PASS` 隐含覆盖。`broker_secure_tls` 只证明 D0 direct client 与 fixture/crate-level TLS/auth 分类；Phase A shipped-adapter 证据以 `broker_phase_a_binary` 和 lifecycle gates 为准。

### 2.1.1 ignored / skipped 审计

本轮没有把 ignored/skipped 当作无条件绿色证据：

| 类别 | 数量 | 原因与处理 |
|---|---:|---|
| Rust `#[ignore]` | 26 | `broker_phase_a_binary.rs` 16（secure adapter 11 + fault 5）、`broker_secure_tls.rs` 4、`broker_capability_discovery.rs` 2、real lifecycle 3、macOS Keychain runtime 1；全部有显式 fixture/runtime 前置条件，并由 canonical gate 或 focused runbook 单独执行 |
| Node skipped | 8 | secure fixture 不可达 2；D0 simulator fixture 环境/数据未注入 2；installed artifact 不存在 1；built Tauri app 不存在 1；Vault 加密 push 设计暂时关闭 2；每项都有测试内的具体 skip reason |

因此，`390 passed, 26 ignored` 与 `1,884 tests / 1,876 passed / 8 skipped` 不是“所有环境都通过”的表述；secure live 证据来自单独执行的 secure suites 和 `pnpm broker:gate`，外部环境仍归 `A-external`。

### 2.2 并发与互斥边界

Canonical `pnpm broker:gate` 使用 O_EXCL 跨进程锁，并在每个阶段检查 open/secure broker 不重叠；该锁的作用域只覆盖 canonical gate 调用本身。它不是整个仓库所有 Rust ignored test、Node broker test runner 或手工 Docker 操作的全局测试锁。因此 focused broker suites 必须遵守本计划的 secure-only/open-only runbook 串行执行；不能因为 gate 有锁，就把任意并行运行声明为安全。

## 3. 验证矩阵

| 能力 | 证据要求 | 当前分类 |
|---|---|---|
| 正确 CA + hostname + JWT | shipped binary adapter 真实握手 | 本机 secure fixture 已验证；可达但不在 SAN 的 hostname 也已验证为 TLS 失败 |
| 错误 CA / hostname | 必须归类为 TLS，而不是 unreachable/auth | 本机 secure fixture 已验证错误 CA 与可达但不在 SAN 的 hostname |
| invalid / expired JWT | 不泄露 token，归类为 Authentication | 本机 secure fixture 已验证 |
| Admin 成功、binary 失败 | 两个 endpoint 状态独立，Admin 失败也不能掩盖可取得的 binary 状态 | Admin 成功/binary 失败、Admin 失败/binary 成功和双失败均已验证；状态不是笼统 `ok` |
| `jwt + pulsar://` | 明文信道上的 JWT 必须有明确策略；非 loopback 默认拒绝或显式高风险告警 | 策略已固定：binary JWT + `pulsar://` 直接拒绝；Admin JWT 仅允许 HTTPS，只有不依赖 DNS 的 literal loopback IP 才可使用 HTTP；`localhost`、`localhost.`、IPv4 尾点和 IPv4-mapped IPv6 均拒绝，IPv4/IPv6 literal loopback 通过；UI/unit 正负测试已验证 |
| Proxy / Lookup / SASE | 在公司批准的目标环境实际走通 | `A-external DEFERRED（Blocked/Not run）`；等待 SRE whitelist 后运行 |
| 已存在 Partitioned Topic | 不自动创建，能完成 producer 路由 | 已存在 2-partition Topic 路由与不存在 topic 不自动创建均已 live 验证 |
| Topic collision / cleanup | run-scoped 名称、nonce payload、创建前 collision check、只清理本轮拥有的资源 | Phase A binary suite 已采用 run-scoped topic、显式 subscription cleanup、非 force 删除和 residue 检查；canonical gate 继续保持 baseline 纪律 |
| Shared Producer | 两个 producer 同时存在、不 fencing 已有 producer，且已有 producer 仍可发送 | fake peer 同时 publisher/receipt 与 access mode 0 已验证；本机 secure holder live 证明 A 持有时 B 加入、A 在 B 关闭后仍可发送；holder process 另行证明 SIGKILL 回收且无 publisher/topic/data residue |
| Authorization denied | 最小权限或 `nobody` token 的拒绝必须进入 `Rejected`，不能泛化为 `Unknown` | secure fixture live 已验证为 `Authorization`/Rejected |
| Raw payload / Key / Properties | 端到端字节保持，Receipt 可读 | 本机 secure fixture 已验证；Reader 仅为测试夹具 |
| Raw send to Schema topic | 不注册/更新 Schema，不静默换编码 | live test 已验证 Schema snapshot 不变；adapter API 仍只接受 Raw bytes |
| Schema encoding | 明确支持或 Unsupported，不能静默换编码 | `ProducerOptions.schema` 不存在；Schema 编码明确不属于 Phase A 发送能力，后续阶段另立契约 |
| Receipt / timeout / unknown | 成功、明确拒绝、未知结果三态不可混淆 | 成功 Receipt、Authorization 拒绝、fake peer response-loss/timeout/close-failure 与 disconnect 分类已验证；真实 Broker pause-before-send + hard restart 的 production send/receipt core 得到 `UnknownOutcome`，durable Reader `0` 条 |
| Reconnect / retry | 连接重试有上限，发送操作不隐式重发 | vendored SDK 6.9 source patch + operation retry=0 + fake response-loss 单次 Send/单连接 + secure fixture restart 后新连接 + 真实已有 Producer in-flight hard restart 已验证；durable Reader 未见重复消息 |
| Close / cancellation | receipt 后显式 close；不伪称撤回 | secure fixture close、secure fixture restart 后新连接、silent TLS peer cancellation、fake close-failure、fake producer cancellation、holder SIGKILL 回收已验证；用户级 pending-record 仍不属于 Phase A |
| In-flight restart / process crash | 在途发送被中断时只能得到明确失败或 `UnknownOutcome`；进程被 kill 后无 producer/lock/topic residue | **本机 secure live PASS**；pause-before-send + SIGKILL 后 production send/receipt core 为 `UnknownOutcome`、durable Reader `0` 条；holder SIGKILL 后 `publishers=0`、durable Reader `0` 条、topic cleanup 通过 |
| No Consumer | shipped observe/send 路径不构造 Reader/Consumer | 代码边界与测试夹具隔离已验证 |
| Secret storage | token 不入 DTO、日志、URL 或 plaintext `app_kv` | 静态、6 个 unit tests、macOS fresh runtime、legacy migration/delete-failure/retry 已验证；Linux/Windows runtime 未运行 |
| Error taxonomy | Authentication、Authorization、TLS、Transport、Timeout、`UnknownOutcome` 互不误报 | invalid/expired JWT、Authorization live、TLS/Timeout/UnknownOutcome fake 与 good-JWT non-auth unit 反向分类已验证；目标环境错误形状未运行 |
| Target OS / Broker / SDK | 只对明确列出的 OS、Broker 和 SDK 版本做兼容声明 | 目标列表与版本矩阵未固定；归入 `A-external` |

### 3.1 规格 §19 测试层状态（不把未运行项隐藏在 A-local PASS 后）

下表把详细规格 §19 的测试层和条目范围与当前证据分开。`A-local PASS` 只关闭本机协议/安全 gate；它不等于下表全部通过。

| 规格层 / 条目 | 当前状态 | 说明 |
|---|---|---|
| 单元、Node contract、Rust contract | `verified（本机）` | 当前 Rust/Node focused 与 full matrix 已通过；只证明已覆盖的契约，不代表目标 Broker 版本兼容 |
| 属性/模糊（§19.1） | `partial / verified（property + native smoke）` | fast-check **4 passed**：250/500/300/300 次可复现 runs，覆盖 partition ownership、HTTP error taxonomy、运行时非法 transport kind 和分页边界；Rust security property suite **35 passed**，`admin_rest` **19 passed**（HTTP adversarial + path-segment + actual wire + server reason redaction + chunked exact boundary + close-delimited body + exact boundary），`stats` **42**、`batch_frame` **8**；4 个 ASAN native fuzz target 各固定 seed 1,000 runs 无 crash。持续 fuzz/corpus 回归、完整大小/资源耗尽、query/body injection 仍未关闭 |
| 真实隔离集成（§19.1） | `verified（本机）` | secure fixture 的 shipped binary adapter、Admin 查询、Producer/Receipt/cleanup 已验证；A-external 仍 `DEFERRED（blocked/not run）` |
| SAFE-01/04/05/06/07/11 | `verified（本机）` | 只限当前 shipped path 与本机 fixture；测试夹具 Reader/Consumer 不属于产品运行路径 |
| SAFE-02/10/12 | `partial / not run` | 本机白名单与静态边界有证据；真实未授权 Query、30 分钟刷新、Source/Bundle 专项检查未形成完整 gate |
| SAFE-03/08/09 | `not run` | 30 分钟持续刷新、Reset/Delete/Skip 可信层阻止、主动 Health Check 白名单拒绝尚未运行 |
| DATA-01–16 | `not run as a Phase A gate` | 数据语义属于 Phase B Observe 验证；不因已有组件/解析单元测试而标记完整通过 |
| SEND-01/03/06/09/10/12/13/14/16 | `verified（本机）` | Raw、Key/Properties、topic 不自动创建、Receipt/UnknownOutcome、Schema 不变、Shared/无消费边界 |
| SEND-02/04/07/08/17 | `not run` | 大整数/非法 Properties、确认失效、重复提交、策略变化属于发送闭环后续门禁 |
| SEND-05/11/15/18 | `partial / not run` | Allowlist、取消、进程崩溃未决记录、正则订阅隔离仍缺完整产品级证据 |
| SEC-02/03 | `verified（本机策略/fixture）` | HTTP 降级策略和证书/hostname 拒绝已验证；真实网络路径仍未验证 |
| SEC-01/04–12 | `partial / not run / blocked` | Admin path segment 的 `/ ? # %` 注入、redirect token 不转发、401 不重试、Content-Length/chunked 超限、非法 UTF-8 已有本机 evidence；恶意 metadata、完整大小/资源限制、query/body injection、导出脱敏、Origin/CSRF、CSV 注入、凭据轮换和 Broker 路由隔离仍未完成；其中目标网络路径归 `A-external`，当前因 SRE whitelist 延期 |
| UI/E2E（§19.1） | `partial / verified（browser stub）` | `pnpm test:e2e` 已通过 2 条真实 Chromium DOM/键盘流程，但 IPC 是 in-memory stub；真实 Tauri/WebView、live backend、环境切换全链路和旧 Console 11 步 GUI 走查仍 `not run` |
| 故障、性能/耐久、发布回归 | `partial / not run` | 本机已有 Broker restart、response-loss、cancellation、process-crash evidence；另有 10,000-topic 本机合成 fold/filter/page 预算通过；断网/长跑/8 小时/真实 Broker 资源预算/声明支持的 OS-Broker-SDK 组合尚未形成完整报告 |

因此，规格 §19 的未运行项是**公开限制**，不是 A-local 的隐藏通过条件；它们会在 Phase B–E 或独立产品回归 gate 中关闭。

## 4. 执行顺序

1. ✅ 已统一本计划、进度索引和 conformance 文档的 `A-local` / `A-external` 边界，并固定 JWT 明文策略与证据分类；目标 OS/Broker/SDK 仍需由外部环境提供，未猜测。
2. ✅ Phase A binary fixture 已使用 run-scoped topic、显式 ownership、subscription cleanup、非 force 删除和 residue 检查；secure fixture 显式关闭 auto topic creation。
3. ✅ 本地负向矩阵已覆盖不存在 topic、Authorization denied、good JWT + non-auth failure、Admin 失败反向路径、Raw→Schema 不变和 Shared 测试路径。
4. ✅ A2 migration failure/retry、Admin JWT transport policy、CA/hostname 与 UI/unit contract 已验证；其他目标 OS runtime 仍未运行。
5. ✅ 真实 secure fixture 已关闭 Shared holder、已有 Producer 的 in-flight Broker hard restart/reconnect 与 holder process `SIGKILL` gate；结果为 Shared 不 fencing、`UnknownOutcome`、无隐式重发、publisher/topic/data residue 为零，不提前实现 Phase C pending-record/用户重试状态机。
6. ✅ 完整 Rust matrix 已通过（`390 passed, 26 ignored`）；依赖业务 topic 的旧 live tests 已改为 run-scoped fixture，未创建业务 Topic 伪造 PASS；vendored SDK 单次发送、production-shared binary 输入边界、Admin adversarial HTTP harness、4 个 ASAN native fuzz smoke target 和产品边界静态护栏已通过。
7. ⏸️ **A-external 延期**：用户已确认 external Pulsar 需 SRE whitelist，当前不提供、不连接；收到 whitelist 后再补公司 Proxy / Lookup / SASE、最小权限 token、目标 Broker/SDK、明确目标 OS、错误形状和脱敏报告。当前证据状态保持 `Blocked/Not run`。
8. A-local 完成且证据齐全后允许进入 Phase B 的实现/验证；A-external 虽已按用户确认延期，仍阻塞真实环境 ready、Phase A overall Complete 和任何 production-ready/真实环境发送声明。

Phase B kickoff 需要按独立的 B0–B5 计划重新确认：允许先做 `B-local` 的本机实现/验证，但保留 `A-external DEFERRED（Blocked/Not run；等待 SRE whitelist）`，不把它升级为真实环境 ready。Phase B 只先落地 Producers、分区下钻、persistent/non-persistent、Schema/Policies 的最低限度只读契约与基础展示、pause/stale 语义，以及 capability probe/redaction 的底层契约；能力矩阵展示、导出 UI、Schema/Policies 高级 diff/字段解释、历史/回放、快捷键和模板交给 Phase D。不得把 `broker_secure_tls` 引用为 shipped-adapter 证据，不得把组件测试升级成真实 UI/E2E；重新固定 A-local 的 dirty-worktree 证据锚点。详细执行顺序见 [`Phase B 执行计划`](2026-09-18-penguin-pulsar-panel-phaseB.md)。

## 5. Phase A 关闭条件

### 5.1 `A-local PASS`

必须在一个可追溯的 commit SHA 或 run ID 上满足全部条件：

- [x] serial secure-only suite 全部通过，零 unexplained skip、零 topic/producer/lock residue；
- [x] 正确 CA/hostname/JWT、错误 CA/hostname、invalid/expired JWT 的分类和脱敏通过；
- [x] `jwt + pulsar://` 策略已写死并有正/负测试；非 loopback 明文 JWT 不得无提示通过；
- [x] 不存在 topic 的发送不会创建 topic，topic 列表前后不变；
- [x] Accepted、Rejected（授权拒绝）和 `UnknownOutcome` 三态都有 live evidence；
- [x] Shared producer 证明同时存在且不 fencing 已有 producer，已有 producer 之后仍可发送；
- [x] good JWT + non-auth failure 不会被归类为 `Authentication`；Admin 失败和 binary 状态不会互相掩盖；
- [x] Raw send 到 Schema'd topic 不注册或更新 Schema；Schema encoding 仍明确为后续阶段能力；
- [x] in-flight Broker restart 产生明确失败或 `UnknownOutcome`，且不会由 adapter 隐式重发；真实结果为 production send/receipt core 的 `UnknownOutcome`、durable Reader `0` 条；
- [x] holder process 被 kill 后，publisher、连接、测试 topic 和测试数据没有未归属残留；真实结果为 `publishers=0`、durable Reader `0` 条；
- [x] legacy secret migration 先验证新存储再删除旧值；delete failure 会重试或显式失败；
- [x] A5 诊断能区分 Authentication、Authorization、TLS、Transport、Timeout 和 `UnknownOutcome`；
- [x] Rust、Node、React/jsdom 组件测试、Chromium browser E2E（IPC stub）、typecheck、build、docs contract 和 canonical `pnpm broker:gate` 全部通过；真实 Tauri/WebView 不在此项的证据范围内；
- [x] 所有 A-local 文档、状态字符串、测试报告和已知限制与代码一致。

本轮 A-local 证据锚点（2026-09-18 MYT）：工作树保持 dirty，不能把 base commit 当作完整实现快照；base `HEAD` 为 `cdea90d7d9f728904e9c0882888e21d9807bf9f1`，Phase A 关键实现文件（`Cargo.toml`、`Cargo.lock`、binary adapter、Keychain、Phase A integration/capability/TLS tests、vendored producer）内容的组合 SHA-256 fingerprint 为 `3611faf2e08230cbded30f0054e41e4c36fc49ae0a701e6b281c01ad2ed5c489`。`cargo tree -i pulsar` 已直接解析为 `pulsar v6.9.0 (.../vendor/pulsar-6.9.0)`；TLS verify 同时在 config validation 和 native/Pulsar connector builder 生效；secure ignored suites 已增加带 per-probe timeout 的 60s/250ms bounded liveness loop，cold-start rerun 不再依赖人工等待。关键测试断言落在 `raw_send_does_not_register_or_update_an_existing_schema`、`producer_does_not_auto_create_a_missing_topic`、`shipped_binary_producer_reports_unknown_without_a_second_send_when_receipt_is_lost`、`shipped_binary_producer_keeps_receipt_when_close_handshake_fails`、`shipped_binary_producer_cancellation_does_not_resend_after_send`、`real_shared_producer_stays_usable_while_a_second_producer_joins`、`real_existing_producer_restart_has_no_implicit_resend` 和 `real_holder_process_is_clean_after_sigkill`。该锚点对应 `A-local PASS`；`A-external` 当前是 `DEFERRED（PENDING/Blocked/Not run）`，所以整体 Phase A 仍不是 Complete。

### 5.2 `A-external PASS`（当前延期）

用户已确认 external Pulsar 暂时不能提供，原因是需要 SRE whitelist。本节保持未勾选，当前状态为 `DEFERRED（Blocked/Not run）`；拿到 whitelist 后再执行，不将延期视为通过。

- [ ] 有批准环境的脱敏报告，覆盖 Proxy、Lookup、SASE、Broker/SDK 版本和权限范围；
- [ ] Lookup redirect 可达，并能区分入口可达但 broker route 不可达；
- [ ] TLS、Authentication、Authorization、Transport 的真实错误形状已记录；
- [ ] 目标 OS 列表已定义，且每个列出的 OS 有 secure-store 和 TLS runtime evidence；
- [ ] 任何 token、Authorization header 或敏感 URL 都没有进入报告、日志或测试 artifact。

### 5.3 Overall status 与 NO-GO

- `A-local PASS / A-external DEFERRED（Blocked/Not run）`：本地 gate 已关闭，但整体 Phase A 仍为 `NOT PASSED`，不可宣称真实环境 ready；
- `A-local PASS / A-external PASS`：才允许标记 `Phase A Complete`；
- 任一必需项仍为 `Not run`、`Blocked` 或 `evidence weak`，有 topic/producer/lock residue，发生 token 泄露，或出现未经证据支持的“完成”声明，均为 `NO-GO`。

## 6. 相关文档

- 产品阶段定义：[`2026-09-16-penguin-pulsar-panel-product-spec.md`](../specs/2026-09-16-penguin-pulsar-panel-product-spec.md)
- 当前符合性审计：[`2026-09-16-penguin-pulsar-panel-conformance.md`](../specs/2026-09-16-penguin-pulsar-panel-conformance.md)
- 当前进度索引：[`pulsar-panel-progress.md`](../../pulsar-panel-progress.md)
- D0 历史执行计划：[`2026-09-16-penguin-pulsar-panel-stage0.md`](2026-09-16-penguin-pulsar-panel-stage0.md)
- Phase B 执行计划：[`2026-09-18-penguin-pulsar-panel-phaseB.md`](2026-09-18-penguin-pulsar-panel-phaseB.md)
