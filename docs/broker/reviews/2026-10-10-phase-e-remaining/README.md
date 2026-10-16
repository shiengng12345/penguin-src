# Pulsar 全部剩余工作 — 当前执行记录

用户目标：`please complete all please, u just do evrything for me`。旧版 Tauri penguin-app；Swift迁移非前置。M1调查关闭是历史交接，本目标仍 active。CC按用户要求忽略，完整验证标准保留；无commit/push、外部发布、提权、私有API或VM。external Pulsar继续按用户决定延期。

原始证据目录：`.superpowers/sdd/2026-09-20-penguin-pulsar-panel-phaseE/evidence/remaining-all-20261010T221802-7ce400e4`。`goal-scope-and-requirements.json`列出R1–R11，不缩减为已完成的M1或本机专项。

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

## 历史checkpoint：2026-10-11 参考测量模式reference-r1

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

当前证据根仍为m2-collector-20261010-3dd57145f3d2；measurement-mode-reference-r1-current-checkpoint.json绑定构建、回归、双App和单App原件。source-originals-measurement-mode-reference-r1-pointer.json指向1538份私有源码原件；m2-measurement-reference-build-binding.json记录3条实际命令、配置、64个dist文件和新binary/Plist。APFS CoW cache不同inode，无hardlink；不是clean build。旧default App及OwnedNativeRunnerR5.app保留。

当前命令原件：m2-measurement-mode-phase-e-full、m2-measurement-mode-node-full、m2-measurement-mode-browser-e2e、m2-measurement-reference-build-r1、native-reference-pair-lifecycle-r1-runtime、native-reference-producer-r1及各content-audit的receipt/log。原生17快照raw为267462 bytes，SHA256 08eba3b73417c309ca54f2f6e98347d2b5de1252d81dec333ac10b2ee6439d00。Native artifact SHA256 bbdae2a2cbca7cdf4daeeb61005b3d57e486bbf5a73da730e662994e07f8e6e1。

## 历史checkpoint：启动期接入及更早候选

以下记录中的“当前”只指当时的候选；包括330/2230/r13/r10旧记录，以及后续345/2245/r14/r11。启动期runner/series接入已经完成；模式改变后旧9-helper原生票均保留为历史，最新10-helper结果以上方为准。


证据新增目录：`.superpowers/sdd/2026-09-20-penguin-pulsar-panel-phaseE/evidence/m2-collector-20261010-3dd57145f3d2`。`startup-runtime-r2-current-checkpoint.json`绑定345项专项、2245项Node回归、164项受影响回归和当前r14/r11原生原件；前置候选与失败记录保留。

| 检查 | 当前结果 | 限制 |
|---|---:|---|
| Phase E 回归 | 330/330，0fail/skip | 专项覆盖，不是阶段通过 |
| 完整 Node | 2230 total / 2224 pass / 0fail/6skip | Pulsar补测单列，分母不相加 |
| JWT 权限与真实 DLQ/非空 backlog | 4/4，0 skip | 两 broker 互斥切换；唯一 prefix 的三个 Topic/subscription 清理，baseline 恢复，临时 DB/锁清理 |
| parser / 实际 SDK probe / 帧窗口 | 14/14、5/5、4/4 | 覆盖有重叠；不能加成工程完成率 |
| 历史native r8 | UI5/5、资源17/18、known exit5/5 | 前一helper候选；整轮blocked，未知fixture保留 |
| 历史双App r6 | 资源5/5、交叉8/8、退出10/10 | 前一helper候选，不提升当前状态 |
| 当前双App r14 | 5/5快照、8/8对照、10/10退出 | 冻结9-helper；两份fixture/report及12个精确Library路径清理 |
| 独立readiness观察/内容 | 65/65；受影响联合212/212 | readiness已接入；startup库存28/阶段33，启动期接入开放 |
| 新 unsigned native build | 3/3 命令 exit0；类型检查 exit0 | frame-window frontend 已构建；尚无签名、公证或正式验收 |

当前回归：Phase E 345/345；Node 2245 total / 2239 pass / 0 fail / 6 skip；受影响四文件联合164/164（与全量重叠）。1535份源码原件已重读，源码/dirty diff/native artifact在回归和原生运行前后相同，明列产品DB/sidecar 0变化。启动期完整inventory/阶段核验已接入实际runner和独立series（2/2），原生r11实际保留1个startup及15个post-ready样本，16/16内容核验、5/5退出与fixture清理通过；双App r14为5/5快照、8/8对照、10/10退出。DeepSeek接受同一10输入冻结候选的接入代码；初次REVISE和全部失败原件保留。完整M2仍开放，正式cold0/20、长跑0/8、全部目标active。

当前原生复验（04:36–04:37）：双App r14和单App r11绑定同一冻结9-helper候选。r14两份fixture/report及12个精确Library路径清理；r11从ready之前开始采集，1个完整startup和15个post-ready均独立重读，0 blocked，5个完整历史身份公开退出且fixture清理。首次CPU及WebContent成员出生保持null基线；idle RSS8、active RSS7、idle CPU7，1个未分类startup与1个跨phase CPU区间排除均显式保留。单次诊断p95：cold467ms、切页30ms、搜索100.6ms、idle RSS243.02MiB、active RSS280.52MiB、idle CPU2.48%；动作窗口max帧间隔18ms。搜索和CPU仍超预算；单次值不证明因果改善或正式p95，原record仍blocked（不足20个serial cold）。不覆盖历史r8 unknown或清理其fixture。

启动期接入已完成：实际CLI默认使用完整inventory collector，每条原始命令绑定runner生成的nonce；以独立ready原件与Node hrtime/配对wall区间推导startup、cross-ready、post-ready。跨ready或post-ready缺WebContent仍拒绝。首次/成员变化CPU保留null，跨ready非零CPU保留但排除；startup/cross-ready RSS不进入性能分母。所有partial/failed样本及引用保留，失败附件另列bound-bytes-only或unverified，均不授权inventory/phase/M2；失败后CPU基线重置。IPC先归档，shutdown后重读live字节；变化拒绝清理。macOS临时root经私有owner/mode/nonsymlink与inode/dev检查后使用canonical路径。serial内容核验独立重做全部phase、ready、命令、summary、parallel及历史退出；内容一致性不是密码学runner-origin证明。

当前接入专项审查：DeepSeek首轮REVISE原件保留。Codex用4/4反例核对私有phase证明、全blocked指标拒绝、越界引用拒绝和worker原件变更；随后为失败附件增加不授权的字节绑定状态，先RED后GREEN。复审ACCEPT仅覆盖同一冻结10输入接入代码，未独立操作桌面、未运行Codex测试，也不是M2或Phase E最终review通过。CC继续忽略。

历史前置审查：DeepSeek第三轮初次仍为REVISE；对同一冻结候选追加验证70/70后，复审撤回四项被源码与实测反例否定的意见，并给出ACCEPT（仅启动期inventory/阶段内容前置代码）。7份审查输入逐条核对当前源码SHA，前三次REVISE及全部RED原件保留；70项含既有66项，有重叠不相加。这不是原生runtime、启动期runner/series接入、完整M2或阶段最终review通过。Codex复现并修复nonce缺口、mutable accessor竞态及孤立raw绑定；普通JSON替换、冻结的ready证明、固定私有SHA引用和直接期望nonce校验均已有拒绝测试。CC继续忽略。历史r8 unknown/fixture及超预算失败保持原件。

历史原生 r8全部18个样本保留：17个完整资源快照可重读，首样本缺active WebContent仍blocked。5/5已知退出不关闭初始inventory缺口，fixture/report保留，整轮不通过。旧r6双App的5/5快照、8/8交叉、10/10退出与旧r2的6窗口/52快照属于历史helper候选。r9的9-helper候选03:29锁屏；历史r12预检锁屏、0 App；当前r13实跑通过，见本轮原生复验。旧r7搜索100.4ms和CPU5.78%超预算原件保留，after-final开销窗口不能替代ready→2秒预算。

历史采样开销专项 r2：6/6窗口与52/52快照内容重读通过，已知5/5进程退出，专属库/报告和6个 exact Library路径清理。每个窗口3秒，observed每250ms采样；当时全仓Node已结束，测量在UI final之后。以下数字只是顺序诊断，没有随机化、host-idle因果控制或正式开销阈值，不能替代ready→2秒idle预算或关闭M2。精确原始值和核验见 native-observer-overhead-r2-content-audit.json。

| 配对次序 | quiet CPU | observed CPU |
|---|---:|---:|
| 1 | 0.5551% | 0.2179% |
| 2 | 0.1057% | 0.0670% |
| 3 | 0.0034% | 0.0017% |

启动与证据保留：实际异步ENOENT先RED，launchservices/bare-binary均接入spawn/error完成信号后通过；历史300ms helper测试在首快照前退出的竞态改为实际SDK快照确认后退出，仍有5秒上界。重复输出在编译/启动前EEXIST；raw使用独立UUID路径，extensionless输出不覆盖raw；预留结果路径替换为symlink时拒绝写入且无关文件原件不变。owned-runner18个测试计入330专项；所有中间失败保留。源码原件保存只证明本地字节完整性，不是完整M2或密码学build-origin证明。

历史原生 r7 已生成并独立重读实际 v2 packet。cold=1、UI=5、idle RSS=8、active RSS=7、idle CPU=7；16组完整资源记录全部保留，初始CPU及成员变化CPU保持null，分别列明未分类和排除分母。诊断p95：cold419ms、切页29.8ms、搜索100.4ms、idle RSS242.43125MiB、active RSS273.728125MiB、idle CPU5.778601129733%；动作窗口max rAF18ms。搜索超过100ms、CPU超过1%，不能宣称性能达标。r6原失败不改；逐条重读其16个快照与新鲜公开退出证明后，只清理两个run的精确owned临时DB/报告路径与6个CFID Library路径。LaunchServices/全home清理仍unknown。

采样开销专项：02:14系统预检再次locked，因此0 App、0/6窗口；没有测量或退出结果。启动前固定的6个3秒quiet/observed窗口协议和blocked原件已保存，等待实际解锁再运行。此专项不能替代ready→2秒idle预算或关闭M2。

新增 scripts/broker-phase-e-native-ownership.mjs：严格重读 mode/UID/bytes/SHA/当前 helper 与 probe 编译/原生 bundle 文件，绑定串行 run 的 nonce、startup→ready→final IPC 原始 JSONL、每个 XPC/owned 子树快照的 RSS/CPU/身份/时刻和所有公开 ESRCH 退出；同时重读 owned parallel lifecycle packet。gate 与 builder 不再接受 v1 pass-header，builder 还要求至少 20 个实际 raw run 并与全部独立统计结果匹配。合成内容单元33/33（30类负向），gate33/33、builder32/32，均计入330专项；合成20run不属于正式20cold。已确认的旧 pass-header 漏洞实际 RED→GREEN；新增消息顺序、blocked IPC、probe 编译时序与虚构 metric counts 也实际 RED→GREEN，失败日志保留。

完整 M2 仍开放：启动期完整inventory collector和阶段内容核验前置已实现，原生runner/series仍用严格旧collector，启动期接入尚未完成。当前9-helper双App r13和strict producer r10内容核验通过，启动期接入仍开放、搜索/CPU超预算；reference workload、仪器开销、config/build/Release-security和最终冻结未关闭。默认active WebContent及unknown规则不变，正式入口blocked-M2-freeze。

新帧窗口原生 r5：00:56–00:59 连续 59 次 GUI preflight 均 locked；0 App 启动，未运行，不计作成功样本。此为历史锁屏记录，历史r7实际结果见上方。

01:11 前序完整回归：Phase E **143/143**，完整 Node **2043 total / 2037 pass / 0 fail / 6 skip**；1529 源文件、dirty diff 和 native artifact 在前后快照中完全相同。此轮完整 Node 已包含 cold 分母门禁回归和新增生命周期核验器，上一轮 Node 后新增测试的限制只属于上一轮记录。明列产品 DB/sidecar opaque hash 至此仍 0 变化。lifecycle-current-regression-checkpoint.json 保留精确原件绑定。

新增完整并行/进程生命周期内容核验器实际 3/3 合成测试通过，包含 17 组重新哈希负向变体；缺少交叉对照、共享 XPC、wrong-domain、EPERM/timeout、漏掉子进程、pre-stop 无效身份、错误 signal PID、A 退出前的 B survivor 或 B PID reuse 均拒绝。第一轮“绿色”因 Safari 合成 fixture 缺少必要 WebContent 和 bundle 字段失败，原件保留；修正 fixture，不降低 parser。pre-stop 状态负向曾实测 RED，再加入严格公开 App 身份校验 GREEN。此核验只输出 owned-parallel-and-process-lifecycle-only，formalPerformancePass=false；不是 M2/run/source/build/fixture/开销封口。历史r5两份unsigned copy/probe已实际运行，5快照/8负对照/10公开退出内容通过；旧prepare-only记录原件保留，完整M2不通过。

新 C `--owned-resources` 使用 SDK libproc 一次取得 seeds 的完整 owned 子树，再做资源采样与前后 inventory 核验；最多 64 PID，真实 65-child 场景失败，不把不完整集合当作空集合。service 查询并行但前后 domain/root 必须稳定；只核验完整 active inventory，不依赖固定三个 WebKit，也不将 inactive Safari helper 加入汇总。每条 observer 有实际 argv、起止时刻、输出和自己进程组 ESRCH 清理；失败、超时、未知仍保留 blocked。

原生 r4 的旧 record 因初始 idle CPU null 被统计层拒绝，原件不改。当前独立内容重读得到 cold=1/UI=5/idle RSS=7/active RSS=7/idle CPU=6，原始 14 个样本全部保留。CPU 差值区间跨 readiness/动作边界时排除，单列计数；首样本保留 initial，不能填零。诊断 idle RSS p95 201.203125 MiB 低于既有 250 MiB；idle CPU p95 5.890377172774% 高于既有 1%。连续 idle rAF 已改为只在 UI 动作窗口运行，4/4 动态单元验证通过；历史r7已实测，idle CPU仍5.78%超1%预算；开销对照另列，不降低预算。

双 App batch r3 的外层 exit0 实际是锁屏阻止，0 App/0 snapshot/0 negative control，结果 unknown；未启动专属空目录已按 UID/mode/临时目录身份清理。独立 replay 只接受 r2 的六个和 r4 的十四个快照，没有把空 r3 当作成功。r3/r4 的八个 root/XPC 退出原件和十二个 exact Library 路径另行核验，路径残留 0；LaunchServices unknown。

新构建绑定 `frame-window-native-build-binding.json`保留 1528 源文件、dirty diff 构建前后一致和全部三条命令/inline config；target 为 aarch64-apple-darwin，CFBundleIdentifier 为 `com.pengvi.phase-e-native.r6760893ebcdc4e1f9ccbd60a61026f2b`。旧原生 executable/Info.plist 已归档，不覆盖历史 owned App/raw。完整 Node 结束后新增了一项“1 cold/20 UI”门禁回归，当时 140 项专项包含它；最新完整 Node 和 143 项专项也都包含该案例；该新案例立即通过，说明既有 gate 已检查 20 个独立 run，**不宣称新修复该门禁漏洞**。真正修复的是 cold/UI 统计分母。

四项 live 补测前后 1528 文件、dirty diff 与 native artifact 未变；实际 simulator 使用 owned-fixture-db、owned OS temp root，并在 OS sandbox 中禁止访问产品 `.penguin`。明列产品 DB/sidecar 至此 opaque hash/metadata 0 变化；不读取内容或归因历史 writer。23:28 Rust default/native/owned 与 ignored 证据针对未变的 Rust 输入保留；不宣称新的全套 12 项交付矩阵或完整 GUI 已通过。

R2 per-snapshot 集成已完成；此前R2并行/lifecycle已验证；当前9-helper候选r13/r10已实际复验内容通过，startup接入仍开放；r8首个启动期样本unknown，run整轮blocked；完整cleanup范围、R3 M2产品负载/仪器开销验收/当前Release-security/最终冻结仍开放。正式 20 合格 cold 为 0/20，8 小时为 0/8；完整 App、11 项 GUI/真实 WebView fault、Windows runtime/Phase E 专属例外、E3 target/升级回滚/SBOM/签名公证/终审均未闭合。四项补测和 smoke 不关闭任何 E1/E2/E3。

## R1：数据库隔离专项及兼容性

已确认默认integration lib没有`cfg(test)`，不能使用unit-test的fixture环境覆盖；这是一条潜在产品数据库路线，不是旧r3/r4写入者的归因。新增显式编译feature `owned-fixture-db`，仅fixture构建使用严格校验的专属临时目录，缺失root失败，不回退产品数据库；fixture不启动产品全局维护，Release artifact门禁拒绝fixture标记。默认产品配置行为不变。

实际集成命令`broker_list_connections`在OS独立禁止读写产品`.penguin`目录的子进程中先RED后GREEN，包含DB/sidecar symlink、hardlink和非法/缺失root负向检查。以下均实际exit0，测试组有重叠，不能加成一个总分母。

| 实际检查 | 结果 |
|---|---|
| 最终owned-feature集成命令 | 1/1 |
| owned-feature启动隔离 | 2/2 |
| owned-feature resolver负向 | 4/4 |
| 默认feature启动兼容性 | 1/1 |
| native-feature resolver/启动兼容性 | 5/5 |
| Release fixture artifact拒绝回归 | 29/29 |
| Phase E及安全专项 | 112/112 |

绑定记录=`r1-guarded-isolation-verification.json`；1516个源码文件与dirty diff在最终专项验证前后完全一致。明列产品DB及sidecar文件的opaque hash/metadata无变化。实际编译的integration executable包含fixture标记；这不是新Release构建证明。历史native r9仍是旧二进制。默认/native/owned-feature全量矩阵与新构建已有后续证据（见当前checkpoint）；完整App/历史writer/完整隔离门禁仍开放，R1整体in-progress。旧r3/r4 writer未知，不作整个home隔离通过声明。

## R2：普通权限XPC取证

`launchctl print pid/<owned-root>`已实际返回owned App的originator、creator、creator euid和WebKit实例service PID；service详情包含实例所属domain。PID-domain可见性本身不证明专属归属。继续核验公开libproc身份、严格system executable映射、A/B并行交叉负对照和生命周期/退出，当前尚无Tauri产品ownership通过证据。

首轮`xpc-r2`保留原raw。其脚本误把公开helper的exit1当作缺失PID；该helper实际使用exit3+errno ESRCH。追加audit重新证明两个root缺失，12个已知Library路径全部清理；不改原raw，也不宣称XPC退出。`xpc-r3`未保存失败实例身份，保持失败记录。`xpc-r4`保存实际身份，确认系统Cryptex链接导致路径字符串差异；canonical resolve和same-file身份核验将用于后续实验，不能用字符串后缀或全局同名进程猜测。

launchctl输出是当前OS的诊断格式，不是稳定API；生产取证必须对未知格式、共享或无法分类实例fail closed。当前fixture实验不替代Tauri产品、正式native性能、全home隔离或LaunchServices注册清理证明。

### 解锁后实际运行与独立内容核验

`xpc-r5`完成六个WebKit身份和六项交叉排除，但App的Desktop控制文件读取阻塞，最终使用明列owned-root SIGTERM清理；自然退出不通过，旧raw保留。`xpc-r6`被锁屏preflight阻止，没有启动App。用户解锁后，`xpc-r7`改用专属OS临时目录的控制文件，实际正常终止A/B。独立重读55项artifact/command引用，核验两个root、六个WebKit实例、六项交叉拒绝、A退出后B身份保持，以及八个PID的公开ESRCH退出；12个明列Library路径无残留。仅为owned WKWebView可行性通过，不是Tauri或正式性能通过。

新`r2-fresh-native-build`实际exit0，使用当前Rust/frontend构建，unsigned；不是产品签名发布构建。Tauri第一次双实例实验`tauri-xpc-r1`只检查WebKit三类进程，严格parser拒绝其遗漏的`SafariPlatformSupport.Helper`，因此不接受整组ownership。第二次`tauri-xpc-r2`补取所有active service rows，独立内容核验通过：两个root加八个独立XPC进程，12个实例快照，八项交叉负对照（六项WebKit查询拒绝；两项同名Safari helper查询返回另一实例自己的独立PID）。A受控SIGTERM退出后B的全部四个实例身份保持，再退出B；十个PID均以公开helper的exit3/errno ESRCH确认退出。12个明列Library路径和两个专属DB目录已清理；报告和全部raw保留。

新增`scripts/broker-phase-e-xpc-ownership.mjs`及测试，实际11/11通过。先RED后GREEN覆盖实际字段语法、creator/originator/UID/PID/start/executable、canonical系统文件、private WebKit copy、Safari精确bundle及domain、未知job拒绝、完整service计数、引用文件bytes/SHA/命令和ESRCH。观察系统helper的路径不调用私有framework API。

以上仅关闭普通权限路线的本机可行性疑问。Tauri实验是native harness fixture，受控SIGTERM不是AppKit正常Quit；它没有完整UI最终性能记录，动态wrapper/base输入未完整预冻结。此处描述早期checkpoint；后续runner已有每次XPC资源快照和内容重算，完整归属包、开销和最终候选冻结仍开放，R2/M2/E1总体不通过。不使用脚本外层exit0或status字段代替内容验证。

## R6：真实磁盘满及实际Broker数据库恢复

`r6-owned-filesystem-disk-full-probe-r2.json`实际在专属32MiB HFS+ disk image卷写入32,690,176字节后得到内核errno28/ENOSPC。`r6-owned-compiled-broker-disk-full-and-recovery.json`进一步显式执行新ignored integration场景：实际编译的`broker_list_connections`在OS独立禁止访问产品`.penguin`目录的子进程中报出`database or disk is full`，删除卷内专属filler后成功初始化并读取空的owned数据库。实际1/1通过；镜像卸载、device消失及专属scratch/mount目录清理已核验。明列产品DB/sidecar bytes和metadata从R1专项到本次前后均无变化。

这是实际内核和编译Broker SQLite路线，不是模拟抛出ENOSPC，也不是填满宿主机磁盘。GUI错误展示、故障worker接入、完整11项同候选故障矩阵及8小时native长跑尚未通过；旧worker的模拟quota场景继续标blocked，不将本次专项自动提升为E2通过。

## 完整出口保持开放

### 当前候选回归与显式ignored（23:28终态）

`unlocked-regression-summary.json`六项实际exit0：Phase E及安全专项113/113；默认Rust常规520pass/26ignored，native526pass/26ignored，owned526pass/27ignored；完整Node exit0（dot reporter无精确总数）；diff check exit0。`remaining-ignored-three-configurations-summary.json`对默认/native/owned各26项既有ignored全部显式执行，均26pass/0fail/0ignored；owned新增真实disk-full场景另由`r6-formatted-current-owned-disk-full.json`实际1/1执行，因此owned共27项ignored都有单独实跑证据，不与常规结果相加制造唯一测试总数。

两组验证各自前后1519个源码文件、dirty diff及native artifact完全一致。所有配置恢复明列open/secure namespace/topic及open-only状态；三个精确临时Keychain item的metadata lookup均exit44，专属SQLite目录已清理。产品DB/sidecar至本轮回归后opaque hash/metadata仍0变化。恢复仅针对明列baseline，不证明整个容器数据或全home隔离。

原生构建绑定仅声明编译Rust/frontend输入在构建前后未变；XPC parser和其测试在构建时改动，两个实际源快照保留为`.json.json`文件。不声明全部source/config/overhead最终冻结，不把本轮六项回归提升为全套12项交付门禁、GUI、Windows或release通过。

生产采样的XPC内容重算、产品负载/开销/候选冻结（M2）、至少20次完整cold且全部预算（M3/E1）、完整App走查、磁盘满GUI反馈/故障worker接入及真实WebView故障、8小时native长跑、Windows runtime或明确Phase E例外、兼容性/升级/回滚/SBOM/签名公证及最终完整验证/评审仍须完成。正式20-run依赖隔离/XPC/M2；正式8小时依赖E1关闭。所有失败/blocked raw保留；不借旧M1通过票或旧矩阵将新目标标为完成。
