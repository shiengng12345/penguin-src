# R2 — 冻结讨论输入

日期：2026-10-09。每轮 CC／DS 分别收到以下同一 packet，仅含定向摘录；不是全仓库审计。行号和源文件身份指向文档更新前的历史快照，不代表本次更新后的文档已获审查通过。

Packet：UTF-8，**34635 bytes**，SHA-256 `2279c4b30c7bd27664c2e3ef4ac7dc7a8b60b5520072bffb92220628b570304a`。下方 `text` fence 内为原始 packet；若末尾需要补换行，按声明 bytes 截取即可逐字节恢复。

## Packet

````````text
你是独立技术评审。用户要求讨论 Penguin 旧版 Tauri Pulsar 模块接下来做什么；这是下一步方案审查，不是实施、阶段放行或发布审查。请用简体中文回答。

审查规则：仅使用下面同一份冻结材料，不读取其他文件、不调用工具、不执行命令、不联网、不修改代码或文档。材料是定向摘录，不能宣称全仓库已审计。对未确定的 macOS 能力应标明未知/待验证，不能断言某私有 API、进程名、时间关联或 PPID 可以可靠提供 WebKit XPC 完整归属。新增必过要求须溯源本材料的既有合同；其他改进列建议，不自动扩张门禁。两位评审互不看对方意见。

背景与已观察状态：
- 当前仍继续 Tauri + React + Rust，Swift 迁移暂时搁置。
- A-local、B-local、C-local 已通过，D 为通过但保留已接受环境例外。A/B/C 外部环境仍 deferred，外部 Pulsar 等待 SRE whitelist。
- Phase E：E0 closed，E1/E2/E3 in-progress；整阶段尚未接受。9/11 本机 fault cases 通过，disk-full 和原生 WebView fault blocked；8-hour native long-run、Windows runtime、升级/回滚/签名/公证和最终双审尚未齐全。
- 测试与运行数字来自 2026-09-21 存档，这次没有重跑。文档称 12/12 subprocess checks exit0，并不能替代环境/发布证据。
- 最后修正后的真实 unsigned LaunchServices .app 短跑：5 UI samples，cached switch 28–30ms，cached search 101–107ms，max rAF gap18ms，controlled exit通过；short smoke不是20-run正式证据。之后 debounce75改50，wiring test49ms不请求/50ms请求已记录通过，但 native rerun因屏幕锁定失败，改后的真实效果尚未知。
- 当前代码只能沿 PPID树选进程；runner显式声明 tauri-app-ppid-descendants-only，当前未产生可用WebKit XPC归属artifact。
- WKWebView没有PerformanceObserver longtask，允许独立rAF action-window proxy（可包含compositor/scheduling jitter，不能当longtask等价）；保留原50ms预算。
- 当前工作树dirty，已有用户改动；不重置、不提交、不推送、不广泛删除。本轮仅讨论。
- 不触碰用户DB/Keychain/真实凭据，不连接external/production，不自动执行签名/公证/发布/tag/updater上传；本机fixture需run-scoped、可清理。Windows和external不能由macOS替代；D例外不自动豁免E。

Codex上一条待审建议：
1. 解锁macOS桌面，重建当前native Release，补short smoke与11步GUI走查，检查debounce50真实效果。
2. 补WebKit XPC进程归属证明，将App所用WebView纳入memory/CPU/cleanup。
3. 对同一冻结版本跑正式20轮native参考测量，搜索p95<=100ms且全部已冻结预算通过才关闭E1。
4. E1后补disk-full/WebView faults、8小时原生长跑和Windows验证，关闭E2。
5. E3升级/回滚/兼容/SBOM/签名公证及同候选CC/DS终审；真实external验证等待已批准输入。

请重点回答：
A. 该顺序是否合理？最先应该做什么，哪些可以并行，哪些必须依赖前一出口？
B. XPC归属当前是未实现机制，不是简单补文件。请给最多两个候选取证途径和一个有明确成功/失败出口的可行性验证；普通权限不可证明时怎么办？保持既有标准且不自行授权privilege/VM/修改门禁。不能用进程名、同时出现、nonce文本、字符串标记或全局WebKit RSS总和冒充归属证据。
C. E1正式测量前需冻结哪些内容（source/build/fixture/reference条件/统计样本与分母/暖冷窗口/进程身份及清理/raw artifact）？指出short-smoke、GUI走查与正式20-run各自证明的范围。
D. 是否存在“流程实现与OS可行性未证却先反复跑完整20轮”的浪费？如何设计无需降标准的下一最小里程碑？
E. 不提前冻结或漂移阈值；current-source修改后不能沿用旧测试计数。最终实现双审应评同一候选，意见不是runtime证明。

输出不超过1800中文字：1) VERDICT: ACCEPT_NEXT_STEP / REVISE_NEXT_STEP / INSUFFICIENT_INPUT；2)前三个问题（证实/推断/待验证及对应材料位置）；3)推荐执行顺序表（工作/依赖/证据出口）；4)XPC可行性分支与具体缺失输入；5)对用户最关键的一句话。不得写成Phase E PASS。


===== MATERIAL docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md:13-24 =====
13: ## Global Constraints
14: 
15: - Phase D 的 native/Windows/external accepted exceptions 不自动成为 Phase E 豁免；Phase E 必须单独记录每个未验证 gate。
16: - 所有 evidence record 必须有 `phase`, `stage`, `environment`, `claimClass`, `status`, `command`, `result` 和 `limitations`。
17: - `fixture`、`chromium-stub`、`native-macos`、`windows`、`external-pulsar` 五种 environment 不可互推。
18: - §15.7 的正式性能达标只接受符合参考机条件的 `native-macos` 记录；fixture/Chromium 只做趋势和回归证据。
19: - `reference-performance` 的 native 记录必须同时声明 `result.subject: "penguin-tauri-native-app"`、`result.buildProfile: "release"`、`result.referenceMachine: true`、正整数 `sampleCount` 和每一项 §15.7 budget；debug、shell、sampler 自测和单次观察不能通过该 gate。
20: - native Release 测量允许使用 run-scoped fixture 数据源，但必须显式记录 `result.dataSource` 与 limitation；数据源是 fixture 不等于测量环境是 fixture，也不能把 Chromium 数字升级为 native。
21: - 故障注入和写入操作只允许 run-scoped、可清理的本机 fixture；禁止连接用户 external Pulsar。
22: - 任何 release、签名、公证、发布、tag、updater 外发动作都不自动执行，也不读取或请求签名私钥。
23: - 当前 dirty worktree 属于用户；不执行 reset、checkout、广泛删除或自动提交。
24: - 每个新生产行为先写会失败的测试，观察预期失败后才实现；文档/纯配置 gate 仍要有机器检查。

===== MATERIAL docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md:46-53 =====
46: ## Phase Gates
47: 
48: | Stage | Scope | Entry | Exit |
49: |---|---|---|---|
50: | E0 | Measurement, environment, evidence and release-contract freeze | Phase D owner-accepted closure | Metrics dictionary, environment matrix, fault/security/release checklists and report schema are machine-checked; no unresolved metric meaning; no performance pass claim is emitted |
51: | E1 | Local algorithm/UI trend, native macOS sampling, release-profile build | E0 closed | Local benchmark and browser trend reports are reproducible; native sampling commands exist and either produce bounded evidence or explicitly report environment-blocked; no stub is promoted to reference performance |
52: | E2 | Fault injection, security regression, long-run and cross-platform | E1 closed | Each fault/security scenario has expected/actual/cleanup/result; long-run criterion is frozen before execution; Windows and external remain independent if unavailable |
53: | E3 | Artifact, upgrade, rollback, compatibility and release gate | E2 closed; target matrix known or explicitly scoped out | Artifact hashes, package contents, version/update/rollback checks, SBOM/security report, known limitations and reviewer sign-off are complete; no unapproved publication |

===== MATERIAL docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md:122-139 =====
122: ## Task 3b: Add a native Release reference-measurement harness
123: 
124: **Status:** `IN PROGRESS`; the run-scoped harness, unsigned macOS `.app` Release build path, LaunchServices runner and read-only sampler exist. The latest `.app` smoke reached the final Tauri IPC report and collected five UI runs through the explicit rAF fallback, but the reference measurement remains blocked because the runner proves only PPID descendants and has no source-bound WebKit XPC attribution artifact. This is not a waiver for missing evidence.
125: 
126: **Purpose:** Run the same fixed, local fixture workload inside the actual macOS Tauri Release WebView and collect UI timing plus the owned native process tree. The workload may be synthetic and must not connect to external Pulsar, but the measured application must be a Release build on the declared reference machine.
127: 
128: **Required result metadata:** `subject: "penguin-tauri-native-app"`, `buildProfile: "release"`, `referenceMachine: true`, `dataSource: "fixture"|"isolated-local"`, machine/build identity, bundle executable/Info.plist SHA-256 identities, `launchMode: "launchservices-app"`, `readyTimestampSource: "runner-observed"`, `longTaskApi`, `processOwnershipScope: "tauri-app-plus-webkit-xpc"`, a source-bound `phase-e-native-process-ownership-v1` XPC attribution artifact, owned process-tree samples, `nativeReportChannel: "tauri-ipc-file"`, sample count, and all §15.7 summaries. Exactly one main-thread evidence mode is required per comparable run: either `longTaskApi: "available"` or, when WKWebView does not implement `PerformanceObserver` `longtask`, `longTaskApi: "unavailable"` plus `mainThreadStallApi: "request-animation-frame-gap"`, non-empty raw `uiRuns[].frameGapsMs`, and non-empty action-scoped `pageSwitchFrameGapsMs`/`topicSearchFrameGapsMs` for every UI run. The fallback samples only the measured page-switch and single-search-to-next-paint action windows, uses the frozen 50 ms gate as a conservative user-visible stall proxy, and must state that compositor/scheduling jitter can be included; it is not a claim that the longtask API exists, not equivalent to longtask duration, and never a zero-duration fallback. A missing UI readiness marker, Release profile, report provenance, LaunchServices bundle identity, one consistent main-thread measurement mode, action-scoped fallback samples, WebKit ownership proof/artifact, or reference-machine declaration remains `blocked`.
129: 
130: - [x] Write failing contract/gate tests for missing `buildProfile`, `referenceMachine`, native UI readiness, and incomplete §15.7 summaries.
131: - [x] Close the discovered Topics product-conformance gap needed by this measurement: full-path/short-name search, bounded debounce, `/` focus and Esc clear; backend `PageQuery.search` was already available, so no new network protocol was added.
132: - [x] Add a run-scoped native fixture route/harness that uses the real Tauri WebView but no external Pulsar or user resources; the smoke runner remains blocked until the WebView emits its readiness report.
133: - [x] Build the unsigned macOS `.app` Release artifact without signing, notarizing, publishing, uploading, tagging, or reading signing secrets; `scripts/broker-phase-e-native-build.mjs` runs the native Vite build and `tauri build --no-sign --bundles app --features phase-e-native-harness,tauri/custom-protocol`, then verifies `Penguin.app`, its executable and `Info.plist`.
134: - [x] Add a WebKit-compatible `requestAnimationFrame` frame-gap probe that records raw gaps inside the real Tauri WebView and keeps `PerformanceObserver` as a secondary cross-check when available; unsupported `longtask` remains explicitly unavailable and never becomes zero. The harness now measures page-switch-to-paint and one-way search-to-paint windows without diagnostic IPC inside the timed section, records per-iteration longtask/frame-gap deltas, and resets search outside the timed section. The gate derives `mainThreadStallMs` from those raw action-window gaps and applies the frozen 50 ms proxy threshold with the compositor/scheduling limitation explicit.
135: - [ ] Measure cold start, cached page switch, cached Topic search (now executable through the real Topics search input), `PerformanceObserver` long tasks when available or the explicit frame-gap fallback, idle/active RSS and CPU; record reference-machine conditions and raw samples. The latest `.app` smoke must still be rerun after this instrumentation, and no reference pass is claimed until the 20-run record also has real WebKit ownership evidence.
136: - [x] Keep the native process sampler read-only, use runner-observed CPU-time deltas and app PID evidence, and fail closed when the sampler only proves PPID descendants; do not treat a debug `pnpm tauri dev` sample or unowned WebKit XPC rows as reference evidence.
137: - [x] Bind native raw runs to a source-bound bytes/SHA-256 identity, require nonce-bound Tauri IPC `ready`/`final` messages plus passing controlled-exit evidence, validate ordered timestamps and root ownership, and recompute UI/process summaries and §15.7 budgets in the gate. The hand-authored `--input` transformer is disabled as a reference-evidence producer; missing or mismatched raw runs remain blocked. This is a self-consistency/integrity boundary, not a cryptographic runner-origin attestation.
138: - [ ] Run the native measurement repeatedly enough for the frozen statistics, then write a `reference-performance` record only from actual results; otherwise retain `blocked` with the exact reason. HTTP-only or hand-authored JSON reports are not eligible for the reference record.
139: 

===== MATERIAL docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md:234-244 =====
234: 2026-09-21 native measurement review follow-up: the actual LaunchServices smoke reached the final rAF fallback report (`longTaskApi: "unavailable"`, `mainThreadStallApi: "request-animation-frame-gap"`, five UI runs with raw gaps, controlled exit pass) but was blocked by PPID-only ownership. Its measured `cachedTopicSearchMs` was **186–254ms**, which was above the frozen 100ms budget because the old timed section combined search and clear/restore actions. Claude Code and DeepSeek independently returned `ACCEPT WITH CONDITIONS` for the fallback design and identified the same measurement risks: page-switch timing needed a paint boundary, action-window frame gaps and longtasks needed per-iteration slicing, longtask/fallback modes needed to be mutually consistent, and blocked runs needed raw evidence persistence. The harness and runner have now been patched for those semantics; a fresh Release rebuild/smoke is still required. Neither reviewer closes E1 XPC ownership, E2 environment, E3 release, or final reviewer gates.
235: 
236: 2026-09-21 native measurement correction: after the action-window fix, the unlocked smoke measured cached page switch at **28–30ms**, cached Topic search at **101–107ms**, and max rAF gap at **18ms** across five UI samples. The remaining search overage is attributable to the frozen 75ms debounce plus render boundary, so the product debounce was changed to **50ms** with a red-to-green wiring test (49ms no request / 50ms request); the required real WebView rerun was then blocked by macOS console lock. The recorded smoke remains blocked and is not promoted to a reference pass; an active unlocked console is required to verify the debounce50 result before any 20-run attempt.
237: 
238: 2026-09-21 post-fix reviewer synthesis: Claude Code confirms the direct hand-authored `--input` path is disabled and raw budget recomputation/timestamp/sample checks are present, but says source-bound JSON is still self-consistency rather than cryptographic runner-origin attestation. DeepSeek independently reports the same residual origin gap and the P0-level mismatch that the current runner can only prove PPID descendants while the acceptance contract requires a separate WebKit XPC attribution artifact. Both reviewers agree native final acceptance is not defensible; current reviewer state remains `RESERVATIONS`.
239: 
240: ## Verification and handoff
241: 
242: Before claiming Phase E complete, reconcile every §15.7/§19/§20 requirement against the evidence manifest. A missing native/Windows/external environment is a visible gate with a command and reason, not an inferred pass. Do not publish, tag, sign, upload, or merge release artifacts without a separate explicit user instruction.

===== MATERIAL docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md:1238-1255 =====
1238: ### 15.7 可验证的性能目标
1239: 
1240: 参考测试条件：Apple Silicon、24 GB RAM、Release 构建、一个连接、1,000 个模拟 Topic 名称、最多 50 个当前缓存的详细 Topic 快照。网络性能另以受控延迟测试。
1241: 
1242: | 项目 | 初始验收目标 |
1243: |---|---|
1244: | 冷启动至可交互 | p95 ≤ 2 秒，不包括远端登录/查询等待 |
1245: | 已缓存页面切换 | p95 ≤ 150 ms |
1246: | 已缓存 Topic 搜索 | p95 ≤ 100 ms |
1247: | 无网络等待的主线程长任务 | 常规交互不持续出现 > 50 ms 长任务 |
1248: | 空闲内存 | 整个应用进程组目标 ≤ 250 MiB |
1249: | 上述参考负载活跃内存 | 整个应用进程组目标 ≤ 450 MiB |
1250: | 空闲 CPU | 平均接近 0，参考目标低于单核 1% |
1251: | 8 小时连续运行 | 不存在持续无界增长；记录堆、缓存、连接及任务数量 |
1252: | 应用退出 | 网络任务与 Helper 在受控时间内退出，无常驻遗留进程 |
1253: 
1254: 测量包含 Native 主进程、WebView 相关进程和实际启动的 Helper；报告测量方式，注意共享内存统计的重复计算。达不到目标时提交剖析结果与改进方案，不用“Tauri 本来就省 RAM”替代测试证据。
1255: 

===== MATERIAL scripts/broker-phase-e-process-sample.mjs:53-112 =====
53:   const byParent = new Map();
54:   for (const row of rows) {
55:     const children = byParent.get(row.ppid) ?? [];
56:     children.push(row);
57:     byParent.set(row.ppid, children);
58:   }
59: 
60:   const byPid = new Map(rows.map((row) => [row.pid, row]));
61:   if (!byPid.has(rootPid)) return [];
62: 
63:   const result = [];
64:   const visited = new Set([rootPid]);
65:   const queue = [rootPid];
66:   while (queue.length > 0) {
67:     const pid = queue.shift();
68:     result.push(byPid.get(pid));
69:     for (const child of byParent.get(pid) ?? []) {
70:       if (visited.has(child.pid)) continue;
71:       visited.add(child.pid);
72:       queue.push(child.pid);
73:     }
74:   }
75:   return result.sort((left, right) => left.pid - right.pid);
76: }
77: 
78: export function readMacProcessTable({ exec = execFileSync } = {}) {
79:   const output = exec("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,time="], { encoding: "utf8" });
80:   return String(output)
81:     .split("\n")
82:     .filter((line) => line.trim())
83:     .map((line) => {
84:       const [pid, ppid, rssKb, cpuPercent, cpuTimeRaw] = line.trim().split(/\s+/);
85:       const numeric = [pid, ppid, rssKb, cpuPercent].map(Number);
86:       if (!numeric.every(Number.isFinite)) return null;
87:       const [numericPid, numericPpid, numericRssKb, numericCpuPercent] = numeric;
88:       const timeParts = String(cpuTimeRaw ?? "").split(":");
89:       const seconds = timeParts.length === 3
90:         ? Number(timeParts[0]) * 3600 + Number(timeParts[1]) * 60 + Number(timeParts[2])
91:         : timeParts.length === 2
92:           ? Number(timeParts[0]) * 60 + Number(timeParts[1])
93:           : Number.NaN;
94:       return {
95:         pid: numericPid,
96:         ppid: numericPpid,
97:         rssBytes: numericRssKb * 1024,
98:         cpuPercent: numericCpuPercent,
99:         ...(Number.isFinite(seconds) ? { cpuTimeMs: seconds * 1000 } : {}),
100:       };
101:     });
102: }
103: 
104: function parseLinuxStat(stat) {
105:   const closingParen = stat.lastIndexOf(")");
106:   if (closingParen < 0) return null;
107:   const fields = stat.slice(closingParen + 2).trim().split(/\s+/);
108:   const ppid = Number(fields[1]);
109:   const userTicks = Number(fields[11]);
110:   const systemTicks = Number(fields[12]);
111:   const rssPages = Number(fields[21]);
112:   if (![ppid, userTicks, systemTicks, rssPages].every(Number.isFinite)) return null;

===== MATERIAL scripts/broker-phase-e-native-run.mjs:688-708 =====
688:       machine,
689:       artifact,
690:       processEvidence,
691:       nativeReportChannel: rawRuns.every((run) => run.nativeReportChannel === "tauri-ipc-file")
692:         ? "tauri-ipc-file"
693:         : "http-collector",
694:       longTaskApi,
695:       ...(mainThreadStallApi ? { mainThreadStallApi } : {}),
696:       readyTimestampSource: "runner-observed",
697:       launchMode: launch.launchMode,
698:       processOwnershipScope: launch.launchMode === "launchservices-app"
699:         ? "tauri-app-ppid-descendants-only"
700:         : "bare-binary-root-ppid-descendants-only",
701:       launchBundle,
702:       limitations: [
703:         `The reference run used ${runs} cold starts and ${uiRuns.length} native UI samples.`,
704:         "The fixture uses one connection and 1,000 deterministic Topic names; it does not connect to external Pulsar.",
705:         ...(longTaskApi !== "available"
706:           ? ["The WebView did not expose PerformanceObserver longtask; the accepted requestAnimationFrame frame-gap fallback is recorded as a separate main-thread stall metric."]
707:           : []),
708:         ...(rawRuns.some((run) => run.exitCheck.status !== "pass")

===== MATERIAL scripts/broker-phase-e-native.mjs:81-92 =====
81: function requireProcessOwnershipEvidence(processOwnershipEvidence) {
82:   if (!processOwnershipEvidence || typeof processOwnershipEvidence !== "object" || Array.isArray(processOwnershipEvidence)) {
83:     throw new TypeError("processOwnershipEvidence is required for a WebKit XPC ownership claim");
84:   }
85:   if (processOwnershipEvidence.schemaVersion !== "phase-e-native-process-ownership-v1" ||
86:       processOwnershipEvidence.status !== "pass" ||
87:       processOwnershipEvidence.scope !== "tauri-app-plus-webkit-xpc") {
88:     throw new TypeError("processOwnershipEvidence must be a passing phase-e-native-process-ownership-v1 artifact");
89:   }
90:   return processOwnershipEvidence;
91: }
92: 

END_OF_ORIGINAL_R1_MATERIAL



R2: 修订后的下一步安排（本节取代上面Codex上一条顺序；原材料作为背景保留）。只评本方案，不授予实施/Phase E PASS。请用简体中文，全文不超过1200中文字，分别写VERDICT、残留阻塞或条件、认可的最小下一里程碑。不得以材料缺失直接断言全仓库未冻结。

新增核验发现（完整摘录在后）：
1. 当前可执行gate明确要求E1 native reference-performance PASS+validated budgets才能stageResults.E1=pass；20 cold starts不是本轮新阈值，runner和gate都已有常量20。
2. p95算法已在现有percentile函数里实现（线性插值）。需在执行清单引用现有算法、分别记录cold-start/run/UI/process sample分母并复核不混淆；不能说全仓库没有定义。
3. E2 Windows需要真实PASS或owner明确接受的本阶段例外。目前无E专属accepted例外，D例外不继承；不自动移除Windows，不用一句unavailable关闭门禁。
4. 简略门禁表plan:51和详细合同/当前gate存在文字差异，应作为文档待对齐项，讨论中不能把环境blocked当E1PASS。本轮不修改文件/合同或阈值。
5. 11步GUI走查是progress既有独立gate，本轮不冒充已完成，也不把它自动叠加为20-run硬分母。涉及的行为清单仍应在实际执行前核对。

修订后执行安排：
M1是本轮建议的下一个最小里程碑（工程准备，不是新增正式Gate）：
 A. 在同一候选上，确认桌面解锁，重建unsigned原生Release（harness与product artifact身份分开），做一次有界short smoke，保留成功/失败/blocked raw与退出结果，实际确认debounce50效果。GUI走查可独立记录。
 B. 与A并行开展普通权限下的WebKit XPC归属可行性验证。候选只列OS能否提供可靠responsibility/归属关系，以及App可用公开接口+runner独立核验；这些路径未证可用，不宣称已有API或可靠性。成功需证明归属关系和并行另一个独立WebView/app不被误纳入、进程身份/生命周期与退出的证据；schema通过/同名/同时出现/nonce自报/hash一致性均不足。共享系统服务/一对多关系、无法分类进程不得用全局RSS或相减估算冒充App资源。查不到公开普通权限的可靠机制或分类不完整就明确blocked及原始失败材料。非授权提权/私有API/VM/改变预算不自动执行。
 C. M1结束产物是两个独立结论：改后真实WebView效果（非正式p95验收）与XPC归属机制可用/不可用/仍未知。若归属不可证，正式20轮不启动；给出具体缺失能力/环境，保持门禁未关闭。
M2仅当M1可用且有界smoke链路有效后：冻结当前源码/dirty fingerprint、build/config/fixture/dataSource、参考机/电源/解锁条件、warm/cold和action窗口、p95既有算法、cold-start与UI/process分母、失败/blocked保留规则、identity/cleanup及全部raw。完成受影响自动化回归并对当前source绑定，不沿用9月旧计数。需要对齐简略阶段表与详细gate的文字。
M3仅当M2与XPC机制成功：依照既有20 cold-start要求和全部§15.7预算执行正式native batch，所有失败/blocked原始记录保留，不挑绿、不删除失败凑分母。所有要求PASS才关闭E1。
并行准备：可先制定和测试隔离disk-full/WebView故障工具、明确8h长跑采样/间隔/泄漏/cleanup/退出标准以及Windows输入；这些准备不冒充正式E2已通过。E2完整执行和关闭仍遵循既有依赖及WindowsPASS/单独owner决策，不自设豁免。
后续E3及真实external矩阵按现有标准。最终同候选CC/DS安全/实现/完整证据审查和发布授权是以后工作，不能由本次方案接受替代。

本轮独立意见只回答：上述修订是否适合开始M1，是否还有必须先解决的方案问题？新增实测矩阵不能在没有合同依据时任意固定为必须3次或其他新数字；若只是可行性检查建议，请标注建议。


===== R2 MATERIAL scripts/broker-phase-e-gate.mjs:16-18 =====
16: const STAGES = ["E0", "E1", "E2", "E3"];
17: const REQUIRED_NATIVE_COLD_START_RUNS = 20;
18: const KNOWN_EVIDENCE_LAYERS = new Set(["fixture", "chromium-stub", "native-macos", "windows", "external-pulsar"]);

===== R2 MATERIAL scripts/broker-phase-e-gate.mjs:247-270 =====
247:   if (!Number.isInteger(result?.sampleCount) || result.sampleCount <= 0) {
248:     issues.push("sampleCount must be a positive integer");
249:   } else if (result.sampleCount < REQUIRED_NATIVE_COLD_START_RUNS) {
250:     issues.push(`sampleCount must cover at least ${REQUIRED_NATIVE_COLD_START_RUNS} cold starts`);
251:   }
252:   if (result?.nativeReportChannel !== "tauri-ipc-file") {
253:     issues.push("nativeReportChannel must be tauri-ipc-file so the WebView report cannot be forged through the HTTP fallback");
254:   }
255:   const usesLongTask = result?.longTaskApi === "available";
256:   const usesFrameGap = result?.mainThreadStallApi === "request-animation-frame-gap";
257:   if (usesLongTask === usesFrameGap) {
258:     issues.push("native reference must provide exactly one main-thread evidence mode: PerformanceObserver longtask or an explicit requestAnimationFrame frame-gap fallback");
259:   }
260:   if (usesFrameGap && result?.longTaskApi !== "unavailable") {
261:     issues.push("requestAnimationFrame fallback must explicitly record longTaskApi unavailable");
262:   }
263:   if (result?.readyTimestampSource !== "runner-observed") {
264:     issues.push("readyTimestampSource must be runner-observed; a WebView self-reported timestamp cannot anchor cold-start or process windows");
265:   }
266:   if (result?.launchMode !== "launchservices-app") {
267:     issues.push("launchMode must be launchservices-app; a bare Mach-O spawn is not the shipped macOS application launch path");
268:   }
269:   if (result?.processOwnershipScope !== "tauri-app-plus-webkit-xpc") {
270:     issues.push("processOwnershipScope must include the Tauri app and its owned WebKit XPC processes");

===== R2 MATERIAL scripts/broker-phase-e-gate.mjs:340-348 =====
340:   if (!result?.processEvidence || !Number.isInteger(result.processEvidence.sampleCount) || result.processEvidence.sampleCount <= 0) {
341:     issues.push("processEvidence.sampleCount must be a positive integer");
342:   }
343:   if (!Array.isArray(result?.processEvidence?.runs) || result.processEvidence.runs.length === 0) {
344:     issues.push("processEvidence.runs must contain at least one native run");
345:   } else if (result.processEvidence.runs.length < REQUIRED_NATIVE_COLD_START_RUNS) {
346:     issues.push(`processEvidence.runs must cover at least ${REQUIRED_NATIVE_COLD_START_RUNS} cold starts`);
347:   } else if (result.processEvidence.runs.some((run) => run?.exitCheck?.status !== "pass")) {
348:     issues.push("every processEvidence run must prove a passing controlled-exit check");

===== R2 MATERIAL scripts/broker-phase-e-gate.mjs:940-964 =====
940:   const e1BlockerStart = blockers.length;
941:   if (!hasRecord(records, (record) => record.stage === "E1" && record.environment === "fixture" && record.claimClass === "trend" && record.status === "pass")) {
942:     addBlocker(blockers, "E1.fixture trend", "fixture algorithm trend evidence is missing");
943:   }
944:   if (!hasRecord(records, (record) => record.stage === "E1" && record.environment === "chromium-stub" && record.claimClass === "trend" && record.status === "pass")) {
945:     addBlocker(blockers, "E1.Chromium trend", "Chromium browser trend evidence is missing");
946:   }
947:   const nativeReference = records.find((record) => record.stage === "E1" && record.environment === "native-macos" && record.claimClass === "reference-performance" && record.status === "pass");
948:   if (!nativeReference) {
949:     addBlocker(blockers, "E1.native reference performance", "native macOS reference-performance budgets are not passing");
950:   } else {
951:     const issues = validateNativeReferenceRecord(nativeReference, { sourceRoot });
952:     if (issues.length > 0) {
953:       addBlocker(blockers, "E1.native reference performance", issues.join("; "));
954:     }
955:   }
956:   const nativeRelease = records.find((record) => record.stage === "E1" && record.environment === "native-macos" && record.claimClass === "release" && record.status === "pass");
957:   if (!nativeRelease) {
958:     addBlocker(blockers, "E1.release profile/security", "native release profile and security gate is not passing");
959:   } else {
960:     const issue = validateNativeReleaseRecord(nativeRelease, { sourceRoot });
961:     if (issue) addBlocker(blockers, "E1.release profile/security", issue);
962:   }
963:   if (blockers.length === e1BlockerStart) stageResults.E1 = "pass";
964:   else if (records.some((record) => record.stage === "E1")) stageResults.E1 = "in-progress";

===== R2 MATERIAL scripts/broker-phase-e-gate.mjs:999-1022 =====
999:   const windowsPassRecord = records.find((record) =>
1000:     record.stage === "E2" && record.environment === "windows" &&
1001:     record.claimClass === "fault" && record.status === "pass",
1002:   );
1003:   if (windowsPassRecord) {
1004:     const issue = validateEnvironmentPassRecord(windowsPassRecord, {
1005:       environment: "windows",
1006:       stage: "E2",
1007:       claimClass: "fault",
1008:       schemaVersion: "phase-e-windows-v1",
1009:       subject: "penguin-tauri-native-app",
1010:       sourceRoot,
1011:     });
1012:     if (issue) addBlocker(blockers, "E2.windows", issue);
1013:   } else {
1014:     if (acceptedEnvironmentException(manifest, "windows")) {
1015:       environmentExceptions.push({ environment: "windows", reason: manifest.environmentGates.windows });
1016:     } else {
1017:       addBlocker(blockers, "E2.windows", "Windows evidence is missing and no owner-accepted exception exists");
1018:     }
1019:   }
1020:   if (blockers.length === e2BlockerStart) stageResults.E2 = "pass";
1021:   else if (records.some((record) => record.stage === "E2")) stageResults.E2 = "in-progress";
1022: 

===== R2 MATERIAL scripts/broker-phase-e-native-run.mjs:18-21 =====
18: const DEFAULT_REPORT_PORT = 17_890;
19: const DEFAULT_TIMEOUT_MS = 60_000;
20: const REQUIRED_COLD_START_RUNS = 20;
21: const MAX_HTTP_REPORT_BYTES = 512 * 1024;

===== R2 MATERIAL scripts/broker-phase-e-native-run.mjs:639-648 =====
639:     return record;
640:   }
641:   if (runs < REQUIRED_COLD_START_RUNS && !allowShortRun) {
642:     const record = blockedRecord({
643:       command,
644:       reason: `at least ${REQUIRED_COLD_START_RUNS} cold-start runs are required for the frozen p95 reference measurement`,
645:       machine,
646:       artifact,
647:       referenceMachine: true,
648:     });

===== R2 MATERIAL scripts/broker-phase-e-contract.mjs:103-115 =====
103: export function percentile(samples, rank) {
104:   finiteSamples(samples);
105:   if (typeof rank !== "number" || !Number.isFinite(rank) || rank < 0 || rank > 1) {
106:     throw new RangeError("percentile must be between 0 and 1");
107:   }
108:   const sorted = [...samples].sort((left, right) => left - right);
109:   const index = (sorted.length - 1) * rank;
110:   const lower = Math.floor(index);
111:   const upper = Math.ceil(index);
112:   if (lower === upper) return rounded(sorted[lower]);
113:   const weight = index - lower;
114:   return rounded(sorted[lower] + (sorted[upper] - sorted[lower]) * weight);
115: }

===== R2 MATERIAL docs/pulsar-panel-progress.md:367-373 =====
367: ### 可并行但必须记录结果
368: 
369: 1. **GUI 走查**：启动 `pnpm tauri dev`，按旧 Console 报告的 11 步清单执行；在走查完成前，旧 Console gate 保持未关闭。
370: 2. **Phase A external gate**：`A-local PASS`；`A-external DEFERRED（Blocked/Not run）`，等待 SRE whitelist 后再补 Proxy / Lookup / SASE、目标 Broker/SDK 和明确目标 OS。用户已知悉，本项当前不阻塞本机开发，但仍阻塞真实环境 ready 和 Phase A overall Complete。Linux/Windows secure-store runtime 仍未运行，是否属于产品目标矩阵必须由目标 OS 清单决定。旧 Console GUI 走查单独跟踪，不重复算作 Phase A 证据。若重跑 secure ignored suites，仍必须与 open broker 串行。
371: 3. **Phase B external follow-up**：`B-local Complete` 已关闭；仍需等待 SRE whitelist 后补真实 Broker/SDK、权限、Proxy/Lookup/SASE、规模预算和网络抖动证据。不得把本机 B-local Complete 升级为 external 或 production-ready。
372: 
373: ### Phase C C0 决策（已冻结 2026-09-19）

END_OF_FROZEN_PACKET
````````

## 原始 source manifest

````````json
{
  "docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md": {
    "bytes": 34584,
    "sha256": "ddcce84b94705dad043dfbbc105c1aeeaa032680f0e1130ff98ce4d440c967d1"
  },
  "docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md": {
    "bytes": 91676,
    "sha256": "e7ca26b915cce8b06ea7df92b1aae4cfd15ff5cb50768b22d57e39e0d07d96d5"
  },
  "scripts/broker-phase-e-process-sample.mjs": {
    "bytes": 13713,
    "sha256": "b0a2da9003431b8529adf6d422ecda114d33168bbbed50a0bebe444d447da463"
  },
  "scripts/broker-phase-e-native-run.mjs": {
    "bytes": 30016,
    "sha256": "88eeb7c357ed62be4cfb0e15ff6f1825ac52abca56a8e40aad636fd7a8e63295"
  },
  "scripts/broker-phase-e-native.mjs": {
    "bytes": 16010,
    "sha256": "d9b436d1cff26b2c566fa11fd5b4273b72be7ce9dc278d7b76e87926fdb32ddb"
  },
  "scripts/broker-phase-e-gate.mjs": {
    "bytes": 61020,
    "sha256": "4c44f2ec17f7c7563baff2ae23a6da117ef39bcae51f4917590bbc6189680606"
  },
  "scripts/broker-phase-e-contract.mjs": {
    "bytes": 7555,
    "sha256": "e4e99b9ef024c92b81117731a6ac2ad7248dbc4707b877097db5537bbb04685b"
  },
  "docs/pulsar-panel-progress.md": {
    "bytes": 79899,
    "sha256": "6ce92884ac623439daf85347ea88791b67dfcb6dc09f3dcde398ce28065dbc9c"
  }
}
````````
