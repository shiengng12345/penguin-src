# Broker 工作区使用指南

本指南对应 2026-10-14 Complete Visual Rebuild 的本地 Broker 工作区。Broker 保留 Penguin 的全局导航、正常 Developer Mode 登录与模块权限检查。顶部工具栏始终显示当前连接、实际连接证据、连接选择器与命令入口；五个目的地共享同一连接和 Topic 上下文。全局导航之外只有一个约236px的 Broker 侧栏，Explorer 资源树或 Connections 列表复用其下部，主区域承载页面和 Inspector。有有效连接时默认进入 Dashboard，没有有效连接时进入 Connections。

## 一次典型的只读检查

1. 在 **Connections** 选择已保存连接，核对 Admin URL、Broker URL、默认 Tenant/Namespace、认证、TLS 与 Read-only。选择列表项只查看详情；切换 Active 连接会执行一次连接测试。
2. 在 **Dashboard** 查看当前默认 Namespace 的实际采样时间、Topic 总数、采样覆盖与未知项。异常项可定位其实际 Topic。
3. 在 **Explorer** 展开 Tenant → Namespace，按 Namespace 查询和翻页，打开 Topic 资源标签。知道完整 URI 时，可用 **Open topic by full name** 入口进行只读详情验证。
4. 在 Inspector 的六个区域查看 Topic、订阅、Consumer、本次会话指标与 Schema/Policy。阅读共同的来源、时间、告警与暂停状态。
5. 在 **Diagnostics** 核对健康结论与 Endpoint/Capability 证据。需要编辑消息草稿时，从已验证 Topic 打开 **Playground**；只读检查无需 Prepare 或发送。

## Dashboard：当前范围与真实覆盖

Dashboard 的 Overview 来自**当前连接的默认 Namespace**，按现有上限采样 Topic。界面分别显示 Topic total、sampled、truncated、unavailable 与 indeterminate，不把采样范围解释成全 Broker。

Subscription、Consumer、Backlog、Publish 和 Dispatch 的全 Broker 聚合没有可靠现有来源时显示 Unavailable，并说明缺少的数据范围。已观察 Topic 的瞬时指标属于该 Topic，不是集群总量。没有历史来源时，不显示虚构历史曲线、增长百分比或 Broker Recent Activity。连接配置和 Unknown Capability 也不代表健康测量。

Refresh 仅更新当前范围；观察时间表示真实完成的采样，缓存保留原始观察时间。实际测得0、旧快照空、缓存新鲜度未知、没有测量与查询失败分别呈现；没有 Topic 检查不代表没有异常。Namespace 能力失败在 Topic 数为0时仍保留。Findings & checks 用友好名称区分已发现问题与明确 not evaluated 的检查；展开 Finding/Check evidence 可查看完整 kind、精确 observedValue/reason/detail 与目标。Open topic 仅打开报告范围内解析成功的精确 Topic，Namespace 失败不伪造 Topic 动作。

## Explorer 与 Topic Inspector

资源树按需加载 Tenant → Namespace → Topic → Subscription。展开与选择是独立动作；Loading、Empty、Error、Stale 通过对应分支的状态和可展开证据呈现；后台/隐藏说明不会成为资源树节点。一个 Namespace 失败不会清空另一个分支。Subscription 子节点来自已经观察到的 Topic 结果，不会为了展开树遍历所有 Topic。

Namespace 搜索使用现有服务端查询与分页。命令面板搜索当前连接**已观察**的 Topic 和安全命令；它不扫描整个 Broker。完整名称入口接受显式 `persistent://tenant/namespace/topic` 或 `non-persistent://tenant/namespace/topic`，解析完整目标后调用只读详情验证，失败显示实际目标错误。Non-persistent 列表按实际能力显示，Not Measured 或 Unsupported 不会被冒充为已支持。

点击 Topic 会打开或激活资源标签。标签按连接 ID、配置版本、环境 fingerprint 和完整 Topic 名称区分，同名短 Topic 不会合并。标签菜单支持关闭当前、其他或全部标签、复制完整名称、收藏和 Open in Playground；资源标签最多 12 个，超限淘汰最旧的非活动且无正在发送操作的标签。收藏和最近访问只保存本地引用，不保证 Broker 当前仍存在该资源，也不会预取全部详情。

树宽可拖动或用分隔条键盘操作调整，范围为 200–480 px。标签支持左右箭头、Home/End；树与菜单支持其显示的箭头导航、展开/收起、Escape 与焦点返回。Namespace 查询、分页、树展开、滚动和 Inspector 区域会在返回资源时恢复。

Inspector 共享完整 Topic 上下文、persistent domain、来源、准确观察时间、状态、刷新、暂停和告警。切换区域复用基本详情；只有当前可见 Topic 观察器轮询，其他标签保留有界内存快照。选择 Namespace 隐藏 Inspector 并暂停其读取资格；再次点击同一 Topic、Subscription 或命令面板结果会恢复正确 Inspector，保留原区域与缓存。

| 区域 | 可以查看的内容 | 范围与边界 |
| --- | --- | --- |
| Overview | Stats、异常与无法判定项、Producer、Partition Metadata、Aggregate/Per-partition Stats、可展开 Internal Stats/Cursors | 分区详情在明确展开/选择时才请求；缺失值和警告不补零 |
| Messages | 当前消息浏览能力说明，以及 Playground/Subscriptions 导航 | **尚无注册的 browse/peek provider**，没有消息列表、Reader、Ack、Reset 或虚构消息 |
| Subscriptions | 当前 Topic 报告的订阅测量与详情展开 | 保留原始计量范围与未知字段 |
| Consumers | 每个实际订阅的 Consumer 观察 | 不是全 Broker Consumer 列表；未观察、排除和空集合含义不同 |
| Metrics | Topic 瞬时值及本次会话最多 60 个真实样本 | 一点只显示当前点；保留 gap/reset/stale，不插值、不补零，不提供跨重启历史 |
| Configuration | Latest Schema、显式 Specific Schema Version、本地比较、Namespace Retention/TTL/Backlog Policy 与原始证据 | 版本接受非负十进制字符串（最多 128 位），没有版本枚举；Policy 继承/有效值未观察时保持未知，不能编辑 Broker 配置 |

大整数计数保留十进制字符串。未知/null、无 Backlog 等明确 sentinel，以及 Consumer 的 Never/Withheld 时间不会混成零或 Unix 纪元。

## Playground：精确草稿与显式发送

Playground 的目标来自当前已验证 Topic，也可在目标选择区按已观察 Tenant/Namespace 查询和分页，或验证完整 URI。宽窗口并列显示编辑器与结果；紧凑窗口可切换 **Editor / Results**。Prepare 按钮在可用视口内，附加选项和模板可展开。

Payload 支持 UTF-8、JSON、Base64。**Enter 只插入编辑内容，保留空白、换行与 Unicode 字节；不会自动格式化。** Format JSON 是显式操作，保留大整数、指数、字符串转义等 token 语义。Validate 验证当前编码，不发送消息。Undo/Redo 只操作内存草稿。

Message options 中的 **Set message key** 区分未设置 Key 与已设置的空 Key；可选 UTF-8/Base64 编码。Properties 按每行 `key=value` 输入，重复或无效项保持验证错误；Event Time 是可选 Unix 毫秒时间，按现有合法范围校验。

准备和执行分开：

1. **Prepare** 或编辑器内 `⌘/Ctrl+Enter` 只生成冻结预览。它不会 Execute。
2. 预览显示原连接、配置版本、环境、完整 Topic、Payload 字节长度/SHA-256、Key、Properties、Event Time、Allow Rule 和警告。此时编辑器、编码与元数据动态冻结。
3. 用户明确确认后才执行一次；原生侧再次检查完整配置版本、策略、独立凭据、请求 ID 与一次性 confirmation token。Awaiting Confirmation 可以显式取消。

Read-only 始终拒绝 Prepare/Send。关闭 Read-only 也不自动授予写权限：必须匹配批准的 Namespace 或完整 Topic Allowlist；空 Allowlist 拒绝发送。JWT Produce 使用独立于 Admin 的 Produce Credential，普通连接测试不能证明 Producer 权限。OAuth2/mTLS 的 Binary 支持边界由界面实际能力说明保留。

导航到别的页面或连接不会把正在发送的操作改绑到新目标，原目标的 Pending/Receipt 仍可查看。切换配置后的旧 Prepare、Schema、Template、History 响应不会更新新身份。Accepted 表示 Broker 接受，不证明 Consumer 完成。**Unknown Outcome / mayHavePublished 可能已经发布，不能自动重试或自动重发。** Rate Limited 等可确认状态依原请求展示，不生成隐式新发送。

History 只显示本地发送审计元数据，不包含 Payload，不是 Broker 消息历史，也没有 Replay。草稿只在本次工作区内存中按完整身份保留。只有 **Save as template** 经过敏感内容确认才显式保存 Payload；每个环境最多 50 个模板，每个 Payload 最多 256 KiB。应用模板仍核对环境、当前 Schema 与草稿版本；不能把模板保存当成默认自动保存。

## Diagnostics：结论、能力、原始证据

Diagnostics 顶部把 Admin reads、Produce permission、TLS configuration 分列，随后是对齐的 Check / Result / Latency / Observed / Details 检查表与完整 Capability 表。Run checks 调用原有只读端点/握手检查；页面打开不发 Produce 权限探测。Details/Hide 支持键盘展开完整 Request、status、reason、source、准确时间与原始对象；高级连接 ID、配置版本、fingerprint 不占据主层。

| 状态 | 应如何理解 |
| --- | --- |
| Measured | 本次来源实际测得的结果，仍需查看目标与时间 |
| Not Measured | 未执行对应测量；不能解释成 false 或无权限 |
| Unsupported | 对应能力明确不支持 |
| Permission Denied | 实际权限拒绝；不能解释成资源为空 |
| Unavailable | 当前来源不可用，缺少可用测量 |
| Stale | 显示旧观察及其原时间，不标成最新 |
| Error | 请求/解析/其他实际失败，保留准确错误 |
| Clock Skew | 来源或缓存时间有偏差，不能以错误的相对年龄推断新鲜度 |

配置了 TLS/Auth 只说明配置存在，不代表握手或认证已验证。Binary CONNECT 的无 HTTP status 明确显示 Not applicable (non-HTTP)；Binary 可达和 Read-write configured 都不能代替 Produce permission。Admin 与 Binary 端点是不同证据，Admin 成功不能掩盖 Binary 失败；Unknown 不等于 Healthy。

Topic 捕获保留原 Topic/连接/配置和捕获时间，切换连接不会改标签后冒充新证据。Copy 操作复制正在显示的实际证据。导出使用已有**冻结、脱敏、受格式/版本/身份约束的原生预览与保存对话框**，不能导出任意原始 JSON；当前身份不匹配时原生守卫拒绝。保存前核对预览，取消系统保存会保留原冻结预览并显示取消状态，后续成功保存仍需要明确点击 Save；取消不被当作导出成功。

## Connections：选择、配置与安全句柄

列表和详情明确区分选中项与 **Active target**。Test 检查已保存目标；选择详情不会测试。切换 Active 连接测试一次，观察、模板、历史和确认状态都按各自完整身份隔离，不借用其他环境的观察结果。

Edit/Add connection 按五组配置：

| 分组 | 配置内容 |
| --- | --- |
| General | 名称、环境分类、Admin URL 与 Binary Broker URL |
| Authentication | Auth 类型、Admin Token、独立 Produce Credential |
| TLS | 可选 CA PEM 路径、证书验证；保留安全默认值和传输校验 |
| Access | Read-only、批准的 Namespace Allowlist 和完整 Topic Allowlist（每行一项） |
| Advanced | 默认 Tenant/Namespace、颜色、Timeout（ms） |

新连接默认 Read-only 开启、TLS Verify 开启、默认范围 `public/default`、Timeout 10000 ms，Produce 范围默认空。环境标签只用于本地上下文，不证明连通性或环境可信性。

编辑已有连接时密码字段**保持空白**：留空表示保留现有安全句柄，界面不会取回或显示已保存秘密。替换秘密作为单向输入保存，Admin 与 Produce 凭据分别处理。不要为了检查界面填入新 Token。

Save 在存储成功后才结束 Pending；失败保留草稿和明确错误。Test 与 Save 的失败分别显示。Cancel 丢弃未保存草稿。未保存编辑离开到侧栏、命令面板、其他连接、Home、全局模块或 Header Extras 时走同一确认：Keep editing 保留草稿和焦点，明确 Discard 才执行原离开动作。Pending 保存阻止离开；权限撤销仍可立即退出 Broker。新建→再次新建的显式丢弃会清空旧表单会话，不自动保存凭据。Delete 需要明确确认，并移除该连接及其对应安全句柄/本地元数据；它不删除 Broker Topic。

## 快捷键与状态恢复

以下快捷键只在 Broker 内生效，普通目的地快捷键避开输入框、CodeMirror、IME composition、已消费的按键、Dialog 和 Menu，不影响 Penguin 其他模块及隐藏的 `⌘+G` 手势。

| 按键 | 当前动作 |
| --- | --- |
| `⌘/Ctrl+K` | 打开命令面板：安全命令、保存连接、当前已观察 Topic |
| `⌘/Ctrl+F` | 聚焦当前页搜索；无搜索时打开命令面板 |
| `⌘/Ctrl+R` 或输入区外 `r` | 刷新当前范围；Playground 刷新本地 History |
| `⌘/Ctrl+W` | 关闭 Explorer 当前资源标签 |
| Playground 编辑器内 `⌘/Ctrl+Enter` | Prepare 一次；Execute 次数为零 |
| 输入区外 `1 / 2 / 3 / 4 / 5` | Connections / Dashboard / Explorer / Playground / Diagnostics |
| 输入区外 `g / t / o / ?` | Diagnostics / Playground / Dashboard / 快捷键帮助 |
| Explorer 输入区外 `/` | 聚焦 Namespace 搜索 |
| Palette 内 `↑ / ↓ / Home / End / Enter / Escape` | 移动、选择、关闭；关闭返回触发入口焦点 |

重启仅通过既有 `app_kv` 的 `broker.workspace.v1` 恢复有界 UI 元数据：目的地、最多 12 个资源标签、所选 Inspector 区域、树宽、展开/查询/分页/滚动、最多 100 个收藏和 50 个最近访问。损坏、超大或无效引用安全丢弃。自动恢复不包含 Payload、Token、Credential、confirmation token 或 Broker Evidence；显式保存模板是独立流程。

真实服务器快照、草稿与最多 60 个本次会话指标样本只在内存中按完整配置身份管理。树按需加载，大列表虚拟化，只允许当前可见 Inspector 轮询，共享四槽读取预算并去重相同请求。隐藏/离线/非活动观察暂停；逻辑取消不代表已发送的原生网络请求已物理中断。

## 当前验证与证据范围

设计依据：[Complete Visual Rebuild 设计规范](superpowers/specs/2026-10-14-penguin-broker-visual-rebuild-design.md)、[实施计划](superpowers/plans/2026-10-14-penguin-broker-visual-rebuild.md)。当前验收结论、自然测试退出、准确来源/构建/私有索引绑定和实际原生检查，以 [Task 4 集成报告](../.superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/task-4-report.md) 及 [独立最终审查](../.superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/task-4-review.md) 为准。此前 [旧工作区 Task 8](../.superpowers/sdd/2026-10-14-penguin-broker-workspace/task-8-report.md) 是历史候选证据，不能替代当前视觉重建。

Browser fixture 验证真实 React/CodeMirror 渲染、DTO、错误/空/未知状态、键盘、1440×900 / 1280×800 / 1100×740 / 900×600 与八种主题；fixture 的 Prepare/Execute/导出响应只经过隔离传输替身，不能证明真实 Broker 测量或发布。实际普通 Tauri App 的窗口、焦点、导航、表单和原生对话框由独立 Computer Use 记录。真实 Local 只有空或只读数据时，不用 fixture 图冒充原生 populated 证据。未执行、ignored、filtered、失败或开放门禁都不能记作通过。

Broker 小字操作与选中项前景采用局部可读主题色，装饰色、选中背景与焦点轮廓保持原主题；图表与代码高亮不借用这项文字对比结论。观察到的颜色对比、实际图片及自然失败都保留在本轮证据包。

Knowledge 只对本轮拥有的私有存储重索引，源码是业务权威；partial/inferred/not_proven 图谱标签不消失。Task2 曾发生一次默认索引存储尝试且被中断，没有事前存储快照，因此不宣称默认存储未变化或已恢复。此事件及当前私有索引的范围和 SHA 对应关系在报告中分别说明。

当前没有 Messages 浏览 Provider、Topic Create/Delete、Ack/Reset、Policy 编辑、消息 Replay 或跨重启 Broker 指标历史。当前本地无签名 app 构建不证明发布签名、Notarization、Updater、Windows、Swift、旧 Phase E 性能/资源或长期运行门禁完成。
