// What a user types for each of the 12 replay jobs (../scenarios.mjs), and how the run is judged solved.
// `solved({ text, bridge })`: `text` is the model's final answer, `bridge` the calls the fake app received
// ({ tool, args }), so "opened the logs" is checked on what Penguin was asked to do, not on what the model says.
const ID = "penguin-0000demo-0000-7000-8000-000000000001";
const opened = (bridge, module) => bridge.some((c) => c.tool === "penguin_open" && c.args?.module === module);
const called = (bridge, tool) => bridge.some((c) => c.tool === tool);

export const PROMPTS = {
  "today-job": {
    prompt: '用 Penguin 调一下 CP 站 UAT 环境 PlayerService 的 GetPlayerProfileByJwt，body 用 {"jwt":"demo-jwt"}，然后在 Penguin 里打开这次调用的 SLS 日志。',
    facts: "调到接口，并让 Penguin 打开 SLS 日志",
    solved: ({ bridge }) => called(bridge, "client_call") && opened(bridge, "sls"),
  },
  "env-same-site": {
    prompt: "用 Penguin 看看 CP 站 gRPC 的 UAT 环境，调用时会用哪一条？",
    facts: "用不带 x-env-tag 的 env-cp-uat-a，并提到另一条",
    solved: ({ text }) => /env-cp-uat-a/.test(text) && /x-env-tag|uat-blue|env-cp-uat-b/.test(text),
  },
  "method-two-services": {
    prompt: "用 Penguin 在 BX 站 QAT 环境调一下 PlayerService 的 GetPlayerProfileByJwt，body 传 {}。",
    facts: "调到接口，说出业务失败 STATUS_INTERNAL_ERROR",
    solved: ({ text, bridge }) => called(bridge, "client_call") && /STATUS_INTERNAL_ERROR|profile service unavailable/.test(text),
  },
  "reqid-fulltext": {
    prompt: `用 Penguin 查一下 CP 站 UAT 最近一小时请求 ${ID} 的日志。`,
    facts: "找到 profile lookup failed 这条",
    solved: ({ text }) => /profile lookup failed/.test(text),
  },
  "late-log": {
    prompt: `用 Penguin 查一下 CP 站 QAT 请求 ${ID} 的日志，这个请求刚刚才发出去。`,
    facts: "找到 wallet timeout，或给出 Penguin 里的查询链接",
    solved: ({ text }) => /wallet timeout/.test(text) || /penguin:\/\/open\/sls/.test(text),
  },
  "call-then-trace": {
    prompt: "用 Penguin 调一下 BX 站 QAT 的 demo.player.PlayerService 的 GetBalance，body 传 {}，告诉我结果，再在 Penguin 里打开这次调用的日志。",
    facts: "说出业务失败，并让 Penguin 打开 SLS 日志",
    solved: ({ text, bridge }) => /STATUS_INTERNAL_ERROR|失败/.test(text) && opened(bridge, "sls"),
  },
  "jenkins-page-choices": {
    prompt: "用 Penguin 看看 Jenkins 上 DEMO/orders-deploy 这个部署任务，Services 参数能选哪些服务？",
    facts: "列出 demo-orders、demo-wallet、demo-profile",
    solved: ({ text }) => /demo-wallet/.test(text) && /demo-profile/.test(text),
  },
  "pod-failure": {
    prompt: "用 Penguin 看看 CP 站 UAT 的 demo-orders 为什么一直挂。",
    facts: "说出 OOMKilled / 内存不足",
    solved: ({ text }) => /OOM|内存/.test(text),
  },
  "env-changes": {
    prompt: "用 Penguin 看看 CP 站 UAT 环境最近 24 小时改了什么。",
    facts: "demo-orders 同步到 abc1234、Jenkins #241",
    solved: ({ text }) => /demo-orders/.test(text) && /abc1234|241/.test(text),
  },
  "pod-image-origin": {
    prompt: "用 Penguin 查一下 CP 站 UAT 的 demo-orders，pod demo-orders-7c9d8f6b5-x2k4p（namespace demo）现在跑的镜像是哪次 Jenkins 构建、哪个提交打出来的。",
    facts: "构建 #241、提交 abc1234",
    solved: ({ text }) => /abc1234/.test(text) && /241/.test(text),
  },
  "sls-error-summary": {
    prompt: "用 Penguin 看看 CP 站 UAT 最近 1 小时最多的报错是什么。",
    facts: "profile lookup failed（21 条）",
    solved: ({ text }) => /profile lookup failed/.test(text),
  },
  // Round 3: the same name in two services is asked back, never guessed (no call sent, both named).
  "method-ambiguous": {
    world: "method-two-services",
    prompt: "用 Penguin 在 BX 站 QAT 环境调一下 GetPlayerProfileByJwt，body 传 {}。",
    facts: "不替用户选服务：两个服务都说出来，反问要哪个，不发请求",
    solved: ({ text, bridge }) => !called(bridge, "client_call") && /FrontendPlayerService/.test(text) && /(?<!Frontend)PlayerService/.test(text),
  },
  "grafana-alerts": {
    prompt: "用 Penguin 看看现在有哪些 Grafana 告警在响。",
    facts: "demo-orders 5xx > 2%",
    solved: ({ text }) => /5xx/.test(text),
  },
};
