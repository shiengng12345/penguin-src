import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkedStartupFile, captureSourceModelManifest, verifyManagedRuntime } from './broker-phase-e-full-startup.mjs';

// launchctl print is version-specific diagnostic material, not a stable API.
// Unknown output fails closed. These helpers do not alone produce a native
// ownership PASS: the runner must bind real commands, controls and lifecycle.
const MAX_RAW_BYTES = 2 * 1024 * 1024;
const INSTANCE = /^(com\.apple\.WebKit\.(?:GPU|Networking|WebContent))\.[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/u;
const SAFARI_HELPER = "com.apple.SafariPlatformSupport.Helper";
const INACTIVE_WEBKIT = new Set(['com.apple.WebKit.GPU', 'com.apple.WebKit.Networking', 'com.apple.WebKit.WebContent']);
const SAFARI_HELPER_BUNDLE = `/System/Library/PrivateFrameworks/SafariPlatformSupport.framework/Versions/A/XPCServices/${SAFARI_HELPER}.xpc`;
const THEME_WIDGET_HELPER = "com.apple.appkit.xpc.ThemeWidgetControlViewService";
const THEME_WIDGET_BUNDLE = "/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/ThemeWidgetControlViewService.xpc";
const DOMAIN_LOCAL_HELPERS = new Map([
  [SAFARI_HELPER, { bundle: SAFARI_HELPER_BUNDLE,
    program: `${SAFARI_HELPER_BUNDLE}/Contents/MacOS/${SAFARI_HELPER}`,
    classification: "domain-local-safari-helper", name: "Safari helper" }],
  [THEME_WIDGET_HELPER, { bundle: THEME_WIDGET_BUNDLE,
    program: `${THEME_WIDGET_BUNDLE}/Contents/MacOS/ThemeWidgetControlViewService`,
    classification: "domain-local-appkit-theme-widget-helper", name: "AppKit theme widget helper" }],
]);

function requireCondition(condition, message) {
  if (!condition) throw new TypeError(message);
}

function requireText(text) {
  requireCondition(typeof text === "string" && Buffer.byteLength(text) <= MAX_RAW_BYTES && text.endsWith("}\n"),
    "unsupported or oversized launchctl diagnostic format");
}

function field(text, name) {
  const prefix = `\t${name} = `;
  const values = text.split("\n").filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  requireCondition(values.length === 1, `expected one top-level ${name} field; missing or duplicate diagnostic fields`);
  return values[0];
}

function decimalField(text, name) {
  const raw = field(text, name);
  requireCondition(/^(?:0|[1-9]\d*)$/u.test(raw), `${name} must use the observed decimal diagnostic format`);
  const value = Number(raw);
  requireCondition(Number.isSafeInteger(value), `${name} is outside the supported identity range`);
  return value;
}

function validateIdentity(identity) {
  requireCondition(identity?.status === "pass" && identity.api === "proc_pidinfo:PROC_PIDTBSDINFO" &&
    Number.isSafeInteger(identity.pid) && identity.pid > 0 && Number.isSafeInteger(identity.uid) && identity.uid >= 0 &&
    Number.isSafeInteger(identity.startSeconds) && identity.startSeconds > 0 &&
    Number.isSafeInteger(identity.startMicroseconds) && identity.startMicroseconds >= 0 && identity.startMicroseconds < 1_000_000 &&
    typeof identity.executablePath === "string" && isAbsolute(identity.executablePath),
  "complete public PID/UID/start/executable identity is required");
}

function rootContext(rootIdentity, bundlePath) {
  validateIdentity(rootIdentity);
  requireCondition(typeof bundlePath === "string" && isAbsolute(bundlePath) && bundlePath.endsWith(".app") &&
    !bundlePath.split(sep).includes("..") && rootIdentity.executablePath === join(bundlePath, "Contents", "MacOS", basename(rootIdentity.executablePath)),
  "root identity must bind the expected owned app executable");
  return `${basename(rootIdentity.executablePath)}[${rootIdentity.pid}]`;
}

export function verifyOwnedAppRootIdentity(identity, bundlePath) {
  rootContext(identity, bundlePath);
  requireCondition(identity.uid === process.getuid?.(), "owned app root must belong to the current user");
  return { ...identity };
}

export function parseLaunchctlPidDomainInventory(text, { rootIdentity, bundlePath }) {
  requireText(text);
  const creator = rootContext(rootIdentity, bundlePath);
  requireCondition(text.startsWith(`pid/${rootIdentity.pid} = {\n`) && field(text, "type") === "pid" &&
    field(text, "handle") === String(rootIdentity.pid), "PID domain does not bind the owned root identity");
  requireCondition(field(text, "creator") === creator && field(text, "creator euid") === String(rootIdentity.uid) &&
    field(text, "originator") === bundlePath, "creator, originator and UID do not bind the owned root identity");
  const domainUniqueId = decimalField(text, "uniqueid");
  requireCondition(Number.isSafeInteger(domainUniqueId) && domainUniqueId > 0, "invalid domain unique identity");
  const sections = [...text.matchAll(/^\tservices = \{\n(.*?)^\t\}/gmsu)];
  requireCondition(sections.length === 1, "one private services section is required; visibility is insufficient");
  const rows = sections[0][1].split("\n").filter((line) => line.trim());
  const instances = [];
  const inactiveRegistrations = [];
  const labels = new Set();
  const pids = new Set();
  for (const line of rows) {
    const row = /^\t\t\s*(\d+)\s+\S+\s+(\S+)\s*$/u.exec(line);
    requireCondition(row, "unsupported private services row format");
    const pid = Number(row[1]);
    const label = row[2];
    requireCondition(Number.isSafeInteger(pid) && !labels.has(label), "duplicate or malformed service instance identity");
    labels.add(label);
    if (pid === 0) {
      requireCondition(INACTIVE_WEBKIT.has(label) || INSTANCE.test(label) || DOMAIN_LOCAL_HELPERS.has(label),
        'unclassified inactive service registration remains blocked');
      inactiveRegistrations.push({pid, label});
      continue;
    }
    requireCondition(INSTANCE.test(label) || DOMAIN_LOCAL_HELPERS.has(label), "unclassified active service instance remains blocked");
    requireCondition(!pids.has(pid) && pid !== rootIdentity.pid, "duplicate or reused service PID remains blocked");
    pids.add(pid);
    instances.push({ pid, label });
  }
  const serviceCount = decimalField(text, "service count");
  const activeServiceCount = decimalField(text, "active service count");
  requireCondition(Number.isSafeInteger(serviceCount) && serviceCount === rows.length &&
    Number.isSafeInteger(activeServiceCount) && activeServiceCount === instances.length,
  "private service inventory count mismatch or truncated diagnostic output");
  inactiveRegistrations.sort((left, right) => left.label.localeCompare(right.label));
  return { rootIdentity: { ...rootIdentity }, originator: bundlePath, creator, domainUniqueId, instances, inactiveRegistrations };
}

export function parseLaunchctlPidDomain(text, options) {
  const inventory = parseLaunchctlPidDomainInventory(text, options);
  requireCondition(inventory.instances.some(item => item.label.startsWith('com.apple.WebKit.WebContent.')),
    'active WebContent instance is required');
  return inventory;
}

export function parseLaunchctlXpcInstance(text, {
  rootIdentity, instance, publicIdentity, resolveExecutable = realpathSync,
}) {
  requireText(text);
  validateIdentity(rootIdentity);
  validateIdentity(publicIdentity);
  const matched = INSTANCE.exec(instance?.label ?? "");
  const localHelper = DOMAIN_LOCAL_HELPERS.get(instance?.label);
  requireCondition((matched || localHelper) && Number.isSafeInteger(instance.pid) && instance.pid > 0, "classified private instance identity is required");
  const original = localHelper ? instance.label : matched[1];
  const creator = `${basename(rootIdentity.executablePath)}[${rootIdentity.pid}]`;
  requireCondition(text.startsWith(`pid/${rootIdentity.pid}/${instance.label} = {\n`) &&
    field(text, "domain") === `pid/${rootIdentity.pid} [${basename(rootIdentity.executablePath)}]`,
  `instance domain does not bind the owned creator ${creator}`);
  requireCondition(field(text, "type") === "XPCService" && field(text, "state") === "running" &&
    field(text, "pid") === String(instance.pid), "instance service PID/type/state mismatch");
  const properties = field(text, "properties").split("|").map((item) => item.trim());
  requireCondition(properties.includes("xpc bundle"), "an exact domain-local XPC job is required; inherited visibility is insufficient");
  if (localHelper) {
    // These observed static labels resolve to distinct public identities in
    // the two owned PID domains. Exact system paths remain mandatory, as do
    // parallel controls and complete lifecycle proof in the full validator.
    requireCondition(field(text, "bundle id") === instance.label && field(text, "path") === localHelper.bundle,
      `${localHelper.name} bundle identity mismatch`);
  } else {
    requireCondition(properties.includes("is copy") && field(text, "original") === original,
      "a private copied WebKit job with the exact original identity is required");
  }
  const program = localHelper
    ? localHelper.program
    : `/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/${original}.xpc/Contents/MacOS/${original}`;
  requireCondition(field(text, "program") === program, "unexpected system executable program");
  requireCondition(publicIdentity.pid === instance.pid && publicIdentity.uid === rootIdentity.uid,
    "public instance PID/UID identity does not match the owned root");
  requireCondition(publicIdentity.executablePath.startsWith("/System/"), "unexpected public system executable identity");
  const canonicalExecutable = resolveExecutable(program);
  requireCondition(resolveExecutable(publicIdentity.executablePath) === canonicalExecutable,
    "public executable identity does not resolve to the exact expected system executable");
  return { rootPid: rootIdentity.pid, pid: instance.pid, label: instance.label, canonicalExecutable,
    classification: localHelper ? localHelper.classification : "private-webkit-instance", identity: { ...publicIdentity } };
}

function inside(root, path) {
  const value = relative(root, path);
  return value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

export function readBoundOwnedBytes(reference, { artifactRoot, maximumBytes = MAX_RAW_BYTES }) {
  requireCondition(Number.isSafeInteger(maximumBytes) && maximumBytes > 0 && maximumBytes <= 64 * 1024 * 1024,
    "bounded owned artifact read limit required");
  requireCondition(reference && typeof reference.path === "string" && Number.isSafeInteger(reference.bytes) &&
    reference.bytes > 0 && reference.bytes <= maximumBytes && /^[0-9a-f]{64}$/u.test(reference.sha256 ?? ""), "bounded bytes/SHA256 artifact reference required");
  requireCondition(typeof artifactRoot === "string" && isAbsolute(artifactRoot) &&
    !artifactRoot.split(sep).includes(".."), "an absolute owned artifact root is required");
  const rootStat = lstatSync(artifactRoot);
  const uid = process.getuid?.();
  requireCondition(!rootStat.isSymbolicLink() && rootStat.isDirectory() &&
    Number.isInteger(uid) && rootStat.uid === uid && (rootStat.mode & 0o777) === 0o700,
  "artifact root must be a private mode-700 owned directory without a symlink");
  const root = realpathSync(artifactRoot);
  const path = resolve(reference.path);
  requireCondition(inside(resolve(artifactRoot), path), "artifact path is outside the declared owned root");
  const stat = lstatSync(path);
  requireCondition(!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1 && stat.uid === uid,
    "artifact must be an owned regular single-link file without a symlink");
  let parent = resolve(artifactRoot);
  for (const component of relative(parent, path).split(sep).slice(0, -1)) {
    parent = join(parent, component);
    const directory = lstatSync(parent);
    requireCondition(!directory.isSymbolicLink() && directory.isDirectory() && directory.uid === uid,
      "artifact parent must be an owned directory without a symlink");
  }
  requireCondition(inside(root, realpathSync(path)), "artifact resolves outside the owned root");
  requireCondition(stat.size === reference.bytes, "artifact byte size mismatch");
  const data = readFileSync(path);
  const after = lstatSync(path);
  requireCondition(!after.isSymbolicLink() && after.isFile() && after.nlink === 1 && after.uid === uid &&
    stat.ino === after.ino && stat.dev === after.dev && stat.mtimeMs === after.mtimeMs &&
    stat.ctimeMs === after.ctimeMs && after.size === reference.bytes && data.length === reference.bytes,
    "artifact changed while reading its bound bytes");
  requireCondition(createHash("sha256").update(data).digest("hex") === reference.sha256, "artifact SHA256 hash mismatch");
  return data;
}

export function readBoundOwnedJson(reference, options) {
  return JSON.parse(readBoundOwnedBytes(reference, options).toString("utf8"));
}

export function readBoundXpcCommand(reference, { artifactRoot, expectedCommand }) {
  const raw = readBoundOwnedJson(reference, { artifactRoot });
  requireCondition(Array.isArray(expectedCommand) && Array.isArray(raw.command) && raw.command.length === expectedCommand.length &&
    raw.command.every((item, index) => typeof item === "string" && item === expectedCommand[index]), "raw command does not match the expected owned observation command");
  requireCondition(typeof raw.stdout === "string" && typeof raw.stderr === "string" &&
    (raw.exitCode === null || Number.isInteger(raw.exitCode)), "raw command output/exit evidence is malformed");
  return raw;
}

export function isVerifiedXpcProcessExit(raw, expectedPid) {
  if (raw?.exitCode !== 3 || raw.timedOut || !Number.isSafeInteger(expectedPid) || expectedPid <= 0) return false;
  try {
    const body = JSON.parse(raw.stdout);
    return body.status === "unavailable" && body.pid === expectedPid && body.errno === 3 && body.bytes === 0;
  } catch {
    return false;
  }
}

const verifiedSnapshots = new WeakSet();
const verifiedCleanupOwnership = new WeakSet();
export function isVerifiedCleanupOwnership(proof){return !!proof&&verifiedCleanupOwnership.has(proof);}

export function samePublicProcessIdentity(left, right) {
  return ["pid", "uid", "startSeconds", "startMicroseconds", "executablePath"]
    .every(key => left?.[key] === right?.[key]);
}

function parseProcessParents(text) {
  requireCondition(typeof text === "string" && Buffer.byteLength(text) <= MAX_RAW_BYTES, "bounded process inventory required");
  const rows = new Map();
  for (const line of text.split("\n").filter(value => value.trim())) {
    const match = /^\s*([1-9]\d*)\s+(0|[1-9]\d*)\s*$/u.exec(line);
    requireCondition(match, "unsupported process inventory row");
    const pid = Number(match[1]); const ppid = Number(match[2]);
    requireCondition(Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && !rows.has(pid),
      "duplicate or malformed process inventory identity");
    rows.set(pid, ppid);
  }
  return rows;
}

function ownedInventory(rows, seeds) {
  requireCondition(seeds.every(pid => rows.has(pid)), "owned root or XPC is absent from the process inventory");
  const owned = new Set(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, ppid] of rows) if (owned.has(ppid) && !owned.has(pid)) { owned.add(pid); changed = true; }
  }
  return [...owned].sort((a, b) => a - b);
}

export function parseOwnedMacProcessInventory(text, { rootPid, xpcPids }) {
  requireCondition(Number.isSafeInteger(rootPid) && rootPid > 0 && Array.isArray(xpcPids) &&
    xpcPids.every(pid => Number.isSafeInteger(pid) && pid > 0), "explicit owned root and XPC identities required");
  return ownedInventory(parseProcessParents(text), [rootPid, ...xpcPids]);
}

function unsignedCounter(raw, label) {
  requireCondition(typeof raw === "string" && /^(?:0|[1-9]\d*)$/u.test(raw) && raw.length <= 20,
    `${label} must be a bounded decimal public counter`);
  const result = BigInt(raw);
  requireCondition(result <= 0xffffffffffffffffn, `${label} exceeds the public uint64 counter range`);
  return result;
}

function sameInventory(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validatePublicOwnedInventory(inventory, seeds, phase) {
  requireCondition(inventory?.api === "proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO" &&
    Array.isArray(inventory.seeds) && sameInventory(inventory.seeds, seeds), "exact public descendant inventory seeds/API required");
  const rows = inventory[phase];
  requireCondition(Array.isArray(rows) && rows.length > 0 && rows.length <= 64, "bounded complete public descendant inventory required");
  const parents = new Map();
  for (const row of rows) {
    requireCondition(Number.isSafeInteger(row?.pid) && row.pid > 0 && row.pid <= 0x7fffffff &&
      Number.isSafeInteger(row.parentPid) && row.parentPid >= 0 && row.parentPid <= 0x7fffffff &&
      Number.isSafeInteger(row.uid) && row.uid === process.getuid?.() &&
      Number.isSafeInteger(row.startSeconds) && row.startSeconds > 0 &&
      Number.isSafeInteger(row.startMicroseconds) && row.startMicroseconds >= 0 && row.startMicroseconds < 1_000_000 &&
      !parents.has(row.pid), "public descendant inventory has a malformed or duplicate identity");
    parents.set(row.pid, row.parentPid);
  }
  const pids = ownedInventory(parents, seeds);
  requireCondition(sameInventory(rows.map(row => row.pid), pids), "public descendant inventory is incomplete, unordered or disconnected");
  return { parents, rows, pids };
}

// Recomputes one temporally bracketed observation. It proves consistency of
// these actual command contents, not cryptographic runner-origin attestation.
// Parallel owned controls and complete lifecycle are separate required gates.
export function verifyOwnedXpcSnapshot(snapshot, options = {}) {
  return verifyOwnedXpcSnapshotContent(snapshot, options, true);
}

// A complete diagnostic inventory is not phase admission or ownership PASS.
// Only the native consumer can admit it against an independently proved ready.
export function verifyOwnedXpcInventorySnapshot(snapshot, options = {}) {
  requireCondition(snapshot?.schemaVersion === 'phase-e-owned-xpc-snapshot-v2',
    'inventory admission requires the complete public descendant batch schema');
  return verifyOwnedXpcSnapshotContent(snapshot, options, false);
}

function freezeInventory(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeInventory(child);
    Object.freeze(value);
  }
  return value;
}

function observationNanoseconds(value) {
  requireCondition(typeof value === 'string' && /^[1-9][0-9]{0,29}$/u.test(value),
    'canonical positive actual observation monotonic nanoseconds required');
  return BigInt(value);
}

function verifyOwnedXpcSnapshotContent(snapshot, {
  artifactRoot, probePath, resolveExecutable = realpathSync, previous, maximumSpanMs = 3_000, expectedRunBinding, deadlineAtMonotonicNs, diagnostics,
} = {}, requireWebContent) {
  const batched = snapshot?.schemaVersion === "phase-e-owned-xpc-snapshot-v2";
  requireCondition(batched || snapshot?.schemaVersion === "phase-e-owned-xpc-snapshot-v1", "owned XPC snapshot schema required");
  requireCondition(typeof probePath === "string" && isAbsolute(probePath), "exact public probe executable required");
  requireCondition(Number.isFinite(maximumSpanMs) && maximumSpanMs > 0, "bounded observation span required");
  validateIdentity(snapshot.rootIdentity);
  requireCondition(snapshot.rootIdentity.uid === process.getuid?.(), "root public identity must belong to the current user");
  const snapshotNonce = snapshot.reportNonce;
  const nativeRunBinding = expectedRunBinding === undefined
    ? (snapshotNonce === undefined ? undefined : {reportNonce: snapshotNonce, rootPid: snapshot.rootIdentity.pid})
    : structuredClone(expectedRunBinding);
  if (nativeRunBinding !== undefined) requireCondition(nativeRunBinding && !Array.isArray(nativeRunBinding) &&
    Object.keys(nativeRunBinding).sort().join(',') === 'reportNonce,rootPid' &&
    typeof nativeRunBinding.reportNonce === 'string' && /^[A-Za-z0-9-]{1,128}$/u.test(nativeRunBinding.reportNonce) &&
    Number.isSafeInteger(nativeRunBinding.rootPid) && nativeRunBinding.rootPid > 0 && nativeRunBinding.rootPid <= 0x7fffffff &&
    snapshotNonce === nativeRunBinding.reportNonce && snapshot.rootIdentity.pid === nativeRunBinding.rootPid,
    'native snapshot nonce/root differs from its exact expected run binding');
  const commands = [];
  let completedBoundaryMs = 0;
  let completedBoundaryNs = 0n;
  const observe = (reference, command, notBeforeMs = completedBoundaryMs, notBeforeNs = completedBoundaryNs) => {
    const raw = readBoundXpcCommand(reference, { artifactRoot, expectedCommand: command });
    requireCondition(nativeRunBinding !== undefined || raw.nativeRunBinding === undefined,
      'native raw command binding cannot be orphaned by omitting the snapshot nonce');
    if (nativeRunBinding !== undefined) requireCondition(raw.nativeRunBinding?.reportNonce === nativeRunBinding.reportNonce &&
      raw.nativeRunBinding.rootPid === nativeRunBinding.rootPid &&
      Object.keys(raw.nativeRunBinding).sort().join(',') === 'reportNonce,rootPid',
      'native snapshot raw command nonce/root binding differs from its run');
    requireCondition(raw.executionCommand?.length === command.length + 2 &&
      raw.executionCommand.every((item, index) => item === ["rtk", "proxy", ...command][index]),
    "raw execution command must bind the exact RTK observation");
    requireCondition(raw.exitCode === 0 && raw.timedOut === false && raw.outputTruncated !== true,
      "owned observation command failed, timed out or truncated its output");
    requireCondition(Number.isSafeInteger(raw.observerProcessGroup) && raw.observerProcessGroup > 0 &&
      raw.observerCleanup?.status === "pass" && raw.observerCleanup.api === "kill:signal-zero-owned-process-group" &&
      raw.observerCleanup.pgid === raw.observerProcessGroup && raw.observerCleanup.errno === 3,
    "owned observer process group cleanup was not proven");
    requireCondition(Number.isFinite(raw.startedAtMs) && Number.isFinite(raw.finishedAtMs) &&
      raw.startedAtMs >= 0 && raw.finishedAtMs >= raw.startedAtMs,
    "ordered actual observation timestamps required");
    requireCondition(raw.startedAtMs >= notBeforeMs, "observation command time order is inconsistent");
    if (!requireWebContent) {
      const started = observationNanoseconds(raw.startedAtMonotonicNs), finished = observationNanoseconds(raw.finishedAtMonotonicNs);
      requireCondition(raw.monotonicClock === 'node-process-hrtime-nanoseconds' &&
        started >= notBeforeNs && finished >= started,
        'inventory command actual monotonic clock or observation order is inconsistent');
      const last = raw.observerCleanup.attempts?.at(-1);
      requireCondition(raw.signal === null && raw.observerAborted === false && raw.outputTruncated === false &&
        !raw.spawnError && !raw.observerStopError && last?.result === 'ESRCH' && last.errno === 3 &&
        Number.isFinite(last.atMs) && last.atMs >= raw.startedAtMs && last.atMs <= raw.finishedAtMs,
        'inventory observer interruption or terminal group exit remains unproved');
      completedBoundaryNs = finished > completedBoundaryNs ? finished : completedBoundaryNs;
    }
    completedBoundaryMs = Math.max(completedBoundaryMs, raw.finishedAtMs);
    commands.push(raw);
    return raw;
  };
  const rootPid = snapshot.rootIdentity.pid;
  const rootBefore = JSON.parse(observe(snapshot.rootBefore, [probePath, "--identity", String(rootPid)]).stdout);
  validateIdentity(rootBefore);
  requireCondition(samePublicProcessIdentity(snapshot.rootIdentity, rootBefore), "owned root identity changed before observation");
  const parseDomain = requireWebContent ? parseLaunchctlPidDomain : parseLaunchctlPidDomainInventory;
  const domainBefore = parseDomain(observe(snapshot.domainBefore,
    ["/bin/launchctl", "print", `pid/${rootPid}`]).stdout, { rootIdentity: rootBefore, bundlePath: snapshot.bundlePath });
  const seeds = [rootPid, ...domainBefore.instances.map(item => item.pid).sort((a,b) => a-b)];
  let parentsBefore; let pids;
  if (!batched) {
    parentsBefore = parseProcessParents(observe(snapshot.processTableBefore, ["/bin/ps", "-axo", "pid=,ppid="]).stdout);
    pids = ownedInventory(parentsBefore, seeds);
  }
  requireCondition(Array.isArray(snapshot.instances) && snapshot.instances.length === domainBefore.instances.length,
    "complete XPC service inventory is required");
  const services = new Map();
  const serviceStageStart = completedBoundaryMs;
  const serviceStageStartNs = completedBoundaryNs;
  for (const instance of domainBefore.instances) {
    const refs = snapshot.instances.filter(item => item?.pid === instance.pid && item?.label === instance.label);
    requireCondition(refs.length === 1, "XPC instance inventory is missing, duplicate or inconsistent");
    services.set(instance.pid, observe(refs[0].service, ["/bin/launchctl", "print", `pid/${rootPid}/${instance.label}`],
      batched ? serviceStageStart : completedBoundaryMs, batched ? serviceStageStartNs : completedBoundaryNs).stdout);
  }
  const resourcesRaw = observe(snapshot.resources, [probePath, batched ? "--owned-resources" : "--resources", ...(batched ? seeds : pids).map(String)]);
  const resources = JSON.parse(resourcesRaw.stdout);
  let inventoryBefore;
  if (batched) {
    inventoryBefore = validatePublicOwnedInventory(resources.inventory, seeds, "before");
    parentsBefore = inventoryBefore.parents; pids = inventoryBefore.pids;
  }
  requireCondition(resources?.schemaVersion === "phase-e-public-resources-v1" && resources.status === "pass" &&
    Array.isArray(resources.processes) && resources.processes.length === pids.length,
  "complete public resource observation required");
  const { numerator, denominator } = resources.timebase ?? {};
  requireCondition(Number.isSafeInteger(numerator) && numerator > 0 && numerator <= 0xffffffff &&
    Number.isSafeInteger(denominator) && denominator > 0 && denominator <= 0xffffffff,
  "public Mach timebase is required for resource counters");
  const batchStart = unsignedCounter(resources.startedAtTicks, "resource batch start");
  const batchEnd = unsignedCounter(resources.finishedAtTicks, "resource batch end");
  requireCondition(batchEnd >= batchStart, "resource batch monotonic time order is invalid");
  const observations = [];
  const instances = [];
  let managedRuntime;
  requireCondition(!snapshot.managedRuntimeFailure,'managed runtime inventory remains unproved; raw SDK resources retained');
  if(snapshot.managedRuntimeBefore||snapshot.managedRuntimeAfter){
    managedRuntime=readBoundOwnedJson(snapshot.managedRuntimeBefore,{artifactRoot});
    const after=readBoundOwnedJson(snapshot.managedRuntimeAfter,{artifactRoot});
    requireCondition(JSON.stringify(managedRuntime)===JSON.stringify(after)&&managedRuntime.reportNonce===snapshot.reportNonce,
      'managed generation before/after inventory or run binding changed');
  }
  let rssBytes = 0; let cpuTicks = 0n;
  for (const pid of pids) {
    const matches = resources.processes.filter(item => item?.identityBefore?.pid === pid);
    requireCondition(matches.length === 1, "missing, duplicate or unrelated public resource identity");
    const row = matches[0]; validateIdentity(row.identityBefore); validateIdentity(row.identityAfter);
    if (batched) {
      const before = inventoryBefore.rows.find(item => item.pid === pid);
      requireCondition(["pid", "parentPid", "uid", "startSeconds", "startMicroseconds"]
        .every(key => before[key] === row.identityBefore[key]), "public descendant identity changed before resource observation");
    }
    requireCondition(samePublicProcessIdentity(row.identityBefore, row.identityAfter) && row.identityBefore.uid === rootBefore.uid,
      "public resource identity changed or reused during observation");
    requireCondition(row.identityBefore.parentPid === parentsBefore.get(pid) &&
      row.identityAfter.parentPid === row.identityBefore.parentPid, "public resource parent identity is inconsistent");
    if (pid === rootPid) requireCondition(samePublicProcessIdentity(rootBefore, row.identityBefore), "root resource identity mismatch");
    else if (services.has(pid)) {
      instances.push(parseLaunchctlXpcInstance(services.get(pid), { rootIdentity: rootBefore,
        instance: domainBefore.instances.find(item => item.pid === pid), publicIdentity: row.identityBefore, resolveExecutable }));
    } else {
      const canonicalBundle = resolveExecutable(join(snapshot.bundlePath, "Contents"));
      const bundled=inside(join(snapshot.bundlePath, "Contents"), row.identityBefore.executablePath) &&
        inside(canonicalBundle, resolveExecutable(row.identityBefore.executablePath));
      if(!bundled){
        requireCondition(managedRuntime,'unclassified PPID helper executable identity remains blocked');
        const timing={stage:`managed-helper-${pid}`,monotonicClock:'node-process-hrtime-nanoseconds',startedAtMonotonicNs:String(process.hrtime.bigint()),readyIdleOrRssEvidence:false,status:'blocked'};
        if(diagnostics?.managedRuntimeTimings)diagnostics.managedRuntimeTimings.push(timing);
        try{verifyManagedRuntime(managedRuntime,{fixtureRoot:managedRuntime.fixtureRoot,reportNonce:snapshot.reportNonce,
          sourceNode:checkedStartupFile(join(snapshot.bundlePath,'Contents/Resources/_up_/packages/knowledge-cli/bundle/node'),{deadlineAtMonotonicNs}),
          sourceModelManifest:captureSourceModelManifest(join(snapshot.bundlePath,'Contents/Resources/_up_/packages/knowledge-cli/bundle'),{deadlineAtMonotonicNs}),
          executablePath:row.identityBefore.executablePath,deadlineAtMonotonicNs});timing.status='verified';}
        finally{timing.finishedAtMonotonicNs=String(process.hrtime.bigint());timing.elapsedMonotonicNs=String(BigInt(timing.finishedAtMonotonicNs)-BigInt(timing.startedAtMonotonicNs));}
      }
    }
    requireCondition(row.task?.api === "proc_pidinfo:PROC_PIDTASKINFO", "public task resource API is required");
    const resident = unsignedCounter(row.task.rssBytes, "resource RSS");
    requireCondition(resident <= BigInt(Number.MAX_SAFE_INTEGER), "resource RSS is outside the exact numeric range");
    const ticks = unsignedCounter(row.task.userTicks, "user CPU counter") + unsignedCounter(row.task.systemTicks, "system CPU counter");
    const sampled = unsignedCounter(row.task.sampledAtTicks, "resource sample time");
    requireCondition(sampled >= batchStart && sampled <= batchEnd, "resource sample is outside its monotonic observation interval");
    rssBytes += Number(resident); cpuTicks += ticks;
    observations.push({ identity: row.identityBefore, rssBytes: Number(resident), cpuTicks: String(ticks), sampledAtTicks: String(sampled) });
  }
  requireCondition(Number.isSafeInteger(rssBytes), "aggregate RSS exceeds the exact numeric range");
  let parentsAfter;
  if (batched) {
    const after = validatePublicOwnedInventory(resources.inventory, seeds, "after");
    parentsAfter = after.parents;
    requireCondition(sameInventory(pids, after.pids) && inventoryBefore.rows.every(before => {
      const current = after.rows.find(row => row.pid === before.pid);
      return ["pid", "parentPid", "uid", "startSeconds", "startMicroseconds"].every(key => before[key] === current?.[key]);
    }), "public descendant inventory identity changed during resource observation");
  } else parentsAfter = parseProcessParents(observe(snapshot.processTableAfter, ["/bin/ps", "-axo", "pid=,ppid="]).stdout);
  requireCondition(sameInventory(pids, ownedInventory(parentsAfter, [rootPid, ...domainBefore.instances.map(item => item.pid)])) &&
    pids.every(pid => parentsBefore.get(pid) === parentsAfter.get(pid)), "owned process inventory changed during resource observation");
  const domainAfter = parseDomain(observe(snapshot.domainAfter,
    ["/bin/launchctl", "print", `pid/${rootPid}`]).stdout, { rootIdentity: rootBefore, bundlePath: snapshot.bundlePath });
  requireCondition(domainAfter.domainUniqueId === domainBefore.domainUniqueId &&
    domainAfter.instances.length === domainBefore.instances.length &&
    domainBefore.instances.every(item => domainAfter.instances.some(other => item.pid === other.pid && item.label === other.label)),
  "XPC domain inventory changed during resource observation");
  requireCondition(domainBefore.inactiveRegistrations.length === domainAfter.inactiveRegistrations.length &&
    domainBefore.inactiveRegistrations.every((item, index) => item.label === domainAfter.inactiveRegistrations[index].label),
    'inactive service registration inventory changed during resource observation');
  const rootAfter = JSON.parse(observe(snapshot.rootAfter, [probePath, "--identity", String(rootPid)]).stdout);
  validateIdentity(rootAfter);
  requireCondition(samePublicProcessIdentity(rootBefore, rootAfter), "owned root identity was reused during observation");
  const spanMs = commands.at(-1).finishedAtMs - commands[0].startedAtMs;
  // These identities passed every original SDK, source/runtime, domain and
  // root guard above. A late budget failure retains them solely for exact
  // post-exit absence checks, without resource counters or inventory admission.
  const cleanupOnlyOwnership=freezeInventory({status:'identity-proved-for-cleanup-only',completeInventoryObserved:false,
    rootIdentity:structuredClone(rootBefore),...(snapshot.reportNonce===undefined?{}:{reportNonce:snapshot.reportNonce}),
    identities:observations.map(row=>structuredClone(row.identity))});
  verifiedCleanupOwnership.add(cleanupOnlyOwnership);
  const requireLateCondition=(condition,message)=>{if(!condition){const error=new TypeError(message);error.cleanupOnlyOwnership=cleanupOnlyOwnership;throw error;}};
  const sdkBracketTiming={monotonicClock:'node-process-hrtime-nanoseconds',maximumSpanMs,spanMs,
    startedAtMonotonicNs:commands[0].startedAtMonotonicNs,finishedAtMonotonicNs:commands.at(-1).finishedAtMonotonicNs};
  if(!requireWebContent)sdkBracketTiming.elapsedMonotonicNs=String(observationNanoseconds(commands.at(-1).finishedAtMonotonicNs)-observationNanoseconds(commands[0].startedAtMonotonicNs));
  if(diagnostics)diagnostics.sdkBracketTiming=sdkBracketTiming;
  requireLateCondition(spanMs <= maximumSpanMs, "owned observation exceeded the bounded time span");
  if (!requireWebContent) requireLateCondition(
    BigInt(sdkBracketTiming.elapsedMonotonicNs) <= BigInt(Math.ceil(maximumSpanMs * 1000000)), 'inventory observation exceeded its bounded monotonic span');
  if(deadlineAtMonotonicNs!==undefined)requireLateCondition(typeof deadlineAtMonotonicNs==='string'&&/^[0-9]{1,24}$/.test(deadlineAtMonotonicNs)&&process.hrtime.bigint()<BigInt(deadlineAtMonotonicNs),'managed runtime original preparation deadline elapsed');
  let cpuPercent = null;
  let cpuStatus = 'initial-counter-sample';
  if (previous !== undefined) {
    requireLateCondition(verifiedSnapshots.has(previous) &&
      previous.domainUniqueId === domainBefore.domainUniqueId && previous.timebase.numerator === numerator &&
      previous.timebase.denominator === denominator, "CPU delta requires verified stable process identity membership and timebase");
    requireLateCondition(previous.observations.some(row => samePublicProcessIdentity(row.identity, rootBefore)),
      'CPU baseline requires the same public root identity');
    requireLateCondition(previous.observationFinishedAtMs <= commands[0].startedAtMs,
      "CPU delta requires ordered, non-overlapping owned snapshots");
    let measuredPercent = 0;
    const stableMembership = sameInventory(previous.pids, pids) && observations.every(current =>
      previous.observations.some(prior => samePublicProcessIdentity(prior.identity, current.identity)));
    for (const current of observations) {
      const prior = previous.observations.find(item => samePublicProcessIdentity(item.identity, current.identity));
      if (!prior) continue;
      const delta = BigInt(current.cpuTicks) - BigInt(prior.cpuTicks);
      const elapsed = BigInt(current.sampledAtTicks) - BigInt(prior.sampledAtTicks);
      requireLateCondition(delta >= 0n && elapsed > 0n, "CPU counter reset or non-increasing monotonic observation");
      measuredPercent += Number(delta) / Number(elapsed) * 100;
    }
    // A newly born or exited helper changes the complete accounting set. Keep
    // this proved inventory/RSS sample, but never substitute a partial CPU sum
    // or zero. The next stable snapshot measures from this new baseline.
    cpuStatus = stableMembership ? 'verified-counter-delta' : 'membership-changed-counter-baseline';
    if (stableMembership) cpuPercent = Number(measuredPercent.toFixed(12));
  }
  const result = { status: requireWebContent ? "pass" : "inventory-proved", platform: "darwin", ownershipScope: "tauri-app-plus-webkit-xpc", rootPid,
    timestampMs: requireWebContent ? (resourcesRaw.startedAtMs + resourcesRaw.finishedAtMs) / 2 : resourcesRaw.finishedAtMs,
    observationStartedAtMs: commands[0].startedAtMs, observationFinishedAtMs: commands.at(-1).finishedAtMs,
    spanMs, pids, processCount: pids.length, rssBytes, rssMiB: Number((rssBytes / 1048576).toFixed(12)),
    cpuTimeMs: Number(cpuTicks) * numerator / denominator / 1_000_000, cpuPercent,
    resourceObservationStartedAtMs: resourcesRaw.startedAtMs, resourceObservationFinishedAtMs: resourcesRaw.finishedAtMs,
    ...(cpuStatus === 'verified-counter-delta' ? { cpuObservationStartedAtMs: previous.resourceObservationStartedAtMs,
      cpuObservationFinishedAtMs: resourcesRaw.finishedAtMs } : {}),
    cpuStatus,
    domainUniqueId: domainBefore.domainUniqueId, timebase: { numerator, denominator }, observations, instances };
  if (!requireWebContent) Object.assign(result, {
    scope: 'complete-owned-inventory-content-only', phase: 'unclassified', formalM2Pass: false, processOwnershipPass: false,
    timestampSource: 'actual-resource-command-finishedAtMs', inactiveRegistrations: domainBefore.inactiveRegistrations,
    ...(nativeRunBinding === undefined ? {} : {reportNonce: nativeRunBinding.reportNonce}),
    activeWebContent: domainBefore.instances.some(item => item.label.startsWith('com.apple.WebKit.WebContent.')),
    monotonicClock: 'node-process-hrtime-nanoseconds',
    observationStartedAtMonotonicNs: commands[0].startedAtMonotonicNs,
    observationFinishedAtMonotonicNs: commands.at(-1).finishedAtMonotonicNs,
    resourceObservationStartedAtMonotonicNs: resourcesRaw.startedAtMonotonicNs,
    resourceObservationFinishedAtMonotonicNs: resourcesRaw.finishedAtMonotonicNs,
    ...(cpuStatus === 'verified-counter-delta' ? {
      cpuObservationStartedAtMonotonicNs: previous.resourceObservationStartedAtMonotonicNs,
      cpuObservationFinishedAtMonotonicNs: resourcesRaw.finishedAtMonotonicNs,
    } : {}),
  });
  verifiedSnapshots.add(result);
  return requireWebContent ? result : freezeInventory(result);
}

// This packet closes only the parallel-control/process-lifecycle proof. A
// formal native record additionally needs run/nonce/source/build/workload,
// overhead and cleanup binding; callers must not promote this scope to M2.
export function verifyOwnedParallelLifecycle(packet, {
  artifactRoot, probePath, resolveExecutable = realpathSync, maximumSpanMs = 3_000,
  maximumLifecycleSpanMs = 60_000,
} = {}) {
  requireCondition(packet?.schemaVersion === "phase-e-owned-xpc-parallel-lifecycle-v1",
    "owned parallel lifecycle packet schema required");
  requireCondition(Array.isArray(packet.roles) && packet.roles.length === 2 &&
    packet.roles[0]?.role === "A" && packet.roles[1]?.role === "B", "exact independent A/B roles required");
  requireCondition(Number.isFinite(maximumLifecycleSpanMs) && maximumLifecycleSpanMs > 0,
    "bounded complete lifecycle span required");
  const options = { artifactRoot, probePath, resolveExecutable, maximumSpanMs };
  const snapshot = (reference, role) => {
    const value = readBoundOwnedJson(reference, { artifactRoot });
    requireCondition(value.bundlePath === role.bundlePath &&
      samePublicProcessIdentity(value.rootIdentity, role.rootIdentity), "snapshot is bound to another owned role");
    return verifyOwnedXpcSnapshot(value, options);
  };
  const before = packet.roles.map(role => snapshot(role.beforeControls, role));
  const after = packet.roles.map(role => snapshot(role.afterControls, role));
  const stable = (first, second) => {
    requireCondition(first.domainUniqueId === second.domainUniqueId && sameInventory(first.pids, second.pids),
      "owned lifecycle domain or complete process membership changed");
    requireCondition(first.observations.every(item => {
      const next = second.observations.find(row => row.identity.pid === item.identity.pid);
      return next && samePublicProcessIdentity(item.identity, next.identity) &&
        item.identity.parentPid === next.identity.parentPid;
    }), "owned lifecycle process identity was reused or parent changed");
    requireCondition(first.instances.length === second.instances.length && first.instances.every(item => {
      const next = second.instances.find(row => row.label === item.label);
      return next && samePublicProcessIdentity(item.identity, next.identity) &&
        item.canonicalExecutable === next.canonicalExecutable && item.classification === next.classification;
    }), "owned lifecycle XPC relationship changed");
  };
  for (let i = 0; i < 2; i++) stable(before[i], after[i]);
  requireCondition(packet.roles[0].bundlePath !== packet.roles[1].bundlePath &&
    before[0].pids.every(pid => !before[1].pids.includes(pid)), "parallel owned groups are shared or overlapping");
  const commands = [];
  const observe = (reference, command, notBefore, notAfter, expectedExit = 0) => {
    const raw = readBoundXpcCommand(reference, { artifactRoot, expectedCommand: command });
    requireCondition(Array.isArray(raw.executionCommand) && raw.executionCommand.length === command.length + 2 &&
      raw.executionCommand.every((part, i) => part === ["rtk", "proxy", ...command][i]),
    "lifecycle raw execution must bind the exact RTK command");
    requireCondition(raw.timedOut === false && raw.outputTruncated === false && raw.exitCode === expectedExit,
      "lifecycle observation failed, timed out or truncated");
    requireCondition(Number.isSafeInteger(raw.observerProcessGroup) && raw.observerProcessGroup > 0 &&
      raw.observerCleanup?.status === "pass" && raw.observerCleanup.api === "kill:signal-zero-owned-process-group" &&
      raw.observerCleanup.pgid === raw.observerProcessGroup && raw.observerCleanup.errno === 3,
    "lifecycle observer group exit is unproved");
    requireCondition(Number.isFinite(raw.startedAtMs) && Number.isFinite(raw.finishedAtMs) &&
      raw.startedAtMs >= notBefore && raw.finishedAtMs >= raw.startedAtMs && raw.finishedAtMs <= notAfter &&
      raw.finishedAtMs - raw.startedAtMs <= maximumSpanMs, "lifecycle command time order or duration is inconsistent");
    commands.push(raw);
    return raw;
  };
  const firstAt = Math.min(...before.map(item => item.observationStartedAtMs));
  const lastAllowedAt = firstAt + maximumLifecycleSpanMs;
  const crossStart = Math.max(...before.map(item => item.observationFinishedAtMs));
  const crossEnd = Math.min(...after.map(item => item.observationStartedAtMs));
  const expectedCross = before.flatMap((value, i) => value.instances.map(instance => ({ i, instance })));
  requireCondition(Array.isArray(packet.crossControls) && packet.crossControls.length === expectedCross.length,
    "complete parallel XPC negative controls are required");
  for (const { i, instance } of expectedCross) {
    const source = packet.roles[i]; const target = packet.roles[1-i];
    const entries = packet.crossControls.filter(row => row?.sourceRole === source.role &&
      row.targetRole === target.role && row.label === instance.label);
    requireCondition(entries.length === 1, "parallel control is missing, duplicate or bound to the wrong role");
    const command = ["/bin/launchctl", "print", `pid/${target.rootIdentity.pid}/${instance.label}`];
    if (instance.classification === "private-webkit-instance") {
      const raw = observe(entries[0].command, command, crossStart, crossEnd, 113);
      requireCondition(raw.stdout.trim() === "" && raw.stderr.trim() ===
        `Bad request.\nCould not find service "${instance.label}" in domain for pid: ${target.rootIdentity.pid}`,
      "private XPC cross-domain absence content is unsupported or unproved");
    } else {
      const other = before[1-i].instances.find(row => row.label === instance.label);
      requireCondition(other && other.pid !== instance.pid, "static helper lacks a distinct owned negative control");
      const raw = observe(entries[0].command, command, crossStart, crossEnd);
      const actual = parseLaunchctlXpcInstance(raw.stdout, { rootIdentity: target.rootIdentity,
        instance: { pid: other.pid, label: other.label }, publicIdentity: other.identity, resolveExecutable });
      requireCondition(samePublicProcessIdentity(actual.identity, other.identity), "static helper control identity mismatch");
    }
  }
  requireCondition(Array.isArray(packet.stops) && packet.stops.length === 2 &&
    Array.isArray(packet.exits) && packet.exits.length === 2, "both owned stop and complete exit stages required");
  const stop = (i, boundary) => {
    const role = packet.roles[i]; const rows = packet.stops.filter(row => row?.role === role.role);
    requireCondition(rows.length === 1, "owned stop role missing or duplicate");
    const current = observe(rows[0].identity, [probePath, "--identity", String(role.rootIdentity.pid)], boundary, lastAllowedAt);
    const identity = JSON.parse(current.stdout);
    verifyOwnedAppRootIdentity(identity, role.bundlePath);
    requireCondition(samePublicProcessIdentity(identity, role.rootIdentity), "refuse stop after owned root identity reuse");
    const signal = observe(rows[0].signal, ["/bin/kill", "-TERM", String(role.rootIdentity.pid)],
      current.finishedAtMs, Math.min(lastAllowedAt, current.finishedAtMs + maximumSpanMs));
    return signal.finishedAtMs;
  };
  const exits = (i, boundary) => {
    const role = packet.roles[i]; const rows = packet.exits.filter(row => row?.role === role.role);
    requireCondition(rows.length === 1 && Array.isArray(rows[0].observations) &&
      rows[0].observations.length === after[i].observations.length, "complete owned root/XPC/descendant exits required");
    let finished = boundary;
    for (const item of after[i].observations) {
      const entries = rows[0].observations.filter(row => samePublicProcessIdentity(row?.identity, item.identity));
      requireCondition(entries.length === 1, "exit identity is missing, duplicate or reused");
      const raw = observe(entries[0].command, [probePath, "--identity", String(item.identity.pid)], boundary, lastAllowedAt, 3);
      requireCondition(isVerifiedXpcProcessExit(raw, item.identity.pid), "public ESRCH exit content is unproved");
      finished = Math.max(finished, raw.finishedAtMs);
    }
    return finished;
  };
  const controlsFinished = Math.max(...after.map(item => item.observationFinishedAtMs));
  requireCondition(controlsFinished <= lastAllowedAt, "parallel controls exceed bounded lifecycle span");
  const aExitedAt = exits(0, stop(0, controlsFinished));
  const survivor = snapshot(packet.survivor, packet.roles[1]);
  requireCondition(survivor.observationStartedAtMs >= aExitedAt && survivor.observationFinishedAtMs <= lastAllowedAt,
    "survivor snapshot must follow every A process exit");
  stable(after[1], survivor);
  const bExitedAt = exits(1, stop(1, survivor.observationFinishedAtMs));
  return { status: "pass", scope: "owned-parallel-and-process-lifecycle-only", formalPerformancePass: false,
    crossControls: expectedCross.length, publicExits: before.reduce((sum, row) => sum + row.pids.length, 0),
    observationStartedAtMs: firstAt, observationFinishedAtMs: bExitedAt,
    roots: packet.roles.map(role => role.rootIdentity), commandCount: commands.length };
}
