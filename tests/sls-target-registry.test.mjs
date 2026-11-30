import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSlsConsoleUrl,
  dedupeUrls,
  mergeSlsTargets,
  resolveSlsTargets,
  slsTargetsFromSites,
} from "../packages/mcp/dist/sls-target-registry.js";
import * as registry from "../packages/mcp/dist/sls-target-registry.js";
import { SLS_TARGETS as INITIAL_SLS_TARGETS } from "./sls-targets-fixture.mjs";

const fpmsUat = "https://sls.console.alibabacloud.com/lognext/project/platform-uat-aliyun-logs/logsearch/platform-fpms-uat?spm=abc";
const fpmsUatWithRegion = `${fpmsUat}&slsRegion=ap-southeast-1`;
const fpmsProd = "https://sls.console.alibabacloud.com/lognext/project/platform-prod-aliyun-logs/logsearch/platform-fpms-prod?spm=abc&slsRegion=ap-southeast-1";
const brazil = "https://sls.console.alibabacloud.com/lognext/project/platform-test-brazil/logsearch/brazil-uat?slsRegion=us-west-1";
const brazilV2 = "https://sls.console.alibabacloud.com/lognext/project/platform-test-brazil/logsearch/brazil-uat-v2?slsRegion=us-west-1";
const newport = "https://sls.console.alibabacloud.com/lognext/project/platform-uat-aliyun-logs/logsearch/platform-newport-uat?slsRegion=ap-southeast-1";

test("parses supplied SLS URLs and ignores tracking parameters", () => {
  assert.equal(parseSlsConsoleUrl(fpmsProd).regionId, "ap-southeast-1");
  assert.equal(parseSlsConsoleUrl(brazilV2).project, "platform-test-brazil");
  assert.equal(parseSlsConsoleUrl(newport).logstore, "platform-newport-uat");
  assert.equal(dedupeUrls([fpmsUat, fpmsUatWithRegion]).length, 1);
  assert.equal(parseSlsConsoleUrl(fpmsUat, INITIAL_SLS_TARGETS).targetId, "fpms-uat");
});

test("requires a verified region for a URL without slsRegion", () => {
  const unknown = "https://sls.console.alibabacloud.com/lognext/project/unknown-project/logsearch/unknown-store";
  assert.equal(parseSlsConsoleUrl(unknown, INITIAL_SLS_TARGETS).status, "missing_region");
  assert.equal(parseSlsConsoleUrl("https://example.com/lognext/project/p/logsearch/l?slsRegion=cn", INITIAL_SLS_TARGETS).status, "unsupported_host");
  assert.equal(parseSlsConsoleUrl("not a url", INITIAL_SLS_TARGETS).status, "malformed");
});

test("merges aliases, rejects conflicting identities, and resolves target scopes", () => {
  const merged = mergeSlsTargets(INITIAL_SLS_TARGETS, [
    { targetId: "uat-alias", environment: "uat", aliases: ["my-uat"], regionId: "ap-southeast-1", project: "platform-uat-aliyun-logs", logstore: "platform-fpms-uat", enabled: true },
    { targetId: "disabled", environment: "test", regionId: "ap-southeast-1", project: "p", logstore: "l", enabled: false },
  ]);
  assert.ok(merged.find((target) => target.targetId === "fpms-uat")?.aliases.includes("uat-alias"));
  assert.equal(merged.find((target) => target.targetId === "disabled").enabled, false);
  assert.throws(() => mergeSlsTargets([], [
    { targetId: "a", environment: "uat", regionId: "r", project: "p", logstore: "l" },
    { targetId: "b", environment: "uat", regionId: "r", project: "p", logstore: "l" },
  ]), /conflict|duplicate/i);
  assert.deepEqual(resolveSlsTargets({ request: { scope: "targets", targetIds: ["fpms-prod"] }, registry: merged }).targets.map((target) => target.targetId), ["fpms-prod"]);
});

test("ships no SLS targets: they come from Settings › 站点与环境's SLS 日志, one per site × environment × logstore, in its order", () => {
  assert.equal(registry.INITIAL_SLS_TARGETS, undefined, "nothing hardcoded");
  const sites = [
    { key: "CP", environments: [
      { env: "QAT", slsLogstores: [{ project: "qat-logs", logstore: "api-qat", region: "ap-southeast-1" }, { project: "gateway-qat-logs", logstore: "edge", region: null, regionError: "No SLS region holds project gateway-qat-logs for this AccessKey" }] },
      { env: "UAT", slsLogstores: [] },
      { env: "PROD", slsLogstores: [{ project: "prod-logs", logstore: "api-prod", region: "ap-southeast-1" }] },
    ] },
    { key: "NP", environments: [{ env: "QAT", slsLogstores: [{ project: "qat-logs", logstore: "api-qat", region: "ap-southeast-1" }] }] },
    { key: "ZP", environments: [{ env: "QAT" }] },
  ];
  const targets = slsTargetsFromSites(sites);
  assert.deepEqual(targets.map((t) => t.targetId), ["cp-qat-qat-logs-api-qat", "cp-qat-gateway-qat-logs-edge", "cp-prod-prod-logs-api-prod", "np-qat-qat-logs-api-qat"]);
  assert.deepEqual(targets[0], { targetId: "cp-qat-qat-logs-api-qat", environment: "qat", site: "CP", env: "QAT", aliases: ["cp-qat-qat-logs-api-qat", "CP QAT", "CP-QAT"], regionId: "ap-southeast-1", project: "qat-logs", logstore: "api-qat", services: [], enabled: true, source: "config" });
  // One whose region Penguin could not find is listed, but off, with Penguin's plain reason (never a guessed region).
  assert.equal(targets[1].enabled, false);
  assert.equal(targets[1].regionId, "");
  assert.equal(targets[1].disabledReason, "No SLS region holds project gateway-qat-logs for this AccessKey");
  assert.equal(targets[0].disabledReason, undefined);
  assert.match(slsTargetsFromSites([{ key: "CP", environments: [{ env: "QAT", slsLogstores: [{ project: "p-logs", logstore: "l", region: null }] }] }])[0].disabledReason, /region of project p-logs/);
  assert.equal(targets[2].environment, "prod");
  // The same logstore in two places is two targets (each with its own place), never a duplicate identity error.
  assert.deepEqual(resolveSlsTargets({ request: { scope: "targets", targetIds: ["NP QAT"] }, registry: targets }).targets.map((t) => t.targetId), ["np-qat-qat-logs-api-qat"]);
  // A place named: all of its logstores (enabled ones), as the owner ordered them.
  assert.deepEqual(resolveSlsTargets({ request: { scope: "targets", targetIds: ["CP-QAT"] }, registry: targets }).targets.map((t) => t.targetId), ["cp-qat-qat-logs-api-qat"]);
  assert.equal(resolveSlsTargets({ request: { scope: "targets", targetIds: ["CP-QAT", "nope"] }, registry: targets }).status, "not_found");
  assert.deepEqual(slsTargetsFromSites([]), []);
  assert.deepEqual(slsTargetsFromSites(null), []);
});

test("the same logstore name under two projects of one place is two targets, both resolved", () => {
  const sites = [{ key: "CP", environments: [{ env: "QAT", slsLogstores: [
    { project: "proj-a", logstore: "app-log", region: "ap-southeast-1" },
    { project: "proj-b", logstore: "app-log", region: "ap-southeast-1" },
  ] }] }];
  const targets = slsTargetsFromSites(sites);
  assert.deepEqual(targets.map((t) => t.targetId), ["cp-qat-proj-a-app-log", "cp-qat-proj-b-app-log"]);
  assert.deepEqual(resolveSlsTargets({ request: { scope: "targets", targetIds: ["CP QAT"] }, registry: targets }).targets.map((t) => t.project), ["proj-a", "proj-b"]);
});
