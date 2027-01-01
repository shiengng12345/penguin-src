// Screenshot fixture (not shipped) for the redesigned REST page: made-up projects, environments, many requests (some
// unnamed, some sharing a name, two identical), variables and past sends. Every address is example.invalid.
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const NOW = Date.now();
const req = (id: string, collectionId: string, method: Method, name: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, collectionId, name, method, url, headers: [{ key: "content-type", value: "application/json", enabled: true }, { key: "x-tenant", value: "demo", enabled: true }],
  queryParams: [], followRedirects: true, createdAt: Number(id.slice(1)), updatedAt: 1, ...extra,
});
const ORDER_BODY = JSON.stringify({ sku: "A-1001", quantity: 2, memberId: "{{MEMBER_ID}}", address: { city: "Kuala Lumpur", postcode: "50450" }, giftWrap: false }, null, 2);

export const REST_RICH = {
  projects: [{ id: "p1", name: "Demo 订单", createdAt: 1 }, { id: "p2", name: "Sample 会员", createdAt: 2 }],
  environments: [{ id: "e1", projectId: "p1", name: "QAT" }, { id: "e2", projectId: "p1", name: "UAT" }, { id: "e3", projectId: "p1", name: "STRESS" }],
  collections: [
    { id: "c1", projectId: "p1", envId: "e1", parentId: null, name: "订单", createdAt: 1, updatedAt: 1 },
    { id: "c2", projectId: "p1", envId: "e1", parentId: null, name: "支付回调", createdAt: 2, updatedAt: 2 },
    { id: "c3", projectId: "p1", envId: "e1", parentId: null, name: "会员", createdAt: 3, updatedAt: 3 },
    { id: "c4", projectId: "p1", envId: "e1", parentId: null, name: "对象存储", createdAt: 4, updatedAt: 4 },
    { id: "c5", projectId: "p1", envId: "e2", parentId: null, name: "订单（UAT）", createdAt: 5, updatedAt: 5 },
  ],
  requests: [
    req("r1", "c1", "GET", "列出订单", "{{BASE_URL}}/v1/orders?page=1&size=20", { favorite: true, queryParams: [{ key: "page", value: "1", enabled: true }, { key: "size", value: "20", enabled: true }] }),
    req("r2", "c1", "POST", "创建订单", "{{BASE_URL}}/v1/orders", { favorite: true, body: { mode: "json", content: ORDER_BODY }, auth: { kind: "bearer", tokenHandleId: "h1" } }),
    req("r3", "c1", "GET", "订单详情", "{{BASE_URL}}/v1/orders/{{ORDER_ID}}"),
    req("r4", "c1", "PATCH", "改收货地址", "{{BASE_URL}}/v1/orders/{{ORDER_ID}}/address"),
    req("r5", "c1", "DELETE", "取消订单", "{{BASE_URL}}/v1/orders/{{ORDER_ID}}"),
    req("r6", "c1", "POST", "New Request", "{{BASE_URL}}/v1/orders/search"),
    req("r7", "c1", "POST", "New Request", "{{BASE_URL}}/v1/orders/export"),
    req("r8", "c1", "POST", "创建订单", "{{BASE_URL}}/v2/orders"),
    req("r9", "c2", "POST", "回调 · 成功", "{{BASE_URL}}/callback/pay?ok=1"),
    req("r10", "c2", "POST", "回调 · 失败", "{{BASE_URL}}/callback/pay?fail=1"),
    req("r11", "c2", "POST", "", "{{BASE_URL}}/callback/refund"),
    req("r12", "c2", "POST", "", "{{BASE_URL}}/callback/refund"),
    req("r13", "c3", "GET", "会员资料", "{{BASE_URL}}/v1/members/{{MEMBER_ID}}", { favorite: true }),
    req("r14", "c3", "PUT", "更新资料", "{{BASE_URL}}/v1/members/{{MEMBER_ID}}"),
    req("r15", "c3", "POST", "New Request", "{{BASE_URL}}/v1/members/login"),
    req("r16", "c4", "GET", "下载文件", "{{STORAGE_URL}}/objects/{{KEY}}"),
    req("r17", "c5", "GET", "健康检查", "{{BASE_URL}}/health"),
  ],
  variables: [
    ...([["e1", "qat", "10024", "M-55102", "fixture-qat-token-7f3a9c21"], ["e2", "uat", "88310", "M-20017", "fixture-uat-token-3e91b0d4"]] as const).flatMap(([env, tier, order, member, token], i) => [
      { id: `v${i}a`, scope: "env", scopeId: env, key: "BASE_URL", value: `https://orders.${tier}.example.invalid`, isSecret: false, secretHandleId: null, updatedAt: 1 },
      { id: `v${i}b`, scope: "env", scopeId: env, key: "STORAGE_URL", value: `https://files.${tier}.example.invalid`, isSecret: false, secretHandleId: null, updatedAt: 1 },
      { id: `v${i}c`, scope: "env", scopeId: env, key: "ORDER_ID", value: order, isSecret: false, secretHandleId: null, updatedAt: 1 },
      { id: `v${i}d`, scope: "env", scopeId: env, key: "MEMBER_ID", value: member, isSecret: false, secretHandleId: null, updatedAt: 1 },
      { id: `v${i}e`, scope: "env", scopeId: env, key: "KEY", value: `demo/invoice-${order}.pdf`, isSecret: false, secretHandleId: null, updatedAt: 1 },
      { id: `v${i}f`, scope: "env", scopeId: env, key: "API_TOKEN", value: token, isSecret: false, secretHandleId: null, updatedAt: 1 },
    ]),
    { id: "v9a", scope: "env", scopeId: "e3", key: "BASE_URL", value: "https://orders.stress.example.invalid", isSecret: false, secretHandleId: null, updatedAt: 1 },
    { id: "v9b", scope: "env", scopeId: "e3", key: "ORDER_ID", value: "1", isSecret: false, secretHandleId: null, updatedAt: 1 },
  ],
  history: ([
    [3, "r2", "POST", "创建订单", "{{BASE_URL}}/v1/orders", 201, 142, "c1", "e1", "QAT"],
    [9, "r1", "GET", "列出订单", "{{BASE_URL}}/v1/orders?page=1&size=20", 200, 96, "c1", "e1", "QAT"],
    [16, "r10", "POST", "回调 · 失败", "{{BASE_URL}}/callback/pay?fail=1", 500, 88, "c2", "e1", "QAT"],
    [36, "r2", "POST", "创建订单", "{{BASE_URL}}/v1/orders", 500, 88, "c1", "e1", "QAT"],
    [41, "r13", "GET", "会员资料", "{{BASE_URL}}/v1/members/{{MEMBER_ID}}", 200, 71, "c3", "e2", "UAT"],
    [55, "r6", "POST", "/v1/orders/search", "{{BASE_URL}}/v1/orders/search", 200, 233, "c1", "e1", "QAT"],
    [65, "r2", "POST", "创建订单", "{{BASE_URL}}/v1/orders", 200, 233, "c1", "e1", "QAT"],
    [80, "r16", "GET", "下载文件", "{{STORAGE_URL}}/objects/{{KEY}}", 403, 54, "c4", "e2", "UAT"],
    [95, "r17", "GET", "健康检查", "{{BASE_URL}}/health", 200, 12, "c5", null, null],
    [1500, "r2", "POST", "创建订单", "{{BASE_URL}}/v1/orders", 404, 63, "c1", "e1", "QAT"],
  ] as const).map(([minutes, requestId, method, requestName, url, status, elapsedMs, collectionId, envId, envName], i) => ({
    id: `h${i}`, timestamp: NOW - minutes * 60_000, status, elapsedMs, bodyBytes: 312, requestName, collectionId, requestId, envId, envName,
    snapshot: { method, url, headers: [], queryParams: [], followRedirects: true },
  })),
};

export const REST_RICH_RESPONSE = {
  status: 201, bodyEncoding: "utf8", bodyBytes: 312, elapsedMs: 142, truncated: false,
  headers: [["content-type", "application/json; charset=utf-8"], ["content-length", "312"], ["x-request-id", "req_8f2c1a7e5b"], ["set-cookie", "session=demo-qat-7f3a; Path=/; HttpOnly"], ["cache-control", "no-store"]]
    .map(([key, value]) => ({ key, value, enabled: true })),
  body: JSON.stringify({ orderId: "ORD-20261129-10024", status: "CREATED", amount: 128.5, currency: "MYR", items: [{ sku: "A-1001", quantity: 2, price: 64.25 }], paid: false, coupon: null, traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }),
};
