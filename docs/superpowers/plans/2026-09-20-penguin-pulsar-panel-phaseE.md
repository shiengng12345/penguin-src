# Penguin Pulsar Panel — Phase E Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完成 Phase E 的可复现性能、故障、安全、兼容性、打包升级和发布证据，同时严格区分 fixture、Chromium stub、native macOS、Windows 和 external Pulsar 证据。

**Architecture:** Phase E 先建立一个纯函数证据/预算层，再由独立 runner 产生带环境标签的 JSON 报告。性能、故障、安全和发布分别拥有自己的 gate；任何一类证据都不能替代另一类。local fixture 可证明算法、契约和趋势，native macOS 才能承担桌面进程测量，Windows 和 external Pulsar 保留独立 gate。

**Tech Stack:** Node.js `node:test`、TypeScript/Vitest、Playwright、Rust `cargo test`、Tauri 2、Docker fixture、JSON evidence manifest、SHA-256 artifact manifest。

**Spec:** `docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md` §15、§19、§20、§23、§24；Phase D owner-accepted boundary in `docs/superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseD.md`。

## 2026-10-13 当前检查点：原生 JSON 比较和并发所有权修复已审查

本检查点以各次独立原始执行为准。旧版 Penguin/Pulsar 继续优先内存验证；CC 按用户要求忽略，Windows 和八小时稳定性保持用户豁免且未验证。macOS 最低版本为14，实际14系统运行、签名、公证、真实旧版升级及回滚仍开放。

| 项目 | 已验收比例 | 当前证据与剩余工作 |
|---|---:|---|
| 本地 Pulsar 恢复及专项检查 | 100%（4/4 专项测试） | 恢复后4.2.4健康/版本接口通过；完整消息流程与GUI故障矩阵另行验收 |
| 原生 JSON 比较修复 | 100%（2/2 独立审查 ACCEPT） | 51/51专项通过；严格字段、值、类型、数组顺序、串行和二次绘制检查保留 |
| 双进程所有权并发修复 | 100%（2/2 独立审查 ACCEPT） | 最终253/253与56/56两次回归通过；真实双进程、合法改名和异常输入检查保留 |
| 当前运行资源打包 | 100%（1/1 本次执行） | CLI/MCP已同步到审查源码，随包Node身份保持；新App打包随后执行 |
| 新源码完整Node测试 | 待本次执行 | 上轮2899总项、2888通过、1失败、10跳过保持原始FAIL；修复后必须新跑 |
| 整App合格内存数据 | 尚未验收 | 原始R9在JSON比较处失败，18个内容层样本不满足正式准入，不能计算内存改善百分比 |
| 正式冷启动矩阵 | 0%（0/20） | 原始进程出生到正常界面二次绘制，仍需完整正式证据 |
| GUI故障矩阵 | 0%（0/11） | 每项真实界面、归属、退出及清理证据仍待完成 |
| Phase E gate数量 | 25%（1/4） | E0已闭合，E1–E3开放；这是验收gate比例，不是工作量估计 |

已完成的R13正常App、普通默认配置App和私有重索引分别保留独立原件。它们发生在上述两项新修复之前，不能直接代表本次源码。新的R14正常App和普通配置App会使用当前源码重新打包。

原始Native R9由用户在R13窗口真实完成私有Developer Mode解锁后执行。五轮共10次真实动作，其结果在Rust JSON序列化后对象字段顺序变化，旧字符串比较误判；专项修复仅改语义字段比较，原始报告/控制/源码绑定仍按原契约核对。该R9原始exit1、清理记录和失败状态保留，不能重新标为PASS。原始preauth journal实际count=1241，11为该对象键数；18个后续样本均不作为合格整App内存数据。

原始完整Node R3的唯一失败为真实双publisher的所有权文件检查；当时未记录具体叶子/inode，所以后续确定性复现只证明一个支持的并发场景，不声称找回原始路径。新修复只在未持有绑定的临时owner更新观察处接受经同一inode、稳定owner、物理备份/源文件及进程出生证明核对的合法转换；实际读写安全边界不变。测试子进程退出会立即报告真实失败，10秒上限、winner/loser重试和finally回收保持。

早期RED、首次无末尾换行标记的补丁格式失败及所有后续独立执行都保留。认证交接97/98的历史原始FAIL与单项1/1复核分开，未合并为98/98。专项审查属于代码接受，不能替代本机内存、20次冷启动、11项GUI、发布兼容和升级/回滚验收。

本次引用：current-native-r9-activity-repair-r1-candidate.json；current-s3a2-concurrency-repair-r1-candidate-final.json；integrated-bundles-native-s3a2-r2-result.json。四文档更新绑定在 native-s3a2-integrated-doc-only-source-binding-r2.json；后续构建/测试/原生原件另存，避免源码hash自引用。

## 2026-10-13 历史检查点：本地 Pulsar 恢复，认证交接修复待原生复验

用户已独立批准并完成既有 Colima default 的正常重启。原有 19 个容器身份、挂载与重启策略保留，原先运行的另外四个服务已恢复；本地 Pulsar 4.2.4 的版本及 health 均返回 HTTP 200。随后四项本地 Pulsar 回归通过 4/4，保留重启前的失败原件。

用户在独立测试窗口自行完成真实 Developer Mode 解锁。实际正常 App 显示 1000-topic 列表，精确搜索返回目标一行，并连接本地 Pulsar 4.2.4；只读 Send 预览禁用，未发送真实消息。该窗口没有测量控制文件，已正常退出，原始 launcher/provider 已回收；这些观察仅属于功能验证，不能升级为正式 M2 或内存数据。

| 项目 | 已验证比例／结果 | 范围与剩余工作 |
| --- | ---: | --- |
| 已批准的本地环境恢复 | 100%（1/1 次恢复检查） | 既有容器和数据保留；不是模块或发布验收 |
| 四项本地 Pulsar 回归 | 100%（4/4） | 故障前失败保留；空 topic cursor 用例不证明完整有消息消费语义 |
| 1000-topic 列表与精确搜索 | 100%（2/2 项功能观察） | 实际正常 App；没有合格延迟或 RAM 测量 |
| 本地 Pulsar 只读连接 | 100%（1/1 项功能观察） | Admin OK／Binary Reachable／4.2.4；没有 Produce 或 GUI 故障矩阵验收 |
| 修复前完整 Node R2 | 99.4% 测试通过率（2836/2852） | 原始 6 fail／10 skip；后续专项 4/4 不能拼成同一次全量通过 |
| 认证等待与采样工具内存修复 | 100%（2/2 审查 ACCEPT） | 新策略只修复人工等待计时；保留完整采样、容量失败和原始退出证据 |
| 当前 App 重建／完整 Node R3 | 待执行 | 必须使用新审查候选；普通包使用普通前端及默认 feature，保留生成 schema 前后像 |
| 整 App 内存／M2 | 未验收 | 没有合格改善百分比；历史失败及功能窗口不计通过 |
| 正式 cold／GUI 故障 | 0%（0/20；0/11） | 20 个独立空认证 fixture 仍需 20 次真实解锁；预算不放宽 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是工作量百分比 |

原生 R8 的 30 秒控制超时发生在真实认证之前，原始失败保留。新策略预先绑定控制文件，在同一原始 App 内等待真实解锁；首次有效工作流请求才启动既有测量计时。出生、独立 shell-ready、cold 定义、首个 2 秒 idle、五次真实 UI 迭代及各预算保持。人工等待单独记录，不能宣称与旧策略等价或自动满足预算。采样改为有限容量的磁盘原件；超限保留导致失败的记录，不能截断后通过。

Windows／8 小时稳定性维持用户豁免且未验证通过；external Pulsar 延期，Swift 非前置，CC 忽略，无 commit／push。macOS 最低版本为 14；最低版本实际运行、签名、公证及真实升级／回滚仍开放。

修复专项已由独立 SPEC 和 QUALITY 接受同一冻结候选。Fix1 首次专项 12/12、中间回归 91/91；最终相关三文件回归为 97/98（原始 exit 1），唯一退出轮询次数断言失败尚未归因。同字节失败单项复核 1/1（原始 exit 0），不能合并为一次 98/98。八次已启动核心命令与一次报告发布原始句柄全部回收，18 份通过的守护原件及一次历史启动前拒绝原件保留。修复前 Node／Rust 结果仅为历史证据；当前修复不修改 Rust，正式整包回归仍待执行。实际恢复与功能原件见 root-approved-colima-live-functional-ui-checkpoint-r1.json；修复审查见 normal-auth-formal-handoff-r1-spec-review-r2.json 与 normal-auth-formal-handoff-r1-quality-review-r1.json。四文档 post-doc 源码绑定保存于 normal-auth-handoff-integrated-doc-only-source-binding-r1.json，后续执行原件另存，避免源码 hash 自引用。

## 2026-10-13 历史检查点：消费者行标识修复，原生验收待执行

完整 UI 回归发现消费者共享地址时的重复行键，专项已复现更新后 4 个消费者出现 6 行。修复使用地址／消费者名组合与诚实的重复项顺序回退，保留各条记录及 Unknown／Never／真实时间语义；同一冻结候选的规格和质量审查均接受。前一集成版本 R9 的正常 App 构建和 160 个包文件已核验，当前行标识修复后的 App 仍须重建。

| 项目 | 已验证比例／结果 | 验证范围与剩余工作 |
| --- | ---: | --- |
| 大文件索引内存修复 | 100%（105/105；2/2 审查 ACCEPT） | 160 MiB／40 大文件用例通过；整 App 内存尚未测量 |
| 查询 deadline 修复 | 100%（127/127；2/2 审查 ACCEPT） | 4 项因果测试已包含，预算与 pool2／queue16 保持 |
| 能力快照隔离修复 | 100%（23/23；2/2 审查 ACCEPT） | 完整字段、schema、hash 与 registrations 保持 |
| 消费者行标识修复 | 100%（5/5 专项；2/2 审查 ACCEPT） | 重排／新 DTO／同地址不同名／缺失与重复身份均保留记录 |
| 当前完整 UI／相关表格 | 100%（375/375；36/36） | 完整 33 文件；两组计数不相加 |
| 当前应用类型检查 | PASS | 行标识修复后实际 tsc；此前 E2E 类型检查仅作未变输入的既有证据 |
| 当前 App 重建 | 待执行 | R9 构建是此次 UI 修复前历史；准备 R10 正常 App，原生仍未验收 |
| 修复后完整 Node | 待执行 | 2816＝2797 pass／9 fail／10 skip 仅为修复前历史；本地 Pulsar 前置仍被阻碍 |
| 完整 App 内存／M2 | 未验收 | 无当前合格数据，改善百分比未知；旧 nativeR14 不计通过 |
| 完整启动／正式 cold／GUI 故障 | 0%（0/9；0/20；0/11） | 七项预算与原测量窗口保持 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是工作量百分比 |

最新原生 preflight 实测仍锁屏，App／provider 均未 dispatch。本地 Pulsar 固定容器与缓存镜像读取出现 I/O 错误；恢复 Colima 会影响另外四个服务，独立确认仍待回复。前一版本随包 CLI 已在独立 HOME／DB 路径对实际仓库解析 1528 文件、0 errors；末尾校验错误要求未写事件也必须有账本，wrapper 原始失败保留，当前版本将按账本惰性创建契约复验。连接中的安装版 Knowledge 图谱没有刷新。

公开旧版 1.15／1.14 原包缺少 CodeResources，升级／回滚与完整 R9 发布验收仍开放。Windows／8 小时稳定性维持用户豁免且未实测通过；external Pulsar 延期，Swift 非前置，CC 忽略，无 commit／push。最终完整候选仍需 SPEC→QUALITY→DeepSeek，各专项接受不能代替完整原生／发布验收。

精确引用见 evidence.json 的 consumerRowIdentityCurrentCheckpoint。四文档前像、变更与 post-doc 完整 source 引用位于 consumer-row-identity-integrated-doc-only-source-binding-r1.json；后续构建与执行结果保存为外部证据，避免 source hash 自引用。

## 2026-10-13 历史检查点：回归缺陷修复，完整 App 原生验收待执行

大文件索引的堆内存溢出、查询 deadline 提前触发及能力文档快照环境依赖，均已通过各自同一冻结候选的 SPEC→QUALITY。CLI／MCP 运行包已按这些修复实际同步；完整 App 正在进入重建步骤，当前版本尚无合格整 App 内存数据。

| 项目 | 已验证比例／结果 | 验证范围与剩余工作 |
| --- | ---: | --- |
| 大文件索引内存修复 | 100%（105/105 相关测试；2/2 审查 ACCEPT） | 保留 160 MiB 堆限制及 40 个大文件；不计作整 App 内存证明 |
| 查询 deadline 修复 | 100%（127/127 相关测试；2/2 审查 ACCEPT） | 四项因果测试包含在 127 项中；执行预算、pool2／queue16 保持 |
| 能力快照隔离修复 | 100%（23/23 相关测试；2/2 审查 ACCEPT） | 完整 CLI／MCP 字段、schema、hash、registrations 保持；仅批准的 CLI 示例 modelHash 一行变化 |
| CLI／MCP 运行包同步 | 已实际完成 | 13 个生成文件变化，0 个产品源码变化；完整 App 尚待本次重建 |
| 修复后完整 Node 回归 | 未执行 | 上次 2816＝2797 pass／9 fail／10 skip 是修复前历史结果，当前仍有环境前置阻碍 |
| 完整 App 内存／M2 | 未验收 | 旧 nativeR14 数值是未合格的历史观察；当前修复版本未测量 |
| 完整启动／正式 cold／GUI 故障 | 0%（0/9；0/20；0/11） | 原生执行、七项预算及原测量窗口仍须验证 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED；E1–E3 IN PROGRESS；此比例不是项目工作量 |

本地 Pulsar 的固定镜像和容器读取出现 I/O 错误，version／health 端口拒绝连接，四项集成验证仍被阻碍。Colima 正常重启会短暂影响另外四个服务，单独确认仍待回复。上次原生尝试因桌面锁屏，在 App dispatch 前停止；新测量须满足实际解锁条件。公开旧版 1.15／1.14 包的原签名缺失 CodeResources，升级／回滚及完整 R9 尚未验收。

8 小时稳定性与 Windows 维持用户豁免、未实测通过；external Pulsar 延期，Swift 迁移非前置，CC 忽略，无 commit／push。下一步完成当前 App 重建与无需桌面的检查，再继续原生内存、完整启动、产品工作流、cold／故障／发布验证及最终完整候选 SPEC→QUALITY→DeepSeek。各项相关测试可能重叠，不累加为总体完成比例。

本检查点依据 memory-large-files-r1、query-deadline-r1 和 capability-example-isolation-r1 原始候选及两审；精确引用见 evidence.json 的 fullRegressionRepairsCurrentCheckpoint。本次四文档前像、变化及完整 post-doc source 引用记录于 regression-repairs-integrated-doc-only-source-binding-r1.json；它是构建前记录，后续执行结果另存外部证据，避免文档与 source hash 自引用。

## 2026-10-13 历史检查点：正常 App 测量接入与 CC-ignore 门禁修复通过 scoped 验收

正常 App 测量已接入真实 main／App、Tauri invoke、1000 topics 和五次串行操作，保留原 resident warmup／readback、独立 UI ready、两秒 idle 窗口及默认资源参数。readiness 观察现在从实际 dispatch 后开始；真实 pre-dispatch 反例仍被严格读者拒绝。测量接入和 CC-ignore 实现各自通过同一冻结候选的 SPEC→QUALITY；这关闭两项代码接入修复，原生 M2、整 App 内存和完整目标仍待验收。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| 正常 App 测量接入的独立审查 | 100%（2/2 ACCEPT） | 真实入口／invoke、dispatch 顺序、原窗口及退出边界；单元 SDK／App doubles 不计作原生证明 |
| 正常 App 接入原候选相关回归 | 100%（390/390） | 15 文件，0 fail／skip；6 项专项为其子集 |
| CC-ignore 最小门禁实现审查 | 100%（2/2 ACCEPT） | 仅应用精确 user owner 指令；CC exception 单独输出，不伪造 CC PASS |
| CC-ignore 当前受影响回归 | 100%（207/207） | 9 文件，0 fail／skip；专项矩阵重叠，数量不相加 |
| 最终完整审查同候选绑定 | 代码契约已验证；最终审查未执行 | 完整 current source／generated、artifact／evidence packet；仍须最终 SPEC→QUALITY→DeepSeek |
| 先前 MCP／AppDB／发布者／请求保留修复 | 已验收，沿用原件 | 既有 476/476、276/276、315/315、18/18 和 Node22 记录不重标为本轮新执行 |
| 当前完整原生 App 构建／整 App 内存／M2 | 未验收 | 构建入口已准备；需实际完整 App、双域对照、资源与生命周期实测 |
| 完整启动行为 | 0%（0/9） | 逐项原生行为尚未验收 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 7 项预算与 24 GiB RAM 条件保持，原窗口无额外 settling |
| N−1／N−2 升级与回滚 | 准备完成；实测未验收 | 公开 1.15／1.14 ARM64 包下载、完整提取字节核对；没有启动旧 App 或签名验收 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是项目工作量比例 |

下一步以当前冻结输入构建完整原生 App，完成 R1／R2、M2、20 次 cold 和 7 项预算、9 项启动行为、产品工作流、11 项 GUI 故障、R9 与完整回归／最终 DS／交接。8 小时稳定性与 Windows 为用户豁免但未实测通过；external Pulsar 延期，Swift 迁移非前置，CC 忽略，无 commit／push。需要新认证输入时，在具体隔离 App 就绪后由用户直接完成。

安装版已按用户本次「可以关掉penguin.app」授权正常退出一次（PID 64887），建立 B4 后续验证基线；再次打开不自动关闭。此前读写 FD 能力及不透明 SQLite 变化不证明安装版周期写入，也不归因旧变化；所有 OS writers 未排除。未读取用户数据库行、回滚或清理用户数据，历史原件和基线保留。

正常接入依据 normal-app-m2-protocol-r1-quality-repair-r1-candidate-e2ff04d0-55d8-4afe-88e6-c9d685580779.json (580514 B; SHA256 f34b049a14d4ff4090dee70ff393ffc4f83b23765a1e0c576b4ec023e00a5c9c)；SPEC normal-app-m2-protocol-r1-spec-review-r3.json (66996 B; SHA256 7449d49546dfa3c5a98a535379f4b18a3858c95f96a0581ead9e5ac4713f10b6)；QUALITY normal-app-m2-protocol-r1-quality-review-r2.json (71491 B; SHA256 650b806766576a9ea88027e9209b5d69854b1ce6491f3c8b59755a51449a23a4)。CC-ignore 依据 r11-owner-cc-ignore-candidate-r3.json (30808 B; SHA256 69296efb7913c750ecd4bb848768b5fcc6c4aece9952721c03decdb6a3554a3f)；SPEC r11-owner-cc-ignore-spec-review-r3.json (31868 B; SHA256 cb4575af3721c98f1d3752f24677a823fdafa7726727d99723ab2586c2aa2922)；QUALITY r11-owner-cc-ignore-quality-review-r2.json (26808 B; SHA256 ce3b9c14ed3ee850a7c1388b35c7760c177f94e51fe8b6ace7036deaf22121c8)。原 RED、夹具污染失败、no-App-root FD 清理断言修正、两次 source inventory audit 失败及早期前像限制完整保留。CC-ignore SPEC r1 的完整清单遗漏及 QUALITY r1 的非法引用路径抛错必修项均由各自实际 RED→GREEN 修复，失败和 REVISE 原件保留；修复首个 RED 的大 HEAD／ENOBUFS 与清理 setup 失败另行保留，合格 RED 三项错误接受已由 GREEN 拒绝；未扩大原限制。根两次 metadata audit 脚本口径错误亦保留，不冒称保护不匹配。正常接入整项 37 source／9 generated，P1 增量 3 source／0 generated；CC-ignore delta 以最终候选为准。四文档独立绑定见 normal-r11-combined-doc-only-source-binding-r1.json，单项两审不冒称最终完整 Phase E 审查。

## 2026-10-12 历史检查点：完整 MCP 修复通过验收

完整 MCP 严格类型检查已从62条诊断修复至零错误，继续检查实际导入的 CLI 图并保留原打包入口。缺失 Store 的13个早期入口先返回既有未初始化提示；确认、分页、来源与 Store 生命周期保持原契约。真实删除原先返回成功却保留有效链接的问题已通过共享物化器逻辑删除修复，原 ledger 字节、审计引用和重放仍保留。同一冻结候选通过 SPEC／QUALITY 两审；QUALITY记录1项非阻断Minor（能力查找重复扫描，可后续整理），完整 App 内存与正式 M2 仍待验收。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| 完整 MCP 类型检查与 scoped 修复审查 | 100%（零诊断；2/2 审查 ACCEPT） | 严格 noEmit、实际 CLI 导入图和当前 core 声明；未以窄检查替代 |
| 缺失 Store 与授权／生命周期／cursor／ledger 契约 | 100%（33/33） | 真实13路缺失 Store、确认与别名、分页正反例、拥有／借用、删除及新库回放 |
| 当前相关回归 | 100%（476/476） | 29个既有测试文件，0 fail／skip；范围仍是本修复相关矩阵 |
| 打包入口与实际 worker | 100%（沿用r1 2/2 runtime） | 原host与G Node22.23.1／ABI127各1/1，当前字节复核一致；pool2／queue16，MCP30s、CLI15s和warmup不变 |
| 删除语义与 replay | 已验证 | 匹配边保留行并标记deleted；未知ID审计no-op；额外FKON案例不冒称默认策略 |
| 先前 AppDB、请求保留、双发布者修复 | 已验收，沿用各自原件 | 旧315/315、276/276、18/18及Node22记录保持原执行身份 |
| 运行包同步／安全重索引 | 待完成 | core与MCP dist已生成；consumer bundle、完整App构建仍待当前输入绑定 |
| 整 App 内存／正式 M2 | 未验收 | 下一项接入真实normal App的启动、页面操作、原resident warmup及资源窗口 |
| 完整启动行为 | 0%（0/9） | 执行标记不代替逐项行为验收 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 7项预算、原窗口、真实入口和24GiB RAM参考条件保留 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是项目工作量比例 |

下一步完成正常 App 测量接入、运行包同步及当前 owned 完整 App 重建，继续 R1／R2、M2、20次cold及7项预算、9项启动行为、产品工作流、11项GUI故障、R9与完整回归／最终DS／交接；CC-ignore最终门禁接入仍待完成。8小时稳定性与Windows为用户豁免，external Pulsar延期，Swift迁移非前置，CC忽略，无commit/push。授权输入在隔离App准备好后由用户直接在App内提供。

依据候选 `mcp-typed-repair-r1-candidate-r2.json`（159170 B，SHA256 `4732df1ba41148c0b0f091d6cab89db53d45e8917f9e9178b22331e1fb9de502`），SPEC `mcp-typed-repair-r1-spec-review-r2.json`（`504c12df35717fe92a9e2909c4953164d9c8c50b7182e4519d3d4ca87ac45d63`），QUALITY `mcp-typed-repair-r1-quality-review-r1.json`（`f8b36fde3ccd04477a88cb9c24e349076e42ed66925c53c98c4bc33d54c0063e`）与实际原件核对。相对本项授权基线为8个产品文件修改、4个新测试和18个生成文件修改。所有历史失败、真实Store／删除RED、host夹具修正及原始B2保护和清理记录保留；旧版before元数据与当前after按各自绑定核对。首次文档执行前保护检查因安装版App重新出现和文件变化而停止，命令未开始；已按原授权正常退出并记录新B3当前基线，未归因历史变化、覆盖旧基线或读数据库行。四份文档变化另记 `mcp-typed-repair-r1-doc-only-source-binding-r1.json`，不计作原生或M2验收。

## 2026-10-12 历史检查点：双发布者并发修复通过验收

双发布者正常刷新 owner 文件时，现已只释放通过来源、PID 与出生身份验证的活跃 peer 首次临时观察绑定；creator、自身、后续持久绑定、出生身份缺失的旧格式 owner，以及 dead／unknown 路径继续保留原身份检查。实际 Node22 双发布者均完成 schema18，胜者备份与 manifest 的物理身份和字节保持。r3 同一冻结候选通过 SPEC／QUALITY 两审；关闭本项并发修复，完整 App 内存与正式 M2 仍待验收。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| 双发布者并发修复 | 100%（2/2 审查 ACCEPT） | 两审绑定同一 r3 候选；原守卫和实际原子刷新仍在执行 |
| 旧格式 live owner 拒绝测试 | 100%（2/2 GREEN） | format1／2 缺出生 token；实际 openDatabase 拒绝同字节替换 inode；原 RED 0/2 保留 |
| 实际 Node22 可控双发布 | 100%（2/2 publisher） | Node22.23.1／ABI127，均 schema18、exit0、无 signal；胜者备份及 manifest 未变 |
| 当前相关回归 | 100%（315/315） | 14 文件，0 fail／skip；完整 MCP 类型检查另行处理 |
| 本轮执行保护与清理 | 100%（16/16 保护记录；8/8 作业回收清理） | 本轮原件匹配 B2，私有夹具已清理；历史 B1／B2 不互换 |
| desktop AppDB 与请求保留修复 | 已验收，沿用各自原始证据 | AppDB 276/276；请求保留18/18、Node22 Writable5/5及72/72，未冒称新执行 |
| 完整 MCP 类型检查 | 未通过（已记录62条诊断） | 下一项修复；包括真实空 Store 路由保护，保持严格检查 |
| 运行包同步／安全重索引 | 待完成 | 当前 core dist 已更新；完整 MCP 修复后统一同步并绑定 |
| 整 App 内存／正式 M2 | 未验收 | 当前完整 App 构建、代表负载、双 App 对照与生命周期仍必需 |
| 完整启动行为 | 0%（0/9） | 执行标记不代替逐项行为验收 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 7项预算和真实入口不变；24 GiB参考要求指RAM |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是项目工作量比例 |

下一步修复完整 MCP 类型检查与缺失 Store 保护，再完成正常 App 测量协议、运行包同步及当前 owned 完整 App 重建，继续 R1／R2、M2、20次cold及7项预算、9项启动行为、产品工作流、11项GUI故障、R9与完整回归／最终DS／交接。8小时稳定性与Windows由用户豁免，external Pulsar延期，Swift迁移非前置，CC忽略，无commit/push。授权输入在隔离App准备好后由用户直接在App内提供。

依据既有 `m2-collector-20261010-3dd57145f3d2` 内 `owned-node-publisher-concurrency-r1-candidate-r3-01.json`（55944 B，SHA256 `b507e8a2987911b8e923fd2bd44fba9988f91d1020711758dff581e2b167c93f`）、SPEC（11362 B，`68fd1dc0fefe264207f668a195582e79a90d37fe190a245432f7e8a7c4ed2b77`）、QUALITY（13587 B，`482689a9543e000fe9aa09fb50f4fae35073f5dd54e0cda6b8067ea358ae27ca`）及 root 核对。整项改动为3 source/test与7 core generated；r3增量为2 source/test与3 generated。原223=222/1、单例1/1、可控RED、r2 SPEC-01及错误Node24前置命令原样保留；可控故障修复不证明历史失败逐leaf归因。同UID最终syscall间隙保留。本次四份文档的独立绑定记于 `owned-node-publisher-concurrency-r1-doc-only-source-binding-r3.json`，不计作原生或M2验收。

## 2026-10-12 历史检查点：desktop AppDB 隔离修复通过验收

六个 AppDB 读取入口现在先验证实际 owned context，并将读取限制在精确的私有数据库路径；真实 SQLite 原生驱动和 CLI 均按只读方式执行。主库、旁路文件、目录身份和实际大小写在操作前后检查，连接与持有描述符正常关闭。root 大小写动态变化的有效 RED→GREEN 已保留，同一冻结候选通过 SPEC／QUALITY 两审。本项修复已验收，整 App 内存、正式 M2 和完整目标仍开放。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| desktop AppDB 边界修复 | 100%（2/2 复审 ACCEPT） | 两审绑定同一候选；只关闭本项修复，不关闭整个 R1 |
| 实际 Node22 原生 SQLite | 100%（48/48 适用项；另1项 CLI-only skip） | Node22.23.1／ABI127；实际驱动和 SQL，49 项测试总数 |
| 实际 SQLite CLI | 100%（49/49） | 实际 -readonly -json；保留原超时、缓冲、历史与错误语义 |
| 当前相关回归 | 100%（276/276） | 10 文件，0 fail／skip；历史并发失败仍单独处理 |
| 本修复保护与清理 | 100%（56/56 保护记录；28/28 作业回收清理） | 记录与 B 基线一致，当前夹具和容器不存在；不是全 OS writer 普查 |
| 请求保留与 EOF／Writable 修复 | 已验收 | 前一 r3 候选的18/18、Node22 Writable 5/5及72/72保留为原执行，不冒称新执行 |
| 双发布者并发 | 已可控复现，修复未验收 | A 正常原子替换 owner 后，B 缓存旧 inode 导致原守卫拒绝；历史223/222/1未改写，未断言历史事故逐leaf归因 |
| 完整 MCP 类型检查 | 未通过（62条诊断） | 两源严格检查和 build:dist 已通过；完整项目错误另行修复，不以窄检查替代 R11 |
| 运行包同步／安全重索引 | 待完成 | 当前 dist 已生成，bundle 同步与受控索引尚未执行 |
| 整 App 内存／正式 M2 | 未验收 | 现有 A7 App 仍绑定历史输入；需当前完整 App 构建、负载、生命周期及正式测量 |
| 完整启动行为 | 0%（0/9） | 执行标记不代替逐项行为验收 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 原计数、预算和真实入口不变；24 GiB参考要求指RAM，不是磁盘余量 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是整个项目工作量百分比 |

下一步完成本次文档源码绑定，修复已复现的双发布者故障，再修完整 MCP 类型检查；随后完成正常 App 测量协议与运行包同步，重建当前 owned 完整 App，继续 R1/R2 隔离与生命周期、M2、20次cold及7项预算、9项启动行为、产品工作流、11项GUI故障、R9兼容／升级回滚／包内容和最终完整回归／DS／交接。8小时与Windows为用户豁免但未实测通过；external Pulsar延期，Swift迁移非前置，CC忽略，无commit/push。授权输入仍待隔离App准备就绪后由用户在App内提供，不读取或记录token。

依据 `desktop-appdb-boundary-r1-candidate.json`（67048 B，SHA256 `40bb23899f00c86f79deddde22e38b079d7c9ecc0cd83f919ea44497c2548c5a`）、SPEC（48055 B，`8bb8e73dfcf7334c203cee59e8a4b51530f13e0470af1f8450c380b3cb9e510a`）、QUALITY（75859 B，`a647388f5a9dfbbbd32c4c7c1100a2f63dea47e15f8d41019883f3f8ea0cf234`）及root原始证据核对，位于既有 `m2-collector-20261010-3dd57145f3d2`。源码差异准确为4 source/test和2 dist；dist同时刷新此前已验收retention r3源内容，不能称生成产物只有AppDB段。当前7项runtime-loader绑定不冒称156文件全量新扫描；同UID最终syscall间隙及受控变更局限保留。原无效夹具失败、FD0 libuv abort、完整typed失败、历史并发和原生记录不改写。并发依据 `owned-node-publisher-concurrency-r1-controlled-red-checkpoint-01.json`；四份文档变化另记 `desktop-appdb-boundary-r1-doc-only-source-binding-r1.json`，不冒称正式M2。

## 2026-10-12 历史检查点：已完成请求保留修复通过验收

已完成请求不再被长期保存在任务数组中；待完成任务集合在成功和失败时都释放引用，EOF 等待仍在执行的任务，保留首个错误，并分别清理 worker 和 Store。r1 的延迟 Writable 错误退出、r2 的 emitClose:false 无事件挂起均保留原始失败记录；r3 已覆盖并通过同一冻结候选的 SPEC／QUALITY 两审。此次关闭的是请求保留与错误清理修复，整 App 内存改善、正式 M2 和完整目标仍待验收。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| 请求保留与 EOF／Writable 清理修复 | 100%（2/2 复审 ACCEPT） | 两审绑定同一 r3 候选；没有改变 worker 数量、队列、超时、warmup 或产品 TTL |
| 请求保留专项回归 | 100%（18/18） | 实际 EOF、首错、worker／Store 清理和输出失败场景 |
| 实际 Node22 Writable 兼容 | 100%（5/5） | 包装内实际 Node22.23.1／ABI127；这些早期输出失败子进程未打开 Store／SQLite，不代替原生 DB 或内存验证 |
| 本修复相关回归 | 100%（72/72） | 9 个文件；不包含仍有独立失败的存储并发矩阵 |
| 本修复执行保护与清理 | 100%（20/20 保护快照；10/10 任务回收清理） | 保护文件与 B 基线一致，已记录任务 terminal／reaped，创建的测试目录不存在 |
| 历史 r1 Node22 保留诊断 | 100%（3/3 配对） | 新增第二批 2000 请求保留 Promise 中位数 2000 → 0；4000 请求后诊断 GC 堆差 -533056 B，绑定原 r1 输入及同步输出端，不重标为 r3 或整 App 收益 |
| 历史诊断查询耗时 | 两批中位数 460.998／452.193 → 551.322／721.765 ms | 诊断 GC 和小型合成负载下耗时增加；没有性能预算或查询加速结论 |
| 存储双发布者并发 | 未验收；原矩阵 222/223 | 独立单例重测 1/1 通过仍不证明原因已修复；migration file binding changed 保留并单独调查 |
| desktop AppDB 隔离缺陷 | 修复验收 0% | 原生／CLI 六个导出共 84 次实际调用；24 正例通过，60 个应拒绝调用被接受；下一个修复任务 |
| 整 App 内存／正式 M2 | 未验收 | 当前产品源码已更新，现有 A7 App 原生记录仍绑定历史输入；需重建并做当前完整 App 测量 |
| 完整启动行为 | 0%（0/9） | 执行标记及 ledger 证据保留，逐项行为验收仍开放 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 原计数、预算和真实入口不变 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是整个项目工作量百分比 |

下一步同步并冻结本次文档记录，修复 desktop AppDB 边界，再单独修复双发布者并发问题；随后重建当前 owned 完整 App，继续 R1/R2 原生隔离与生命周期、整 App 内存／M2、20 次 cold、9 项启动行为、产品工作流、11 项 GUI 故障、R9 兼容／升级回滚／包内容和最终完整回归／DS／交接。8 小时与 Windows 已由用户豁免但未实测通过；external Pulsar 延期，Swift 迁移非前置，CC 忽略，无 commit/push。

本检查点依据 `query-request-retention-r3-candidate.json`（75107 B，SHA256 `a5afd0026ba90623625d531f7951c4c87fd52be5fd6ba7930182ee5181da7e48`）、`query-request-retention-r3-spec-review.json`（45515 B，`7b567ed1c75bd72c4857c2a4e28ccd242a829e1892e818100f04022bd70e8424`）、`query-request-retention-r3-quality-review.json`（82150 B，`e8c817f35ef93b522a941176b457169d56fe8fc5730622199cb46328c0a5107a`）及 root 完整性核对，位于既有 `m2-collector-20261010-3dd57145f3d2` 证据根。历史定量依据 `query-request-retention-r1-node22-summary-r8.json`，不得重绑为 r3 的新执行。原 r1/r2 REVISE、存储失败、错误测试断言、ENOSPC 和原生历史记录不改写；当前四份文档变化与新源码绑定另记 `query-request-retention-r3-doc-only-source-binding-r1.json`，不冒称已执行正式 M2。

## 2026-10-12 历史检查点：原生角色确认与 Node22 内存对照完成

实际 r14 完整原生 App 已取得 query/watch 两个 Node 的精确角色证据；17 份原始资源样本重算通过，七个已归属进程正常退出，后续选定身份和测试目录复查未见残留。两审接受的是冻结的采样候选，仍不代表正式 M2 或完整目标通过。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| Node 角色确认 | 100%（2/2） | query 与 watch；绑定实际 PID、出生身份、UID、程序及运行时／租约 |
| 原始资源样本重算 | 100%（17/17） | 原 2 秒窗口 5 份，加独立 30 秒观察 12 份；不得合并冒充原窗口 |
| 已归属进程正常退出 | 100%（7/7） | App、WebKit、Safari helper、两个 Node；后续选定快照不是全 OS writer 普查 |
| 整 App 原始 RSS | 392.15625 → 251.90625 MiB | 同一代码自然回落，idleQualified=false；不是优化收益或预算 PASS |
| 实际 Node22 组件内存对照 | 100%（3/3 配对） | 六个真实 packaged query-server；198/198 查询、204 组结果／isolate 帧重放通过 |
| 对照进程正常退出和清理 | 100%（6/6） | EOF exit0、stdio/诊断通道排空、reap；测试目录清理与保护基线不变 |
| 释放空闲 worker 的组件节省 | 配对变化差中位数 17.28125 MiB，约 18% | 小型合成负载；保留／释放的 idle RSS 中位数 95.140625／77.890625 MiB |
| 释放后首次查询代价 | 中位数 1.280667 → 67.146167 ms | 尚未选择产品 TTL；整 App 效果和代表负载待验证 |
| 已完成请求长期保留 | 修复验收 0% | 已定位 tasks 保存完成 Promise；产品修复和回归尚未完成 |
| desktop AppDB 隔离缺陷 | 84 次实际调用完成；修复验收 0% | 原生／CLI 各跑六个导出；24 正例通过，60 个应拒绝调用全部被接受，保留 RED |
| 已记录相关 Node 回归 | 100%（526/526） | 原检查点的 21 文件，0 fail/skip；不是本轮重新执行或完整剩余矩阵 |
| 完整启动行为验收 | 0%（0/9） | 9/9 执行标记及实际 status/ledger 与行为正反例分别记录 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 原计数、预算和入口保留 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED；E1–E3 IN PROGRESS；不是整个项目百分比 |

下一步按 owner 优先级修复已完成请求保留并做真实 Node22 前后对照；再修复 desktop AppDB 隔离边界。整 App 改善、双 App 负对照／生命周期、正式 M2、20 cold、GUI、升级回滚、发布和最终 DS 审查仍必需。8 小时与 Windows 已豁免但未实测通过；external Pulsar 延期，CC 忽略，无 commit/push。

本检查点依据 `native-r14-actual-role-settling-and-post-exit-root-handoff-r1.json`、`packaged-query-worker-memory-r5-actual-archival-replay-r1.json` 和 `desktop-appdb-owned-native-alias-red-r2-terminal-checkpoint.json`，位于既有 `m2-collector-20261010-3dd57145f3d2` 根。r4 的 warmup 重叠失败原样保留；r5 只修正外部测量等待顺序。实际执行输入不改写为更新后的文档哈希；四份文档的实际前后字节及新的当前源码绑定单独归档。

## 2026-10-12 历史检查点：r13 原生完整归属采样与内存初测

本轮采样修正已通过同一冻结候选的 SPEC／QUALITY 两审（2/2 ACCEPT、0 阻断）。实际 r13 原生诊断 exit0；首次完整运行时校验在 SDK rootBefore 前完成，原来的四次窗口内完整校验和 3 秒／15 秒／10 秒预算保持。九项启动执行标记完成，实际 resident status 和独立非零 ledger readback 通过；九项行为正反例仍待逐项验收。

| 项目 | 已验证比例／结果 | 实际范围 |
| --- | ---: | --- |
| 本轮相关 Node 回归 | 100%（526/526） | 21 文件，0 fail/skip；615 个已记录测试进程确认退出 |
| 同候选规格／质量审查 | 100%（2/2） | 仅采样修正候选；完整目标最终 DS 审查开放 |
| 本轮原生完整归属原始窗口 | 100%（6/6 样本） | 每次包含 App、三个 WebKit 和两个 managed Node；SDK 原始数据独立重算通过 |
| 已记录进程正常退出与复查 | 100%（6/6） | 公共 AppKit 正常退出、SDK 退出；当前 UID 无该测试目录打开文件、运行时租约为空 |
| 整 App 原始 RSS | **311.1875–328.171875 MiB** | 约 2 秒短窗口，idleQualified=false；没有对照降幅、正式 idle／active 或 M2 PASS |
| 最后样本占用分布 | App 89.6875／WebKit 97.484375／Node 124.015625 MiB | 两个 Node 约占总量 39.85%；其具体角色和分配热点仍待取证 |
| 完整启动行为验收 | 0%（0/9） | 9/9 执行标记与功能验收分别记录 |
| 正式 cold／完整 App GUI 故障 | 0%（0/20；0/11） | 原计数、预算和入口保留 |
| Phase E 阶段门禁 | 25%（1/4） | E0 CLOSED，E1–E3 IN PROGRESS；不是整个项目百分比 |

本轮只改变外部 collector 和相关测试；原有 A7 App 160 文件、836 生成文件内容保持，按独立冻结的当前源码复用现有 App 做诊断。正式 M2 的源码／构建／参考机／代表负载／测量开销和双 App 负对照绑定仍开放。成功记录不改写原 r12 的 7.51685 秒超预算失败。退出后的 selected owned 快照不代表全 OS writer 普查或原子隔离；历史数据库漂移仍未归因。

下一步优先确认两个 Node 进程角色和内存热点，落实并验证内存优化；随后继续 R1–R6、R9、R11 的完整证据。8 小时和 Windows 为 owner-waived／unverified，external Pulsar deferred，CC 忽略，无 commit/push。

当前证据：`native-r13-current-checkpoint-20261012-r1.json`、`native-r13-original-resource-content-replay-and-analysis-r1.json`、`native-r12-bracket-and-failure-identity-r1-frozen-candidate.json` 及同候选两审，位于既有 `m2-collector-20261010-3dd57145f3d2` 根。本次原生执行绑定更新文档之前的冻结输入；四份文档的实际前后字节、doc-only delta 和后续源码绑定单独记录，不冒称同一执行哈希。

## 2026-10-12 上一检查点：完整启动前置修复与回归

S1／剩余 S2／S3B 的集成候选 r3 已通过同一冻结输入的独立规格和质量复审。首次并发创建租约目录，以及正常退出删除租约时的启动失败，均有真实 RED/GREEN；仅活动租约允许正常消失，静态文件、别名和不安全节点仍受检查。此前 shell profile、持久锁/token 和 hardlink 权限负例保持。

| 项目 | 已验证比例 | 实际范围 |
| --- | ---: | --- |
| 受影响 Node 回归 | 100%（491/491） | 31 文件，0 失败、0 跳过 |
| 普通受控 launcher 回归 | 100%（50/50） | 3 文件，0 失败、0 跳过；与上行分别记录 |
| Rust 已执行回归 | 100%（4/4 配置零失败） | default 592、owned 595、native 606、combined 607 通过；每组 4 项 ignored 仍待适用实跑 |
| 非测试编译检查 | 100%（4/4） | 各配置实际 exit0 并回收 |
| 本前置候选独立复审 | 100%（2/2） | SPEC／QUALITY ACCEPT，不关闭原生或完整目标 |
| 完整 App 原生启动正例 | 0%（0/9） | helper 回归不计入 |
| 正式冷启动 / GUI 故障 | 0%（0/20；0/11） | 仍待实际候选验证 |
| 整 App 内存对比 | 0%（0/1） | 当前未测，不能报告降幅 |

1575 个源文件、836 个产物和 119 份证据绑定已核对。不同 feature 的唯一派生权限输出用八份实际 OUT_DIR 输入归档证明；其余 1574 源文件和全部 836 产物保持一致，不宣称所有源文件在构建间字节相同。20 张 opaque 保护快照匹配新的未来验证基线，10 个夹具目录已清理；359 PID 表为已记录选择集，其他子进程另有原始 wait/reaped 证据。历史数据库漂移仍未归因，没有转为通过。

下一步执行准备好的原生采集修正及九项实际启动正反例、完整生命周期与资源归属，然后优先测量整 App 内存。专用桌面 MCP AppDB 工具别名路径保留为后续 R1/R5/R11 问题。M2、产品工作流、20 cold、11 GUI、适用 ignored 测试、R9 和最终 DS 仍开放；8 小时及 Windows 已豁免且未验证，external Pulsar 延期，CC 忽略，无 commit/push。

当前证据：`owned-full-startup-integrated-r3-current-checkpoint.json`、`owned-full-startup-integrated-r3-frozen-candidate.json` 及两份复审，位于现有 `m2-collector-20261010-3dd57145f3d2` 根。下方记录保留对应历史候选与范围。

**2026-10-09 文档更新：** 同步 CC／DS 两轮独立讨论与 Codex 裁决；R2 仅接受启动 M1。完整冻结输入和意见见[下一步双审记录](../../broker/reviews/2026-10-09-phase-e-next-steps/README.md)。本次没有实施、构建、native 运行或新增阶段证据；运行/测试快照仍截至 2026-09-21，`E0 CLOSED / E1–E3 IN PROGRESS / CONDITIONAL GO` 与 manifest reviewer `RESERVATIONS` 保持原状态。

**M1调查与交接已完成（final-r12）。** 用户明确指示`ignore cc`，本次M1取消CC必需终审；DS真实接受1/1个当前必需reviewer。CC历史结果仍为session-limit/no verdict，不计接受。完整测试与原始证据要求保留；M1-A blocked/M1-B still-unknown，E1–E3及Phase E未通过，M2/M3/正式20-run未启动。

**2026-10-10 当前执行授权：** 用户要求完成全部剩余 Pulsar 工作，目标为 `please complete all please, u just do evrything for me`。M1关闭只作为历史交接，不能完成这个新目标。当前先执行数据库隔离与普通权限XPC取证，再依既有入口推进M2/M3、完整App、E2/E3与最终全量复验。新增 `owned-fixture-db` 隔离修复已通过专项及默认/native兼容性检查；旧M1构建/矩阵不绑定这些新代码。实际证据和尚未通过项见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。不调用CC、不commit/push、不发布、不连接已延期的external Pulsar；不改变性能预算或阶段入口。

**2026-10-10 解锁后新证据：** owned WKWebView正常退出/负对照通过；新构建的Tauri native harness双实例实际覆盖所有active services，包括独立Safari helper，八项跨实例对照和十个root/XPC PID受控退出均已由文件内容核验。XPC parser回归11/11通过。专属32MiB卷实际内核ENOSPC和编译Broker SQLite错误/恢复1/1通过，产品DB/sidecar opaque hash无变化，专属卷已清理。Tauri实验仅机制专项，原生采样runner集成、内容重算/开销/候选冻结、正式20-run、完整App、GUI故障矩阵及8小时长跑仍开放；不更新E1/E2/E3为pass。

**2026-10-11 用户范围变更：** 用户明确指示「8 小时稳定性验证/Windows these 2 no need」。本次 Phase E 将 R7 的 8 小时原生长跑和 R8 的 Windows runtime 验证记为 `OWNER-WAIVED / UNVERIFIED`，从必需验收分母移除；不是实测 PASS。原始要求、8 小时预算值、0 小时/0 Windows runtime 证据与历史失败/blocked记录保留。其余 R1–R6、R9、R11 继续必需，R10 external Pulsar继续延期；E1–E3仍进行中，CC仍忽略。

**2026-10-11 当前动态迁移检查点（S3A2）：** 动态备份/manifest/发布/隔离/恢复/清理、实际文件名大小写、内部链接来源及 owned TEMP memory 已实现；cleanup claim 恢复问题经真实私有夹具 RED/GREEN 和重启回收验证。14 文件相关 Node 296/296，同 r3 候选两份审查 ACCEPT；MCP 离线 dist/package 同步及实际 Node22 初始化/native读取/非法 context 正反例 2/2。既有依赖未替换、无 vendor/下载。历史 r2 六进程组件测量迁移打开 RSS 增加约5.826%、耗时增加约14.176ms，r3及完整App尚未实测。剩余 S1/S2/S3B、原生9项0/9、XPC/writer生命周期、完整M2/20cold0/20/GUI0/11/R9/R11及最终DS保持开放；最后检查至syscall的同UID竞态不视为原子OS隔离证明。R7/R8豁免未验证、external延期、CC忽略、原预算及无commit-push保持。当前证据 `owned-node-storage-s3a2-r3-current-checkpoint.json` 与同候选审查/打包验证，doc-only变化另有绑定。

**2026-10-11 上一静态存储检查点（S3A）：** 静态专属根/固定文件/目录身份验证、实际 native DB 失败关闭与 ledger 锁/原始快照/同一 Buffer 修复已实现；普通模式、17→18、worker replay 与实际 CLI bundle 正反例保留。14 文件相关 Node253/253、聚焦30/30；Rust 四配置各9/9及4个非 test 检查按相同源码/ACL复用，不代表完整新矩阵。142项绑定一致，同 r5 候选规格和质量 ACCEPT，仅本增量。所有原失败/修订保留，r3补充原始输出仍UNARCHIVED；历史vendor横幅不能证明新网络下载，本轮无vendor调用。动态IO/链接/TEMP、Buffer和O(n)开销、允许根/watch/lease、全部9项原生启动0/9及真正OS隔离仍待验证。当前App未重建/执行；上一组件15.54%仅历史，整AppRAM未测。R1/M2/App/20cold0/20/GUI0/11/R9/完整R11与最终DS复核保持必需；R7/R8豁免未验证、external延期、CC忽略、原预算/入口、无commit-push保持。检查点`owned-node-storage-r5-current-checkpoint.json`与同候选两份审查报告；执行源码和doc-only delta分开绑定。

**2026-10-11 上一组件内存检查点：** 查询 worker 按需创建，构造0、默认预热/串行1、并发仍可达原容量2。冻结合成CLI语料前后各5次，真实worker的全进程RSS经普通SDK复核：135.42→114.38MiB（串行预热后下降15.54%）；并发时仅下降1.58%。54项唯一相关测试（43既有+11新增）通过，编译、bundle及实际bundled运行smoke通过，规格/质量均ACCEPT。首次warmup3.08→59.59ms、首次并发12.50→51.78ms是按需创建开销；稳态串行0.636→0.556ms，不构成正式冷启动证明。10个测量进程已验证退出，creator-owned合成语料已清理；旧超大SQLite RED的未知清理仍未验证，同步native调用仍可能延迟线程终止。完整App尚未重建，App/PulsarRAM、R1/M2/20cold/11GUI/R9保持开放；8小时/Windows豁免及CC忽略不变。检查点`query-worker-memory-r1-current-checkpoint.json`及`query-worker-memory-r1-cleanup.receipt.json`；同源冻结与文档delta分开绑定。

**2026-10-11 上一 owned 迁移/权限夹具检查点：** macOS14+ 决策和 schema 保持。受检迁移原产品453B不变；真实 depth65 RED 后加目录level64上限，64正例/65拒绝及源/目标边界通过，五真实突变和精确恢复保留，首轮质量REVISE保留。权限负例受umask收紧的原Node383pass/2fail保留，仅夹具显式chmod/stat，生产verifier不变；077/022完整20文件各385/385、0skip。1563文件冻结，四Rust库575/589/578/590pass、合计2332pass/16ignored，四non-test exit0；迁移/Node各规格与质量通过；DS状态ACCEPT，澄清接受=True，原REVISE/传输失败均保留。sameUID最后间隙仍可能commit后Err，不宣称完整隔离。App未重建/执行、旧160文件相同且native证据仅历史；9服务0/9、20cold0/20、GUI0/11、M2/RAM/App/R9开放。8小时/Windows豁免未验证、external延期、CC忽略、原预算/入口及无commit-push保持。原件owned-migration-depth-node-mode-r1-current-checkpoint.json及full-startup-parity-execution-plan-r2.json；详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 历史 watcher/macOS14 检查点：** 用户已选择最低 macOS14+；生产配置写入 minimumSystemVersion=14.0，整个配置通过原官方 schema 的实际格式校验，r1/r2 工具失败原件保留。WatchRegistry 构造改为纯 registry，普通全局迁移保留且移至唯一显式产品启动入口；owned 模式在 lease/home/Command 前拒绝。真实合法根 RED/GREEN、普通产品正例及 always-return 突变 RED、直接非法根 helper 和精确 marker 计数完整保留。1562 源文件冻结；聚焦 startup47/47，四配置库551/566/555/567通过、各4ignored（合计2239pass/16ignored），四非 test 编译exit0，Phase E Node385/385、0skip。两规格/质量/DS同候选接受仅此切片；DS首REVISE/8项处置保留，请求deepseek-chat/响应deepseek-flash。Rust源码已变，旧r7 App160文件仍相同，本轮未重建/运行；旧原生PASS仅历史，不计当前native。常规9项startup正例仍0/9，完整R1/M2/App工作流、20cold0/20、GUI0/11、升级/回滚/SBOM/CSP/签名与兼容/R9及全目标终审仍开放。最低版本决定不等于系统兼容PASS。R7/R8继续豁免未验证，external延期、CC忽略、原预算/入口/active目标/无commit-push不变。原件startup-watch-and-min14-r1-current-checkpoint.json及full-startup-parity-execution-plan-r1.json；详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 历史 r8 DLQ 补充：** 同一源码的 opt-in 模拟器实际构建 exit0，私有回环 Pulsar 4.2.4 上实际生产、nack 两次、DLQ 转移及 5 条 backlog 播种。原 DLQ 属性/真实积压 peek 两项2/2、0skip，四个线上属性与三项游标/backlog不变已保存。三个 exact synthetic topic 清理后余0，Broker SDK身份退出，指定 DB字节未变；1561源码和160App文件仍相同，生成schema从prior owned输出按原SHA恢复。补充不改写全Node2282/2288、6skip当次记录，不关闭Docker全D0、M2/完整App/性能/发布。诊断r8不改变R8 Windows豁免。原件`package-simulator-optin-r8-final-checkpoint.json`，doc-only delta与原执行冻结另绑。

**2026-10-11 历史 r7 检查点：** 已按用户授权正常退出安装版；旧候选 r6 与新候选 r7 的整次原生剪贴板复验均 PASS，r7 真实 IPC/ACL/正常退出板清理及 5/5 归属退出、指定 DB 字节未变。D0 模拟器原字节移出 src/bin、显式 broker-sim feature，默认入口保留；两环境聚焦15/15，opt-in cargo check exit0；其时未实际 DLQ 消费，后续2/2联测见上方补充。新 unsigned owned App 原位构建绑定100前端/158资源/全部160包文件；stale target 模拟器未删，包体减少5.96MiB。合成配置替代前端/资源个人配置；诊断minOS14覆盖sqlite-vec实际min14，生产支持矩阵和签名仍开放。UI371/371、tsc exit0；私有Pulsar上的全Node2282pass/0fail/6skip，Broker已验证退出，0测试topic。1561源码在执行期间一致，测试修复和doc-only delta另行绑定；opt-in生成schema已按当前owned输出原SHA恢复。规格/质量/DS接受仅该打包切片，DS首TLS失败及历史r3剪贴板REVISE保留。完整R1–R6/R9/R11、M2、20cold0/20、GUI0/11、E1–E3及最终目标仍开放；R7/R8豁免未验证、external延期、CC忽略、无App副本/target克隆/commit/push。当前原件full-app-package-r7-current-checkpoint.json；详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 历史 r5 检查点：** 产品可执行源码与 r3 App 未变；r4 外部准入 5/5、私有板控制 10/10，实际剪贴板步骤/正常退出与 5 个进程归属退出通过，但 DB 字节变化使整次保持 INCOMPLETE。公开 SDK 捕获安装版指定 DB 读写 FD；用户授权准确路径正常退出后 PID 已退出，40 秒/9 次不透明文件观察稳定。r5 桌面锁屏，appsLaunched=0，解锁后需绑定更新的 doc-only 冻结再复验。同版本私有本机 Pulsar 4.2.4 替代共享 VM 运行：open 8 项、secure 2 项共 10/10（分 profile）；全量 Node 已重跑 exit0，dot 精确 pass/skip 未保留；TLS 严格正向/错误 CA/错误主机名 3/3。初始 CA 与版本解析失败原件保留，未降低校验；不是 Docker parity 或 binary 消息验收，Broker 已验证退出。1560 源码在测试间一致，无产品源码修改/App 副本/target 克隆/commit/push。DS r3 真实 REVISE 与 r4 处置保留，无新接受；CC 忽略。完整 R1–R6/R9/R11、M2、20cold=0/20、GUI=0/11、E1–E3 仍开放；R7/R8 继续用户豁免未验证。当前检查点 `native-clipboard-probe-r5-current-checkpoint.json`，原始 scope/budget/stage 不变。

**2026-10-11 历史诊断候选 r3：** Release ACL 格式已按实际 Tauri 拒绝修复；观察器识别 canonical 底层 item，拒绝陌生载荷/额外声明类型，10/10 实际私有板正反例。当前 unsigned owned App 重建exit0，99/158资源与1560源码绑定；Node385/385、组合Rust561pass/4ignored。真实文本/PNG、无效PNG保留、ACL拒绝及正常Cmd+Q后板清空通过；主进程+3个WebKit helper共4个均退出，指定受保护DB字节未变。仅为剪贴板诊断切片，owned全局服务抑制未提供启动parity；RSS256.11/198.11不是正式预算或降幅。完整R1/M2/20cold/App工作流/11GUI/E3与最终审查仍开放，4个Broker用例待真实服务，全量Node未重跑；DS当前r3复审pending，旧r2b REVISE保留，CC忽略；R7/R8用户豁免未验证。无新App归档/target克隆/commit/push。检查点`native-clipboard-probe-r3-current-checkpoint.json`；后续仅文档delta与此次执行源码分开绑定。

**2026-10-11 历史诊断候选 r2：** 固定报告 nonce/目录与文件 FD，要求预建0600/UID/单链接普通文件、拒绝别名与替换，累计512KiB；明确剪贴板命令权限负例、主WebView仅一次注入与后续导航作废。库配置544/560/549/561通过，各4ignored；Phase E Node384/384、准入3/3。全量Node原始5fail，Vault加载器定向修复1/1；4个Broker依赖用例仍缺服务，未重跑全量。DS r2截断原件保留，r2b完整REVISE及源码分歧保留。原生运行0/锁屏，当前r2新App构建与IPC/ACL/Exit仍无证明；原r1构建99/158不可替代。全目标/其余门槛保持开放，R7/R8仍用户豁免未验证，无新增App归档/target克隆。检查点`native-clipboard-probe-r2-current-checkpoint.json`。

**2026-10-11 开发内存配置补充：** 构建/UI/Node 单并发继续生效，Playwright 实际默认4个worker现固定为1；完整浏览器E2E 7/7、类型检查通过，4个测试/准备文件字节未变。公开SDK采样33次，测试树footprint峰值1173.72MiB，1次读取失败；没有旧配置运行基线，不宣称E2E降幅。历史Vitest359同用例对照低26.38%仅限开发测试，配置哈希当前一致；实际App/Pulsar RAM仍未验证。观测21个进程身份退出、端口关闭；未停止其他应用/共享VM。完整原生、M2、工作流和发布门槛不变，R7/R8仍OWNER-WAIVED / UNVERIFIED。证据为`resource-memory-r3-final-checkpoint.json`，不关闭整体目标。

**2026-10-11 当前文字复制候选：** 桌面文字经受控Rust命令，macOS owned与PNG复用单实例私有board；首次有效根校验即绑定，失败PNG后也拒绝切换根。桌面错误不回退全局写，安装规格只在成功后显示反馈，网页原兜底保留。三个实际OUT_DIR输入clipboard权限2/0/0、owned alias0/6/6；正常产品权限保留，非macOS owned提前拒绝，运行时ACL仍开放。剪贴板专项各25/25、纯库544/550/549（各4ignored）、非test与自有Keychain各3/3、UI33文件371/371、受影响Node78/78、tsc/fmt通过；1558源码矩阵期间保持，frontend/config与UI执行包一致。DS同10输入r5及平台澄清均REVISE，已确认组件行为但不计接受。两个失败父根已守护校验清理，失败/评审原件保留。完整R1/M2、当前候选App IPC/ACL/Exit、正式20cold、授权工作流、11GUI、升级回滚/E3及最终复审仍必需；Docker EIO继续阻塞真实Pulsar联测。单并发/无增量配置保留，无新App RAM降幅、App副本或commit/push；R7/R8豁免、external延期、CC忽略不变。详见剩余执行记录与owned-text-clipboard-r5-current-checkpoint.json。

**2026-10-11 历史开发内存对照：** Cargo jobs=1 / incremental=false、Vitest 默认 maxWorkers=1，Node 文件测试继续串行；全部用例和默认隔离保留。同一31文件359测试，2→1 worker 对照均359/359通过，footprint采样峰值687.09→505.84 MiB，低26.38%，耗时13.15→23.17秒。修改后的默认pnpm test:ui再次359/359通过且用例身份一致。这是单次开发测试采样，不代表连续峰值、系统或App/Pulsar RAM降幅，Cargo尚无RAM降幅测量。未完成文字复制TDD已保存到验收目录，工作树恢复已验证PNG实现；不闭合Phase E，其他必需标准保留。详见剩余记录与resource-memory-r2-final-checkpoint.json。

**2026-10-11 历史PNG生命周期候选：** 创建时固定运行模式，首次有效复制绑定根；同根真实双进程互不覆盖，根/模式变化与其他实例清理名称拒绝；一实例一私有名称，解码/原生写入串行。18/18专项、纯库537/543/542（各4ignored）、非test编译3/3、自有Keychain3/3通过；实际OUT_DIR alias为0/6/6，1556源码在矩阵/检查间一致。r6检查期间前端、tsc与并发2配置字节一致；后续开发内存设置见上方对照记录，完整App/Pulsar RAM仍未验证。独立128MiB APFS卷与系统写限制已验证12项合成操作、卷外canary未变并清理，但尚未接入App/Node launcher，不闭合R1。DS r6仍REVISE，原件与纠正错误判断的裁决保留；不计接受。Docker EIO仍阻塞真实Pulsar联测，完整IPC/Exit、其他writer、独占DB、M2/20cold/11GUI/E3与最终复审仍必需；R7/R8豁免、CC忽略、external延期，无新App副本/commit/push。详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 历史开发内存/PNG候选：** 用户要求先优化内存，Cargo jobs=2 / incremental=false、Vitest 默认 maxWorkers=2，默认 UI 31文件359/359通过；公开进程树 footprint 合计采样峰值约706 MiB，无同负载调整前基线、无 RAM 降幅百分比或打包 App 内存达标结论。PNG 已移除临时图片/osascript，原始字节直接原生传输，owned 使用根身份私有 board，并接入管理状态/Exit。专项14/14、纯库三配置533/539/538（各4ignored）、非test编译3/3、系统Keychain合成项3/3通过；Cargo OUT_DIR 输入实证default 0、native/owned各6个owned alias，项目级 gen JSON可能陈旧。DS同5输入r3 REVISE，同根多进程仍共享board；私有数据清空与release请求不证明服务端对象同步移除，Tauri IPC/Exit及普通GUI消费者尚未验证。完整Rust/Node联测受Docker EIO影响，其他writer、独占产品DB窗口、完整R1/M2/授权App/20cold/11GUI故障/E3与最终复验仍必需。仅归档新增/变化源文件，无新App副本；R7/R8豁免、CC忽略、external延期、无commit/push。详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 历史Lark stdin/cleanup候选：** owned Lark大文档经Rust stdin传输、session/group生命周期及清理失败主进程回收已补齐。Rust专项11/11、前端CLI专项13/13、UI359/359、Node兼容23pass/0fail/2skip、纯库三配置519/525/524（各4ignored）及普通非test库/tsc/fmt通过；不是完整integration/ignored/native。DS同一10源码复审仍REVISE，实际组权限拒绝后的后代退出不保证。产品DB在复验窗口及结束后出现mtime/SHA变化，原因未定；不读取行内容或宣称0变化，整体R1仍开放。受控Pulsar容器再次启动仍Docker EIO，现有Colima重启待先前批准。缓存清理与统一CARGO_INCREMENTAL=0已采用，无新增App副本；完整M2、授权App、20cold、11GUI故障、E3及最终全量继续必需。R7/R8豁免、CC忽略、external延期、无commit/push不变。详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 启动路径历史候选：** gRPC/Lark owned启动路径、真实UTF-8 locale及caffeinate拒绝非法home已补齐。Rust真实子进程8/8、前端真实子进程10/10、UI356/356、Node普通兼容23pass/0fail/2skip及纯库三配置508/514/513通过，每配置4ignored另列。完整Rust联测遇到磁盘ENOSPC及受控Docker底层I/O error，当前完整Node、ignored及native未复验；旧完整App证据为历史。现有Colima重启会影响其他4容器，等待用户确认。DS当前8输入REVISE，整体R1/M2/授权App/20cold/E1–E3仍未闭合；R7/R8豁免和CC忽略不变。详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 子进程历史候选：** 后端真实子进程6/6、前端真实Node/npm5/5、UI351/351、Rust常规562/568/568及豁免后规范Node2272/2278（0fail/6skip）通过；三配置各26项显式ignored和当前编译Broker真实ENOSPC额外1项也通过。新完整App构建及7归属快照/10对照/12退出/14原生UI状态通过；2夹具和12专属Library路径清理。子进程DS仍REVISE；明确豁免门禁/文档/契约45/45；当前三输入DS REVISE，旧两输入ACCEPT作为历史保留。完整R1/M2/授权Pulsar工作流、20cold与E1–E3继续开放；显式ignored/ENOSPC复验独立记录。

**2026-10-11 包路径历史checkpoint：** owned fixture的包与NPM文件隔离已接入实际Rust命令：协议白名单、包名/相对路径检查、逐层目录句柄no-follow、软/硬链接及不安全权限拒绝、随机0600临时文件与renameat替换，clear先检查三协议后删除。正常产品home与NPM文本行为保留。32/32专项（新增22个Mac用例），三配置常规556/562/562、各26显式ignored及当前编译Broker真实ENOSPC额外1项通过；临时Keychain元数据查询44、DB清理和broker baseline恢复均验证。规范Node2275项中2269pass/0fail/6skip（99.74%）。DS同一9源码输入复审ACCEPT仅限该文件IO切片，首份矛盾REVISE/ACCEPT响应保留；旧ThemeWidget JS归属评审仍REVISE。1545源码在测试/评审期间未变，明列protected DB/sidecar0变化。9个Rust源码/测试文件改变，此前完整App构建和7快照/10对照/12退出原生结果转为历史，不能计入当前候选。Node/npm子进程home/cache、其他writer、并发alias审计及实际安装/内部链接语义仍开放；fixture文本输入8MiB上限不改变性能预算。Linux非UTF8根测试未在Mac运行。整体R1、M2、完整App、20cold/8h、E1–E3及全部目标仍开放。 详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 完整App归属历史checkpoint：** 桌面解锁后已完成正常main.tsx/App的未授权原生复验，并补齐实际出现的AppKit ThemeWidget辅助进程分类。两个独立App绑定各自PID/UID/start/executable、完整private services清单和真实公共SDK采样：7/7快照、10/10跨App对照、12/12退出；12份原生UI状态覆盖各自专属名字、未授权Broker恢复回退Client、导航保护、真实hard reload和Command+/。本轮两份fixture与12个exact Library路径已清理；先前scope unknown的三份新fixture及旧r8原件仍保留。3个测量/测试源码文件改变，所有Rust源码、原App binary与99个资源不变，未重建或重跑Rust。81/81专项、新增18项及规范Node2275项中2269pass/0fail/6skip（99.74%）通过。DS同一3输入复审仍REVISE；Codex完成7项精确行为反例核对，但评审未达一致，不计接受。1541源码在回归与新原生验证期间未变；明列protected DB/sidecar0变化。完整M2、完整App授权/凭据CRUD、20cold/8h、E1–E3及全部目标仍开放。 详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 完整App前置隔离历史checkpoint：** 完整App前置目录、配置和Keychain隔离已实现。fixture root缺失/非法不回退真实home；配置Err经IPC拒绝，只有文件不存在返回空对象；三处真实Keyring入口按专属root路径/dev/inode/uid及logical service派生命名空间，正常产品service不变，未修改进程HOME。14/14专项、Rust常规534/540/540、三种配置各26显式ignored及owned真实ENOSPC额外1项全部通过。完整Node2257项中2251通过/6跳过/0失败（99.73%实跑比例）。同一11文件的DeepSeek复审ACCEPT；初次真实REVISE与后续误读/澄清原件保留。新正常main.tsx/App unsigned Release构建exit0，绑定99个dist文件；完整App用例原生UI尚未运行，05:41实际preflight仍锁屏，已请求解锁；准备阶段appsLaunched=0。1540源码在最终构建/矩阵/评审期间未变，明列protected DB/sidecar0变化；完整M2、正式20cold/8h、E1–E3与全部目标仍开放。 详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

**2026-10-11 参考模式历史checkpoint：** 参考测量模式已实现并完成新 unsigned Release 构建及原生复验。Phase E 357/357、受影响四文件155/155、评审反例5/5、浏览器6/6、两类typecheck通过；完整Node exit0，dot格式2257个结果标记，未保留逐项pass/skip统计，不冒用旧2245/2239/6。1538份源码在构建、回归及原生运行期间未变，明列产品DB/sidecar 0变化。新10-helper双App为5/5快照、8/8交叉对照、10/10退出；单App为1 cold/5 UI/17完整快照（startup1/cross-ready1/post-ready15）、5个公开身份退出及fixture清理。ready/final均绑定reference描述，5条UI均无诊断trace。单次搜索98.8ms，idleCPU2.2003%仍超1%；不证明因果改善或正式p95。DeepSeek接受同一12输入的模式代码，初次REVISE原件保留。完整M2、正式cold0/20、长跑0/8及全部目标仍开放。 详见[剩余执行记录](../../broker/reviews/2026-10-10-phase-e-remaining/README.md)。

## Global Constraints

- Phase D 的 native/Windows/external accepted exceptions 不自动成为 Phase E 豁免；Phase E 必须单独记录每个未验证 gate。
- 所有 evidence record 必须有 `phase`, `stage`, `environment`, `claimClass`, `status`, `command`, `result` 和 `limitations`。
- `fixture`、`chromium-stub`、`native-macos`、`windows`、`external-pulsar` 五种 environment 不可互推。
- §15.7 的正式性能达标只接受符合参考机条件的 `native-macos` 记录；fixture/Chromium 只做趋势和回归证据。
- `reference-performance` 的 native 记录必须同时声明 `result.subject: "penguin-tauri-native-app"`、`result.buildProfile: "release"`、`result.referenceMachine: true`、正整数 `sampleCount` 和每一项 §15.7 budget；debug、shell、sampler 自测和单次观察不能通过该 gate。
- native Release 测量允许使用 run-scoped fixture 数据源，但必须显式记录 `result.dataSource` 与 limitation；数据源是 fixture 不等于测量环境是 fixture，也不能把 Chromium 数字升级为 native。
- 故障注入和写入操作只允许 run-scoped、可清理的本机 fixture；禁止连接用户 external Pulsar。
- 任何 release、签名、公证、发布、tag、updater 外发动作都不自动执行，也不读取或请求签名私钥。
- 当前 dirty worktree 属于用户；不执行 reset、checkout、广泛删除或自动提交。
- 每个新生产行为先写会失败的测试，观察预期失败后才实现；文档/纯配置 gate 仍要有机器检查。

## Evidence Contract

```json
{
  "schemaVersion": "phase-e-v1",
  "phase": "E",
  "stage": "E0|E1|E2|E3",
  "environment": "fixture|chromium-stub|native-macos|windows|external-pulsar",
  "claimClass": "contract|trend|reference-performance|fault|security|release",
  "status": "pass|fail|blocked|deferred|not-run",
  "command": "copyable command",
  "result": {},
  "limitations": ["what this record cannot prove"]
}
```

The current Phase E manifest is `docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json`. It is a gate record, not a promise that unavailable environments passed.

Fixture and Chromium stub evidence cannot be promoted to native reference performance or external Pulsar evidence.

## Phase Gates

| Stage | Scope | Entry | Exit |
|---|---|---|---|
| E0 | Measurement, environment, evidence and release-contract freeze | Phase D owner-accepted closure | Metrics dictionary, environment matrix, fault/security/release checklists and report schema are machine-checked; no unresolved metric meaning; no performance pass claim is emitted |
| E1 | Local algorithm/UI trend, native macOS sampling, release-profile build | E0 closed | Fixture/Chromium trend PASS; validated native reference-performance PASS with at least 20 cold starts, all frozen §15.7 budgets and actual WebKit XPC ownership evidence; native release profile/security PASS. Bounded smoke or environment-blocked evidence keeps E1 in-progress; no stub is promoted to reference performance |
| E2 | Fault injection, security regression, long-run and cross-platform | E1 closed | Validated fault/security PASS with expected/actual/cleanup/result, with 8-hour native long-run and Windows runtime explicitly owner-waived on 2026-10-11 (unverified, never runtime PASS); blocked fault cases need an explicit owner-accepted fault-matrix exception. The specific Windows exception is recorded; any other environment requires its own runtime proof or explicit owner acceptance. External Pulsar retains its independent gate |
| E3 | Artifact, upgrade, rollback, compatibility and release gate | E2 closed; target matrix known or explicitly scoped out | Artifact hashes, package contents, version/update/rollback checks, SBOM/security report, known limitations and reviewer sign-off are complete; no unapproved publication |

The E1/E2 exit wording above is aligned with the existing executable gate in `scripts/broker-phase-e-gate.mjs`; it does not introduce new thresholds or grant an environment exception. M1–M3 below sequence the remaining E1 work; they do not replace E0–E3 or close any stage.

## Next execution sequence — 2026-10-09

**Review scope:** R1 CC／DS 均 `REVISE_NEXT_STEP`；R2 均 `ACCEPT_NEXT_STEP`，只接受开始 M1。两轮同轮双方分别收到同一个冻结 packet；定向摘录不等于全仓库审计，评审没有运行代码。具体 API 可用性、实际 XPC 归属、新 build 的性能与 Release 安全记录均待验证。2026-10-09仅接受启动M1；下方2026-10-10调查checkbox不关闭任何阶段。

### M1：两个独立结论

- [x] **M1-A — 原生效果：** 记录候选源码/dirty diff fingerprint，解锁 macOS console、确认参考机与供电条件后重建 unsigned native Release，执行有界 short smoke，保留 debounce50 的实际数值、raw、成功/失败/blocked 原因和 controlled-exit 证据。当前 PPID-only 与 allowShortRun 结果仍是 `blocked`，只能作 smoke/trend，不能产生正式 p95 PASS。本轮11步GUI使用专属unsigned debug app与编译后的真实Tauri IPC，独立记录，只证明列明Broker子树debug行为。 <!-- M1 execution state: 调查与交接完成；用户取消CC必需终审，DS接受；性能与ownership成功条件仍开放 -->
- [x] **M1-B — 归属机制：** 两条普通权限路线调查已形成仍未知结论：公开 SDK 拒绝测试的 coalition/responsibility/WKWebView PID 接口；两个 owned WebView 实际并行加载并核验 app-root 身份/退出，launchctl procinfo 均拒绝普通权限。原始材料在 M1 证据目录；缺少特定接口不证明所有公开路线不可用，没有产生真实 XPC attribution。 <!-- M1 execution state: 调查与交接完成；用户取消CC必需终审，DS接受；性能与ownership成功条件仍开放 -->
- [ ] **M1-B 成功条件：** 原始证据能证明归属关系；并行的独立 owned/run-scoped WebView/app 负对照不被误纳入；进程身份、生命周期和退出可核验。共享、一对多或无法分类的进程明确保留 unknown/blocked。只操作可清理的 owned fixture，不借用用户浏览器或其他 App。
- [x] **M1 汇总：** 分别报告 debounce50 效果与机制可行性。未知或不可用时保留 blocker，不启动正式 20-run；普通权限结论不自动授权提权、entitlement、私有 API、VM 或修改契约。可行性实验的时间盒/重复次数属于工程准备，不新增固定次数的产品门禁。

进程名、PPID、出现时间相关、nonce 自报、hash 一致、schema 合格以及全局 WebKit RSS 相减，都不能代替真实归属关系。短跑和可行性试验可以并行；正式测量不得与取证实现变更混跑。

### M2：实现内容验证并冻结正式候选

- [ ] **取证与 gate 内容核验：** 当前1540源码完成14专项、Rust常规534/540/540、各26ignored+owned真实ENOSPC1、Node2251pass/6skip、同一11输入DSACCEPT及正常App unsigned新构建；完整App原生状态见上方，M2继续开放。shared JS模式/ownership实现未改；以下reference-r1资源原件是11 Rust改动前的历史诊断，不作为当前产品性能证明。当前runner/series已接入完整startup库存及独立ready阶段核验；新reference单App的17/17快照（startup1/cross-ready1/post-ready15）与5/5公开退出已独立重读，新10-helper双App5/5快照、8/8对照、10/10退出通过。原件、nonce/IPC、快照/完整退出和当前文件身份由v2内容核验绑定，pass-header不能替代内容。模式分离12/12，正式builder拒绝diagnostic、缺失/混用descriptor和diagnostic trace，至少20实际cold规则不变。整体357专项、155受影响、Node exit0及6浏览器通过；合成20只证明内容验证，不是实际20cold。完整产品等价性、observer开销、完整freeze consumer与Release/security仍开放，M2不勾选。bytes/SHA仅提供内容自洽，不宣称密码学runner-origin attestation。历史r8 unknown及旧9-helper r14/r11原件保留。
- [ ] **冻结输入：** source/dirty diff、build/config、fixture/reference workload、机器与 macOS 版本、供电/解锁条件、warm/cold 和 action windows、raw 存储、失败/blocked 保留规则、process identity/cleanup。使用既有 `percentile` 线性插值 `(n-1)*rank`；cold-start、UI、process 样本分母分别列出，不能把一个 `sampleCount` 当成全部分母。
- [ ] **当前候选回归与 Release：** 完成受影响的当前源码回归及 native release profile/config/security PASS，记录命令与文件身份；不能沿用 2026-09-21 测试数作为新候选通过证明。独立标识 feature-gated native harness 与 product artifact，给出参考负载代表性、行为一致性与测量开销依据。

### M3：正式 native batch 与 E1 出口

- [ ] 只有 M2 闭合且 XPC artifact 内容可验证后，才运行既有 **至少 20 次 cold start** 的正式 native batch。保存所有成功/失败/blocked run、各类分母、source-bound raw、nonce-bound IPC 和 controlled-exit；按冻结算法计算全部 §15.7 budgets，不丢弃失败以凑出 20 个绿色样本。
- [ ] 同一冻结候选必须同时获得有效 **native reference-performance PASS** 与 **native release profile/security PASS**，连同 fixture/Chromium trend 满足既有 gate 后才能关闭 E1。M1 smoke、结构合格的归属 JSON 或性能报告单独通过，都不关闭 E1。

锁屏/休眠/环境失效留下的 blocked/失败记录保留。恢复环境并重新冻结输入后，可以启动明确标识的新批次；不采纳“换时段不得复验”为新增规则，不允许删除旧失败或挑绿样本。详见[Codex 裁决](../../broker/reviews/2026-10-09-phase-e-next-steps/README.md#codex-裁决)。

### E2/E3 准备和正式入口

- [ ] 继续完成 disk-full/WebView 与其余 GUI fault/security 方法和实际验证；准备成果不等于 E2 PASS，正式入口仍是 E1 closed。
- [x] 2026-10-11用户明确接受8小时稳定性和Windows验证的Phase E专属豁免；两者记为OWNER-WAIVED / UNVERIFIED，移出必需验收，原始要求与0实测记录保留。其他故障例外仍须单独接受，不能由本机9/11通过推定。
- [ ] E2 closed 后按既有 E3 计划补 compatibility、upgrade、rollback、artifact/SBOM、signing/notarization 与最终双审。External Pulsar 仍等待 SRE whitelist 和批准矩阵；签名、公证与外发动作仍受 Global Constraints 限制。

## Task 1: Freeze E0 contracts, budgets and evidence manifest

**Files:**
- Create: `scripts/broker-phase-e-contract.mjs`
- Test: `tests/broker-phase-e-contract.test.mjs`
- Create: `docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json`
- Modify: `docs/pulsar-panel-progress.md`

**Interfaces:**
- `PHASE_E_EVIDENCE_LAYERS`: immutable list of the five environment labels.
- `PHASE_E_BUDGETS`: immutable §15.7 metric definitions with unit, metric, threshold, direction, statistic and required environment.
- `percentile(samples, percentile)` and `summarizeSamples(samples)`: deterministic numeric summaries with sorted-copy semantics.
- `validateEvidenceRecord(record)`: returns a normalized record or throws a field-specific error.
- `evaluateBudget(record, budget)`: returns `pass`, `fail`, `blocked` or `not-run`; it accepts the runner's nested `result.benchmark.summary` shape, and missing/incorrect environment can never pass.
- The long-task budget uses a conservative `max` statistic; a native run with no long-task entries must record `max: 0`, never omit the metric.
- `assertNoEvidencePromotion(records)`: rejects a report that claims reference performance from fixture or Chromium stub evidence.

- [x] Write failing tests for invalid environment labels, missing limitations, percentile edge cases, empty samples, fixture-to-reference promotion, and a valid E0 record.
- [x] Run `node --test tests/broker-phase-e-contract.test.mjs` and verify failures are caused by missing contract functions.
- [x] Implement the smallest pure contract module with no filesystem, network, Docker or process side effects.
- [x] Run the focused test again, then run `node --test tests/broker-phase-e-contract.test.mjs tests/broker-phase-e-docs.test.mjs` after the docs test is added.
- [x] Close the manifest at E0 `pass`, with E1–E3 `not-run`, native/Windows/external limitations explicit, and the current base commit/worktree snapshot.
- [x] Add documentation assertions in `tests/broker-phase-e-docs.test.mjs` for Phase E status, all five layers, §15.7 thresholds, E0–E3 gates, Phase D exception isolation and external deferral.

## Task 2: Build the reproducible local performance runner

**Files:**
- Create: `scripts/broker-phase-e-benchmark.mjs`
- Test: `tests/broker-phase-e-benchmark.test.mjs`
- Modify: `tests/broker-performance.test.mjs`
- Modify: `package.json`

**Interfaces:**
- `createTopicWorkload({ logicalTopics, partitionCount })`
- `runAlgorithmBenchmark({ iterations, warmup, logicalTopics, partitionCount, clock })`
- `buildBenchmarkReport(options)` returning evidence records with `environment: "fixture"` and `claimClass: "trend"`.
- CLI: `pnpm broker:phase-e:benchmark -- --output <path> --iterations <n> --warmup <n>`.

- [x] Write failing tests for 1,000 logical topics at partition counts 4/32/256, deterministic topic generation, warmup exclusion, sorted percentile summaries, and explicit `fixture` limitations.
- [x] Run the focused benchmark tests and observe the expected missing-export failures.
- [x] Implement workload generation using the existing `foldTopics`/`paginate` production functions; do not duplicate their algorithms in the runner.
- [x] Implement deterministic warmup plus measured iterations and p50/p95/p99/max summaries; reject non-finite or negative measurements.
- [x] Extend the existing 10k algorithm test to assert it remains algorithm-only and cannot be read as a §15.7 reference result.
- [x] Run the focused benchmark tests and `pnpm broker:phase-e:benchmark -- --output test-results/broker-phase-e/algorithm.json`.
- [x] Validate the emitted JSON through `validateEvidenceRecord` and record the result in the manifest without changing any native/external status.

## Task 3: Add browser trend and native process measurement harnesses

**Files:**
- Create: `tests/e2e/broker-phase-e-performance.spec.ts`
- Create: `scripts/broker-phase-e-process-sample.mjs`
- Test: `tests/broker-phase-e-process-sample.test.mjs`
- Modify: `package.json`

**Interfaces:**
- `sampleProcessTree(rootPid, { platform, readProcess, now })`: returns RSS/CPU/process-count samples without killing processes.
- `summarizeProcessSamples(samples)`: returns max/mean/percentile memory and CPU plus process-tree leaks.
- `assertControlledExit(before, after, graceMs)`: fails if owned descendants remain after the grace period.
- Playwright report records must use `environment: "chromium-stub"` and `claimClass: "trend"`.

- [x] Write failing process-sampler tests with fake `/proc`/`ps` readers for child-process aggregation, malformed rows, CPU deltas, and owned-process exit.
- [x] Run the focused process tests and verify the expected missing-export failures.
- [x] Implement platform readers for macOS `ps` and Linux `/proc` as explicit readers; return `blocked` for unsupported Windows execution rather than guessing.
- [x] Add a Playwright test that measures Connections→Topics, cached Topic detail revisit and Developer tab navigation using the existing harness; attach raw samples and clearly label Chromium IPC stub limitations.
- [x] Add `pnpm broker:phase-e:sample -- <pid>` as a read-only sampler; it must never terminate an arbitrary PID and must require an explicit owned process-tree marker for exit checks.
- [x] Run focused process tests, `pnpm typecheck:e2e`, and the Phase E browser test; do not compare stub numbers directly with §15.7.

## Task 3b: Add a native Release reference-measurement harness

**Status:** `IN PROGRESS`; startup inventory/phase admission now integrated into the CLI runner and independent series (2/2), with actual pair r14 (five snapshots/eight controls/ten exits) and producer r11 (one startup plus fifteen post-ready snapshots/five exits). Phase E345/345; Node2239/2245,zero failures/six skips. DeepSeek ACCEPT is integration-code-only. Search100.6ms and idleCPU2.48% exceed unchanged budgets. Full M2/formal20/full App/8h/Windows/release remain open.

当前回归：Phase E 345/345；Node 2245 total / 2239 pass / 0 fail / 6 skip；受影响四文件联合164/164（与全量重叠）。1535份源码原件已重读，源码/dirty diff/native artifact在回归和原生运行前后相同，明列产品DB/sidecar 0变化。启动期完整inventory/阶段核验已接入实际runner和独立series（2/2），原生r11实际保留1个startup及15个post-ready样本，16/16内容核验、5/5退出与fixture清理通过；双App r14为5/5快照、8/8对照、10/10退出。DeepSeek接受同一10输入冻结候选的接入代码；初次REVISE和全部失败原件保留。完整M2仍开放，正式cold0/20、长跑0/8、全部目标active。

当前原生复验（04:36–04:37）：双App r14和单App r11绑定同一冻结9-helper候选。r14两份fixture/report及12个精确Library路径清理；r11从ready之前开始采集，1个完整startup和15个post-ready均独立重读，0 blocked，5个完整历史身份公开退出且fixture清理。首次CPU及WebContent成员出生保持null基线；idle RSS8、active RSS7、idle CPU7，1个未分类startup与1个跨phase CPU区间排除均显式保留。单次诊断p95：cold467ms、切页30ms、搜索100.6ms、idle RSS243.02MiB、active RSS280.52MiB、idle CPU2.48%；动作窗口max帧间隔18ms。搜索和CPU仍超预算；单次值不证明因果改善或正式p95，原record仍blocked（不足20个serial cold）。不覆盖历史r8 unknown或清理其fixture。

启动期接入已完成：实际CLI默认使用完整inventory collector，每条原始命令绑定runner生成的nonce；以独立ready原件与Node hrtime/配对wall区间推导startup、cross-ready、post-ready。跨ready或post-ready缺WebContent仍拒绝。首次/成员变化CPU保留null，跨ready非零CPU保留但排除；startup/cross-ready RSS不进入性能分母。所有partial/failed样本及引用保留，失败附件另列bound-bytes-only或unverified，均不授权inventory/phase/M2；失败后CPU基线重置。IPC先归档，shutdown后重读live字节；变化拒绝清理。macOS临时root经私有owner/mode/nonsymlink与inode/dev检查后使用canonical路径。serial内容核验独立重做全部phase、ready、命令、summary、parallel及历史退出；内容一致性不是密码学runner-origin证明。

当前接入专项审查：DeepSeek首轮REVISE原件保留。Codex用4/4反例核对私有phase证明、全blocked指标拒绝、越界引用拒绝和worker原件变更；随后为失败附件增加不授权的字节绑定状态，先RED后GREEN。复审ACCEPT仅覆盖同一冻结10输入接入代码，未独立操作桌面、未运行Codex测试，也不是M2或Phase E最终review通过。CC继续忽略。

**Purpose:** Run the same fixed, local fixture workload inside the actual macOS Tauri Release WebView and collect UI timing plus the owned native process tree. The workload may be synthetic and must not connect to external Pulsar, but the measured application must be a Release build on the declared reference machine.

**Required result metadata:** `subject: "penguin-tauri-native-app"`, `buildProfile: "release"`, `referenceMachine: true`, `dataSource: "fixture"|"isolated-local"`, machine/build identity, bundle executable/Info.plist SHA-256 identities, `launchMode: "launchservices-app"`, `readyTimestampSource: "runner-observed"`, `longTaskApi`, `processOwnershipScope: "tauri-app-plus-webkit-xpc"`, a source-bound `phase-e-native-process-ownership-v2` content-verified XPC/resource/parallel lifecycle artifact, owned process-tree samples, `nativeReportChannel: "tauri-ipc-file"`, sample count, and all §15.7 summaries. Exactly one main-thread evidence mode is required per comparable run: either `longTaskApi: "available"` or, when WKWebView does not implement `PerformanceObserver` `longtask`, `longTaskApi: "unavailable"` plus `mainThreadStallApi: "request-animation-frame-gap"`, non-empty raw `uiRuns[].frameGapsMs`, and non-empty action-scoped `pageSwitchFrameGapsMs`/`topicSearchFrameGapsMs` for every UI run. The fallback samples only the measured page-switch and single-search-to-next-paint action windows, uses the frozen 50 ms gate as a conservative user-visible stall proxy, and must state that compositor/scheduling jitter can be included; it is not a claim that the longtask API exists, not equivalent to longtask duration, and never a zero-duration fallback. A missing UI readiness marker, Release profile, report provenance, LaunchServices bundle identity, one consistent main-thread measurement mode, action-scoped fallback samples, WebKit ownership proof/artifact, or reference-machine declaration remains `blocked`.

- [x] Write failing contract/gate tests for missing `buildProfile`, `referenceMachine`, native UI readiness, and incomplete §15.7 summaries.
- [x] Close the discovered Topics product-conformance gap needed by this measurement: full-path/short-name search, bounded debounce, `/` focus and Esc clear; backend `PageQuery.search` was already available, so no new network protocol was added.
- [x] Add a run-scoped native fixture route/harness that uses the real Tauri WebView but no external Pulsar or user resources; the smoke runner remains blocked until the WebView emits its readiness report.
- [x] Build the unsigned macOS `.app` Release artifact without signing, notarizing, publishing, uploading, tagging, or reading signing secrets; `scripts/broker-phase-e-native-build.mjs` runs the native Vite build and `tauri build --no-sign --bundles app --features phase-e-native-harness,tauri/custom-protocol`, then verifies `src-tauri/target/phase-e-native/release/bundle/macos/Penguin Phase E Native.app`, its executable and `Info.plist`. This run-scoped harness bundle is separate from the product `src-tauri/target/release/bundle/macos/Penguin.app`.
- [x] Add a WebKit-compatible `requestAnimationFrame` frame-gap probe that records raw gaps inside the real Tauri WebView and keeps `PerformanceObserver` as a secondary cross-check when available; unsupported `longtask` remains explicitly unavailable and never becomes zero. The harness now measures page-switch-to-paint and one-way search-to-paint windows without diagnostic IPC inside the timed section, records per-iteration longtask/frame-gap deltas, and resets search outside the timed section. The gate derives `mainThreadStallMs` from those raw action-window gaps and applies the frozen 50 ms proxy threshold with the compositor/scheduling limitation explicit.
- [ ] Measure cold start, cached page switch, cached Topic search (now executable through the real Topics search input), `PerformanceObserver` long tasks when available or the explicit frame-gap fallback, idle/active RSS and CPU; record reference-machine conditions and raw samples. The latest `.app` smoke must still be rerun after this instrumentation, and no reference pass is claimed until the 20-run record also has real WebKit ownership evidence.
- [x] Keep the native process sampler read-only, use runner-observed CPU-time deltas and app PID evidence, and fail closed when the sampler only proves PPID descendants; do not treat a debug `pnpm tauri dev` sample or unowned WebKit XPC rows as reference evidence.
- [x] Bind native raw runs to a source-bound bytes/SHA-256 identity, require nonce-bound Tauri IPC `ready`/`final` messages plus passing controlled-exit evidence, validate ordered timestamps and root ownership, and recompute UI/process summaries and §15.7 budgets in the gate. The hand-authored `--input` transformer is disabled as a reference-evidence producer; missing or mismatched raw runs remain blocked. This is a self-consistency/integrity boundary, not a cryptographic runner-origin attestation.
- [ ] Run the native measurement repeatedly enough for the frozen statistics, then write a `reference-performance` record only from actual results; otherwise retain `blocked` with the exact reason. HTTP-only or hand-authored JSON reports are not eligible for the reference record.
- [ ] Complete M1-A/M1-B, M2 attribution-content validation and candidate freeze, then M3 formal measurement in the [next execution sequence](#next-execution-sequence--2026-10-09); the pending items above are not completed by a next-step review.

Historical pre-fallback observations (superseded by the later 2026-09-21 measurement corrections): the earlier direct-binary smoke (`--runs 1 --allow-short-run --timeout-ms 30000`) was `blocked`, with page-load/bootstrap diagnostics and `visibilityState=hidden, online=true`. An early unsigned LaunchServices `.app` smoke passed GUI preflight, received PID `77958`, then stopped on `PerformanceObserver longtask is unsupported in this WebView`, without ready/final or controlled-exit. Later smoke did reach final and controlled exit through the explicit action-window rAF fallback; the latest stored measurements and debounce50 console-lock blocker are recorded below. None provides a 20-run reference pass or actual WebKit XPC ownership.

历史快照（已被 authoritative hardening snapshot supersede）：2026-09-21 provenance follow-up: native reference construction now requires the actual Release binary hash, owned process evidence with a passing controlled-exit check for every run, and a Tauri IPC JSONL file containing both `ready` and `final`; the HTTP collector is diagnostic-only and bounded at 512 KiB. The stale/early-exit race and HTTP-first fallback were covered by tests and fixed. These changes improve evidence integrity but do not close the native WebView, Windows, long-run, CSP, signing, rollback, SBOM or external Pulsar gates.

历史快照（已被 authoritative hardening snapshot supersede）：2026-09-21 native activation/measurement retry: the feature-gated Tauri setup and activation command ran without an activation-error report, but the real WebView remained `visibilityState=hidden, online=true`; no native reference result, 20-run result, or §15.7 budget pass was claimed.

历史快照（已被 authoritative hardening snapshot supersede）：2026-09-21 full gate rerun after the format fix and v14 rebuild: Phase E focused tests **70 passed / 0 failed**，该次 gate 仍因 manifest blockers 返回 `blocked`；该数字不代表当前 focused 计数。

## Task 4: Freeze and verify release/security configuration

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/tauri.conf.json`
- Create: `scripts/broker-phase-e-release-gate.mjs`
- Test: `tests/broker-phase-e-release.test.mjs`
- Modify: `package.json`

**Interfaces:**
- `parseCsp(csp)` and `evaluateCspPolicy(csp, { mode })` distinguish required app network access from unsafe script/frame/image sources.
- `buildArtifactManifest({ artifacts, version, target, sourceIdentity })` returns SHA-256 hashes, byte sizes and source/build metadata.
- `validateReleaseConfiguration({ tauriConfig, cargoManifest, packageJson })` rejects placeholder versions, missing explicit targets, unsigned updater metadata, and inconsistent app versions.
- CLI: `pnpm broker:phase-e:release -- --check` is read-only; artifact hashing accepts only explicit files.

- [x] Write failing tests for CSP directive parsing, updater HTTPS endpoint, app/Cargo/package version parity, explicit macOS bundle targets, release profile presence, artifact hash determinism and missing-artifact failures.
- [x] Run the focused release tests and verify they fail for the currently missing release profile/manifest gate where applicable.
- [x] Add a conservative `[profile.release]` with reproducible optimization settings documented in the plan; preserve normal unwind/symbol behavior and do not alter debug profile behavior.
- [x] Make the release gate classify current broad CSP allowances and missing signing/rollback evidence as explicit `blocked`/`not-run` findings instead of silently passing them; only tighten CSP after source usage and Tauri dev/release behavior are verified.
- [x] Implement explicit artifact hashing and version/config consistency checks without publishing, signing or reading secrets.
- [x] Run focused release tests, `pnpm broker:phase-e:release -- --check`, `pnpm typecheck`, and `cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --no-deps`.

## Task 5: Add deterministic fault and security regression gates

**Files:**
- Create: `scripts/broker-phase-e-fault-gate.mjs`
- Test: `tests/broker-phase-e-fault-gate.test.mjs`
- Modify: `tests/security-performance.test.mjs`
- Modify: `package.json`

**Interfaces:**
- `PHASE_E_FAULT_CASES`:断网、DNS/TLS failure、timeout、HTTP 401/403、response loss、broker restart、process crash、disk-full simulation、WebView/native unavailability。
- `runFaultCase(caseDefinition, adapters)`: returns expected classification, observed classification, cleanup result and evidence layer; default adapter is dry-run.
- `validateFaultReport(report)`: requires cleanup, no shared-resource mutation, and explicit not-run/blocked status.
- CLI: `pnpm broker:phase-e:faults -- --mode dry-run|fixture`.

- [x] Write failing tests for case completeness, dry-run safety, cleanup-required failures, unexpected retry/resend classification, and fixture ownership.
- [x] Run the focused fault tests and verify the expected missing-contract failures.
- [x] Implement a dry-run matrix first; require `BROKER_PHASE_E_ALLOW_FIXTURE=1` plus a unique run prefix for Docker/fixture execution.
- [x] Reuse existing broker gate lock and fixture cleanup helpers; never operate on baseline topics or user external resources.
- [x] Add security regression assertions for secret redaction, no implicit Consumer/Reader/Subscription operations, bounded HTTP bodies, CSP findings and updater metadata.
- [x] Run the explicit run-scoped loopback/owned-child fixture adapter; 9/11 classifications pass, while macOS disk-full and native WebView cases remain `blocked`, never promoted to pass. A real Pulsar broker fault run remains a separate environment gate.

## Task 6: Assemble E2/E3 reports and full local gate

**Files:**
- Modify: `scripts/broker-phase-e-gate.mjs`
- Test: `tests/broker-phase-e-gate.test.mjs`
- Modify: `docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json`
- Modify: `docs/pulsar-panel-progress.md`

**Interfaces:**
- `evaluatePhaseEManifest(manifest)`: returns per-stage status and blockers; validates the native app subject, every §15.7 budget, long-run duration/sample/leak fields and cannot mark E3 complete when required evidence is missing.
- CLI: `pnpm broker:phase-e:gate` runs the declared read-only full-matrix checks in order by default. The release and fault CLIs intentionally return `blocked`/`not-run` until their external or destructive prerequisites exist; their results remain in the manifest rather than being treated as green subprocess checks.

- [x] Write failing gate tests for missing stage evidence, fixture promotion, unresolved P0, absent reviewer verdicts, native budget/long-run shape, reviewer reservations and a valid local-only manifest with explicit blocked external gates.
- [x] Implement the gate as a pure manifest evaluator plus a subprocess orchestrator; retain stdout/stderr and exit code for every command, and propagate any non-zero check into the final blocked status.
- [x] Run the gate against the intentionally incomplete manifest and verify it fails for the expected missing E1–E3 evidence and incomplete reference evidence.
- [x] Add local evidence from each completed task with exact commands, counts, artifact paths and limitations.
- [x] Require native reference records to identify the Penguin app, Release profile and reference-machine conditions before evaluating any §15.7 budget.
- [x] Run the complete local matrix: `pnpm test`, `pnpm test:ui`, `pnpm test:e2e`, `pnpm typecheck`, `pnpm typecheck:e2e`, `pnpm build`, `pnpm broker:gate`, all Phase E focused tests, `cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast`, `cargo fmt --check`, `git diff --check`, and JSON validation.
- [ ] Ask Claude Code and DeepSeek for independent Phase E final review. Earlier native-specific reviews raised longtask capability, runner clock provenance, LaunchServices and WebKit XPC ownership; later runner corrections and scoped rAF acceptance address parts of that history but do not create actual XPC ownership or a formal reference pass. Reviewer closure remains open until both reviewers assess the exact final candidate and the environment/release evidence is resolved.
- [ ] Keep the 2026-10-09 R2 `ACCEPT_NEXT_STEP` separate from final review: it accepts only starting M1 on the frozen discussion packet, not this updated document tree, implementation, environment evidence or release. The rAF fallback's earlier scoped acceptance also does not close final review; final candidates still require both reviewers and all applicable gates.
- [x] Keep Phase E `CONDITIONAL GO` or `PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS` until evidence, reviewer results and explicit owner decisions support the exact status; never claim full release readiness from local fixtures.

2026-09-21 E2/E3 follow-up: the fault CLI now has an explicit opt-in local adapter that uses only loopback servers, owned child processes and temporary resources; it never connects to external Pulsar or baseline topics. The current fixture run observed 9 passing classifications and left `disk-full` (`/dev/full` unavailable on macOS) plus `webview-unavailable` blocked. The new E3 evidence assembler records explicit artifact, compatibility, upgrade, rollback, dependency-inventory and signing states; Cargo metadata reports 683 packages and 683 resolve nodes, but missing Release artifacts, updater rollback, signing/notarization and unavailable target environments remain blockers. E3 is therefore `in-progress`, not silently `not-run`, while E2 is open.

Follow-up hardening after independent review: fixture cleanup now carries `ownedResourcesReleased` and worker close/child-exit evidence; filesystem paths use `fileURLToPath`; auth/timeout/response-loss classifications have direct tests; and the E3 gate rejects status-only placeholder release records in favor of verified artifact/matrix/version/rollback/SBOM/signing shapes. These changes improve evidence integrity but do not promote the local fixture to Pulsar/native/production evidence.

2026-09-21 gate follow-up: structured E3 release records with `status: "blocked"` are now evaluated for their nested artifact/compatibility/upgrade/rollback/SBOM/signing evidence instead of being treated as entirely missing. The current macOS artifact manifest and dependency-input hash entries are therefore retained as local evidence, while the gate remains blocked on the exact unresolved release and environment findings.

2026-09-21 second reviewer-hardening round: evidence identity checks now resolve real paths before hashing, boundary checks and role-collision keys cannot be bypassed with symlinks or lexical aliases, and E1 configuration no longer imports E3 signing/rollback findings. E3 compatibility, fault, security, long-run and notarization records must be backed by source-bound JSON with matching schema/content/run ID; signing plus notarization, when both are declared, must cover the same release artifact. SBOM pass now requires `phase-e-sbom-v1`, release version/target/source identity parity and exactly the frozen `package.json`, `pnpm-lock.yaml`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` input identities. These are integrity hardening only; they do not create native WebView, Windows, signing, updater, rollback or SRE-whitelisted Pulsar evidence.

2026-09-21 post-review integrity follow-up: the latest Claude read-only audit found that the harness marker check still read only the first artifact, Windows/external-Pulsar `status: "pass"` records were not content-bound, reviewer `ACCEPT`/`PASS` values were manifest strings, and native performance evidence was not source-root bound. The gate now scans every declared artifact, requires source-bound `phase-e-windows-v1` / `phase-e-external-pulsar-v1` runtime observations for those pass claims, requires source-bound `phase-e-review-v1` evidence with reviewer identity and no P0/P1 for accepted reviewer verdicts, and reads native performance evidence through the source-bound realpath verifier. The CLI always runs the declared checks when invoked. Regression coverage remains **88/88**; these fixes reduce false-pass risk but do not attest that a reviewer, Windows runtime or external Pulsar actually ran.

The follow-up also binds the frozen-input SBOM branch to the declared release artifact identity, not only to package/lock-file hashes and version metadata. The generated local release evidence now carries that artifact identity, and the gate has a regression for an SBOM that omits it. Cargo metadata remains a self-reported local command result rather than a signed organization attestation; it is explicitly kept separate from release signing/notarization.

The narrow post-fix Claude review returned `ACCEPT` with no P0/P1 for these gate changes. Its scope was limited to the integrity logic and regression assertions; it is not an overall Phase E release sign-off. DeepSeek had no post-fix response because the official API connection timed out, so the reviewer gate remains open.

Historical 2026-09-21 authoritative hardening snapshot (superseded by the later measurement follow-ups below): the previous full local matrix passed and the native-focused regression suite had grown to **94/94** after the longtask, GUI session, LaunchServices, CPU-time and controlled-exit hardening. The full gate's 12 declared subprocess checks previously all exited 0; the overall gate correctly returned `blocked` from the manifest's E1/E2/E3 environment/release findings. Release CSP now rejects unknown directives; E3 file evidence is stat/read/hash/realpath verified; artifact marker scanning covers every artifact; Windows/external pass claims and reviewer verdicts require source-bound evidence; fault pass records are cross-checked against the frozen case catalog, run ID and evidence layer; SBOM is schema- and frozen-input-bound; long-run and notarization records have matching file-backed proofs. The `.app` smoke in that round was blocked by unsupported `PerformanceObserver longtask`; later smoke uses the explicit rAF fallback. CC and DeepSeek both provided scoped native reservations; neither closed Phase E reviewer or release gates. This does not close 20-run reference performance, WebKit XPC ownership, 8-hour long-run, Windows, signing/updater/rollback or SRE-whitelisted external Pulsar evidence.

2026-09-21 native raw-evidence follow-up: an additional CC audit found that the standalone `scripts/broker-phase-e-native.mjs --input` path could construct a pass-shaped record without binding the runner's raw observations, and the gate compared only derived JSON fields. The fix now source-binds `rawSamplesPath`, validates each unique nonce-bound LaunchServices/IPC run, requires `ready`/`final`/longtask/controlled-exit evidence, recomputes UI/process budgets from raw runs, compares nested values canonically, and disables the hand-authored CLI path as a reference producer. The independent DeepSeek review confirms the gate remains fail-closed but still cannot close native acceptance: the current WebView lacks `PerformanceObserver longtask`, and the PPID sampler cannot prove WebKit XPC ownership. The native-focused regression suite reached **95/95** in this round; this is integrity hardening, not native performance acceptance.

2026-09-21 native runner measurement follow-up: the LaunchServices cold-start anchor now uses the runner-observed `native-process-started` timestamp rather than `/usr/bin/open` dispatch time; raw evidence must bind that timestamp to the sampled app PID and root process sample. Controlled-exit evidence now performs a bounded retry for transient process-table/owned-PID observations, preserves `killEscalated`, and the runner uses the same 2-second post-ready idle window as the harness. The native-focused regression suite is now **96/96**. These changes address runner measurement hygiene only; they do not create longtask capability or WebKit XPC ownership proof.

2026-09-21 full gate rerun after the native runner hardening: the focused suite was **96/96**, security evidence **21/21**, UI **346/346**, Chromium E2E **6/6**, typecheck, production build, fmt and diff checks passed. The first rerun was blocked by a stale local `broker-pulsar-local` BookKeeper process; after restarting that no-volume fixture, health returned HTTP 200 and **all 12/12 declared subprocess checks exited 0**, including `node-full`, `broker-gate` and Rust integration. The overall gate remains blocked only by the independent E1/E2/E3 native, Windows, release, reviewer and external-Pulsar evidence requirements.

2026-09-21 native measurement review follow-up: the actual LaunchServices smoke reached the final rAF fallback report (`longTaskApi: "unavailable"`, `mainThreadStallApi: "request-animation-frame-gap"`, five UI runs with raw gaps, controlled exit pass) but was blocked by PPID-only ownership. Its measured `cachedTopicSearchMs` was **186–254ms**, which was above the frozen 100ms budget because the old timed section combined search and clear/restore actions. Claude Code and DeepSeek independently returned `ACCEPT WITH CONDITIONS` for the fallback design and identified the same measurement risks: page-switch timing needed a paint boundary, action-window frame gaps and longtasks needed per-iteration slicing, longtask/fallback modes needed to be mutually consistent, and blocked runs needed raw evidence persistence. The harness and runner have now been patched for those semantics; a fresh Release rebuild/smoke is still required. Neither reviewer closes E1 XPC ownership, E2 environment, E3 release, or final reviewer gates.

2026-09-21 native measurement correction: after the action-window fix, the unlocked smoke measured cached page switch at **28–30ms**, cached Topic search at **101–107ms**, and max rAF gap at **18ms** across five UI samples. The remaining search overage is attributable to the frozen 75ms debounce plus render boundary, so the product debounce was changed to **50ms** with a red-to-green wiring test (49ms no request / 50ms request); the required real WebView rerun was then blocked by macOS console lock. The recorded smoke remains blocked and is not promoted to a reference pass; an active unlocked console is required to verify the debounce50 result before any 20-run attempt.

2026-09-21 post-fix reviewer synthesis: Claude Code confirms the direct hand-authored `--input` path is disabled and raw budget recomputation/timestamp/sample checks are present, but says source-bound JSON is still self-consistency rather than cryptographic runner-origin attestation. DeepSeek independently reports the same residual origin gap and the P0-level mismatch that the current runner can only prove PPID descendants while the acceptance contract requires a separate WebKit XPC attribution artifact. Both reviewers agree native final acceptance is not defensible; current reviewer state remains `RESERVATIONS`.

## Verification and handoff

Before claiming Phase E complete, reconcile every §15.7/§19/§20 requirement against the evidence manifest. A missing native/Windows/external environment is a visible gate with a command and reason, not an inferred pass. Do not publish, tag, sign, upload, or merge release artifacts without a separate explicit user instruction.

<!-- M1_SCOPE_R9_START -->

M1-A：**blocked**。native r9 的 short smoke r6 实际1 cold/5 UI；切换28–31ms、搜索86–98ms；输入、50ms timer、实际50–51ms回调、filtered query、DOM转储和双rAF使用同一WebView时钟。只有instrumented fixture原始观测，不证明物理显示、OS键盘、受控改善、产品负载、正式p95或稳定余量。23个进程样本为20 PPID-only pass/3 root-gone blocked，app-root退出已记录，XPC退出未证明。最新明列protected set与.penguin元数据未变，但旧r3/r4 SQLite写入者未知，globalDataIsolationPass=false；不作整个home隔离通过声明。

M1-B：**still-unknown**。只测试了记录中的两条普通权限路线，未穷尽所有公开路线；特定SDK接口缺失与launchctl权限拒绝不能证明所有机制不可用。OwnedA/B仅证明app-root并行加载/身份/退出，XPC原始关系unknown、实际负对照not-run、生命周期/退出unproven。没有机制成功或ownership PASS；未知结论是调查输出，仍阻塞M2/M3。

测试：新候选四组完整执行绑定同一1515文件/dirty diff，前后未变。12/12声明check exit0，整体gate exit2/blocked。默认常规520passed/26ignored，native常规526passed/26ignored；默认和native各26个ignored全部显式实跑通过，包括各自真实临时Keychain迁移/save/read/delete与owned SQLite。UI346/30files，Chromium E2E7；focused101/101，security21/21；Node full只有exit0，没有精确计数。不合并成全环境通过。

GUI：本轮gui-r5的11/11只覆盖owned unsigned debug Broker子树及列明行为；真实Rust IPC/Pulsar、Consumer A正向与B空列表已观察，截图/AX/公开PID/UID/start/executable/正常Quit退出绑定保留。hidden/true时自动刷新暂停，使用手动Refresh；partitioned stats/部分policy/schema/backlog-age unknown保留，缓存年龄警告不是freshness PASS。完整App认证/权限/providers/快捷键/模块恢复/凭据CRUD、Release reference与external未执行；两位文本reviewer不声称独立看过截图像素。

历史失败：r4原生readiness timeout原件保留，sampleCount60只有1个lastSample，59个旧样本缺失且无法重构；后续成功不证明timeout已修复。runner现保留失败完整series，动态回归RED→GREEN；新r5/r6全部样本保留。矩阵r7实际10/12通过，security与Node因测试seed调用app-value写API失败，原始日志保留；只改cfg(test)专属SQL预置，原安全断言未降低，RED→GREEN和新完整矩阵已验证。初始丢失原件和此前global DB误用仍列历史，不作为通过证据。

构建与清理：产品r4/native r9 unsigned Release均exit0，构建前后1515文件/dirty diff一致，精确artifact归档；没有密码学build-origin证明，生成Tauri inline config argv未单独原样保存。GUI r5与当前源码只有Keychain cfg(test)模块seed差异，模块外生产字节一致；不是声称旧GUI全文件hash等同新源码。11个owned identifier的66个exact Library路径当前均不存在；LaunchServices注册未清点/注销，unknown，路径清理不证明XPC退出。既有容器只恢复明列public/default ordinary/partitioned Topic、secure public namespace与open-only状态，不证明全部tenant/持久数据或容器独占。

专项评审与入口：**M1调查与交接已完成（final-r12）。** 用户明确指示`ignore cc`，本次M1取消CC必需终审；DS真实接受1/1个当前必需reviewer。CC历史结果仍为session-limit/no verdict，不计接受。完整测试与原始证据要求保留；M1-A blocked/M1-B still-unknown，E1–E3及Phase E未通过，M2/M3/正式20-run未启动。 E0 CLOSED / E1–E3 IN PROGRESS / CONDITIONAL GO及Phase E全局reviewer RESERVATIONS、旧13条证据记录不变；本次指示只修改M1的reviewer完成条件，不修改Phase E发布门禁。

M2所需输入：先关闭global DB/home写入者与隔离blocker，再取得真实XPC关系/owned并行负对照/身份/生命周期/退出，再做artifact内容验证、产品负载代表性、测量开销、专属fixture及正式完整冻结候选。M2输入是交接规划，不是本Goal执行授权。

<!-- M1_SCOPE_R9_END -->


### r10 文档补强与双审范围

r9双方真实ACCEPT_M1_INVESTIGATION仅覆盖旧冻结包；r10加入以下交接补充，接受计数重新按本包0/2起算，不能沿用旧票。

M2增加输入：调查r4 public-tenant readiness超时原因及能否复现，正式20-run前处理偶发readiness风险。r4实际命令outer timeout60000ms，运行19.229s内由WebView public-tenant步骤报错；当前该步骤内等待上限10000ms，不能把60个报告样本误解成外部60s deadline。原因未知，后续成功不证明修复。

失败series回归是注入bare Node child的动态验证，加共享catch路径源码审查；不等于真实失败LaunchServices WebView复现。真实r5/r6完整样本另行保留。常规Rust测试未设置owned-root时的product DB fallback是待排查writer路线，不是实际归因或排除。既有安全正则只检查指定API名称，不独立证明所有生产SQL均安全；生产Keychain模块外字节不变另有证据。上述限制与M1-A blocked/globalDataIsolationPass=false一起保留，没有增加M2执行授权。


### r11 终审前验证与候选身份

r10实际评审：Claude Code REVISE_M1_INVESTIGATION、DeepSeek ACCEPT_M1_INVESTIGATION（1/2），只绑定r10；r11重新按0/2起算。CC要求最终文档读取检查回执与唯一候选编号；r10已有最终文档3/3回执但旧评审包漏附。本轮在r11最终文档字节上重新执行完整phase-e-focused、node-full及diff-check，实际结果另附原件；在回执出现前不声称这些新检查已通过。

四组完整运行的12/12、默认520、native526及各26ignored记录只绑定原实跑源码；之后四份状态文档发生变化，其他声明源码/构建输入未变。r11会分别提供完整矩阵与最终文档检查的源码绑定，不能把两个汇总哈希写成同一字节候选。唯一候选为final-r11，packet=final-r11-input.md，packet manifest=final-r11-manifest.json，source identity=unified-final-candidate-identity-r11.json，source snapshot=source-final-review-r11.json；这些是不同文件，各自明确hash。评审原件与派生最终状态排除自引用，任何实质修改仍需双方重新终审。

M2交接补充：默认feature集成测试链接的lib不带cfg(test)，因此即使设置unit-test owned-root环境也仍可能走product DB路径；native feature lib走专属root。该源码路线未证明旧写入者，应在后续任何涉及产品/native执行前闭合，而不只等正式测量。launchctl print pid/<app-pid>与unified log仅是尚未测试的普通权限候选。真实r5完整raw新增精确hash绑定。DeepSeek实际回执如实区分请求deepseek-chat与实际deepseek-flash。


### r11实际最终检查与终审状态（派生元数据）

r11最终文档读取检查已全部完成：Phase E focused101/101、完整Node exit0、diff-check exit0；实际前后1515份源码/dirty diff/native artifacts一致，summary在同一证据目录`final-document-checks-r11-summary.json`。早期pending-before-run字段属于冻结前时间线，不是当前测试状态。

r11专项双审接受0/2：Claude Code实际exit1/api_error，未产生verdict，返回session limit、显示12:20am Asia/Kuala_Lumpur重置；这不是拒绝也不是接受，不冒充已恢复。DeepSeek实际REVISE_M1_INVESTIGATION：认可有限调查实质结论，要求同步已实际通过的文档检查状态并关闭双审交接。测试状态已按原回执同步；两项真实ACCEPT仍缺失，M1未完成。旧r9/r10意见不沿用为r11票数。

冻结r11 packet/source/code/raw原字节保留；本段仅实际终端回复与派生状态，排除自引用。不能提前伪造reviewer接受来满足终审前字段，也不能把候选接受等同Goal已完成。下轮双方对同一冻结候选判断能否接受，实际票数随后依据真实回复追加。M2/M3/正式20-run未启动。完整原文、会话/model、共识/分歧与Codex裁决见`final-r11-review-synthesis.json`。


### final-r12：终审前历史快照（当前状态见顶部及末尾）

当前唯一候选为final-r12。原始目标的双审要求完整保留：双方独立审阅同一个冻结包，各自给出真实接受后，才按实际回复追加最终票数并关闭M1交接；本次仍未完成Goal，接受0/2。r11以及更早的意见保留为历史，不计为r12接受。

本轮请求的是各评审者对候选证据、调查结论和交接内容的独立裁决。不能在评审前伪造本轮接受票，也不能以尚未产生当前评审者自己的票为由要求预先闭合双审。缺失的实质证据、测试或交接内容仍应明确REVISE；真实双审和派生最终状态尚未闭合时，Goal保持未完成。候选接受与Goal完成是两个不同判断，没有豁免任何要求。

已完成的r11最终文档检查保持pass及原始hash绑定；r12内容只有四份状态文档澄清，运行代码、构建输入、原始执行证据不变。r12最终文档读取检查另以同一候选的真实receipt/source snapshot绑定，不在回执出现前宣称r12实跑通过；冻结包生成必须等待其全部exit0。最终评审输入包含该实际回执，原始四组完整矩阵依旧绑定原实跑字节，不冒充在新的文档字节上全量重跑。

M1-A blocked/M1-B still-unknown、59个历史样本不可恢复、globalDataIsolationPass=false、默认feature集成lib潜在product DB路线、GUI子树范围、未测试XPC路线与LaunchServices未知均保留。M2/M3/正式20-run未启动；不commit/push。


### final-r12实际回归与独立终审（用户更改要求前历史）

r12最终文档读取回归已全部完成：Phase E focused101/101、完整Node exit0（无精确计数）、diff-check exit0；实际前后与冻结候选1515份源码/dirty diff/native artifacts一致，summary=`final-document-checks-r12-summary.json`。原四组完整运行仍按原字节绑定，不声称在新的文档字节上重跑；只有四份状态文档变更。

当前r12实际专项接受1/2：DeepSeek明确ACCEPT_M1_INVESTIGATION，接受有限调查证据/结论/交接内容；Claude Code实际exit1/api_error session limit、无verdict，显示12:20am Asia/Kuala_Lumpur重置，但未证明届时可用。DS原文0/2是终审前快照，自己的实际接受据实追加为1，不伪造另一票。旧r9/r10/r11意见均保留历史，不沿用为r12接受。当前M1/Goal仍未完成。

剩余仅r12同一冻结包的CC实际独立接受及最后派生状态/交接收口；保留`final-r12-input.md`原字节与SHA2b4dc1526754c021de7ce3cfa81085d81d7be10aaea166e69b872e7632e2fd21，不因单审接受而改候选、启动M2或重复无变化的完整运行矩阵。真实raw/session/model、共识/分歧和Codex裁决=`final-r12-review-synthesis.json`。M1-A blocked/M1-B still-unknown/globalDataIsolationPass=false/历史缺失59样本/GUI子树范围/LaunchServices未知全部保留；M2/M3/正式20-run未启动。


### final-r12外部终审阻塞检查点（已由用户指示解除CC依赖）

CC同一候选复核再次实际exit1/api_error/session limit，未产生verdict。相同外部可用性阻塞已连续三个goal turn验证：r11、r12、r12同包retry；第三次原件=`final-r12-cc-retry-r1.json`。显示12:20am Asia/Kuala_Lumpur重置只是工具报告，不证明届时已恢复。已满足blocked审计条件；Goal状态由审计后的update_goal工具设置，M1未完成、实际接受1/2不变。

保留同一冻结r12 packet/code/raw和DS真实ACCEPT，不用单审或旧CC票替代。已有实际完整矩阵/最终文档回归/原始证据与交接不重跑或缩减；剩余需要CC外部可用后对同一r12独立接受，再据实追加最终状态与交接。审计=`blocked-audit-r12-cc-third-turn.json`，列出三次实际session和原件hash。任何新的实质改动仍需新候选及双方独立复核。M1-A blocked/M1-B still-unknown/globalDataIsolationPass=false/历史缺失59样本保持；E0 CLOSED、E1–E3 IN PROGRESS、CONDITIONAL GO及global reviewers RESERVATIONS不变。M2/M3/正式20-run未启动，没有commit/push。


### 2026-10-10 用户取消M1的CC必需终审：当前交接

**M1调查与交接已完成（final-r12）。** 用户明确指示`ignore cc`，本次M1取消CC必需终审；DS真实接受1/1个当前必需reviewer。CC历史结果仍为session-limit/no verdict，不计接受。完整测试与原始证据要求保留；M1-A blocked/M1-B still-unknown，E1–E3及Phase E未通过，M2/M3/正式20-run未启动。

用户指示及范围原件=`user-cc-review-requirement-waiver-r12.json`；更改前四份状态文档原字节归档于`status-docs-before-user-cc-waiver-r12/`。此后只同步四份派生状态文档，不改冻结r12 packet、运行代码、构建输入或旧raw；DS实际接受仍只绑定原r12。前述0/2、1/2及CC等待恢复属于更改前历史，不再是当前M1完成条件，也不构成CC接受。共识/分歧与Codex裁决保留在`final-r12-review-synthesis.json`；当前变更结论与完整交接审计另记`m1-completion-under-user-cc-waiver-r12.json`，不覆盖旧终审结果。

原四组完整矩阵和r12 focused101/101、完整Node exit0、diff-check exit0保留各自真实receipt与source hash。原矩阵依旧绑定原实跑字节；本次治理/状态更改的文档检查另存`user-cc-waiver-doc-checks-r12.receipt.json`，不冒充全量重跑或新版候选终审。

M2交接输入：先排查旧global SQLite未知writer及默认feature集成lib的product DB路线，关闭隔离blocker；再取得普通权限下真实XPC关系、owned并行负对照、身份/生命周期/退出证据；复现r4 public-tenant readiness timeout并保留完整失败raw；随后补artifact内容验证、负载代表性、测量开销、专属fixture及正式输入冻结。未测试公开路线只作为待验证建议。旧59个样本不可恢复、GUI只覆盖11项debug Broker子树、LaunchServices未知均保持，不宣称性能/ownership/全环境PASS。M2入口准备不代表M2执行授权。
