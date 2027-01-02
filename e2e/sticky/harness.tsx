// Screenshot harness (not shipped) for the pinned-bar check, e2e/sticky-screenshots.mjs: the real Settings, Ops, Broker
// and REST pages in a plain headless browser. Tauri's invoke is answered from the fixtures below, per `?s=<scenario>`.
// Penguin theme, Chinese (`&lang=en`: English). Every name and address is made-up fixture data (example.invalid).
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
// The Broker's recorded answers (the Rust side's own wire fixtures): what a topic's state page shows.
import workspaceWire from "../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import openWire from "../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json";
import looseLogs from "../../src/workbench/vault/sls/fixtures/looseLogs.json";
import { REST_RICH, REST_RICH_RESPONSE } from "./rest-rich";
import { agentAnswers } from "./agent-tasks-fixtures";
// What Rust's ops_capabilities answers (the file Rust writes from its own table), by how a place is set up.
import { capabilitiesAt } from "../../src/test/capability-fixtures";
// What Rust answers a change through the platform (the file Rust writes from its own answers to the fake platform).
import changeAnswers from "../../src-tauri/tests/fixtures/platform/changes/answers.json";

type Args = Record<string, unknown>;
type Link = { site: string; project: string; env: string };
type Env = { env: string; vaultUrl: string | null; argoUrl: string | null; pulsars: string[]; vaultStatus: unknown; argoStatus: unknown; vaultMount?: string | null; platform?: Link | null; vaultRoute?: "direct" | "platform"; argoRoute?: "direct" | "platform" };
type Site = { key: string; environments: Env[] };

const scenario = new URLSearchParams(location.search).get("s") ?? "sites-empty";
// Penguin's theme unless a shot asks for another (`&theme=dark`): every page is checked in all three.
const theme = (new URLSearchParams(location.search).get("theme") ?? "penguin") as "penguin" | "dark" | "light";
const at = Date.now() - 5 * 60_000;
const env = (name: string, patch: Partial<Env> = {}): Env => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, ...patch });
const ok = (status: string) => ({ status, checkedAt: at });

const SITES: Record<string, Site[]> = {
  "sites-empty": [],
  "site-no-env": [{ key: "SA", environments: [] }],
  full: [
    { key: "SA", environments: [env("QAT", { pulsars: ["p1"] }), env("UAT"), env("PROD")] },
    { key: "SB", environments: [env("UAT")] },
  ],
  many: [{ key: "SA", environments: Array.from({ length: 20 }, (_, i) => env(i === 19 ? "PROD" : `QAT${String(i + 1).padStart(2, "0")}`)) }],
  connections: [
    { key: "SA", environments: [
      env("QAT", { vaultUrl: "https://vault.sa-qat.example.invalid", argoUrl: "https://argocd.sa-qat.example.invalid", vaultStatus: ok("ok"), argoStatus: ok("ok") }),
      env("UAT", { vaultUrl: "https://vault.sa-uat.example.invalid", argoUrl: "http://argocd.sa-uat.example.invalid", vaultStatus: ok("credentials_rejected"), argoStatus: ok("unreachable") }),
    ] },
    { key: "SB", environments: [
      env("QAT", { vaultUrl: "https://vault.sb-qat.example.invalid", argoUrl: null, vaultStatus: null, argoStatus: null }),
      env("UAT"),
    ] },
  ],
};
SITES.data = SITES.full!;
for (const name of ["ops-agents", "ops-vault", "ops-argo", "ops-jenkins", "ops-grafana", "ops-sls", "ops-sls-setup"]) SITES[name] = SITES.connections!;
SITES["ops-setup"] = [{ key: "SA", environments: [env("QAT"), env("UAT")] }];
SITES.signers = SITES.full!;
for (const name of ["broker-list", "broker-settings", "broker-add", "broker-empty", "broker-archived", "broker-workspace", "broker-topic", "broker-sends", "broker-search", "broker-queue"]) SITES[name] = [
  { key: "SA", environments: [env("QAT", { pulsars: ["p1"] }), env("UAT", { pulsars: ["p2"] }), env("PROD")] },
  { key: "SB", environments: [env("UAT")] },
];
SITES["broker-nosites"] = [];
SITES["broker-add-nosites"] = [];
SITES["broker-add-noenvs"] = [{ key: "SA", environments: [] }];
SITES.signing = SITES.full!;
// Pod origin P4 (2026-11-29): SA · PROD with an SLS logstore; `&gl=filled|checked` gives it Grafana labels.
const glParam = new URLSearchParams(location.search).get("gl") ?? "";
SITES["site-grafana"] = [{ key: "SA", environments: [env("QAT", { pulsars: ["p1"] }), env("UAT"), { ...env("PROD"), slsLogstores: [{ project: "demo-prod-logs", logstore: "orders-prod", region: "ap-southeast-1" }],
  grafanaLabels: glParam === "filled" || glParam === "checked" ? [{ name: "Env", value: "PROD" }, { name: "Project", value: "ORDERS" }] : [] } as Env] }, { key: "SB", environments: [env("UAT")] }];
SITES["client-open-ai-call"] = SITES.full!;
let sites: Site[] = structuredClone(SITES[scenario] ?? []);
// Settings › 连接与凭据 with places linked to 平台环境 (`&route=`, with `&plat=` saved): SA / QAT linked, Vault direct and
// Argo CD through the platform; SA / UAT linked, both direct; SB / QAT linked with no direct connection (`full`: the
// token may change things there; `view`: it may only view); SB / UAT not linked. Without it nothing is linked.
const routeParam = new URLSearchParams(location.search).get("route");
if (scenario === "connections" && routeParam) {
  const link = (site: string, name: string, patch: Partial<Env>): void => { Object.assign(sites.find((one) => one.key === site)!.environments.find((one) => one.env === name)!, patch); };
  link("SA", "QAT", { platform: { site: "alpha", project: "alpha-shop", env: "qat" }, vaultRoute: "direct", argoRoute: "platform" });
  link("SA", "UAT", { platform: { site: "alpha", project: "alpha-shop", env: "uat" }, vaultRoute: "direct", argoRoute: "direct" });
  link("SB", "QAT", { vaultUrl: null, platform: { site: "beta", project: "beta-shop", env: "qat" }, vaultRoute: "platform", argoRoute: "platform" });
}
// Ops › Vault / Argo CD at a place the platform serves (`&route=`, with `&plat=` saved): SA / QAT, the place the module
// opens on, has Vault and Argo CD through the platform. `full` / `view`: no direct connection there (the token may
// change things / may only view: secret values and manifests come masked); `both`: its direct connections are kept.
const viaPlatform = (scenario === "ops-vault" || scenario === "ops-argo") && routeParam !== null;
if (viaPlatform) Object.assign(sites[0]!.environments[0]!, { ...(routeParam === "both" ? {} : { vaultUrl: null, argoUrl: null }), platform: { site: "alpha", project: "alpha-shop", env: "qat" }, vaultRoute: "platform", argoRoute: "platform" });
/** A call's place is the one read through the platform. */
const throughPlatform = (args: unknown): boolean => viaPlatform && (args as { site: string; env: string }).site === "SA" && (args as { site: string; env: string }).env === "QAT";
// Ops › Vault: `&mounts=many` lists several KV mounts (the picker and its 默认), `&default=<mount>` is SA · QAT's default.
const vaultMountsParam = new URLSearchParams(location.search).get("mounts");
const vaultDefaultParam = new URLSearchParams(location.search).get("default");
if (vaultDefaultParam) sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => (site.key === "SA" && one.env === "QAT" ? { ...one, vaultMount: vaultDefaultParam } : one)) }));

const ROUTE: Record<string, string> = {
  "sites-empty": "#settings/sites", "site-no-env": "#settings/sites/SA", full: "#settings/sites/SA/QAT", many: "#settings/sites/SA",
  connections: "#settings/connections", data: "#settings/data", ai: "#settings/ai", audit: "#settings/ai-audit", sase: "#settings/sase", perms: "#settings/ai-permissions", appearance: "#settings/appearance", requests: "#settings/requests", shortcuts: "#settings/shortcuts",
  pkg: "#settings/client-requests", signers: "#settings/client-signing", bdefaults: "#settings/broker-defaults",
  "broker-list": "#broker", "broker-empty": "#broker", "broker-nosites": "#broker", "broker-settings": "#broker/pulsar/p1/settings", "broker-add": "#broker/connections/new", "broker-add-nosites": "#broker/connections/new", "broker-add-noenvs": "#broker/connections/new",
  "broker-archived": "#broker/pulsar/p4/settings",
  "broker-workspace": "#broker/topics/p1", "broker-topic": `#broker/topic/p1/${encodeURIComponent("persistent://public/default/orders")}/state`,
  "broker-sends": "#broker/pulsar/p1/sends", "broker-search": "#broker/pulsar/p1/search",
  "broker-queue": `#broker/topic/p1/${encodeURIComponent("persistent://public/default/orders")}`,
  "site-grafana": "#settings/sites/SA/PROD",
};

// Client environments (the gRPC-Web and gRPC lists, the way the store keeps them) and REST projects, on SA · QAT.
const KEY_SET = "(set: in this machine's keychain)"; // the marker a list holds where a signing key is stored
const withClient = scenario === "full" || scenario === "signing" || scenario === "signers" || scenario === "client-open-ai-call";
const clientEnvs = withClient ? [
  { id: "w-sa-qat", name: "QAT", color: "green", site: "SA", variables: [
    { key: "URL", value: "https://api.sa-qat.example.invalid" }, { key: "TENANT", value: "sa" }, { key: "X_ENV_TAG", value: "qat" },
    { key: "HMAC_ADMIN_SERVICE", value: "admin-service" }, { key: "HMAC_ADMIN_KEY", value: KEY_SET },
    { key: "HMAC_PAY_SERVICE", value: "payment-service" }, { key: "HMAC_PAY_KEY", value: KEY_SET },
  ] },
  { id: "w-sa-uat", name: "UAT", color: "blue", site: "SA", variables: [{ key: "URL", value: "https://api.sa-uat.example.invalid" }] },
  { id: "w-sb-uat", name: "UAT", color: "blue", site: "SB", variables: [{ key: "URL", value: "https://api.sb-uat.example.invalid" }] },
] : [];
// Environments an earlier Penguin left without a site (数据与缓存 lists them): names and variable names, made up.
const leftBehind = scenario === "data" && new URLSearchParams(location.search).get("old") === "1" ? [
  { id: "old-1", name: "Staging-A", color: "green", variables: [{ key: "URL", value: "https://a.example.invalid" }, { key: "TOKEN", value: "" }] },
  { id: "old-2", name: "Staging-B", color: "blue", variables: [{ key: "URL", value: "https://b.example.invalid" }] },
  { id: "old-3", name: "Sandbox", color: "blue", variables: [] },
] : [];
const grpcEnvs = withClient ? [{ id: "g-sa-qat", name: "QAT", color: "green", site: "SA", variables: [{ key: "URL", value: "grpc.sa-qat.example.invalid:443" }] }] : [];
const SIGNING_KEYS: Record<string, string> = {
  HMAC_ADMIN_KEY: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  HMAC_PAY_KEY: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
};
// The REST module with one of everything (made-up): a project, an environment with variables, a collection, a request.
const REST_FULL = {
  projects: [{ id: "proj1", name: "订单后台", createdAt: 1 }],
  environments: [{ id: "renv1", projectId: "proj1", name: "QAT", site: "SA" }],
  collections: [{ id: "col1", projectId: "proj1", envId: "renv1", parentId: null, name: "订单", createdAt: 1, updatedAt: 1 }],
  requests: [{
    id: "req1", collectionId: "col1", name: "创建订单", method: "POST", url: "{{BASE_URL}}/v1/orders",
    headers: [{ key: "content-type", value: "application/json", enabled: true }, { key: "x-tenant", value: "sa", enabled: true }],
    queryParams: [], followRedirects: true, createdAt: 1, updatedAt: 1,
    body: { mode: "key-value", fields: [{ id: "f1", key: "sku", type: "string", value: "A-1001", enabled: true }, { id: "f2", key: "quantity", type: "number", value: "2", enabled: true }] },
    auth: { kind: "bearer", tokenHandleId: "h1" },
  }],
  variables: [
    { id: "v1", scope: "env", scopeId: "renv1", key: "BASE_URL", value: "https://orders.sa-qat.example.invalid", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v2", scope: "env", scopeId: "renv1", key: "TENANT", value: "sa", isSecret: false, secretHandleId: null, updatedAt: 1 },
  ],
  history: [],
};
const restStore = scenario === "rest" ? REST_FULL : scenario === "rest-rich" ? REST_RICH : scenario === "full" ? {
  projects: [{ id: "proj1", name: "订单后台", createdAt: 1 }, { id: "proj2", name: "会员中心", createdAt: 2 }],
  environments: [{ id: "renv1", projectId: "proj1", name: "QAT", site: "SA" }],
  variables: [
    { id: "v1", scope: "env", scopeId: "renv1", key: "BASE_URL", value: "https://orders.sa-qat.example.invalid", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v2", scope: "env", scopeId: "renv1", key: "API_TOKEN", value: null, isSecret: true, secretHandleId: "h1", updatedAt: 1 },
  ],
} : {};

// Made-up values, shown in full as the page shows stored ones.
const CRED: Record<string, { set: boolean; username: string | null; kind: string | null; secret: string | null }> = {
  "jenkins//": { set: true, username: "penguin-bot", kind: "token", secret: "11f0a7c2d94b4e6f8a1c3b5d7e9f0a2b46" },
  "grafana//": { set: true, username: null, kind: "token", secret: "glsa_FIXTUREq8w7e6r5t4y3u2i1o0p9_a1b2c3d4" },
  "sls//": { set: true, username: "LTAI5tFIXTUREexample01", kind: "token", secret: "FIXTUREsecretQ8w7E6r5T4y3U2i1O0p9Ab", securityToken: null } as never,
  "vault/SA/QAT": { set: true, username: null, kind: "token", secret: "hvs.FIXTUREa1b2c3d4e5f6g7h8i9j0k1l2m3n4" },
  "argocd/SA/QAT": { set: true, username: "admin", kind: "password", secret: "fixture-Passw0rd-qat" },
  "vault/SA/UAT": { set: true, username: null, kind: "token", secret: "hvs.FIXTUREz9y8x7w6v5u4t3s2r1q0p9o8n7m6" },
  "argocd/SA/UAT": { set: true, username: "deploy", kind: "password", secret: "fixture-Passw0rd-uat" },
};
const NONE = { set: false, username: null, kind: null, secret: null };

// The 平台 card (`&plat=`): none (nothing saved, the default), unread (a token not read yet), ok (29 days left),
// soon (6 days), hour (its last hour), dead (expired: the card's own read was refused), refused (revoked before its end:
// valid by the clock, refused by the platform), error (a read failed, the last good one kept). As in
// Rust, why the last read failed is kept until a read succeeds or the token changes. Made-up names (alpha, beta).
const platParam = new URLSearchParams(location.search).get("plat") ?? "none";
// `&unlisted=1`: the token was changed for one whose /me no longer lists alpha / alpha-shop / qat (SA / QAT stays linked
// to it under `&route=`): Rust then refuses a system newly sent through the platform there (`linkRefused`).
const unlisted = new URLSearchParams(location.search).get("unlisted") === "1";
const PLAT_ENVS = [
  ...(unlisted ? ["uat"] : ["qat", "uat", "ext"]).flatMap((env) => ["alpha-shop", "alpha-pay"].map((project) => ({ site: "alpha", project, env }))),
  ...["qat", "uat", "ext", "dev"].flatMap((env) => ["beta-shop", "beta-pay"].map((project) => ({ site: "beta", project, env }))),
].map((one, i) => {
  const features = i % 4 === 3 ? [] : i % 3 === 2 ? ["argocd_read", "vault_read"] : ["argocd_read", "argocd_logs", "argocd_events", "argocd_env", "argocd_restart", "vault_read", "vault_edit"];
  return { ...one, features, usable: features.length > 0 };
});
// Rust's words for it beside the switch (ops/platform/mod.rs `link_refused`).
const UNLISTED = { code: "PLATFORM_ENV_UNLISTED", retryable: false,
  message_zh: "这个平台令牌没有列出 alpha / alpha-shop / qat：点这个环境右上角的平台环境，换一个",
  message_en: "This platform token does not list alpha / alpha-shop / qat: pick another platform environment at the top right of this environment" };
/** Rust's way of every operation at a place linked to a 平台环境 the /me does not list (capability.rs `via`): as where the
 *  token may do nothing, each goes direct (SA · QAT has both direct connections saved). */
const unlistedWays = (caps: ReturnType<typeof capabilitiesAt>): ReturnType<typeof capabilitiesAt> => {
  const direct = (side: typeof caps.vault): typeof caps.vault => ({ ...side, rows: side.rows.map((row) => ({ ...row, via: "direct", why: undefined })) });
  return { ...caps, vault: direct(caps.vault), argocd: direct(caps.argocd), linkRefused: UNLISTED };
};
/** Rust's ways at a place while the token is not read yet (`plat=unread`, capability.rs `via`): what a system 经过平台
 *  would have the platform do waits, refused PLATFORM_UNREAD whatever is saved; nothing has stopped. */
const UNREAD = { code: "PLATFORM_UNREAD", retryable: true,
  message_zh: "还没有读到这个平台令牌能做什么：请到 设置 › 连接与凭据 › 平台 点 测试连接",
  message_en: "Penguin has not read yet what this platform token may do: press Test connection in Settings › Connections and credentials › Platform" };
const unreadWays = (caps: ReturnType<typeof capabilitiesAt>): ReturnType<typeof capabilitiesAt> => {
  const waiting = (side: typeof caps.vault): typeof caps.vault => (side.route !== "platform" ? side : { ...side, rows: side.rows.map((row) => (row.platform ? { ...row, via: "none", why: UNREAD } : row)) });
  return { ...caps, vault: waiting(caps.vault), argocd: waiting(caps.argocd), token: "unread", stopped: false };
};
const platMe = (state: string, daysLeft: number) => ({
  expiresAt: new Date(Date.now() + (state === "expired" ? -2 : daysLeft) * 86_400_000).toISOString(), daysLeft, hoursLeft: daysLeft * 24, state,
  systems: [{ system: "argocd", canView: true, canChange: true }, { system: "vault", canView: true, canChange: true }], environments: PLAT_ENVS,
});
const PLAT_ME: Record<string, ReturnType<typeof platMe> | null> = {
  unread: null, ok: platMe("valid", 29), soon: platMe("expiring", 6), hour: { ...platMe("expiring", 1), hoursLeft: 0, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }, dead: platMe("expired", 0), refused: platMe("valid", 29), error: platMe("valid", 29),
};
const PLAT_ERROR: Partial<Record<string, { code: string; message_zh: string; message_en: string; retryable: boolean }>> = {
  error: { code: "UNREACHABLE", message_zh: "连不上平台（platform.example.net）：请确认连着公司网络后重试", message_en: "Cannot reach the platform (platform.example.net): check you are on the company network, then retry", retryable: true },
  refused: { code: "PLATFORM_TOKEN_REJECTED", message_zh: "平台不认这个平台令牌：可能被撤销了、14 天没用自动停了，或者填错了。请到 设置 › 连接与凭据 › 平台 换令牌", message_en: "The platform does not accept this platform token. It may have been revoked, stopped after 14 days unused, or been mistyped. Replace it in Settings › Connections and credentials › Platform", retryable: false },
  dead: { code: "PLATFORM_TOKEN_EXPIRED", message_zh: "平台令牌已经过期，经过平台的操作都停了：请到 设置 › 连接与凭据 › 平台 点「换令牌」", message_en: "The platform token has expired, so everything through the platform has stopped: press Replace token in Settings › Connections and credentials › Platform", retryable: false },
};
let platform = {
  address: platParam === "none" ? null : "https://platform.example.net", tokenSaved: platParam !== "none", me: PLAT_ME[platParam] ?? null, checkedAt: at,
  error: PLAT_ERROR[platParam] ?? null,
};
/** Rust's `State.status`: the last read in the panel's word (`http::status_word`), with its time. */
const platStatus = () => (platform.error
  ? { status: platform.error.code === "UNREACHABLE" ? "unreachable" : platform.error.code.startsWith("PLATFORM_TOKEN_") ? "credentials_rejected" : "error", checkedAt: at + 60_000 }
  : platform.me ? { status: "ok", checkedAt: platform.checkedAt } : null);
/** Rust's `State.token` (ops/platform/mod.rs `judged`): expired by the clock alone, else the platform's refusal kept
 *  from the last read, else the clock's state. */
const platToken = () => (!platform.address || !platform.tokenSaved ? "none"
  : platform.me?.state === "expired" ? "expired"
  : platform.error?.code === "PLATFORM_TOKEN_REJECTED" ? "rejected" : platform.me?.state ?? "unread");
if (platParam !== "none") CRED["platform//"] = { set: true, username: null, kind: "token", secret: "pa_test_0000_FIXTURE4c1f8a2e97b35d06e1a4f7c2b9d8" };

// AI activity: today's calls, made up. Times count back from 15:30 today, so a shot looks the same at any hour.
const minute = 60_000;
const afternoon = new Date().setHours(15, 30, 0, 0);
const call = (id: number, ago: number, capability: string, title: string, patch: Record<string, unknown> = {}) => ({
  id, at: afternoon - ago * minute, client: "codex 0.9", tool: capability.replace(/\./g, "_"), capability, site: "SA", env: "UAT", title, target: "",
  operation: "", payloadShape: "", aiReason: null, decision: "allowed", outcome: "ok", errorCode: null, durationMs: 120, ...patch,
});
const AUDIT = [
  call(9, 2, "client.call.execute", "签名调用 GetPlayerPermissions", { target: "grpc.sa-uat.example.invalid:443", durationMs: 375, payloadShape: '{"playerId":"<string>","platformId":"<string>"}', aiReason: "核对玩家的权限配置" }),
  call(8, 2, "sites.read", "读取环境 UAT", { durationMs: 7 }),
  call(7, 5, "client.call.execute", "Client 调用 ListPopups", { target: "api.sa-uat.example.invalid", durationMs: 226 }),
  call(6, 32, "client.call.execute", "Client 调用 ListPopups", { target: "api.sa-uat.example.invalid", durationMs: 8, decision: "invalid", outcome: "error", errorCode: "INVALID_ARGUMENT" }),
  call(5, 50, "settings.signing_set", "修改请求签名", { client: "claude-code 2.1", decision: "rejected", outcome: "error", durationMs: 0 }),
  call(4, 51, "vault.list", "读取 Vault 的密钥列表", { client: "claude-code 2.1", env: "QAT", durationMs: 88 }),
  call(3, 70, "jenkins.trigger", "触发 Jenkins 构建", { client: "claude-code 2.1", site: null, env: null, decision: "rejected", outcome: "error", durationMs: 0 }),
  call(2, 26 * 60, "argocd.sync", "同步 orders-api", { client: "claude-code 2.1", env: "QAT", decision: "approved", durationMs: 2140 }),
  call(1, 27 * 60, "rest.send", "发送 REST 请求", { target: "https://orders.sa-qat.example.invalid/health", env: "QAT", durationMs: 96 }),
];
const HOURS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 4, 3, 0, 2, 6, 15, 0, 0, 0, 0, 0, 0, 0, 0].map((total, hour) => ({ total, problems: hour === 14 ? 3 : 0 }));

// AI permissions: a handful of real operations (their labels come from the app's own catalog).
const perm = (module: string, op: string, def: string, patch: Record<string, unknown> = {}) => ({ module, op, default: def, needsSite: false, perm: def, invalid: false, overrides: [] as unknown[], tools: [`${module}_${op}`], ...patch });
const PERMS = [
  perm("client", "call.execute", "ask"), perm("client", "manage_packages", "ask", { perm: "allow" }), perm("client", "read", "allow"),
  perm("vault", "list", "allow", { needsSite: true }), perm("vault", "read_value", "deny", { needsSite: true, overrides: [{ site: "SA", env: "QAT", perm: "ask" }] }), perm("vault", "reveal_values", "ask", { needsSite: true, tools: ["vault_read_values"] }), perm("vault", "write_value", "ask", { needsSite: true }),
  perm("argocd", "read", "allow", { needsSite: true }), perm("argocd", "sync", "ask", { needsSite: true }), perm("argocd", "delete_app", "deny", { needsSite: true }),
  perm("jenkins", "read", "allow"), perm("jenkins", "trigger", "ask"),
];

let REGISTRY: Record<string, unknown> | null = new URLSearchParams(location.search).get("registry") === "none" ? null
  : { configured: true, username: "team-read", registry_url: "https://npm.example.invalid/repository/npm/", password: "fixture-Registry-Pass-42" };

const verdict = (level: string, zh: string) => ({ level, zh, en: zh });
const argo = (name: string, health: string, sync: string, level: string, zh: string) => ({ name, project: "default", namespace: "apps", health, sync, operation: null, revision: "abc1234", autoSync: false, verdict: verdict(level, zh) });
const ARGO_APPS = [
  argo("payment-service", "Degraded", "Synced", "problem", "有 1 个 Pod 起不来：拉不到镜像"),
  argo("member-service", "Progressing", "OutOfSync", "busy", "正在发布，还差 1 个 Pod"),
  argo("settle-job", "Degraded", "OutOfSync", "problem", "有 1 个 Pod 一直重启"),
  ...["gateway", "orders-web", "orders-api", "wallet", "risk-engine", "notify", "report", "ledger"].map((name) => argo(name, "Healthy", "Synced", "ok", "运行正常，和 Git 一致")),
];

// The resource tree Argo CD gives for an app: made-up names, the shape of a real Deployment with old ReplicaSets.
// Pod origin P1–P3 (2026-11-29): `&origin=matched|none|denied`, `&wl=running|paused|zero|deleted`, `&cov=down|notcovered|empty|data`.
const originParam = new URLSearchParams(location.search).get("origin");
const wlParam = new URLSearchParams(location.search).get("wl");
const covParam = new URLSearchParams(location.search).get("cov");
// SA UAT Argo batch (2026-11-29): 「看日志（SLS）」 states (`plogs=ok|none|gone`), and a crash-looping pod (`crash=1`).
const podLogsParam = new URLSearchParams(location.search).get("plogs");
const crashParam = new URLSearchParams(location.search).get("crash") === "1";
const ORIGIN_BASE = { name: "payment-gateway:release-refund__20261125-1855-58", branch: "release-refund", builtAt: Date.UTC(2026, 10, 25, 10, 55, 58), zh: "", en: "" };
const JOB = "https://jenkins.example.invalid/job/demo/job/QAT/job/demo-qat-update";
const GH = "https://github.com/example-org/payment-gateway";
const ORIGINS: Record<string, Record<string, unknown>> = {
  matched: { ...ORIGIN_BASE, state: "matched", build: { job: "demo/QAT/demo-qat-update", number: 406, url: `${JOB}/406/`, result: "SUCCESS", startedAt: Date.UTC(2026, 10, 25, 10, 55, 31), durationMs: 372_000 },
    code: { repo: "example-org/payment-gateway", repoUrl: GH, commit: "be2b4495b6cfde0daab7eece14ba0e03c1ec88df" },
    previous: { job: "demo/QAT/demo-qat-update", number: 398, url: `${JOB}/398/`, commit: "7c1d2e0aaaabbbbccccddddeeeeffff000011112", startedAt: Date.UTC(2026, 10, 24, 8, 2) },
    links: { commit: `${GH}/commit/be2b4495b6cfde0daab7eece14ba0e03c1ec88df`, compare: `${GH}/compare/7c1d2e0aaaabbbbccccddddeeeeffff000011112...be2b4495b6cfde0daab7eece14ba0e03c1ec88df`, tree: `${GH}/tree/be2b4495b6cfde0daab7eece14ba0e03c1ec88df` } },
  none: { ...ORIGIN_BASE, state: "none", searched: { from: Date.UTC(2026, 10, 25, 10, 45, 58), to: Date.UTC(2026, 10, 25, 10, 56, 58) } },
  denied: { ...ORIGIN_BASE, state: "denied", deniedFolder: "demo/PROD" },
};
const WORKLOADS: Record<string, Record<string, unknown>> = {
  running: { state: "running", ready: 2, desired: 2, zh: "在跑 2/2：2 个 Pod 都好好的。如果查不到日志，是程序这段时间自己没打日志，不是停了。", en: "Running 2/2: every Pod is fine. No logs means the app wrote none in that time, not that it stopped." },
  paused: { state: "paused", ready: 1, desired: 2, zh: "已暂停 1/2：发布停在第 2 步（新版本先接 25% 的请求），从 11-25 18:42 MYT 停到现在。旧版本的 Pod 还在跑、还在打日志；要继续发布，需要有人点「继续」。", en: "Paused 1/2: the rollout stopped at step 2 (the new version takes 25% of requests), since 11-25 18:42 MYT. The old version's Pods still run and log; someone has to press Resume to go on." },
  zero: { state: "zero", ready: 0, desired: 0, zh: "缩到 0 个：Pod 的数量被设成 0，现在一个 Pod 都没有，所以不会有任何日志。改成 0 的时间：11-25 17:05 MYT。Git 里写的就是 0（Argo 同步的）。", en: "Scaled to 0: no Pod runs, so there are no logs. Set to 0 at 11-25 17:05 MYT. Git says 0 (synced by Argo CD)." },
  deleted: { state: "deleted", zh: "已删除：这个 Rollout 已经不在集群里了（Argo 显示「缺失」）。它没有 Pod，所以没有日志。最后一次看到它：11-25 16:40 MYT。", en: "Deleted: this Rollout is no longer in the cluster (Argo CD shows it Missing); its Pods are gone too, so there are no logs. Last seen 11-25 16:40 MYT." },
};
const covSource = (uid: string, state: string, reason: string | null = null) => ({ uid, name: uid, type: uid.startsWith("sls") ? "aliyun-log-service-datasource" : "prometheus", state, reason,
  zh: state === "down" ? `数据源 ${uid} 现在连不上（Grafana 说：${reason}）。读不到，不代表没出事。` : state === "not_covered" ? `数据源 ${uid} 里没有 Env=PROD、Project=ORDERS 的数据：它不收 SA · PROD 的数据。查不到不代表没发生。` : `数据源 ${uid} 收 SA · PROD 的数据（有 Env=PROD、Project=ORDERS）。`,
  en: state === "down" ? `Data source ${uid} cannot be reached now (Grafana says: ${reason}).` : state === "not_covered" ? `Data source ${uid} does not receive SA · PROD's data.` : `Data source ${uid} receives SA · PROD's data.` });
const COVERAGE = (): Record<string, unknown> => scenario === "site-grafana"
  ? { place: { site: "SA", env: "PROD" }, checkedAt: Date.UTC(2026, 10, 25, 11, 30), datasources: [covSource("prom-sg", "covered"), covSource("prom-us", "not_covered"), covSource("sls-orders", "by_logstore"), covSource("logs", "down", "connection refused")] }
  : covParam ? { place: { site: "SA", env: "PROD" }, checkedAt: Date.now(), datasources: [covSource("prom-sg", covParam === "down" ? "down" : covParam === "notcovered" ? "not_covered" : "covered", covParam === "down" ? "connection refused" : null)] }
    : { place: null, datasources: [] };

const argoTree = (app: string, broken: boolean) => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const n = (uid: string, kind: string, name: string, patch: Record<string, unknown> = {}) =>
    ({ uid, group: "", kind, namespace: "apps", name, health: "", message: "", reason: null, parents: [], createdAt: ago(90 * 24 * 60), revision: null, version: "v1", images: [] as string[], nodeName: null, containers: null, ...patch });
  const olds = (dep: string, name: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) =>
    n(`${dep}-rs${from + i}`, "ReplicaSet", `${name}-${(from + i).toString(16)}a7c9f${i}`, { parents: [dep], revision: String(from + i), health: "Healthy" }));
  return [
    n("sec", "Secret", `${app}-env`), n("sa", "ServiceAccount", app), n("svc", "Service", app, { health: "Healthy" }),
    n("eps", "EndpointSlice", `${app}-x8f2p`, { parents: ["svc"] }),
    n("dep", "Deployment", app, { health: broken ? "Degraded" : "Healthy", message: broken ? "Deployment does not have minimum availability." : "" }),
    n("rs12", "ReplicaSet", `${app}-7d9f8c6b5`, { parents: ["dep"], revision: "12", health: broken ? "Progressing" : "Healthy", createdAt: ago(20) }),
    n("p1", "Pod", `${app}-7d9f8c6b5-x2kqp`, { parents: ["rs12"], health: "Healthy", createdAt: ago(20) }),
    n("p2", "Pod", `${app}-7d9f8c6b5-mf8rt`, { parents: ["rs12"], health: broken ? "Degraded" : "Healthy", createdAt: ago(18),
      reason: broken ? "ImagePullBackOff" : null, message: broken ? `Back-off pulling image "registry.example.invalid/${app}:abc1234"` : "" }),
    ...olds("dep", app, 2, 11),
    n("wk", "Deployment", `${app}-worker`, { health: "Healthy", createdAt: ago(60 * 24 * 60) }),
    n("wrs", "ReplicaSet", `${app}-worker-5c4b7f9d8`, { parents: ["wk"], revision: "5", health: "Healthy", createdAt: ago(9 * 24 * 60) }),
    ...["a1b2c", "d3e4f", "g5h6i"].map((id) => n(`w-${id}`, "Pod", `${app}-worker-5c4b7f9d8-${id}`, { parents: ["wrs"], health: "Healthy", createdAt: ago(9 * 24 * 60) })),
    ...olds("wk", `${app}-worker`, 1, 4),
    // A rollout under way: the new version's pod starting, the old one still serving.
    n("ro", "Rollout", `${app}-gateway`, { group: "argoproj.io", health: wlParam === "paused" ? "Suspended" : "Progressing", createdAt: ago(60 * 24 * 60), workloadState: wlParam === "paused" || wlParam === "zero" ? wlParam : null }),
    n("ro-new", "ReplicaSet", `${app}-gateway-8446cb9fb7`, { parents: ["ro"], revision: "65", health: "Progressing", createdAt: ago(0.2) }),
    n("ro-new-p", "Pod", `${app}-gateway-8446cb9fb7-k2p9d`, { parents: ["ro-new"], health: "Progressing", createdAt: ago(0.2), images: [`registry.example.invalid/${app}-gateway:abc1235`], containers: "0/1", nodeName: "node-b" }),
    n("ro-old", "ReplicaSet", `${app}-gateway-86659d564`, { parents: ["ro"], revision: "64", health: "Healthy", createdAt: ago(31) }),
    n("ro-old-p", "Pod", `${app}-gateway-86659d564-jsrx5`, { parents: ["ro-old"], health: "Healthy", createdAt: ago(31), images: [originParam ? "registry.example.invalid/qat/payment-gateway:release-refund__20261125-1855-58" : `registry.example.invalid/${app}-gateway:abc1234`], containers: "1/1", nodeName: "node-a" }),
  ];
};

// The Broker's Pulsars: made-up names, addresses and tokens (a token is shown in full, as the page shows a stored one).
const pulsar = (id: string, name: string, kind: string, host: string, patch: Record<string, unknown> = {}) => ({
  id, kind: "pulsar", environmentKind: kind, environmentFingerprint: "f", configVersion: 3, name, color: "blue",
  adminUrl: `https://${host}:8443`, brokerUrl: `pulsar+ssl://${host}:6651`, authType: "jwt", secretHandleId: `${id}-read`,
  produceSecretHandleId: `${id}-send`, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: "public", defaultNamespace: "default",
  readOnly: false, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: "ok", lastCheckedAt: at, brokerVersion: "4.2.4",
  capabilities: null, createdAt: 1, updatedAt: at, ...patch,
});
const PULSARS = [
  // `&qro=1`: the queue view's Pulsar is read-only (no send token), so it offers no Send.
  pulsar("p1", "订单主集群", "qat", "pulsar.sa-qat.example.invalid", new URLSearchParams(location.search).get("qro") === "1" ? { readOnly: true, produceSecretHandleId: null } : {}),
  pulsar("p2", "会员集群", "uat", "pulsar.sa-uat.example.invalid", { readOnly: true, produceSecretHandleId: null }),
  pulsar("p3", "本机测试", "dev", "localhost", { adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650", authType: "none", secretHandleId: null, produceSecretHandleId: null, readOnly: true, lastStatus: "unknown" }),
  pulsar("p4", "旧支付集群", "qat", "pulsar-old.example.invalid", { readOnly: true, produceSecretHandleId: null }),
];
const PULSAR_EXTRAS = [
  // Added by the Broker pages: a send token alone decides whether it may send (`&qro=1` drops it: read-only).
  { connectionId: "p1", configVersion: 3, stoppedAt: null, archivedAt: null, maskRules: [{ contains: "password" }, { exact: "idCard" }], readTokenVersion: 1, sendTokenVersion: 2, sendAnyTopic: true },
  { connectionId: "p2", configVersion: 3, stoppedAt: Date.now() - 3_600_000, archivedAt: null, maskRules: [], readTokenVersion: 1, sendTokenVersion: 0 },
  { connectionId: "p3", configVersion: 3, stoppedAt: null, archivedAt: null, maskRules: [], readTokenVersion: 0, sendTokenVersion: 0 },
  { connectionId: "p4", configVersion: 3, stoppedAt: null, archivedAt: Date.now() - 86_400_000, maskRules: [{ contains: "token" }], readTokenVersion: 1, sendTokenVersion: 0 },
];
const PULSAR_TOKENS: Record<string, string> = {
  "p1/send": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlLXNlbmRlciIsImlzcyI6InB1bHNhci5leGFtcGxlLmludmFsaWQiLCJleHAiOjE4OTM0NTYwMDB9.FIXTUREsendSignature-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0",
  "p1/read": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlLXJlYWRlciIsImlzcyI6InB1bHNhci5leGFtcGxlLmludmFsaWQiLCJleHAiOjE4OTM0NTYwMDB9.FIXTUREreadSignature-0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a",
  "p4/read": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlLW9sZCJ9.FIXTUREoldSignature-99887766554433221100ffeeddccbbaa",
  "p2/read": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlLXVhdCJ9.FIXTUREuatSignature-11223344556677889900aabbccddeeff",
};

// Add Pulsar's five-gate check, as Rust answers it (draft_check.rs), per `&pc=`: ok | ro | unverified | limited | local
// pass; notallowed passes with the tenant list refused (an app token without admin rights: nothing listed, no grant
// readable); expired | net | tls | rejected (no token: the Pulsar wants one) | admin | invalid stop at a gate; fail: the
// check itself does not run. A read token alone is read-only: it reads, or (notallowed) its reading is not shown.
// Every name here is made up.
function pulsarCheck(input: { serviceUrl: string; adminUrl: string; token: string | null; readToken: string | null; timeoutMs?: number }) {
  const at = /^pulsar(\+ssl)?:\/\/([^/:,]+)(?::(\d+))?/i.exec(input.serviceUrl);
  const host = at?.[2] ?? "", port = Number(at?.[3] ?? (at?.[1] ? 6651 : 6650)), tls = Boolean(at?.[1]);
  const pc = new URLSearchParams(location.search).get("pc") ?? "ok";
  if (pc === "fail") throw new Error("the Rust side did not answer");
  const subjectOf = (token: string | null) => { try { return token ? (JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub?: string }).sub ?? null : null; } catch { return null; } };
  const subject = subjectOf(input.token) ?? subjectOf(input.readToken);
  const tenants = [{ name: "fixture-payments", namespaces: 6 }, { name: "fixture-risk", namespaces: 3 }, { name: "fixture-public", namespaces: 2 }, { name: "fixture-audit", namespaces: 1 }, { name: "fixture-ops", namespaces: 4 }];
  const hostOk = { key: "host", state: "ok", code: "reached", detail: `${host}:${port}` };
  const tlsOk = tls ? { key: "tls", state: "ok", code: "secured" } : { key: "tls", state: "skip", code: "plain" };
  const anyToken = Boolean(input.token || input.readToken);
  const login = anyToken ? { key: "login", state: "ok", code: "accepted", detail: subject ?? undefined } : { key: "login", state: "skip", code: "noTokenNeeded" };
  // The admin address tried is echoed back, as Rust does when the first guess answers.
  const base = { host, port, subject, brokerVersion: "4.2.4", canSend: null, canRead: null, timeoutMs: input.timeoutMs ?? 10_000, tenants: [] as typeof tenants, adminUrl: input.adminUrl, adminAnswered: false };
  if (pc === "net") return { ...base, outcome: "unreachable", stages: [{ key: "host", state: "bad", code: "timeout", detail: `${host}:${port}` }] };
  if (pc === "tls") return { ...base, outcome: "tls", stages: [hostOk, { key: "tls", state: "bad", code: "tlsFailed" }] };
  if (anyToken && !tls) return { ...base, outcome: "invalid", stages: [hostOk, { key: "tls", state: "bad", code: "tokenNeedsTls" }] };
  if (pc === "expired") return { ...base, outcome: "expired", stages: [hostOk, tlsOk, { key: "login", state: "bad", code: "expired" }] };
  if (pc === "rejected") return { ...base, outcome: "rejected", stages: [hostOk, tlsOk, { key: "login", state: "bad", code: input.token ? "rejected" : "tokenRequired" }] };
  if (pc === "admin") return { ...base, outcome: "admin", stages: [hostOk, tlsOk, login, { key: "tenants", state: "bad", code: "adminFailed", detail: "HTTP 404: Not Found" }] };
  if (pc === "notallowed") {
    const alone = !input.token && Boolean(input.readToken);
    return { ...base, outcome: alone ? "readOnlyUnverified" : "unverified", canSend: alone ? false : null, canRead: null, adminAnswered: true,
      stages: [hostOk, tlsOk, login, { key: "tenants", state: "warn", code: "notAllowed", detail: "This operation requires super-user access" }, { key: "access", state: "warn", code: alone ? "noSendToken" : "rights" }] };
  }
  const found = pc === "local" ? [{ name: "public", namespaces: 2 }, { name: "pulsar", namespaces: 1 }] : tenants;
  const [canSend, canRead, code] = !input.token && input.readToken ? [false, true, "noSendToken"]
    : pc === "ro" ? [false, true, "rights"] : pc === "unverified" ? [null, true, "rights"] : pc === "limited" ? [true, false, "rights"]
    : [true, true, pc === "local" ? "noTokenBoth" : "superuser"];
  const outcome = canSend === true && canRead === true ? "ok" : canSend === false && canRead === true ? "readOnly" : canSend === false || canRead === false ? "limited" : "unverified";
  return { ...base, outcome, canSend, canRead, tenants: found, adminAnswered: true,
    stages: [hostOk, tlsOk, login, { key: "tenants", state: "ok", code: "listed" }, { key: "access", state: outcome === "ok" ? "ok" : "warn", code }] };
}

const envelope = (data: unknown) => ({ source: "pulsar-admin-rest", observedAt: new Date().toISOString(), freshnessMs: 0, warnings: [], data });

// The queue view (`broker-queue`): a made-up 3-partition topic read by two made-up subscriptions, one keeping up and
// one falling behind; `&qmode=counter&qdim=2d` picks the picture, `&send=fail` makes the broker refuse a send at its way
// in (the send token has no right to the topic), `&send=unknown` gives a send with no confirmed receipt (a timeout),
// `&qgap=1` leaves the partition a send went into out of the reads after it.
const queueParams = new URLSearchParams(location.search);
if (queueParams.get("qmode")) localStorage.setItem("penguin.broker.view", queueParams.get("qmode")!);
if (queueParams.get("qdim")) localStorage.setItem("penguin.broker.dim", queueParams.get("qdim")!);
if (scenario === "broker-queue") localStorage.setItem("penguin.broker.main", "queue");
let queueReads = 0;
const QUEUE_SUBS = ["fixture-audit", "fixture-worker"];
function queueSnapshot(a: Record<string, unknown>) {
  queueReads += 1;
  // `&qfreeze=1`: the same numbers every read (nothing arrives, nobody reads): the picture's idle cost alone.
  const n = queueParams.get("qfreeze") === "1" ? 1 : queueReads;
  const partitions = [0, 1, 2].map((index) => {
    // `&qburst=1`: a flood, a few hundred a read per partition, the slow subscription falling further behind.
    const burst = queueParams.get("qburst") === "1";
    const counter = 1000 + index * 37 + n * (burst ? 300 + index * 40 : 3 + index);
    // `&qclerk=unknown`: the broker gives no backlog for fixture-worker on P0 (where a send lands); `&qothers=1`: a
    // Reader's temporary cursor and Pulsar's compactor on every partition.
    const unknown = queueParams.get("qclerk") === "unknown" && index === 0;
    return {
      index, name: `persistent://public/default/orders-partition-${index}`, msgRateIn: 1.2 + index * 0.3, msgRateOut: 2.6,
      msgInCounter: String(counter),
      subscriptions: QUEUE_SUBS.map((name) => ({ name, subType: "Shared", msgBacklog: name === "fixture-worker" ? (unknown ? null : 3 + ((n + index) % 4)) : 12 + index * 3 + n * (burst ? 250 : 1), msgRateOut: name === "fixture-worker" ? 1.6 : 0.4, consumers: name === "fixture-worker" ? 2 : 1 })),
      others: queueParams.get("qothers") === "1" ? [{ name: "penguin-live-3f2a9c1e", kind: "reader" }, { name: "__compaction", kind: "compaction" }] : [],
      cursors: null, lastConfirmedEntry: null,
    };
  });
  const messages = (a.messages as Array<{ messageId: string; partition: number | null }>) ?? [];
  // `&qgap=1`: Pulsar leaves P0 (where a send lands) out of every read that follows a send, as it does a partition it
  // could not read: fewer partitions than declared, and nothing said of a message there.
  const gap = queueParams.get("qgap") === "1" && messages.length > 0;
  const said = (name: string) => (gap ? { subscription: name, state: "unknown", proven: false, aheadEstimate: null }
    : { subscription: name, state: name === "fixture-worker" && n > 4 ? "delivered" : "waiting", proven: name === "fixture-worker" && n > 4, aheadEstimate: name === "fixture-worker" ? 4 : 21 });
  return envelope({
    fullName: "persistent://public/default/orders", partitioned: true, partitionCount: 3, metricsAreLowerBounds: gap, partitions: gap ? partitions.slice(1) : partitions,
    cursors: messages.length > 0 ? "read" : "notRequested", cursorError: null,
    progress: messages.map((m) => ({ messageId: m.messageId, partition: m.partition, position: null, subscriptions: QUEUE_SUBS.map(said) })),
    observedAt: new Date().toISOString(), statsElapsedMs: 12,
  });
}

// Chinese, the shipped default, unless a shot asks for English (`&lang=en`).
const lang = new URLSearchParams(location.search).get("lang") === "en" ? "en" : "zh";
const values = new Map<string, string>([["penguin.workbench.language", lang]]);
const IMPORT_ITEMS = [
  { id: "env:SA/QAT", area: "sites", label: "SA · QAT", state: "differs",
    here: [{ key: "vaultUrl", text: "https://vault.sa-qat.example.invalid" }, { key: "argoUrl", text: "https://argocd.sa-qat.example.invalid" }, { key: "vault.secret", text: "hvs.FIXTUREa1b2c3d4e5f6g7h8i9j0" }, { key: "argocd.username", text: "admin" }, { key: "argocd.secret", text: "fixture-Passw0rd-qat" }],
    file: [{ key: "vaultUrl", text: "https://vault.sa-qat2.example.invalid" }, { key: "argoUrl", text: "https://argocd.sa-qat.example.invalid" }, { key: "vault.secret", text: "hvs.FIXTUREz9y8x7w6v5u4t3s2r1q0" }, { key: "argocd.username", text: "admin" }, { key: "argocd.secret", text: "fixture-Passw0rd-qat" }] },
  { id: "env:SA/UAT", area: "sites", label: "SA · UAT", state: "onlyFile", here: null,
    file: [{ key: "vaultUrl", text: "https://vault.sa-uat.example.invalid" }, { key: "vault.secret", text: "hvs.FIXTUREuat0000000000000000" }] },
  { id: "env:SB/DEV", area: "sites", label: "SB · DEV", state: "onlyHere",
    here: [{ key: "vaultUrl", text: "https://vault.sb-dev.example.invalid" }], file: null },
  { id: "jenkins", area: "sites", label: "Jenkins", state: "same", here: [{ key: "url", text: "https://jenkins.example.invalid" }], file: [{ key: "url", text: "https://jenkins.example.invalid" }] },
  { id: "client:grpcWebEnvironments:w1", area: "client", label: "QAT · SA", state: "differs",
    here: [{ key: "name", text: "QAT" }, { key: "BASE_URL", text: "https://api.sa-qat.example.invalid" }, { key: "X_ENV_TAG", text: "qat" }],
    file: [{ key: "name", text: "QAT" }, { key: "BASE_URL", text: "https://api.sa-qat.example.invalid" }, { key: "X_ENV_TAG", text: "qat-blue" }] },
  { id: "headers:grpc-web", area: "client", label: "grpc-web", state: "same", here: [], file: [] },
  { id: "conn:c1", area: "broker", label: "Pulsar QAT", state: "same", here: [], file: [] },
  { id: "sase", area: "sase", label: "sase", state: "same", here: [], file: [] },
];


// Grafana (read only): a made-up dashboard of a database, its alerts and its numbers. `&alerts=new|down` picks the
// alert state; every name, address and value is invented (example.invalid).
const GRAFANA = "https://grafana.example.invalid";
const alertsMode = new URLSearchParams(location.search).get("alerts") ?? "calm";
const grafanaAlert = (fingerprint: string, name: string, minutesAgo: number, patch: Record<string, unknown> = {}) => ({
  fingerprint, name, alertname: name, folder: "数据库", severity: "critical", summary: null, description: null, error: null,
  startsAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(), updatedAt: new Date().toISOString(), silenced: false, dashboardUid: null, panelId: null, ruleUid: `rule-${fingerprint}`, ...patch,
});
// Six rules whose data source has been gone for 72 days: firing since long before this session, so "old".
const OLD_ALERTS = Array.from({ length: 6 }, (_, i) => grafanaAlert(`old${i}`, `数据源连不上 #${i + 1}`, 72 * 24 * 60 + i, { error: "data source not found" }));
const NEW_ALERTS = [
  grafanaAlert("n1", "另一台数据库 CPU 太高", 3, { summary: "prod-wallet-mongodb-sg · 超过 80% 已经 5 分钟", severity: "Disaster", dashboardUid: "mongo" }),
  grafanaAlert("n2", "网关错误变多", 9, { summary: "gateway-sg-prod · 每分钟 120 个错误", severity: "warning" }),
];
const readyParam = new URLSearchParams(location.search).get("ready");
const GRAFANA_DASHBOARD = {
  uid: "mongo", title: "MongoDB 数据库",
  templating: { list: [
    { name: "datasource", type: "datasource", query: "prometheus", regex: "/^prom-/", current: { value: "prom-sg" }, hide: 2 },
    { name: "env", label: "环境", type: "query", datasource: { uid: "${datasource}" }, query: "label_values(mongodb_info, Env)", current: { value: "PROD" } },
    { name: "project", label: "项目", type: "query", datasource: { uid: "${datasource}" }, query: 'label_values(mongodb_info{Env="$env"}, Project)', current: { value: "ORDERS" } },
    { name: "cluster", label: "哪台数据库", type: "query", datasource: { uid: "${datasource}" }, query: 'label_values(mongodb_info{Env="$env", Project="$project"}, instance)', current: { value: "prod-orders-mongodb-sg" } },
  ] },
  panels: [
    { id: 1, type: "timeseries", title: "CPU", gridPos: { x: 0, y: 0 }, datasource: { uid: "${datasource}" }, fieldConfig: { defaults: { unit: "percent", max: 100 } }, targets: [{ refId: "A", expr: 'cpu{instance="$cluster"}' }] },
    { id: 2, type: "timeseries", title: "IOPS", gridPos: { x: 12, y: 0 }, datasource: { uid: "${datasource}" }, fieldConfig: { defaults: { unit: "percent", max: 100 } }, targets: [{ refId: "A", expr: 'iops{instance="$cluster"}' }] },
    { id: 3, type: "timeseries", title: "Disk Bandwidth", gridPos: { x: 0, y: 8 }, datasource: { uid: "${datasource}" }, fieldConfig: { defaults: { unit: "Bps" } }, targets: [{ refId: "A", expr: 'disk{instance="$cluster"}' }] },
    { id: 4, type: "timeseries", title: "Storage", gridPos: { x: 12, y: 8 }, datasource: { uid: "${datasource}" }, fieldConfig: { defaults: { unit: "percent", thresholds: { mode: "absolute", steps: [{ value: null }, { value: 85 }] } } }, targets: [{ refId: "A", expr: 'storage{instance="$cluster"}' }] },
    { id: 5, type: "stat", title: "Replication Lag", gridPos: { x: 0, y: 16 }, datasource: { uid: "${datasource}" }, fieldConfig: { defaults: { unit: "s" } }, targets: [{ refId: "A", expr: 'lag{instance="$cluster"}' }] },
    { id: 6, type: "heatmap", title: "Latency heatmap", gridPos: { x: 12, y: 16 }, datasource: { uid: "${datasource}" }, targets: [{ refId: "A", expr: "x" }] },
    // SA UAT Grafana fixes (2026-11-29), `&ready=0|1`: a Ready state panel (value mappings) and a bytes panel whose
    // only red step is Grafana's untouched 0.8.
    ...(readyParam === null ? [] : [
      { id: 43, type: "stat", title: "Status", gridPos: { x: 0, y: -2 }, datasource: { uid: "${datasource}" }, targets: [{ refId: "A", expr: 'ready{instance="$cluster"}', instant: true }],
        fieldConfig: { defaults: { mappings: [{ type: "value", options: { 0: { text: "Not Ready", color: "red" }, 1: { text: "Ready", color: "green" } } }], thresholds: { mode: "absolute", steps: [{ color: "red", value: null }, { color: "green", value: 1 }] } } } },
      { id: 105, type: "timeseries", title: "Mem Usage (GB)", gridPos: { x: 12, y: -2 }, datasource: { uid: "${datasource}" }, targets: [{ refId: "A", expr: 'mem{instance="$cluster"}' }],
        fieldConfig: { defaults: { unit: "bytes", thresholds: { mode: "absolute", steps: [{ color: "green", value: null }, { color: "red", value: 0.8 }] } } } },
    ]),
  ],
};
// A wobbly line around `base`, the same every run; `spike` puts one short peak near the end.
const wobble = (base: number, noise: number, seed: number, spike = 0) => {
  let s = seed;
  const next = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  return Array.from({ length: 180 }, (_, i) => (i === 160 && spike ? spike : Math.max(0, base + (next() - 0.5) * noise)));
};
const grafanaFrames = (expr: string, from: number, to: number) => {
  const times = Array.from({ length: 180 }, (_, i) => Math.round(from + ((to - from) * i) / 179));
  const series = (name: string, values: number[]) => ({ schema: { fields: [{ name: "Time", type: "time" }, { name: "Value", type: "number", config: { displayNameFromDS: name } }] }, data: { values: [times, values] } });
  const kind = expr.split("{")[0];
  const shape: Record<string, Array<[string, number[]]>> = {
    cpu: [["主库 Primary", wobble(25, 8, 7, 48)], ["从库 Secondary", wobble(22, 7, 11)], ["只读 Readonly", wobble(2, 1, 13)]],
    iops: [["主库 Primary", wobble(18, 9, 17)], ["从库 Secondary", wobble(19, 8, 19)], ["只读 Readonly", wobble(1, 1, 23)]],
    disk: [["主库 Primary", wobble(2.1e6, 9e5, 29)], ["从库 Secondary", wobble(2.3e6, 1e6, 31)]],
    storage: [["主库 Primary", wobble(66, 0.2, 37)], ["从库 Secondary", wobble(65, 0.2, 41)], ["只读 Readonly", wobble(54, 0.2, 43)]],
    lag: [["从库 Secondary", wobble(0.8, 0.6, 47)], ["只读 Readonly", wobble(1.4, 0.8, 53)]],
    ready: [["payment-worker", Array.from({ length: 180 }, () => Number(readyParam ?? 1))]],
    mem: [["payment-worker", wobble(481e6, 2e7, 59)]],
  };
  return (shape[kind] ?? []).map(([name, values]) => series(name, values));
};
const CA_CHAIN = [
  { subject: "CN=grafana.example.invalid", issuer: "CN=Example Issuing CA, O=Example Co", sha256: "3F:9A:12:C4:7B:0E:55:D1:8E:2F:A6:90:4B:7C:13:E8:6D:21:9F:44:0A:B3:5C:E7:82:16:D9:4F:A0:3B:6E:C5", selfSigned: false, pem: "-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----" },
  { subject: "CN=Example Issuing CA, O=Example Co", issuer: "CN=Example Root CA, O=Example Co", sha256: "A1:44:0F:9E:62:B8:3D:C7:15:E0:7A:2C:98:D3:41:5B:E6:0C:87:FA:23:9D:46:B1:7E:C8:05:92:6A:F3:1D:84", selfSigned: false, pem: "-----BEGIN CERTIFICATE-----\nISSUING\n-----END CERTIFICATE-----" },
  { subject: "CN=Example Root CA, O=Example Co", issuer: "CN=Example Root CA, O=Example Co", sha256: "7E:C2:5B:08:D9:31:A4:6F:E2:17:8C:50:BB:93:2D:F6:4A:01:C8:75:3E:9B:D0:62:AF:14:87:E5:29:C3:5D:0B", selfSigned: true, pem: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----" },
];
let grafanaCa: typeof CA_CHAIN | null = scenario === "connections" ? [CA_CHAIN[2]!] : null;
const withGrafana = scenario === "connections" || scenario === "ops-argo" || scenario.startsWith("ops-grafana") || scenario.startsWith("ops-sls");

// SLS (Ops › 日志): a made-up project of Kubernetes logs; no real data, ANSI-free, one ERROR stack per page.
const SLS_SETTINGS = { endpoint: "ap-southeast-1.log.aliyuncs.com", region: "ap-southeast-1", defaultProject: "demo-prod-logs" };
let slsSettingsNow: typeof SLS_SETTINGS | null = scenario === "ops-sls-setup" ? null : SLS_SETTINGS;
const SLS_STORES = ["api-gateway-prod", "audit-trail", "billing-worker-prod", "checkout-web-prod", "demo-app-prod", "edge-proxy-logs", "ingress-nginx", "k8s-events", "notification-prod", "order-service-prod", "payment-service-prod", "risk-engine-prod", "search-indexer", "user-profile-prod"];
const SLS_PODS = [["payment", "payment-service-7d9f8c6b5-x2kqp"], ["payment", "payment-service-7d9f8c6b5-m8wzt"], ["risk", "risk-engine-6c5b9d7f84-pqr7c"], ["kube-system", "coredns-6f454dc67b-x7cbr"], ["orders", "order-service-5b8d6f9c7d-l4n2v"]] as const;
const SLS_STACK = ["ERROR [PaymentController] charge failed: upstream timeout after 3000ms", "java.net.SocketTimeoutException: Read timed out",
  ...Array.from({ length: 18 }, (_, i) => `    at com.example.payment.gateway.Client${["Http", "Retry", "Pool", "Codec"][i % 4]}.call(Client.java:${120 + i * 7})`), "Caused by: java.io.IOException: connection reset by peer", "    ... 14 more"].join("\n");
const slsLog = (seconds: number, n: number) => {
  const [ns, pod] = SLS_PODS[n % SLS_PODS.length]!;
  const ip = `10.0.${12 + (n % 3)}.${30 + (n % 7)}`;
  const content = n % 7 === 1 ? SLS_STACK
    : n % 5 === 3 ? `WARN [RateLimiter] tenant demo-${n % 4} is close to its limit (${80 + (n % 15)}%)`
    : ns === "kube-system" ? `[INFO] 10.0.8.15:4${n}866 - 4004${n % 10} "A IN orders.payment.svc.cluster.local. udp 84 false 512" NOERROR qr,aa,rd 292 0.000022941s`
    : `INFO [${ns}] request ${n.toString(16).padStart(6, "0")} handled in ${12 + (n % 40)}ms status=200 path=/api/v1/${ns}/items`;
  return {
    time: seconds, source: ip, topic: "", packId: `5F2C1A9B3D7E4C10-${(1000 + n).toString(16).toUpperCase()}`, packMeta: `0|MTY5MzQ1Njc4OQ==|${n}|0`,
    tags: { __hostname__: `ap-southeast-1.${ip}`, __receive_time__: String(seconds + 1) },
    fields: { _container_ip_: ip, _container_name_: pod.split("-")[0], _image_name_: `registry.example.invalid/prod/${pod.split("-").slice(0, 2).join("-")}:v1.12.${n % 9}`, _namespace_: ns, _pod_name_: pod, _source_: "stdout", _time_: new Date(seconds * 1000).toISOString(), content },
  };
};

// `&sls=colour` (sls-colour 2026-11-29): a page of made-up Kubernetes logs, INFO / WARN / ERROR / FATAL, an nginx-style access
// log with statuses, a JSON log and a Node-style object log. Tags as logtail sets them (pod, namespace, image as tags).
const COLOUR_ROWS: Array<(t: string) => string> = [
  () => `10.0.12.31 - - [29/Nov/2026:20:29:36 +0800] "GET /api/v1/orders/88120 HTTP/1.1" 200 512 "-" "okhttp/4.12.0" 0.014s`,
  () => `[INFO] 10.0.8.15:48866 - 40041 "A IN orders.payment.svc.cluster.local. udp 84 false 512" NOERROR qr,aa,rd 292 0.000022941s`,
  (t) => JSON.stringify({ level: "ERROR", ts: t, msg: "refund rejected by upstream", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", status: 502, path: "/api/v1/refund", latency: "0.231s", client: "10.0.13.44" }),
  () => `10.0.13.44 - - [29/Nov/2026:20:29:35 +0800] "POST /api/v1/refund HTTP/1.1" 502 157 "-" "Go-http-client/1.1" 3.002s`,
  (t) => `${t} WARN [RateLimiter] tenant demo-2 is close to its limit (91%) after 1520ms, retry in 2s`,
  () => `10.0.12.33 - - [29/Nov/2026:20:29:35 +0800] "GET /api/v1/players/7781/profile HTTP/1.1" 404 64 "-" "okhttp/4.12.0" 0.006s`,
  (t) => `${t} API request / response: {\n  level: 'WARN',\n  action: 'DepositEndpointHandler.createProposalV2',\n  ipAddress: '10.0.0.17',\n  requestUrl: 'https://pay.example.invalid/v1/createProposal',\n  requestMethod: 'POST',\n  timeTaken: '1446.506ms',\n  attempt: 2\n}`,
  (t) => `${t} ERROR [PaymentController] charge failed: upstream timeout after 3000ms traceId=9a1f0c2e6b7d4e58\njava.net.SocketTimeoutException: Read timed out\n    at com.example.payment.gateway.ClientHttp.call(Client.java:120)\n    at com.example.payment.gateway.ClientRetry.call(Client.java:127)\nCaused by: java.io.IOException: connection reset by peer`,
  (t) => JSON.stringify({ level: "INFO", ts: t, msg: "order paid", orderId: 88120, amount: 50.25, currency: "MYR", traceId: "0af7651916cd43dd8448eb211c80319c", latency: "0.042s" }),
  () => `10.0.12.31 - - [29/Nov/2026:20:29:34 +0800] "GET /healthz HTTP/1.1" 304 0 "-" "kube-probe/1.28" 0.001s`,
  (t) => `${t} FATAL [Bootstrap] cannot open config /etc/app/config.yaml: permission denied`,
  () => `[INFO] 10.0.8.15:51022 - 21429 "AAAA IN message-hub.private.svc.cluster.local. udp 66 false 512" NXDOMAIN qr,aa,rd 159 0.000062652s`,
  () => `10.0.12.35 - - [29/Nov/2026:20:29:34 +0800] "GET /api/v1/orders?page=2 HTTP/1.1" 499 0 "-" "okhttp/4.12.0" 5.000s`,
  (t) => `${t} INFO [OrderService] order 88119 shipped to 10.0.14.2, took 87ms`,
  (t) => JSON.stringify({ level: "WARN", ts: t, msg: "slow query", collection: "orders", ms: 812, filter: { status: "PENDING" } }),
  () => `10.0.12.31 - - [29/Nov/2026:20:29:33 +0800] "POST /api/v1/orders HTTP/1.1" 201 233 "-" "okhttp/4.12.0" 0.120s`,
  (t) => `${t} DEBUG [Cache] miss key=player:7781 ttl=300s`,
  () => `10.0.12.36 - - [29/Nov/2026:20:29:33 +0800] "GET /api/v1/wallet HTTP/1.1" 503 19 "-" "okhttp/4.12.0" 0.002s`,
  (t) => `${t} INFO [Scheduler] job settle-daily finished: 1204 rows in 2.5s`,
  (t) => `${t} ERROR [Kafka] produce to topic payments failed: NOT_LEADER_FOR_PARTITION (attempt 3)`,
];
const slsColourLog = (seconds: number, n: number) => {
  const [ns, pod] = (SLS_PODS[n % SLS_PODS.length]!);
  const ip = `10.0.${12 + (n % 3)}.${30 + (n % 7)}`;
  const t = new Date(seconds * 1000 + 784).toISOString();
  return {
    time: seconds, source: "", topic: "", packId: `5F2C1A9B3D7E4C10-${(1000 + n).toString(16).toUpperCase()}`, packMeta: `0|MTY5MzQ1Njc4OQ==|${n}|0`,
    tags: { __hostname__: `ap-southeast-1.${ip}`, _container_ip_: ip, _cluster_id_: "c0123456789abcdef0123456789abcdef", _namespace_: ns, _pod_name_: pod, _image_name_: `registry.example.invalid/prod/${pod.split("-").slice(0, 2).join("-")}:v1.12.${n % 9}`, _pod_uid_: "7ef5f0a2-cb61-4006-885c-66b6c2a5d4f9", __receive_time__: String(seconds + 1) },
    fields: { _source_: "stdout", _time_: new Date(seconds * 1000 + 784).toISOString().replace("Z", "+08:00"), content: COLOUR_ROWS[n % COLOUR_ROWS.length]!(t) },
  };
};

const answerParam = new URLSearchParams(location.search).get("answer");
type RustError = { code: string; message_zh: string; message_en: string; retryable: boolean; details?: unknown };
// Rust's answers that changes/answers.json does not hold (its sentences, ops/platform/write.rs and vault).
const MORE_ANSWERS: Record<string, RustError> = {
  conflict: { code: "CONFLICT", retryable: false, message_zh: "这个路径上已经有密钥了（第 12 版），什么都没写。请重新读取、对比后再保存", message_en: "A secret is already at this path (version 12); nothing was written. Read it again, review and save" },
  reason: { code: "REASON_HAS_SECRET", retryable: false, message_zh: "原因里像有密码、令牌或密钥：平台会把原因存进它的审计记录，请去掉后再写。什么都没有发出", message_en: "The reason seems to hold a password, token or key: the platform keeps the reason in its audit log, so leave it out. Nothing was sent" },
};
/** A change's answer under `&answer=`: a key of changes/answers.json (Rust's own answers, as they are: their names and
 *  reasons are the ones Rust's test sent), or `conflict` / `reason`; done otherwise. Only a change sent through the
 *  platform (one with a reason). */
function changeAnswer(args: unknown): void {
  const error = answerParam === null || (args as { reason?: string }).reason === undefined ? undefined
    : (changeAnswers as Record<string, { error?: RustError }>)[answerParam]?.error ?? MORE_ANSWERS[answerParam];
  if (error) throw structuredClone(error);
}
const answers: Record<string, (args: Args) => unknown> = {
  db_list_app_values: () => Object.fromEntries(values),
  db_get_app_value: (a) => values.get(String(a.key)) ?? null,
  db_set_app_value: (a) => { values.set(String(a.key), String(a.value)); return null; },
  db_delete_app_value: (a) => { values.delete(String(a.key)); return null; },
  sites_list: () => sites,
  site_env_land: () => sites,
  rest_store_load: () => restStore,
  rest_store_apply: () => null,
  broker_list_connections: () => (scenario === "broker-empty" ? [] : scenario.startsWith("broker-") ? PULSARS : [{ id: "p1", kind: "pulsar", name: "演示主集群", brokerUrl: "pulsar+ssl://pulsar.sa-qat.example.invalid:6651", lastStatus: "ok", lastCheckedAt: at, readOnly: false, secretHandleId: "h", produceSecretHandleId: null }]),
  broker_list_connection_extras: () => (scenario === "broker-empty" ? [] : PULSAR_EXTRAS),
  broker_list_sends: () => ({ items: [], nextAfter: null }),
  broker_list_topic_names: () => envelope(["orders", "orders-retry", "payments", "member-events", "audit-log"].map((name) => ({ fullName: `persistent://public/default/${name}`, shortName: name, persistent: true, partitioned: false }))),
  broker_begin_topic_session: () => "s1",
  broker_open_topic: () => envelope({ ...openWire.opened, fullName: "persistent://public/default/orders", partitioned: scenario === "broker-queue", partitionsListed: scenario === "broker-queue" ? 3 : 0 }),
  broker_queue_snapshot: (a) => queueSnapshot(a),
  broker_send_prepare: (a) => ({ requestId: a.requestId, status: "awaitingConfirmation", confirmationToken: "fixture-confirmation", error: null }),
  // As Rust answers them (commands/send.rs `binary_error`): an authorization refusal is rejected, a timeout unknown.
  broker_send_execute: (a) => new Promise((resolve) => setTimeout(() => {
    const requestId = (a.request as { requestId: string }).requestId;
    const none = { requestId, messageId: null, partition: null, producerName: null };
    resolve(queueParams.get("send") === "fail"
      ? { ...none, status: "rejected", error: { code: "targetNotAllowed", message: "The Produce credential is not authorized for the selected topic.", retryable: false, mayHavePublished: false } }
      : queueParams.get("send") === "unknown"
        ? { ...none, status: "unknownOutcome", error: { code: "unknownSendOutcome", message: "The send timed out without a confirmed receipt. The message may have been published; do not retry automatically.", retryable: false, mayHavePublished: true } }
        : { requestId, status: "accepted", messageId: "ledger=4200;entry=1161;partition=-1;batchIndex=-1", partition: 0, producerName: "fixture-producer", error: null, sequenceId: "7" });
  }, 60)),
  broker_get_topic_workspace: () => envelope({ ...workspaceWire.observed, fullName: "persistent://public/default/orders" }),
  broker_connection_token_value: (a) => PULSAR_TOKENS[`${a.connectionId}/${a.purpose}`] ?? null,
  // A test takes a moment and answers; the Pulsar on this machine does not answer.
  broker_test_connection: (a) => new Promise((resolve) => setTimeout(() => {
    const row = PULSARS.find((one) => one.id === a.connectionId)!;
    const fails = row.id === "p3";
    // p2 gives no answer in time (shown as 超时); p1 answers in 42 ms.
    const late = row.id === "p2";
    Object.assign(row, { lastStatus: fails || late ? "unreachable" : "ok", lastCheckedAt: Date.now() });
    const error = fails ? { code: "SOURCE_UNAVAILABLE", message: "connection refused", retryable: true } : late ? { code: "TIMEOUT", message: "no answer within 10s", retryable: true } : null;
    resolve({ source: "pulsar-admin-rest", observedAt: new Date().toISOString(), freshnessMs: 0, warnings: [], ...(error ? { error } : { data: { endpoints: { broker_version: { path: "/admin/v2/brokers/version", method: "GET", status: 200, ok: true, latencyMs: 42, reason: null } } } }) });
  }, 900)),
  // Add Pulsar: `&pc=` picks what the five-gate check answers (see pulsarCheck), after `&delay=` ms (900); `&local=`
  // none | service | admin | error picks what the look on this computer finds. Every name here is made up.
  broker_find_local: () => new Promise((resolve, reject) => setTimeout(() => {
    const local = queueParams.get("local");
    if (local === "error") { reject(new Error("the look could not start")); return; }
    const tried = ["127.0.0.1:6650", "127.0.0.1:8080"];
    resolve({ serviceUrl: local === "none" || local === "admin" ? null : "pulsar://127.0.0.1:6650", adminUrl: local === "none" || local === "service" ? null : "http://127.0.0.1:8080", brokerVersion: local === "none" ? null : "4.2.4", tried });
  }, 500)),
  broker_check_draft: (a) => new Promise((resolve, reject) => setTimeout(() => {
    try { resolve(pulsarCheck(a.input as Parameters<typeof pulsarCheck>[0])); } catch (error) { reject(error); }
  }, Number(queueParams.get("delay") ?? 900))),
  broker_stop_connection: (a) => Object.assign(PULSAR_EXTRAS.find((one) => one.connectionId === a.connectionId)!, { stoppedAt: Date.now() }),
  broker_resume_connection: (a) => Object.assign(PULSAR_EXTRAS.find((one) => one.connectionId === a.connectionId)!, { stoppedAt: null }),
  broker_set_connection_masks: (a) => Object.assign(PULSAR_EXTRAS.find((one) => one.connectionId === a.connectionId)!, { maskRules: a.rules }),
  sites_pulsar_bind: (a) => {
    for (const site of sites) for (const one of site.environments) one.pulsars = one.pulsars.filter((id) => id !== a.connectionId);
    const place = sites.find((site) => site.key === a.site)?.environments.find((one) => one.env === a.env);
    if (place) place.pulsars.push(String(a.connectionId));
    return sites;
  },
  // Add Pulsar's save: kept in this page's memory only (nothing leaves the harness).
  broker_upsert_connection: (a) => {
    if (queueParams.get("save") === "fail") throw new Error("the database is busy: try again");
    const draft = a.draft as { id: string };
    const row = { ...PULSARS[0]!, ...draft, configVersion: 1, lastStatus: "unknown", lastCheckedAt: null };
    PULSARS.push(row as never);
    PULSAR_EXTRAS.push({ connectionId: draft.id, configVersion: 1, stoppedAt: null, archivedAt: null, maskRules: [], readTokenVersion: 0, sendTokenVersion: 0 });
    return row;
  },
  broker_set_connection_token: (a) => {
    PULSAR_TOKENS[`${a.connectionId}/${a.purpose}`] = String(a.value);
    const extras = PULSAR_EXTRAS.find((one) => one.connectionId === a.connectionId)!;
    if (a.purpose === "send") extras.sendTokenVersion += 1; else extras.readTokenVersion += 1;
    return extras;
  },
  grafana_url_get: () => (withGrafana ? GRAFANA : null),
  sls_settings_get: () => slsSettingsNow,
  sls_settings_set: (a) => (slsSettingsNow = (a.settings as typeof SLS_SETTINGS | null) && { ...SLS_SETTINGS, ...(a.settings as object) }),
  sls_default_project_set: (a) => (slsSettingsNow = { ...(slsSettingsNow ?? SLS_SETTINGS), defaultProject: a.project as string }),
  sls_credential_set: (a) => (CRED["sls//"] = { set: true, username: String(a.accessKeyId), kind: "token", secret: String(a.accessKeySecret), securityToken: (a.securityToken as string | null) ?? null } as never),
  sls_regions: () => [{ region: "ap-southeast-1", endpoint: "ap-southeast-1.log.aliyuncs.com", projects: 2 }, { region: "cn-hangzhou", endpoint: "cn-hangzhou.log.aliyuncs.com", projects: 1 }],
  sls_local_key: () => ({ accessKeyId: "LTAI5tFIXTUREexample01", accessKeySecret: "FIXTUREsecretQ8w7E6r5T4y3U2i1O0p9Ab", from: "~/.claude.json" }),
  sls_projects: () => ({ total: 3, projects: [{ name: "demo-prod-logs", description: "", region: "ap-southeast-1", status: "Normal" }, { name: "demo-staging-logs", description: "", region: "ap-southeast-1", status: "Normal" }, { name: "demo-audit", description: "", region: "cn-hangzhou", status: "Normal" }] }),
  sls_logstores: () => ({ total: SLS_STORES.length, logstores: SLS_STORES }),
  sls_index: () => ({ fullText: true, fields: [
    ...["_container_ip_", "_container_name_", "_image_name_", "_namespace_", "_pod_name_", "_source_", "_time_", "content", "httpHost", "msg", "servicename", "span_id", "trace_id"].map((name) => ({ name, type: "text", alias: null, jsonKeys: [] })),
    { name: "level", type: "long", alias: null, jsonKeys: [] }, { name: "latency", type: "double", alias: "耗时", jsonKeys: [] },
    { name: "request", type: "json", alias: null, jsonKeys: [{ name: "request.path", type: "text", alias: null, jsonKeys: [] }] },
  ] }),
  sls_histogram: (a) => {
    const { from, to } = a.args as { from: number; to: number };
    // `&sls=empty`: a query naming an empty `_name_` field (SA UAT batch 2 shots): 0 logs, the tag has them.
    if (new URLSearchParams(location.search).get("sls") === "empty") return { buckets: [{ from, to, count: 0, complete: true }], total: 0, complete: true };
    const step = Math.max(1, Math.ceil((to - from) / 30));
    const buckets = Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => ({ from: from + i * step, to: Math.min(to, from + (i + 1) * step), count: i === Math.ceil((to - from) / step) - 1 ? 2_100 : 150_000 + ((i * 7919) % 13) * 1_900, complete: true }));
    // by_level (显示设置 › 彩色): a made-up split, errors spiking in the 20th and 21st bars.
    const levels = (a.args as { by_level?: boolean }).by_level ? (() => {
      const split = buckets.map((b, i) => ({ bad: Math.round(b.count * (i === 19 || i === 20 ? 0.22 : 0.015 + ((i * 37) % 7) / 400)), warn: Math.round(b.count * (i === 18 || i === 21 ? 0.14 : 0.04 + ((i * 53) % 5) / 200)) }));
      return { by: "words", buckets: split, bad: split.reduce((n, b) => n + b.bad, 0), warn: split.reduce((n, b) => n + b.warn, 0), complete: true };
    })() : undefined;
    return { buckets, total: buckets.reduce((n, b) => n + b.count, 0), complete: true, ...(levels ? { levels } : {}) };
  },
  sls_logs: (a) => {
    const { to, line = 20, offset = 0 } = a.args as { to: number; line?: number; offset?: number };
    if (new URLSearchParams(location.search).get("sls") === "empty") return { logs: [], count: 0, complete: true, processedRows: 16_598, elapsedMs: 96,
      emptyHint: { fields: ["_container_name_"], query: "__tag__:_container_name_: demo-scheduler", count: 14_006, zh: "", en: "" } };
    // `&sls=loose`: the first two logs are a Node inspect object and `key: value` lines (fixtures/looseLogs.json).
    if (new URLSearchParams(location.search).get("sls") === "loose") {
      const logs = Array.from({ length: line }, (_, i) => slsLog(to - 2 - Math.floor((offset + i) / 3), offset + i));
      for (const [i, content] of [looseLogs.shapeA, looseLogs.shapeB].entries()) logs[i] = { ...logs[i]!, fields: { ...logs[i]!.fields, content } };
      return { logs, count: line, complete: true, processedRows: 4_583_658, elapsedMs: 182 };
    }
    if (new URLSearchParams(location.search).get("sls") === "colour") return { logs: Array.from({ length: line }, (_, i) => slsColourLog(to - 2 - Math.floor((offset + i) / 3), offset + i)), count: line, complete: true, processedRows: 231_526_515, elapsedMs: 26 };
    // `&sls=reqid`: the first log carries a request id as a field, in a JSON object's attributes and in a JSON string inside it (the ⌘F highlight case).
    if (new URLSearchParams(location.search).get("sls") === "reqid") {
      const logs = Array.from({ length: line }, (_, i) => slsLog(to - 2 - Math.floor((offset + i) / 3), offset + i));
      const id = "penguin-01a226c6-c266-778a-bd33-f09a6810615d";
      const content = JSON.stringify({ level: "INFO", msg: "grpc call", attributes: { reqid: id, method: "/player.PlayerService/GetProfile" }, payload: JSON.stringify({ header: { requestId: id }, ok: true }) });
      logs[0] = { ...logs[0]!, fields: { reqId: id, ...logs[0]!.fields, content } as never };
      return { logs, count: line, complete: true, processedRows: 4_583_658, elapsedMs: 182 };
    }
    return { logs: Array.from({ length: line }, (_, i) => slsLog(to - 2 - Math.floor((offset + i) / 3), offset + i)), count: line, complete: true, processedRows: 4_583_658, elapsedMs: 182 };
  },
  sls_field_values: () => ({ field: "_namespace_", values: [{ value: "payment", count: 2_108_482 }, { value: "kube-system", count: 1_054_241 }, { value: "risk", count: 550_039 }, { value: "orders", count: 412_529 }, { value: "notification", count: 275_019 }], complete: true }),
  sls_context: (a) => {
    const { back_lines = 10, forward_lines = 10 } = a.args as { back_lines?: number; forward_lines?: number };
    const at = Math.floor(Date.now() / 1000) - 120;
    return { logs: Array.from({ length: back_lines + forward_lines + 1 }, (_, i) => ({ ...slsLog(at - back_lines + i, i === back_lines ? 1 : 10 + i), index: i - back_lines })), backLines: back_lines, forwardLines: forward_lines, complete: true };
  },
  grafana_url_set: (a) => a.url ?? null,
  grafana_alerts: () => {
    if (alertsMode === "down") throw { code: "UNREACHABLE", message_zh: "连不上 Grafana（grafana.example.invalid）", message_en: "Cannot reach Grafana", retryable: true };
    return alertsMode === "new" ? [...NEW_ALERTS, ...OLD_ALERTS] : OLD_ALERTS;
  },
  grafana_search: () => [
    { uid: "mongo", title: "MongoDB 数据库", folderTitle: "数据库", tags: ["mongodb"], url: "/d/mongo/mongodb" },
    { uid: "redis", title: "Redis 缓存", folderTitle: "数据库", tags: [], url: "/d/redis/redis" },
    { uid: "pods", title: "Kubernetes Pods", folderTitle: "Kubernetes", tags: [], url: "/d/pods/pods" },
    { uid: "nodes", title: "Kubernetes 节点", folderTitle: "Kubernetes", tags: [], url: "/d/nodes/nodes" },
    { uid: "gateway", title: "网关请求", folderTitle: "网关", tags: [], url: "/d/gateway/gateway" },
    { uid: "pulsar", title: "Pulsar 消息队列", folderTitle: "消息队列", tags: [], url: "/d/pulsar/pulsar" },
  ],
  grafana_datasources: () => [
    { uid: "prom-sg", name: "prom-sg", type: "prometheus", isDefault: true },
    { uid: "prom-us", name: "prom-us", type: "prometheus", isDefault: false },
    { uid: "logs", name: "logs", type: "loki", isDefault: false },
  ],
  grafana_dashboard: (a) => ({ dashboard: (a.args as { uid: string }).uid === "mongo" ? GRAFANA_DASHBOARD : { ...GRAFANA_DASHBOARD, uid: (a.args as { uid: string }).uid, title: "Kubernetes Pods" }, folderTitle: "数据库", folderUid: "f-db" }),
  grafana_label_values: (a) => {
    const label = (a.args as { label: string }).label;
    return label === "Env" ? ["PROD", "UAT", "QAT"] : label === "Project" ? ["ORDERS", "WALLET", "MEMBER"] : ["prod-orders-mongodb-sg", "prod-orders-mongodb-us"];
  },
  grafana_query: (a) => {
    if (covParam === "down") throw { code: "SERVER_ERROR", message_zh: "数据源 prom-sg 连不上：connection refused", message_en: "datasource prom-sg: connection refused", retryable: true };
    if (covParam === "notcovered" || covParam === "empty") return { results: { A: { status: 200, frames: [] } } };
    const args = a.args as { from: string; to: string; queries: Array<{ expr?: string }> };
    return { results: { A: { status: 200, frames: grafanaFrames(String(args.queries[0]?.expr ?? ""), Number(args.from), Number(args.to)) } } };
  },
  // The Grafana page reads its panels as the AI does (Rust's grafana_dashboard_read): `&ready=0|1` gives a Ready panel
  // that was not ready inside the window (recovered at its end when ready=1) and a memory panel whose samples stopped.
  grafana_dashboard_read: () => {
    if (readyParam === null) throw { code: "SERVER_ERROR", message_zh: "没有读取", message_en: "not read", retryable: true };
    const ready = readyParam === "1";
    return {
      panels: [
        { id: 43, title: "Status", state: "ok", kind: "state", verdict: ready ? "state_recovered" : "state_bad", error: null, unsupported: null,
          sentence: ready ? "Status：窗口末就绪（Ready，值 1，11-29 11:00:00 MYT）；窗口内 180 个点，状态变化 2 次，最低值 0，其中 12 个点异常，最后恢复 11-29 10:20:00 MYT。"
            : "Status：窗口末未就绪（Not Ready，值 0，11-29 11:00:00 MYT）；窗口内 180 个点，状态变化 1 次，最低值 0，其中 40 个点异常。" },
        { id: 105, title: "Mem Usage (GB)", state: "ok", verdict: "steady", unit: "bytes", limit: null, typical: 481e6, peak: 492e6, peakAt: "2026-11-29T01:40:00Z", latest: null, current: "无数据", stale: true, error: null, unsupported: null,
          sentence: "Mem Usage (GB): steady around 459 MB … 最后采样 11-29 10:25:00 MYT，窗口末 11-29 11:00:00 MYT 前已无数据：当前值和当前变化为「无数据」（上面的典型值和峰值是窗口内的历史）。",
          notes: ["最后采样 11-29 10:25:00 MYT，窗口末 11-29 11:00:00 MYT 前已无数据：当前值和当前变化为「无数据」（上面的典型值和峰值是窗口内的历史）。"] },
      ],
      summary: { zh: null },
      memory: { zh: "内存：占硬上限 47.0%（P#82）；距容器硬上限仍有余量（申请量 request 不是上限，容量风险按硬上限 limit 判断）" },
      completeness: { complete: true, zh: "全部读完：8/8 个面板" },
    };
  },
  // A crash-looping pod's last end as Grafana's kube-state-metrics keeps it: the exit code and time Argo CD lacked.
  grafana_pod_termination: (a) => ({ namespace: (a.args as { namespace: string }).namespace, pod: (a.args as { pod: string }).pod, errors: [], none_found: null,
    containers: crashParam ? [{ container: "promotion-public", reason: "Error", exit_code: 1, finished_at: "2026-11-25 19:24:10 MYT" }] : [] }),
  grafana_ca_get: () => grafanaCa,
  grafana_ca_read: () => CA_CHAIN,
  grafana_ca_set: (a) => (grafanaCa = a.pem ? CA_CHAIN.filter((c) => c.pem === a.pem) : null),
  grafana_argo_link_get: () => (withGrafana ? { dashboardUid: "pods", namespaceVar: "namespace", nameVar: "app" } : null),
  grafana_argo_link_set: (a) => a.link ?? null,
  jenkins_url_get: () => (scenario === "connections" || (scenario.startsWith("ops-") && scenario !== "ops-setup") ? "https://jenkins.example.invalid" : null),
  ops_credential_status: (a) => (scenario === "ops-setup" ? NONE : CRED[`${a.system}/${a.site ?? ""}/${a.env ?? ""}`] ?? NONE),
  // The Vault module's own calls (every command takes `{ args }`), answered with made-up services.
  // `&mounts=down`: the mounts could not be listed.
  vault_mounts: () => {
    if (vaultMountsParam === "down") throw { code: "UNREACHABLE", message_zh: "连不上 Vault", message_en: "Cannot reach Vault", retryable: true };
    return (vaultMountsParam ? ["apps-kv", "payments-kv", "platform-kv", "secret", "shared-kv", "team-kv"] : ["secret"]).map((path) => ({ path, version: "2" }));
  },
  vault_default_mount_set: (a) => (sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => (site.key === a.site && one.env === a.env ? { ...one, vaultMount: (a.mount as string | null) ?? null } : one)) }))),
  vault_list: (a) => {
    const path = String((a.args as { path: string }).path);
    const lanes = ["uat", "uat-st", "uat-lane", "uat-lane-a", "uat-lane-b", "uat-lane-c", "uat-lane-d", "uat-lane-e"];
    const folders = ["admin", "auth", "captcha", "cardSystem", "common", "gateway", "journey", "livechat", "member", "payment"];
    // Through the platform one folder is listed, its folders first.
    return path === "" ? (throughPlatform(a.args) ? [...folders.map((one) => `${one}/`), "MCP"] : ["MCP", ...folders.map((one) => `${one}/`)]) : lanes.filter((_, at) => (folders.indexOf(path.slice(0, -1)) + at) % 3 !== 2 || at < 2);
  },
  vault_read: (a) => {
    const data = { DB_HOST: "pg.sa-qat.example.invalid:5432", DB_USER: "payment_app", DB_PASSWORD: "fixture-db-Passw0rd", REDIS_URL: "redis://redis.sa-qat.example.invalid:6379/2", FEATURE_FLAGS: { newCheckout: true, retries: 3 } };
    const secret = { path: String((a.args as { path: string }).path), version: 12, deleted: false, destroyed: false };
    // Through the platform: no time, and with a token that may only view every value hidden.
    if (!throughPlatform(a.args)) return { ...secret, createdTime: new Date(Date.now() - 3 * 3_600_000).toISOString(), data };
    const masked = routeParam === "view" || (answerParam === "conflict" && secret.path.endsWith("new-service"));
    return masked ? { ...secret, createdTime: null, data: Object.fromEntries(Object.keys(data).map((key) => [key, "*******"])), masked: true } : { ...secret, createdTime: null, data };
  },
  vault_versions: (a) => ({ path: String((a.args as { path: string }).path), currentVersion: 12, updatedTime: new Date().toISOString(), versions: [12, 11, 10].map((version) => ({ version, createdTime: new Date(Date.now() - (13 - version) * 86_400_000).toISOString(), deletionTime: null,
    ...(throughPlatform(a.args) ? { deleted: version === 10 } : {}), destroyed: false })) }),
  // Field names only: with a masked side, whether two values match cannot be told.
  vault_compare_keys: (a) => {
    const args = a.args as { left: unknown; right: unknown };
    return { fields: ["DB_HOST", "DB_PASSWORD", "DB_USER", "FEATURE_FLAGS", "REDIS_URL"].map((path) => ({ path, status: "unknown" })), ...(throughPlatform(args.left) ? { leftMasked: true } : {}), ...(throughPlatform(args.right) ? { rightMasked: true } : {}) };
  },
  argocd_list_apps: () => ARGO_APPS,
  jenkins_image_origin: (a) => ({ origins: ((a.args as { images: string[] }).images).map((image) => ({ ...(ORIGINS[originParam ?? ""] ?? { state: "unknown_tag", zh: "", en: "" }), image })), utcOffsetMinutes: 480 }),
  argocd_workload: (a) => (WORKLOADS[wlParam ?? ""] ? { kind: (a.args as { kind: string }).kind, ...WORKLOADS[wlParam ?? ""] } : { kind: "Rollout", state: "progressing", ready: 1, desired: 2, zh: "1/2 个 Pod 正常：正在发布，新的 Pod 还没全部就绪。", en: "1/2 Pods ready: rolling out." }),
  grafana_coverage: () => COVERAGE(),
  jenkins_tag_offset_get: () => 480,
  site_env_grafana_set: (a) => (sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => (site.key === a.site && one.env === a.env ? { ...one, grafanaLabels: a.labels as never } : one)) }))),
  argocd_app: (a) => {
    const app = ARGO_APPS.find((one) => one.name === (a.args as { app: string }).app) ?? ARGO_APPS[0]!;
    return { ...app, repo: "git@git.example.invalid:deploy/apps.git", path: `qat/${app.name}`, targetRevision: "main", operationMessage: null, operationFinishedAt: null, conditions: [],
      resources: [{ group: "apps", kind: "Deployment", namespace: app.namespace, name: app.name, health: app.health, message: app.health === "Degraded" ? "ImagePullBackOff" : "", sync: app.sync }, { group: "", kind: "Service", namespace: app.namespace, name: app.name, health: "Healthy", message: "", sync: "Synced" },
        ...(wlParam === "deleted" ? [{ group: "argoproj.io", kind: "Rollout", namespace: app.namespace, name: `${app.name}-canary`, health: "Missing", message: "", sync: "OutOfSync" }] : [])],
      pods: [{ name: `${app.name}-7d9f8c6b5-mf8rt`, namespace: app.namespace, health: app.health }],
      tree: argoTree(app.name, app.health === "Degraded"),
      history: [{ id: 5, revision: "abc1234def", deployedAt: new Date(Date.now() - 86_400_000).toISOString(), repo: "", path: "qat" }, { id: 4, revision: "def5678abc", deployedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), repo: "", path: "qat" }] };
  },
  argocd_pod: (a) => {
    const args = a.args as { pod: string; namespace: string };
    if (podLogsParam === "gone") throw { code: "NOT_FOUND", message_zh: `这个 Pod 已经不在集群里了（${args.pod}）`, message_en: "Pod not found", retryable: false };
    if (crashParam) return { name: args.pod, namespace: args.namespace, phase: "Running", state: "CrashLoopBackOff", stateMessage: "back-off 5m0s restarting failed container", readinessGatesFalse: [], readinessGatesMissing: [], nodeName: "node-a", startedAt: new Date(Date.now() - 31 * 60_000).toISOString(),
      containers: [{ name: "promotion-public", image: "registry.example.invalid/app:abc1234", ready: false, started: false, exitCode: null, restarts: 1054, state: "waiting", reason: "CrashLoopBackOff", message: "back-off 5m0s", since: null,
        last: { finishedAt: null, exitCode: null, reason: "Error", message: null } }] };
    const bad = args.pod.endsWith("mf8rt");
    const starting = args.pod.includes("8446cb9fb7");
    return { name: args.pod, namespace: args.namespace, phase: bad || starting ? "Pending" : "Running", state: bad || starting ? "Pending" : "Running", stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], nodeName: "node-a", startedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
      containers: [{ name: "app", image: "registry.example.invalid/app:abc1234", ready: !bad && !starting, started: !bad && !starting, exitCode: null, last: null, restarts: bad ? 4 : 0, state: bad || starting ? "waiting" : "running",
        reason: bad ? "ImagePullBackOff" : starting ? "ContainerCreating" : null, message: bad ? 'Back-off pulling image "registry.example.invalid/app:abc1234"' : null,
        since: bad || starting ? null : new Date(Date.now() - 18 * 60_000).toISOString() }] };
  },
  sls_pod_logs: (a) => {
    const args = a.args as { site: string; env: string; pod: string };
    if (podLogsParam === "none") return { state: "no_logstore", site: args.site, env: args.env };
    const query = `__tag__:_pod_name_: "${args.pod}"`;
    const [from, to] = [Math.floor(Date.now() / 1000) - 31 * 60, Math.floor(Date.now() / 1000) + (podLogsParam === "gone" ? 300 : 0)];
    return { state: "ok", site: args.site, env: args.env, project: "demo-staging-logs", logstore: "gateway-app-log", field: "__tag__:_pod_name_", query, hits: 1284, from, to,
      window: podLogsParam === "gone" ? "11-25 18:59–19:35 MYT" : "11-25 18:59–19:30 MYT", gone: podLogsParam === "gone",
      link: `penguin://open/sls?project=demo-staging-logs&logstore=gateway-app-log&query=${encodeURIComponent(query)}&from=${from}&to=${to}&site=${args.site}&env=${args.env}` };
  },
  argocd_events: () => {
    const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    return [
      { kind: "Warning", reason: "BackOff", message: 'Back-off pulling image "registry.example.invalid/app:abc1234"', count: 12, first: at(17), last: at(1) },
      { kind: "Warning", reason: "Failed", message: "Error: ImagePullBackOff", count: 12, first: at(17), last: at(1) },
      { kind: "Normal", reason: "Pulling", message: 'Pulling image "registry.example.invalid/app:abc1234"', count: 4, first: at(18), last: at(6) },
      { kind: "Normal", reason: "Scheduled", message: "Successfully assigned apps/app to node-a", count: 1, first: at(18), last: at(18) },
    ];
  },
  argocd_manifest: (a) => {
    const args = a.args as { kind: string; resource: string; namespace: string };
    return { apiVersion: "v1", kind: args.kind, metadata: { name: args.resource, namespace: args.namespace, labels: { app: "payment-service", "pod-template-hash": "7d9f8c6b5" },
      ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "payment-service-7d9f8c6b5", controller: true }] },
      spec: { nodeName: "node-a", containers: [{ name: "app", image: "registry.example.invalid/app:abc1234", env: [{ name: "NODE_ENV", value: "production" }, { name: "PORT", value: "8080" }], ports: [{ containerPort: 8080 }] }] },
      status: { phase: "Pending", containerStatuses: [{ name: "app", ready: false, restartCount: 4, state: { waiting: { reason: "ImagePullBackOff" } } }] },
      // Through the platform with a token that may only view: sensitive values masked, environment variables not given.
      ...(throughPlatform(args) && routeParam === "view" ? { masked: true, envHidden: true } : {}) };
  },
  argocd_logs: () => {
    const t = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const j = (s: number, level: string, msg: string, extra: Record<string, unknown> = {}) => ({ content: JSON.stringify({ resource: { attributes: { "service.name": "app" } }, time: t(s), level, msg, ...extra }), time: t(s) });
    const pm2 = (s: number, type: string, message: string) => ({ content: `2|app-api  | ${JSON.stringify({ message: `${message}\n`, timestamp: t(s), type, process_id: 2 })}`, time: t(s) });
    return [pm2(50, "out", "[VaultFetcher] vaultPath APP/data/common/qat"), pm2(49, "out", "[VaultFetcher] vaultPath APP/data/app/qat"),
      pm2(48, "err", '[VaultFetcher] getSecret error vaultPath [APP/data/app/qat] Error: [VaultFetcher] Key "REDIS_PASSWORD" not found in any of the configured paths, giving up after 3 retries; check the Vault policy for this service account'),
      pm2(47, "out", "DB_URL found, connecting to: mongodb+srv://***:***@qat-app.mongodb.example.invalid/app?retryWrites=true&w=majority&appName=app-api-qat-cluster-0"),
      j(40, "info", "server started", { port: 8080 }), j(35, "info", "login ok", { user: 58122, channel: "telegram" }), j(30, "warn", "slow upstream", { service: "member", took: "1.8 s" }),
      j(22, "info", "login ok", { user: 77310, channel: "web" }), j(15, "error", "token refresh failed", { reason: "expired", user: 11904 }), j(8, "info", "health check", { status: 200 })];
  },
  jenkins_list_jobs: () => [
    { name: "payment", fullName: "payment", kind: "folder", status: "unknown", depth: 0 },
    { name: "payment-service-deploy", fullName: "payment/payment-service-deploy", kind: "job", status: "failed", depth: 1 },
    { name: "payment-web-deploy", fullName: "payment/payment-web-deploy", kind: "job", status: "success", depth: 1 },
    { name: "member", fullName: "member", kind: "folder", status: "unknown", depth: 0 },
    { name: "member-service-deploy", fullName: "member/member-service-deploy", kind: "job", status: "building", depth: 1 },
  ],
  jenkins_builds: (a) => {
    const args = a.args as { job: string; page_choices?: boolean };
    const p = (name: string, kind: string, description: string, extra: Record<string, unknown> = {}) => ({ name, kind, description, default: null, choices: [] as string[], multiple: false, ...extra });
    const services = ["admin-private", "admin-public", "auth", "backoffice", "ledger", "payment", "payment-private", "payment-public", "payment-restate", "player", "promo", "report", "wallet"];
    const at = (minutes: number) => Date.now() - minutes * 60_000;
    const used = { ENV_TYPE: "uat", NAMESPACE: "lane-orders-v2", SERVICES: "payment-private,payment-public,payment-restate", SITE_KEY: "SA", BUILD_BRANCH: "main", FRONTEND: "true" };
    const b = (number: number, result: string | null, minutes: number, by: string, durationMs = 0) => ({ number, result, building: result === null, timestamp: at(minutes), durationMs, by,
      parameters: number % 2 ? { ...used, BUILD_BRANCH: "feat/node24" } : used });
    // `&jk=params`: the build form of an Active Choices job (the shape of a two-line release job, made up).
    if (new URLSearchParams(location.search).get("jk") === "params") {
      const read = Boolean(args.page_choices);
      const ac = (extra: Record<string, unknown>) => (read ? extra : { control: "unknown", multiple: null });
      return { fullName: args.job, buildable: true,
        lastParameters: { ENV_TYPE: "qat", NAMESPACE: "lane-a", Update_All_Services: "false", SERVICES_LINE_A: "auth,payment", BRANCH: "bug-fix", VERSION: "bug-fix-1.0.10", "Build image mode": "with_cache", TRIGGERED_BY: "", USE_DOCKER_CACHE: "true", "Refresh pipeline": "false" },
        parameters: [
          p("ENV_TYPE", "ChoiceParameterDefinition", "Target environment (qat or uat)", { default: "qat", choices: ["qat", "uat"], control: "select" }),
          p("NAMESPACE", "CascadeChoiceParameter", "Select namespace (union of both lanes); then pick services per line below", ac({ default: "lane-a", choices: ["lane-a", "lane-b", "lane-c", "lane-d", "lane-e", "lane-f", "lane-g", "lane-h", "lane-i"], control: "select", referenced: ["ENV_TYPE"] })),
          p("Update_All_Services", "DynamicReferenceParameter", "(Optional) Please select this if you want to update all services", ac({ default: "false", control: "toggle", referenced: ["ENV_TYPE"] })),
          p("SERVICES_LINE_A", "CascadeChoiceParameter", "Services. Leave empty to skip this line.", ac({ default: "", choices: services, multiple: true, control: "checklist", referenced: ["NAMESPACE"] })),
          p("SERVICES_LINE_B", "CascadeChoiceParameter", "Services of the second line. Leave empty to skip it.", ac({ default: "", multiple: true, control: "checklist", referenced: ["NAMESPACE"], emptyText: "No services configured" })),
          p("BRANCH", "DynamicReferenceParameter", "Please fill in branch", ac({ default: "", control: "text", referenced: ["ENV_TYPE"] })),
          p("VERSION", "StringParameterDefinition", "Semantic version to embed in image tag (e.g. 1.2.3). Required — pipeline will abort in Stage 3 if empty.", { default: "", control: "text", required: true }),
          p("Build image mode", "DynamicReferenceParameter", "\"with cache\" speeds up the build; \"without cache\" forces a fresh rebuild", ac({ default: "with_cache", choices: ["with_cache", "without_cache"], labels: ["with cache (accelerate build)", "without cache (clean build)"], control: "select", referenced: ["ENV_TYPE"] })),
          p("TRIGGERED_BY", "DynamicReferenceParameter", "", ac({ default: "dev01", control: "hidden", referenced: ["ENV_TYPE"] })),
          p("USE_DOCKER_CACHE", "BooleanParameterDefinition", "Use Docker layer cache during build. Uncheck to force rebuild from scratch (--no-cache).", { default: "true", control: "toggle" }),
          p("Refresh pipeline", "BooleanParameterDefinition", "(Optional) Refresh pipeline to update latest param from config", { default: "false", control: "toggle" }),
        ],
        builds: [{ number: 433, result: "SUCCESS", building: false, timestamp: at(30), durationMs: 147_520, by: "dev01", parameters: {} }] };
    }
    return { fullName: args.job, buildable: true,
      lastParameters: { ENV_TYPE: "uat", NAMESPACE: "lane-orders-v2", SERVICES: "payment-private,payment-public,payment-restate", SITE_KEY: "SA", BUILD_BRANCH: "main", FRONTEND: "true" },
      parameters: [
        p("ENV_TYPE", "ChoiceParameterDefinition", "Target environment (qat or uat)", { default: "qat", choices: ["qat", "uat", "sb-uat"] }),
        p("NAMESPACE", "StringParameterDefinition", "Kubernetes namespace for this lane. Lowercase letters, numbers and hyphens only."),
        p("SERVICES", "CascadeChoiceParameter", "Services to deploy in this lane. Leave empty to skip.", args.page_choices ? { choices: services, multiple: true } : {}),
        p("SITE_KEY", "StringParameterDefinition", "Site key value to set for all deployed services", { default: "SA" }),
        p("BUILD_BRANCH", "StringParameterDefinition", "Build branch for Dockerfiles. Default: main", { default: "main" }),
        p("DEPLOY_TOKEN", "PasswordParameterDefinition", ""),
        p("FRONTEND", "BooleanParameterDefinition", "Trigger frontend deployment pipeline", { default: "true" }),
      ],
      // `&jk=steps`: what the console of a finished build shows it did (SA UAT batch 2 shots), as jenkins_builds deploy_of answers.
      ...(new URLSearchParams(location.search).get("jk") === "steps" && Array.isArray((args as unknown as { deploy_of?: number[] }).deploy_of) ? { deploys: Object.fromEntries((args as unknown as { deploy_of: number[] }).deploy_of.map((n) => [String(n), { console_cut: false, deploy: {
        images: [], manifests: [], gitops_repo: null, gitops_branch: null, gitops_commit: null, app_repo: null, app_commit: null,
        steps: [{ kind: "manifests", name: "服务清单更新", ok: true, reason: null }, { kind: "argo_refresh", name: "Argo 刷新", ok: false, reason: 'level=fatal msg="rpc error: code = Unauthenticated desc = invalid session"' },
          { kind: "finish", name: "构建收尾", ok: false, reason: "curl: (6) Could not resolve host: jenkins.example.invalid" }],
        services: ["svc-alpha", "svc-beta", "svc-gamma", "svc-delta"],
        children: [{ job: "payment/payment-deploy-child", number: null, result: null }],
        timing: { total_ms: 676_903, queue_ms: null, stages: [{ name: "Checkout", status: "SUCCESS", duration_ms: 12_400 }, { name: "Update Branch", status: "SUCCESS", duration_ms: 61_500 }, { name: "Deploy", status: "NOT_EXECUTED", duration_ms: null }] },
      } }])) } : {}),
      builds: [b(242, null, 2, "dev01"), b(241, "FAILURE", 14, "dev02", 65_000), b(240, "SUCCESS", 35, 'Started by upstream project "payment/payment-pr" build number 27,066', 117_000),
        b(239, "UNSTABLE", 52, "dev01", 798_000), b(238, "SUCCESS", 70, "dev01", 151_000), b(237, "ABORTED", 26 * 60, "dev02", 23_000), b(236, "SUCCESS", 27 * 60, "dev01", 289_000),
        // `&origin=matched`: the build behind the pod's image (ORIGINS.matched), so 重跑 Jenkins finds its parameters.
        ...(originParam === "matched" ? [b(406, "SUCCESS", 4 * 24 * 60, "dev01", 372_000)] : [])] };
  },
  jenkins_console: (a) => {
    const build = (a.args as { build: number }).build;
    const lines = ["Started by user dev02", "Obtained pipeline/Jenkinsfile from git https://git.example.invalid/deploy.git", "[Pipeline] Start of Pipeline", "[Pipeline] stage", "[Pipeline] { (Checkout)",
      " > git fetch --tags --force --progress -- origin", " > git checkout -f 9b1d0c2e", "[Pipeline] }", "[Pipeline] // stage", "[Pipeline] stage", "[Pipeline] { (Install)", "Step 6/11 : RUN npm ci",
      "npm WARN deprecated inflight@1.0.6", "npm ERR! code E404", "npm ERR! 404 Not Found - GET https://npm.example.invalid/@pay/sdk", "ERROR: script returned exit code 1", "[Pipeline] }", "[Pipeline] // stage",
      "[Pipeline] stage", "[Pipeline] { (Deploy)", 'Stage "Deploy" skipped due to earlier failure(s)', "[Pipeline] }", "[Pipeline] // stage", "[Pipeline] End of Pipeline", "Finished: FAILURE"];
    const running = ["Started by user dev01", "[Pipeline] stage", "[Pipeline] { (Checkout)", " > git checkout -f 3f9a1c2b", "[Pipeline] }", "[Pipeline] stage", "[Pipeline] { (Build image)", "Step 4/11 : RUN go build ./cmd/payment", "go: downloading github.com/redis/go-redis/v9 v9.6.1"];
    const text = (build === 242 ? running : lines).join("\n") + "\n";
    return { text, next: text.length, more: build === 242 };
  },
  jenkins_queue: () => [],
  sase_gate_status: () => {
    const phase = new URLSearchParams(location.search).get("sase") ?? "open";
    const blocked = phase === "blocked";
    // Sixty rounds, five seconds apart: an outage of forty seconds two minutes ago (and none answering at the end when blocked).
    const timeline = Array.from({ length: 60 }, (_, index) => ({ at: Date.now() - (59 - index) * 5000, ok: !(index >= 30 && index < 38) && !(blocked && index >= 57) }));
    const target = (host: string, ok: boolean) => ({ target: host, dns: ok ? { Ok: ["10.20.0.8"] } : { Err: "timed out" }, addrs: ok ? [{ addr: "10.20.0.8:443", inRange: true, tcp: "connected" }] : [], ok });
    return {
      phase, open: !blocked, failures: blocked ? 3 : 0, overrideUntil: null, overrideAvailableAt: null, lastRoundAt: Date.now(), saseRunning: true, roundEverySeconds: 5, timeline,
      targets: [target("jenkins.example.invalid:443", !blocked), target("vault.sa-qat.example.invalid:443", !blocked), target("argocd.sa-qat.example.invalid:443", false)],
    };
  },
  sase_gate_config_get: () => ({ ranges: scenario === "sase" ? ["10.0.0.0/8"] : [], extraTargets: scenario === "sase" ? ["git.example.invalid"] : [] }),
  sase_gate_config_set: (a) => a.config,
  // The page's actions, answered as Rust would: a check takes a moment, a save keeps what was typed.
  ops_check: (a) => new Promise((resolve) => setTimeout(() => {
    if (a.system === "platform") platform = { ...platform, me: platMe("valid", 29), checkedAt: Date.now(), error: null };
    const place = sites.find((one) => one.key === a.site)?.environments.find((one) => one.env === a.env);
    if (place) Object.assign(place, a.system === "vault" ? { vaultStatus: ok("ok") } : { argoStatus: ok("ok") });
    resolve({ status: "ok", error: null });
  }, 900)),
  ops_credential_set: (a) => {
    if (a.system === "platform") platform = { ...platform, tokenSaved: true, me: null, error: null };
    return (CRED[`${a.system}/${a.site ?? ""}/${a.env ?? ""}`] = { set: true, username: (a.username as string | null) ?? null, kind: a.system === "vault" ? "token" : a.system === "argocd" ? "password" : String(a.kind), secret: String(a.secret) });
  },
  ops_credential_clear: (a) => {
    // As Rust: without the platform token every place is back to direct, linked to nothing.
    if (a.system === "platform") {
      platform = { ...platform, tokenSaved: false, me: null, error: null };
      sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => ({ ...one, platform: null, vaultRoute: "direct" as const, argoRoute: "direct" as const })) }));
    }
    delete CRED[`${a.system}/${a.site ?? ""}/${a.env ?? ""}`];
    return null;
  },
  // Rust's answer for the place as it is set up; an expired or refused token (`plat=dead|refused`) stops what goes
  // through the platform.
  ops_capabilities: (a) => {
    const caps = capabilitiesAt(String(a.site), sites.find((one) => one.key === a.site)!.environments.find((one) => one.env === a.env)! as never, platParam === "dead" ? "expired" : platParam === "refused" ? "rejected" : routeParam === "view" ? "viewOnly" : "full");
    return unlisted && a.site === "SA" && a.env === "QAT" ? unlistedWays(caps) : platParam === "unread" ? unreadWays(caps) : caps;
  },
  // A change (P3): `&answer=` is Rust's answer to it (changeAnswer); done otherwise.
  // `&answer=conflict`: a new secret is already there, in a version the platform only lets be viewed.
  argocd_restart: (a) => { changeAnswer(a.args); return { done: true }; },
  vault_write: (a) => { changeAnswer(a.args); return { version: 1 }; },
  platform_route_set: (a) => (sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => (site.key === a.site && one.env === a.env ? { ...one, platform: a.link as Link | null, vaultRoute: a.vaultRoute as "direct", argoRoute: a.argoRoute as "direct" } : one)) }))),
  jenkins_url_set: (a) => a.url ?? null,
  // A save reads /me at once (here after a moment, as the platform answers): 29 days, the 14 平台环境 above. `unread`
  // stays unread until 测试连接, so its look can be shot.
  platform_state: (a) => new Promise((resolve) => setTimeout(() => {
    if (a.refresh && platParam !== "unread" && platform.address && platform.tokenSaved && !platform.me) platform = { ...platform, me: platMe("valid", 29), checkedAt: Date.now(), error: null };
    resolve({ ...platform, token: platToken(), routed: sites.some((site) => site.environments.some((one) => one.vaultRoute === "platform" || one.argoRoute === "platform")), status: platStatus() });
  }, a.refresh ? 700 : 0)),
  platform_url_set: (a) => {
    if (a.url !== platform.address) platform = { ...platform, me: null, error: null };
    return (platform = { ...platform, address: (a.url as string | null) ?? null }).address;
  },
  site_env_upsert: (a) => {
    const input = a.input as { site: string; env: string; vaultUrl: string | null; argoUrl: string | null };
    const place = sites.find((one) => one.key === input.site)?.environments.find((one) => one.env === input.env);
    if (place) {
      if (place.vaultUrl !== input.vaultUrl) place.vaultStatus = null;
      if (place.argoUrl !== input.argoUrl) place.argoStatus = null;
      Object.assign(place, { vaultUrl: input.vaultUrl, argoUrl: input.argoUrl });
    }
    return sites;
  },
  settings_import_backup_latest: () => null,
  settings_export_all: () => null,
  settings_export_text: () => ({ counts: { sites: 2 }, text: JSON.stringify({ kind: "penguin-settings", version: 3, exportedAt: Date.now(), sections: { sites: [{ key: "SA", environments: [{ env: "QAT", vaultUrl: "https://vault.sa-qat.example.invalid" }] }], credentials: { jenkins: { username: "penguin-bot", secret: "fixture-jenkins-token" } } } }, null, 2) }),
  settings_import_preview_text: () => ({
    version: 3, exportedAt: Date.now() - 86_400_000, appVersion: "1.16.0", digest: "pasted",
    counts: { sites: 2, siteEnvironments: 4, credentials: 3 }, local: { sites: 2, siteEnvironments: 3, credentials: 2 }, aiAllows: [], aiLoosened: [], sase: null, items: IMPORT_ITEMS,
  }),
  settings_import_preview: () => ({
    version: 3, exportedAt: Date.now() - 2 * 86_400_000, appVersion: "1.16.0", digest: "fixture",
    counts: { sites: 2, siteEnvironments: 4, clientEnvironments: 3, restItems: 5, brokerConnections: 1, pulsarBindings: 1, credentials: 3, aiPermissions: 2 },
    local: { sites: 2, siteEnvironments: 3, clientEnvironments: 2, restItems: 0, brokerConnections: 1, pulsarBindings: 0, credentials: 2, aiPermissions: 0 },
    aiAllows: [{ module: "vault", op: "write_value", site: "SA", env: "QAT" }, { module: "jenkins", op: "trigger", site: "", env: "" }],
    aiLoosened: [],
    sase: null,
    items: IMPORT_ITEMS,
  }),
  ai_permissions_list: () => PERMS,
  ai_permission_set: (a) => { const row = PERMS.find((one) => one.module === a.module && one.op === a.op); if (row && !a.site) row.perm = String(a.perm); return null; },
  ai_permission_reset: (a) => { const row = PERMS.find((one) => one.module === a.module && one.op === a.op); if (row && !a.site) row.perm = row.default; return null; },
  ai_audit_list: (a) => {
    const q = (a.query ?? {}) as { kind?: string; text?: string };
    const refused = new Set(["rejected", "denied", "timed_out", "blocked_gate"]);
    const rows = AUDIT.filter((one) => (q.kind === "refused" ? refused.has(one.decision) : q.kind === "failed" ? one.decision === "invalid" : true)
      && (!q.text || one.title.includes(q.text) || one.tool.includes(q.text)));
    return { entries: rows, limit: 50, offset: 0, total: rows.length };
  },
  ai_audit_summary: () => { const total = HOURS.reduce((sum, hour) => sum + hour.total, 0); return { total, done: total - 3, rejected: 2, blocked: 0, failed: 1, hours: HOURS }; },
  read_registry_npmrc_status: () => (REGISTRY ?? { configured: false, username: null, registry_url: null, password: null }),
  write_registry_npmrc: (a) => { REGISTRY = { configured: true, username: String(a.username), registry_url: String(a.registryUrl), password: String(a.password) }; return "ok"; },
  signing_key_status: () => true,
  signing_key_value: (a) => SIGNING_KEYS[String(a.variable)] ?? null,
  rest_resolve_secret_plain: (a) => ({ id: (a.payload as { id: string }).id, plaintext: scenario === "rest" ? "Bearer fixture-orders-qat-token-7f3a9c21" : "fixture-orders-qat-token-7f3a9c21" }),
  signing_write_identity: () => null,
  mcp_status: () => (scenario === "ai" ? {
    configured: true, launcherHealthy: true, initializeHealthy: true, clientRestartRequired: false, runtimeOutdated: false, bundled_server_path: "/Applications/Penguin.app/Contents/Resources/mcp/server.js", node_path: "/usr/local/bin/node",
    launcher_path: "/Users/you/.penguin/bin/penguin-mcp", claude_desktop_configured: true, claude_code_configured: true, codex_configured: new URLSearchParams(location.search).get("codex") !== "off",
    // Gemini CLI set up, Antigravity not on this machine: all three card states on one page.
    gemini_configured: true, antigravity_configured: false, installed_clients: ["Claude Desktop", "Claude Code", "Codex CLI", "Gemini CLI"],
  } : null),
  mcp_server_health: () => ({ initializeHealthy: true, clientRestartRequired: false, runtimeOutdated: false, error: null }),
  // "Open in Penguin": a native gRPC call the AI made, as Penguin recorded it (made-up values).
  ai_call_get: () => (scenario === "client-open-ai-call" ? AI_CALL : null),
  list_installed_packages: () => [],
  "plugin:event|listen": () => 1,
  "plugin:event|unlisten": () => null,
  "plugin:app|version": () => "1.16.0",
};

const AI_WIRE = {
  method: "POST", url: "grpc.sa-qat.example.invalid:443/player.PlayerService/GetBalance",
  request: [
    { name: ":method", value: "POST" }, { name: ":path", value: "/player.PlayerService/GetBalance" }, { name: "content-type", value: "application/grpc" },
    { name: "authorization", value: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwXzEwMDEifQ.fixture" }, { name: "platform-id", value: "8" },
    { name: "requestid", value: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" }, { name: "x-penguin-id", value: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" },
  ],
  response: [{ name: "content-type", value: "application/grpc" }, { name: "server", value: "envoy" }],
  trailers: [{ name: "grpc-status", value: "0" }],
};
const AI_CALL = {
  id: "0b9f6c1e-7d2a-4c47-9d5e-3f1a2b3c4d5e", at: Date.now() - 120_000, kind: "client", client: "claude-code 2.1",
  record: {
    protocol: "grpc", environment: { site: "SA", name: "QAT" },
    input: { url: "grpc.sa-qat.example.invalid:443", servicePath: "/player.PlayerService/GetBalance", body: "{\n  \"playerId\": \"p_1001\",\n  \"currency\": \"PHP\"\n}", metadata: { authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwXzEwMDEifQ.fixture", "platform-id": "8", "x-penguin-id": "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" } },
    output: { code: 0, stdout: JSON.stringify({ statusCode: 0, body: { playerId: "p_1001", balance: "1250.00", currency: "PHP", frozen: "0.00" }, headers: { "content-type": "application/grpc" }, wire: AI_WIRE }), stderr: "" },
    view: { packageName: "@sample/player-grpc", recordedBy: "call_method" },
  },
};

// Agent 任务 and the in-page AI 排查 cards (agent-tasks-fixtures.ts).
Object.assign(answers, agentAnswers());
// Grafana unreachable: every read of it fails the same way.
if (alertsMode === "down") for (const cmd of ["grafana_search", "grafana_datasources", "grafana_dashboard", "grafana_label_values", "grafana_query"]) answers[cmd] = () => { throw { code: "UNREACHABLE", message_zh: "连不上 Grafana", message_en: "Cannot reach Grafana", retryable: true }; };
// STICKY shots (2026-12-06): `&big=1` gives every page enough rows to scroll, all made up.
if (new URLSearchParams(location.search).get("big") === "1") {
  type Node = { uid: string; parents: string[] } & Record<string, unknown>;
  const wrap = (cmd: string, more: (value: any) => unknown) => { const was = answers[cmd]!; answers[cmd] = async (a: Args) => more(await was(a)); };
  const prefix = (nodes: Node[], p: string) => nodes.map((one) => ({ ...one, uid: p + one.uid, parents: one.parents.map((x) => p + x) }));
  wrap("argocd_app", (d) => ({ ...d,
    tree: [...d.tree, ...["ledger", "member", "risk", "notify"].flatMap((k) => prefix(argoTree(`${d.name}-${k}`, false) as Node[], `${k}-`))],
    resources: [...d.resources, ...Array.from({ length: 30 }, (_, i) => ({ group: "", kind: "ConfigMap", namespace: d.namespace, name: `${d.name}-config-${i + 1}`, health: "", message: "", sync: "Synced" }))] }));
  wrap("argocd_list_apps", (list) => [...list, ...Array.from({ length: 24 }, (_, i) => ({ ...list[list.length - 1], name: `demo-service-${String(i + 1).padStart(2, "0")}` }))]);
  wrap("grafana_dashboard", (d) => ({ ...d, dashboard: { ...d.dashboard, panels: [...d.dashboard.panels, ...d.dashboard.panels.map((one: any) => ({ ...one, id: one.id + 200, gridPos: { ...one.gridPos, y: (one.gridPos?.y ?? 0) + 40 } })),
    ...d.dashboard.panels.map((one: any) => ({ ...one, id: one.id + 400, gridPos: { ...one.gridPos, y: (one.gridPos?.y ?? 0) + 80 } }))] } }));
  wrap("ai_audit_list", (page) => { const entries = [...page.entries, ...page.entries.map((one: any) => ({ ...one, id: one.id + 100 })), ...page.entries.map((one: any) => ({ ...one, id: one.id + 200 }))]; return { ...page, entries, total: entries.length }; });
  for (let i = 0; i < 8; i++) {
    PULSARS.push({ ...PULSARS[0]!, id: `px${i}`, name: `演示集群 ${i + 1}` });
    PULSAR_EXTRAS.push({ ...PULSAR_EXTRAS[0]!, connectionId: `px${i}`, stoppedAt: null, archivedAt: null } as never);
  }
  wrap("rest_store_load", (store) => (store.requests ? { ...store, requests: [...store.requests, ...Array.from({ length: 40 }, (_, i) => ({ ...store.requests[0], id: `req-x${i}`, name: `查询订单 ${i + 1}`, method: i % 3 ? "GET" : "POST", url: `{{BASE_URL}}/v1/orders/${i + 1}` }))] } : store));
}
// The network check as Rust answers it now (every module up), in place of the older gate's shape above.
answers.sase_gate_status = () => {
  const row = (module: string, site: string | null, env: string | null, target: string) => ({ module, site, env, extra: null, target, state: "up", ok: true, latencyMs: 120, reason: null, fails: 0, downSince: null, checkedAt: Date.now(), openedAnyway: false });
  const checks = [row("jenkins", null, null, "jenkins.example.invalid:443"), row("grafana", null, null, "grafana.example.invalid:443"),
    ...(platform.address ? [row("platform", null, null, "platform.example.net:443")] : []),
    ...["QAT", "UAT"].flatMap((env) => [row("vault", "SA", env, `vault.sa-${env.toLowerCase()}.example.invalid:443`), row("argocd", "SA", env, `argocd.sa-${env.toLowerCase()}.example.invalid:443`)])];
  return { lastRoundAt: Date.now(), roundEverySeconds: 5, failsToDown: 3, up: checks.length, total: checks.length, checks, timeline: [] };
};
answers.aliyun_idaas_status = () => ({ signedIn: false });
answers.list_installed_packages = () => [];
const missing = new Set<string>();
(window as unknown as { __missing: Set<string> }).__missing = missing;
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string, args: Args = {}) => {
    const answer = answers[cmd];
    if (answer) return structuredClone(await answer(args));
    if (cmd.startsWith("db_list_")) return [];
    if (cmd.startsWith("db_count_")) return 0;
    if (cmd.startsWith("db_")) return null;
    missing.add(cmd);
    throw new Error(`harness: no stand-in for ${cmd}`);
  },
  transformCallback: () => 0,
  unregisterCallback: () => undefined,
  metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
};

async function mount(): Promise<void> {
  // Agent 任务 is hidden in the app (agentTasks/shown.ts); this harness shows it, so its pages can be checked.
  if (scenario === "ops-agents") (await import("@/workbench/agentTasks/shown")).setAgentTasksShownForTests(true);
  // Shoots (site-env-sls): what Settings' 打开日志 calls, for a shoot of a page that has no Settings in it.
  (window as any).__openTarget = (await import("@/workbench/openLink")).openTarget;
  const { hydratePersistedValues } = await import("@/lib/app-persistence");
  await hydratePersistedValues();
  const { setLanguage, languageTag } = await import("@/workbench/lib/i18n");
  setLanguage(lang, { remember: false });
  const { useAppStore } = await import("@/lib/store");
  useAppStore.getState().setTheme(theme);
  // Shoots (site-env-sls): a shoot may give environments their colours (and add ones the scenario lacks).
  const extra: Array<{ site: string; name: string; color: string }> = (window as any).__clientEnvs ?? [];
  const tinted = clientEnvs.map((one) => ({ ...one, color: extra.find((it) => it.site === one.site && it.name === one.name)?.color ?? one.color }));
  useAppStore.setState({ grpcWebEnvironments: [...tinted, ...extra.filter((it) => !clientEnvs.some((one) => one.site === it.site && one.name === it.name)), ...leftBehind] as never, grpcEnvironments: grpcEnvs as never, sdkEnvironments: [] });
  const { hydrateRestStore } = await import("@/components/rest/rest-store");
  await hydrateRestStore();
  // The redesigned REST page (rest-rich): `&st=open` opens 创建订单 with an answer in.
  if (scenario === "rest-rich") {
    const open = new URLSearchParams(location.search).get("st") === "open";
    useAppStore.getState().setRestWorkspace({ selectedProjectId: "p1", selectedEnvId: "e1", activeTabId: open ? "r2" : null });
    if (open) useAppStore.getState().setRestResponseResult("r2", 0, REST_RICH_RESPONSE as never, null);
  }
  const { workbenchThemeAttributes } = await import("@/workbench/lib/theme");
  const { registerSettingsPanels } = await import("@/workbench/settings/settingsPanels");
  const { OpsCredentials } = await import("@/workbench/vault/OpsCredentials");
  registerSettingsPanels({ opsCredentials: OpsCredentials });
  // `&login=1`: signed in to Lark, as Rust would say it (a made-up person), for Settings › Lark sign-in.
  if (new URLSearchParams(location.search).get("login") === "1") {
    const value = (text: string) => ({ state: "value" as const, value: text });
    const scopes = ["offline_access", "contact:contact.base:readonly", "contact:user.base:readonly", "contact:user.email:readonly", "contact:user.phone:readonly", "contact:user.employee:readonly", "contact:user.department:readonly", "contact:user.department_path:readonly"];
    (await import("@/workbench/login/loginApi")).setLarkLoginForTests({ phase: "signed_in", tenantTail: "a1b2", validUntil: Date.now() + 40 * 3_600_000, nextCheckAt: Date.now() + 1_800_000, reason: null, transientCode: null, flow: null, requestedScopes: scopes, addedByLark: "auth:user.id:read",
      identity: { name: "Zhang San", enName: null, avatar: null, scope: [...scopes, "auth:user.id:read"].join(" "), missingScopes: [], statusMessage: null, signedInAt: Date.now() - 86_400_000, verifiedAt: Date.now() - 1_800_000,
        profile: { email: value("zhang.san@example.invalid"), enterpriseEmail: { state: "empty" }, employeeNo: value("100231"), mobile: value("+60 12 000 0000"), department: value("Payments / Backend"), departmentIds: ["od-1"], jobTitle: value("Engineer"), manager: value("Li Si"), fetchedAt: Date.now(), contactCode: null } } } as never);
  }
  await import("@/workbench/ai"); // the AI bridge's panels: AI permissions, AI activity, the SASE check
  const { SettingsPage } = await import("@/workbench/settings/SettingsPage");
  const { Notifications } = await import("@/workbench/components/page/Notifications");
  const { RequestSigningDialog } = await import("@/workbench/client/RequestSigningDialog");
  const { useSiteLists } = await import("@/workbench/client/siteLists");
  const { OpsModule } = await import("@/workbench/vault/OpsModule");
  const { PlatformStrip } = await import("@/workbench/vault/PlatformStrip");
  const { BrokerModule } = await import("@/workbench/broker/BrokerModule");
  const { RestPage } = await import("@/components/rest/RestPage");
  const { setPersistedValue } = await import("@/lib/app-persistence");
  // The module opens on the system its scenario names.
  if (scenario.startsWith("ops-")) setPersistedValue("penguin.ops.local.v1", JSON.stringify((window as any).__slsSeed ?? { ...(new URLSearchParams(location.search).get("ai") ? { place: { site: "SA", env: "UAT" } } : {}), system: scenario === "ops-agents" ? "agents" : scenario === "ops-argo" ? "argocd" : scenario === "ops-jenkins" ? "jenkins" : scenario === "ops-grafana" ? "grafana" : scenario.startsWith("ops-sls") ? "sls" : "vault",
    sls: { project: "demo-prod-logs", favourites: ["demo-prod-logs/payment-service-prod", "demo-prod-logs/risk-engine-prod"], history: ["* and content: ERROR", "_namespace_: \"payment\""],
      cases: [
        { id: "c1", name: "支付超时", active: "b", tabs: [{ id: "a", project: "demo-prod-logs", logstore: "api-gateway-prod", pinned: true }, { id: "b", project: "demo-prod-logs", logstore: "payment-service-prod", name: "支付报错", query: "* and content: ERROR" }, { id: "c", project: "demo-prod-logs", logstore: "risk-engine-prod", notify: true }, { id: "d", project: "demo-audit", logstore: "audit-trail" }] },
        { id: "c2", name: "日常", tabs: [{ id: "e", project: "demo-prod-logs", logstore: "billing-worker-prod" }] },
      ], caseId: "c1",
      times: [{ preset: "1h" }, { preset: "today" }], saved: [{ name: "支付报错", project: "demo-prod-logs", logstore: "payment-service-prod", query: "* and content: ERROR", time: { preset: "1h" } }] }, recent: ["payment/payment-service-deploy"], favourites: ["payment/payment-web-deploy"],
    grafana: { [GRAFANA]: { dashboard: new URLSearchParams(location.search).get("fresh") ? undefined : "mongo", favourites: ["mongo", "pods"], recent: ["mongo", "gateway"] } } }));

  const mine = (site: string, environment: string, variables: Array<{ key: string; value: string }> = []) =>
    ({ id: `mine-${site}-${environment}`, name: null, site_code: site, environment_code: environment, color: "green", variables, version: 1 });
  const environments = [
    mine("SA", "QAT", [{ key: "HMAC_ADMIN_SERVICE", value: "admin" }, { key: "HMAC_ADMIN_KEY", value: "a".repeat(64) }]),
    mine("SA", "UAT"), mine("SA", "PROD"), mine("SB", "UAT"),
  ];
  function Signing() {
    const lists = useSiteLists();
    const [selected, setSelected] = useState("SA/QAT");
    return (
      <RequestSigningDialog
        definition={{ signing_service: "{{ HMAC_ADMIN_SERVICE }}", signing_key: { variable: "{{ HMAC_ADMIN_KEY }}" } } as never}
        environments={environments as never} selected={selected} lists={lists} onPickEnvironment={setSelected}
        onWriteIdentity={async () => true} onSave={() => undefined} onClose={() => undefined} keySet={async () => true}
        keyValue={async (_place, name) => SIGNING_KEYS[name] ?? null}
      />
    );
  }

  const { ClientWireDialog } = await import("@/workbench/client/ClientWireDialog");
  // 请求详情 over a signed native gRPC call that was refused (made-up values).
  const WIRE_RESULT = {
    call_id: "c1", protocol: "GRPC", package_name: "@sample/player-grpc", package_version: "8.25.0", target_url: "https://player.sample.example.invalid/player.PlayerService/GetBalance", operation: "/player.PlayerService/GetBalance",
    request: { metadata: [{ key: "authorization", value: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwXzEwMDEifQ.fixture" }, { key: "platform-id", value: "8" }, { key: "eid", value: "1001" }] },
    outcome: "FAILED", status: "gRPC 7", status_code: 7, error: "permission denied", body: "{}", body_truncated: false, headers: {}, duration_ms: 369, created_at_ms: Date.now(),
    sent_identity_headers: { requestId: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb", "x-penguin-id": "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb", reqId: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb", source: { requestId: "auto", "x-penguin-id": "auto", reqId: "auto" } },
    hmac_enabled: true, signed: true,
    wire: {
      method: "POST", url: "https://player.sample.example.invalid/player.PlayerService/GetBalance",
      request: [
        { name: ":method", value: "POST" }, { name: ":scheme", value: "https" }, { name: ":path", value: "/player.PlayerService/GetBalance" }, { name: ":authority", value: "player.sample.example.invalid" },
        { name: "content-type", value: "application/grpc" }, { name: "te", value: "trailers" }, { name: "user-agent", value: "grpc-node-js/1.12.6" },
        { name: "authorization", value: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwXzEwMDEifQ.fixture" }, { name: "platform-id", value: "8" }, { name: "eid", value: "1001" },
        { name: "requestid", value: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" }, { name: "x-penguin-id", value: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" }, { name: "reqid", value: "penguin-01a215d2-49e3-7adc-8e85-605294a6f6eb" },
        { name: "x-requester-id", value: "offlineCasino" }, { name: "x-hmac-timestamp", value: "1795660247000" }, { name: "x-hmac-signature", value: "v1:2f9c0d7be41a…a81e" },
      ],
      response: [{ name: "x-envoy-upstream-service-time", value: "12" }, { name: "date", value: "Thu, 26 Nov 2026 03:00:47 GMT" }, { name: "server", value: "envoy" }],
      trailers: [{ name: "grpc-status", value: "7" }, { name: "grpc-message", value: "permission denied" }],
    },
  };

  // Agent 任务: `&run=<state>` opens that run's page.
  if (scenario === "ops-agents" && new URLSearchParams(location.search).get("run")) { const { showRun } = await import("@/workbench/agentTasks/nav"); showRun({ running: "run-live", done: "run-done", partial: "run-pod", failed: "run-fail", stopped: "run-stop" }[new URLSearchParams(location.search).get("run")!] ?? "run-done"); }
  if (ROUTE[scenario]) location.hash = ROUTE[scenario]!;
  const { ClientPage } = await import("@/workbench/client/ClientPage");
  // The link the AI's answer carried, opened once the page is up.
  if (scenario === "client-open-ai-call") { const { openLink } = await import("@/workbench/openLink"); setTimeout(() => openLink(`penguin://open/client?call=${AI_CALL.id}`, "ai"), 300); }
  // Two links of one investigation (排查) the AI opened: they land in one case named by the links, the second one shown.
  if (scenario === "ops-sls-link") {
    const { openLink } = await import("@/workbench/openLink");
    const to = Math.floor(Date.now() / 1000);
    setTimeout(() => openLink(`penguin://open/sls?project=demo-prod-logs&logstore=order-service-prod&query=${encodeURIComponent("* and content: ERROR")}&preset=1h&case=${encodeURIComponent("退款失败")}`, "ai"), 300);
    setTimeout(() => openLink(`penguin://open/sls?project=demo-prod-logs&logstore=payment-service-prod&query=${encodeURIComponent("content: refund")}&from=${to - 3600}&to=${to}&case=${encodeURIComponent("退款失败")}`, "ai"), 700);
  }
  const page = scenario === "signing" ? <Signing /> : scenario === "client-wire" ? <ClientWireDialog result={WIRE_RESULT as never} onClose={() => undefined} onCopy={() => undefined} /> : scenario.startsWith("ops-") ? <OpsModule active /> : scenario.startsWith("broker-") ? <BrokerModule active /> : scenario === "rest" || scenario === "rest-rich" ? <RestPage onClose={() => undefined} /> : scenario === "client-open-ai-call" ? <ClientPage /> : <SettingsPage />;
  createRoot(document.getElementById("root")!).render(
    <div className="pg-workbench flex h-screen w-full overflow-hidden bg-background" {...workbenchThemeAttributes(theme)} lang={languageTag()} data-testid="workbench">
      {platParam === "none" ? page : (
        // With a platform saved, the module area as the shell has it (PenguinWorkbench `module-content`): the token's strip first.
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="module-content"><PlatformStrip />{page}</div>
      )}
      <Notifications />
    </div>,
  );
}

void mount();
