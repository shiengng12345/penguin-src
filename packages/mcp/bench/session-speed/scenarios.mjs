// The 12 jobs of the plan's 怎么量 section, scripted against the fake app (fake-app.mjs). Per job:
//   naive    — what an AI does first, following today's tool descriptions ("Use first", required args);
//   shortest — the fewest calls that reach the goal TODAY, or null when no path does (it ends in asking the owner);
//   probe    — optional checks run after naive on the same world, never counted as calls (what a target reads).
// Phase 1 (2026-12-01) rewrote #1, #2, #4, #7 to the paths that now work; Phase 2 (the same day) #1 and #6 to
// call_method trace: true, #5 to the empty search's link, #8 and #9 to ops_pod_triage / ops_env_changes (merged from
// phase2-composite.mjs). Earlier paths and their dead ends are in the baseline doc.
// Each step says what its answer is today (`expect` + `is`); a different answer is reported as unexpected, so a
// behaviour change cannot slip through unnoticed. `targets` are the plan's goals: today's misses are recorded as
// expected failures in baseline.json, and Phase 1/2 flip them.
import { T0 } from "./fake-app.mjs";

const FROM = T0 - 600;
const TO = T0 + 3600;
const PKG = "@snsoft/demo-player-grpc";
const ID = "penguin-0000demo-0000-7000-8000-000000000001";

const logs = (j) => (j?.logstores ?? []).flatMap((s) => s.result?.logs ?? []);
const errCode = (j) => j?.error?.code;
const answerOf = (paths, kind, tool) => paths[kind]?.ctx.answers.find((a) => a.tool === tool);
const seedLog = (store, fields, ingestAt = T0) => (w) => w.logs.push({ n: w.logs.length + 1, store, time: T0, ingestAt, fields });
const pod = "demo-orders-7c9d8f6b5-x2k4p";
const image = "registry.example.invalid/uat/demo-orders:release-20261201-1015";

export const SCENARIOS = [
  {
    id: "today-job",
    title: "调 CP UAT 一个接口 → 在 Penguin 打开它的 SLS 日志（今天这次）",
    naive: [
      { tool: "call_method", args: { protocol: "grpc", methodName: "GetPlayerProfileByJwt", environmentName: "UAT", site: "CP", body: '{"jwt":"demo-jwt"}', trace: true }, expect: "selfCorrecting",
        note: "环境按规则 A 自动选好；同名方法分属两个服务：报错带候选和可直接重发的参数（含 trace）",
        is: (j) => errCode(j) === "AMBIGUOUS_METHOD" && j.error.details?.candidates?.length === 2 && j.error.details.candidates.every((c) => c.retry?.methodName === "GetPlayerProfileByJwt" && c.retry.serviceName && c.retry.trace === true),
        save: (j, ctx) => { ctx.retry = j?.error?.details?.candidates?.[0]?.retry; } },
      { tool: "call_method", args: (ctx) => ctx.retry, expect: "ok", note: "照 retry 重发：用了哪条 UAT（picked）、业务失败、日志还没入库（查询链接 + 只补查日志的 retryLogs）",
        is: (j) => j?.status === "OK" && j.environmentId === "grpc:env-cp-uat-a" && j.picked?.others?.[0]?.environmentId === "grpc:env-cp-uat-b"
          && j.businessStatus?.state === "failed" && j.trace?.state === "notYet" && /^penguin:\/\/open\/sls/.test(j.trace.openInPenguin) && j.trace.retryLogs?.args?.id === j.headers?.["x-penguin-id"],
        save: (j, ctx) => { ctx.retryLogs = j?.trace?.retryLogs; } },
      { tool: "sls_find", args: (ctx) => ctx.retryLogs?.args, advance: 45, expect: "ok", note: "照 retryLogs 只补查日志（不重发）：id 只在 reqid，字段查空后自动全文找到，顶层给链接",
        is: (j) => logs(j).length === 1 && JSON.stringify(j).includes('"fallback":"full_text"') && typeof j.openInPenguin === "string",
        save: (j, ctx) => { ctx.hit = j?.logstores?.find((s) => s.result?.logs?.length); } },
      { tool: "penguin_open", args: (ctx) => ({ module: "sls", project: ctx.hit?.project, logstore: ctx.hit?.logstore, log: ctx.hit?.result.logs[0].packId, from: ctx.retryLogs?.args.from, to: ctx.retryLogs?.args.to }), expect: "ok", is: (j) => j.opened === true },
    ],
    shortest: "naive",
    targets: [
      { id: "calls<=4", phase: "P1", desc: "回放里 ≤4 次调用做完", check: (s) => s.works && s.callsToday <= 4 },
      { id: "no-dead-end", phase: "P1", desc: "0 次死路 / 反问", check: (s) => s.deadEnds === 0 },
    ],
  },
  {
    id: "env-same-site",
    title: "同站同名两条环境（一条带 x-env-tag）",
    naive: [
      { tool: "resolve_environment", args: { protocol: "grpc", environmentName: "UAT", site: "CP" }, expect: "ok",
        note: "规则 A：用不带 x-env-tag 的那条，picked 写明原因和另一条的 id", is: (j) => j.environmentId === "grpc:env-cp-uat-a" && j.picked?.others?.[0]?.environmentId === "grpc:env-cp-uat-b" },
    ],
    probe: [
      { tool: "list_environments", args: { protocol: "grpc", site: "CP" }, expect: "ok", is: (j) => j.items.filter((e) => e.name === "UAT").length === 2 },
    ],
    shortest: "naive",
    targets: [
      { id: "auto-pick-untagged", phase: "P1", desc: "给了 site 时自动用不带 x-env-tag 的那条，并给出另一条的 id（主人决定 1=A）",
        check: (_s, p) => { const j = answerOf(p, "naive", "resolve_environment")?.json; return !errCode(j) && !j?.defaultHeaderNames?.includes("x-env-tag") && JSON.stringify(j).includes("env-cp-uat-b"); } },
      { id: "env-id-listed", phase: "P1", desc: "list_environments 每条带 environmentId",
        check: (_s, p) => (answerOf(p, "probe", "list_environments")?.json?.items ?? []).every((e) => typeof e.environmentId === "string") },
    ],
  },
  {
    id: "method-two-services",
    title: "同名方法分属两个服务",
    naive: [
      { tool: "call_method", args: { protocol: "grpc", methodName: "GetPlayerProfileByJwt", environmentName: "QAT", site: "BX", body: "{}" }, expect: "selfCorrecting",
        note: "AMBIGUOUS_METHOD + candidates", is: (j) => errCode(j) === "AMBIGUOUS_METHOD" && j.error.details?.candidates?.length === 2,
        save: (j, ctx) => { ctx.pick = j?.error?.details?.candidates?.[0]; } },
      { tool: "call_method", args: (ctx) => ({ protocol: "grpc", packageName: ctx.pick?.packageName, serviceName: ctx.pick?.serviceName, methodName: "GetPlayerProfileByJwt", environmentName: "QAT", site: "BX", body: "{}" }), expect: "ok",
        is: (j) => j?.status === "OK" },
    ],
    shortest: "naive",
    targets: [
      { id: "candidates-retryable", phase: "P0", desc: "报错带候选 + 可直接重试的参数（不猜）", check: (_s, p) => Boolean(answerOf(p, "naive", "call_method")?.json?.error?.details?.candidates?.[0]?.serviceName) },
      { id: "calls<=2", phase: "P0", desc: "≤2 次调用", check: (s) => s.callsToday <= 2 },
    ],
  },
  {
    id: "reqid-fulltext",
    title: "请求 id 只在 reqid 字段：字段查空，全文能找到",
    seed: seedLog("demo-cp-uat/gateway-log", { level: "ERROR", message: "profile lookup failed", reqid: ID, trace_id: "tr-0000000001" }),
    naive: [
      { tool: "sls_find", args: { site: "CP", env: "UAT", id: ID, from: FROM, to: TO }, expect: "ok",
        note: "trace_id 字段查空后自动全文找到（fallback: full_text）", is: (j) => j.outcome === "found" && j.logstores[0].result.searched_fields.includes("trace_id") && j.logstores[0].result.fallback === "full_text" },
    ],
    shortest: "naive",
    targets: [
      { id: "find-falls-back", phase: "P1", desc: "sls_find 字段查 0 条时自动全文，找到这条", check: (_s, p) => logs(answerOf(p, "naive", "sls_find")?.json).length === 1 },
      { id: "fallback-marked", phase: "P1", desc: "回答标 fallback: \"full_text\"", check: (_s, p) => JSON.stringify(answerOf(p, "naive", "sls_find")?.json ?? {}).includes('"fallback":"full_text"') },
    ],
  },
  {
    id: "late-log",
    title: "日志延迟入库（45 秒后才查得到）",
    seed: seedLog("demo-cp-qat/app-log", { level: "ERROR", message: "wallet timeout", requestId: ID }, T0 + 45),
    naive: [
      { tool: "sls_find", args: { site: "CP", env: "QAT", id: ID, from: FROM, to: TO }, advance: 5, expect: "ok",
        note: "5 秒后查：none，但顶层给了查询本身的链接（日志到了就在那里），也可同参数再查", is: (j) => j.outcome === "none" && /^penguin:\/\/open\/sls\?/.test(j.openInPenguin) },
    ],
    shortest: [
      { tool: "sls_find", args: { site: "CP", env: "QAT", id: ID, from: FROM, to: TO }, advance: 60, expect: "ok", note: "等 60 秒再查", is: (j) => j.outcome === "found" },
    ],
    targets: [
      { id: "empty-has-link", phase: "P2", desc: "查空时给可直接打开的查询链接（之后只补查，不重发）", check: (_s, p) => typeof answerOf(p, "naive", "sls_find")?.json?.openInPenguin === "string" },
      { id: "hit-top-link", phase: "P1", desc: "命中时顶层给最佳命中的 openInPenguin", check: (_s, p) => typeof answerOf(p, "shortest", "sls_find")?.json?.openInPenguin === "string" },
    ],
  },
  {
    id: "call-then-trace",
    title: "环境唯一时：调接口 → 找日志 → 在 Penguin 打开",
    naive: [
      { tool: "call_method", args: { protocol: "grpc", packageName: PKG, serviceName: "demo.player.PlayerService", methodName: "GetBalance", environmentName: "QAT", site: "BX", body: "{}", trace: true }, expect: "ok",
        note: "status OK，但 body 是 STATUS_INTERNAL_ERROR：businessStatus failed；日志 3 秒后才入库：trace 给查询链接和 retryLogs",
        is: (j) => j?.status === "OK" && /STATUS_INTERNAL_ERROR/.test(j.body) && typeof j.openInPenguin === "string" && j.businessStatus?.state === "failed" && j.trace?.state === "notYet" && Boolean(j.trace.retryLogs),
        save: (j, ctx) => { ctx.retryLogs = j?.trace?.retryLogs; } },
      { tool: "sls_find", args: (ctx) => ctx.retryLogs?.args, advance: 5, expect: "ok", note: "只补查日志，不重发", is: (j) => logs(j).length === 1,
        save: (j, ctx) => { ctx.hit = j?.logstores?.find((s) => s.result?.logs?.length); } },
      { tool: "penguin_open", args: (ctx) => ({ module: "sls", project: ctx.hit?.project, logstore: ctx.hit?.logstore, log: ctx.hit?.result.logs[0].packId, from: ctx.retryLogs?.args.from, to: ctx.retryLogs?.args.to }), expect: "ok", is: (j) => j.opened === true },
    ],
    shortest: "naive",
    targets: [
      { id: "business-status", phase: "P2", desc: "调用回答认出业务失败（HTTP/gRPC OK 但 body 是 STATUS_INTERNAL_ERROR）",
        check: (_s, p) => { const j = answerOf(p, "naive", "call_method")?.json; return j?.businessStatus !== undefined || j?.ok === false; } },
      { id: "call-has-logs", phase: "P2", desc: "调用回答直接带日志命中或查询链接（call_and_trace）",
        check: (_s, p) => /penguin:\/\/open\/sls/.test(JSON.stringify(answerOf(p, "naive", "call_method")?.json ?? {})) },
      { id: "calls<=4", phase: "P0", desc: "≤4 次调用", check: (s) => s.callsToday <= 4 },
    ],
  },
  {
    id: "jenkins-page-choices",
    title: "Jenkins：要看部署任务能选哪些服务（Active Choices 要 page_choices）",
    naive: [
      { tool: "jenkins_list_jobs", args: {}, expect: "ok", is: (j) => j.jobs.length > 0 },
      { tool: "jenkins_builds", args: { job: "DEMO/orders-deploy" }, expect: "selfCorrecting",
        note: "Services 还没有选项，但回答说要加 page_choices，并给出可直接重发的参数",
        is: (j) => { const s = j.parameters.find((x) => x.name === "Services"); return s.choices.length === 0 && j.needsPageChoices?.retry?.page_choices === true; },
        save: (j, ctx) => { ctx.retry = j?.needsPageChoices?.retry; } },
      { tool: "jenkins_builds", args: (ctx) => ctx.retry, expect: "ok", is: (j) => j.parameters.find((x) => x.name === "Services").choices.length === 3 },
    ],
    shortest: [
      { tool: "jenkins_list_jobs", args: {}, expect: "ok", is: (j) => j.jobs.length > 0 },
      { tool: "jenkins_builds", args: { job: "DEMO/orders-deploy", page_choices: true }, expect: "ok", is: (j) => j.parameters.find((x) => x.name === "Services").choices.length === 3 },
    ],
    targets: [
      { id: "choices-or-hint", phase: "P1-P3", desc: "第一次读就拿到选项，或明确提示加 page_choices",
        check: (_s, p) => { const s = answerOf(p, "naive", "jenkins_builds")?.json?.parameters?.find((x) => x.name === "Services"); return Boolean(s?.choices?.length) || /page_choices/.test(JSON.stringify(s ?? {})); } },
      { id: "calls<=2", phase: "P0", desc: "≤2 次调用", check: (s) => s.callsToday <= 2 },
    ],
  },
  {
    id: "pod-failure",
    title: "Pod 为什么挂（Argo + SLS）：ops_pod_triage 一次给出",
    naive: [
      { tool: "ops_pod_triage", args: { site: "CP", env: "UAT", app: "demo-orders" }, expect: "ok",
        note: "死因、事件、报错日志、SLS 错误、链接一次给出（Phase 0/1：argocd_app → argocd_pod → argocd_events → argocd_logs → sls_error_summary）",
        is: (j) => /OOMKilled/.test(j?.verdict?.zh ?? "") && j.evidence[0].source === "argocd_pod" && j.parts.sls.errors > 0 && j.openInPenguin.startsWith("penguin://open/argocd") },
    ],
    shortest: "naive",
    targets: [
      { id: "calls<=3", phase: "P2", desc: "≤3 次调用（ops_pod_triage 一次给出）", check: (s) => s.callsToday <= 3 },
      { id: "one-answer", phase: "P2", desc: "一次回答里同时有死因和报错日志",
        check: (_s, p) => p.shortest.ctx.answers.some((a) => /OOMKilled/.test(a.text) && /OutOfMemoryError|profile lookup failed/.test(a.text)) },
      { id: "partial-not-fatal", phase: "P2", desc: "每部分单独报 ok/error/skipped，不会整次失败", check: (_s, p) => Object.values(p.shortest.ctx.answers[0]?.json?.parts ?? {}).every((x) => ["ok", "error", "skipped"].includes(x.status)) },
    ],
  },
  {
    id: "env-changes",
    title: "某环境最近改了什么（Argo 历史/差异 + Jenkins 构建）：ops_env_changes 一次给出",
    naive: [
      { tool: "ops_env_changes", args: { site: "CP", env: "UAT", since: "24h" }, expect: "ok",
        note: "一条时间线（新的在前），带谁/什么/何时/链接（Phase 0/1：argocd_list_apps → argocd_history → argocd_diff → jenkins_builds）",
        is: (j) => j?.timeline?.length === 2 && j.timeline[0].at >= j.timeline[1].at && j.timeline.some((t) => t.kind === "jenkins_build" && t.who) && j.apps[0].diff.outOfSync === 1 },
    ],
    shortest: "naive",
    targets: [
      { id: "calls<=3", phase: "P2", desc: "≤3 次调用（ops_env_changes 一次给出）", check: (s) => s.callsToday <= 3 },
      { id: "who-what-when", phase: "P2", desc: "每条有时间、内容和链接，构建有触发人", check: (_s, p) => (p.shortest.ctx.answers[0]?.json?.timeline ?? []).every((t) => t.at && t.what?.zh && t.links) },
    ],
  },
  {
    id: "pod-image-origin",
    title: "Pod 的镜像来自哪次 Jenkins 构建、哪个提交",
    naive: [
      { tool: "argocd_pod", args: { site: "CP", env: "UAT", app: "demo-orders", pod, namespace: "demo" }, expect: "ok", is: (j) => Boolean(j.containers[0].image) },
      { tool: "jenkins_image_origin", args: { site: "CP", env: "UAT", images: [image] }, expect: "ok", is: (j) => j.items[0].commit === "abc1234" },
    ],
    shortest: "naive",
    targets: [{ id: "calls<=2", phase: "P0", desc: "≤2 次调用", check: (s) => s.callsToday <= 2 }],
  },
  {
    id: "sls-error-summary",
    title: "某站点环境最近 1 小时最多的报错",
    naive: [{ tool: "sls_error_summary", args: { site: "CP", env: "UAT", from: FROM, to: TO }, expect: "ok", is: (j) => j.outcome === "found" }],
    shortest: "naive",
    targets: [{ id: "calls<=1", phase: "P0", desc: "1 次调用", check: (s) => s.callsToday <= 1 }],
  },
  {
    id: "grafana-alerts",
    title: "现在有哪些 Grafana 告警在响",
    naive: [{ tool: "grafana_alerts", args: {}, expect: "ok", is: (j) => j.firing.length > 0 }],
    shortest: "naive",
    targets: [{ id: "calls<=1", phase: "P0", desc: "1 次调用", check: (s) => s.callsToday <= 1 }],
  },
].map((s) => ({ ...s, shortest: s.shortest === "naive" ? s.naive : s.shortest }));

/** Plan-wide gates (怎么量): first-turn tool definitions ≤ 80 KB, every measured tool < 200 ms locally. */
export const SURFACE_TARGETS = [
  { id: "tools<=80KB", phase: "P2", desc: "第一轮工具定义 ≤80 KB", check: (r) => r.surface.toolsListBytes <= 80 * 1024 },
  { id: "no-footer", phase: "P2", desc: "不再每个工具重复权限尾注", check: (r) => r.surface.footerTools === 0 },
  { id: "legacy-folded", phase: "P2", desc: "7 个旧日志工具不再列出", check: (r) => r.surface.legacyLogTools === 0 },
  { id: "tool<200ms", phase: "P0", desc: "单工具本地耗时 p95 <200 ms", check: (r) => Object.values(r.latency).every((l) => l.p95 < 200) },
  { id: "call_method-1-bridge", phase: "P2", desc: "call_method 合并成 1 次桥接往返", check: (r) => r.latency.call_method.bridgeCallsPerToolCall <= 1 },
];
