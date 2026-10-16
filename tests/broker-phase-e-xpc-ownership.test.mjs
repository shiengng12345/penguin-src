import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isVerifiedXpcProcessExit,
  parseLaunchctlPidDomain,
  parseLaunchctlXpcInstance,
  readBoundXpcCommand,
} from "../scripts/broker-phase-e-xpc-ownership.mjs";

// Reduced synthetic material follows the observed diagnostic grammar. These
// tests do not claim a live process, runner origin, or product performance pass.
const uid = process.getuid?.() ?? 1000;
const bundlePath = "/owned/OwnedA.app";
const rootIdentity = { status: "pass", api: "proc_pidinfo:PROC_PIDTBSDINFO", pid: 101,
  uid, startSeconds: 1791643321, startMicroseconds: 690830,
  executablePath: `${bundlePath}/Contents/MacOS/owned-webview` };
const label = "com.apple.WebKit.WebContent.242DA175-A9E9-4CD6-84B3-083715468ABA";
const original = "com.apple.WebKit.WebContent";
const program = `/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/${original}.xpc/Contents/MacOS/${original}`;
const canonical = `/System/Volumes/Preboot/Cryptexes/OS${program}`;
const domain = `pid/101 = {
\ttype = pid
\thandle = 101
\toriginator = ${bundlePath}
\tcreator = owned-webview[101]
\tcreator euid = ${uid}
\tuniqueid = 12972177
\tservice count = 2
\tactive service count = 1
\tservices = {
\t\t   201      - \t${label}
\t\t     0      - \t${original}
\t}
\tendpoints = {
\t\t999  A A com.apple.WebKit.GPU.UNRELATED
\t}
}
`;
const service = `pid/101/${label} = {
\toriginal = ${original}
\ttype = XPCService
\tstate = running
\tprogram = ${program}
\tdomain = pid/101 [owned-webview]
\tpid = 201
\tproperties = xpc bundle | is copy | one-shot
}
`;
const publicIdentity = { ...rootIdentity, pid: 201, startMicroseconds: 800000, executablePath: canonical };
const resolveExecutable = (path) => path === program || path === canonical ? canonical : path;
const options = () => ({ rootIdentity: structuredClone(rootIdentity), bundlePath });
const instanceOptions = () => ({ rootIdentity: structuredClone(rootIdentity), instance: { pid: 201, label },
  publicIdentity: structuredClone(publicIdentity), resolveExecutable });

test("pid-domain parsing uses private service rows and binds creator, originator and UID", () => {
  const result = parseLaunchctlPidDomain(domain, options());
  assert.deepEqual(result.instances, [{ pid: 201, label }]);
  assert.equal(result.domainUniqueId, 12972177);
  assert.equal(result.rootIdentity.startMicroseconds, 690830);
  assert.equal(result.originator, bundlePath);
});

test("domain visibility, endpoint names and zero-PID registrations cannot establish ownership", () => {
  const empty = domain.replace(`\t\t   201      - \t${label}\n`, "")
    .replace("service count = 2", "service count = 1")
    .replace("active service count = 1", "active service count = 0");
  assert.throws(() => parseLaunchctlPidDomain(empty, options()), /active.*WebContent|instance/i);
  assert.throws(() => parseLaunchctlPidDomain(domain.replace("\tservices = {", "\tvisible endpoints = {"), options()), /services/i);
});

test("root binding rejects wrong domain, creator, UID, path, duplicate fields and invalid identity", () => {
  const variants = [
    domain.replace("pid/101 =", "pid/102 ="),
    domain.replace("handle = 101", "handle = 102"),
    domain.replace("owned-webview[101]", "owned-webview[102]"),
    domain.replace(`creator euid = ${uid}`, `creator euid = ${uid + 1}`),
    domain.replace(bundlePath, "/owned/OwnedB.app"),
    domain.replace("\tuniqueid = 12972177", "\tuniqueid = 12972177\n\tuniqueid = 12972177"),
    domain.replace("\ttype = pid", "\ttype = gui"),
  ];
  for (const material of variants) assert.throws(() => parseLaunchctlPidDomain(material, options()));
  for (const field of ["uid", "startSeconds", "startMicroseconds", "executablePath"]) {
    const input = options(); delete input.rootIdentity[field];
    assert.throws(() => parseLaunchctlPidDomain(domain, input), /identity/i);
  }
});

test("unknown active jobs and reused service PIDs remain blocked", () => {
  assert.throws(() => parseLaunchctlPidDomain(domain.replace(label, "com.apple.WebKit.WebContent.Development.UNKNOWN"), options()), /unclassified|unsupported/i);
  assert.throws(() => parseLaunchctlPidDomain(domain.replace("\tservices = {", `\tservices = {\n\t\t 202 - com.apple.UnknownHelper.INSTANCE`), options()), /unclassified|unsupported/i);
  assert.throws(() => parseLaunchctlPidDomain(domain.replace("\tservices = {", `\tservices = {\n\t\t 201 - ${label}`), options()), /duplicate/i);
});

test("truncated or count-inconsistent private job inventories fail closed", () => {
  for (const material of [
    domain.replace("service count = 2", "service count = 3"),
    domain.replace("active service count = 1", "active service count = 2"),
    domain.replace("\tservice count = 2\n", ""),
    domain.replace("\tactive service count = 1\n", ""),
  ]) assert.throws(() => parseLaunchctlPidDomain(material, options()), /count|inventory|field/i);
});

test("instance binding verifies job domain, private instance, PID, UID, identity and canonical system executable", () => {
  const result = parseLaunchctlXpcInstance(service, instanceOptions());
  assert.equal(result.pid, 201);
  assert.equal(result.rootPid, 101);
  assert.equal(result.canonicalExecutable, canonical);
  assert.equal(result.identity.startMicroseconds, 800000);
});

test("instance binding rejects inherited/shared jobs, wrong PID, program, UID, or incomplete identity", () => {
  for (const material of [
    service.replace("domain = pid/101", "domain = gui/502"),
    service.replace("pid = 201", "pid = 202"),
    service.replace("state = running", "state = not running"),
    service.replace("type = XPCService", "type = daemon"),
    service.replace("original = com.apple.WebKit.WebContent", "original = com.apple.WebKit.GPU"),
    service.replace(program, "/arbitrary/WebContent"),
    service.replace(" | is copy", ""),
    service.replace("\tpid = 201", "\tpid = 201\n\tpid = 201"),
  ]) assert.throws(() => parseLaunchctlXpcInstance(material, instanceOptions()));
  for (const change of [{ pid: 202 }, { uid: uid + 1 }, { startMicroseconds: 1000000 },
    { executablePath: `${canonical}.unrelated` }, { status: "unavailable" }]) {
    const input = instanceOptions(); Object.assign(input.publicIdentity, change);
    assert.throws(() => parseLaunchctlXpcInstance(service, input), /identity|executable/i);
  }
});

test("the observed domain-local Safari helper requires its own exact bundle and executable identity", () => {
  const helper = "com.apple.SafariPlatformSupport.Helper";
  const helperBundle = `/System/Library/PrivateFrameworks/SafariPlatformSupport.framework/Versions/A/XPCServices/${helper}.xpc`;
  const helperProgram = `${helperBundle}/Contents/MacOS/${helper}`;
  const helperCanonical = `/System/Volumes/Preboot/Cryptexes/OS${helperProgram}`;
  const inventory = domain.replace("service count = 2", "service count = 3")
    .replace("active service count = 1", "active service count = 2")
    .replace("\tservices = {", `\tservices = {\n\t\t 202 - ${helper}`);
  assert.deepEqual(parseLaunchctlPidDomain(inventory, options()).instances,
    [{ pid: 202, label: helper }, { pid: 201, label }]);
  const detail = `pid/101/${helper} = {
\tpath = ${helperBundle}
\ttype = XPCService
\tstate = running
\tbundle id = ${helper}
\tprogram = ${helperProgram}
\tdomain = pid/101 [owned-webview]
\tpid = 202
\tproperties = xpc bundle | system service
}
`;
  const input = { rootIdentity, instance: { pid: 202, label: helper },
    publicIdentity: { ...publicIdentity, pid: 202, executablePath: helperCanonical },
    resolveExecutable: path => path === helperProgram ? helperCanonical : path };
  assert.equal(parseLaunchctlXpcInstance(detail, input).canonicalExecutable, helperCanonical);
  for (const material of [detail.replace("domain = pid/101", "domain = pid/102"),
    detail.replace(`bundle id = ${helper}`, "bundle id = unrelated"),
    detail.replace(`path = ${helperBundle}`, "path = /arbitrary"),
    detail.replace(`program = ${helperProgram}`, "program = /arbitrary"),
    detail.replace("pid = 202", "pid = 203"),
    detail.replace("properties = xpc bundle", "properties = inherited")]) {
    assert.throws(() => parseLaunchctlXpcInstance(material, input));
  }
});

test("PID absence requires the exact public probe ESRCH result, not permission failure or timeout", () => {
  const raw = { exitCode: 3, stdout: JSON.stringify({ status: "unavailable", pid: 201, errno: 3, bytes: 0 }) };
  assert.equal(isVerifiedXpcProcessExit(raw, 201), true);
  for (const value of [
    { ...raw, exitCode: 1 }, { ...raw, exitCode: null, timedOut: true },
    { ...raw, stdout: JSON.stringify({ status: "unavailable", pid: 201, errno: 13, bytes: 0 }) },
    { ...raw, stdout: JSON.stringify({ status: "unavailable", pid: 202, errno: 3, bytes: 0 }) },
    { ...raw, stdout: "{}" }, { ...raw, stdout: "not JSON" },
  ]) assert.equal(isVerifiedXpcProcessExit(value, 201), false);
});

test("bound command reads actual bytes and rejects edited content, wrong command and false size", (t) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-xpc-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "domain.json");
  const command = ["/bin/launchctl", "print", "pid/101"];
  const body = { command, exitCode: 0, stdout: domain, stderr: "" };
  writeFileSync(path, JSON.stringify(body));
  const bytes = readFileSync(path);
  const ref = { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  assert.deepEqual(readBoundXpcCommand(ref, { artifactRoot: root, expectedCommand: command }), body);
  assert.throws(() => readBoundXpcCommand({ ...ref, bytes: ref.bytes + 1 }, { artifactRoot: root, expectedCommand: command }), /bytes|size/i);
  assert.throws(() => readBoundXpcCommand(ref, { artifactRoot: root, expectedCommand: ["/bin/launchctl", "print", "pid/102"] }), /command/i);
  writeFileSync(path, JSON.stringify({ ...body, stdout: domain.replace("101", "102") }));
  assert.throws(() => readBoundXpcCommand(ref, { artifactRoot: root, expectedCommand: command }), /hash|sha256/i);
});

test("artifact validation refuses outside-root paths and symlinks before content access", (t) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-xpc-test-"));
  const outside = mkdtempSync(join(tmpdir(), "penguin-phase-e-xpc-test-outside-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const path = join(outside, "marker.json"); writeFileSync(path, "{}");
  const bytes = readFileSync(path);
  const ref = { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  assert.throws(() => readBoundXpcCommand(ref, { artifactRoot: root, expectedCommand: [] }), /root|outside/i);
  const alias = join(root, "alias.json"); symlinkSync(path, alias);
  assert.throws(() => readBoundXpcCommand({ ...ref, path: alias }, { artifactRoot: root, expectedCommand: [] }), /symlink|root|outside/i);
});

test("artifact validation requires a private owned directory and refuses a symlinked root", (t) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-xpc-test-"));
  const aliasParent = mkdtempSync(join(tmpdir(), "penguin-phase-e-xpc-alias-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aliasParent, { recursive: true, force: true }); });
  const path = join(root, "command.json");
  writeFileSync(path, JSON.stringify({ command: ["/bin/launchctl"], exitCode: 0, stdout: "", stderr: "" }));
  const bytes = readFileSync(path);
  const ref = { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  chmodSync(root, 0o755);
  assert.throws(() => readBoundXpcCommand(ref, { artifactRoot: root, expectedCommand: ["/bin/launchctl"] }), /private|mode|owned/i);
  chmodSync(root, 0o700);
  const alias = join(aliasParent, "root"); symlinkSync(root, alias);
  assert.throws(() => readBoundXpcCommand({ ...ref, path: join(alias, "command.json") },
    { artifactRoot: alias, expectedCommand: ["/bin/launchctl"] }), /symlink|owned/i);
});

test("domain counters use the observed decimal grammar rather than arbitrary JavaScript number spellings", () => {
  for (const replacement of ["0xC5F001", "1.2972177e7", "+12972177", "12972177.0"]) {
    assert.throws(() => parseLaunchctlPidDomain(domain.replace("uniqueid = 12972177", `uniqueid = ${replacement}`), options()), /identity|decimal|format/i);
  }
});

test('inactive known WebKit registrations are explicitly retained while unknown zero-PID labels fail closed',()=>{
  const inventory=parseLaunchctlPidDomain(domain,options());
  assert.deepEqual(inventory.inactiveRegistrations,[{pid:0,label:original}]);
  const unknown=domain.replace(`0      - \t${original}`, '0      - \tcom.apple.UnknownService');
  assert.throws(()=>parseLaunchctlPidDomain(unknown,options()),/unclassified|registration/);
});
