// Agent 任务 stand-ins for the harness (made-up data only: demo-/sample- names, req-* ids, SA / DEMO sites).
// URL params: `run=running|done|partial|failed` (the run page / the in-page card), `ai=running|done|partial|failed`
// (the AI 排查 card after its button is pressed), `cli=none` (no agent can run).
type Args = Record<string, unknown>

const q = new URLSearchParams(location.search)
const now = Date.now()
const min = 60_000

const TEMPLATES = [
  { id: "builtin-patrol", name: "只读巡检", builtin: true, kind: "patrol", instructions: "…", target: "none", tools: ["argocd_list_apps", "argocd_app", "grafana_alerts", "sls_error_summary", "jenkins_builds", "broker_overview"], maxMinutes: 15, maxToolCalls: 60, updatedAt: 0 },
  { id: "builtin-alert", name: "告警初诊", builtin: true, kind: "alert", instructions: "…", target: "alert", tools: ["grafana_alerts", "sls_logs", "argocd_history", "jenkins_builds"], maxMinutes: 3, maxToolCalls: 30, updatedAt: 0 },
  { id: "builtin-pod", name: "Pod 为什么挂", builtin: true, kind: "pod", instructions: "…", target: "pod", tools: ["argocd_pod", "argocd_events", "sls_pod_logs", "jenkins_image_origin"], maxMinutes: 3, maxToolCalls: 30, updatedAt: 0 },
  { id: "builtin-release", name: "发布卡在哪里", builtin: true, kind: "release", instructions: "…", target: "app", tools: ["argocd_app", "argocd_events", "argocd_diff", "jenkins_builds"], maxMinutes: 3, maxToolCalls: 30, updatedAt: 0 },
  { id: "tpl-0000000000000000000000000000wallet", name: "钱包发布后检查", builtin: false, kind: "custom", instructions: "只看 sample-wallet-api 和它用到的 Pulsar 队列有没有积压。", target: "none", tools: ["argocd_app", "sls_logs", "broker_queue_snapshot"], maxMinutes: 5, maxToolCalls: 30, updatedAt: now - 2 * 86_400_000 },
]

const ev = (text: string, requestId: string | null, link: string | null) => ({ text, requestId, link })
const FINDINGS = [
  { key: "argocd:demo-orders-api:crashloop", severity: "P0", module: "argocd", title: "demo-orders-api 一直在重启（OOMKilled）", certainty: "confirmed", compare: "new", suggestion: "内存上限 512Mi 可能不够：先看内存曲线，再决定调大还是查泄漏。",
    evidence: [ev("Pod demo-orders-api-7d9c6 重启 14 次，上次退出 OOMKilled", "req-3f81c2", "penguin://open/argocd?site=SA&env=UAT&app=demo-orders-api"), ev("日志 09:12:44 OutOfMemoryError", "req-3f81d0", "penguin://open/sls?logstore=demo-orders-log")] },
  { key: "grafana:payment-success-rate", severity: "P1", module: "grafana", title: "告警「支付成功率下降」一直在响", certainty: "likely", compare: "new", suggestion: "很可能和上一条同一个原因。", evidence: [ev("告警规则 payment-success-rate 08:52 开始", "req-3f81e4", null)] },
  { key: "sls:sample-wallet-api:redis", severity: "P1", module: "sls", title: "sample-wallet-api 报错变多（connection refused: redis）", certainty: "likely", compare: "still", suggestion: "查 UAT 的 Redis 是不是在维护。", evidence: [ev("ERROR 每分钟约 120 条，昨天同时段 20 条", "req-3f8201", null)] },
  { key: "jenkins:demo-report-job", severity: "P2", module: "jenkins", title: "demo-report-job 最近 3 次构建失败", certainty: "confirmed", compare: "still", suggestion: "请任务负责人看 ReportExportTest。", evidence: [ev("demo-report-job #218", "req-3f8233", null)] },
  { key: "argocd:demo-gateway-internal:outofsync", severity: "P2", module: "argocd", title: "demo-gateway-internal 没同步（差 1 个 ConfigMap）", certainty: "confirmed", compare: "still", suggestion: "确认差异是不是故意的；要同步请你自己在 Argo 页面点。", evidence: [ev("差异 demo-gateway-internal", "req-3f8248", null)] },
  { key: "sls:demo-orders-api:debug", severity: "P3", module: "sls", title: "demo-orders-api 每分钟 300 条 DEBUG 日志", certainty: "insufficient", compare: "still", suggestion: "", evidence: [] },
  { key: "argocd:example-risk-engine:degraded", severity: "P1", module: "argocd", title: "example-risk-engine 不健康（Degraded）", certainty: "likely", compare: "fixed", suggestion: "", evidence: [ev("应用 example-risk-engine", "req-3f8270", null)] },
]

const usage = (ms: number, calls: number, cost: number | null) => ({ ms, toolCalls: calls, turns: 12, costUsd: cost, inputTokens: 210_000, outputTokens: 4_200 })
function run(id: string, templateId: string, name: string, status: string, startedMinAgo: number, extra: Record<string, unknown> = {}) {
  const startedAt = now - startedMinAgo * min
  return { id, templateId, templateName: name, site: "SA", env: "UAT", target: null, agent: "claude", origin: "tasks", status, startedAt, endedAt: status === "running" ? null : startedAt + 6 * min + 12_000, maxMinutes: 15, maxToolCalls: 60,
    usage: usage(status === "running" ? 125_000 : 372_000, status === "running" ? 9 : 41, status === "running" ? null : 0.84), denied: 0, report: null, error: null, errorDetail: null, ...extra }
}
const REPORT = { summary: "一共 6 个问题，最要紧的是 demo-orders-api 内存不够一直重启，「支付成功率下降」告警很可能也是它引起的。比上次多了 2 个，修好了 1 个。", findings: FINDINGS, incomplete: [], drafts: [{ action: "rollback", label: "回滚 demo-orders-api 到上一版", reason: "重启从今天 09:05 发布后开始" }], startedAt: "09:05 MYT", parsed: true, previousRun: "run-prev" }
const PARTIAL = { ...REPORT, incomplete: ["sls_logs：还有下一页没读", "grafana_query：结果太长，被截断", "到了最多工具调用次数（30 次），被停下，没查完"], findings: FINDINGS.slice(0, 3).map((f) => ({ ...f, certainty: f.certainty === "confirmed" ? "likely" : f.certainty })) }

const RUNS = [
  run("run-live", "builtin-patrol", "只读巡检", "running", 2),
  run("run-done", "builtin-patrol", "只读巡检", "done", 400, { report: REPORT }),
  run("run-pod", "builtin-pod", "Pod 为什么挂", "partial", 300, { denied: 1, env: "QAT", agent: "codex", origin: "pod", target: { kind: "pod", name: "demo-orders-api-7d9c6", detail: "" }, maxMinutes: 3, maxToolCalls: 30, usage: usage(178_000, 30, null), report: PARTIAL }),
  run("run-stop", "builtin-release", "发布卡在哪里", "stopped", 1100, { env: "QAT", target: { kind: "app", name: "sample-wallet-api", detail: "" }, report: { ...PARTIAL, summary: "", findings: [], incomplete: ["你点了停止，没查完"], parsed: false } }),
  run("run-fail", "builtin-patrol", "只读巡检", "failed", 1400, { site: "DEMO", env: "QAT", agent: "codex", error: "EXIT_1", errorDetail: "Not logged in", usage: usage(4_000, 0, null) }),
  run("run-mine", "tpl-0000000000000000000000000000wallet", "钱包发布后检查", "done", 2900, { report: { ...REPORT, summary: "钱包没有积压，只有 Redis 报错还在。", findings: FINDINGS.slice(2, 4), previousRun: null } }),
]

const stamp = (seq: number, sec: number, event: Record<string, unknown>) => ({ seq, at: now - 125_000 + sec * 1000, event })
const EVENTS = [
  stamp(1, 4, { kind: "step", id: "t1", tool: "argocd_list_apps", args: { site: "SA", env: "UAT" } }), stamp(2, 6, { kind: "stepDone", id: "t1", ok: true, text: "46 个应用" }),
  stamp(3, 17, { kind: "step", id: "t2", tool: "argocd_app", args: { app: "demo-orders-api" } }), stamp(4, 19, { kind: "stepDone", id: "t2", ok: true, text: "Degraded" }),
  stamp(5, 25, { kind: "step", id: "t3", tool: "argocd_pod", args: {} }), stamp(6, 27, { kind: "stepDone", id: "t3", ok: true, text: "restarts 14" }),
  stamp(7, 49, { kind: "step", id: "t4", tool: "sls_logs", args: { query: "OutOfMemoryError" } }), stamp(8, 53, { kind: "stepDone", id: "t4", ok: true, text: "32 条" }),
  stamp(9, 78, { kind: "denied", id: "t5", tool: "argocd_restart_pod" }),
  stamp(10, 92, { kind: "step", id: "t6", tool: "grafana_query", args: {} }), stamp(11, 95, { kind: "stepDone", id: "t6", ok: true, text: "6h" }),
  stamp(12, 100, { kind: "said", text: "demo-orders-api 是内存用满被杀的。现在看告警，确认「支付成功率下降」是不是同一个原因。" }),
  stamp(13, 118, { kind: "step", id: "t7", tool: "grafana_alerts", args: { env: "UAT" } }),
]
const DONE_EVENTS = [...EVENTS.filter((e) => e.event.kind !== "denied"), stamp(14, 121, { kind: "stepDone", id: "t7", ok: true, text: "3 条告警" }), stamp(15, 130, { kind: "raw", line: "{\"type\":\"rate_limit_event\"}" })]

const CLI = q.get("cli") === "none"
  ? [{ agent: "claude", path: "/Users/you/.local/bin/claude", version: "2.1.332 (Claude Code)", signedIn: false, canRun: false, signInCommand: "claude auth login" }, { agent: "codex", path: null, version: null, signedIn: null, canRun: false, signInCommand: null }, { agent: "gemini", path: null, version: null, signedIn: null, canRun: false, signInCommand: null }]
  : [{ agent: "claude", path: "/Users/you/.local/bin/claude", version: "2.1.332 (Claude Code)", signedIn: true, canRun: true, signInCommand: null }, { agent: "codex", path: "/Users/you/.local/bin/codex", version: "codex-cli 0.171.0", signedIn: true, canRun: true, signInCommand: null }, { agent: "gemini", path: null, version: null, signedIn: null, canRun: false, signInCommand: null }]

const RUN_MODE = q.get("run") ?? q.get("ai")
function triageRun(kind: string, target: { name: string }) {
  const tpl = TEMPLATES.find((t) => t.kind === (kind === "app" ? "release" : kind))!
  const base = run("run-triage", tpl.id, tpl.name, RUN_MODE === "done" ? "done" : RUN_MODE === "partial" ? "partial" : RUN_MODE === "failed" ? "failed" : "running", 1, {
    origin: kind, target: { kind, name: target.name, detail: "" }, maxMinutes: 3, maxToolCalls: 30, usage: usage(RUN_MODE === "running" ? 48_000 : 132_000, RUN_MODE === "running" ? 7 : 16, RUN_MODE === "running" ? null : 0.31) })
  const findings = kind === "pod"
    ? [{ key: "oom", severity: "P0", module: "argocd", title: "死因：OOM（内存用满被杀）— 是它", certainty: "confirmed", compare: null, suggestion: "退出原因 OOMKilled、退出码 137，从 Pod 的 lastState 读到。", evidence: [ev("lastState.terminated.reason=OOMKilled exitCode=137 09:12:44 MYT", "req-3f81c2", "penguin://open/argocd?site=SA&env=UAT&app=demo-orders-api")] },
       { key: "probe", severity: "P3", module: "argocd", title: "探针 / RBAC / 拉镜像 — 不是", certainty: "likely", compare: null, suggestion: "事件里没有 Unhealthy、Forbidden、ErrImagePull。", evidence: [ev("argocd_events：最近 1 小时 0 条相关事件", "req-3f81c4", null)] },
       { key: "code", severity: "P2", module: "jenkins", title: "镜像 → 构建 #406 → 提交 be2b449", certainty: "insufficient", compare: null, suggestion: "", evidence: [] }]
    : kind === "app"
      ? [{ key: "stuck", severity: "P1", module: "argocd", title: "卡在 Rollout：ApisixRouteCreateError … forbidden", certainty: "confirmed", compare: null, suggestion: "这是集群权限，要找集群管理员；你的 Argo 账号和企鹅都改不了。", evidence: [ev("事件 09:31:02 起重复 12 次", "req-4a01b2", null)] }]
      : [{ key: "svc", severity: "P1", module: "grafana", title: "影响 demo-gateway-internal（比告警早 6 分钟开始）", certainty: "likely", compare: null, suggestion: "", evidence: [ev("网关 5xx 从 16:05 MYT 开始上升", "req-5c11d0", null)] },
         { key: "release", severity: "P2", module: "argocd", title: "16:02 MYT 有一次发布（构建 #406）", certainty: "confirmed", compare: null, suggestion: "", evidence: [ev("argocd_history 第 5 版", "req-5c11d4", null)] }]
  const report = { summary: "", findings, incomplete: RUN_MODE === "partial" ? ["sls_logs：还有下一页没读", "grafana_query：用的是缓存，可能不是最新"] : [], drafts: kind === "pod" ? [{ action: "rollback", label: "", reason: "" }, { action: "rerun_jenkins", label: "", reason: "" }, { action: "restart_pod", label: "", reason: "" }, { action: "send_lark", label: "", reason: "" }]
    : kind === "app" ? [{ action: "rollback", label: "", reason: "" }, { action: "send_lark", label: "", reason: "" }]
      : [{ action: "rollback", label: "", reason: "16:02 MYT 的发布是嫌疑", target: "payment-service" }, { action: "send_lark", label: "", reason: "" }], startedAt: null, parsed: true, previousRun: null }
  if (RUN_MODE === "partial") report.findings = findings.map((f) => ({ ...f, certainty: f.certainty === "confirmed" ? "likely" : f.certainty }))
  return { ...base, report: RUN_MODE === "running" || RUN_MODE === "failed" ? null : report, error: RUN_MODE === "failed" ? "EXIT_1" : null }
}
let triage: ReturnType<typeof triageRun> | null = null

// `&lark=1`: Penguin opened by a grafana?alert= link or the 在 Penguin 里初诊 of an alert card an earlier build sent (as App's OpenLinkHost would hand the link over).
if (q.get("lark") === "1") setTimeout(() => { void import("../../src/workbench/openLink").then((m) => m.openLink("penguin://open/grafana?alert=n2")) }, 2500)

export function agentAnswers(): Record<string, (args: Args) => unknown> {
  return {
    agent_task_templates: () => TEMPLATES,
    agent_task_tools: () => ["argocd_list_apps", "argocd_app", "argocd_pod", "argocd_events", "grafana_alerts", "grafana_query", "sls_logs", "sls_error_summary", "jenkins_builds", "jenkins_console", "broker_overview", "broker_queue_snapshot", "sites_list"],
    agent_task_runs: (a) => {
      const filter = (a.filter ?? {}) as { templateId?: string }
      if (filter.templateId) return triage && triage.templateId === filter.templateId ? [triage] : []
      return q.get("runs") === "none" ? [] : RUNS
    },
    agent_task_run: (a) => {
      if (triage && a.id === triage.id) return { run: triage, events: RUN_MODE === "running" ? EVENTS.slice(0, 8) : DONE_EVENTS }
      const found = RUNS.find((r) => r.id === a.id) ?? RUNS[0]!
      // The steps at the run's own times.
      const shift = (list: typeof EVENTS) => list.map((e) => ({ ...e, at: e.at - (now - 125_000) + found.startedAt }))
      return { run: found, events: shift(found.status === "running" ? EVENTS : DONE_EVENTS) }
    },
    agent_task_start: (a) => {
      const request = a.request as { target?: { kind: string; name: string } }
      if (CLI.every((c) => !c.canRun)) throw "NOT_READY"
      triage = triageRun(request.target?.kind ?? "alert", request.target ?? { name: "" })
      return triage
    },
    agent_task_stop: () => true,
    agent_cli_status: () => ({ agents: CLI, defaultAgent: "claude", launcher: true }),
  }
}
