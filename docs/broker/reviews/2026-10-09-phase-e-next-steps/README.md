# Pulsar 下一步：CC／DS 独立讨论与 Codex 裁决

日期：2026-10-09。范围为旧版 `penguin-app` 的 Phase E 下一步方案；Swift 迁移不属于这次 Pulsar 计划。讨论与文档同步没有新增实现、native 运行、阶段或发布放行证据。

## 审查结果与来源

| 轮次 | 同轮冻结输入 | Claude Code | DeepSeek | 可采用的结论 |
|---|---|---|---|---|
| R1 | [packet / source manifest](r1-input.md) | [REVISE_NEXT_STEP](r1-claude-code.md) | [REVISE_NEXT_STEP](r1-deepseek.md) | 先改顺序：XPC 机制未证前不重复正式 20-run；short smoke 与可行性独立推进 |
| R2 | [packet / source manifest](r2-input.md) | [ACCEPT_NEXT_STEP](r2-claude-code.md) | [ACCEPT_NEXT_STEP](r2-deepseek.md) | **只接受开始 M1**；不接受实施、M2/M3 闭合、更新后的文档树、完整 Phase E 或发布 |

- R1 packet：21,958 bytes；SHA-256 `5eb46ae43e707c82db4328cbb785605899f9b6bebc578d7c8c64673f17559fac`。
- R2 packet：34,635 bytes；SHA-256 `2279c4b30c7bd27664c2e3ef4ac7dc7a8b60b5520072bffb92220628b570304a`。
- 每轮双方分别收到同一个 UTF-8 packet；定向摘录不等于整个仓库审查。R1/R2 source manifest 分别含 5/8 个文件身份，审查前后未漂移；随后本次文档更新改变计划/进度文档，历史审查身份保持原值。
- Claude Code：CLI **2.1.294**，returned modelUsage **claude-opus-5-5**；两轮 `exit_code=0`、`terminal_reason=completed`、`timed_out=false`、`is_error=false`。使用 plan 模式、工具禁用，仅讨论 packet。
- DeepSeek：官方 `https://api.deepseek.com/chat/completions`，requested **deepseek-chat**，实际 returned **deepseek-flash**；两轮 `COMPLETE`、`finish_reason=stop`。不将请求模型名冒充实际返回模型。
- 各意见文件完整保留正文、原始回执和可逐字节恢复的响应封存；输入文件完整保留 packet 与 source manifest。请求脚本与 Keychain 凭据不进入归档。

## 共识与补强

1. M1 只回答两件事：debounce50 的真实 WebView 效果；普通权限下 WebKit XPC 归属机制可用 / 不可用 / 仍未知。两项独立，XPC 未证可用前不启动正式 20 cold-start batch。
2. XPC 不是补一个 schema 合格文件。成功需原始归属关系、owned 并行负对照不误纳入、可核验的进程身份/生命周期/退出。进程名、PPID、时间相关、nonce 自报、hash 自洽与全局 RSS 相减都不足；共享或无法分类的进程保持 unknown/blocked。
3. 普通权限公开 OS 关系、App 公开接口加 runner 独立核验只是两条待试候选路线，具体接口及其可用性尚无证明。未知/不可用保留 blocker，不自动授权提权、entitlement、私有 API、VM 或修改合同。
4. M2 必须在正式测量前补实际 artifact 内容验证和失败回归，不能只查 schema/status/scope/source-bound hash；source-bound 自洽也不是密码学 origin attestation。
5. 冻结统计条件，cold-start/UI/process 分母分列；20 次冷启动与 p95 线性插值已有定义，不是本轮新增标准。正式候选的回归需新执行并绑定 source，不能复用旧计数。
6. CC 补充 E1 还有 native release profile/security PASS 出口；reference-performance 单独通过不能关闭 E1。harness 与 product artifact 必须独立标识，并说明负载代表性、行为一致性与测量开销。
7. Windows 需要实际 runtime PASS 或 owner 明确接受的 Phase E 专属例外；本轮没有新增豁免，Phase D 例外不继承。E2/E3 准备可并行，正式入口仍按 E1→E2→E3。

## Codex 裁决

采纳上面的共识和补强，更新[Phase E 计划](../../../superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md)及[当前进度](../../../pulsar-panel-progress.md)。阶段表的 E1/E2 出口与已有 executable gate 对齐，修正“bounded 或 blocked 就足以关闭 E1”以及“冻结长跑 criterion 就足以关闭 E2”的歧义；实际标准和 gate 代码没有变更。

CC“锁屏后不能换时段重跑”的措辞不采纳为新增禁止。保留旧 blocked/失败原始证据，在环境恢复且输入冻结后建立新的有记录批次；禁止删除失败、挑绿或凑 20。可行性试验的工程时间盒与重复次数不新增固定数值门禁。

DS 对旧阶段简表与 executable gate“一致”的表述不作为关闭条件：实际 E1 要求有效 reference-performance **和** native release profile/security；E2 要求实际 8h long-run 证据及既有 Windows/故障例外规则。以已核实 gate 和详细 contract 为准。

CC 提到普通权限失败后由 owner 决定授权路径或修改合同，仅是后续选项；本次只记录可行性结论与缺失输入，不擅自决定或自动启动这些路径。

## 执行顺序

| 里程碑 | 工作 | 证据出口 | 执行状态 |
|---|---|---|---|
| M1-A | source fingerprint、解锁桌面、重建 unsigned native Release、有界 short smoke；GUI 独立走查 | debounce50 实测、全部 raw、退出；PPID-only short smoke 仍 blocked，不作正式 p95 PASS | 待执行 |
| M1-B | 与 A 独立推进普通权限 XPC 可行性及 owned/run-scoped 并行负对照 | 可用/不可用/仍未知及原始关系、进程身份/生命周期/退出证明 | 待验证 |
| M2 | 取证 artifact 内容验证与红→绿回归，冻结 source/build/config/fixture/reference/统计窗口/分母/清理/raw，补当前候选 Release/security 记录 | 当前候选证据与回归；harness/product 区分及代表性/开销依据 | 未开始；依赖 M1 可用 |
| M3 | 既有至少 20 cold-start 正式 batch，所有 §15.7 budgets | 有效 reference-performance 和 native release profile/security 均 PASS 才关闭 E1 | 未开始；依赖 M2/XPC 有效 |
| E2/E3 | fault/security/8h/Windows；compatibility/upgrade/rollback/artifact/SBOM/signing/notarization/最终双审 | 各自完整证据；external 待 SRE whitelist 与批准输入 | 门禁开放 |

## 现有证据边界

代码/测试和 native 测量仍截至 **2026-09-21**：action-window 修正后的 smoke switch 28–30ms、search 101–107ms、max rAF gap 18ms、5 个 UI samples、controlled exit pass，但 PPID-only 仍 blocked；随后 debounce50 的原生复验遇到 console lock，实际效果未知。WKWebView longtask 不支持已有明确的 rAF proxy，不再将 unsupported API 本身视为唯一当前阻塞。

当前状态仍 **E0 CLOSED / E1 IN PROGRESS / E2 IN PROGRESS / E3 IN PROGRESS / CONDITIONAL GO**；manifest reviewer 保持 **RESERVATIONS**。R2 方案意见、早先 scoped integrity ACCEPT、rAF ACCEPT WITH CONDITIONS 均不关闭最终 reviewer 或 release gate。本次仅更新 Markdown，未修改 evidence JSON、实现、预算或测试。
