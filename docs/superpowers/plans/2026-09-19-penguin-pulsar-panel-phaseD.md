# Penguin Pulsar Panel — Phase D Developer UX 执行计划

**日期**：2026-09-19  
**范围**：只推进 `D-local`；`D-external` 继续等待 C4 external Pulsar 与 SRE whitelist。  
**当前 verdict**：`PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`（用户于 2026-09-20 明确决定通过；native/Windows/external 证据例外已接受）

## 1. 评审结论与边界

本计划依据产品详细规格、Phase B handoff、当前 conformance/progress 文档，以及 2026-09-19–20 的独立只读评审。下表同时保留初始评审与当前 closure 状态，避免把“允许启动”误写成“阶段已完成”：

| Reviewer | 结论 | 评审边界 |
|---|---|---|
| Claude Code | 本轮修复前复审为 `REJECT`，发现一个真实 P0：preview IPC 复用了要求 `defaultName` 的导出 DTO；问题已修复并加入共享 TS/Rust serde fixture；修复后复审为 `ACCEPT`，无 code P0/P1，保留环境证据限制 | 独立读取当前源码/测试/文档；未修改仓库、未运行测试；原有 Unix directory-fd TOCTOU、Windows runtime、native/external 边界仍需保持未验证 |
| DeepSeek | 本轮 P0 修复后的独立复核为 `ACCEPT WITH RESERVATIONS`；无 P0；认可 preview/save shared renderer、format gating、partial evidence 方向，保留跨语言 serde/redaction 对照、TOCTOU 序列和 native/Windows/external evidence reservations | 独立复核本轮提供的实现/证据摘要；未修改仓库、未运行测试；模型实际响应返回 `deepseek-flash`，按实际返回记录 |
| D-R29 final follow-up | Claude `ACCEPT WITH RESERVATIONS`；DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`；均无当前 code P0/P1 | 直接针对当前 `NormalizedSensitiveKey`、3×512 properties、完整 alias/benign boundary、camel token-list 与最新 `518/26/38` local evidence；native/Windows/external 仍是独立未关闭 gate |

此前 Claude 与 DeepSeek 的独立复核均为 `ACCEPT WITH RESERVATIONS`、无 P0；本轮在修复后复审时 Claude 找到并已修复一个 preview IPC P0（preview 请求错误复用要求 `defaultName` 的导出 DTO），DeepSeek 随后复审为 `ACCEPT WITH RESERVATIONS`、无 code P0/P1，Claude 修复后复审为 `ACCEPT`、无 code P0/P1。两位 reviewer 的 code scope 已闭合，但不是无保留环境 closure。native Tauri walkthrough、Windows runtime evidence 与 `D-external` 仍单独保持未关闭。用户于 2026-09-20 明确决定接受这些环境例外并通过 Phase D，因此本计划的总 verdict 为 `PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`；该决定不把未运行的环境证据改写成已通过。

两份意见一致：

- 可以不等待 C4 先做 `D-local`。
- C4 不是 `D-local` 的进入前置，但决定 `D-external`、真实环境 ready 和 production-ready 声明。
- 必须把 local fixture、mock、IPC stub、Chromium E2E 与 external Pulsar 证据分开记录。
- PD0 契约冻结完成前，不开始 Phase D 功能实现。

这里使用 `PD0–PD6` 命名，避免与仓库已经存在的 `D0 / Stage 0` 混淆。`Phase D` 仍是产品阶段名称；`PD*` 只是本计划的实施子阶段。

## 2. 目标与非目标

### 目标

承接 Phase B 已冻结的 Schema/Policies 只读数据、capability probe、diagnostic redaction、stale/partial/unsupported 文案和 environment identity，补齐：

- Capability Matrix 展示与字段解释；
- Schema/Policies 高级只读 UX、版本差异和解释；
- 脱敏诊断导出；
- 环境隔离的 Payload Template、收藏和本地历史；
- 只读历史回看；
- 快捷键；
- 有预算的短期曲线。

### 非目标

- 不在 Phase D-local 中验证真实 Broker、真实 ACL、Proxy/Lookup/SASE 或目标 Broker/SDK 版本；
- 不创建 Consumer、Reader、Subscription，也不通过“回放”重新发送消息；
- 不因本机 fixture、fake peer、IPC stub 或 Chromium 测试通过而关闭 C4；
- 不重新发明或扩大 Phase B 已冻结的数据语义和 Admin allowlist。

## 3. 子阶段与门禁

| 子阶段 | 范围 | `D-local` gate | External 边界 |
|---|---|---|---|
| `PD0` | 契约、证据和基线冻结 | 冻结状态模型、环境 identity、Schema/Policies 语义、导出/模板/历史/曲线规则；建立 evidence manifest | 不需要 C4；不产生 external 证据 |
| `PD1` | Capability Matrix + Schema/Policies UX | 只渲染已有快照；字段解释、来源层级和未测量/不支持/无权限/未知不混淆 | 真实响应形状、真实能力分支仍属 external |
| `PD2` | Diagnostics Export + redaction | 导出契约、预览、写文件路径和脱敏 parity 测试通过；payload/secret/token 不进入导出物 | 真实 SASE 主机名和真实环境错误文本的覆盖留给 external |
| `PD3` | Template + History + 只读 Replay | 模板绑定 environment/Topic/Schema，使用前重新校验；历史不默认保存 payload；Replay 只能回看 | 模板触发真实 Broker 发送仍属于 C4 |
| `PD4` | Keyboard 与交互 UX | 快捷键冲突矩阵、确认路径和 Chromium/native 交互证据通过；快捷键不能绕过校验 | native Tauri 走查单独记录，不能用 IPC stub 代替 |
| `PD5` | Short-term Curves | 只采样打开/收藏 Topic；gap 不补零、不插值；Counter reset 明确标记；预算测试通过 | 真实流量、网络抖动和长期运行留给 Phase E/external |
| `PD6` | `D-local` closure | full local matrix、docs、native 走查、双 reviewer 与证据 manifest 完成 | `D-external` 仍保持 `DEFERRED`，直到 C4 前置完成 |

`PD1` 与 `PD2` 在 PD0 后可以部分并行；`PD3` 依赖 environment identity 和存储契约；`PD5` 依赖采样/缺口/重置语义冻结；PD6 必须等待所有 local 子阶段完成。

## 4. PD0 必须冻结的契约

### 4.1 Environment identity

模板、收藏、历史、诊断导出和 metrics sample 必须绑定同一套 environment identity。PD0 需要明确字段、来源、配置版本变化时的失效规则，以及 local fixture 与 external environment 的区分方式。不能只依赖 UI 内存 fingerprint。

### 4.2 Capability 状态模型

Capability Matrix 必须区分“已测量”“未测量/未请求”“不支持”“被拒绝/无权限”和“未知”等证据语义。现有 `canWriteProbed: false` 只能显示为“未测量”，不能显示为“不支持”或“无权限”。`peek` 等超出产品边界的能力必须明确标记为不在本阶段范围，不能由常量伪装成 runtime probe。

### 4.3 Schema / Policies 语义

不要把下面两类概念压成一个未经定义的“六态/七态”枚举：

- 来源/层级：Topic、Namespace、Broker default、Effective；
- 可用性/证据：unset、no-permission、unknown，以及已读取的值。

PD0 必须明确这两个维度如何组合，并保持“未设置”“无权限”“未知”可区分。Schema 版本只有在 API 路径和响应形状已被验证时才可展示为可取得版本；local fixture 只能标记为 local。

### 4.4 Diagnostics Export

冻结导出版本、字段白名单、预览格式、保存路径/权限、Request ID 与 environment identity。最终写文件前必须经过可独立测试的 redaction 层；不得包含 payload 正文、Secret、token、credential 或未经脱敏的连接信息。是否由 Rust 负责最终脱敏必须在 PD0 明确，不能由 UI 约定代替可信边界。

### 4.5 Template / History / Replay

- Template 保存前提示敏感数据；使用前重新校验 environment、完整 Topic、Schema/encoding 和配置版本；失败时只进入 Draft，不自动发送。
- History 默认保存非敏感元数据和指纹，不保存 payload 正文、token 或 credential。
- Replay 的定义固定为只读回看历史/观察样本；不得调用 `send.execute`，不得自动重发 `UnknownOutcome`。
- 所有本地表的清理、上限、迁移和跨环境隔离规则必须记录。

### 4.6 Short-term Curves

只采样当前打开或收藏的 Topic；采集停止必须显示 gap，不补零、不插值。累计 Counter 下降时记录 baseline reset/观察对象变化，不绘制负吞吐量。窗口隐藏、离线、重启和环境切换的状态必须独立表达。

### 4.7 Evidence 分层与基线

`D-local` 的测试、fixture、IPC stub、Chromium E2E 和 native 走查必须分别标注。当前 dirty worktree 不自动等于不可推进，但 PD0/PD6 必须保存明确的 base commit、工作树状态、文件 hash 或 evidence manifest；是否建立 checkpoint commit 需要用户单独批准，不能由计划隐式代替。

## 5. 当前风险分级

### 对应子阶段的 P0

- 未冻结 Policies 的来源层级与可用性语义就实现 UI；
- 导出没有可信的最终 redaction 就允许写文件；
- Template 应用不重新校验 environment/Topic/Schema；
- 把 Replay 实现成重新发送或绕过 C2/C4 的发送路径；
- 短期曲线用 0 或插值掩盖采集缺口。

这些问题分别阻塞对应子阶段，但不阻塞 Phase D-local 的 PD0 启动。

### P1

- environment identity 尚未统一到连接、模板、历史、导出和 metrics sample；
- capability 的 stale/partial/unsupported/not-measured 映射尚未形成单一契约；
- 本地历史和 metrics sample 的保留/清理/迁移规则尚未确定；
- 导出文件权限和 Tauri save capability 尚未确定；
- Phase D 的 native Tauri 走查还没有替代方案，不能只依赖 Chromium IPC stub。

### P2

- 快捷键可发现性和文案风格；
- JSON 与 Markdown 导出格式的可读性取舍；
- 提前编写 C4/D-external 的用例清单；
- 把旧文档中的过期命令/状态表述统一到当前 Phase C evidence。

### 5.1 2026-09-20 最新复审 follow-up

以下项目来自本轮 DeepSeek 复审；它们与 native/external blocker 分开记录，不能用“第二次 full run 通过”直接抹平：

| ID | 复审意见 | 当前判断 | 后续关闭条件 |
|---|---|---|---|
| `D-R1` | UI/Node full run 首轮曾出现环境时序/cleanup failure；历史 UI 快照为 30 files/343 passed，当前权威 post-version UI 为 30 files/344 passed；fresh full-repository `pnpm test` 串行最终 exit 0（一次 MCP stdio 2 秒启动抖动在 targeted rerun 与第二次全量中通过） | **CLOSED（fresh serial full Node exit 0）**；并行 broker residue 失败只保留作诊断记录 | 保留 fresh command、串行 gate 约束、exit code 和 focused rerun 证据；后续改动重新触发同一 full matrix |
| `D-R2` | Diagnostic export 的输入没有明确的名称、文档大小、深度/节点数和输出大小上限 | **CLOSED（核心边界）**；父目录 TOCTOU 与 parser residual 分别由 `D-R7`、`D-R12` 记录 | Rust 已在 raw JSON 进入 `serde_json::Value` 前检查 bytes/depth/node，并在解析后检查 nodes/depth/output；focused tests 已覆盖，Rust developer focused 当前 33 项通过 |
| `D-R3` | `observeOperations` 的“未请求/未测量”原因可能落入 `unknown` | **CLOSED（当前契约）** | 映射已优先识别 not requested/not measured/not probed/unmeasured，并有 contract test；交叉文案回归见 `D-R9` |
| `D-R4` | 最近一次 probe 失败时保留上次 capability，UI 目前缺少明确 stale 标识 | **CLOSED（当前 UI）** | capability matrix 已接收 probe-failure stale 信号并有 component test；不等于 native/external evidence |
| `D-R5` | native Computer Use 初次返回 `Computer Use requires nodeRepl.createElicitation`；重置 session 后重试仍返回 `Sky Computer Use native pipe is unavailable`；`pnpm tauri dev` 本身已 compile/start，shutdown 另有 runtime warning | **OPEN / ENVIRONMENT-BLOCKED** | 在 native 工具链可用后完成真实窗口、save dialog、shortcut 走查 |
| `D-R6` | external Pulsar 需 SRE whitelist | **DEFERRED** | whitelist、隔离资源和真实 external matrix 到位后单独执行 |
| `D-R7` | Unix Rust writer 已使用逐级 `openat(... O_NOFOLLOW)`，并有最终文件及父目录 symlink 测试；Windows 分支只完成 GNU cross-compile，未执行 Windows runtime；Windows ancestor/reparse/junction TOCTOU 不能视为已证明 | **CLOSED（Unix/macOS local boundary）；OPEN（Windows runtime evidence）** | 继续明确 Unix-only runtime evidence；若 Windows 属于目标 OS，需在 Windows 补 runtime writer、junction/reparse/权限/UNC/长路径测试；不把 cross-compile 当 runtime proof |
| `D-R8` | polling reset 已明确为 test-only generation cleanup；旧 generation release 不会减少新 generation 的 active slots，也不会提前启动 fresh waiter；没有生产并发/取消保证 | **CLOSED（test semantics）**；保留 test-only API build-time gating 作为 P2 hardening | 文档和 focused test 已闭合当前语义；不得把 reset 函数当生产资源重置或 live concurrency proof |
| `D-R9` | `permission not requested` 等组合 reason 需要持续证明不会回落到 forbidden/unknown | **CLOSED（regression coverage）** | 新增明确断言：同一 reason 同时包含 permission/denied 与 not requested 时，notMeasured 优先于 forbidden；Phase D contract focused 已通过 |
| `D-R10` | Markdown 诊断值曾需要覆盖表格控制字符、`>`, `![]()`, 括号、删除线和换行 | **CLOSED（renderer boundary clarified）**；生产 Topics 路径现在由 Rust 生成 fenced-JSON，TS formatter 仅保留为纯测试/工具 formatter | Rust 动态 fence、preview/save byte parity 和敏感文本 redaction 是生产证据；TS formatter 的 escape tests 不再被描述为 native artifact 证据 |
| `D-R11` | `testTimeout=15s` 稳定了当前 jsdom UI；历史 full rerun 为 30 files/343 tests、8.99s command duration（jsdom tracked 28.90s），post-version authoritative rerun 为 30 files/344 tests、6.72s（jsdom tracked 19.83s）；此前 JSON timing evidence 是 318-test 单次观察 | **CLOSED（single-run observational evidence）**；不是长期性能阈值或 CI SLA | 15 秒是单测试文件 timeout，不是全局性能承诺；继续监控 max/file 和 full-run wall time，不用 timeout 提升掩盖失败 |
| `D-R12` | Rust 现在先对 raw JSON 做 bytes/depth preflight，再构造 `serde_json::Value`；解析后仍做 nodes/depth/output budget。`serde_json` 在 1 MiB 以内 payload 的内部 allocation 仍不是完全可见的预算 | **CLOSED（core；parser residual documented）** | 保留 bounded residual 说明；若后续需要更强内存上限，再评估 streaming/parser boundary |
| `D-R13` | partial topology 现在返回单边失败的 subject；双边失败或 ambiguous state 才保持 neutral wording；hook 与 TopologyTree 有双层 regression coverage | **CLOSED（local contract）** | 保持 hook 与 presentational component 的双层 regression coverage；stale-only 与 loading-over-stale 的 subjects 反向/正向断言均保留 |
| `D-R14` | Rust `is_sensitive_key` 原先的 substring 匹配会误删 `curl`/`urlencode`/`tokenizer` 等合法字段 | **CLOSED（boundary fix）** | 已改为 camelCase/分隔符 token boundary + exact compound matching，并补 regression；后续新增敏感字段必须补正例与反例 |
| `D-R15` | stale tenant 与 namespace in-flight 同时存在时，旧 precedence 会把 active loading 隐藏成 stale；subject 还必须指向实际 loading 的 list | **CLOSED（local regression）** | precedence 已改为 loading 优先；hook 回归明确断言 `loading` + `subjects: ["namespaces"]`，本轮核心 3 files/49 tests 通过 |
| `D-R16` | Rust final sanitizer 过度丢弃整个 `properties` map，会损失安全的 Pulsar metadata | **CLOSED（P2 quality fix）** | `properties` 不再是高风险字段；普通 metadata 保留，嵌套 `password`/token 等 key 仍递归过滤；Rust regression 覆盖 |
| `D-R17` | `sync_all` 已在 write 后调用并向上返回错误，但没有单独注入 sync failure 的测试 | **CLOSED（unit/trait-scope fault injection）** | `DiagnosticOutput` seam 已覆盖 write failure 与 sync failure；sync failure 明确发生在 write 成功后并返回 flush error。真实 OS `fsync`/磁盘故障与 Windows runtime 仍是独立 residual，不由此单元测试宣称关闭 |
| `D-R18` | single-label host redaction 会把 ISO timestamp、时钟和比例值误判为 host:port；TS 的 ASCII `\\b` 与 Rust 的 Unicode `\\b` 还可能在 Unicode 前后缀产生分歧 | **CLOSED（explicit TS/Rust boundary parity regression）** | single-label host 使用显式 Unicode word boundary；URL、auth、cookie、JWT、bracketed/qualified host 的 token 边界不再依赖语言不同的 `\\b`，共享 corpus 的 **25 cases** 均由 TS/Rust 逐 case 对 exact `expected`，覆盖 `broker:6650` 正例、timestamp/clock/ratio 反例、Unicode 前缀/后缀、URL 紧邻中文、Bearer 紧邻中文、NBSP、规则顺序和 ASCII case-folding lookalike 反例；保守的 generic `word:NN` 过度脱敏作为 fail-safe 语义保留 |
| `D-R19` | Unix writer 对所有祖先目录使用 `O_NOFOLLOW`，会误拒 macOS `/tmp` 等合法 symlink parent | **CLOSED（canonical-parent boundary）** | 先 canonicalize 已存在的 parent，再对 canonical path 逐级 `openat(O_NOFOLLOW)`；保留最终文件 symlink 与 parent replacement TOCTOU 防护，并有 alias/symlink regression |
| `D-R20` | 已存在 FIFO/特殊文件可能在 `O_WRONLY` 阶段阻塞或被当作普通导出目标 | **CLOSED（Unix target-type guard）** | final open 使用 `O_NONBLOCK`，再用 fd metadata 要求 regular file；FIFO regression 证明不会等待 writer |
| `D-R21` | 覆盖已有诊断文件时 `O_CREAT` 的 `0600` 不会自动收紧旧 mode | **CLOSED（Unix permission regression）** | regular file fd 在写入前 `fchmod(0600)`；已有 `0644` 文件的 regression 已通过 |
| `D-R22` | reviewer 指出 Rust Unicode case-folding、transport-bearing object key、Markdown backtick fence 仍有 local hardening gap | **CLOSED（local hardening regression）** | Rust regex literal case-folding 显式限定为 ASCII，与 TS `/i` 对齐；非敏感 object key 也经过 transport redaction；生产 Markdown 是 Rust 动态 fence 的 JSON artifact，长度超过 JSON 内最长 backtick run；Rust developer focused 当前 34 passed，shared TS diagnostics **49 passed**；非 ASCII homoglyph sensitive-key 的后续加固单独记录为 `D-R29`，非 Unix runtime 仍不由此宣称完成 |
| `D-R23` | 详细规格 §16.6 要求导出前预览和额外确认；Topics UI 过去直接调用 native save boundary，没有真正的 preview gate | **CLOSED（webview + shared native renderer local gate）** | 现在 preview 通过独立 `DiagnosticPreviewRequest` 调用 Rust sanitizer/renderer；保存也复用同一 renderer，Rust 单测断言 preview 与 JSON/Markdown 写盘字节一致；格式切换会重新预览，只有对应格式 ready 才能保存；wiring regression **20 passed**，client IPC contract test 与共享 TS/Rust preview fixture 通过。native dialog/window 仍需真实 Tauri walkthrough |
| `D-R24` | 详细规格 §16.6 要求导出包含统计范围、时间、积压、实例数量、错误与版本信息；此前 `phase-b-topic-v1` snapshot 只输出 identity/envelope/Observe status 摘要 | **CLOSED（local product-conformance implementation）**；native/Windows/external gates 不因本项关闭 | `PhaseDDiagnosticSummary` 已覆盖 scope/timing/backlog/instances/errors/versions；`known/unknown/notRequested/notApplicable/partial` 保留证据语义，分区覆盖不完整标记 partial，Rust final sanitizer 仍是可信边界；TS diagnostics 当前 **49 passed**、Rust developer focused 34 passed。真实 native/Windows/external 仍单独开放 |
| `D-R25` | 上一轮 reviewer 指出的 Dialog 内 feedback/busy、显式 format、modal/focus、stale preview 和 cancel/rejection coverage 缺口 | **CLOSED-LOCAL（reviewer scope）** | 已把错误/取消/busy 状态放入 Dialog，native request 带显式 format，Dialog 增加 Escape/focus/aria modal 语义，identity 变化清除 preview；格式 gating、config revision invalidation、stale response、identity mismatch、renderer-contract-version mismatch 与 native cancel/rejection 已在 Topics wiring **20 passed** 覆盖；Claude 修复后复审 `ACCEPT`，DeepSeek `ACCEPT WITH RESERVATIONS`，均无 code P0/P1；native/Windows/external 仍独立开放 |
| `D-R26` | 新增 Rust preview command 若复用导出请求，会因缺少 `defaultName` 导致真实 Tauri preview IPC 反序列化失败 | **CLOSED（P0 contract fix）** | preview 使用独立 `DiagnosticPreviewRequest`；共享 `phase-d-preview-ipc.json` 由 TS payload test 与 Rust serde/command test 同时消费，锁定没有 `defaultName` 的真实 request shape |

| `D-R27` | reviewer 要求 prepared identity version 与 document version 两条 renderer-contract 分支分别有真实断言 | **CLOSED（pure contract regression）** | `isCurrentPhaseDDiagnosticPreviewVersion` 现在独立校验两份版本，并覆盖 current/current、stale/current、current/stale、stale/stale 四种组合；不改变 native/Windows/external evidence gate |
| `D-R28` | reviewer 要求 preview IPC 拒绝 export-only 字段，避免旧 `defaultName` 形状被静默接受 | **CLOSED（strict preview contract regression）** | `DiagnosticPreviewRequest` 使用 `serde(deny_unknown_fields)`；Rust command test 直接验证带 `defaultName` 的 preview request 被拒绝，shared fixture 仍验证合法 shape；不改变 native/Windows/external evidence gate |
| `D-R29` | reviewer 指出 sensitive object-key denylist 的手工 Unicode 映射不完整，NFKC/混合脚本覆盖不足，且 TR39 可能改变既有 ASCII 分隔符语义 | **CLOSED-LOCAL（Unicode hardening）** | 非 ASCII key 现在先做 NFKC，再只对非 ASCII run 使用维护的 TR39 skeleton；ASCII 与 NFKC 后的 ASCII 分隔符保留原 token/separator fast path。覆盖 Cyrillic/Greek、混合脚本 camel boundary、fullwidth、数学字母、ASCII/NFKC separator、完整 finite localized aliases、benign multi-script boundaries、NormalizedSensitiveKey、3×512 properties 与 checked index access；focused Rust developer 为 **38 passed**，full Rust 为 **518 passed / 26 ignored / 14 suites**。最新 Claude 复核为 `ACCEPT WITH RESERVATIONS`、DeepSeek 为 `PASS WITH OPEN ENVIRONMENT GATES`，均无当前 code P0/P1。剩余 reservation 是 native/Windows/external evidence 和非阻塞的维护性 P2。 |

Template 50 条上限，以及 redaction/metric/E2E 边界用例继续作为已覆盖的回归证据；Markdown escape、raw-depth preflight、逐级 writer、polling generation、reason precedence、sensitive-key boundary 和 topology subjects 的基础修复已有测试。DeepSeek 对 array redaction propagation、Topics stale detail、stale/loading wording、Windows runtime writer 和 metric reset 的部分意见按 P2/P1 evidence reservation 记录，不伪装成已验证的 runtime closure。

## 6. 执行顺序

1. 先完成 PD0：建立 Phase D 计划、决策表、契约草案和 evidence 分层。
2. PD0 评审通过后，开始 PD1/PD2 的本机实现；不扩展 Phase B allowlist。
3. 完成 environment identity 后实现 PD3；完成采样语义后实现 PD5。
4. PD4 同时补 Chromium 键盘证据，并单独安排 native Tauri 走查。
5. 所有 local 子阶段完成后执行 PD6，更新 local evidence manifest，并再次请 reviewer 审查。
6. SRE whitelist 到位后，以独立的 `D-external` runbook 执行真实 Schema/Policies、能力分支、环境隔离和相关 external E2E；在此前保持 `DEFERRED`。

## 6.1 当前执行记录（2026-09-20）

> 当前权威回归基线见本节末尾的 **post-D-R29 follow-up matrix**：UI **30 files / 345 tests passed**、Topics wiring **20 tests passed**、TS diagnostics **50 tests passed**、Rust **518 passed / 26 ignored / 14 suites**、Chromium E2E **5/5 passed**。本节较早出现的 `343/19/48`、`512`、`513`、`514` 仅是历史快照，不能覆盖后续 follow-up 结果。

PD0 的共享契约冻结和 PD1–PD5 的本机实现已完成；本轮在 D-R28 后又完成 Unicode sensitive-key hardening，并补充 NFKC/分段 TR39、ASCII/NFKC separator preservation、Cyrillic/Greek、混合脚本 camel boundary、常见本地化 key aliases 和 property coverage。D-R29 的最新 DeepSeek 初审曾对 alias completeness、benign non-Latin boundary、camel token-list 与 helper contract 提出严格保留意见；这些已补入本机实现/测试，最终 DeepSeek 复审为 `PASS WITH OPEN ENVIRONMENT GATES`、无 P0/P1。Claude 最新 summary-scoped 复核为 `ACCEPT WITH RESERVATIONS`、无 P0/P1。用户已明确接受 native walkthrough、Windows runtime writer evidence 与 `D-external` 尚未关闭的事实，因此整体 verdict 为 `PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`：

- `src/lib/broker-phase-d.ts` 集中承载 environment identity、capability evidence matrix、Policy scope/availability、Schema diff、Template drift validation 和 metric gap/reset 规则；`BrokerEnvironmentKind` 与 stable fingerprint 已提升到 `@penguin/broker-contracts`、Rust DTO 和 SQLite migration。
- `src/lib/__tests__/broker-phase-d-contract.test.ts` 当前为 **13 passed / 0 failed**；旧 SQLite schema 的 environment metadata migration 也有 Rust 回归证据。
- `PD1–PD5` 已有实现和 focused evidence：Capability/Schema/Policies UI、Rust final diagnostic redaction + shared expected corpus + JSON/Markdown export、environment-scoped template/history/replay、atomic probe revision guard、history late-response guard、keyboard UX、timestamp-aware bounded short-term curves；environment/auth credential rotation 会清空旧 capability runtime，display-only edit 保留；本轮核心 contract/topology 定向测试 **3 files / 49 passed**，Phase D 相关 Node/docs/property 子集 **41/41 passed**。
- `PD2` 的 Rust developer tests 当前为 **38 passed**（包括 shared corpus、raw bytes/depth/node preflight、delimiter-underflow rejection、finalize command boundary、独立 preview request 的 serde fixture、严格拒绝 export-only preview 字段、preview/write JSON+Markdown byte parity、writer/sync/write fault injection、native path/symlink boundary、macOS `/tmp` alias resolution、FIFO regular-file guard、existing-file `0600` permission tightening、writer-level symlink rejection independent of pre-validation、input/output bounds、sensitive-key boundary、safe-properties preservation、object-key redaction、NFKC/分段 TR39 confusable skeleton、ASCII/NFKC separator preservation、混合脚本 camel boundary、完整 localized alias coverage、benign non-Latin boundaries、三组 512-case normalization/tokenizer properties、checked index access、dynamic Markdown fence）；Topics export wiring 当前 **20 passed**，并覆盖 preview-before-save、format gating、cancel/native cancel/rejection、identity mismatch、config revision invalidation、renderer-contract-version identity/document 两分支与 stale preview response；TS diagnostics suite 当前 **50 passed**，broker client IPC wrapper suite 另有 shared preview fixture assertion。Rust structural sanitizer remains the final authoritative redaction boundary；TS/Rust text corpus remains exact parity，且 TS 不承担 Rust object-key denylist 的等价实现。`DiagnosticPreviewRequest` 还通过 `deny_unknown_fields` 拒绝 export-only 字段，避免旧请求形状静默回退。这些包含 IPC/save-dialog stub/unit boundary，但仍不是实际 native Tauri 走查；统计范围/时间/积压/实例/错误/版本 summary 已由 `D-R24` 本机实现覆盖。
- 历史 full rerun：UI **30 files / 343 passed**；当前权威 post-version rerun 见本节末尾，不能用历史 `343` 覆盖当前 `345`（Vitest command duration 8.99 秒；jsdom tracked 28.90 秒）；新增 wiring regression 明确断言 preview response 在 connection identity 改变后丢弃、config revision 改变时 ready preview 失效、JSON/Markdown 未对应 preview 时不能保存，以及 identity mismatch 不进入 IPC。此前 318-test JSON timing distribution 仅保留为历史单次观察，不是当前测试分布或长期阈值。测试输入从不需要逐字符语义的 `user.type` 改为真实 paste event helper，Vitest UI timeout bounded 为 15 秒。共享 TS/Rust redaction corpus 额外覆盖 URL/Bearer 紧邻中文、Unicode 前后缀、NBSP、ASCII case-folding lookalike 反例和 rule-ordering 边界；新增共享 Phase D preview IPC fixture 由 TS payload 与 Rust serde 同时消费。串行 Rust 全量复核：**512 passed / 26 ignored / 14 suites**（退出 0，4.72 秒）；developer focused **32 passed**。fresh 全仓库 `pnpm test` 经 `rtk test pnpm test` 串行 wrapper 最终明确退出 `0`；首次全量曾出现一次 MCP stdio `initialize` 2 秒启动超时，targeted rerun 通过后第二次串行全量通过，因此首次抖动不计为最终失败。`pnpm typecheck`、`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check` 已通过；Windows GNU cross-compile `cargo check` 也通过，但不是 Windows runtime evidence。fresh `pnpm build` **exit 0**：Vite 转换 3101 modules，built in **28.80 秒**，仅有既有 dynamic/static import 与 chunk size warnings。fresh `pnpm test:e2e` **5/5 passed in 5.0 秒**（Chromium + IPC stub）；串行 `pnpm broker:gate` **PASSED — D0 / Stage 0**，live baseline 0、最终 open-only、zero residue。这些都是本机 evidence，不是实际 Tauri WebView、Windows runtime 或 external Pulsar evidence。
- native `pnpm tauri dev` 已成功完成 compile/start，但 Computer Use 初次返回 `Computer Use requires nodeRepl.createElicitation`，重置 session 后重试仍返回 `Sky Computer Use native pipe is unavailable`，未能操作真实窗口/save dialog/shortcut；停止时另记录 `RUNTIME_NOT_INSTALLED` 环境 warning。native gate 明确记录为 **OPEN / ENVIRONMENT-BLOCKED**，不能升级为 PASS。
- PD6 toolchain audit（2026-09-20）：本机没有 `tauri-driver`、WebDriver/Appium、XCTest harness、Wine 或 `cargo-xwin`；`xcrun --find xctest` 也不可用。Playwright 明确是 headless Chromium + in-memory IPC fixture，不能替代真实 Tauri WebView/save dialog/shortcut；本机没有可安全关闭 native gate 的替代路径。本审计未修改源码，也不把 cross-compile 或 fixture 证据升级成 runtime PASS。
- 机器可读 evidence manifest 已同步本轮计数、native blocker、Windows cross-compile boundary、implementation files、review 状态、review follow-up 和 `D-external` deferred；本轮已关闭 D-R29 Unicode sensitive-key hardening、timestamp false-positive、canonical parent、FIFO/regular-file、existing-file mode 与 write/sync fault-injection follow-up。Unix directory-fd replacement TOCTOU、Windows runtime、native walkthrough、external Pulsar 与真实 OS fsync 仍按各自 gate/reservation 记录。focused tests、IPC stub 或本机 fixture 都不能替代 native gate、Windows runtime 或 external Pulsar evidence。
- 因此当前 verdict 为 `PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`；状态是 `PD0 CONTRACT FROZEN / PD1–PD5 LOCAL IMPLEMENTATION EVIDENCE / D-R24 LOCAL CONTENT CLOSED / D-R25 REVIEWER SCOPE CLOSED / D-R26 P0 FIX CLOSED / D-R29 UNICODE HARDENING CLOSED-LOCAL / PD6 OWNER-ACCEPTED ENVIRONMENT EXCEPTIONS`。Phase D 按用户决策通过并允许进入后续路线，但不能把 native Tauri、Windows runtime 或 external Pulsar 写成已验证，也不能据此宣称 production-ready。

补充跨平台复核：Windows GNU `cargo check --tests --no-default-features` 通过，证明该 target 的 library/test code 可 type-check；依赖 Unix execute-bit fixture 的 runtime tests 已对 Windows 显式 `ignore`，非 Unix helper 为 fail-loud `panic!`，不会静默假绿。macOS MinGW 的 `cargo test --no-run` 因 `x86_64-w64-mingw32-ld: export ordinal too large: 183355` 未产出 Windows test binary，所以 Windows runtime/reparse/junction 仍未验证。最近针对 helper 与 partition coverage 的 Claude、DeepSeek 复审均为 `ACCEPT WITH RESERVATIONS`、无 P0；保留意见属于 Windows runtime evidence，不是代码拒绝。native Tauri walkthrough 与 `D-external` 仍分别 OPEN/DEFERRED。

post-helper verification（2026-09-20）：Rust 全量 **512 passed / 26 ignored / 14 suites，5.36s**；`pnpm typecheck`、diagnostics focused **49 passed**、全仓库 `pnpm test` 最终 exit 0；Chromium E2E **5/5 passed，2.8s**；`pnpm build` **exit 0，3101 modules，35.11s**，只有既有 chunk/import warnings；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、open-only、zero residue。全仓库 Node 首次复跑因临时磁盘 `ENOSPC` 级联失败，清理本次生成的三个 `pengvi-sandbox-*` 后最终串行复跑 exit 0；该次环境失败不计为代码失败。

pre-D-R27 post-version UI rerun（2026-09-20）：**30 files / 344 passed，6.72s command duration；jsdom tracked 19.83s**；Topics wiring **20 passed**，diagnostics **49 passed**。新增 renderer-contract-version stale-preview regression 已通过；这组数字是 D-R27 前的历史 snapshot；当前 345/50 结果见下方 identity-branch hardening 记录。

post-version final checks：Rust fixture rerun **512 passed / 26 ignored / 14 suites，5.80s**；current `pnpm build` **exit 0，3101 modules，31.30s**；current Chromium E2E **5/5 passed，2.8s**。Build warnings remain existing dynamic/static import and chunk-size warnings only；native Tauri walkthrough is still not claimed.

post-version reviewer closure：Claude 与 DeepSeek 针对 `sanitizer-1-limits-1` contract version、stale-preview fail-closed、Windows helper/test gate 与 partition evidence 均为 **`ACCEPT WITH RESERVATIONS`，无 P0**；共享 fixture 已显式断言 `exportVersion`，renderer version 由命名的 sanitizer/limits 常量组成；保留项是 native/Windows/external 未运行；prepared identity/document version 两条分支已由 D-R27 的纯契约测试关闭，不是当前代码 reject。

previous full local matrix after D-R27（2026-09-20）：full `pnpm test` 串行 exit **0**；Rust **512 passed / 26 ignored / 14 suites，4.42s**（temporary target，验证后已删除）；Chromium E2E **5/5 passed，4.4s**；`pnpm build` **exit 0，3101 modules，47.14s**；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、open-only、zero residue；`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check` 通过。Build 仅保留既有 dynamic/static import 与 chunk-size warnings；这些仍是本机/fixture 证据，不替代 native Tauri、Windows runtime 或 external Pulsar gate。

current Rust contract hardening after D-R28（2026-09-20）：temporary-target full Rust matrix **513 passed / 26 ignored / 14 suites，3.79s**；新增 `preview_ipc_rejects_export_only_fields` 先按预期失败，再在 `deny_unknown_fields` 实现后通过。该项只强化 preview IPC contract，不关闭 native Tauri、Windows runtime 或 external Pulsar gate。

post-D-R29 Unicode hardening matrix（2026-09-20，历史快照）：D-R29 先以 fullwidth 与 ASCII separator 反例做红→绿测试，再以 NFKC + 分段 TR39 skeleton 替换不完整的手工 Unicode 映射；该快照最终 Rust **514 passed / 26 ignored / 14 suites，4.61s**；focused Rust developer **34 passed**。随后针对严格 reviewer follow-up 补充完整 alias、benign non-Latin、camel token-list、fast-path parity 与三组 512-case property evidence；最新 Rust 为 **518 passed / 26 ignored / 14 suites，5.13s**，focused developer **38 passed**，`cargo fmt --check` 与 `git diff --check` 通过。Claude 最终复审为 `ACCEPT WITH RESERVATIONS`、无 P0/P1；DeepSeek 最终复审为 `PASS WITH OPEN ENVIRONMENT GATES`、无 P0/P1。其余 UI/build/E2E/broker gate 仍按本机/fixture evidence 记录，不替代 native Tauri、Windows runtime 或 external Pulsar gate。
- D-R29 final hardening follow-up：production path 使用 `NormalizedSensitiveKey` 承载 normalized-only helper 的输入前置条件；底层 tokenizer 仅作为独立 property seam 接受任意文本。Sensitive-key 是 redaction denylist，false negative 可能保留 secret-bearing field，false positive 只会省略 diagnostic metadata；新增 localized alias 必须同时补 exact-positive 与 benign-boundary regression，并由 reviewer 检查。有限 alias list 不代表全语言翻译、leetspeak 或所有 homoglyph 覆盖。

## 7. 关闭条件

默认情况下，Phase D 只有在 `D-local` 的 review follow-up、full-matrix 稳定性、native UX 证据，以及 `D-external` 的证据分别满足要求后，才可宣称无例外完成。本轮用户已明确选择接受 native UX、Windows runtime 与 `D-external` 未验证/延期的例外，因此 Phase D 记录为 `PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS` 并允许继续路线；这不是 native/Windows/external evidence PASS，也不是 production-ready 声明。review timeout 仍不能当作 reviewer acceptance。
- Rust full-run 的 **26 ignored** 是已有 live/secure-broker、fault-injection 或 platform secure-store 测试的显式环境前置，不是 Phase D local tests 的静默跳过；Phase D 的 Windows runtime fixture 是 Windows 条件 ignore，已单独记录为未验证。

final reviewer confirmation（历史快照，2026-09-20）：Claude 与 DeepSeek 均返回 **`ACCEPT WITH RESERVATIONS`，无 P0/P1**；该结论对应 follow-up remediation 前的 D-R29 代码，不覆盖当前新增测试。

D-R28 final reviewer confirmation（2026-09-20）：Claude evidence-only review 为 **`ACCEPT WITH RESERVATIONS`，无 code P0/P1**；DeepSeek 为 **`PASS WITH RESERVATIONS`，无 P0/P1**。两者均确认 strict preview request 的 red-to-green regression 与当前本机矩阵；code closure 不被阻塞。一次较宽的 Claude repository review 超时，不作为 verdict。native Tauri walkthrough、Windows runtime 与 external Pulsar 仍分别保持未验证/延期。

D-R29 reviewer/evidence record（2026-09-20）：初始 follow-up 前 DeepSeek 独立复核为 **`REJECT`**，提出 alias completeness、benign non-Latin false-positive corpus、camel token-list property、fast-path parity、helper contract 和 ignored-test说明等严格要求；这些已补入源码/测试并由 Rust **518/26** 全量矩阵验证，`NormalizedSensitiveKey` 也将 normalized-only helper 的生产输入前置条件类型化。Claude 最新复审为 **`ACCEPT WITH RESERVATIONS`、无 P0/P1**，确认 property rewrite 与 type-level helper concern 已解决；DeepSeek 最终复审为 **`PASS WITH OPEN ENVIRONMENT GATES`、无 P0/P1**。D-R29 local code closure 已获得双 reviewer 认可，但 native Tauri/Windows runtime/external Pulsar 仍分别未验证/延期。
- final local regression rerun（2026-09-20）：`pnpm test:ui` **30 files / 345 passed**；全仓库 `pnpm test` 串行 **exit 0**；`pnpm typecheck`、`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check`、evidence JSON parse 均通过；`pnpm build` **exit 0，3101 modules，31.56s**；Chromium E2E **5/5 passed，27.4s**；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、最终 open-only、zero residue。以上仍是 local/fixture evidence，不替代 native Tauri、Windows runtime 或 external Pulsar。
