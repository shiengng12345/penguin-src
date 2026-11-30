# Penguin Pulsar Panel —— 当前进度与路线

> **2026-11-23 已退役：** 旧 Broker 标签页 UI（`src/components/broker`）与 Phase E 原生测量 harness（`phase-e-native-harness` feature、`broker:phase-e:*` 脚本、`tests/broker-phase-e-*`、`e2e/phase-e-*`、根 Playwright 套件）已删除，只保留新 Broker（`src/workbench/broker`）。下文 Phase E 内容及其链接的计划/评审文档仅为历史记录，其中的命令已不可运行。

> 当前进度：2026-10-13 · feat/broker-module · 旧版Tauri penguin-app；Swift迁移非前置，CC忽略。
>
> 全部剩余目标active；R7长跑/R8 Windows由用户明确豁免；E0 CLOSED / E1–E3 IN PROGRESS / CONDITIONAL GO。百分比按列明测试/验收项覆盖，不是工作量估算，不能相加。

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

## 2026-10-11 历史检查点：owned Node 动态迁移与打包验证

本轮完成 S3A2：动态备份、manifest、发布/隔离/恢复及清理经同一目录身份和持有 FD 校验；实际文件名大小写受到检查。合法内部发布链接须有来源及命名/物理证明，外部或无证明链接继续拒绝。数据库失败路径实际关闭 native 连接，持有 FD 包括描述符 0 均有回归。owned 连接在首个应用查询前设置并读回 TEMP memory；普通模式策略保留。r2 审查发现的 cleanup claim 恢复双链接问题已有真实私有夹具 RED/GREEN，并验证进程退出后重启回收及数据保留。同一 r3 冻结候选规格和质量均 ACCEPT；接受范围为本增量。

| 项目 | 已验证比例 | 证据范围与剩余项 |
| --- | ---: | --- |
| 相关 Node 矩阵 | **100%（296/296）** | 14 文件，0 fail/skip，含当前存储、实际 CLI/worker 与 Node22 bundle |
| 同候选规格 / 质量复核 | **100%（2/2）** | S3A2；完整目标最终 DS 复核仍开放 |
| 实际 MCP 打包正反例 | **100%（2/2）** | 离线同步 dist/package 后，现有 Node22 初始化、native Store 读取及非法 owned context 拒绝；子进程退出回收 |
| 上一 r2 组件开销测量 | **100%（6/6）** | 3 baseline + 3 current，历史测量；r3 未重新测量，更未测完整 App |
| 完整常规启动原生正例 | **0%（0/9）** | owned App 九项启动行为待恢复并逐项原生验证 |
| 当前完整 App / Pulsar 内存降幅 | **未验证** | 本轮未重建或运行 App |
| 正式 cold / GUI 故障 | **0%（0/20；0/11）** | 原入口、预算及实际环境要求保留 |

历史 r2 同机组件测量：迁移打开 RSS 110.5→116.9375 MiB（增加约 5.826%），耗时 86.856→101.032042 ms（增加约 14.176 ms）；后续部分检查点较低，仅适用于该负载。端点采样不能作为阶段峰值，进程 maxRSS 包含整个进程。r3 只改此前拒绝的内部 JSON 恢复路径；上述数据明确保留为历史测量，不能宣称当前 App 内存已下降。TEMP memory 的内存取舍保留。

MCP 本轮只离线同步现有 dist 与 package 标记，Node/native 依赖哈希保持；没有 vendor、下载或新 App/target 副本。真实受控失败、大小写和恢复修订的原始记录全部保留；同 UID 最后检查至 syscall 的竞态仍有边界限制。剩余允许仓库根/watch/lease、owned 常规启动、九项原生正反例、XPC/实际 writer 生命周期、M2/20 cold/11 GUI/R9/完整 R11 和最终 DS 复核保持必需。8 小时/Windows 按用户决定豁免且未验证；external Pulsar 延期、CC 忽略。

检查点：`owned-node-storage-s3a2-r3-current-checkpoint.json`、`owned-node-storage-s3a2-r3-frozen-candidate.json`、`owned-node-storage-s3a2-r3-spec-review.json`、`owned-node-storage-s3a2-r3-quality-review.json`、`owned-node-storage-s3a2-r3-offline-mcp-after.json` 与 `owned-node-storage-s3a2-r3-packaged-mcp-smoke-summary.json`，位于现有 `m2-collector-20261010-3dd57145f3d2` 证据根。执行源码与 doc-only delta 分开绑定。

## 2026-10-11 上一静态增量：owned Node 存储与写入一致性

本轮完成 S3A 静态存储边界：实际 Store、数据库、ledger、独立 worker 与 CLI 验证专属根及目录身份，拒绝非法环境、路径别名、不安全权限和固定文件异常。数据库失败路径关闭实际 native 连接；ledger 在完整序列化后、写入前检查锁与原始字节，修复和 seq 使用同一捕获 Buffer。普通模式兼容、schema17→18、ahead-ledger replay 与实际 dist/bundle CLI 运行均有相关测试。同一 r5 冻结候选的规格和质量复核均 ACCEPT，仅接受这个增量。

| 项目 | 已验证比例 | 证据范围与剩余项 |
| --- | ---: | --- |
| 相关 Node 矩阵 | **100%（253/253）** | 14 文件，0 fail/skip；不是全仓库或整 App 验收 |
| 锁、快照与修复输入聚焦回归 | **100%（30/30）** | 受控本地 RED/GREEN，不证明真实 OS 双进程竞态 |
| Rust 子进程专项 / 非 test 检查 | **100%（各配置9/9；4/4）** | 四配置源码及 ACL 哈希不变，复用已执行收据；不代表当前完整 Rust 矩阵 |
| 同候选本地规格 / 质量复核 | **100%（2/2）** | 仅 S3A 静态增量；完整目标最终 DS 复核仍开放 |
| 完整常规启动原生正例 | **0%（0/9）** | 当前 owned App 仍抑制九项，专项正例不充当原生正例 |
| 当前完整 App / Pulsar 内存降幅 | **未验证** | 本轮未重建或运行 App；下方 15.54% 是上一组件候选测量 |
| 正式 cold / GUI 故障 | **0%（0/20；0/11）** | 原入口、预算及实际环境要求保留 |

首轮行身份、锁、快照及修复输入问题的失败与修订记录均保留；r3 reviewer 补充实验原始输出仍未归档，不重建或算作已归档证据。历史 vendor/overlay 路径调用已记录，横幅不能证明发生了新网络下载；本轮仅本地重建，没有再次调用 vendor。Rust 测试原始前像的重建证明明确标为重建。

动态备份/发布/隔离及 manifest IO、合法内部链接来源、SQLite TEMP IO、允许仓库根/watcher/lease、九项实际启动行为和 native writer 隔离仍必需。新增 Buffer 与 O(n) 检查的内存及耗时开销待测；同 UID 最后检查至 syscall 的竞态未获得原子 OS 隔离证明。完整 R1/M2/App、R9、全量与最终复核保持开放；8 小时/Windows 继续按用户决定豁免但未验证，external Pulsar 延期、CC 忽略。

检查点：`owned-node-storage-r5-current-checkpoint.json`、`owned-node-storage-r5-frozen-candidate.json`、`owned-node-storage-r5-spec-review.json`、`owned-node-storage-r5-quality-review.json`，均位于现有 `m2-collector-20261010-3dd57145f3d2` 证据根。执行源码冻结、文档后冻结与终核分开记录。

## 2026-10-11 上一组件候选：查询组件驻留内存优化

以下保留上一冻结组件的实测。本轮 core 源码已改变，尚未重新测量；这些数值不作为当前完整 App 内存结果。

按“优化内存先”推进：查询 worker 改为按需求创建，构造时 0、串行/默认预热 1、并发时仍可达原默认 2；原队列、执行超时、取消、立即预热和退出等待保留。规格及质量审查均接受。

| 项目 | 实测结果 | 适用范围 |
| --- | --- | --- |
| 预热后串行驻留内存 RSS | **135.42 → 114.38 MiB，下降 15.54%** | 同一冻结合成语料，前后各 5 次；Node 与普通 macOS SDK 采样一致 |
| 相关测试 | **54/54（100%）** | 43 项既有 + 11 项新增；重复执行共 68 次，不能加算为唯一测试 |
| CLI 编译、bundle 与实际运行 smoke | **通过** | 实际 bundled Node 返回 hello、验证搜索结果并正常退出 |
| 完整 App / Pulsar 内存降幅 | **未验证** | 当前 App 尚未重建测量；不能将组件 RSS 结果推广为整 App 降幅 |

首次 warmup 为 3.08 → 59.59 ms，首次并发查询为 12.50 → 51.78 ms，体现按需创建的启动开销；稳态串行查询中位数为 0.636 → 0.556 ms。预热计时前旧实现已提前启动 workers，以上不是正式冷启动比较。并发时内存降幅仅 1.58%，默认并发容量没有降低。

原超大 SQLite RED 被中断，嵌套子进程及临时目录清理未完整验证，失败记录保留；最终 10 个测量进程均已验证退出。同步 native SQLite 仍可能延迟线程终止，不宣称硬中断。先前受保护 DB 验证区间发生一次来源未确认的变更，完整 R1 隔离仍开放。完整 M2、App、性能及 R9 门禁未关闭；8 小时/Windows 继续按用户决定豁免，CC 继续忽略。

证据：`query-worker-memory-r1-current-checkpoint.json`、`query-worker-memory-r1-root-measurement-audit.json`、`query-worker-memory-r1-handoff-r2.json`，均位于现有 `m2-collector-20261010-3dd57145f3d2` 目录；合成语料清理收据单独记录。

## 2026-10-11 上一检查点：owned 迁移边界与权限夹具修复

最低支持版本已确定为 **macOS 14+**，生产配置与官方 schema 校验已通过；实际兼容、当前 App 元数据及完整 R9 验收仍开放。

实际 `packages::migrate_legacy_pengvi_dir` 的 owned 分支现进入保留 home/子树文件描述符的受检迁移，固定 `.pengvi → .penguin`，验证所有权、目录权限、regular-file 单链接及命名绑定；用内核 exclusive/no-follow rename 保留现有目标。不存在源或安全既有目标为显式 no-op。普通产品原 body 的 453 字节完全保留，含原 npm symlink 行为。owned 的 alias、FIFO、hardlink、权限和 commit 附近替换负例均有实际测试。

首轮质量审查 REVISE 指出新增目录遍历递归无界。实际 65 层子进程 RED 证明旧代码接受超界树；修复将迁移根定义为 level0、最大目录 level64，超界返回 Err，64 层目录中的普通文件仍支持。源树和既有目标的 64/65 边界正反例通过；最终同候选五个保护突变均实际失败并精确恢复。未运行栈溢出，不能把静态机制当作实际 abort 复现。同 UID 最后 syscall 间隙中的真实目录替换仍可能先 commit、后返回 Err；本切片不宣称对该竞态保证无修改，也不执行危险回滚，完整 R1 仍开放。

本轮完整 Node 原始运行有 **383 pass/2 fail**：权限负例请求 0644，但严格 umask077 实际生成 0600，未制造预期异常。只修复这个测试夹具，显式 chmod0644 并 stat 断言；生产 verifier 未放宽。原失败及真实文件权限探针保留，修复后完整 20 文件分别在 umask077/022 下 **385/385、0 fail/0 skip**，移除 chmod 的突变在严格权限下实际失败。

冻结 1563 源文件，四配置完整 Rust 库分别 **575/589/578/590 pass**、各 0 fail，合计 **2332 pass/16 ignored**；四非 test 库检查 exit0。以上合计是重复配置执行数，ignored 不算 PASS。迁移与 Node 夹具分别通过规格再质量审查；DeepSeek 在代码不变的同候选上澄清复核后接受这两个切片。本地迁移 r1 REVISE 和全部原失败保持。DS 首轮 REVISE 的四项意见与实际源码逐条核对，保留原件与两份事实审计；澄清复核和一次短时传输重试独立归档；未返回结论的请求不能当作接受。请求 deepseek-chat，实际响应标识 deepseek-flash。CC 继续忽略。本轮迁移实际运行仅 macOS，其他 Unix 实现仍须独立 runtime 验收。

| 当前项目 | 已验证比例 | 范围及剩余项 |
|---|---:|---|
| 本轮完整 Rust 库 | 99.32%（2332/2348） | 0 fail；16 ignored 未执行，不能计为通过 |
| 非 test 库检查 | 100%（4/4） | 四配置均 exit0，不能替代原生 App 验证 |
| Phase E Node | 100%（385/385，各两种 umask） | 0 fail/skip；原 383/385 失败保留 |
| owned 迁移和权限夹具审查 | 100%（4/4 本地审查）；DS 1/1 | 本地仅两个切片接受；DS 如未完成则终审保持开放 |
| 最低 macOS 政策和 schema | 100% | macOS14+；实际兼容验收 0/1 |
| 当前 App 重建及原生复验 | 0%（0/1） | 本轮未重建或运行，旧包 160 文件仍相同；r7 原生证据仅历史 |
| 完整常规启动正例 | 0%（0/9） | 原生 owned 启动仍抑制九项，迁移单元正例不充当原生正例 |
| App/Pulsar 内存降幅 | 未验证 | 开发并发配置已完成；历史 Vitest footprint 低26.38%，不是 App RAM 降幅 |
| 完整隔离 / M2 / App 工作流 | 0%（各0/1闭合） | writer、真实负对照、生命周期、认证/provider 等仍开放 |
| 正式 cold / GUI 故障 | 0%（0/20；0/11） | 原预算、入口及实际环境标准保持 |
| E3 / R9 发布验收 | 0%（0/1闭合） | 兼容、升级、回滚、SBOM、CSP/profile、签名/公证仍开放 |
| 8 小时 / Windows | 用户豁免、未验证 | 排除必需分母，不算 PASS；external Pulsar 延期 |

按用户“优化内存先”的优先级，本次两处修复收尾后回到驻留内存采样。源码审计发现 query worker pool 构造时预先创建两个 worker；下一步评估按实际需求创建并保留原容量、队列、超时及 warmup 语义，用相同实际负载测量。当前未实现，也未测出 App/Pulsar 降幅；CLI worker 的贡献测量须单独标注，不能替代整个产品对照。owned startup 剩余 IO、Node 数据库/ledger/允许根与进程身份边界及完整服务正反例仍是原生生命周期/M2 的必需项。

Phase E 仍为 **E0 CLOSED / E1–E3 IN PROGRESS，阶段闭合1/4＝25%**，不是整个 Pulsar 工作量百分比。原始 R1–R6/R9/R11、预算、入口与 active 目标保持；无 commit/push/发布、新 App 副本或 target 克隆。当前原件 `owned-migration-depth-node-mode-r1-current-checkpoint.json`、`source-owned-migration-depth-node-mode-r1-before-full-validation.json`、`owned-migration-depth-node-mode-r1-full-rust-matrix-summary.json`、`owned-migration-depth-node-mode-r3-deepseek-verdict.json` 与 `full-startup-parity-execution-plan-r2.json` 位于既有 m2 证据根；文档后冻结及终核单独记录。

## 2026-10-11 历史 watcher/macOS14 检查点：启动隔离修复与版本政策

用户已明确选择最低支持 **macOS 14 及以上**。生产 `tauri.conf.json` 现为 `bundle.macOS.minimumSystemVersion="14.0"`，其他配置和 CSP 字节保留；整个配置已实际通过本机官方 Tauri Draft-7 schema 校验。初始校验器的 Unicode regex 编译失败及错误 direct-ref 断言失败保留，r3 使用原 schema、启用格式验证后 exit0。政策和 schema 通过仅为配置证据；完整系统兼容、当前 App 打包元数据、签名/公证仍须实测。

完整启动审计发现 `WatchRegistry::default()` 原先在 owned 启动 gate 外执行全局 watcher 扫描/TERM。当前构造器改为纯空 registry；保留的普通产品清理迁至唯一显式启动入口，owned 模式在租约/home/进程命令之前立即返回。实际合法根 RED、修复 GREEN、always-return 负向突变与普通产品正例均保留；测试子进程使用严格私有 HOME 和替身 ps/kill，没有对真实用户进程执行该迁移。空、相对、文件及缺失根直接进入真实 helper 的拒绝路径；普通产品 helper 的两份追加 marker 全文均精确一行。完整 76 个 Rust 源文件调用清单确认只有一处生产 dispatch；这是源码/单元证据，尚不是当前原生 App 的启动观察。

冻结的 1562 源文件在测试和审查期间一致。四配置完整库分别 **551/566/555/567 pass、各 0 fail/4 ignored**，合计 2239 pass、16 ignored（重复配置执行数，不是唯一用例数）；四个非 test 库检查 exit0。聚焦 startup 矩阵 47/47，Phase E Node 385/385、0 skip。两个独立规格审查、代码质量审查和 DeepSeek 同候选复审均 ACCEPT；首轮 DS 的 REVISE 与 8 项逐条处置保留。DS 请求 deepseek-chat、响应标识 deepseek-flash，接受仅限本修复与最低版本配置，CC 继续忽略。

本轮 Rust 可执行源码已变化，既有 r7 App 的 160 个普通包文件仍逐字节相同，**r7 原生剪贴板 PASS 转为历史候选证据**；本轮未重建或运行 App。owned 模式仍抑制 9 个常规产品启动动作，完整启动正例为 0/9；全局历史 watcher 迁移是必须保留的 owned 负例，不计入这 9 个常规服务。下一步按审计计划补齐 owned 启动入口、文件 IO/子进程身份约束及全部服务正反例，再重建同一候选执行原生生命周期与 M2 验收。

| 当前项目 | 验证比例 | 已有证据与剩余范围 |
|---|---:|---|
| 开发内存并发配置 | 100%（4/4） | Cargo/Vitest/Node/Playwright 单并发；历史同用例 Vitest footprint 低 26.38%，实际 App/Pulsar RAM 降幅仍未验证 |
| watcher 启动修复聚焦矩阵 | 100%（47/47） | 实际 Rust 正反例及突变 RED；重复配置执行数，非 47 个唯一新用例 |
| 当前完整 Rust 库矩阵 | 99.29%（2239/2255） | 0 fail、16 ignored；每配置 3 个真实 secure Broker 控制及 1 个系统 Keychain 用例本次未执行 |
| 当前非 test 库编译 / Phase E Node | 100%（4/4；385/385） | 均 exit0，Node 0 skip；不替代完整 integration、全部 ignored 或 native |
| 当前修复独立审查 | 100%（4/4） | 两个规格、质量、DS；仅此切片接受，历史 REVISE/失败保持 |
| 最低 macOS 政策 / 配置校验 | 100%（1/1 决策；1/1 schema） | macOS 14+ 已确定和写入生产配置；实际系统兼容验收 0/1 |
| 历史 UI / 完整 Node / DLQ | 100%；99.74%；100% | r7 UI 371/371、Node 2282/2288（6 skip）；r8 实际 DLQ/peek 2/2；保留原候选范围 |
| 当前候选 App 重建与原生复验 | 0%（0/1） | 本轮未执行；旧 r7 的 1 次剪贴板整次 PASS 与 5/5 退出不能替代新候选 |
| 完整常规产品启动正例 | 0%（0/9） | 9 项仍被 owned gate 抑制；全局 watcher 负例单独完成 |
| 完整隔离 / M2 / App 工作流 | 0%（各 0/1 闭合） | 全部 writer、负对照、生命周期、清理/开销，以及认证/provider/权限/凭据等仍开放 |
| 正式 cold / 全部 GUI 故障 | 0%（0/20；0/11） | 原始入口、预算和真实环境标准不变 |
| E3 发布与兼容验收 | 0%（0/1 闭合） | 升级、回滚、SBOM、CSP/profile、签名/公证和最终审查仍开放 |
| 8 小时 / Windows | 用户豁免，未验证 | 不进入必需分母，不算 PASS；external Pulsar 延期 |

Phase E 仍为 **E0 CLOSED / E1–E3 IN PROGRESS，阶段闭合 1/4＝25%**，不是整个 Pulsar 的工作量百分比。原始 R1–R6/R9/R11、预算、阶段入口与 active 目标保持；无 commit/push/发布、新 App 副本或 target 克隆。

当前原件 `startup-watch-and-min14-r1-current-checkpoint.json`、`source-startup-global-watch-sweep-r1-before-full-validation.json`、`startup-global-watch-sweep-r1-full-rust-matrix-summary.json`、`startup-watch-and-min14-r2-deepseek-verdict.json`、`macos-minimum14-full-schema-validation-r3.json` 和 `full-startup-parity-execution-plan-r1.json` 位于既有 `m2-collector-20261010-3dd57145f3d2` 证据根；文档后冻结与终核另行记录，不改写执行时的源码冻结。

## 2026-10-11 历史 r7/r8 检查点：模拟器打包修复与原生复验

用户授权临时正常退出安装版后，原 PID 已验证退出。r6 在旧 r3 候选上整次 PASS，补齐 r4 的数据库字节变化复验；原 r4 INCOMPLETE、r5 锁屏未启动及独立写入者观察均保留为历史。当前 **r7 新候选**又完成一次整次原生 PASS：正常前端 onboarding 实际显示，文本/PNG 的 Tauri IPC、无效 PNG 保留、插件 ACL 拒绝、正常 Cmd+Q 后私有板清空通过，两次归属快照各 5 个进程、5/5 公开 SDK 身份退出，指定数据库及 sidecar 字节未变。只关闭此候选的剪贴板诊断切片；fixture 文件系统与 Launch Services 清理、完整 OS writer 排除仍未闭合。

发布只读审计实际发现包内多带 D0 测试消费者 `broker_sim`，及 plist 10.13 低于随包 native 依赖的最低系统。现将模拟器原字节移到 `src-tauri/fixtures/broker/broker_sim.rs`，以 `broker-sim` feature 显式启用，正常 `default=[]` / `default-run=penguin` 保留，D0 实际命令和当前用法同步。聚焦 RED 及 RTK/缓存依赖的审查 REVISE 已保留；修复后普通、无 RTK＋空 Cargo 缓存两种环境各 **15/15、0 skip**，独立规格和代码质量审查接受。显式 `cargo check --bin broker_sim --features broker-sim --locked --offline` **exit0**；该 check 本身仅编译核对，后续实际构建/播种/消费见下方补充。

正常 Vite 入口重新构建，禁用自动复制 public 目录后仅复制 58 个受版本控制的产品静态资源，前端及资源配置均为合成 `{}`；未查看个人配置内容。原位 unsigned App 构建 exit0，绑定 **100 个前端文件、158 个资源及全部 160 个 App 文件**；`MacOS` 目录仅有 `penguin`。旧 target 模拟器仍在、哈希未变，默认打包排除为真实复验；包内普通文件总大小减少 **6,254,065 字节（5.96 MiB）**，不是 RAM 降幅。实际 sqlite-vec dylib 要求 macOS 14，新诊断配置和主程序最低版本均为 14；生产支持政策、完整系统兼容、签名/公证仍未通过。

完整 Node 在私有回环 Pulsar 4.2.4 上 **2282 pass / 0 fail / 6 skip，exit0**；6 项为 secure profile 2 项、未播种 DLQ 2 项及暂时禁用的加密推送 2 项，不算 PASS。此前 secure 2/2、TLS 3/3 的独立原件保留；本次没有重复 secure 或 Docker 全 D0 gate。UI **371/371、0 skip**，类型检查 exit0。私有 Broker 核对 PID/UID/start/executable 后停止并验证退出，public/default 剩余测试 topic 为 0。1561 源文件在 App 构建、原生和全 Node 期间逐字节一致；构建后仅测试可移植性修复另行绑定。opt-in check 改写的生成 schema 已从当前 owned 构建输出按原 SHA 精确恢复，全部源码和 160 个包文件复核一致，无新增 App 副本或 target 克隆。

随后以同一源码实际构建 opt-in 模拟器（`cargo build --bin broker_sim --features broker-sim --locked --offline`，exit0），在私有回环 Pulsar 4.2.4 上实际生产、两次 nack、转入 DLQ，并播种 5 条积压消息。原有 DLQ 属性及 populated peek 两项测试 **2/2、0 fail、0 skip**：`correlationId` / `traceId` / `REAL_TOPIC` / `ORIGIN_MESSAGE_ID` 在真实响应中存在，peek 后 markDeletePosition、readPosition 和 backlog 均不变。只删除本次三个 exact synthetic topic，public/default 余 0；核对 SDK 身份后停止 Broker 并验证退出，指定 DB 字节未变，1561 源码与 160 个 App 文件保持。build 改写的生成 schema 同样按 prior owned SHA 精确恢复。此补充不改写全量 Node 当次 6 skip，不证明 Docker 全 D0 parity、完整 App 或正式性能；诊断 r8 与用户豁免的需求 R8 Windows 无关。

DeepSeek 首次 TLS EOF 没有返回结果，不计接受；同一冻结输入的流式复审实际 **ACCEPT**，请求 `deepseek-chat`，响应标识 `deepseek-flash`。接受范围仅默认打包、测试可移植性、owned 包结构/绑定与所列原生观察；历史 r3 剪贴板实现 REVISE 保留，不能推定完整隔离/M2/发布或全目标审查通过。CC 继续忽略。

| 当前检查 | 验证比例 | 实测范围与剩余项 |
|---|---:|---|
| 开发内存并发配置 | 100%（4/4 已生效） | 单并发继续；历史同用例 Vitest footprint 低 26.38%。本次构建 12 秒 RSS 合计短窗最高 580.52 MiB，不是整次峰值或 App/Pulsar 运行内存降幅 |
| 当前 UI / 聚焦打包回归 | 100%（371/371、两环境各 15/15） | 均 0 fail、0 skip；生成的拒绝探针与实际仓库编译证据分开 |
| 完整 Node 实跑 | 99.74%（2282/2288） | 0 fail、6 skip 明列；原始命令 exit0，不把跳过转成通过 |
| 默认模拟器排除 / owned 包清单 | 100%（1/1 结构检查、160/160 文件绑定） | stale target 模拟器仍在；显式启用已实际构建并播种，Docker 全 D0 gate 未执行 |
| 实际 DLQ / populated peek 补充 | 100%（2/2、0 skip） | 新构建模拟器真实生产/重试/DLQ，5 条 backlog 的游标不变；仅本机私有 Broker，不改写全量 Node 的原 skip |
| 当前原生剪贴板 / 进程退出 | 100%（1/1 整次、5/5 退出） | 新 r7 二进制，指定 DB 字节未变；不覆盖完整 App/M2、全部 writer 或未知 helpers |
| 打包修复独立审查 | 100%（规格、质量、DS 各 1/1） | 仅列明修复范围；历史失败/REVISE 保留，完整目标终审未通过 |
| 完整 M2、产品启动与隔离 | 0%（0/1 闭合） | owned 全局服务仍抑制；全部写入路径、负对照、生命周期、开销和冻结消费继续必需 |
| 正式 cold batch | 0%（0/20） | 前置门槛和冻结预算保持 |
| 完整 App / 正式 GUI 故障 | 0%（0/1 闭合、0/11 正式项） | 认证/provider/权限/快捷键/恢复/凭据/刷新工作流及全部实际 GUI 故障仍开放 |
| E3 发布与兼容验收 | 0%（0/1 闭合） | 本次结构修复不关闭升级、回滚、生产支持矩阵、SBOM、CSP、签名/公证和最终审查 |
| 8 小时 / Windows | 豁免，未验证 | 按用户决定移出必需分母；不是 PASS；external Pulsar 延期 |

Phase E 仍为 **E0 CLOSED / E1–E3 IN PROGRESS，阶段闭合 1/4＝25%**，不是整个 Pulsar 的工作量完成率。完整 R1–R6/R9/R11 和全部目标继续 active；无 commit/push/发布，原始范围与预算保持。

当前原件为 `full-app-package-r7-current-checkpoint.json`、`full-app-package-r7-build-binding-after-docs.json`、`full-app-package-r7-node-broker-final-checkpoint.json`、`full-app-native-clipboard-r7-run/result.json` 、`package-simulator-optin-r8-final-checkpoint.json` 与 `package-simulator-r7b-deepseek-verdict.json`，位于既有 `m2-collector-20261010-3dd57145f3d2` 证据根。

## 2026-10-11 历史 r5 检查点：全量 Node、真实 Broker 与原生复验

本轮未修改产品可执行源码，复用已绑定的 r3 App。原生外部检查器 r4 新增严格阶段顺序，5/5 准入回归、10/10 真实私有粘贴板正反检查通过。r4 实际 App 的文本、PNG、无效 PNG 保留、ACL 拒绝和正常退出清空均通过，两次 XPC 快照均识别 5 个进程并验证全部退出；但指定产品数据库字节变化使整次结果保持 **INCOMPLETE**，不能沿用 r3 历史 PASS 作为最新整次结果。

公开 SDK 随后捕获安装版 `/Applications/Penguin.app` 对指定数据库的读写 FD。用户已明确授权临时正常退出，已通过准确 App 路径 Cmd+Q 并验证原 PID 退出；退出后 40 秒、9 次指定 DB/sidecar 不透明字节及元数据观察稳定。这证明独立写入者与退出后的稳定窗口，不反向证明 r4 所有变化的归因或完整 OS 写隔离。r5 原生预检查再次发现桌面锁屏，**appsLaunched=0**；解锁问题仍待回复，文档更新后的复验将重新绑定文档冻结。

共享 Docker/Colima 的 I/O 错误仍未修复，也未重启共享 VM。替代验证使用私有目录中的同版本 Pulsar 4.2.4、arm64 JDK 与 mac RocksDB 原生补充，Java class 字节与原 pinned jar 一致；全部 TCP 监听均为 127.0.0.1。实际 open profile 8 pass / 0 fail / 2 secure skip；完整 `pnpm test` 已在该服务上重跑 **exit0（303.171 秒）**。dot 输出未保留精确 pass/skip 计数，不编造百分比。随后 secure profile 两项原测试实际 **2/2、0 skip**，已补齐此前缺服务的认证检查。

TLS 最初由严格客户端拒绝测试 CA 缺少 keyUsage；新合成证书补齐扩展后，TLS 1.3 正向握手、错误 CA 与错误主机名拒绝共 **3/3** 通过，未降低证书验证。原失败记录保留。该结果不证明 binary 生产/消费、Docker 环境等价或完整 App 工作流。测试 Broker 已核对 PID/UID/start/executable 后停止并验证退出；所有 1560 个源码文件在实际测试期间保持一致。

| 当前检查 | 验证比例 | 实测范围与剩余项 |
|---|---:|---|
| 开发内存并发配置 | 100%（4/4 已生效） | Cargo jobs=1/incremental=false；Vitest、Node、Playwright 单并发；历史同用例 Vitest footprint 低 26.38%，未证明实际 App/Pulsar RAM 降幅 |
| 完整 Node 命令 | 100%（1/1 命令） | 本次 exit0；精确 pass/skip 数未知，不能解释成全部用例无跳过 |
| 本机 Broker capability 用例 | 100%（10/10，分两种 profile） | open 8 项与 secure 2 项各自实际通过；不是一次完整文件运行全通过 |
| TLS 传输正反检查 | 100%（3/3） | 严格信任/主机名正向握手及两项拒绝，不含 binary 消息联测 |
| r4 检查器准入 / 私有板控制 | 100%（5/5、10/10） | 外部检查器回归，不能代替产品 OS 隔离 |
| 最新整次原生剪贴板运行 | 未通过 | r4 剪贴板步骤通过但 DB 字节变化；r5 锁屏未启动，等待独立复验 |
| 安装版退出 / DB 稳定观察 | 100%（1/1、9/9 观察） | 用户授权正常退出，40 秒稳定；完整 writer 排除仍开放 |
| 完整 M2、产品启动与隔离 | 0%（0/1 闭合） | 全局服务抑制、全部写入路径、开销、冻结消费与安全门槛尚未闭合 |
| 正式 cold batch | 0%（0/20） | 前置门槛和冻结预算保持 |
| 完整 App / GUI 故障矩阵 | 0%（0/1 闭合、0/11 正式项） | 既有专项不计完整认证/provider/权限/凭据/刷新工作流或正式故障验收 |
| E3 发布与兼容验收 | 0%（0/1 闭合） | 升级、回滚、SBOM/CSP/签名/公证及最终审查开放 |
| 当前独立审查接受 | 0%（0/1） | r3 DS 原始 REVISE 已回收；r4 处置已记录，尚无新接受；CC 忽略 |
| Phase E 阶段关闭 | 25%（1/4） | 仅 E0 CLOSED；不是整个 Pulsar 工程完成 25% |
| 8 小时 / Windows | 不计分母 | 用户豁免、未验证；external 继续延期 |

当前证据：`native-clipboard-probe-r5-current-checkpoint.json`、`private-broker-open-r3-final-checkpoint.json`、`private-broker-secure-r2-final-checkpoint.json`。无新 App 副本/target 克隆或 commit/push，完整目标仍 active。下文 r3 及更早条目保留为当时记录，以本节为最新状态。

## 2026-10-11 历史诊断候选 r3：实际 IPC、权限拒绝与正常退出

r2 首次实际运行验证了文本/PNG，但 Release Tauri 的真实拒绝是 `Command plugin:clipboard-manager|write_text not allowed by ACL`，原探针仅识别 debug 详细格式而失败；原始 exit2 与报告保留。r3 对两种明确命令拒绝格式做回归，仍拒绝通用/其他命令/参数/缺失插件错误。原生 SDK 还证明 `board.types` 包含 macOS 自动转换的 legacy/PNG/TIFF 别名；当前恢复观察器只授权一个底层 item、一个实际声明的 canonical 类型及已知合成载荷哈希，拒绝额外声明的 TIFF、陌生载荷和自定义类型。10 个实际私有板正反例通过，拒绝后内容未变；未读取通用剪贴板。r2 残留已知测试板已恢复清空，恢复不计为正常退出证据。

r3 当前 App 已实际重建 exit0，复用同一 target、候选路径与唯一 bundle ID，99 个正常前端文件和 158 个打包资源核对通过。1560 个源码文件在实际运行前后绑定一致；本轮产品树仅探针 JS 与其测试改变。Phase E Node 20 文件 385/385、当前组合 Rust 库 561 pass / 4 ignored、探针 7/7、观察器 10/10通过；未将 ignored 计 PASS。此前其他 Rust 配置结果保留为各自历史运行。

实际当前候选完成文本（含 Unicode/NUL）、PNG、无效 PNG 后原内容不变、插件 ACL 拒绝及正常 Cmd+Q 清理。两次公开 API XPC 归属快照均通过：本轮是主进程加 GPU/Networking/WebContent，共 4 个已识别进程，全部验证退出；r2 还曾出现 Safari 辅助进程。正常退出后私有板文字/PNG/TIFF均为空，指定受保护数据库文件字节未变。正常前端 onboarding 已实际显示。256.11/198.11 MiB 是这次诊断中两个进程组 RSS 采样，不是固定 1000 topics/50 cache 的正式 idle/active 测量，也不宣称 App RAM 降幅。

本结果只关闭这份候选的上述剪贴板诊断切片。完整 OS writer/别名/DB 隔离、全部 XPC 负例与 M2/开销、正式 20 cold、完整 App 认证/provider/权限/快捷键/恢复/凭据/刷新/Pulsar 工作流、11 项 GUI 故障、升级回滚/签名/公证/SBOM/最终审查仍开放；owned 启动仍抑制全局产品服务，不能当作完整启动 parity。fixture 文件系统及 Launch Services 清理仍未闭合。Phase E 仍仅 E0 关闭 1/4；R7/R8 继续用户豁免未验证。全量 Node 原始 5 fail、Vault 加载器定向修复通过；4 个 Broker 用例仍需服务，尚未重跑全量。r2b DS REVISE 是历史结果，当前 r3 代码与实际运行独立复审等待结果；CC忽略。

当前证据：`native-clipboard-probe-r3-current-checkpoint.json`、`full-app-native-clipboard-r3-build-binding.json`、`full-app-native-clipboard-r3-run/result.json`。保持单并发，无新 App 归档副本/target 克隆或 commit/push；源码仅保存 2 个变化文件约 8 KiB。后续文档同步会单独记录 doc-only delta，不改写此次运行所用冻结源码。

## 2026-10-11 历史诊断候选 r2：报告文件与原生探针加固

报告文件改为固定 nonce 与已打开的目录/文件句柄，要求预先创建的 UID 匹配、0600、单链接普通文件；按目录 FD 打开，不跟随符号链接、不创建缺失目标、不阻塞 FIFO。追加前后核对文件身份，累计上限 512 KiB（含换行），进程锁与非阻塞文件锁控制协作写入。硬链接、权限、缺失目标、累计大小、符号链接/目录/FIFO、替换路径和竞争文件锁均有真实自有文件回归。这些是诊断文件加固，不关闭全部 R1 OS 写隔离。

权限负例只接受明确的 `clipboard-manager.write_text` 拒绝，参数错误、通用拒绝、其他命令和插件/命令缺失不算通过。Rust 只在主 WebView 注入一次；后续导航使记录作废，控制器在完成后也拒绝该标记，并在运行前后重新核对资源与源码。归档或受保护字节观测出错不记 PASS；字节变化的归因仍未知。失败后的 TERM 恢复不等于完整清理，进一步故障恢复仍开放。

四种真实 Rust 库配置 default/native/owned/combined 分别 544/560/549/561 通过，各 4 ignored，不计为独立用例总数或 ignored 已通过。Phase E Node 20 文件 384/384、控制器准入 3/3 通过。全量 `pnpm test` 原始 exit1、5 个失败：4 个 Broker 服务依赖用例遇到 localhost:8080 连接拒绝；另 1 个 Vault 测试加载器未接入新增 owned-child 依赖，已加载真实 helper、仅模拟 IPC 叶节点，定向 1/1 通过。尚未重跑全量，不将全量记通过。

DeepSeek r2 首次响应截断，原件保留；补充启动调用点并限制输出后的 r2b 完整结果仍为 REVISE。源码依据与分歧记录在 `native-clipboard-probe-r2-review-disposition.json`，不宣称审查接受。实际原生运行仍为 0，最新桌面检查锁屏。此前 r1 App 的 99 个前端文件/158 个资源构建证据只适用于旧候选；当前 r2 尚无新 App 构建或实际 IPC/ACL/Exit 证明。完整 R1–R6/R9/R11 与 E1–E3 保持开放，R7/R8 继续 OWNER-WAIVED / UNVERIFIED；Swift迁移非前置，CC忽略，单并发配置继续生效，无 App 归档副本或 target 克隆。

当前检查点：`.superpowers/sdd/2026-09-20-penguin-pulsar-panel-phaseE/evidence/m2-collector-20261010-3dd57145f3d2/native-clipboard-probe-r2-current-checkpoint.json`。

## 2026-10-11 当前候选：文字复制隔离与固定根身份

桌面文字复制已注册受控 Rust 命令；正常产品调用原有插件后端，macOS owned 模式与 PNG 共用每实例一块私有粘贴板。桌面失败直接返回，网页构建保留原有插件/浏览器兜底。首次有效根校验就绑定身份，即使 PNG 解码失败，后续文字复制也不能切换根。安装页面已接入统一路径，并只在实际复制成功后显示成功反馈。native/owned 构建在实际 OUT_DIR 输入中移除了全局剪贴板插件权限，普通构建的原权限保留；非 macOS owned 模式提前拒绝，没有跨平台运行通过结论。

| 当前检查 | 已验证比例 | 证据边界 |
|---|---:|---|
| 剪贴板专项 | 100%（25/25，每配置） | 含真实 AppKit 私有板、Unicode/NUL/空文本、文字/PNG替换、竞争进程、固定根、重复清理/Drop和正常后端mock；不是Tauri IPC |
| Rust 纯库三配置 | 100%（544/544、550/550、549/549） | 合计1643 pass，各另4 ignored；成功临时根已清理；1558源码在矩阵/检查间一致 |
| UI / tsc / 受影响Node | 100%（371/371、78/78） | 33个UI文件，worker1；tsc exit0；不是全量Node或实际原生GUI |
| 非test编译 / 自有Keychain | 100%（各3/3配置） | 系统合成项迁移/CRUD与清理通过，metadata exit44；其他3个broker ignored/配置仍未跑 |
| capability实际编译输入 | 100%（3/3配置） | clipboard插件权限2/0/0、owned shell alias0/6/6；普通产品不授予新owned alias，运行时ACL拒绝仍开放 |
| 当前DS接受 | 0%（0/1） | 同一10输入复审仍REVISE；已确认macOS组件行为，平台表述/维护风险及完整原生门槛保留，不强行计接受 |
| 正式原生cold / 全部App与GUI故障 / M2 / E3 | 未闭合（cold 0/20） | 必须完成当前候选实际IPC/ACL/Exit、OS隔离、完整工作流、11项GUI故障、兼容升级回滚与最终复审 |
| 实际Pulsar联测 | 未通过 | 12:01受控容器仍exited，Docker hosts I/O error；未重启共享Colima |
| Phase E阶段关闭 | 25%（1/4） | 仅E0，不是整个Pulsar完成25% |
| 8小时稳定性 / Windows | 不适用（用户豁免） | OWNER-WAIVED / UNVERIFIED，不计PASS；external延期、CC忽略 |

单并发和关闭增量编译继续生效；没有新的App/Pulsar RAM降幅结论。此前失败日志、源码包和DS原件保留；两个失败矩阵父根已按私有权限、UID、路径、出生时间和条目身份核对后清理。原文档内的暂停文字TDD记录属于历史；本候选已恢复并完成上述实现/专项检查。只归档新增/变化源码，没有App副本、commit或push。证据：`owned-text-clipboard-r5-current-checkpoint.json`。

## 2026-10-11 当前开发内存配置补充

Rust 构建 jobs=1 / incremental=false、Vitest maxWorkers=1、Node 文件测试串行继续生效；本次再将 Playwright workers 固定为 1（修改前实际解析为 4）。浏览器 E2E 全部 3 文件 / 7 测试通过，0 fail / skip / flaky，测试身份与修改前清单一致、4 个测试/准备文件字节未变；实际只使用 worker 0，E2E 类型检查 exit0。测试端口关闭，采样观测的 21 个进程身份均已退出。

公开 SDK 对该测试进程树采样 33 次，footprint 采样峰值 1173.72 MiB，1 次进程读取失败；没有旧配置运行基线，不宣称 E2E RAM 降幅。此前同一 359 用例的 Vitest 2→1 worker 对照低 26.38%，仅为历史开发测试采样结果，相关配置哈希当前一致；没有整个 macOS 或实际 App/Pulsar 的 RAM 降幅结论。此次没有停止其他应用或共享 VM。完整原生验证和其余门槛仍开放，R7/R8 继续为用户豁免且未验证。证据：`resource-memory-r3-final-checkpoint.json`。

## 2026-10-11 历史开发内存对照（配置继续生效）

Cargo jobs=1 / incremental=false；Vitest 默认 maxWorkers=1；Node 文件测试继续串行，全部用例和默认隔离保留。同一候选、同一 31 文件 / 359 测试实际对照均通过：2 个 worker 的进程树 footprint 采样峰值 687.09 MiB、1 个 worker 505.84 MiB，低 26.38%；耗时约 13.15 秒与 23.17 秒。修改后的默认 `pnpm test:ui` 再次验证 359/359，通过用例身份一致。

这是单次同负载的开发测试采样对照，不代表连续精确峰值、整个 macOS 或打包 App/Pulsar 的 RAM 降幅；Cargo 仅收紧设置，尚无其 RAM 降幅测量。未停止其他应用、未新增 App 副本。文字复制隔离的 6 个 Rust / 9 个前端 TDD 用例及占位实现保留在 `owned-text-clipboard-r1-parked-for-memory`，未完成、未计 PASS，工作树恢复到已验证的 PNG r6 实现。完整 Phase E 标准和开放项保留。证据：`resource-memory-r2-final-checkpoint.json`。

## 2026-10-11 历史PNG生命周期实现检查（r6）

PNG 管理实例现在固定创建时的运行模式，并在第一次有效复制时绑定自有根身份；每个实例只有一个私有粘贴板名称。同一自有根下的两个真实进程实测名称与内容独立，peer 退出后原进程的数据仍保留。切换根、移除 owned 模式或混入其他实例的清理名称都已用真实失败反例验证后修正。重复复制复用本实例粘贴板；解码与原生写入使用同一把锁，避免同一实例同时分配多份解码图片。IPC 中排队的 base64 字符串与完整 App 的 RAM 峰值仍需实测，不能由此宣称 RAM 降幅。

| 当前检查 | 已验证比例 | 证据边界 |
|---|---:|---|
| PNG / 原生私有粘贴板专项 | 100%（18/18，每配置） | 含两个真实进程同根隔离、退出后 peer 数据清空/原数据保留、根/模式切换拒绝、清理身份拒绝及字节/异常/竞争写入 |
| Rust 纯库三配置 | 100%（537/537、543/543、542/542） | 合计 1622 pass；各另4 ignored；1556 源文件在矩阵与检查间一致 |
| 非 test 库 / 自有 Keychain | 100%（各3/3配置） | metadata query exit44，自有 app_kv 0行，临时根已清理；其他3个 broker ignored/配置未跑 |
| capability 编译输入 | 100%（3/3配置） | Cargo OUT_DIR：default 0 / native与owned各6个owned alias；不是运行权限证明 |
| UI / tsc / 开发内存配置 | 359/359；既有tsc exit0 | UI已按上方并发1设置重新验证；2→1 worker对照采样峰值低26.38%，不代表App RAM；r6 tsc为历史检查 |
| 独立 APFS 卷写入限制 | 100%（12/12观察项） | 3个卷内允许、8个越界/链接操作拒绝、真实子进程越界写EPERM；卷外合成文件未变，卷已卸载清理；尚未接入 App/launcher |
| 当前 PNG DS 接受 | 0%（0/1） | r6仍REVISE；此前不成立的 general 写入/测试顺序判断已按源码纠正；原件保留，不强行计接受 |
| 当前实际 Pulsar 内存 / 完整联测 | 未验证 | 受控容器仍因Docker hosts I/O error停止；共享Colima重启申请仍未获回复 |
| 完整 R1 / M2 / 原生 App / 20cold / 11GUI故障 / E3 | 未闭合 | Text/browser/plugin写入、Node/OS隔离、独占产品DB窗口、实际IPC/Exit与全部阶段标准继续必需 |
| Phase E 阶段关闭 | 25%（1/4） | 只有 E0；不是整个 Pulsar 完成25% |
| 8小时稳定性 / Windows | 不适用（用户豁免） | OWNER-WAIVED / UNVERIFIED，不计PASS；external延期、CC忽略 |

本轮未创建 App 副本、未停止其他应用或重启共享Colima。仅复用源码原件并保存变化文件；所有失败、复审与边界记录保留，无commit/push。

## 2026-10-11 历史候选：开发内存控制与 PNG 原生传输

用户要求先优化内存。项目 Cargo 并发固定为 2、关闭增量编译；Vitest 默认最多 2 个 worker，保留全部用例和默认隔离。直接运行 `pnpm test:ui` 已验证 31 文件 / 359 测试通过。公开 `proc_pid_rusage` 对本次测试子进程树采样 59 次，合计 footprint 采样峰值约 706 MiB，合计 RSS 约 900 MiB；6 次进程读取因进程退出等竞态未成功，采样值不是连续精确峰值。没有调整前同负载基线，不能宣称 RAM 降低百分比，也不代表打包 App 的运行内存达标。此前移除约 17.9 GiB 的构建缓存属于磁盘清理。

PNG 命令已移除临时图片文件与 osascript argv，直接保留原始 PNG 字节写入原生粘贴板；正常模式使用 general board，owned 模式改为按自有根身份区分的私有 board，并注册清理状态与 App Exit 路径。实际私有 board 的内容往返、两根隔离、竞争写入保护及 ObjC 异常返回已实测；真正的 Tauri IPC/Exit 和 GUI 粘贴消费者尚未运行。DS r3 为 REVISE：同一自有根的多进程仍共享 board，另有清理边界与原生 App 验证保留项。私有数据清空不等于服务端命名对象同步消失。

| 检查 | 已验证比例 | 证据边界 |
|---|---:|---|
| 开发内存配置 | 100%（Cargo / Vitest 两项已生效） | 并发均为 2；关闭 Cargo incremental；没有 RAM 降幅基线 |
| 默认 UI 全量 | 100%（359/359） | 31 文件，默认 2 workers；采样 footprint 合计峰值约 706 MiB |
| PNG 专项 | 100%（14/14，每配置） | 原始 16-bit/metadata 字节、大载荷、非法根/alias、零测试子进程反例、真实第二写入者、ObjC 异常、owned 私有 board 清理；不是完整 App 验收 |
| Rust 纯库三配置 | 100%（533/533、539/539、538/538） | 共 1610 pass；每配置另 4 ignored；源码在矩阵与检查间逐文件一致 |
| 非 test 库编译 | 100%（3/3配置） | default/native/owned 均 exit0 |
| 实际系统 Keychain 合成项 | 100%（3/3配置） | 自有项迁移/CRUD 后 metadata query exit44，自有 DB app_kv 0 行、根已清理；其余 broker ignored 未执行 |
| capability 编译输入 | 100%（3/3配置） | Cargo OUT_DIR 实际输入：default 0 个 owned alias，native/owned 各 6；项目级 gen JSON 可能陈旧，不能充当配置输入证明 |
| tsc / PNG 专项 fmt | 100%（2/2检查） | exit0；编译 warning 保留 |
| 当前 PNG DS 接受 | 0%（0/1） | 同一 5 个源码输入 r3 REVISE；不使用 CC |
| 产品 DB 独占保护 / 完整 R1 | 未闭合 | 曾观测正常 App 的读写 FD 与 DB 变化相邻；不等于全部写入因果证明，本 PNG 矩阵未做独占保护窗口 |
| 当前完整联测 / 原生完整 App / M2 | 未闭合 | Docker EIO；其余写入路径、正式 owned App IPC/退出、普通 XPC/生命周期、完整 M2 等保持必需 |
| 正式 native cold | 0%（0/20） | 完整入口、预算与 11 项 GUI 故障标准保留 |
| Phase E 阶段关闭 | 25%（1/4） | 只有 E0 CLOSED；不是整个 Pulsar 完成 25% |
| 8 小时稳定性 / Windows | 不适用（用户豁免） | OWNER-WAIVED / UNVERIFIED，不计 PASS；external 延期 |

本轮没有停止其他应用、重启共享 Colima或创建 App 副本。源码归档复用已验证的原件，仅保存新增/变化文件。完整测试/原生验收、同候选最终复审与交接继续必需，无 commit/push。

## 2026-10-11 历史候选：Lark 大文档 stdin 与子进程清理

owned Lark fetch/update 已改用 Rust 固定命令与 stdin 传递 Markdown，移除正文 argv，保留 CLI 退出码、信号和 stdin 错误；正常模式的旧 Lark 路径保持既有行为。超过 2 MiB 的合成 Unicode 文档已实测。进程使用独立 session/group；主进程在组清理前保持未回收身份。新增清理失败测试先失败，再验证错误保留、主进程终止并回收及无关进程存活。真正的组权限拒绝不能保证后代退出，仍是开放项，未计为完整清理通过。

| 当前检查 | 已验证比例 | 证据边界 |
|---|---:|---|
| Rust Lark 子进程专项 | 100%（11/11） | 含大文档、超时、取消、输出限额、SIGTERM、20次退出/取消竞争及注入清理失败；不是实际内核权限拒绝恢复 |
| 前端真实 CLI 专项 | 100%（13/13） | 本地合成 CLI 与 mocked invoke bridge；不是原生 Tauri IPC/真实飞书服务 |
| UI 全量 | 100%（359/359） | 31文件；不代替原生 GUI 验收 |
| Node 普通兼容专项 | 92%（23/25） | 0 fail / 2 skip；不是完整 Node 联测 |
| Rust 纯库三配置 | 100%（519/519、525/525、524/524） | 每配置另4 ignored；3个自有根已清理，integration/显式ignored仍开放 |
| owned shell scope 编译隔离 | 100%（3/3配置） | default无新alias，native/owned各6个alias；Lark不再用shell alias |
| 普通非test库编译 / tsc / 专项fmt | 100%（3/3检查） | 均exit0；既有编译warning保留，不报零warning |
| 本轮 DS 专项接受 | 0%（0/1） | r1/r2/r3 REVISE原件保留；r3覆盖同一10源码输入 |
| 产品DB保护观察 | 未通过 / 原因未定 | 复验窗口内1个产品DB文件mtime/SHA变化；结束后继续变化，20次采样无持有者；未读取行内容或认定测试因果 |
| 当前完整联测 / native / R1 / M2 | 未闭合 | 原Pulsar容器再次启动仍因Docker hosts I/O error失败；当前源代码没有新native App验证 |
| 正式native cold batch | 0%（0/20） | 完整M2入口与全部冻结预算保持 |
| 8小时稳定性 / Windows | 不适用（用户豁免） | OWNER-WAIVED / UNVERIFIED，未实测、不计PASS；external继续延期，CC忽略 |
| Phase E阶段关闭 | 25%（1/4） | 仅E0；不是整个Pulsar工程完成25% |

现有Colima重启仍等待先前的用户批准，因会中断另外4个容器；本轮只尝试启动已核实身份的受控Pulsar容器，未重启Colima、未创建/重置/删除VM、容器或卷。完整OS/child writer隔离、真实CLI安装与内部链接、产品等价性/overhead/freeze、授权App、11项GUI故障、兼容升级回滚/发布及最终验收仍开放。用户先要求存储优化：本项目缓存清理使target由32.7 GiB降至14.8 GiB，源码/验收记录/可执行产物校验保持；本轮Rust统一CARGO_INCREMENTAL=0，没有新增App副本。后续复验有缓存重建成本，不重复制造验收App副本。

当前源码1552文件在检查/评审期间保持，原E2BIG、EPERM、编译失败和新增cleanup RED均保留；专项结果不升级为整个R1/M2/Phase E通过。证据见 `owned-lark-stream-r3-current-checkpoint.json`。无commit/push或外部发布。

## 历史checkpoint：gRPC/Lark 启动路径及 macOS 子进程校验

R7「8 小时稳定性验证」和 R8「Windows runtime」继续按用户明确决定豁免，状态为 `OWNER-WAIVED / UNVERIFIED`，不计实测 PASS；CC忽略，Swift迁移非前置，external Pulsar继续延期。

实际 owned gRPC 依赖检查/安装与 Lark fetch/update 已接入清空继承环境和直接 argv；gRPC 缓存命中前重新校验上下文。本地假 Lark CLI 只处理任务生成的合成内容，未调用真实飞书文档。实际 macOS 子进程 locale 已改为 UTF-8；caffeinate 使用公开绝对路径，非法 owned HOME 在启动前拒绝。

| 当前检查 | 已验证比例 | 证据边界 |
|---|---:|---|
| Rust 真实子进程专项 | 100%（8/8） | 包含实际 UTF-8 charmap 与 caffeinate 启动/拒绝/退出 |
| 前端真实子进程专项 | 100%（10/10） | Node/npm、gRPC、本地假 Lark CLI；不证明真实 Lark 服务 |
| UI 全量 | 100%（356/356） | 31文件；不是原生 GUI 验收 |
| Node 普通兼容专项 | 92%（23/25） | 0 fail / 2 skip；不是当前全量 Node |
| Rust 纯库三配置 | 100%（508/508、514/514、513/513） | 每配置另4 ignored；不代替完整 integration/ignored matrix |
| 新 owned shell scope 编译隔离 | 100%（3/3 配置） | default无新alias；native/owned各8个alias |
| 当前完整 Rust/Node 联测 | 未通过 / 未重跑 | 磁盘 ENOSPC 与本地 Docker I/O error 记录保留 |
| 本轮 DS 专项接受 | 0%（0/1） | 最新 REVISE 保留，未计接受 |
| 当前完整 App / M2 / R1 | 0%（各0/1闭合） | 当前源代码改变，旧99资源及7/10/12原生结果转为历史 |
| 正式 native cold batch | 0%（0/20） | 冻结预算和完整入口保留 |
| 8小时稳定性 / Windows | 不适用（用户豁免） | 未验证，不计PASS |
| Phase E 阶段关闭 | 25%（1/4） | 仅E0；不是整个Pulsar工程完成25% |

完整矩阵首次编译遇到本机 ENOSPC；清理任务生成的编译缓存后保留了三份历史 App 的全部12个文件并重算内容。重试遇到受控 Pulsar 容器的 Docker 底层 I/O error（日志、healthcheck及hosts读取均失败），受控容器重启失败；仅中断本次矩阵自己的2个子进程，失败根目录保留。实际运行环境为现有 Colima，重启会中断其他4个容器，因此等待用户批准；先前误称 Docker Desktop 的申请已更正，不创建/重置/删除VM、容器或卷。

公开 sandbox-exec 诊断只使用新建合成目录：直接、symlink和子进程越界写入被拒绝，但预置硬链接能改写外部合成 canary。此反例保留，未采用为完整隔离通过证据。其他 writer、真实安装/内部链接、大文档/超时清理、完整 M2/授权 App/GUI故障/发布验证继续开放。明列产品 DB/sidecar opaque文件0变化；无commit/push。当前源码、检查、编译scope、评审及失败原件绑定于 `owned-remaining-launchers-r1-current-checkpoint.json`。

## 历史checkpoint：Node/npm 子进程环境隔离与用户验收豁免

**2026-10-11 用户范围变更：** 用户明确指示「8 小时稳定性验证/Windows these 2 no need」。本次 Phase E 将 R7 的 8 小时原生长跑和 R8 的 Windows runtime 验证记为 `OWNER-WAIVED / UNVERIFIED`，从必需验收分母移除；不是实测 PASS。原始要求、8 小时预算值、0 小时/0 Windows runtime 证据与历史失败/blocked记录保留。其余 R1–R6、R9、R11 继续必需，R10 external Pulsar继续延期；E1–E3仍进行中，CC仍忽略。

实际 Rust 和前端 Node/npm 路径已接入自有 HOME/ZDOTDIR/tmp/XDG/npm/runtime 目录、清空继承环境及明确白名单；owned 模式不读取用户登录 profile，不接受继承的 NODE_OPTIONS/npm cache 覆盖。6/6 后端、5/5 前端真实子进程用例、351/351 UI 和三配置 Rust 常规 562/568/568 已通过。旧 sidecar loader 对新增相对 import 的六个失败已保留并修复，原有七项兼容行为全部通过；豁免门禁修改后规范 Node 全量 2278 项中 2272 通过、0 失败、6 跳过（99.74%）。

新增豁免门禁后的首次完整 Node 复验为2278项：2268pass/4fail/6skip；4项本地 capability fixture 连接错误与切换 broker 的 ignored matrix 重叠。失败原件保留；同一 capability suite 在切换结束后串行通过，当前完整 Node 也将串行复验，不调整测试或跳过项。

新正常 main.tsx/App unsigned Release 构建绑定 99 个前端资源；实际双 App 复验有 7/7 归属快照、10/10 跨 App 对照、12/12 公共身份退出及 14 份原生 UI 状态。首次引导、各自名称在 hard reload 后保留、未授权导航保护和真实 Command+/ 均已验证。本轮 2/2 夹具及 12/12 专属 Library 路径已清理；以前 unknown 夹具不删除。明确列出的产品 DB/sidecar 文件 0 变化。

| 当前检查 | 已验证比例 | 结果与边界 |
|---|---:|---|
| owned 后端真实子进程专项 | 100%（6/6） | profile、环境、缓存与别名拒绝；不证明任意 Node 脚本的 OS 隔离 |
| owned 前端真实 Node/npm 专项 | 100%（5/5） | 安装的 shell adapter 清空环境、私有缓存及非法上下文拒绝 |
| 三配置 Rust 常规 | 100%（562/562、568/568、568/568） | default/native/owned；ignored 另列 |
| 三配置显式 ignored | 100%（各26/26） | 临时 Keychain 元数据44无残留，DB清理、broker baseline恢复 |
| 当前编译 Broker 真实 ENOSPC | 100%（1/1） | 实际错误/恢复与专属卷清理；不是完整 GUI fault matrix |
| UI 全量 | 100%（351/351） | 31 个文件；不代替 native Pulsar 工作流 |
| 规范完整 Node（含新增豁免门禁） | 99.74%（2272/2278） | 0 fail / 6 skip；先前六个 loader 失败原件保留 |
| 先前并行完整Node | 历史失败（2268/2278） | 4 fixture连接失败 / 6skip；原件保留，当前串行2272pass/0fail/6skip |
| 明确豁免门禁/文档/契约 | 100%（45/45） | 原 RED 34 pass / 2 fail 保留；缺少特定 owner 决定或伪造 pass 均不能放行 |
| 双完整 App 原生归属/退出 | 100%（7/7、10/10、12/12） | 实际完整进程清单及内容重算；不是正式性能采样 |
| 本轮路径清理 | 100%（2/2、12/12） | 私有夹具与 exact Library 路径；全 home/LaunchServices 仍 unknown |
| 子进程隔离切片 DS 接受 | 0%（0/1） | 最新 REVISE 保留；Unicode/引号路径实测通过，locale 合同争议仍开放 |
| 当前豁免工具切片 DS 接受 | 0%（0/1） | 最新三输入REVISE要求补充负向用例；旧两输入ACCEPT作为历史，不是最终Phase E review |
| 完整 R1/M2/授权 App 验收 | 0%（各 0/1 闭合） | 其他 child/writer、真实安装、产品等价性、授权/凭据/Pulsar workflow 仍开放 |
| 正式 native cold batch | 0%（0/20 合格 cold） | 依完整 M2 入口执行；诊断记录不计入 |
| 8 小时稳定性验证 | 不适用（用户豁免） | 实测仍 0 小时，不计 PASS |
| Windows runtime | 不适用（用户豁免） | 未验证，不计 PASS |
| Phase E 正式阶段关闭 | 25%（1/4） | 仅 E0；不是整个 Pulsar 工程完成 25% |

证据根：m2-collector-20261010-3dd57145f3d2。owned-child-env-r1-native-r3-content-audit.json 已独立核验新构建、99 资源、原生包、UI 状态及清理。最新子进程/门禁源代码与原件持续绑定；三配置各26项显式 ignored 与当前编译 Broker 真实 ENOSPC额外1项已复验通过，临时 Keychain、DB、broker baseline及专属卷清理均有当前记录。最新源码/检查绑定见 owned-child-env-r1-current-checkpoint.json；文档完成后另存源码原件和交接审计。无 commit/push；external 继续延期。

## 历史checkpoint：包路径与NPM文件隔离r1

owned fixture的包与NPM文件隔离已接入实际Rust命令：协议白名单、包名/相对路径检查、逐层目录句柄no-follow、软/硬链接及不安全权限拒绝、随机0600临时文件与renameat替换，clear先检查三协议后删除。正常产品home与NPM文本行为保留。32/32专项（新增22个Mac用例），三配置常规556/562/562、各26显式ignored及当前编译Broker真实ENOSPC额外1项通过；临时Keychain元数据查询44、DB清理和broker baseline恢复均验证。规范Node2275项中2269pass/0fail/6skip（99.74%）。DS同一9源码输入复审ACCEPT仅限该文件IO切片，首份矛盾REVISE/ACCEPT响应保留；旧ThemeWidget JS归属评审仍REVISE。1545源码在测试/评审期间未变，明列protected DB/sidecar0变化。9个Rust源码/测试文件改变，此前完整App构建和7快照/10对照/12退出原生结果转为历史，不能计入当前候选。Node/npm子进程home/cache、其他writer、并发alias审计及实际安装/内部链接语义仍开放；fixture文本输入8MiB上限不改变性能预算。Linux非UTF8根测试未在Mac运行。整体R1、M2、完整App、20cold/8h、E1–E3及全部目标仍开放。

| 当前检查 | 已验证比例 | 结果与边界 |
|---|---:|---|
| 文件IO与实际命令专项 | 100%（32/32） | 新增22个Mac用例：14命令、8目录句柄；另含10个既有测试；Linux非UTF8根未运行 |
| 默认Rust常规 | 100%（556/556实跑） | 26 ignored另列；当前源码新执行 |
| native-harness Rust常规 | 100%（562/562实跑） | 26 ignored另列 |
| owned完整App Rust常规 | 100%（562/562实跑） | 27 ignored另列 |
| 三配置显式ignored | 100%（各26/26） | 临时Keychain实际CRUD/迁移、metadata44无残留、DB与broker baseline恢复 |
| owned额外真实ENOSPC | 100%（1/1） | 当前编译Broker、32MiB专属卷、恢复与卸载清理；完整GUI故障矩阵仍开放 |
| 规范完整Node | 99.74%（2269/2275） | 0fail/6skip；不把历史本机补测加入此分母 |
| 本次文件IO切片DS评审 | 100%（1/1） | 同一9输入复审ACCEPT；不是整体R1/M2或最终review；CC忽略 |
| ThemeWidget归属DS评审 | 0%（0/1） | 旧JS切片REVISE与7项行为反例均保留 |
| 当前候选完整App构建/原生 | 0%（0/1复验） | Rust已变；历史7快照/10对照/12退出不冒用 |
| 整体R1/完整M2 | 0%（各0/1闭合） | Node home/cache、其他writer/alias、真实安装与产品等价性等开放 |
| 正式native cold batch | 0%（0/20合格cold） | 未计入历史诊断 |
| 正式native长跑 | 0%（0/8小时） | E1 closed入口尚未满足 |
| Phase E正式阶段关闭 | 25%（1/4） | 仅E0；不是整个Pulsar工程完成25% |
| Windows/发布出口 | 0%（0/2闭合） | 真实Windows或PhaseE明确例外、兼容升级回滚、签名公证仍开放 |

证据根：m2-collector-20261010-3dd57145f3d2；owned-package-io-r1-current-checkpoint.json绑定1545源码原件映射、实际三配置回归/ignored/ENOSPC及同候选DS输入。原始编译失败、RED行为失败、Mac非UTF8 fixture创建失败及矛盾评审响应均保留。此前unknown原生fixture、r8 raw/报告不覆盖或删除。无commit/push；external继续延期。

## 历史checkpoint：完整App原生归属复验

桌面解锁后已完成正常main.tsx/App的未授权原生复验，并补齐实际出现的AppKit ThemeWidget辅助进程分类。两个独立App绑定各自PID/UID/start/executable、完整private services清单和真实公共SDK采样：7/7快照、10/10跨App对照、12/12退出；12份原生UI状态覆盖各自专属名字、未授权Broker恢复回退Client、导航保护、真实hard reload和Command+/。本轮两份fixture与12个exact Library路径已清理；先前scope unknown的三份新fixture及旧r8原件仍保留。3个测量/测试源码文件改变，所有Rust源码、原App binary与99个资源不变，未重建或重跑Rust。81/81专项、新增18项及规范Node2275项中2269pass/0fail/6skip（99.74%）通过。DS同一3输入复审仍REVISE；Codex完成7项精确行为反例核对，但评审未达一致，不计接受。1541源码在回归与新原生验证期间未变；明列protected DB/sidecar0变化。完整M2、完整App授权/凭据CRUD、20cold/8h、E1–E3及全部目标仍开放。

| 当前检查 | 已验证比例 | 结果与边界 |
|---|---:|---|
| AppKit分类及归属相关专项 | 100%（81/81） | 新增18项；包含错误域、UID、程序、共享归属和不完整退出拒绝；与Node总数重叠 |
| 规范完整Node | 99.74%（2269/2275） | 0fail/6skip；4项Pulsar fixture条件、2项Vault加密停用 |
| 双完整App进程归属快照 | 100%（7/7） | startup各5进程，UI后各6；新增AppKit进程纳入，不是性能样本 |
| 跨App负对照及退出 | 100%（10/10、12/12） | 关闭A后B的完整身份不变；受DS复审保留意见约束，完整M2未关闭 |
| 本轮专属路径清理 | 100%（2/2 fixture、12/12路径） | 不含旧unknown fixture；整个LaunchServices/全home仍unknown |
| 完整App未授权原生UI子集 | 已记录12个状态 | 正常providers入口、各自专属名字、restore/refresh及真实Command+/；未覆盖授权/凭据CRUD |
| 本轮DS专项评审接受 | 0%（0/1） | 两次网络失败保留；r3/r4 REVISE；7项行为反例已核对，争议仍未闭合；CC忽略 |
| 既有Rust回归（源码未变） | 100%列明实跑项 | 复用534/540/540常规、各26ignored及owned ENOSPC1；不称本轮重新执行 |
| 原完整App构建复用 | 100%（binary/99资源匹配） | 本轮只复制并换专属identifier；unsigned、startup仍抑制、bundle resource未打包 |
| 完整App原生验收 | 0%（0/1闭合） | 授权正向、Pulsar工作流、凭据CRUD等仍开放 |
| 完整M2 | 0%（0/1闭合） | 产品等价性、alias/Node home-cache、ready至测量期observer开销、freeze consumer及Release/security开放 |
| 正式native cold batch | 0%（0/20合格cold） | 本轮不是cold batch；历史reference数值不计入当前候选 |
| 正式native长跑 | 0%（0/8小时） | E1closed入口未满足 |
| Phase E正式阶段关闭 | 25%（1/4） | 仅E0；不是整个Pulsar工程完成25% |
| Windows/发布出口 | 0%（0/2闭合） | 真实Windows或PhaseE明确例外、兼容升级回滚、签名公证仍开放 |

证据根：m2-collector-20261010-3dd57145f3d2；theme-widget-xpc-support-r1-current-checkpoint.json绑定规范回归、实际native packet、1541源码原件映射、REVISE与7项反例。默认Node误扫原件不计正式回归；其改写的唯一tracked旧报告已恢复到实跑前HEAD字节，差异原件保留，未宣称原mtime恢复。原生失败与unknown fixture不删除。无commit/push；external继续延期。

## 历史checkpoint：完整App前置隔离r2

完整App前置目录、配置和Keychain隔离已实现。fixture root缺失/非法不回退真实home；配置Err经IPC拒绝，只有文件不存在返回空对象；三处真实Keyring入口按专属root路径/dev/inode/uid及logical service派生命名空间，正常产品service不变，未修改进程HOME。14/14专项、Rust常规534/540/540、三种配置各26显式ignored及owned真实ENOSPC额外1项全部通过。完整Node2257项中2251通过/6跳过/0失败（99.73%实跑比例）。同一11文件的DeepSeek复审ACCEPT；初次真实REVISE与后续误读/澄清原件保留。新正常main.tsx/App unsigned Release构建exit0，绑定99个dist文件；完整App用例原生UI尚未运行，05:41实际preflight仍锁屏，已请求解锁；准备阶段appsLaunched=0。1540源码在最终构建/矩阵/评审期间未变，明列protected DB/sidecar0变化；完整M2、正式20cold/8h、E1–E3与全部目标仍开放。

| 当前检查 | 已验证比例 | 结果与边界 |
|---|---:|---|
| 目录、配置、wrapper与Keychain namespace专项 | 100%（14/14） | 含实际shell特殊路径、FIFO/alias/缺失root拒绝、配置Err透传；只证明列明Mac用例 |
| 默认Rust常规 | 100%（534/534实跑） | 26默认ignored另列，不冒称全部用例在此命令通过 |
| native-harness Rust常规 | 100%（540/540实跑） | 26默认ignored另列 |
| owned完整App Rust常规 | 100%（540/540实跑） | 27默认ignored另列 |
| 默认/native/owned显式ignored | 100%（各26/26） | 各含真实临时Keychain迁移/save/read/delete；effective service/account元数据查询44，item不残留 |
| owned额外真实ENOSPC | 100%（1/1） | 当前编译Broker、32MiB独立卷、实际内核错误和恢复；已卸载清理；GUI矩阵仍开放 |
| 完整Node | 99.73%（2251/2257） | 2251pass/0fail/6skip；4项fixture条件、2项Vault加密功能停用，不相加改成100% |
| 新完整App unsigned Release构建 | 100%（1/1构建） | 正常main.tsx/App和99个dist文件；独立identifier，CoW cache；不是发布/security通过 |
| 当前必需专项代码评审 | 100%（1/1，DS） | 同一11输入ACCEPT；CC忽略；不是PhaseE最终review或独立device验证 |
| 完整App原生验收 | 0%（0/1闭合） | 见上方本轮实际状态；认证正向、providers、快捷键、restore、凭据CRUD、refresh仍开放 |
| 全home/产品等价性及完整M2 | 0%（0/1闭合） | startup仍抑制、resource未打包、package/其他模块descendant aliases及Node子进程home/cache未闭合 |
| 正式native cold batch | 0%（0/20合格cold） | 旧reference-r1数值为历史诊断；不绑定当前11 Rust改动 |
| 正式native长跑 | 0%（0/8小时） | E1closed入口未满足 |
| Phase E正式阶段关闭 | 25%（1/4） | 仅E0；不是整个Pulsar工程完成25% |
| Windows/发布出口 | 0%（0/2闭合） | 真实Windows或PhaseE明确例外、兼容升级回滚、签名公证等仍开放 |

证据根：m2-collector-20261010-3dd57145f3d2；full-app-home-isolation-r2-current-checkpoint.json绑定当前回归、构建、实际Keychain/ENOSPC、评审与私有源码原件。此前reference-r1/1538文件原生结果明确转为历史；所有旧失败、r8 unknown raw/报告/未清理fixture继续保留。

## 历史checkpoint：参考测量模式reference-r1

参考测量模式已实现并完成新 unsigned Release 构建及原生复验。Phase E 357/357、受影响四文件155/155、评审反例5/5、浏览器6/6、两类typecheck通过；完整Node exit0，dot格式2257个结果标记，未保留逐项pass/skip统计，不冒用旧2245/2239/6。1538份源码在构建、回归及原生运行期间未变，明列产品DB/sidecar 0变化。新10-helper双App为5/5快照、8/8交叉对照、10/10退出；单App为1 cold/5 UI/17完整快照（startup1/cross-ready1/post-ready15）、5个公开身份退出及fixture清理。ready/final均绑定reference描述，5条UI均无诊断trace。单次搜索98.8ms，idleCPU2.2003%仍超1%；不证明因果改善或正式p95。DeepSeek接受同一12输入的模式代码，初次REVISE原件保留。完整M2、正式cold0/20、长跑0/8及全部目标仍开放。

| 当前检查 | 已验证比例 | 结果与边界 |
|---|---:|---|
| 测量模式功能用例 | 100%（12/12） | 默认diagnostic；reference关闭搜索timer拦截、DOM文本快照与堆栈采集 |
| Phase E专项回归 | 100%（357/357） | 0失败、0跳过，不是E1–E3通过 |
| 受影响四文件联合回归 | 100%（155/155） | 与357专项重叠，不相加 |
| 评审反例核对 | 100%（5/5） | 异常uiRuns先拒绝、冻结原件不被写入、无效CLI不启动构建等 |
| 浏览器回归 | 100%（6/6） | BrokerPage Chromium fixture；不是完整Tauri App |
| 当前完整Node | 已通过；不单列百分比 | exit0；dot格式2257个结果标记，逐项pass/skip未保留，不能宣称2257全pass |
| 产品/e2e类型检查 | 100%（2/2） | 两条实际命令exit0 |
| 新参考模式构建 | 100%（3/3命令） | Vite/rustc/Tauri实际argv、inline config、64个dist文件和新artifact绑定；unsigned、复用CoW cache |
| 新双App归属/生命周期 | 100%（5/5快照、8/8对照、10/10退出） | 10-helper冻结输入；两份fixture/report与12个精确Library路径清理 |
| 新单App交互与模式报告 | 100%（5/5） | 1 cold诊断；ready/final均为reference、0 timingTrace |
| 新单App资源原件与退出 | 100%（17/17快照、5/5退出） | startup1/cross-ready1/post-ready15；首CPU及成员出生保持null |
| 启动期采集及阶段核验接入 | 100%（2/2接入点） | runner和独立series已接入；当前实际startup与跨ready均复验 |
| 既有本机Pulsar补测 | 100%（4/4历史专项） | JWT secure-only2/2、DLQ/backlog open-only2/2；独立于新Node统计 |
| 真实ENOSPC/Broker恢复 | 100%（1/1既有实跑） | 受影响Rust源码未改；GUI与完整11项故障矩阵仍开放 |
| Phase E正式阶段关闭 | 25%（1/4） | 仅E0关闭；不是整个Pulsar工程完成25% |
| 完整M2正式候选 | 0%（0/1闭合） | 产品等价性、ready到测量期observer开销、完整freeze consumer及Release/security开放 |
| 正式native cold batch | 0%（0/20合格cold） | 单次原生诊断不计入正式分母 |
| 完整App原生验收 | 0%（0/1闭合） | 认证、权限、providers、快捷键、模块恢复、凭据CRUD和refresh仍开放 |
| 正式native长跑 | 0%（0/8小时） | 入口要求E1 closed |
| Windows与发布出口 | 0%（0/2闭合） | Windows运行/Phase E明确豁免、E3发布与兼容性矩阵仍开放 |

| 单次参考模式初步观测 | 结果 | 既有预算 | 此次比较 |
|---|---:|---:|---|
| cold | 476ms（1 cold） | ≤2000ms | 范围内 |
| cached切页 | 30.8ms（5 UI） | ≤150ms | 范围内 |
| cached搜索 | 98.8ms（5 UI） | ≤100ms | 范围内，余量很小 |
| idle RSS | 242.90MiB（8样本） | ≤250MiB | 范围内 |
| active RSS | 281.32MiB（7样本） | ≤450MiB | 范围内 |
| idle CPU | 2.2003%（7区间） | ≤1% | 超预算 |
| 动作窗口最大rAF间隔 | 19ms | ≤50ms | 显式fallback范围内 |

原始record仍blocked，实际CLI exit2仅因不足20个serial cold；独立内容审计exit0不改变原件状态。17个样本包括1个startup和1个cross-ready，它们的RSS不进入性能分母；首次及成员变化CPU保持null，跨ready非零CPU保留但排除。只证明本轮模式/归属/阶段/退出内容，reference仍是BrokerPage子树和内存fixture，completeM2Pass=false。整个LaunchServices/全home清理仍unknown；历史r8 unknown raw/报告/fixture不覆盖、不删除。

DeepSeek初次REVISE提出的具体路径已用5个行为反例及补全源码范围核对，复审ACCEPT仅指同一12输入的测量模式代码。reviewer未运行本机测试或操作桌面。Codex不采用复审中“diagnostic setup在duration之外”的一句：旧diagnostic从trace.actionStartedAtMs计时，包含诊断设置；reference在输入动作前计时。两者保留相同过滤predicate与两次rAF结束点；不能把数值差异当作受控改善。CC仍忽略，不是Phase E最终评审通过。

证据绑定：1538份源码原件已私有归档；模式修改涉及12份源码文件，Rust生产字节未改。三条实际构建命令、新binary/Plist、dist文件与源码绑定，哈希仅证明内容一致性，无签名、公证、clean-build或密码学build-origin声明。默认/native/owned Rust既有520/526/526常规及26/26/26显式ignored、owned额外disk-full1/1仅适用于这些未变Rust输入；不称新Rust执行。前一345/2245/164、r14/r11候选成为历史记录。四份文档同步见[执行记录](broker/reviews/2026-10-10-phase-e-remaining/README.md)。

下一步：完成完整产品参考负载/隔离及开销对照，补齐M2 freeze consumer与Release/security；之后才进入正式20 cold、完整App、11项GUI故障、8小时、Windows及E3。无commit/push，external继续延期。

下表及其后M1-A/M1-B段落为**旧M1 final-r12历史快照**，保留当时结论；其中XPC still-unknown不覆盖上方新实验。原件见[M1记录](broker/reviews/2026-10-10-phase-e-m1/README.md)。

| 项目 | 历史记录覆盖 | M1历史候选结果与边界 |
|---|---:|---|
| unsigned Release构建 | 100%（2/2） | 产品r4/native r9；实际构建前后源码与dirty diff不变 |
| 原生计时链 | 100%（5/5） | short r6切换28–31ms/搜索86–98ms，实际回调50–51ms；原始观测，整体blocked |
| 完整本机声明检查 | 100%（12/12） | 新矩阵r8各exit0，整个gate exit2/blocked；Node full无精确计数 |
| 默认Rust常规 | 100%实跑通过 | 520pass/0fail/26ignored；ignored另列实跑 |
| native Rust常规 | 100%实跑通过 | 526pass/0fail/26ignored；ignored另列实跑 |
| 默认feature显式ignored | 100%（26/26） | 本轮全部实跑，包括真实Keychain及专属SQLite |
| native feature显式ignored | 100%（26/26） | 本轮全部实跑；不替代默认feature |
| 独立Broker GUI子树 | 100%（11/11） | 只覆盖列明debug行为，完整App与自动刷新验收开放 |
| XPC机制成功证明 | 0% | 调查结论still-unknown，关系/负对照/生命周期/退出未证明 |
| M1当前必需专项评审 | 100%（1/1） | 用户取消CC必需终审；DS接受final-r12，不等于双审或Phase E通过 |
| M1调查与交接 | 100%（限定M1交付） | 两项实际结论、完整测试、当前必需评审与文档交接完成；性能/XPC成功证明仍开放 |
| 正式native batch | 0%（0/20合格cold） | M2/XPC/隔离未闭合，不启动正式测量 |

M1-A：**blocked**。native r9 的 short smoke r6 实际1 cold/5 UI；切换28–31ms、搜索86–98ms；输入、50ms timer、实际50–51ms回调、filtered query、DOM转储和双rAF使用同一WebView时钟。只有instrumented fixture原始观测，不证明物理显示、OS键盘、受控改善、产品负载、正式p95或稳定余量。23个进程样本为20 PPID-only pass/3 root-gone blocked，app-root退出已记录，XPC退出未证明。最新明列protected set与.penguin元数据未变，但旧r3/r4 SQLite写入者未知，globalDataIsolationPass=false；不作整个home隔离通过声明。

M1-B：**still-unknown**。只测试了记录中的两条普通权限路线，未穷尽所有公开路线；特定SDK接口缺失与launchctl权限拒绝不能证明所有机制不可用。OwnedA/B仅证明app-root并行加载/身份/退出，XPC原始关系unknown、实际负对照not-run、生命周期/退出unproven。没有机制成功或ownership PASS；未知结论是调查输出，仍阻塞M2/M3。

测试：新候选四组完整执行绑定同一1515文件/dirty diff，前后未变。12/12声明check exit0，整体gate exit2/blocked。默认常规520passed/26ignored，native常规526passed/26ignored；默认和native各26个ignored全部显式实跑通过，包括各自真实临时Keychain迁移/save/read/delete与owned SQLite。UI346/30files，Chromium E2E7；focused101/101，security21/21；Node full只有exit0，没有精确计数。不合并成全环境通过。

GUI：本轮gui-r5的11/11只覆盖owned unsigned debug Broker子树及列明行为；真实Rust IPC/Pulsar、Consumer A正向与B空列表已观察，截图/AX/公开PID/UID/start/executable/正常Quit退出绑定保留。hidden/true时自动刷新暂停，使用手动Refresh；partitioned stats/部分policy/schema/backlog-age unknown保留，缓存年龄警告不是freshness PASS。完整App认证/权限/providers/快捷键/模块恢复/凭据CRUD、Release reference与external未执行；两位文本reviewer不声称独立看过截图像素。

历史失败：r4原生readiness timeout原件保留，sampleCount60只有1个lastSample，59个旧样本缺失且无法重构；后续成功不证明timeout已修复。runner现保留失败完整series，动态回归RED→GREEN；新r5/r6全部样本保留。矩阵r7实际10/12通过，security与Node因测试seed调用app-value写API失败，原始日志保留；只改cfg(test)专属SQL预置，原安全断言未降低，RED→GREEN和新完整矩阵已验证。初始丢失原件和此前global DB误用仍列历史，不作为通过证据。

构建与清理：产品r4/native r9 unsigned Release均exit0，构建前后1515文件/dirty diff一致，精确artifact归档；没有密码学build-origin证明，生成Tauri inline config argv未单独原样保存。GUI r5与当前源码只有Keychain cfg(test)模块seed差异，模块外生产字节一致；不是声称旧GUI全文件hash等同新源码。11个owned identifier的66个exact Library路径当前均不存在；LaunchServices注册未清点/注销，unknown，路径清理不证明XPC退出。既有容器只恢复明列public/default ordinary/partitioned Topic、secure public namespace与open-only状态，不证明全部tenant/持久数据或容器独占。

专项评审与入口：**M1调查与交接已完成（final-r12）。** 用户明确指示`ignore cc`，本次M1取消CC必需终审；DS真实接受1/1个当前必需reviewer。CC历史结果仍为session-limit/no verdict，不计接受。完整测试与原始证据要求保留；M1-A blocked/M1-B still-unknown，E1–E3及Phase E未通过，M2/M3/正式20-run未启动。 E0 CLOSED / E1–E3 IN PROGRESS / CONDITIONAL GO及Phase E全局reviewer RESERVATIONS、旧13条证据记录不变；本次指示只修改M1的reviewer完成条件，不修改Phase E发布门禁。

M2所需输入：先关闭global DB/home写入者与隔离blocker，再取得真实XPC关系/owned并行负对照/身份/生命周期/退出，再做artifact内容验证、产品负载代表性、测量开销、专属fixture及正式完整冻结候选。用户已授权执行全部剩余工作；正式20-run入口仍必须满足这些条件。

**产品边界**：观察现有 Pulsar 状态 + 手动发送测试消息。面板不消费消息、不创建 Consumer / Reader / TableView、不创建 Subscription、不接收或 ACK/NACK 消息。

## 0. 文档关系与阶段命名

产品规格第 20 节的 `Phase A–E` 是唯一的产品阶段命名。仓库里早期出现过同名但不同含义的 `Phase 0`、`Phase A` 和 `Stage 0`，本表把它们明确区分：

| 标签 | 含义 | 当前定位 |
|---|---|---|
| `Phase A` | 协议与安全验证 | **`A-local PASS`；`A-external DEFERRED`（`Blocked/Not run`，等待 SRE whitelist，用户已知悉）；整体 gate 尚未关闭** |
| `Phase B` | Observe 核心 | **`B-local Complete`（B0–B5 本机 gate 已关闭；B2/B3/B4 两位 reviewer 均 ACCEPT）**；external matrix 仍 `DEFERRED` |
| `Phase C` | Send Message 发送闭环 | **`C-local` 实现、本机证据与双 reviewer 终审已完成；`C4 external` DEFERRED**；不代表真实 Pulsar 已验证 |
| `Phase D` | Developer UX：高级 Schema/Policies、能力矩阵展示、模板、诊断导出、历史/短期曲线 | **`PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`（用户于 2026-09-20 明确决定通过）；D-local 实现、full local matrix 与双 reviewer closure 已完成；native Tauri walkthrough、Windows runtime evidence 与 `D-external` 保留为已接受的未验证/延期项，不代表这些环境已通过** |
| `Phase E` | 性能与发布 | **`E0 CLOSED / E1 IN PROGRESS / E2 IN PROGRESS / E3 IN PROGRESS / CONDITIONAL GO`**；M1未知调查作为历史保留；当前native内容已验证；R7长跑/R8 Windows由用户明确豁免，完整M2冻结、正式20-run、E2故障与E3发布门禁保持开放 |
| `D0` / `Stage 0` | 合规修复、边界加固、本机 JWT + TLS 模拟 | **实施前置阶段**，不是产品规格中的 Phase D |
| 旧 `Phase 0` | 全阶段假设的本机验证 | 历史证据，不是当前待办 phase |
| 旧 `Phase A` | Console 控制塔（看状态） | 历史实现切片，不是产品规格的协议安全 Phase A |

`StatsRequestScope` 是 D0 的一个裁决结果，不是“Phase D 已完成”。同样，旧 Console 已做出的 Topic / Subscription / Consumer 观察能力，只能作为 Phase B 的现有资产，不能替代 Phase B 的完整门禁。

### Phase A 状态解释

Phase A 不是 `Not Started`，也不是 `Complete`，准确状态是：**`A-local PASS / A-external DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）/ overall NOT PASSED`**。

- `A-local`：已经有 shipped binary adapter、TLS/JWT、Admin/binary 分离、Receipt/close、受控 timeout/response-loss/cancellation、auto-create 负向、Authorization denied、Schema 不变、fixture ownership、真实已有 Producer 在途 restart/process-crash 和 macOS secure-store 的本机 evidence；目标 OS runtime 仍未运行。
- `A-external`：Proxy / Lookup / SASE、目标 Broker/SDK 版本和明确目标 OS 尚未运行；由于 external Pulsar 需要 SRE whitelist，本轮按用户确认标记为 `DEFERRED`，证据状态仍是 `Blocked/Not run`，不能用本机 fixture 代替。
- 用户已确认当前无法提供 external Pulsar，本轮不等待或尝试连接它；这是已知的外部依赖，不阻塞当前 A-local / Phase B 本机工作。收到 whitelist 后，再按批准矩阵补跑 external gate。
- `A-local PASS` 后可以进入 Phase B 的实现/验证；但在 `A-external PASS` 前，不能宣称真实环境 ready、Phase A overall Complete 或 production-ready。
- 旧 Console 的 11 步 GUI 走查是独立 gate，不重复算作 Phase A 完成证据。
- 本轮 Phase B closure review：DeepSeek 与 Claude Code 的最新 scoped review 均为 `ACCEPT`（B2/B3/B4 无 P0/P1/P2 blocking finding）；这只关闭 `B-local`，不关闭真实 Broker、目标 SDK/OS 或 SRE whitelist external gate。

相关文档：

| 文档 | 作用 |
|---|---|
| [`product-spec.md`](superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md) | 上游需求与技术规格；定义“要什么”和产品 Phase A–E |
| [`conformance.md`](superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md) | 当前实施依据；定义“仓库里如何落地、证据如何归档” |
| [`api-allowlist.md`](api-allowlist.md) | 源码真实发出的 Admin HTTP 请求及刻意不调用的操作 |
| [`stage0.md`](superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md) | D0/Stage 0 原始执行计划；不是当前状态表 |
| [`phaseA.md`](superpowers/plans/2026-09-17-penguin-pulsar-panel-phaseA.md) | 当前产品 Phase A 执行计划、验证矩阵与关闭条件 |
| [`phaseB.md`](superpowers/plans/2026-09-18-penguin-pulsar-panel-phaseB.md) | Phase B B0–B5 执行计划、范围边界、数据语义与 `B-local` gate |
| [`phaseD.md`](superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseD.md) | Phase D `PD0–PD6` 执行计划、契约冻结、local/external 证据边界 |
| [`phaseE.md`](superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md) | Phase E `E0–E3` 执行计划、性能预算、证据分层、故障/安全/发布门禁 |
| [`Phase E 下一步双审记录`](broker/reviews/2026-10-09-phase-e-next-steps/README.md) | 2026-10-09 两轮 CC／DS 冻结输入、完整意见与 Codex 裁决；R2 只接受启动 M1，不是阶段或发布放行 |
| [`retry-dlq-contract.md`](broker/retry-dlq-contract.md) | 基于本机真实运行的 retry/DLQ 观察契约 |

## 1. 当前状态总览

不再使用一个“总体约 45%”覆盖不同证据等级的工作。当前用“实现交付 / 证据状态 / 阻塞或入口”分别表达：

| 工作流 | 实现状态 | 证据状态 | 阻塞或入口 |
|---|---|---|---|
| `D0 / Stage 0` 合规与本机安全模拟 | **DELIVERED**：Task 1–5 实现、final-review remediation、ownership follow-up 与 focused evidence 已在当前工作树 | **PASS**：canonical gate、legacy probe、secure suites、full Rust/Node、UI、typecheck、build、docs、cleanup 与 hygiene 全部通过；最终 whole-branch review Ready to merge | D0 closure 已通过；下一步仍须按独立 gate 推进 Phase A，不能把本机 supplemental evidence 当作 Phase A 完成 |
| 旧 Console 控制塔 | 主要查询与 UI 已实现 | **owned debug Broker 子树11/11走查通过；完整App边界仍未验证** | 本机fixture/真实Rust IPC结果见2026-10-10 M1记录；外层认证、权限、providers、快捷键、模块恢复和凭据CRUD独立开放 |
| `Phase A` 协议与安全 | 已接入 binary auth/TLS、CA、Shared Producer、Receipt/close、Admin/binary 分离、DiscoveryStatus 与安全凭据边界 | **`A-local PASS`（macOS 本机 gate）；整体仍未通过** | 项目目标 OS 的 secure-store/TLS runtime 仍待确认；`A-external` 已按用户确认延期，等待 SRE whitelist 后补 Proxy / Lookup / SASE、目标 Broker/SDK、权限与明确目标 OS；旧 Console GUI 另行跟踪 |
| `Phase B` Observe 核心 | B0/B1/B2 数据层与 B3/B4 UI/refresh/redaction 实现已落地 | **`B-local Complete`；本机 full matrix 与双 reviewer closure 已通过** | external Broker/SDK/Proxy/Lookup/SASE/规模/网络证据仍等待 SRE whitelist；导出 UI、能力矩阵展示、历史/模板等交给 Phase D |
| `Phase C` Send Message | C0 决策、C1 prepare、C2 execute/history、Rust/IPC/UI/E2E 本机链路已实现 | **`C-local` 完成；C3 双 reviewer = `ACCEPT`；`C4 external` DEFERRED** | 真实发送、权限、Proxy/Lookup/SASE、目标版本仍依赖 SRE whitelist |
| `Phase D` Developer UX | PD0 共享 TS/Rust/SQLite environment contract 已冻结；PD1–PD5 实现、并发/脱敏/历史/曲线与 probe invalidation 补强已加入；D-R29 NFKC/TR39、ASCII/NFKC 分隔符保留、混合脚本/本地化敏感 key、Greek regression、NormalizedSensitiveKey 与 3×512 property coverage 已加入 | **`PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`（用户决定）；D-R29 local code closure 已获双 reviewer 认可：Claude `ACCEPT WITH RESERVATIONS`、DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`，均无当前 code P0/P1；full local automation matrix 当前通过；native gate、Windows runtime evidence 与 `D-external` 明确接受为未验证/延期** | `pnpm tauri dev` 已 compile/start；Computer Use 初次返回 `Computer Use requires nodeRepl.createElicitation`，重置 session 后仍返回 `Sky Computer Use native pipe is unavailable`，且 shutdown 有 `RUNTIME_NOT_INSTALLED` 环境 warning；Windows GNU `cargo check --tests` 只证明 cross-target test code/typecheck，MinGW test-link 未产出 binary；这些是已接受的证据例外，不是 runtime PASS |
| `Phase E` Performance + Release | **E0 closed / E1–E3 in progress**；M1是历史交接；当前reference模式、startup/cross-ready/post-ready采集及内容核验已集成 | **CONDITIONAL GO**；新reference r1有17/17资源快照、5/5 UI和5/5退出；idleCPU2.20%仍超预算，单次不计正式cold | 完整M2须关闭隔离、产品代表性、ready-through开销、freeze consumer及Release/security；之后进入20-run、完整App/GUI故障和E3；8h/Windows用户豁免，external延期 |

## 2. 证据分类：当前 focused evidence 与历史 full-matrix snapshot

### D0 / Task 5 closure snapshot（2026-09-18；不是 Phase B 最新计数）

以下表格保留 D0/Stage 0 当时的独立 closure 证据；其中的 Rust `390/26`、UI `19/185` 和 Node `1,884` 不是当前 Phase B 全量回归数字。Phase B 最新数字见本节后面的 B2/B3/B5 段落，避免把不同 gate 的快照合并解读。

| 项目 | 结果 | 当前证据 / 阻塞 |
|---|---|---|
| Canonical `pnpm broker:gate` | **PASS** | open capability 4 + secure auth 2；DLQ 2；run-scoped fixture 3 topics；本次 live baseline 0，cleanup 后逐项相同，残留 0；gate 具备 **gate-scope** 跨进程锁且拒绝 fixture collision；其它独立 Rust/Node broker runner 不自动共享该锁，必须按 runbook 串行 |
| Direct TLS | **PASS（D0 direct client）** | 4 passed、1 filtered；错误/无 CA 为 `Tls(`，无效 JWT 为 `AuthenticationError`，timeout 独立；cold-start rerun 由 60s/250ms bounded liveness loop 稳定等待 secure Admin HTTP response + binary TCP listener（不是 auth/TLS 证据）；**不计入 shipped binary adapter 的 Phase A gate** |
| Full Rust `cargo test` | **PASS** | 当前 run **390 passed、26 ignored**；topic-detail、console e2e、topic-list 已改为显式 run-scoped fixture，不依赖或创建 `fpms_topup` 等业务 Topic；正常 Tauri `cargo build` 通过 |
| Capability ignored | **PASS** | secure-only 串行 **2 passed、6 filtered**；cold-start rerun 由 60s/250ms bounded liveness loop 稳定等待 secure Admin HTTP response + binary TCP listener（不是 auth/TLS 证据）；Producer permission 仍明确为 not measured |
| Phase A supplemental | **PASS（A-local 组成证据）** | secure-only 串行 **16 passed、2 filtered**；auto-create、Authorization denied、Schema 不变、Partitioned 实际分区回读、run-scoped cleanup 与 Admin/binary 反向路径已有证据；不提升 Phase A 整体状态 |
| Real lifecycle gates | **PASS（macOS secure fixture）** | Shared holder、in-flight hard restart、holder SIGKILL **各 1 passed**：A 持有时 B 加入且 A 可继续发送；在途结果严格为 `UnknownOutcome`、durable Reader `0` 条；holder 后 `publishers=0`，非 force topic cleanup 通过；三项都强制 secure-only/open-only |
| Keychain focused | **PASS（macOS）** | unit **9 passed、1 ignored**；fresh macOS runtime **1 passed、315 filtered**；Linux/Windows runtime 未运行 |
| Full Node `pnpm test` | **PASS** | TAP **1,884 tests：1,876 passed、8 skipped、0 failed**；secure-only skips 不计作 secure-live evidence；secure-live 由 gate 与 secure-only suites 提供 |
| UI / browser E2E / typecheck / build | **PASS（分层）** | React/jsdom **19 files / 185 tests**；Chromium browser E2E **2 passed**（IPC stub）；`typecheck:e2e` 与 typecheck 均 0；build exit 0，只有既有 import/chunk-size warnings；真实 Tauri/WebView 仍未运行 |
| Admin REST / binary 边界 / native fuzz smoke | **PASS（本机 supplemental）** | `admin_rest 19`：四种 redirect、304、401 retry storm、server reason redaction、Content-Length/chunked/close-delimited 16 MiB 上限、single/chunked exact boundary、非法 UTF-8、path-segment 与实际 HTTP wire dot-segment；binary payload/key/properties/topic validator bounds 已测试；`stats_json`、`batch_frame`、`rest_path`、`producer_input` ASAN fuzz 各 1,000 runs 无 crash；持续 fuzz、完整资源耗尽与目标网络仍未关闭 |
| Docs contract | **PASS** | `node --test tests/broker-phase0-docs.test.mjs tests/broker-phase-a-boundary.test.mjs`：14 passed、0 failed、0 skipped；三份 current evidence 状态一致且拒绝矛盾状态 |
| Final cleanup / hygiene | **PASS（本机）** | open broker healthy、secure broker stopped；本次 gate 已确认最终 open-only；`git diff --check` 与全仓库 `cargo fmt --check` 均通过；Phase A touched Rust files 也已单独 targeted format 检查 |
| D0 closure | **PASS** | 全部 D0 closure criteria 在当前工作树通过；Phase A external/other-OS/目标版本与 GUI gate 仍独立开放 |

### 当前 Task 1–5 focused evidence

```text
cargo test --test broker_secure_tls -- --ignored --nocapture --test-threads=1  4 passed
cargo test --test broker_phase_a_binary -- --ignored --nocapture --test-threads=1  16 passed, 2 filtered
cargo test --test broker_capability_discovery -- --ignored ...                  2 passed, 6 filtered
cargo test --lib real_existing_producer_restart_has_no_implicit_resend ...       1 passed
cargo test --lib real_holder_process_is_clean_after_sigkill ...                  1 passed
cargo test --lib real_shared_producer_stays_usable... -- --ignored               1 passed
```

- `broker_secure_tls` 是 D0 direct Pulsar client 证据：它验证本机 secure fixture、正确 CA/JWT 以及 allowlisted `Tls(` / `AuthenticationError` 失败类别；本轮也验证了从 cold start 启动 secure fixture 后，测试会先以每次 probe 1–2s timeout、总计 60s/250ms bounded liveness loop 等待 Admin HTTP response + binary listener；它**不证明 shipped binary adapter** 已应用同一配置。
- `broker_phase_a_binary` 是 Phase A supplemental evidence：它通过 shipped binary adapter 的 `BinaryClientConfig` 在本机 fixture 上验证 CA、hostname、JWT、auto-create、Authorization、Schema 不变、Receipt/close 等 typed paths。另有 lifecycle gate 通过同一 production send/receipt core 验证受控 in-flight restart 和 holder process crash。它们证明本机 adapter 路径，不证明外部 QAT/SASE/Proxy、目标版本、其他 OS 或 GUI。
- `broker_capability_discovery` 把 Admin 与 binary endpoint 分开，并保持 `binary handshake reachable; Producer permission not measured`；Admin 失败时不会提前丢掉 binary 状态；secure ignored tests 含 per-probe timeout 和 bounded liveness loop，冷启动不会把 broker 尚未监听误报成 capability 失败，但实际 Admin/auth/version 断言仍由测试主体完成。

### Historical full-matrix snapshot（不是当前 closure）

以下结果来自当前 Task 1–4 closure diff 之前的较早快照，只能作为回归历史；它们不替代本轮 Phase A focused evidence：

```text
cargo test --lib --tests                         333 passed, 19 ignored
pnpm test                                        exit 0
pnpm test:ui                                     181 passed
pnpm typecheck                                   0
pnpm build                                       0
pnpm broker:gate                                 PASSED；capability 6 + DLQ 2；业务 topic 10 个、零残留
```

`pnpm broker:gate` 的 canonical runner 是 `scripts/broker-d0-gate.mjs`；旧文件名只提供历史调用兼容，不作为当前 D0 证据路径。runner 采用严格串行生命周期：open-only 四项 capability → 停 open → secure-only 两项 auth → 停 secure → 恢复并等待 open readiness → cargo/DLQ，任何时刻都不允许两个 broker 同时运行。本轮已重新执行并通过完整 live gate；当前 run 的 baseline 为 0，3 个 run-scoped fixture 已清理且最终恢复为 open-only。下面的 333/19、181、10 个业务 Topic 仅保留作历史快照，不能覆盖当前 390/26 与本轮 gate 证据。

无论 historical 或 focused evidence，都不能证明 GUI 走查、Phase A 外部 Proxy / Lookup / SASE、其他目标 OS，或 Phase C 的 external Pulsar 发送已完成；当前 `C-local` 的 `send.prepare` / `send.execute` 只具备本机 fixture/mock/stub 证据，`C4 external` 因 SRE whitelist 延期仍未运行。

## 3. 已交付的证据与实现资产

### D0 / Stage 0

- 移除连接测试中的建删 Topic 写探测；
- `/stats` 显式携带安全 Query 参数，并把实际请求范围传给 `StatsRequestScope`；
- 64-bit 计数器改为无损十进制字符串；
- `subType`、backlog 年龄、时间戳不再把确定的哨兵事实压成普通缺失；
- `read_without_ack` 不再作为生产 lib 能力暴露；
- `docs/api-allowlist.md` 建立源码真实调用清单；
- 本机 secure broker 具备 JWT + TLS 模拟所需的配置资产。
- capability discovery 将两个事实分开表达：`binary handshake reachable; Producer permission not measured`，不会从握手成功推断 Producer 授权。

这些实现结论必须与 runtime evidence 分开。`broker_secure_tls` 的 direct Pulsar client 证据只证明本机 fixture 与基础依赖，**不证明 shipped binary adapter**；Phase A 的 `broker_phase_a_binary` 和 real lifecycle gates 才提供本机 shipped-adapter evidence。Task 5 的完整矩阵现已关闭 D0，但 Phase A 的外部、其他 OS/目标版本与 GUI gate 仍未关闭。

### 旧 Console 控制塔

已实现的观察链路包括：Tenant → Namespace → Topic → Subscription → Consumer，以及 Overview 异常面板。它的关键价值是把 Pulsar 的哨兵值与真实缺失分开：

| 字段 | Pulsar 哨兵/形状 | 当前领域类型 |
|---|---|---|
| `oldestBacklogMessageAgeSeconds` | `-1` 表示从未有过 backlog | `BacklogAge` |
| `lastAckedTimestamp` / `lastConsumedTimestamp` | `0` 表示从未发生 | `ConsumerTimestamp` |
| `subscriptions[].type` | `"None"` 表示未设置 | `SubscriptionType` |

仍未关闭的是人工 GUI gate；自动化测试绿不能替代桌面应用能启动、能导航、能渲染真实数据的证据。

## 4. 当前产品路线

### Phase A —— 协议与安全验证

**当前结论：`A-local PASS`；`A-external DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）`，整体 gate 仍是 NOT PASSED。**

当前采用两个 gate：

| Gate | 当前状态 | 关闭含义 |
|---|---|---|
| `A-local` | **PASS（本机）** | 关闭本地协议、安全、错误分类、adapter 一次发送和回收门禁；允许进入 Phase B 实现/验证 |
| `A-external` | `DEFERRED（Blocked/Not run；等待 SRE whitelist，用户已知悉）` | 关闭公司 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS 的兼容性；在它关闭前不能宣称真实环境 ready |

只有两个 gate 都通过，Phase A 才能标记 `Complete`。`A-local PASS / A-external DEFERRED（Blocked/Not run）` 仍然是整体 `NOT PASSED`；延期不等于通过。

其中 `broker_phase_a_binary` 提供的是 shipped binary adapter 的本机 supplemental evidence，和 lifecycle、keychain、full-matrix、canonical gate 一起构成 `A-local PASS`；它们仍不等于 A-external 或 Phase A overall 完成。

详细规格 §19 的测试层不能由上述摘要推断为全部通过：`pnpm test:e2e` 是真实 Chromium + in-memory IPC stub 的浏览器流程证据，不是 live Pulsar 或 Tauri native WebView 证据；property-based 层已有 fast-check 250/500/300/300 次、Rust security/path property、Admin adversarial HTTP harness、binary input bounds、4 个 ASAN native fuzz smoke target 与 256 KiB JSON/payload parser 证据，另有 10,000-topic 本机合成性能预算，但持续 fuzz/corpus 回归、完整大小/资源限制、query/body 参数注入、真实 Broker 性能/耐久、发布回归以及未列入 A-local 的 SAFE/DATA/SEND/SEC 条目，仍分别保持 `not run`、`partial` 或 `A-external blocked`。具体条目映射见 [`Phase A 执行计划`](superpowers/plans/2026-09-17-penguin-pulsar-panel-phaseA.md) §3.1。

ignored/skipped 也单独审计：Rust 的 26 个 `#[ignore]` 全部是 secure fixture、fault、lifecycle 或 macOS Keychain runtime 的显式前置条件；Node 的 8 个 skip 分别是 secure fixture/D0 simulator 缺失、未构建 artifact、暂未启用的 Vault 加密 push，均带具体 reason。它们不被摘要自动当作 Phase A overall 通过。

入口是 D0 实现资产 + 本机 JWT/TLS rig。现在 shipped binary adapter 已通过 `BinaryClientConfig` 统一应用 auth、CA、hostname verification、超时和 retry policy；能力探针只做 Admin REST 与 binary handshake，不发送消息、不创建 Topic/Producer/Reader/Consumer/Subscription。

| 能力 | 当前状态 |
|---|---|
| TLS CA、证书链、hostname 校验 | shipped binary adapter：正确 CA、错误 CA、可达但不在 SAN 的 hostname 均已在本机 secure fixture 验证 |
| JWT 无效/过期 token | 本机 secure fixture 已验证并分类为 Authentication，不回显 token |
| `jwt + pulsar://` 策略 | **已固定并测试**：binary JWT + `pulsar://` 直接拒绝；Admin JWT 仅允许 HTTPS，只有不依赖 DNS 的 literal loopback IP 才可使用 HTTP；`localhost`、`localhost.`、远端 hostname、IPv4 尾点与 IPv4-mapped IPv6 的 HTTP 均拒绝，IPv4/IPv6 literal loopback 通过 |
| Proxy、Lookup、SASE 通路 | **`A-external DEFERRED（Blocked/Not run）`**；等待 SRE whitelist 后，再提供公司批准的受控环境、目标 URL/权限和网络资料 |
| Partitioned Topic 与 Topic 已存在检查 | 本机已验证对已存在 2-partition Topic 发送；不存在 topic 不自动创建且 topic residue 为零 |
| Shared Producer 不驱逐已有 Producer | fake peer 同时 publishers、access mode 0 与 receipt 通过；真实 holder process 已证明已有 Producer 建立后可被 SIGKILL 回收且无 publisher/topic/data residue |
| Authorization denied | secure fixture live 已验证进入 `Authorization`/Rejected，不泛化为 `UnknownOutcome` |
| Key / Properties / Raw 字节语义 | 本机端到端已验证；Reader 只存在于测试夹具，不在 shipped adapter |
| Raw send to Schema topic | live test 已验证发送尝试前后 Schema snapshot 不变；adapter API 仍只接受 Raw bytes |
| Schema 编码 | adapter API 只接受 Raw bytes，不接受 Schema 参数；Schema encoding 明确留给后续阶段，不会静默换编码 |
| Receipt / Timeout / `UnknownOutcome` | secure 成功 Receipt、Authorization 拒绝、fake peer response-loss/timeout/close-failure、断开分类和单次 Send 已验证；真实 Broker pause-before-send + hard restart 的 production send/receipt core 得到 `UnknownOutcome`，durable Reader 回读 `0` 条 |
| Reconnect、Close、无隐式 Consumer | bounded connection retry、显式 close、fake cancellation/close-failure、无 Consumer 边界、secure fixture restart 后新连接与真实已有 Producer in-flight hard restart/process-crash 已验证；durable Reader 未见重复或残留消息 |
| Admin 与 binary 独立状态 | Admin 成功/binary 失败、Admin 失败/binary 成功和双失败均保留 endpoint evidence 与 `DiscoveryStatus` |
| 凭据保护 | DTO/日志/URL 不携带 token；unit migration/delete-failure/retry 与 macOS fresh runtime 已验证；Linux/Windows runtime 未运行 |
| 错误分类 | invalid/expired JWT、Authorization live、TLS/Timeout/UnknownOutcome fake、good JWT + non-auth unit 反向分类已验证；目标环境错误形状未运行 |

完整矩阵和执行顺序见 [`Phase A 执行计划`](superpowers/plans/2026-09-17-penguin-pulsar-panel-phaseA.md)。`A-local` 已关闭本机 gate；`A-external` 当前因 SRE whitelist 延期，在 Proxy/Lookup/SASE、目标 Broker/SDK、目标 OS 项关闭前，不能把本阶段写成完成。

### Phase B —— Observe 核心补齐（`B-local Complete`；external matrix 仍 deferred）

Phase B 的 B0–B4 实现与 focused evidence 已完成；B5 的 workspace 全量组合 gate、ignored/external 审计、evidence matrix 和 Phase D handoff 也已完成。因此当前准确状态是 **`B-local Complete`**。这表示本机 Rust/TS/IPC/UI/Chromium stub/allowlist/No Consumer 证据闭合，不表示真实目标 Broker ready 或 production-ready。旧 Console 的 Topics、Subscription、Consumer、Overview 只是可复用资产，不是 Phase B 的替代证据。

B2 的本机 evidence：Rust/TS 使用同一 `tests/fixtures/broker/topic-folding-parity.json`；Rust `cargo test --manifest-path src-tauri/Cargo.toml` 本轮为 `449 passed / 26 ignored`；Node full test exit 0；UI、typecheck、build、docs/static、partition coverage、cache isolation 和 `git diff --check` 均通过。Rust 的 ignored 项是 secure Pulsar/lifecycle/keychain 等明确前置条件，不升级成 external 绿色证据。所有 fixture/mock/localhost 证据仍是本机证据，不能推导 production readiness。

B2 reviewer 状态：DeepSeek 首轮曾为 `CONDITIONAL`，要求补齐 coverage 分母语义、ignored/external 边界和 Rust/TS parity；修复后 follow-up 为 `ACCEPT`。Claude Code 首轮指出 B4 network rejection 测试缺口；补齐测试及 paused/redaction/environment 修复后 follow-up 为 `ACCEPT`。两者均为 scoped code/doc review，不是 external Broker 运行证据。

B3 evidence：Observe sections 组件测试 `18/18`；本轮相关 hook/component/polling/diagnostic/environment focused tests `121/121`；UI 全量 `23 files / 260 tests`；真实 Chromium + in-memory IPC stub `2/2`；e2e typecheck、contract package build 和 workspace build 通过。浏览器断言了 Producers、Partitions、Schema、Namespace Policies、coverage/source 展示，并确认只调用 `broker_get_topic_detail_observe`，没有 Consumer/Reader/写路径。

B4 evidence：`useTopicDetail` 覆盖 pause/resume、同 Topic error envelope/network rejection、首次 reject、paused manual rejection、Topic/environment 切换、旧 Topic 与旧同 Topic late response；本轮又覆盖 Schema/Policies 五分钟缓存、手动强制刷新、Partitions 按需打开、初始/自动/手动入口的 401/403 stop、429 backoff，以及隐藏/离线逻辑失效。TopicDetailPanel 覆盖 paused sample time、non-persistent domain 与缺失字段 Unknown；`phase-b-topic-v1` diagnostic summary 只保留 identity/envelope/Observe status，warning/reason 覆盖 URL、Authorization/Bearer、Basic、Cookie、token/api-key、ws/wss、host:port、IPv6 和 bare JWT redaction。暂停/恢复、诊断和 UI 证据仍属于本机测试，不是 external evidence。

B1 和 B2 的所有 fixture 都是 `synthetic-unverified` 或本机 fixture。真实 Broker/SDK/Proxy 的路径、版本、权限、响应 shape 和规模预算仍为 `EXTERNAL_DEFERRED（Blocked/Not run；等待 SRE whitelist）`，不能从 B-local 证据推导 production readiness。

#### Phase B §15.2 本机调度闭环

- Schema / Policies：Topic Detail 首次打开时请求；同一 Topic/environment 的 slow Observe sections 在本机缓存 5 分钟，手动 `Refresh` 强制重新读取。一次失败的 tagged status 也会保留其明确状态；需要立即重试时使用手动 Refresh。
- Partitions：默认不请求 partition metadata 或 per-partition stats；只有打开 Partitions view 才请求，切换 Topic 或关闭 detail 会重置按需状态。
- 轮询预算：Topic Detail、Topology、Topic List 共用模块级 FIFO `withBrokerPollingSlot`，最多 4 个并发 IPC read slot；这是 WebView→Rust IPC 层的本机预算，不等价于已证明 Rust 内部每个 HTTP Admin 请求的精确并发数。
- 失败调度：401/403 在首次、自动、手动和 resume 路径均停止对应 Topic Detail、Topic List 或 tenant/namespace chain 的后续自动轮询；Topic Detail/Topic List 的 stop 响应会立即使 scheduler epoch 失效，Topology 则用 tenant/namespace 独立 latch 和 timer guard 阻止被停止链路的下一次读取。auth stop 后的分页/Partitions 按需读取也保持 stopped；显式 Refresh 或 Topic Detail 的 Resume 是恢复入口，三个 surface 的 auth latch 独立清除。429/503/TIMEOUT 进入带 jitter、总上限 5 分钟的指数退避。隐藏/离线时 request sequence 使在途响应逻辑失效，恢复后重新取样，但 Tauri `invoke` 当前没有 `AbortSignal`，因此这不是 transport-level abort。
- slow section 的单节失败状态会随 slow Observe snapshot 一起缓存五分钟，避免失败时反复打 Broker；手动 Refresh 是明确的强制重取入口。被逻辑失效的在途 IPC 仍会占用 slot，直到 Tauri invoke 返回；这不被写成底层 HTTP 已取消。

本阶段保留：Producers 只读视图、分区下钻 / `partitioned-stats`、persistent/non-persistent 识别、Schema 最新版本和 Policies 的最低限度只读契约/基础展示、`pause` / `stale` / `partial` / `notRequested` 语义，以及 capability probe 和诊断 redaction 的底层契约。Phase D 再承接能力矩阵展示、脱敏诊断导出 UI、Schema/Policies 版本 diff 与字段解释、历史/回放、快捷键、Payload 模板和短期曲线。

执行顺序固定为 [`Phase B 执行计划`](superpowers/plans/2026-09-18-penguin-pulsar-panel-phaseB.md) 的 B0–B5：B0 已固定状态语义、allowlist、环境/缓存 identity 和 No Consumer 边界；B1 已接入并验证 Admin REST 只读 adapter；B2 shared parity、B3/B4 focused evidence、B5 full matrix 和双 reviewer closure 均已完成。下一步不再是 Phase B 本机补漏，而是保留 external deferred 边界并进入 Phase C 前的发送范围/凭据决策；Phase D handoff 已固定。

Phase B kickoff 仍必须带着这些约束：`A-external` 延期/未通过前不得声明真实环境 ready；本机 fixture、mock 或 IPC stub 只能形成 `B-local` 证据；`broker_secure_tls` 不得作为 shipped-adapter 证据；组件测试不能代替真实浏览器、属性/模糊、性能/耐久和发布回归；旧 Console 11 步 GUI 走查仍是独立未关闭项。外部 Pulsar 继续因 SRE whitelist 保持 `DEFERRED（Blocked/Not run）`，不在本轮尝试连接。

`excludePublishers` / `excludeConsumers` 必须和 DTO/UI 的 `notRequested` 语义一起落地；不能把“没有请求”渲染成“Broker 确认没有”。`BacklogOlderThanThreshold` 目前因 `getEarliestTimeInBacklog=false` 只能诚实显示“无法判定”，是否增加按需读取动作仍是待决定项。

### Phase C —— Send Message

目标状态机：

```text
Draft → Validated → AwaitingConfirmation → Sending
                                      ↘ Accepted
                                      ↘ Rejected
                                      ↘ CancelledBeforeSend
                                      ↘ UnknownOutcome
```

硬约束：只用 Shared Producer；Topic 必须已存在；Rust 可信层生成一次性 confirmation token；确认后冻结最终字节；超时进入 `UnknownOutcome`，禁止自动重发；默认单条、单连接每秒 1 条、每 Topic 并发 1。

**当前状态：`C-local complete / C4 external deferred`。** 本机已经有 `broker_send_prepare`、`broker_send_execute`、cancel/history、Rust-owned confirmation、topic/latest-schema raw guard 与 Send UI；CC 与 DS 的独立终审均为 `ACCEPT`，这不代表真实 Broker 发送已验证。

Phase C 的进入条件不是“`produce_one` 已经存在”，而是 A-local 的 binary auth/TLS、错误分类、receipt/timeout、Rejected/UnknownOutcome 和回收证据，Phase B 的 Topic/Schema/权限观察，以及发送范围、凭据、审计/历史和 token 生命周期决策都已闭合。A-external 当前因 SRE whitelist 延期，仍决定真实环境发送和 production-ready 声明。

#### Phase C 启动评审（2026-09-19）

Claude Code 与 DeepSeek 的启动评审曾分别给出 **`CONDITIONAL GO`**；实现完成后的第二轮只读、独立 C-local 终审均给出 **`ACCEPT`**，因此 C3 local 已关闭：

- 允许现在开始：C0 决策/契约冻结，以及不产生发送副作用的本机准备工作。
- 在 C0 决策关闭前，不打开真实 `send.execute`，不建立可触达 external Pulsar 的发送入口。
- SRE whitelist 到位前，真实 Broker 的 Accepted / Rejected / `UnknownOutcome`、Proxy / Lookup / SASE、目标权限和目标版本仍属于 `EXTERNAL_DEFERRED（Blocked/Not run）`。
- reviewer 输出是计划评审证据，不是代码、设备运行或 external Pulsar 证据；本节不把 `CONDITIONAL GO` 写成 Phase C 完成。

#### Phase C 建议拆分与门禁

| 子阶段 | 范围与交付物 | 关闭条件 |
|---|---|---|
| `C0` | 冻结发送 Topic/Namespace allowlist、Observe/Produce 凭据模型、禁止自动创建策略、审计/历史字段、confirmation token 的一次性/TTL/重启语义、Exclusive Producer 冲突分类、SDK retry/timeout/batching 策略 | 决策记录完成；发送范围不是“所有可发现 Topic”的隐式放行；双 reviewer 已指出的 P0/P1 安全边界没有未决项 |
| `C1` | 实现 `send.prepare` 的 Rust/IPC/UI 契约和本地校验；生成内容指纹和 Rust-side confirmation token；不创建 Producer、不发送、不调用 Consumer | fake/mock 证明 prepare 零发送副作用；token 绑定字段完整、过期和重放拒绝 |
| `C2` | mock/fake peer 下实现 `send.execute` 状态机、字节冻结、Accepted/Rejected/CancelledBeforeSend/`UnknownOutcome`、限流和审计写入 | 所有合法/非法状态转移有测试；响应丢失/timeout 只产生一次发送尝试并进入 `UnknownOutcome`，不自动重发 |
| `C3` | C-local Rust/IPC/UI/浏览器 stub/full matrix 收口；真实发送路径保持默认不可达；建立 C-external runbook | C-local evidence matrix 完成；本机 fixture/mock/IPC stub 明确标记为 local；external gate 仍单独记录 |
| `C4` | SRE whitelist 后的 external Pulsar 验证：隔离 Topic、最小 Produce 权限、目标 Broker/SDK、Proxy/Lookup/SASE、真实错误和回收证据 | `A-external PASS`、SRE 配置确认、隔离资源批准、真实 evidence 完整；否则保持 `DEFERRED` |

Phase C 当前已完成 C0、C1、C2、C3 local；C4 不得因本机 mock、fixture、IPC stub 或 `produce_one` 通过而提前标记完成。

#### Phase C 本机 evidence（2026-09-19）

- Rust full matrix：`rtk cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast` → **476 passed / 26 ignored**；`broker:gate` canonical local fixture gate → **PASSED**。
- Node/full UI：`rtk pnpm test` → **exit 0**；`rtk pnpm test:ui` → **25 files / 268 tests passed**；`rtk pnpm typecheck` 与 `rtk pnpm typecheck:e2e` → **PASS**。
- Browser/build/hygiene：`rtk pnpm test:e2e` → **4 passed**（Chromium + in-memory IPC stub，含 accepted 与 unknown terminal）；`rtk pnpm build`、Rust fmt check、`rtk git diff --check` → **PASS**。
- 这些是 `C-local` 证据：浏览器 IPC stub、local Pulsar fixture 和 fake/fixture peer 不能替代 live external Pulsar、目标 Broker/SDK、Proxy/Lookup/SASE、真实 ACL 或 SRE whitelist。
- 机器可读 manifest：[`Phase C local evidence`](superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseC-evidence.json)。当前 `claudeCode` 与 `deepSeek` reviewer 状态均为 `ACCEPT`，C3 local 已关闭。

### Phase D —— Developer UX

**当前状态：`PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS`（用户于 2026-09-20 明确决定通过）；`D-local` 已有完整本机实现与测试证据。本轮完成 D-R29 Unicode sensitive-key hardening；双 reviewer 最新结果为 Claude `ACCEPT WITH RESERVATIONS`、DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`，均无当前 code P0/P1。`NormalizedSensitiveKey`、完整 finite-alias coverage、benign multi-script boundary、camel token-list 与 3×512 properties 已验证。native Tauri walkthrough、Windows runtime evidence 与 `D-external` 仍未验证/延期，但已作为本阶段的明确环境例外接受，不表示 runtime 已通过。**

2026-09-19–20 的评审一致认为可以不等待 C4 先做 `D-local`，并要求 local fixture、mock、IPC stub、Chromium E2E 与 external Pulsar 证据分开记录。D-R29 当前双 reviewer 结果为 Claude `ACCEPT WITH RESERVATIONS`、DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`，均无当前 code P0/P1；separator、混合脚本 boundary、localized alias、property 与 normalized-helper contract follow-up 已在最终代码中补齐。所有 reviewer 都保留 native Tauri walkthrough、Windows runtime 与 external Pulsar 的证据边界；D-R29 之前的 Claude timeout 不作为 acceptance。Claude 另指出 `properties` 过度丢弃的 P2，现已改为保留普通 metadata 并递归过滤嵌套 secret。C4 仍是 `D-external`、真实环境 ready 和 production-ready 声明的前置。

Phase D 使用 [`Phase D 执行计划`](superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseD.md) 的 `PD0–PD6` 命名，避免和已有 `D0 / Stage 0` 混淆。PD0 的共享契约冻结已完成；后续实现证据仍必须逐个 gate 关闭，不能因为代码已存在就跳过 native/full-matrix/reviewer 门禁。

PD0 至少要冻结：environment identity、capability 的 measured/not-measured/unsupported/forbidden/unknown 语义、Schema/Policies 的来源层级与可用性状态、diagnostic export 的最终 redaction 边界、Template 的 environment/Topic/Schema 重新校验、只读 Replay 定义，以及短期曲线的 gap/reset 语义。不得把 Policies 的来源层级和可用性状态未经定义地压成“六态/七态”。

2026-09-19–20 的 PD0 已加入 [`broker-phase-d-contract.test.ts`](../src/lib/__tests__/broker-phase-d-contract.test.ts) 和 [`broker-phase-d.ts`](../src/lib/broker-phase-d.ts)：环境 fingerprint/config version、能力证据状态、Policy scope/availability、Schema diff、Template drift validation、曲线 gap/baseline reset，以及未测量/失败 probe 的边界共 **13 tests passed**。`BrokerEnvironmentKind`、稳定 fingerprint 已提升到共享 TS/Rust/SQLite 边界；旧数据库有 idempotent migration；probe runtime update 使用 `config_version` 的 SQL 原子 predicate；证据清单见 [`Phase D local evidence`](superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseD-evidence.json)。

#### Phase D 当前 local evidence（2026-09-20）

> 当前权威回归基线是本节末尾的 **post-D-R29 + Phase E follow-up matrix**：UI **30 files / 346 tests passed**、Topics wiring **21 tests passed**、TS diagnostics **50 tests passed**、Rust **518 passed / 26 ignored / 14 suites**、Chromium E2E **6/6 passed**。本节中较早出现的 `343/19/48`、`512`、`513`、`514`、`345/20/5` 以及旧 timing 仅保留为历史快照，不得解读为最新结果。

- `PD0`：共享 connection contract、environment kind/fingerprint、SQLite migration、contract tests 已通过；Rust probe output 不会改变稳定 environment fingerprint。
- `PD1`：Capability Matrix、Schema diff、Policies 的 scope/availability 展示已接入；focused matrix 包含 Developer/Observe UI。
- `PD2`：TypeScript safe diagnostic document、Rust raw bytes/depth/node preflight + post-parse node/output bounds、delimiter-underflow rejection、最终递归 redaction、sensitive-key boundary、共享 TS/Rust expected corpus、JSON/Markdown 写文件、command-level finalize、独立 preview request、preview/write byte parity、Rust-owned save dialog/path/symlink boundary、Unix 逐级 `openat(O_NOFOLLOW)` 和 Tauri save permission 已接入；Rust developer tests 当前 **38 passed**，Topics wiring **21 passed**，TS diagnostics suite **50 passed**，并覆盖 write/sync fault injection、timestamp false-positive、macOS `/tmp` alias、FIFO regular-file guard、existing-file `0600` tightening、object-key redaction、NFKC/TR39 confusable skeleton、ASCII fast path、混合脚本/本地化 key 反例、完整 localized alias coverage、benign non-Latin boundaries、三组 512-case normalization/tokenizer properties、dynamic Markdown fence、preview-before-save、format gating、cancel/native cancel/rejection、identity mismatch/config revision invalidation/stale response、connection identity invalidation、renderer-contract-version identity/document 两分支以及拒绝 export-only preview 字段。前端不会把 payload/raw/secret-bearing fields 交给导出边界，普通 properties metadata 会保留并递归过滤嵌套 secret。`phase-d-preview-ipc.json` 由 TS payload test 与 Rust serde/command test 同时消费，Rust preview 与 writer 共享同一 renderer。Unix path 的父目录 fd replacement TOCTOU、真实 Markdown renderer、Windows runtime/junction/reparse 证明仍是明确 residual；统计范围/时间/积压/实例/错误/版本 summary 已进入本机 export summary，但 native/external 仍未验证。Windows 已通过 GNU target 的 `cargo check --tests`（含 test code/typecheck）；依赖 Unix execute-bit fixture 的 runtime tests 在 Windows 显式 ignore，macOS MinGW `cargo test --no-run` 又受 `export ordinal too large` linker 限制，因而仍不能宣称 Windows runtime 或跨平台等价。
- `PD3`：environment-scoped template persistence（50 条上限、256 KiB payload 上限）、apply 前 environment/Topic/Schema/encoding 重新 observe 校验、metadata-only send history、fingerprint filter、late-response generation guard 和只读 history view 已接入；template/send focused tests 在本轮 matrix 通过。
- `PD4`：快捷键冲突规则与数字页签导航已接入；输入框、contenteditable 和 modifier shortcut 不会被抢占。native Tauri 走查仍未完成。
- `PD5`：短期 metric sample 有 bounded window；gap 使用明确的两倍 cadence threshold，counter baseline reset、stale quality、environment switch 明确标记；曲线对非 live sample 使用独立 segment/marker，不补零、不插值。曲线与 contract focused tests 已通过。
- `PD1–PD5` 的 environment/probe closure 还补上了：环境 URL/auth/TLS/环境类别变化，以及 credential rotation，都必须清空旧 capability runtime；仅 display-name/color edit 才保留原 probe。renderer 对 unknown/no-current-check 另有 fail-safe guard。
- pre-D-R28 historical focused matrix：Phase D 核心 contract/topology 定向测试 **3 files / 49 passed**；新增回归明确证明 stale tenant 与 namespace in-flight 并存时，状态为 `loading` 且 `subjects` 为 `namespaces`；也保留 stale-only 的 `subjects: ["tenants"]` 反向断言；Phase D 相关 Node/docs/property 子集 **41/41 passed**；此前 UI full run **30 files / 343 passed**；当前权威结果见下方 post-D-R28 matrix（Vitest command duration 8.99 秒；jsdom tracked 28.90 秒）。此前 318 tests 的 JSON timing distribution 仅作为历史单次观察，不再冒充当前测试分布；它不是长期阈值。不需要逐字符语义的 UI 输入测试改为真实 paste event helper。共享 TS/Rust redaction corpus 为 **25 exact-expected cases**，额外覆盖 URL 紧邻中文、Bearer 紧邻中文、Unicode 前后缀、NBSP、ASCII case-folding lookalike 反例和 rule-ordering 边界；共享 Phase D preview IPC fixture 由 TS payload 与 Rust serde 同时消费。历史串行 Rust 全量复核：**512 passed / 26 ignored / 14 suites**（退出 0，4.72 秒）；developer focused **32 passed**。fresh 全仓库 `pnpm test` 经 `rtk test pnpm test` 串行 wrapper 最终退出 **0**；其中一次初次全量运行出现既有 MCP stdio `initialize` 2 秒启动超时，单测重跑通过后再次串行全量通过，不计为最终失败。`pnpm typecheck`、`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check`、Windows GNU `cargo check --tests` 均通过。fresh `pnpm build` **exit 0**：Vite 转换 3101 modules，**built in 28.80s**，仅有既有 dynamic/static import 与 chunk size warnings。fresh `pnpm test:e2e` **5/5 passed in 5.0s**；串行 `pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、最终 open-only、zero residue。以上均为本机 evidence，不是实际 Tauri WebView、Windows runtime 或 external Pulsar evidence。
- native `pnpm tauri dev` 已完成 Rust compile/start，但 Computer Use 初次返回 `Computer Use requires nodeRepl.createElicitation`，重置 session 后仍返回 `Sky Computer Use native pipe is unavailable`，无法实际操作窗口/save dialog/shortcut；停止时另记录 `RUNTIME_NOT_INSTALLED` 环境 warning。因此 native gate 是 **OPEN / ENVIRONMENT-BLOCKED**，不能写成 PASS。
- PD6 toolchain audit（2026-09-20）：本机没有 `tauri-driver`、WebDriver/Appium、XCTest harness、Wine 或 `cargo-xwin`；`xcrun --find xctest` 也不可用。Playwright 明确是 headless Chromium + in-memory IPC fixture，不能替代真实 Tauri WebView/save dialog/shortcut；因此没有可安全关闭 native gate 的本机替代路径。本审计未修改源码、未把 cross-compile 或 fixture 证据升级成 runtime PASS。
- reviewer 状态：本轮 Claude 修复前发现 preview IPC P0（已由独立 `DiagnosticPreviewRequest` + shared fixture 修复）；最新 D-R29 follow-up 复审为 Claude `ACCEPT WITH RESERVATIONS`、DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`，均无当前 code P0/P1。`NormalizedSensitiveKey`、完整 alias/benign boundary、camel token-list、fast-path parity 与 3×512 properties 已补齐；Rust full matrix 为 **518/26**、developer focused **38**。D-R29 之前的 endpoint retry timeout 与 Claude timeout 没有有效 stdout/verdict，均不算 acceptance。此前 DeepSeek 的一次“未看到源码”保留意见已用精确代码/测试证据复核，不能把环境缺失升级为 code reject。D-R18、D-R22、D-R23、D-R24、D-R25、D-R26、D-R29 已在本机/local scope 完成相应实现与测试，但 reviewer 未代替实际 native/external/Windows runtime 证据；native Tauri walkthrough、Windows runtime 与 external Pulsar 仍是独立 evidence gate，故仍不把 Phase D 标记为无保留 closure。
- 本轮明确的 review follow-up：`D-R1` fresh serial full Node exit 0 已关闭；`D-R2` 核心 bounds 已关闭但 parser residual 记录于 `D-R12`；`D-R3` notMeasured 映射已关闭；`D-R4` stale UI 已关闭；`D-R5` native walkthrough 环境阻塞；`D-R6` external Pulsar/SRE whitelist 延期；`D-R7` Unix/macOS local boundary 已关闭，Windows runtime evidence 开放；`D-R8` test semantics 已关闭但可做 build-time gating；`D-R9` reason precedence regression 已关闭；`D-R10` reviewed scope 已关闭；`D-R11` 当前 timing evidence 已关闭但只是单次观察；`D-R12` core 已关闭但保留 parser residual；`D-R13` subjects contract 与 neutral wording 已有双层 regression coverage 并关闭；`D-R14` sensitive-key boundary 已修复并有 Rust regression coverage；`D-R15` loading-over-stale precedence 已关闭；`D-R16` properties metadata preservation 已关闭；`D-R17` write/sync fault injection 已关闭；`D-R18` TS/Rust leading/trailing Unicode boundary parity 已关闭；`D-R19` canonical parent resolution 已关闭；`D-R20` FIFO regular-file guard 已关闭；`D-R21` existing-file mode tightening 已关闭；`D-R23` shared Rust preview/save renderer 与 format gate 已关闭（native walkthrough 仍开）；`D-R24` local stats/backlog/instances/errors/versions summary 已关闭；`D-R25` code/reviewer scope 已关闭（native/Windows/external 仍开）；`D-R26` preview IPC request-shape P0 已关闭；`D-R29` NFKC + segmented TR39、ASCII/NFKC separator preservation、mixed camel boundary 与常见 localized aliases 已关闭-本地；此前 DeepSeek 初审的保留意见已由后续复审关闭，当前 DeepSeek 为 `PASS WITH OPEN ENVIRONMENT GATES`；剩余是有限 alias scope 与独立 native/Windows/external evidence，不把 Claude timeout 当 acceptance。
- 本轮补充关闭：`D-R15` loading-over-stale precedence、`D-R16` safe `properties` preservation、`D-R22` ASCII case-folding parity、object-key redaction 和 dynamic Markdown fence；`D-R18` 进一步统一 TS/Rust 的 Unicode 前后缀 token 边界，shared corpus 现在是 25 个 exact-expected cases；`D-R29` 以 NFKC + 分段 TR39 skeleton 覆盖非 ASCII sensitive-key，保留 ASCII/NFKC 后分隔符语义，并补 mixed camel boundary、常见本地化 key 与 idempotence property。Rust saved Markdown 与 TS renderer artifact divergence 仍记录为后续 P2 hardening，不伪装成已验证 closure；TS 只负责 diagnostic text corpus，object-key redaction 的可信边界明确由 Rust 承担，不虚构不存在的 TS object-key parity。
- `D-R22` 已加入 review follow-up 清单并在当前 Unix/local scope 关闭；它不关闭非 ASCII homoglyph sensitive-key、Rust saved Markdown 与 TS renderer artifact divergence、Windows/native/external 等 residual。
- `D-R23` 已关闭 webview 层的 preview-before-save 缺口，并改为 Rust authoritative preview/save renderer：预览默认是已脱敏 Markdown，可切换 JSON；只有明确点击当前对应格式的保存按钮后才调用 native export IPC；shared Rust parity test 断言 preview 与写盘 bytes 一致。它不等于真实 Tauri save dialog walkthrough。
- `D-R24` 的 local product-conformance gap 已关闭：导出 summary 已覆盖统计范围、时间、积压、实例数量、错误与版本信息，并保留 `partial`/`unknown`/`notRequested`/`notApplicable` 语义；`diagnostics.export` 仍不能因此宣称 native/Windows/external 完成。
- 上一轮 Claude/DeepSeek 指出的 preview feedback、显式 format、Dialog modal/focus、stale preview invalidation、renderer-contract-version 两分支与 cancel/rejection 测试缺口，本轮已在本机实现并由 **20 个 Topics wiring tests**、broker client IPC test、shared TS/Rust fixture 覆盖；Claude 修复后为 `ACCEPT`、DeepSeek 为 `ACCEPT WITH RESERVATIONS`，但 native/Windows/external 证据仍未关闭，因此不把整体 Phase D 升级为无保留 closure。
- DeepSeek 对 array redaction propagation、Topics stale detail/loading wording 和 metric reset 的部分担忧，目前没有被现有 source/test 复现为新的 P0；Windows runtime/reparse/TOCTOU 保留为 P1 evidence gate，不写成已关闭。
- post-helper verification（2026-09-20）：Rust 全量 **512 passed / 26 ignored / 14 suites，5.36s**；`pnpm typecheck`、diagnostics focused **49 passed**、全仓库 `pnpm test` 最终 **exit 0**；Chromium E2E **5/5 passed，2.8s**；`pnpm build` **exit 0，3101 modules，35.11s**，只有既有 chunk/import warnings；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、open-only、zero residue。第一次全仓库 Node run 因临时磁盘 `ENOSPC` 级联失败，清理本次生成的 3 个 `pengvi-sandbox-*` 临时目录后重跑成功；这次环境失败不计入最终代码失败。
- pre-D-R27 post-version UI rerun（2026-09-20）：**30 files / 344 passed，6.72s command duration；jsdom tracked 19.83s**；Topics wiring **20 passed**，diagnostics **49 passed**。新增 renderer-contract-version stale-preview regression 已通过；这组数字是 D-R27 前的历史 snapshot；当前 345/50 结果见下方 identity-branch hardening 记录。
- post-version final native-boundary-adjacent checks：Rust fixture rerun **512 passed / 26 ignored / 14 suites，5.80s**；current `pnpm build` **exit 0，3101 modules，31.30s**，current Chromium E2E **5/5 passed，2.8s**。Build warnings remain the existing dynamic/static import and chunk-size warnings only；native Tauri walkthrough is still not claimed.
- post-version reviewer closure：Claude 与 DeepSeek 针对 `sanitizer-1-limits-1` contract version、stale-preview fail-closed、Windows helper/test gate 与 partition evidence 均为 **`ACCEPT WITH RESERVATIONS`，无 P0**；共享 fixture 已显式断言 `exportVersion`，renderer version 由命名的 sanitizer/limits 常量组成；保留项是 native/Windows/external 未运行；prepared identity/document version 两条分支已由 D-R27 纯契约测试关闭，不是当前代码 reject。
- identity-branch hardening（2026-09-20）：新增 `isCurrentPhaseDDiagnosticPreviewVersion` 纯契约函数，分别覆盖 identity version 与 document version 的 current/stale 组合；当前 UI 全量 **30 files / 345 passed**，diagnostics **50 passed**，三文件 focused **76 passed**，`pnpm typecheck` 通过。该改动关闭 reviewer 提出的分支断言 P2，不改变 native/Windows/external evidence gate。
- previous full local matrix after D-R27（2026-09-20）：full `pnpm test` 串行 exit **0**；Rust **512 passed / 26 ignored / 14 suites，4.42s**（temporary target，验证后已删除）；Chromium E2E **5/5 passed，4.4s**；`pnpm build` **exit 0，3101 modules，47.14s**；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、open-only、zero residue；`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check` 通过。Build 仅保留既有 dynamic/static import 与 chunk-size warnings；这些仍是本机/fixture 证据，不替代 native Tauri、Windows runtime 或 external Pulsar gate。
- current Rust contract hardening after D-R28（2026-09-20）：temporary-target full Rust matrix **513 passed / 26 ignored / 14 suites，3.79s**；新增 preview IPC strict-shape regression 先按预期失败，再在 `deny_unknown_fields` 实现后通过。该项只强化 local contract，不关闭 native Tauri、Windows runtime 或 external Pulsar gate。
- D-R28 final reviewer closure（2026-09-20）：Claude evidence-only review 为 **`ACCEPT WITH RESERVATIONS`，无 code P0/P1**；DeepSeek 为 **`PASS WITH RESERVATIONS`，无 P0/P1**。两者均确认 strict preview request 的 red-to-green regression 与当前本机矩阵；一次较宽的 Claude repository review 超时，不作为 verdict。native Tauri walkthrough、Windows runtime 与 external Pulsar 仍分别保持未验证/延期。
- post-D-R29 Unicode hardening matrix（2026-09-20，历史快照）：先对 fullwidth 与 ASCII separator 语义做 TDD 红→绿，再以 NFKC + 分段 TR39 skeleton 替换不完整的手工 Unicode 映射；该快照最终 Rust **514 passed / 26 ignored / 14 suites，4.61s**；focused Rust developer **34 passed**。本快照的 reviewer 结论不代表后续 follow-up。
- post-D-R29 reviewer-follow-up matrix（2026-09-20）：在 DeepSeek 初审指出 alias completeness、benign non-Latin boundary、camel token-list 与 helper contract 证据不足后，补充完整 localized alias coverage、benign Greek/Cyrillic/CJK/Arabic/Hebrew/Japanese boundary、ASCII/NFKC fast-path parity、明确 camel token-list regression、generated token-boundary property、helper contract comment；最终 Rust **518 passed / 26 ignored / 14 suites，5.13s**；focused Rust developer **38 passed**；三组 property test 均配置 **512 generated cases**；`NormalizedSensitiveKey` 已将 normalized-only helper 的生产输入前置条件类型化；`cargo fmt --check`、`git diff --check` 通过。Claude 最终复审为 `ACCEPT WITH RESERVATIONS`、无 P0/P1；DeepSeek 最终复审为 `PASS WITH OPEN ENVIRONMENT GATES`、无 P0/P1。该矩阵仍是本机/fixture evidence，不替代 native Tauri、Windows runtime 或 external Pulsar gate。
- Rust full-run 的 **26 ignored** 是已有 live/secure-broker、fault-injection 或 platform secure-store 测试的显式环境前置，不是 Phase D local tests 的静默跳过；Phase D 的 Windows runtime fixture 是 Windows 条件 ignore，已单独记录为未验证。
- final reviewer confirmation（历史快照，2026-09-20）：Claude 与 DeepSeek 均返回 **`ACCEPT WITH RESERVATIONS`，无 P0/P1**；该结论对应 follow-up remediation 前的 D-R29 代码，不覆盖当前新增测试。
- current final reviewer confirmation（2026-09-20）：Claude `ACCEPT WITH RESERVATIONS`、DeepSeek `PASS WITH OPEN ENVIRONMENT GATES`，两者均无当前 code P0/P1；D-R29 local code closure 已获得双 reviewer 认可。剩余是 native Tauri walkthrough、Windows runtime/toolchain、以及等待 SRE whitelist 的 `D-external` 环境 gate，不能因此写成整体 Phase D Complete。
- final local regression rerun（2026-09-20）：`pnpm test:ui` **30 files / 345 passed**；全仓库 `pnpm test` 串行 **exit 0**；`pnpm typecheck`、`pnpm typecheck:e2e`、`cargo fmt --check`、`git diff --check`、evidence JSON parse 均通过；`pnpm build` **exit 0，3101 modules，31.56s**；Chromium E2E **5/5 passed，27.4s**；`pnpm broker:gate` **PASSED — D0 / Stage 0**，baseline 0、最终 open-only、zero residue。以上仍是 local/fixture evidence，不替代 native Tauri、Windows runtime 或 external Pulsar。
- 当前仍开放：native Tauri walkthrough、Windows runtime writer/reparse evidence；Windows helper/test gate 的 code-level review 已通过，但实际 Windows 执行证据仍未获得。`D-external` 继续因 SRE whitelist 缺失而 `DEFERRED`，用户已知悉。

推荐执行顺序为：`PD0` 契约冻结（已完成）→ `PD1` Capability Matrix/Schema/Policies → `PD2` Diagnostics Export → `PD3` Template/History/只读 Replay → `PD4` Shortcuts → `PD5` Short-term Curves → `PD6` `D-local` closure。C4 未完成不阻塞这些本机子阶段，但会阻塞 `D-external`。

### Phase E —— Performance + Release

**当前状态：`E0 CLOSED / E1 IN PROGRESS / E2 IN PROGRESS / E3 IN PROGRESS / CONDITIONAL GO`。** Phase E 不把漂亮 UI、能列 Topic、单次发送成功或 Phase D 的 accepted exception 当成性能/发布完成。执行计划见 [`Phase E 执行计划`](superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md)，机器可读证据见 [`Phase E evidence manifest`](superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json)。

> 快照说明：本节中较早日期的 focused/Rust 数字、reviewer verdict 和 artifact hash 都是历史记录；以下最后一条 **authoritative current snapshot** 才是当前状态。历史快照不应被解读为当前 Phase E 已通过。

四个子阶段保持独立关闭：

- `E0`：冻结指标字典、参考机与 CI 的角色、五类 evidence environment、故障目录、安全回归清单、artifact/升级/回滚检查；E0 不产生 §15.7 达标结论。
- `E1`：执行 local algorithm/browser trend、native macOS 进程采样和 release-profile build；fixture/Chromium 数字不能升级为 reference performance。
- `E2`：执行隔离故障注入、安全回归、长跑和跨平台准备；Windows 与 external Pulsar 保留独立证据，不与 macOS 互推。
- `E3`：执行目标环境兼容矩阵、artifact hash、升级/回滚、SBOM、发布限制和 reviewer sign-off；不自动签名、发布、上传或连接 external Pulsar。

E0 已关闭；E1 的 fixture algorithm、Chromium browser trend、只读 macOS process sampler、unsigned `.app` builder 和 release-profile configuration gate 已完成。最新存档 LaunchServices smoke 使用 `Penguin.app`，机器为 Apple Silicon/24 GiB，已经取得 Tauri IPC final、action-window rAF fallback 与 controlled exit；WKWebView 不支持 `longtask` 时必须显式使用该 proxy，不能填零或省略。当前 native gate 仍要求 runner-observed ready timestamp、LaunchServices `.app`、bundle executable/Info.plist hash、真实 main-thread measurement，以及包含 WebKit XPC 的 process ownership；当前 PPID-only sample 不能升级为完整 RSS/CPU pass，debounce50 效果与正式 20-run/§15.7 仍未验证。下一步按 M1 先确认原生效果和 XPC 机制可行性。E2 fault fixture 已真实执行 9/11 个 loopback/owned-child case 并通过分类，macOS `/dev/full` 与 native WebView 分别保持 blocked；这不是 Pulsar broker fault 或 GUI pass。存档 `pnpm broker:phase-e:release -- --check` 的 strict CSP/config 已通过，新冻结候选仍须补绑定的 Release profile/security 记录；签名/公证、兼容性、升级/回滚仍是独立 blocker。E3 当前 macOS Release artifact 已有 SHA-256 manifest 和 dependency inventory，8 小时 long-run 尚无实际通过证据，Windows runtime 仍 `blocked`。真实 Broker/SRE whitelist 仍是独立环境 gate。Phase D 的 accepted exception 不继承为 Phase E 豁免。

2026-09-20–21 原生启动观察：`rtk pnpm tauri dev` 的 debug host 仅作为诊断，不能写成 §15.7 pass。随后 builder 改为 `pnpm exec tauri build --no-sign --bundles app --features phase-e-native-harness,tauri/custom-protocol`，实际生成 `src-tauri/target/release/bundle/macos/Penguin.app`、bundle executable 和 `Info.plist`。最新 `--app .../Penguin.app --runs 1 --allow-short-run --timeout-ms 30000` smoke 通过 GUI preflight 并经 LaunchServices 启动，收到 Tauri IPC `native-process-started`（app PID 77958）、page `Started/Finished`、bootstrap 和 blocked report；blocked 原因为 `PerformanceObserver longtask is unsupported in this WebView`，不是当前锁屏。runner 保持 fail-closed，没有生成 ready/final、controlled-exit 或 §15.7 pass；WebKit XPC 也未纳入当前 PPID-only ownership。旧的 `visibilityState=hidden` 结果保留为历史诊断，不再作为最新 native root cause。

Phase E 发现并补齐了一个规格要求但此前未接入 UI 的 Topics 能力：`PageQuery.search` 和 Rust `paginate` 原本已经支持搜索，`BrokerTopicsTab` 现在提供 full Topic path/short-name 搜索、75ms bounded debounce、`/` 聚焦和 Esc 清空；组件 wiring 与 Chromium E2E 已覆盖真实输入→请求→过滤结果链路。它解除的是产品 code blocker，不是 native performance evidence；Release WebView 的 cached-search p95 仍未运行。

历史快照（已被下方 authoritative snapshot supersede）：本轮 reviewer follow-up：之前有效的 Claude Code scoped review 为 `ACCEPT WITH ENVIRONMENT BLOCKERS`；本轮两次 Claude 复审均 timeout，没有产生新 verdict，不能当作拒绝或通过。较早的 DeepSeek scoped review 对 native provenance hardening 为 `ACCEPT`；最新 narrowed review 为 `ACCEPT WITH RESERVATIONS`，因为只收到部分 diff 并要求完整 runner/evidence context。两者都只是 native evidence integrity 的局部意见，不是整个 Phase E release-ready 接受；gate 继续保留此前有效的 environment-blocked reviewer field，当前仍不升级 Phase E 状态。

历史快照（已被下方 authoritative snapshot supersede）：Phase E 的本机实现已补上 evidence validator、native reference budget 结构校验、真实 artifact/process/report provenance 校验、long-run 样本摘要校验、reviewer verdict 白名单和失败命令的总 gate 传导；native reference 现在只接受 Tauri IPC JSONL provenance，不接受 HTTP fallback 或手工 JSON。该次完整 gate 的 Phase E focused 组合为 **69 passed / 0 failed**，UI **30 files / 346 tests**、Chromium E2E **6 passed**、Rust **463 passed / 4 ignored**（完整 Rust 矩阵为 **518 passed / 26 ignored / 0 failed / 14 suites**），其余本地 checks 也均 exit 0。DeepSeek 当时 scoped review 为 `ACCEPT WITH RESERVATIONS`，没有 P0/P1；其 P2 的 blocked-before-ready channel-label 建议已补强。Claude 当时复审 timeout，继续沿用之前有效的 `ACCEPT WITH ENVIRONMENT BLOCKERS`。这些只是 gate 可信度修复，不等于产生了 native/Windows/external 证据。

历史快照（已被下方 authoritative snapshot supersede）：2026-09-21 full local gate 重跑时，Node/UI/Chromium E2E/typecheck/build/broker gate、`cargo fmt --check` 与 `git diff --check` 均通过；Rust 子检查一度因 `src-tauri/target` 在 gate 期间被外部清理而报 dep-info `No such file or directory`。随后在 target 重建后单独执行 `rtk cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast`，结果为 **519 passed / 26 ignored / 0 failed / 14 suites**。该次 full gate 整体仍因 E1–E3 manifest blockers 返回 blocked，但不再把 transient target cleanup 记为 Rust code failure；本轮 native builder contract focused tests 为 **10 passed / 0 failed**，reviewer 结果已由下方 authoritative snapshot 更新。

历史快照（已被下方 authoritative snapshot supersede）：2026-09-21 E2/E3 follow-up：新增 `broker-phase-e-fault-worker.mjs` 与 `broker-phase-e:faults -- --mode fixture` 的 run-scoped loopback/child-process adapter；9 个 fault case 通过，`disk-full`（macOS `/dev/full` 为 EPERM）与 `webview-unavailable` 明确 blocked。新增 `broker-phase-e-release-evidence.mjs` 汇总当前 macOS Release artifact、local compatibility、upgrade/rollback、dependency inventory 和 signing 状态；v3/v4 artifact manifest 均为历史构建快照。compatibility、升级/回滚、签名/公证仍未通过；gate 现会解析 structured blocked E3 evidence，而不是把已有 artifact/SBOM 误报为 missing。

历史快照（已被下方 authoritative snapshot supersede）：2026-09-21 native activation/measurement retry：feature-gated Tauri setup、macOS `RunEvent::Ready` activation 和 page-level `phase_e_native_activate` 均运行且没有 activation-error report，但当时 direct binary smoke 的 WebView 初始及约 5 秒 settle 后为 `visibilityState=hidden, online=true`。后续 `.app` LaunchServices smoke 已把启动路径和锁屏 preflight 分离验证；当前 blocked 根因以最新 evidence manifest 的 unsupported longtask 为准。

历史快照（已被下方 authoritative snapshot supersede）：2026-09-21 full Phase E gate rerun（fmt 修正与 v14 rebuild 后）：Phase E focused **70 passed / 0 failed**；full Node、UI **30 files / 346 tests**、Chromium E2E **6 passed**、typecheck、Rust test command、`cargo fmt --check`、`git diff --check` 均 exit 0。gate 仍以 exit 2 / `blocked` 结束；该次数字不代表当前 focused 计数。

**Historical authoritative current snapshot（仅对2026-09-21当时的候选有效；本轮新证据见文档开头，不能继承下列计数）：**

- 完整本机可执行矩阵的上一份权威快照通过：Phase E focused **88/88**；security evidence **21/21**；`pnpm test` exit 0；UI **30 files / 346 passed**；Chromium E2E **6/6**；`typecheck`、`typecheck:e2e`、production build（**3101 modules**）、`pnpm broker:gate`、`cargo fmt --check`、`git diff --check` 均通过；Rust 按 broker gate 完成后顺序重跑为 **519 passed / 26 ignored / 0 failed / 14 suites**。随后 native hardening 新增回归后，当前 Phase E focused 为 **100/100**。
- 最新完整 Phase E gate 的 **12 个 declared subprocess checks 全部 exit 0（12/12）**：`node-full`、`broker-gate`、Rust integration、UI、E2E、typecheck、build、fmt 与 diff 均通过；本轮前曾有一次本机 `broker-pulsar-local` 的 BookKeeper stale-process/HTTP 500 故障，重启无持久卷的 local fixture 后 health 恢复 HTTP 200。overall gate 仍为 `blocked`，原因只剩 E1/E2/E3 的真实环境与发布证据，不再是当前前后端测试失败。
- 本轮 gate integrity hardening 已落地并有红→绿回归：release CSP 拒绝未知 directive；E3 artifact/upgrade/rollback/signing 证据必须实际读取文件、核对 bytes 与 SHA-256，并以 realpath 防止 symlink 逃逸；artifact marker 检查覆盖全部 declared artifacts；Windows/external Pulsar 的 pass claim 和 reviewer ACCEPT/PASS 都必须有 source-bound evidence；SBOM 现在要求 `phase-e-sbom-v1`、版本/target/sourceIdentity、四个冻结 dependency-input 文件及 declared release artifact 绑定，不能用任意 source file 冒充；compatibility/notarization/long-run/fault/security evidence 均有文件内容与运行 ID 交叉校验；fault pass 必须对照冻结 11-case catalog、pass/fail/blocked/not-run 计数、expected classification 和 evidence layer，并证明 worker-observed cleanup；native reference 保持至少 20 个 nonce-bound run、Tauri IPC file provenance 和 post-exit process-table proof；disk-full simulation 仍明确 `blocked`。
- 当前 manifest 仍诚实为 `E0 CLOSED / E1 IN PROGRESS / E2 IN PROGRESS / E3 IN PROGRESS / CONDITIONAL GO`：最新 `.app` native smoke 已通过 GUI preflight、LaunchServices、Tauri IPC provenance 和明确的 rAF fallback，但 PPID-only process sample 不能证明 WebKit XPC ownership，尚无 native reference/20-run/§15.7 pass；debounce50 的真实效果仍待解锁桌面后复验。当前未签名 product Release artifact 为 **37,475,792 bytes / SHA-256 95f916a824d4c520a770239b3cf380e4374936865826f540236d8636e896ae22**，已确认不含 native harness marker，release configuration 与 strict CSP 已通过；另有 unsigned native harness `.app` smoke artifact，二者不可混同。
- E2 fault 为 **9/11 executed pass，disk-full 与 WebView blocked**；security assertions、strict release CSP 与 file-backed `phase-e-security-v1` report 均通过；8-hour native long-run、Windows runtime 仍未取得证据。E3 的 compatibility、upgrade、rollback、signing/notarization 仍未完成；external Pulsar 继续 `deferred: SRE whitelist pending`。
- 2026-09-21 的 native runner/证据链独立只读复核要求真实 measurement mode、runner-observed ready 时间、GUI preflight、LaunchServices 与 WebKit XPC ownership，不能靠 limitation 字符串替代；随后 rAF fallback 获得 scoped `ACCEPT WITH CONDITIONS`，仍不足以 final-accept。CC 的 scoped gate-integrity `ACCEPT` 只覆盖那组 gate 函数和测试；当前 manifest reviewer 字段继续保持 `RESERVATIONS`，直到完整 native evidence、E2/E3 环境和绑定 reviewer artifacts 全部闭合。
- 本轮进一步修复 CC 指出的 native false-pass 风险：runner 现在把 raw runs 保存为 source-bound bytes/SHA-256 identity；gate 会读取每个 nonce-bound Tauri IPC `ready`/`final`、main-thread measurement mode、controlled-exit 和 process samples，并从 raw runs 重新计算 UI/process budgets，再与 manifest/performanceEvidence 做 canonical comparison；手写 `--input` JSON CLI 不再生成可接受的 native reference record。修复后 focused suite 为 **96/96**。这只提升 evidence integrity，不能代替真实 main-thread measurement 或 WebKit XPC ownership；longtask 不支持时必须使用后续明确的 rAF fallback。
- 本轮 CC 的窄范围复审成功返回一个新的 P1（手写 input 可伪造 pass）；直接的 `--input` producer 路径已禁用，raw source-binding/recompute 已补上，但 CC 与 DeepSeek 都指出本地 JSON 仍只能证明自洽，不能提供不可伪造的 runner-origin attestation。两份意见都没有给出 Phase E final acceptance。
- 随后已收紧 DeepSeek 指出的 runner clock/exit 风险：LaunchServices 的 `launchedAtMs` 现在锚定 runner 观察到的 `native-process-started`，raw gate 要求 app PID 与 process-root sample 一致；controlled-exit 对暂时残留/不可用 process table 做有界重试，并保留 `killEscalated`；idle window 与 harness 的 2 秒稳定窗口统一。该轮 native-focused regression 为 **96/96**；当时的 longtask capability blocker 已由后续明确的 rAF fallback 处理，WebKit XPC ownership 仍开放。
- 当前还新增了 source-bound `phase-e-native-process-ownership-v1` contract：只填写 `processOwnershipScope` 字符串不能再满足 native pass；必须有独立 XPC attribution artifact。当前 runner 仍只有 PPID descendants，尚未生成该 artifact，因此 gate 继续 fail-closed。
- 本轮继续加固 native UI measurement：WKWebView 不支持 `PerformanceObserver` `longtask` 时，真实 harness 现在会在 WebView 内持续采集 raw `requestAnimationFrame` frame gaps，并以独立 `mainThreadStallApi: request-animation-frame-gap` / `mainThreadStallMs` 记录；现在 page switch 计时包含两帧 paint，search 只测一次输入到 filtered next-paint，诊断 IPC、清空搜索和恢复搜索都移出计时窗口，longtask/frame-gap 按 iteration 截取，并分别保留 `pageSwitchFrameGapsMs` 与 `topicSearchFrameGapsMs`。gate 要求每个 UI run 有非空 action-scoped raw gaps 并重算 50ms 的保守 user-visible stall proxy，同时明确该 proxy 可能包含 compositor/scheduling jitter，不能把 unsupported API 当作零。该 instrumentation 已通过 **100/100** focused native/gate 回归与 `typecheck:e2e`，但尚未生成新的 20-run native pass，也不能替代尚未完成的 WebKit XPC ownership artifact。
- 2026-09-21 当前 scoped reviewer follow-up：Claude Code 与 DeepSeek 都返回 `ACCEPT WITH CONDITIONS`（只针对 rAF fallback，不是 Phase E release sign-off）。两者共同要求：rAF gap 必须明确是 action-window user-visible proxy；page switch/search 的测量语义、逐 iteration gap/longtask 截取和 longtask/fallback 单一模式必须一致；blocked native run 也要保留 raw source-bound evidence。两者共同确认 PPID-only 不能推出 `tauri-app-plus-webkit-xpc`，当前 reviewer 状态仍不能从 `RESERVATIONS` 提升为 final ACCEPT/PASS。
- 2026-09-21 最新 unsigned `.app` smoke（rAF 修正前的真实运行）已完成 LaunchServices、Tauri IPC、5 个 UI runs 与 controlled exit；`longTaskApi=unavailable`、`mainThreadStallApi=request-animation-frame-gap`，所有 run 有 raw gaps，最大观察 gap 44ms，但 `cachedTopicSearchMs=186–254ms` 仍超过 100ms frozen budget，且最终因 `processOwnershipScope=tauri-app-ppid-descendants-only` blocked。该运行结果已证明需要修正 measurement semantics 后重建/重跑；不能把 44ms 或测试通过解释为 Phase E acceptance。
- 2026-09-21 后续 action-window 修正后的 unlocked smoke：5 个 UI samples，cached page switch **28–30ms**、cached Topic search **101–107ms**、max rAF gap **18ms**，controlled exit pass，PPID-only ownership 仍使结果 `blocked`。随后 debounce 从 75ms 调为 50ms，wiring test 已覆盖 49ms 不请求 / 50ms 请求；真实 WebView 复验遇到 console lock，因此 debounce50 效果仍未知。以上是既有运行记录，不是 2026-10-09 新测量。

## 5. 当前仍需处理的事项

### 2026-10-11：补齐 M2，再进入正式测量

2026-10-09 两轮历史讨论的冻结输入与完整意见见[双审记录](broker/reviews/2026-10-09-phase-e-next-steps/README.md)，当时只接受开始 M1。M1 调查已交接，之后用户授权完成全部剩余工作并明确忽略 CC。下表同步当前执行情况，仍不改变性能预算、E1–E3 或全局 reviewer closure 状态。

| 顺序 | 工作与依赖 | 必须留下的结果 | 当前状态 |
|---|---|---|---|
| M1-A | 历史调查已交接；后续 unsigned native r4 完成 5 次 UI 操作，新帧窗口构建已完成 | r4 原始失败 record 与 14 个资源快照保留；诊断 idle CPU 5.89% 超过 1%，新帧窗口效果待实测 | **调查完成，性能未通过**；新 r5 因实际锁屏未启动 |
| M1-B | 普通权限 launchctl PID-domain 加 SDK libproc 路线已有 owned WKWebView/Tauri 双实例关系、负对照及退出证据 | 完整 active service inventory，含当轮实际 active Safari helper；未知/共享实例拒绝 | **可行性已有成功实验**；当前完整候选归属包仍待闭合 |
| M2 | 启动期runner/series已接入并完成原生内容复验 | 345/345专项、Node2239/2245；正式cold0/20 | **进行中**；开销/产品负载/完整冻结开放，搜索/CPU超预算 |
| M3 | M2 闭合且 XPC 证据有效后，执行既有至少 20 cold-start 的正式 native batch | 全部 §15.7 预算、source-bound raw 和退出证据；reference-performance 与 native release profile/security 均 PASS 才能关闭 E1 | **未开始，0/20 合格 cold**；等待 M2 closed |
| E2／E3 | 准备剩余 fault 与安全/发布输入；8h/Windows 已由用户豁免，正式执行继续遵循 E1→E2→E3 入口 | E2 fault/security；8h/Windows保留用户豁免记录；E3 compatibility/upgrade/rollback/SBOM/signing/notarization 和最终双审；external 仍待批准输入 | **门禁开放**；准备工作不等于 PASS |

XPC artifact 的 schema、hash、同名、PPID、出现时间和 nonce 自报都不能代替归属关系；共享或无法分类的进程保持 unknown/blocked，不用全局 WebKit RSS 相减。负对照只使用 run-scoped、可清理的 owned fixture。普通权限无法证明时保留原始材料与 blocker；没有自动获得提权、entitlement、私有 API、VM 或修改契约的授权。

锁屏/休眠/失败记录必须保留；环境恢复且输入重新冻结后可建立新的有记录批次，禁止删除失败或挑选通过样本凑 20。2026-10-11用户明确接受本次Phase E的8h与Windows专属豁免；二者仍未验证，其他门禁继续必需，Phase D例外不自动继承。

### 可并行但必须记录结果

1. **GUI 走查**：历史 owned debug Broker 子树已有 11/11；当前仍须验证完整 App 的认证、权限、providers、快捷键、模块恢复、凭据 CRUD 与自动刷新。新帧窗口原生验证和新版双 App 实跑需桌面实际解锁；历史子树通过不替代完整 App 门禁。
2. **Phase A external gate**：`A-local PASS`；`A-external DEFERRED（Blocked/Not run）`，等待 SRE whitelist 后再补 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS。用户已知悉，本项当前不阻塞本机开发，但仍阻塞真实环境 ready 和 Phase A overall Complete。Linux/Windows secure-store runtime 仍未运行，是否属于产品目标矩阵必须由目标 OS 清单决定。旧 Console GUI 走查单独跟踪，不重复算作 Phase A 证据。若重跑 secure ignored suites，仍必须与 open broker 串行。
3. **Phase B external follow-up**：`B-local Complete` 已关闭；仍需等待 SRE whitelist 后补真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模预算和网络抖动证据。不得把本机 B-local Complete 升级为 external 或 production-ready。

### Phase C C0 决策（已冻结 2026-09-19）

| 决策 | 未决定时的风险 |
|---|---|
| 发送 Topic / Namespace allowlist | **已冻结**：只允许 Rust 强制的精确 namespace/topic allowlist；可观察不等于可写入；空 allowlist fail closed |
| Observe 与 Produce 凭据 | **已冻结**：独立 keychain handle；JWT 发送没有 Produce handle 就拒绝，绝不回退 Observe credential |
| `BacklogOlderThanThreshold` 是否提供按需高成本读取 | **Phase B 已保留原决策**：默认不请求，保持“无法判定”；未来另开范围，不阻塞 Phase C local |
| Topic / Schema 自动创建策略 | **已冻结**：只读 Admin 验证已存在 Topic，并在 prepare/execute 读取 latest schema；无 schema/`NONE`/`BYTES` 才允许 raw，其余 Schema-producing 类型明确 `unsupported`；不自动创建 Topic/Schema/Producer/Consumer/Reader |
| Producer 冲突与 retry | **已冻结**：Shared Producer、batching 关闭；冲突为 `producerConflict`；产品层不自动 retry |
| confirmation token 生命周期 | **已冻结**：Rust 生成、哈希保存、绑定完整请求/配置指纹、5 分钟 TTL、一次性消费；重启中的 Sending 归 `UnknownOutcome`，未执行的 AwaitingConfirmation 丢弃为不可重放的 Rejected，不恢复发送 |
| 审计/发送历史字段 | **已冻结**：Connection/config/topic、payload 长度与 SHA-256、结果/错误/时间/message id 等元数据；不保存 payload/token/credential |
| external 入口与 SDK/网络行为 | **已知但未验证**：QAT/UAT、Proxy / Lookup / SASE、目标 Broker/SDK、ACL 及真实 retry 行为留给 C4；SRE whitelist 前保持 DEFERRED |

## 6. 已知限制

- `BacklogOlderThanThreshold` 在线上默认请求范围内永远只能是“无法判定”；
- 三个 broker 轮询面在隐藏/离线时使用 request sequence 做逻辑失效；Tauri `invoke` 没有 `AbortSignal`，所以 transport-level abort 与释放底层在途 HTTP 请求仍未被本机 UI 证明；
- D0 直接 TLS 负向测试只在内存 collector 中保留 allowlisted `Tls(` / `AuthenticationError` 分类 marker；它证明本机 direct-client 失败类别，不替代 shipped adapter 或目标环境证据；
- `exclude_publishers` 的完整消费方尚未建成；
- `internal_stats.rs` 接近单文件 400 行上限；
- 当前 `C-local` 已有完整 Send Message 本机链路；仍不能把本机 fixture/mock/stub 误报成 external Pulsar 或 production-ready。
- Send prepare/execute 在 topic 存在性复核后执行 latest-schema 只读 guard：404、`NONE`、`BYTES` 允许 raw；JSON/AVRO/PROTOBUF 等 Schema-producing 类型返回 `unsupported`，schema 读取失败阻止发送。
- C4 external gate 需要 SRE whitelist、批准的隔离 Topic、最小 Produce 权限、目标 Broker/SDK/Proxy/Lookup/SASE 和真实回收证据；当前保持 `DEFERRED（Blocked/Not run）`。
- Phase A 当前存在真实环境门禁：本机 fixture 不能证明公司 Proxy / Lookup / SASE、目标 Broker/SDK/权限或其他 OS 兼容；external Pulsar 因等待 SRE whitelist 按用户确认延期，当前 `A-external` 仍为 `Blocked/Not run`；本机 secure fixture 已有受控已有 Producer in-flight restart 和 holder process-crash evidence，但不能替代这些 external gates。

## 7. 历史文档入口

- 旧全阶段验证设计：[`penguin-broker-phase0-design.md`](superpowers/specs/2026-09-15-penguin-broker-phase0-design.md)
- 旧 Console 设计：[`penguin-broker-phaseA-design.md`](superpowers/specs/2026-09-16-penguin-broker-phaseA-design.md)
- 旧 Phase 0 执行计划：[`penguin-broker-phase0.md`](superpowers/plans/2026-09-15-penguin-broker-phase0.md)
- 旧 Console 执行计划：[`penguin-broker-phaseA.md`](superpowers/plans/2026-09-16-penguin-broker-phaseA.md)
- D0/Stage 0 执行计划：[`penguin-pulsar-panel-stage0.md`](superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md)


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
