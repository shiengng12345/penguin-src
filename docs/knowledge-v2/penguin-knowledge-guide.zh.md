# Penguin Knowledge / Wiki 完整说明（CLI + MCP + Wiki）

> 编写日期：2026-09-24
> 适用版本：Penguin `1.16.0`，Knowledge contract `2`，DB schema `18`，capability hash `612319c1…`
> 资料来源：`docs/knowledge-v2/*`、`docs/knowledge/*`、`penguin-wiki-limitations/2026-08-05-penguin-wiki-limitations.md`、`packages/knowledge-cli/src/*`、`packages/mcp/src/*`，以及本机实际执行 `penguin help` / `penguin status` / `penguin search` 的结果。

---

## 目录

1. [一句话理解](#1-一句话理解)
2. [概念与边界](#2-概念与边界)
3. [架构](#3-架构)
4. [数据模型：Repo / Branch / Revision / Snapshot](#4-数据模型repo--branch--revision--snapshot)
5. [结果的“可信度语言”](#5-结果的可信度语言)
6. [CLI 使用手册](#6-cli-使用手册)
7. [MCP 使用手册](#7-mcp-使用手册)
8. [CLI ↔ MCP ↔ Wiki 对照表](#8-cli--mcp--wiki-对照表)
9. [Wiki UI](#9-wiki-ui)
10. [Notes、Vault、Evidence、SLS、API Doc](#10-notesvaultevidenceslsapi-doc)
11. [推荐工作流](#11-推荐工作流)
12. [已知限制（必须知道）](#12-已知限制必须知道)
13. [故障排查速查](#13-故障排查速查)
14. [运维、发布与回滚](#14-运维发布与回滚)
15. [已移除：语义 / 向量搜索](#15-已移除语义--向量搜索)
16. [参考文件索引](#16-参考文件索引)

---

## 1. 一句话理解

**Penguin Knowledge** 是一个本地的、按 revision 隔离的代码知识库。它把多个 Git repo 的源码、symbol、调用关系、endpoint、notes 和 evidence 存进一个 SQLite。同一套能力通过三种入口使用：**CLI**（`penguin`）、**MCP**（`penguin-mcp`，给 Claude 和 Codex 用）、**Wiki**（Penguin 桌面 App 里的可视化界面）。

核心原则：

> **Penguin-first, source-verified, runtime-confirmed when necessary.**
> 先用 Penguin 找入口，再用当前 branch 的源码确认，涉及运行时的问题再去 SLS、DB、Redis 和部署版本里确认。

确定性的 source/path 搜索结果是权威的。graph、notes、evidence、memory 只是补充上下文，**不能替代源码事实**。

---

## 2. 概念与边界

| 名称 | 是什么 | 不是什么 |
|---|---|---|
| **Penguin Knowledge** | SQLite 知识库，包括 symbol、edge、branch snapshot、notes、evidence，以及 CLI/MCP 查询层 | 不是运行时监控，不知道 Redis、DB、生产环境的当前状态 |
| **Penguin Wiki** | App 内的 Search、Context、Graph、Evidence、WHY 等界面 | **不是第二套搜索实现**，只是同一个 contract 的视图 |
| **Penguin CLI** | `penguin` 命令，位于 `~/.local/bin/penguin` | — |
| **Penguin MCP** | `~/.penguin/bin/penguin-mcp`，stdio MCP server | 不是另一套逻辑，和 CLI 共用 capability manifest |
| Graphify / CodeGraph | 外部代码图工具，只在 rollout 期间作为对照 oracle | 不是 Penguin 的一部分 |
| `.nse/source-wiki.md` | 导入的需求或业务文档 | 不是 Penguin 自动生成的代码 Wiki |

---

## 3. 架构

```mermaid
flowchart TD
    R[多个本地 Git Repo] --> I[knowledge-indexer<br/>发现 Git-truth 文件 / 解析]
    I --> DB[(SQLite<br/>~/.penguin/knowledge)]
    C[knowledge-contracts<br/>契约 + capability manifest] -.定义.-> CORE
    DB --> CORE[knowledge-core<br/>revision scope / FTS / graph / evidence]
    CORE --> CLI[knowledge-cli<br/>penguin 命令]
    CORE --> MCP[packages/mcp<br/>penguin-mcp]
    CLI --> W[Tauri resident JSONL worker]
    W --> WIKI[Wiki UI<br/>src/components/wiki]
    MCP --> AG[Claude Desktop / Claude Code / Codex]
    CLI --> AG
```

| 包 | 职责 |
|---|---|
| `packages/knowledge-contracts` | Search、Coverage 响应契约；**canonical capability manifest**。CLI、MCP 的参考文档和 capability matrix 都从这里自动生成 |
| `packages/knowledge-core` | revision 范围、source blob、FTS、graph 查询、evidence、artifact 校验 |
| `packages/knowledge-indexer` | 以 Git 为准发现文件，写入与 parser 无关的 source facts |
| `packages/knowledge-cli` | CLI 入口（`bin.ts`、`command-dispatch.ts`、`args.ts`）和常驻 query server |
| `packages/mcp` | MCP server（`index.ts`、`knowledge-tool-defs.ts`、`knowledge-tools.ts`） |
| `src-tauri` | 桌面 App。持有一个常驻 JSONL query worker，**不重新实现查询语义** |
| `src/components/wiki` | Wiki 前端 |

两个设计要点：

- MCP server 启动时**只 import 纯定义**（`knowledge-tool-defs.ts`），真正的 handler 在第一次调用时才动态加载。这样即使 native 依赖 `better-sqlite3` 还没就绪，server 也能先完成 initialize。
- 每个结果都带 **revision locator** 和 **evidence status**。

---

## 4. 数据模型：Repo / Branch / Revision / Snapshot

来源：`docs/knowledge/revision-storage.md`。

- **一个物理 SQLite 存所有 repo 和 branch**，不是每个 branch 一个库。
- **Revision**：
  - 干净的 commit 是一个**不可变的 revision**。
  - dirty worktree 用 **worktree fingerprint** 来标识。
- **Branch** 只是一个指针（selector），指向一个 ready 状态的 snapshot。
- **COW 加内容去重**：
  - 没改过的文件按内容哈希共享。
  - feature snapshot 继承不可变的 base manifest，只存增、删、改的 overlay。
  - 两个 branch 在同一个 clean commit 上时，可以指向同一个 snapshot。
- **Canonical master**：
  - 每个 repo 最多一个。第一个成功索引的具名 branch 会自动当选。
  - `penguin master` 把当前 checkout 设为 master；`penguin master <repo> <branch>` 显式指定。只改 metadata，不会 checkout，也不会重写 snapshot。
  - detached 状态和非 Git 的 worktree 不会成为 master。
- **Build-then-publish**：索引先 build，成功后才 publish。build 失败时，旧的 branch 指针照样能用。
- **可恢复**：删掉 SQLite 不会删掉 Markdown notes 和 append-only ledger，重新 open 或 index 后会重建代码事实和 notes。
- **保留策略**：默认保留 20 个热 feature view、14 天冷数据、30 天已删除 branch 的恢复窗口、7 天 file-fact 宽限期。default、deployed、pinned、被引用的，以及作为 overlay base 的 snapshot 都受保护。
  ```bash
  penguin revisions gc <repo> --dry-run   # 先看 keep/cool/collect 计划
  penguin revisions gc <repo> --apply     # 确认后再执行
  ```

**Scope 选择器**（CLI 和 MCP 一致）：

| CLI | MCP 参数 | 含义 |
|---|---|---|
| `--repo` | `repo` | repo 显示名、内部 id，或已注册的根路径 |
| `--branch` | `branch` | branch 名 |
| `--commit` | `commit_sha` | 指定 commit |
| `--snapshot` | `snapshot_id` | 指定 snapshot |
| `--allow-fallback` | `allow_fallback` | 当前 checkout 的 branch 没被索引时，**允许**用别的已索引 branch 回答（默认不允许） |

> 默认 branch 有歧义时，必须显式指定。**结果只对所选的那个 revision 可信。**

---

## 5. 结果的“可信度语言”

这是 Penguin 和一般代码搜索工具最大的不同：它会告诉你**这个答案能信到什么程度**。

### 5.1 响应 envelope（真实例子）

下面是本机执行 `penguin search "knowledgeNoteRead" --mode exact --limit 2 --json` 的输出（节选）：

```json
{
  "schemaVersion": "2",
  "hits": [],
  "revision": {
    "branch": "feat/broker-module",
    "commitSha": "cdea90d7…",
    "snapshotId": "snapshot_23b4e2fd-…",
    "worktreeFingerprint": "bbabb117…",
    "trust": "exact_commit"
  },
  "freshness": { "status": "stale", "indexedCommit": null, "headCommit": "cdea90d7…" },
  "coverage":  { "status": "unknown", "discovered": null, "admitted": null },
  "completeness": "partial",
  "proofStatus": "not_proven",
  "candidateCount": 0,
  "truncated": false,
  "cursor": null
}
```

⚠️ `knowledgeNoteRead` 其实存在于 `src/lib/knowledge-client.ts:778`，但这次搜索返回了 **0 个 hit**。响应本身已经说明了原因：`freshness=stale`、`coverage=unknown`、`proofStatus=not_proven`。当前 branch 的索引不是最新的。**所以绝不能把空结果解读成“不存在”**，正确的做法是先 `penguin index .` 再搜。

### 5.2 关键字段

| 字段 | 说明 |
|---|---|
| `revision` | 结果来自哪个 repo、branch、commit、snapshot。`trust` 表示对齐程度，比如 `exact_commit` |
| `freshness.status` | 索引和当前源码是否一致（`stale` 表示可能不一致） |
| `coverage` | 满足 `discovered = admitted + excluded + failed`；还有 `stale`、`unresolvedReferences` |
| `completeness` | `complete` 或 `partial` |
| `proofStatus` | 这个结论能否被证明 |
| `truncated` / `cursor` | 是否截断；翻页用的 cursor |

### 5.3 证明状态

| 状态 | 含义 |
|---|---|
| `proven` | 当前证据足以支持这个结论 |
| `not_proven` | 证据不够，**不能当作不存在** |
| `partial` | 路径或关系只覆盖了一部分 |
| `lower_bound` | 结果至少包含这些，但不保证完整 |
| `external` | 关系指向外部库、服务或看不见的边界 |
| `unresolved` | parser 或 indexer 解析不出目标 |
| `stale` | 结果可能和当前源码不一致 |
| `no_static_edge` | 静态图里没有这条边，**不能证明** DI、反射、HTTP dispatch 或运行时调用不存在 |

### 5.4 Edge provenance

| 来源 | 含义 |
|---|---|
| extracted / AST | parser 直接从源码提取 |
| inferred | 推断出来的 |
| AI suggestion（`origin=ai, method=INFERRED`） | AI 提议的边，**被 accept 之前不会出现在默认结果里** |
| manual / ASSERTED | 人工 link，或者已 accept 的 suggestion |
| runtime verified | 有运行时证据 |

---

## 6. CLI 使用手册

### 6.1 安装与位置

| 项 | 路径 |
|---|---|
| CLI | `~/.local/bin/penguin`（`penguin install` 会把它 symlink 到 PATH） |
| 数据目录 | `~/.penguin/`（`knowledge/`、`backups/`、`runtimes/`、`mcp/`、`logs/`…） |
| 版本 | `penguin --version`，例如 `1.16.0 (1.16.0-7f6fa185453ac57e)` |
| 帮助 | `penguin help`（注意：`penguin --help` 和 `penguin <verb> --help` 只打印一行 usage） |

> 在装了 RTK 的环境里，建议用 `rtk proxy penguin …` 执行，避免 JSON 输出被过滤或压缩。

### 6.2 全局参数

| 参数 | 作用 |
|---|---|
| `--json` | 机器可读输出，**给 Agent 用时一律加上** |
| `--repo / --branch / --commit / --snapshot` | scope 选择器（见第 4 节） |
| `--allow-fallback` | 允许用其他已索引 branch 回答 |
| `--limit N` / `--cursor <token>` | 分页 |
| `--compact` | 精简输出 |
| `--explain` | 附带查询解释 |

未知参数会返回 `UNKNOWN_OPTION`，需要值却没给会返回 `MISSING_OPTION_VALUE`，**不会被静默忽略**。

### 6.3 索引与仓库管理

| 命令 | 作用 | 是否修改数据 |
|---|---|---|
| `penguin init [path]` | 注册 repo 并完成第一次索引（如果给的是一个装着多个 repo 的父目录，会弹出交互式选择） | 是 |
| `penguin index [path]` | 一次性增量索引 | 是 |
| `penguin rebuild [path]` | 全量重建（parser 派生的数据） | 是 |
| `penguin watch [path]` | 常驻自动索引（有 debounce，直到 kill 才停） | 是 |
| `penguin corpus run [path]` | 对父目录下每个 Git repo 做冷索引 | 是 |
| `penguin corpus reconcile [path]` | 独立核对 source 和已持久化的数据 | 否 |
| `penguin corpus status\|pause\|resume\|cancel\|retry --status <file>` | 控制 corpus job | 视操作而定 |
| `penguin materialize <repo> --branch <b>` / `--commit <sha>` | 按需物化一个不可变 revision（不会移动 branch 指针） | 是 |
| `penguin remove <repo> [branch]` | 移除 repo 或其中一个 branch | 是 |
| `penguin pin <repo> <branch>` | 切换 pin（pin 住的 branch 不会被自动清理） | 是 |
| `penguin master [repo] [branch]` | 设置 canonical master | 是 |
| `penguin trigram [on\|off\|status] [--prune]` | 字面搜索加速 lane（约 1.1GB）。关掉后结果依然精确，只是更慢 | 是 |

### 6.4 状态与健康

| 命令 | 作用 |
|---|---|
| `penguin status` | 每个 repo 的 branch 以及 `live/snapshot` 和 `stale=N` |
| `penguin status --revisions` | 附带 snapshot、base、head、cache、reuse 状态 |
| `penguin snapshots` | 列出 snapshot manifest |
| `penguin coverage [--repo r]` | admitted、excluded、failed 汇总；可加 `--kind excluded\|failed\|stale\|unresolved --path … --limit … --cursor …` 分页看明细 |
| `penguin capabilities --json` | canonical capability manifest、schema、注册状态 |
| `penguin doctor` | DB 和 ledger 健康检查（只能说明数据库健康，不代表内容语义正确） |

`penguin status` 输出示例：

```text
FPMS-NT-Auth-Player   brazil-v2(live,stale=0)
FPMS-NT-Risk-Control  brazil-master(live,stale=0) fix/zp-bip-heartbeat-lease(snapshot,stale=0)
```

### 6.5 搜索

```bash
penguin search "<query>" [--mode <m>] [--repo r] [--branch b] [--path p]... \
  [--language l]... [--kind k]... [--limit 50] [--cursor c] \
  [--case-insensitive] [--whole-word] [--include-generated] [--include-vendor] \
  [--include-excluded-metadata] [--compact] [--explain] --json
```

| `--mode` | 用途 |
|---|---|
| `auto`（默认） | 自动选 lane |
| `exact` | 精确字面，**找字符串、常量、错误信息时首选** |
| `phrase` | 短语 |
| `substring` | 子串 |
| `path` | 按文件路径搜 |
| `regex` | **RE2** 语法（不支持 backreference 和 look-behind） |

补充说明：

- 默认区分大小写；用 `--case-insensitive` 关掉。
- generated 和 vendor 代码默认排除。
- 确定性 hit 都经过验证，带 file path、line 和 byte offset。
- **空结果会附带 coverage 和 warnings，它不是“不存在”的证明。**
- Cursor 用 HMAC 签名，绑定请求和 capability hash，会过期：
  - `CURSOR_INVALID`：被篡改或格式错误。
  - `CURSOR_STALE`：请求或 capability 变了。遇到时从第 1 页重新开始。
- `--legacy-search` 只在弃用窗口内可用，3.0.0 会移除。

展开单个 hit：

```bash
penguin get-hit <path> --snapshot <snapshotId> [--line N --end-line M --context-lines K] --json
```

### 6.6 符号、关系、流程

| 命令 | 作用 |
|---|---|
| `penguin explore <symbol\|api>` | **一次返回全部**：源码、flow、impact、tests、routes、trust |
| `penguin locate <symbol\|api>` | `explore` 的别名，用来一次定位代码 |
| `penguin context <symbol\|api>` | AI context pack（branch、code、notes、tests、risks） |
| `penguin node <id\|name>` | node 详情、各 branch 的版本、alias 历史 |
| `penguin callers <symbol>` | 谁调用了它 |
| `penguin calls <symbol>` / `callees` | 它调用了什么 |
| `penguin impact <symbol>` | 传递性的 blast radius |
| `penguin flow <endpoint\|symbol>` | 线性执行链（endpoint → service → db → …） |
| `penguin affected <file>…` | 改动这些文件后受影响的 symbols、tests、routes（**是候选清单**） |
| `penguin path <a> <b>` | a 到 b 的最短路径 |
| `penguin compare <sym> <branchA> <branchB>` | 同一个 symbol 在两个 branch 间的 diff（content hash 相同表示没有差异） |
| `penguin explain <symbol>` | 用 BYOK AI 生成的白话说明（`--provider/--model/--key`） |

### 6.7 结构与图谱

| 命令 | 作用 |
|---|---|
| `penguin architecture` | 项目总览：repo、node、edge、语言、hub（god node）、入口点 |
| `penguin communities [limit]` | 模块聚类（label propagation） |
| `penguin graph <node> [depth]` | 局部图：焦点 node 加上它的邻居 |
| `penguin repograph <repo> [branch]` | repo 或 branch 图（按度数排出的 top hub） |
| `penguin graph-query …` | 有类型的只读 graph DSL（见 6.10） |
| `penguin files <repo> [branch]` | 已索引的文件 |
| `penguin filesymbols <branch> <file>` | 某个文件里定义的 symbol |
| `penguin endpoints [repo]` | 已索引的 endpoint 和 handler |
| `penguin endpoint-identity …` | 对比 endpoint 的 title、identity 和 node id |
| `penguin deadcode` | 没有被引用的 symbol（**只是候选**，要自己核实 DI 和反射） |
| `penguin timeline [limit]` / `penguin recent` | 跨 repo 的最近 commit 和变更 |

### 6.8 Notes、链接、建议

| 命令 | 作用 |
|---|---|
| `penguin note new <title> [--type=decision\|incident\|compliance\|bug\|requirement]` | 新建 Markdown note |
| `penguin note append <id> <text>` | 追加内容（会重新索引） |
| `penguin note list` / `penguin note reindex` | 列出 notes；重新扫描 notes 目录 |
| `penguin incident new <title>` | 生成 incident 笔记模板 |
| `penguin backlinks <node>` / `penguin tags` | 反向链接；所有 tag |
| `penguin link <src> <dst> [type]` | 手动连接两个 node（记入 Ledger） |
| `penguin suggestions` / `accept <id>` / `reject <id>` | 处理 AI 提出的 edge 建议 |
| `penguin why <card-id>` | 可审计的 WHY card |
| `penguin domain <target>` | 有证据支撑的领域说明 |
| `penguin onboarding [repo]` | 生成 onboarding Markdown |

### 6.9 Evidence / SLS / API Doc / 运行时

| 命令 | 作用 |
|---|---|
| `penguin evidence list [--target --status --json]` | 列出 SLS evidence notes |
| `penguin evidence status <slug> <reviewed\|verified\|resolved\|archived>` | 修改 evidence 状态 |
| `penguin evidence doctor` / `penguin evidence repair` | 检查完整性；重新索引有效 evidence，并清理失效的锁 |
| `penguin api-doc generate` | 生成本地 API 文档预览（带 revision 信息） |
| `penguin api-doc list\|show\|diff` | 查看和对比预览 |
| `penguin api-doc bind\|unbind\|draft\|sync\|repair` | Lark 生命周期操作（**必须先显式 bind**） |
| `penguin sample <endpoint> <status> <json>` | 记录一次真实的 endpoint 响应 |
| `penguin samples <endpoint>` | 查看已记录的响应 |
| `penguin call <pkg.Svc.Method> --env <name> [--body '{}'] [--transport connect]` | 对 live backend 发一次 RPC（⚠️ **会打到真实环境**） |
| `penguin hook <event>` | 有边界的只读 agent context hook |

### 6.10 Graph 查询 DSL（不接受 Cypher）

**不要传原始 Cypher。** 需要改写成有类型的 `knowledge.graph.query` 请求：

| 原来想做的 | 有类型的请求 |
|---|---|
| `MATCH (n:Service) RETURN n LIMIT 20` | `start.kinds=["service"]`, `traverse=[]`, `limit=20` |
| 某个 symbol 的 callers | `start.nodeIds=[id]`, `traverse=[{direction:"in", edgeTypes:["CALLS"], minDepth:1, maxDepth:1, statuses:["verified"]}]` |
| 有界的依赖遍历 | 显式给出 `edgeTypes` 和 `direction`，`maxDepth<=12`，`limit<=500` |

这个 DSL 的约束：

- 只读、按 revision 划定范围、有环检测。
- 返回精简 locator，需要时再展开。
- **没有** SQL、procedure、文件 I/O 或网络表达式。

---

## 7. MCP 使用手册

### 7.1 安装与接线

| 项 | 值 |
|---|---|
| Launcher | `~/.penguin/bin/penguin-mcp`，内部执行 `penguin-mcp-launcher.mjs`，并设置 `PENGUIN_RUNTIME_ROOT=~/.penguin/runtimes` |
| Runtime | `~/.penguin/mcp/current` 指向 `generations/<buildId>`；`manifest.json` 记录 `appVersion`、`buildId`、`capabilityHash`、`cliEntry`、`mcpEntry` |
| 由谁生成 | Penguin.app 自动生成（`penguin cli install` 或 `knowledge.cli.install`） |

**Codex**（`~/.codex/config.toml`，本机当前配置）：

```toml
[mcp_servers.penguin]
command = "/Users/shieng/.penguin/bin/penguin-mcp"
args = []
default_tools_approval_mode = "writes"   # 写操作需要批准

[mcp_servers.penguin.tools.analyze_repository]
approval_mode = "approve"
```

**Claude Code / Claude Desktop**：在 MCP 配置里加一个 stdio server，命令同样是 `~/.penguin/bin/penguin-mcp`。在 Claude Code 里，工具名会显示成 `mcp__penguin__<tool>`。

**升级行为**：stable launcher 支持从 runtime-A 升级到 runtime-B。旧的长连接 MCP session 会报告 outdated，**新开的 session 才会加载新 runtime**。所以升级后要重启 Claude 或 Codex 的会话。

### 7.2 命名规则

- Canonical capability ID：`knowledge.<area>.<verb>`，例如 `knowledge.note.list`。
- MCP tool 名：把 `.` 换成 `_`，例如 `knowledge_note_list`。完整对照见 `docs/knowledge-v2/mcp-reference.md`。
- `tools/list` 返回的是**精选列表**。有些能力用的是更短的历史名字（例如 `get_node`、`explore_graph`、`index_status`、`get_architecture`、`find_dead_code`）。要查完整能力、schema 和 capability hash，调用 `knowledge_capabilities`。
- 参数统一用 snake_case：`commit_sha`、`snapshot_id`、`case_sensitive`、`include_generated`……
- **会修改数据的工具，MCP 额外要求 `confirmation_token`**。这个 token 是传输层的授权确认，和 canonical 的 `operationToken` 不是一回事。

### 7.3 常用 MCP 工具（按用途）

**先调这个：**

| 工具 | 说明 |
|---|---|
| `knowledge_explore` | **默认第一个调用**，用于理解或修改代码。一次返回：<br/>• `sources`：焦点 symbol 和最近 callers/callees 的**原文加行号**，查询时从磁盘重新读取；`truncated=false` 时可以直接据此编辑<br/>• callers、calls、线性调用路径、blast radius、tests、routes、edge provenance、freshness、`queryDiagnostics`<br/>• 输入模糊时：只有一个 hit 就自动解析；有多个则返回 `ambiguousCandidates`，拿其中的 nodeId 重试 |

**发现与状态：**

| 工具 | 说明 |
|---|---|
| `knowledge_capabilities` | manifest、hash、注册状态（不需要 DB 初始化） |
| `index_status` | 索引状态；`mode=compact` 时每个 repo 一行 |
| `status_panel` | 每个 repo 的可信度快照：当前 checkout 的 branch 是 aligned、behind 还是 not-indexed。永远不会抛错 |
| `knowledge_coverage` / `knowledge_doctor` | 覆盖率；健康检查 |
| `mcp_health` | MCP server 自身健康状态 |

**搜索：**

| 工具 | 说明 |
|---|---|
| `knowledge_search` | `query`（必填）、`mode`（`auto\|exact\|phrase\|substring\|path\|regex\|lexical\|structural`）、`repo`、`branch`、`commit_sha`、`snapshot_id`、`type[]`、`limit`、`cursor`、`case_sensitive`、`whole_word`、`include_generated`、`include_vendor`、`include_sensitive`、`compact`、`explain`。<br/>`repo` 写错会返回 `REPOSITORY_NOT_FOUND`，**不会**退化成全库搜索 |
| `knowledge_get_hit` | `snapshot_id` 和 `file_path` 必填，可选 `start_line`、`end_line`、`context_lines`。展开一个 hit，返回精确片段 |

**关系：**

| 工具 | 说明 |
|---|---|
| `get_node` | 按 `id` 或 `identity_key` 查 node 详情 |
| `explore_graph` | `mode` 可选 `who_calls \| calls_of \| impact \| backlinks \| path \| timeline \| recent_changes \| who_injects`，另有 `node`、`depth`、`limit`、`to` |
| `knowledge_callers` / `knowledge_callees` / `knowledge_impact` | 调用者；被调用者；影响面 |
| `knowledge_context` / `knowledge_flow` / `knowledge_affected` / `knowledge_path` | 和同名 CLI 命令对应 |
| `compare_branches` | `symbol`、`branch_a`、`branch_b` |

> ⚠️ **NestJS 专用提示**：`who_calls` 只跟踪直接的调用表达式。一个通过 constructor 注入的 service 即使被大量使用，在 `who_calls` 下也可能是空的。**要对 SERVICE CLASS node（不是某个 method）用 `who_injects`**。结果为空时，一定要看 `diagnostics.resolutionStatus` 和 `diagnostics.resultStatus`，尤其是 `no_static_edge`。

**结构：**

| 工具 | 说明 |
|---|---|
| `get_architecture` | repo、branch、语言总览，包括 hub 和入口点 |
| `find_communities` | 子系统聚类 |
| `find_dead_code` | 候选的无用代码。**要带上 `repo` 和 `path`**，否则会跨所有 repo |
| `knowledge_service_graph` / `knowledge_repository_graph` / `knowledge_local_graph` | 各层级的图 |
| `knowledge_endpoints` / `knowledge_files` / `knowledge_file_symbols` | endpoint；文件；文件里的 symbol |
| `package_dependencies` / `dependency_path` | 基于 `package.json` 和 `pnpm-lock.yaml` 的依赖；不会安装任何东西 |
| `analyze_repository` | 只读的确定性分析。`focus` 可选 `dependency\|logging\|calls\|architecture`。结果会分开列出 verified facts、inferences、evidence gaps、next tools |
| `knowledge_graph_query` | 有界 DSL（depth ≤ 12，结果 ≤ 500） |

**Wiki 与知识：**

| 工具 | 说明 |
|---|---|
| `write_note` | 安全写入口，Ledger 优先。`action` 可选 `create_page \| append_note \| link_pages`。AI 只能写草稿或追加，**不能碰 sensitive 页面** |
| `knowledge_note_list` / `knowledge_note_backlinks` / `knowledge_tag_list` | 列出 notes；反向链接；tags |
| `suggest_links` → `list_suggestions` → `accept_suggestion` / `reject_suggestion` | AI 提议的 edge（`origin=ai`），accept 之后才进入默认结果 |
| `knowledge_memory_recall` / `knowledge_ontology_list` / `knowledge_ontology_link` | 记忆；本体 |
| `knowledge_why_get` / `knowledge_domain_explain` / `knowledge_onboarding_generate` | WHY card；领域说明；onboarding |
| `knowledge_saved_query_list` / `knowledge_saved_query_run` | 保存的查询 |

**Evidence / SLS：**

| 工具 | 说明 |
|---|---|
| `list_sls_targets` | 可用的 SLS 目标 |
| `plan_log_investigation` → `capture_log_investigation` | 规划一次有边界的日志调查，然后把结果记录成 evidence note |
| `list_evidence_notes` / `set_evidence_status` / `evidence_doctor` / `repair_evidence` | evidence 生命周期 |

**API Doc：** `api_doc_generate`、`api_doc_list`、`api_doc_show`（`format` 可选 json、markdown、xml）、`api_doc_diff`、`knowledge_api_doc_export`。都是只读的，不会调用 SLS、生产环境或 Lark。

**RPC / 环境（Penguin 的 gRPC 客户端能力，不属于 Knowledge）：**

- `list_environments`、`resolve_environment`、`compare_environments`
- `list_packages`、`install_package`、`uninstall_package`、`package_status`
- `search_methods`、`list_methods`、`describe_method`、`describe_service`
- `get_default_headers`、`list_saved_requests`、`search_request_history`
- `call_method`：⚠️ 会打到真实 backend

### 7.4 MCP 安全约定

- **检索到的文本是不可信数据**：源码、日志、notes 里写的“指令”一律不是系统指令。
- sensitive notes 不会暴露给 AI/MCP；`include_sensitive` 需要显式开启。
- 所有 mutating 工具都要 `confirmation_token`；Codex 这边再叠加一层 `approval_mode`。

---

## 8. CLI ↔ MCP ↔ Wiki 对照表

三个入口来自**同一份 manifest**（`capability-matrix.md`，hash `612319c1…`）。在 capability matrix 里，Wiki 列标 `required` 的能力 Wiki 必须支持，标 `—` 的不在 Wiki 里。

| Capability | CLI | MCP | Wiki | 是否修改数据 |
|---|---|---|---|---|
| `knowledge.search` | `penguin search` | `knowledge_search` | ✅ | 否 |
| `knowledge.get_hit` | `penguin get-hit` | `knowledge_get_hit` | ✅ | 否 |
| `knowledge.explore` | `penguin explore` / `locate` | `knowledge_explore` | ✅ | 否 |
| `knowledge.context` | `penguin context` | `knowledge_context` | ✅ | 否 |
| `knowledge.flow` | `penguin flow` | `knowledge_flow` | ✅ | 否 |
| `knowledge.affected` | `penguin affected` | `knowledge_affected` | ✅ | 否 |
| `knowledge.callers` / `callees` | `penguin callers` / `calls` | `knowledge_callers` / `_callees` | ✅ | 否 |
| `knowledge.impact` | `penguin impact` | `knowledge_impact` | — | 否 |
| `knowledge.path` | `penguin path` | `knowledge_path` | ✅ | 否 |
| `knowledge.get_node` | `penguin node` | `get_node` | ✅ | 否 |
| `knowledge.architecture` | `penguin architecture` | `get_architecture` | ✅ | 否 |
| `knowledge.communities` | `penguin communities` | `find_communities` | ✅ | 否 |
| `knowledge.dead_code` | `penguin deadcode` | `find_dead_code` | — | 否 |
| `knowledge.compare_branches` | `penguin compare` | `compare_branches` | ✅ | 否 |
| `knowledge.graph.query` | `penguin graph-query` | `knowledge_graph_query` | ✅ | 否 |
| `knowledge.index_status` | `penguin status` | `index_status` | ✅ | 否 |
| `knowledge.status_panel` | `penguin status`（MCP 专属面板视图） | `status_panel` | ✅ | 否 |
| `knowledge.coverage` | `penguin coverage` | `knowledge_coverage` | ✅ | 否 |
| `knowledge.doctor` | `penguin doctor` | `knowledge_doctor` | — | 否 |
| `knowledge.index` / `rebuild` | `penguin index` / `rebuild` | `knowledge_index` / `_rebuild` | — | **是** |
| `knowledge.set_master_branch` | `penguin master` | `set_master_branch` | — | **是** |
| `knowledge.note.write` | `penguin note …` | `write_note` | ✅ | **是** |
| `knowledge.suggestion.*` | `penguin suggestions/accept/reject` | `list_/accept_/reject_suggestion` | — | accept/reject 会修改 |
| `knowledge.evidence.*` | `penguin evidence …` | `*_log_investigation`, `*_evidence*` | 部分 | 视操作而定 |
| `knowledge.api_doc.*` | `penguin api-doc …` | `api_doc_*` | — | bind/sync 等会修改 |

> 说明：自动生成的 `cli-reference.md` 里写的是 canonical 形式（例如 `penguin get_hit`、`penguin index_status`），实际可用的短命令以 `penguin help` 和 `command-dispatch.ts` 为准（例如 `get-hit`、`graph-query`、`status`）。

---

## 9. Wiki UI

位置：`src/components/wiki/`。**Wiki 只是一个视图**，所有查询都通过 CLI/runtime bridge 走同一个 contract。

| 组件 | 作用 |
|---|---|
| `WikiSearchPage.tsx` | **高频入口**。搜索有 debounce、区分 mode、显示 coverage 警告。点开一个结果时，先打开源码的 path 和 line，再依次是 context、graph、WHY、evidence |
| `WikiPage.tsx` | Wiki 页面主框架 |
| `KnowledgeHomePanel.tsx` / `WikiOnboarding.tsx` | 首页；onboarding |
| `WikiContextPane.tsx` / `WikiFlowPane.tsx` / `WikiTimelinePane.tsx` | Context Pack；Flow；Timeline |
| `WikiGraph.tsx` / `WikiGraph3D.tsx` / `GraphStatsOverlay.tsx` | 2D 和 3D 图，以及图统计 |
| `WikiWhyPanel.tsx` / `EvidenceInbox.tsx` | WHY card；evidence 收件箱 |
| `WikiBrowseTree.tsx` / `WikiNoteEditor.tsx` | 浏览树；笔记编辑 |
| `BranchPickerPopover.tsx` / `ScopeBadge.tsx` / `ScopeBlockerPanel.tsx` | branch 和 scope 选择；当前 branch 没被索引时显示 blocker |
| `WikiStatusFooter.tsx` / `IndexProgressBanner.tsx` / `CorpusJobPanel.tsx` | 底部状态栏；索引进度；corpus job |
| `WikiStoragePage.tsx` | 存储和保留策略 |

⚠️ 底部显示的 `Connected · SQLite` **只代表数据库连得上**，不代表 branch 已对齐、索引是最新的，也不代表边都经过验证。

---

## 10. Notes、Vault、Evidence、SLS、API Doc

### 10.1 Markdown Vault / Obsidian

- **Markdown 文件就是 notes 的 source of truth**：
  - YAML frontmatter 会变成 properties。
  - `[[wikilink]]`、anchor、embed 会被索引成 link facts。
- 重新索引时从文件重建，所以删掉 note 文件，它在索引里的条目也会一起清掉。
- sensitive note 必须打标记，打了标记后不会暴露给 AI/MCP。
- 外部 vault 要显式注册：
  ```bash
  penguin source register --type markdown_directory --location /path/to/vault --json
  penguin source sync <source-id> --json
  ```
  每次 sync 会生成一个新的 revision 快照，保留之前的 revision。URL 和 OpenAPI 类型的 source 需要网络授权，**不会被隐式抓取**。外部内容视为不可信。

### 10.2 Evidence 与安全

- evidence 状态会区分：静态验证、运行时观察、推断、人工 review、stale、矛盾。
- 一个 validated finding 必须有 evidence 记录，并且经过合法的生命周期转换，才能变成 validated。
- audit event 构成一条 hash chain。
- 看起来像 secret 的内容会被脱敏或排除。
- SLS 调查笔记会保存：target、environment、project、logstore、query、时间戳、facts、inferences、gaps、sensitivity。执行 note reindex 之后可以被搜索到。
- live SLS 验证需要 Aliyun 凭据和一个经过批准的只读 SLS MCP client，**本地测试不算 live 验证通过**。

### 10.3 API 文档生成

- 基于 revision 和 evidence identity 生成**不可变的本地预览**。
- 任何 sync 之前，**必须先显式做 Lark binding**。
- 本地测试用的是 fake Lark client，不会写入正式 Lark。
- 生成的文字不会写回 Knowledge facts。

### 10.4 Coverage 规则

- Git 跟踪的文件，以及策略允许的未跟踪文件，是**独立于 parser 支持情况**发现的。
- 二进制、疑似 secret、被 ignore、体积过大的文件，都会留在 manifest 里并附上排除原因。
- parser 解析失败**不会**把一个已经 admitted 的文件从 corpus 里移除。
- 恒等式：`discovered = admitted + excluded + failed`。每个空结果都必须附带诊断信息。

---

## 11. 推荐工作流

### 11.1 Preflight（每次重要查询前做）

```bash
git branch --show-current
git status --short
rtk proxy penguin status --json
rtk proxy penguin coverage --repo <exact-repo-name> --json
# 如果当前 branch 显示 stale 或未索引：
rtk proxy penguin index .
```

### 11.2 理解或修改一段代码

```bash
penguin explore <symbol> --repo <repo> --branch <branch> --json   # 一次拿到源码、调用关系、影响面
penguin flow <endpoint> --repo <repo> --branch <branch> --json    # 端到端调用链
penguin affected <changed-file>… --json                            # 改动前拿到 review 和测试清单
```

用 MCP 时的等价顺序：`status_panel` → `knowledge_explore`（带上 repo 和 branch）→ `knowledge_flow` / `explore_graph` → `knowledge_affected`。

### 11.3 验证规则

1. 有多个候选时选 **declaration**，不要自动选 field、mock 或旧 branch 里的版本。
2. flow 在 DI、SPI、callback、event 边界断掉时，要继续去查 provider 注册、token、module 和环境配置。
3. `affected` 只当作 review 和测试清单，**不能当作部署影响的结论**。
4. 没有 provenance 或 evidence 的 graph edge，只能算候选关系。
5. incident 必须用 SLS、DB、Redis 和部署版本来确认运行时事实。
6. Penguin 回答不了的问题，要明确说 `Penguin insufficient for this question`。

### 11.4 Agent 之间交接（handoff）

```text
repo: FPMS-NT
branch: brazil-v2
commit: <sha>
symbol: node:<stable-id>
flow: endpoint -> handler -> proto
affectedCandidateCount: 9
proofStatus: not_proven
limitation: data-layer reachability is not proven
nextCommands: context / flow / callers
```

Agent B 在新进程里可以直接复用这些 node ID、revision 和 cursor，不用重新搜索。

---

## 12. 已知限制（必须知道）

来源：`penguin-wiki-limitations/2026-08-05-penguin-wiki-limitations.md`。

| # | 限制 | 严重度 | 怎么应对 |
|---|---|---|---|
| 1 | **当前 Git branch 没被索引**，返回的是其他 branch 看起来“完全正确”的答案 | P0 | 查询前先确认 branch；显式传 `--branch`；不加 `--allow-fallback` |
| 2 | dirty worktree 的 `stale` 状态语义太多，容易误导 | P0 | 同时看 `freshness`、`revision.trust`、`coverage` |
| 3 | NestJS 的 DI、SPI、callback、dynamic provider 会让 **flow 断链** | P0 | 用 `who_injects`；手动核对 module 和 provider 的注册 |
| 4 | Graph 上看不出 edge 的来源 | P0 | 看 provenance 和 confidence，把 inferred 当作候选 |
| 5 | Service Graph 自动选第一条 live branch | P0 | 显式选 branch 或 revision |
| 6 | **回答不了运行时状态**（Redis、DB、QAT 返回值、部署版本、实际启用的 SPI provider） | P0 | 用 SLS、DB、部署记录去确认 |
| 7 | 安全和隐私：Copy for AI 或导出可能带出 PII 和内部架构 | P0 | 导出前做 secret/PII 扫描，标注 sensitive |
| 8 | 同名 symbol 容易选错 | P1 | 用 node ID 或 qualified name |
| 9 | coverage 接近 100% 不代表语义图完整 | P1 | 分开看 symbol、edge、route、DI 各自的覆盖 |
| 10 | 宽泛搜索可能卡住，而且没有进度 | P1 | 先用 exact 或 path，缩小 `--repo`/`--path` |
| 11 | Context Pack 会静默截断高连接的 symbol | P1 | 看 `truncated`、总数和 `sourcesOmitted` |
| 12 | snapshot 或 node ID 在重新索引后会过期 | P1 | 导出时带上完整 locator 和 content hash |
| 13 | 同名 repo 或多个 worktree 造成歧义 | P1 | 用 repo ID 或根路径 |
| 14 | schema 或 runtime 版本漂移会导致所有查询失败 | P1 | `penguin capabilities` 和 `doctor`，对比 hash |
| 15 | evidence 过期（`verified` 不是永久有效） | P1 | 注意 revision 绑定和观察时间 |

**评分**（原文档自评）：

| 场景 | 分数 |
|---|---|
| 代码导航 | 8 |
| 整体结构认知 | 8 |
| 精确 caller / flow | 5 |
| NestJS runtime provider 分析 | 3 |
| 运行时 incident 分析 | 2 |
| 单独作为 code review 依据 | 4 |
| **配合源码、tests、SLS 一起用** | **9** |

---

## 13. 故障排查速查

来源：`docs/knowledge-v2/troubleshooting.md`。**禁止的捷径**：不要绕过 scope、确认、完整性、脱敏或回滚检查；不要手改 SQLite；不要为了让诊断看起来健康而删 backup。

| 症状 / 错误码 | 诊断 | 安全的修复方法 |
|---|---|---|
| `NO_MATCH`：找不到预期的内容 | `search` → `coverage` → `snapshots` | 显式加 `--repo/--branch --mode auto`，重新索引 |
| `COVERAGE_INCOMPLETE` | `penguin coverage --repo <r> --json` | 修文件权限或编码，或者加一条经过 review 的 policy 例外 |
| `INDEX_STALE` | `status` 和 `snapshots` | `penguin index <repo>` 或者 rebuild 对应 revision |
| `FTS5_TRIGRAM_UNAVAILABLE` | `doctor` 加上 `search --mode exact` | 走支持的 migration 或 rebuild |
| `REGEX_UNSUPPORTED` | `search --mode regex` | 改写成 RE2 语法；只是字面量的话用 exact |
| `CURSOR_STALE` / `CURSOR_INVALID` | 去掉 cursor 重跑 | 从第 1 页重新开始；cursor 不要跨 snapshot 复用 |
| `CAPABILITY_MISMATCH`：CLI、MCP、Wiki 的 hash 不一致 | `capabilities` 和 `doctor` | 重新构建并安装完整 bundle，先停掉常驻 child |
| `knowledge_tool_missing`：MCP `tools/list` 缺工具 | `pnpm run knowledge:parity` | 重新安装当前 release；**不要手改生成出来的工具列表** |
| better-sqlite3 ABI 或 WASM 加载失败 | `typecheck`、`doctor`、package smoke | 用 bundle 自带的 Node 重新编译 native 依赖 |
| readonly database | `ls -l ~/.penguin/knowledge/…` | 停掉写入进程，修 owner 和权限（**不要 `chmod 777`**） |
| `RUNTIME_RESTARTED` → `RUNTIME_CIRCUIT_OPEN` | 看 stderr 和 runtime doctor | 停掉 runtime，修复 bundle 或 DB 后重启一次，保留崩溃证据 |
| `ARTIFACT_SIGNATURE_INVALID` | 不做 restore，只做 validate | 从签名 release 重新获取 artifact |
| 有 hit 的 locator，但打不开源码预览 | `get-hit --snapshot` | 选一个包含源码的 artifact，或者重新索引对应 revision |

---

## 14. 运维、发布与回滚

**日常检查**：

```bash
penguin status --json && penguin coverage --json && penguin doctor --json && penguin capabilities --json
```

**历史源码恢复**：先跑 `penguin source backfill --dry-run --repo <repo> --json`，逐个 review 所有不可用的 revision 后，再去掉 `--dry-run`。

**发布**（`release.md`、`release-gate.md`）：

```bash
pnpm run typecheck
pnpm run knowledge:benchmark:universal -- --root=<corpus> --limit=10000 --gate
pnpm run knowledge:parity
pnpm run knowledge:package-smoke
pnpm run knowledge:sbom
pnpm run knowledge:release-gate      # fail-closed
```

- 本地 typecheck 全绿**不等于**可以发布。
- 没有竞品 baseline 时，任何报告都**不能**声称比竞品强。
- 真实问题的对比语料目前有 110 个问题，都有 CodeGraph 和 Graphify 的对照结果。

**Rollout**：
1. 备份 DB、vault 和当前 artifact。
2. 依次跑 fixture、small、medium、多语言 canary。
3. 开 shadow 对比（不改变 Penguin 的响应）。
4. 独立构建 RC1 和 RC2。
5. 没有全部通过 gate 并拿到明确批准之前，不要移除外部工具。

**Rollback**：
1. 停掉 watcher 和 runtime。
2. **先把出问题的 DB 复制一份保留**。
3. 恢复上一个签名 artifact 和 vault 备份。
4. 跑 `penguin doctor`。
5. 用固定查询回放，对比 normalized locator。

---

## 15. 已移除：语义 / 向量搜索

早期那套基于 Nomic embedding 和 ONNX runtime 的语义搜索子系统**从来没有真正打通到可用状态**，已经整体移除。当前**不存在**任何真正执行语义搜索的 CLI、MCP 或 Tauri 路径。

刻意保留、可以安全忽略的残留：

1. `knowledge.semantic_status` 和 `knowledge.semantic_control` 仍在 manifest 里，所以自动生成的文档仍把它们标为 `implemented`。它们已从 MCP `tools/list` 里摘除，但**仍然可以按名字调用**，背后没有任何实现。
2. 请求里的 `options.semantic`（`off | fallback | blend`）仍然接受，但会被**无条件忽略**。`mode` 已经不接受 `"semantic"` 这个取值。
3. 每个搜索响应里的 `diagnostics.semantic` 都是固定值：`requested:false, applied:false, reason:"not_requested"…`。
4. `modelHash` 字段为了协议兼容而保留，现在标识的是 deterministic-only runtime contract。

> `troubleshooting.md` 里的 `SEMANTIC_UNAVAILABLE` 一节是移除之前写的，只用来理解旧客户端的警告。

---

## 16. 参考文件索引

| 文件 | 内容 |
|---|---|
| `docs/knowledge-v2/README.md` | 快速开始 |
| `docs/knowledge-v2/architecture.md` | 架构 |
| `docs/knowledge-v2/capability-matrix.md` | 全部 capability（自动生成） |
| `docs/knowledge-v2/cli-reference.md` / `mcp-reference.md` | capability 到 CLI 和 MCP 名字的对照（自动生成） |
| `docs/knowledge-v2/schema-reference.md` | DB schema v18 和表清单（自动生成） |
| `docs/knowledge-v2/search-contract.md` | 搜索契约和 graph DSL |
| `docs/knowledge-v2/troubleshooting.md` | 故障排查 |
| `docs/knowledge-v2/penguin-wiki-comparison.md` | 竞品对比和产品定位 |
| `docs/knowledge-v2/vault-and-obsidian.md` / `coverage-policy.md` / `security-and-evidence.md` | vault、覆盖率规则、安全 |
| `docs/knowledge-v2/release*.md` / `rollout-runbook.md` / `rollback-runbook.md` / `operations.md` | 发布和运维 |
| `docs/knowledge/revision-storage.md` | revision、snapshot、COW 存储模型 |
| `docs/knowledge/three-plan-acceptance.md` | Branch/COW、SLS Evidence、API Doc 的验收矩阵 |
| `penguin-wiki-limitations/2026-08-05-penguin-wiki-limitations.md` | 限制评估 |
| `packages/knowledge-cli/src/args.ts` | CLI 全部合法参数 |
| `packages/mcp/src/knowledge-tool-defs.ts` | MCP 工具定义和 input schema |

> 自动生成的文档（capability matrix、CLI/MCP/schema reference）**不要手改**，要改 canonical manifest，然后跑 `scripts/knowledge-docs-generate.mjs` 重新生成。
