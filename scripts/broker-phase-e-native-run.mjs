import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertControlledExit,
  readMacProcessTable,
  sampleProcessTree,
} from "./broker-phase-e-process-sample.mjs";
import {
  buildNativeReferenceRecord,
  deriveNativeReferenceEvidence,
} from "./broker-phase-e-native.mjs";
import { collectOwnedXpcInventorySnapshot, observeOwnedAppRoot, ownedObservationIdentity, recordOwnedObservation, recoverOwnedRootForCleanup } from "./broker-phase-e-owned-sampler.mjs";
import { isVerifiedXpcProcessExit, samePublicProcessIdentity, readBoundOwnedBytes, isVerifiedCleanupOwnership } from "./broker-phase-e-xpc-ownership.mjs";
import { NATIVE_OWNERSHIP_HELPERS, admitNativeOwnedRunSamples, readNativeCandidateJson, verifyNativeCandidateFile, verifyNativeOwnedParallel, writeNativeOwnedSeriesPacket } from "./broker-phase-e-native-ownership.mjs";
import { checkedStartupFile, nativeBirthAnchor, createStartupLogs, fullStartupEnvironment, validateFullStartupFixture } from './broker-phase-e-full-startup.mjs';
import { admitNativeM2Freeze, captureM2MachineCondition } from './broker-phase-e-m2-admission.mjs';

const DEFAULT_REPORT_PORT = 17_890;
const DEFAULT_TIMEOUT_MS = 60_000;
const REQUIRED_COLD_START_RUNS = 20;
const MAX_HTTP_REPORT_BYTES = 512 * 1024;

function wait(ms) {
  return new Promise((resolveAfterWait) => setTimeout(resolveAfterWait, ms));
}

function finite(value, label) {
  if (!Number.isFinite(value)) throw new TypeError(`${label} must be finite`);
  return value;
}

function readMacMetadata({ exec = execFileSync } = {}) {
  const run = (command, args) => {
    try {
      return String(exec('rtk', ['proxy',command,...args], { encoding: "utf8" })).trim();
    } catch {
      return "unknown";
    }
  };
  const memoryBytes = Number(run("sysctl", ["-n", "hw.memsize"]));
  const memoryGiB = Number.isFinite(memoryBytes) ? memoryBytes / (1024 ** 3) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    model: run("sysctl", ["-n", "hw.model"]),
    macOS: run("sw_vers", ["-productVersion"]),
    memoryGiB,
    power: /Now drawing from 'AC Power'/.test(run('/usr/bin/pmset',['-g','batt'])) ? 'AC Power' : 'unproved',
    referenceCriteria: {
      appleSilicon: process.arch === "arm64",
      memory24GiB: memoryGiB === 24,
      release: true,
    },
  };
}

function parseMacYesNo(output, key) {
  const match = String(output).match(new RegExp(`(?:"${key}"|${key})\\s*=\\s*(Yes|No)`, "u"));
  if (!match) return null;
  return match[1] === "Yes";
}

function currentMacConsoleSession(output, uid) {
  const blocks = String(output).match(/\{[^{}]*\}/gu) ?? [];
  if (blocks.length > 1 && Number.isInteger(uid)) {
    const uidText = `"?kCGSSessionUserIDKey"?\\s*=\\s*${uid}(?:[,}])`;
    const matching = blocks.find((block) => new RegExp(uidText, "u").test(block));
    return matching ?? null;
  }
  if (blocks.length > 1) return null;
  return blocks[0] ?? String(output);
}

export function readMacGuiSession({ platform = process.platform, exec = execFileSync, uid = process.getuid?.() } = {}) {
  if (platform !== "darwin") {
    return {
      status: "blocked",
      locked: null,
      onConsole: null,
      reason: `native GUI session preflight is only supported on macOS (platform: ${platform})`,
    };
  }
  let output;
  try {
    output = String(exec('rtk', ['proxy','ioreg', '-n', 'Root', '-d1'], { encoding: "utf8" }));
  } catch {
    return { status: "blocked", locked: null, onConsole: null, reason: "macOS GUI session probe failed" };
  }
  const session = currentMacConsoleSession(output, uid);
  const consoleLocked = parseMacYesNo(output, "IOConsoleLocked");
  const sessionLocked = parseMacYesNo(session, "CGSSessionScreenIsLocked");
  const locked = consoleLocked ?? sessionLocked;
  const onConsole = parseMacYesNo(session, "kCGSSessionOnConsoleKey");
  if (locked === null || onConsole === null) {
    return { status: "blocked", locked, onConsole, reason: "macOS GUI session state is unknown" };
  }
  if (locked) return { status: "blocked", locked: true, onConsole, reason: "macOS console is locked" };
  if (!onConsole) return { status: "blocked", locked: false, onConsole: false, reason: "macOS user session is not on the active console" };
  return { status: "pass", locked: false, onConsole: true };
}

function referenceMachineFromMetadata(machine) {
  return machine.referenceCriteria.appleSilicon && machine.referenceCriteria.memory24GiB;
}

function artifactIdentity(path) {
  const bytes = readFileSync(path);
  return {
    path,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function launchTarget({ binary, app } = {}) {
  if (typeof app === "string" && app.trim() !== "") {
    const appPath = resolve(app);
    const executable = typeof binary === "string" && binary.trim() !== ""
      ? resolve(binary)
      : join(appPath, "Contents", "MacOS", "penguin");
    const infoPlist = join(appPath, "Contents", "Info.plist");
    return {
      launchMode: "launchservices-app",
      appPath,
      executable,
      infoPlist,
    };
  }
  if (typeof binary !== "string" || binary.trim() === "") {
    throw new TypeError("a native Release binary or .app bundle is required");
  }
  return {
    launchMode: "bare-binary",
    appPath: null,
    executable: resolve(binary),
    infoPlist: null,
  };
}

export function readReportFileMessages(reportFile, { expectedNonce } = {}) {
  try {
    const messages = readFileSync(reportFile, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    return typeof expectedNonce === "string" && expectedNonce.trim() !== ""
      ? messages.filter((message) => message?.reportNonce === expectedNonce)
      : messages;
  } catch {
    return [];
  }
}

export function isNativeReadinessMessage(message) {
  return message?.kind === "ready" || message?.status === "blocked";
}

export function classifyNativeReportChannel(reportMessages) {
  return reportMessages.some((message) =>
    message?.kind === "ready" || message?.kind === "final" || message?.status === "blocked"
  )
    ? "tauri-ipc-file"
    : "http-collector";
}

async function waitForNativeMessage({ collector, reportFile, expectedNonce, predicate, timeoutMs, getFailure = () => null }) {
  const deadline = Date.now() + timeoutMs;
  // This flag only makes the timeout diagnostic explain that HTTP observed a
  // message; the file-authoritative predicate below still controls success.
  let httpOnlyReportObserved = false;
  while (Date.now() < deadline) {
    const failure = getFailure();
    if (failure) throw failure;
    const fromFile = readReportFileMessages(reportFile, { expectedNonce }).find(predicate);
    if (fromFile) return fromFile;
    if (collector.peek(predicate)) httpOnlyReportObserved = true;
    await wait(50);
  }
  const failure = getFailure();
  if (failure) throw failure;
  throw new Error(
    httpOnlyReportObserved
      ? "native report timeout after " + timeoutMs + "ms; HTTP-only report observed without the required Tauri IPC JSONL report"
      : "native report timeout after " + timeoutMs + "ms",
  );
}

export function createReportCollector(port) {
  const messages = [];
  const waiters = [];
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
  };
  const server = createServer((request, response) => {
    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeaders).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, corsHeaders).end();
      return;
    }
    let body = "";
    let tooLarge = false;
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      if (tooLarge) return;
      if (Buffer.byteLength(body, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_HTTP_REPORT_BYTES) {
        tooLarge = true;
        body = "";
        return;
      }
      body += chunk;
    });
    request.on("end", () => {
      if (tooLarge) {
        response.writeHead(413, corsHeaders).end("native report exceeds the bounded HTTP report size");
        return;
      }
      try {
        const message = JSON.parse(body);
        const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
        if (waiterIndex >= 0) {
          const [{ resolve: resolveWaiter, timer }] = waiters.splice(waiterIndex, 1);
          clearTimeout(timer);
          resolveWaiter(message);
        } else {
          messages.push(message);
        }
        response.writeHead(204, corsHeaders).end();
      } catch (error) {
        response.writeHead(400, corsHeaders).end(String(error));
      }
    });
  });
  return {
    server,
    listen: () => new Promise((resolveListen, rejectListen) => {
      const onError = (error) => rejectListen(error);
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        resolveListen();
      });
    }),
    port: () => {
      const address = server.address();
      return address && typeof address === "object" ? address.port : null;
    },
    waitFor(predicate, timeoutMs) {
      const existingIndex = messages.findIndex(predicate);
      if (existingIndex >= 0) return Promise.resolve(messages.splice(existingIndex, 1)[0]);
      return new Promise((resolveWaiter, rejectWaiter) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.resolve === resolveWaiter);
          if (index >= 0) waiters.splice(index, 1);
          rejectWaiter(new Error(`native report timeout after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: resolveWaiter, timer });
      });
    },
    snapshot: () => [...messages],
    take: (predicate) => {
      const index = messages.findIndex(predicate);
      return index >= 0 ? messages.splice(index, 1)[0] : null;
    },
    peek: (predicate) => messages.find(predicate) ?? null,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolveExit) => child.once("exit", resolveExit)),
    wait(timeoutMs),
  ]);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await wait(50);
  }
  return !processAlive(pid);
}

export function processExitCheck(before, {
  childPid,
  exitedBeforeStop = false,
  shutdownSignalSent = false,
  killEscalated = false,
  readRows = readMacProcessTable,
} = {}) {
  if (!before || before.status !== "pass") {
    return { status: "blocked", reason: "no owned native process snapshot was available before exit" };
  }
  if (!Number.isInteger(childPid) || childPid <= 0 || before.rootPid !== childPid || !before.pids.includes(childPid)) {
    return { status: "blocked", reason: "the pre-exit snapshot did not prove ownership of the launched native root process" };
  }
  if (exitedBeforeStop) {
    return { status: "fail", reason: "the launched native process exited before the runner requested controlled shutdown" };
  }
  if (!shutdownSignalSent) {
    return { status: "fail", reason: "the runner could not send the controlled shutdown signal to the owned native process" };
  }
  if (killEscalated) {
    return { status: "fail", reason: "the runner had to escalate the owned native process to SIGKILL", killEscalated: true };
  }
  const rows = readRows();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { status: "blocked", reason: "the post-exit process table was unavailable; controlled exit was not proven" };
  }
  const liveOwned = rows.filter((row) => before.pids.includes(row.pid)).map((row) => row.pid);
  try {
    return assertControlledExit(before, { pids: liveOwned }, 500);
  } catch (error) {
    return { status: "fail", reason: error.message, remainingPids: liveOwned };
  }
}

export async function waitForControlledExitCheck(
  before,
  options = {},
  { timeoutMs = 3_000, pollMs = 100 } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("timeoutMs must be non-negative");
  if (!Number.isFinite(pollMs) || pollMs <= 0) throw new TypeError("pollMs must be positive");
  const deadline = Date.now() + timeoutMs;
  let result = processExitCheck(before, options);
  while (Date.now() < deadline) {
    if (result.status === "pass") return result;
    const transientFailure = result.status === "blocked" ||
      (result.status === "fail" && Array.isArray(result.remainingPids) && result.remainingPids.length > 0);
    if (!transientFailure) return result;
    await wait(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    result = processExitCheck(before, options);
  }
  return result;
}

function readOwnedNativeReportBytes(reportFile) {
  const uid = process.getuid?.();
  const before = lstatSync(reportFile);
  const valid = value => value.isFile() && !value.isSymbolicLink() && value.uid === uid && value.nlink === 1 &&
    (value.mode & 0o777) === 0o600 && value.size <= 8 * 1024 * 1024;
  if (!valid(before)) throw new TypeError('native IPC report must be an owned bounded mode-600 single-link file');
  const same = value => valid(value) && ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs'].every(key => value[key] === before[key]);
  const fd = openSync(reportFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes;
  try {
    if (!same(fstatSync(fd))) throw new TypeError('native IPC file changed before archive read');
    bytes = readFileSync(fd);
    if (!same(fstatSync(fd)) || !same(lstatSync(reportFile)) || bytes.length !== before.size) {
      throw new TypeError('native IPC file changed while archiving');
    }
  } finally { closeSync(fd); }
  return bytes;
}

export function verifyOwnedNativeReportArchive(reportFile, reportArtifact, {artifactRoot}) {
  if (!readOwnedNativeReportBytes(reportFile).equals(readBoundOwnedBytes(reportArtifact, {artifactRoot}))) {
    throw new TypeError('native IPC report changed after phase admission; preserve the fixture');
  }
  return reportArtifact;
}

export function preserveOwnedNativeReport(reportFile, { artifactRoot, reportNonce }) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(reportNonce ?? '')) throw new TypeError('bounded native report nonce required');
  const root = lstatSync(artifactRoot), uid = process.getuid?.();
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== uid || (root.mode & 0o777) !== 0o700) {
    throw new TypeError('native report archive requires a private owned directory');
  }
  const bytes = readOwnedNativeReportBytes(reportFile);
  const path = join(artifactRoot, `native-report-${reportNonce}.jsonl`);
  // Preserve foreign nonces and incomplete final lines verbatim. The content
  // verifier must reject them; archiving must never sanitize them into a PASS.
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  return artifactIdentity(path);
}

export function observedNativeProcessHistory(samples, rootIdentity) {
  const identities = rootIdentity ? [rootIdentity] : [];
  let completeInventoryObserved = true, observedCount=0;
  for (const sample of samples) {
    observedCount++;
    if (sample.status !== 'pass' || !Array.isArray(sample.observations) || sample.observations.length === 0) {
      completeInventoryObserved = false;
      if(sample.status==='blocked'&&isVerifiedCleanupOwnership(sample.cleanupOnlyOwnership)&&
        sample.rootPid===sample.cleanupOnlyOwnership.rootIdentity.pid&&sample.reportNonce===sample.cleanupOnlyOwnership.reportNonce&&
        (!rootIdentity||samePublicProcessIdentity(rootIdentity,sample.cleanupOnlyOwnership.rootIdentity))){
        for(const identity of sample.cleanupOnlyOwnership.identities){
          if(!identities.some(id=>samePublicProcessIdentity(id,identity)))identities.push(identity);
        }
      }
      continue;
    }
    for (const row of sample.observations) {
      if (!identities.some(id => samePublicProcessIdentity(id, row.identity))) identities.push(row.identity);
    }
  }
  return { identities, completeInventoryObserved:completeInventoryObserved&&observedCount>0 };
}

export async function observeOwnedNativeProcessExits(identities, options, { observe = recordOwnedObservation } = {}) {
  const observations = [];
  for (const identity of identities) {
    const command = [options.probePath, '--identity', String(identity.pid)];
    const requestedAtMs = Date.now();
    const result = await observe(command, options);
    const raw = result.raw;
    const sameArgv = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
      actual.every((value, index) => value === expected[index]);
    observations.push({ identity, evidence: result.reference, exited:
      isVerifiedXpcProcessExit(raw, identity.pid) && raw.timedOut === false && raw.outputTruncated === false &&
      sameArgv(raw.command, command) && sameArgv(raw.executionCommand, ['rtk', 'proxy', ...command]) &&
      Number.isFinite(raw.startedAtMs) && Number.isFinite(raw.finishedAtMs) && raw.startedAtMs >= requestedAtMs &&
      raw.finishedAtMs >= raw.startedAtMs && raw.finishedAtMs <= Date.now() &&
      Number.isSafeInteger(raw.observerProcessGroup) && raw.observerProcessGroup > 0 && raw.observerCleanup?.status === 'pass' &&
      raw.observerCleanup.api === 'kill:signal-zero-owned-process-group' &&
      raw.observerCleanup.pgid === raw.observerProcessGroup && raw.observerCleanup.errno === 3 });
  }
  return { status: observations.length > 0 && observations.every(row => row.exited) ? 'pass' : 'blocked', observations };
}

export async function runNativeAppOnce({
  binary,
  appPath = null,
  launchMode = "bare-binary",
  collector,
  reportFile,
  timeoutMs,
  spawnProcess = spawn,
  ownershipObservation,
  ownedSampler = collectOwnedXpcInventorySnapshot,
  ownedRootVerifier = observeOwnedAppRoot,
  fullStartupFixture,
  brokerFixtureHandle,
  normalMeasurement,
  warmupStartPolicy,signal,onLaunch,
  measurementContext,
  stopMode,
}) {
  if (fullStartupFixture) {
    validateFullStartupFixture(fullStartupFixture);
    if (!ownershipObservation || !appPath) throw new TypeError('full startup requires owned SDK observation and exact App bundle');
    if(!fullStartupFixture.databaseSeed)throw new TypeError('full startup requires actual nonempty current SQLite and ahead ledger seed');
    const {runNormalAppNativeOnce}=await import('./broker-phase-e-normal-run.mjs');
    return runNormalAppNativeOnce({binary,appPath,ownershipObservation,fullStartupFixture,brokerFixtureHandle,normalMeasurement,measurementContext,stopMode,timeoutMs,warmupStartPolicy,signal,onLaunch});
  }
  let launchedAtMs = Date.now();
  const dispatchAtMs = launchedAtMs;
  const dispatchAtMonotonicNs = String(process.hrtime.bigint());
  let processStartedAtMs = null;
  const reportNonce = randomUUID();
  writeFileSync(reportFile, "", { flag: "wx", mode: 0o600 });
  reportFile = realpathSync(reportFile);
  const fixtureRoot = fullStartupFixture?.root ?? realpathSync(mkdtempSync(join(tmpdir(), "penguin-phase-e-native-db-")));
  const fixtureStat = lstatSync(fixtureRoot);
  const fixtureCleanup = { root: fixtureRoot, removed: false, artifacts: [] };
  const readinessCancellation = new AbortController();
  let readinessObservation;
  let readinessPromise;
  let readinessFailure = null;
  const finishReadinessObserver = async () => {
    readinessCancellation.abort();
    if (readinessPromise) await readinessPromise;
  };
  const command = launchMode === "launchservices-app" ? "/usr/bin/open" : binary;
  let launchEnvironment;
  if (fullStartupFixture) launchEnvironment=fullStartupEnvironment(fullStartupFixture,{reportFile,reportNonce});
  else {
    for(const name of ['home','xdg-config','xdg-cache','xdg-data'])mkdirSync(join(fixtureRoot,name),{mode:0o700});
    launchEnvironment={HOME:join(fixtureRoot,'home'),ZDOTDIR:join(fixtureRoot,'home'),XDG_CONFIG_HOME:join(fixtureRoot,'xdg-config'),XDG_CACHE_HOME:join(fixtureRoot,'xdg-cache'),XDG_DATA_HOME:join(fixtureRoot,'xdg-data'),TMPDIR:dirname(fixtureRoot),PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',TZ:'UTC',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',BROKER_PHASE_E_NATIVE_REPORT_FILE:reportFile,BROKER_PHASE_E_NATIVE_REPORT_NONCE:reportNonce,BROKER_PHASE_E_NATIVE_FIXTURE_ROOT:fixtureRoot};
  }
  const startupLogs=fullStartupFixture?createStartupLogs(ownershipObservation.artifactRoot,{reportNonce,fixtureRoot}):null;
  const args = launchMode === "launchservices-app"
    ? [
        ...Object.entries(launchEnvironment).flatMap(([key,value])=>['--env',`${key}=${value}`]),
        ...(startupLogs?['--stdout',startupLogs.stdout.path,'--stderr',startupLogs.stderr.path]:[]),
        "-W", "-n", appPath,
      ]
    : [];
  let child;
  try {
    if (ownershipObservation) {
      const observationRoot = lstatSync(ownershipObservation.artifactRoot);
      if (!observationRoot.isDirectory() || observationRoot.isSymbolicLink() || observationRoot.uid !== process.getuid?.() ||
          (observationRoot.mode & 0o777) !== 0o700) {
        throw new TypeError('owned readiness requires a private mode-700 observer root before launch');
      }
      const canonicalArtifactRoot = realpathSync(ownershipObservation.artifactRoot);
      const canonicalRoot = lstatSync(canonicalArtifactRoot);
      if (!canonicalRoot.isDirectory() || canonicalRoot.isSymbolicLink() || canonicalRoot.uid !== observationRoot.uid ||
          canonicalRoot.ino !== observationRoot.ino || canonicalRoot.dev !== observationRoot.dev || (canonicalRoot.mode & 0o777) !== 0o700) {
        throw new TypeError('owned observer root changed while resolving its canonical path');
      }
      ownershipObservation = {...ownershipObservation, artifactRoot: canonicalArtifactRoot};
      const sourceRoot = ownershipObservation.sourceRoot ?? resolve(import.meta.dirname, '..');
      const workerInput = ownedObservationIdentity(join(sourceRoot, 'scripts/broker-phase-e-native-ready-observer.mjs'));
      const worker = verifyNativeCandidateFile(workerInput, { sourceRoot, expectedPath: 'scripts/broker-phase-e-native-ready-observer.mjs' });
      const readinessTimeout = Math.min(timeoutMs, 60000);
      if (!Number.isInteger(readinessTimeout) || readinessTimeout <= 0) throw new TypeError('bounded owned readiness timeout required');
      readinessObservation = { workerInput, reportFile, timeoutMs: readinessTimeout };
      readinessPromise = recordOwnedObservation([process.execPath, worker, '--report-file', reportFile,
        '--report-nonce', reportNonce, '--artifact-root', ownershipObservation.artifactRoot, '--timeout-ms', String(readinessTimeout)],
        { artifactRoot: ownershipObservation.artifactRoot, timeoutMs: readinessTimeout + 2000, signal: readinessCancellation.signal })
        .then(observed => {
          readinessObservation.evidence = observed.reference;
          if (observed.raw.exitCode !== 0 || observed.raw.signal !== null || observed.raw.timedOut || observed.raw.outputTruncated ||
              observed.raw.observerAborted || observed.raw.observerCleanup?.status !== 'pass') {
            readinessFailure = new Error('independent native readiness observation failed; original command retained');
          }
          return observed;
        }).catch(error => {
          readinessFailure = error;
          readinessObservation.observationError = String(error);
          return null;
        });
    }
    child = spawnProcess('rtk', ['proxy', command, ...args], {
    cwd: resolve(dirname(binary), "../.."),
    stdio: startupLogs && launchMode!=='launchservices-app' ? ['ignore',startupLogs.stdout.fd,startupLogs.stderr.fd] : 'ignore',
    env: launchEnvironment,
  }); } catch (error) {
    startupLogs?.close();
    await finishReadinessObserver();
    fixtureCleanup.reason = 'launch failed before owned inventory could be observed; preserve owned fixture';
    const reportMessages = readReportFileMessages(reportFile, { expectedNonce: reportNonce });
    const observation = { processRootPid: null, dispatchAtMs, dispatchAtMonotonicNs, appRootProven: false, reportNonce,
      ...(readinessObservation ? { readinessObservation } : {}),
      sampleCount: 0, samples: [], lastSample: null, reportMessages,
      nativeReportChannel: classifyNativeReportChannel(reportMessages), fixtureCleanup };
    if (ownershipObservation) {
      try { observation.reportArtifact = preserveOwnedNativeReport(reportFile, { ...ownershipObservation, reportNonce }); }
      catch (archiveError) { observation.reportArchival = { status: 'blocked', reason: String(archiveError) }; }
    }
    if (error && typeof error === 'object') error.nativeObservation = observation;
    throw error;
  }
  const samples = [];
  let rootPid = child.pid;
  let launchFailure = null;
  const launchStarted = new Promise(resolveStartup => {
    child.once('spawn', () => resolveStartup(null));
    child.on('error', error => { launchFailure ??= error; resolveStartup(error); });
  });
  const getLaunchFailure = () => launchFailure ?? readinessFailure;
  let sampleTimer = null;
  let processStartedMessage = null;
  let previousSample = null;
  let rootIdentity;
  let birthAnchor;
  let appRootProven = launchMode !== "launchservices-app" && Number.isInteger(rootPid) && rootPid > 0;
  let pendingSample = null;
  let terminalRun;
  let failedObservation;
  let ownedExitProof;
  let admittedReportArtifact;
  const samplingSchedule = { intervalMs: 250, requestedTicks: 0, busyTicks: 0 };
  try {
    const spawnFailure = await launchStarted;
    if (spawnFailure) throw spawnFailure;
    if (launchMode === "launchservices-app" || ownershipObservation) {
      processStartedMessage = await waitForNativeMessage({
        collector,
        reportFile,
        expectedNonce: reportNonce,
        predicate: (message) => message?.kind === "native-process-started",
        timeoutMs,
        getFailure: getLaunchFailure,
      });
      processStartedAtMs = Date.now();
      rootPid = Number(processStartedMessage.result?.pid);
      if (!Number.isInteger(rootPid) || rootPid <= 0) {
        throw new Error("native-process-started did not provide an owned app PID");
      }
    }
    if (ownershipObservation) {
      rootIdentity = (await ownedRootVerifier(rootPid, { ...ownershipObservation, bundlePath: appPath })).identity;
      birthAnchor=nativeBirthAnchor({identity:rootIdentity,rootPid,executablePath:binary,reportNonce,
        message:processStartedMessage,dispatchAtMs,dispatchAtMonotonicNs,
        observedAtMs:Date.now(),observedAtMonotonicNs:String(process.hrtime.bigint())});
      launchedAtMs=birthAnchor.launchedAtMs;
      appRootProven = true;
    }
    const collectSample = () => {
      samplingSchedule.requestedTicks++;
      if (pendingSample) { samplingSchedule.busyTicks++; return pendingSample; }
      if (ownershipObservation) {
        pendingSample = ownedSampler({ ...ownershipObservation, rootPid, rootIdentity, bundlePath: appPath, reportNonce,
          ...(fullStartupFixture?{managedRuntime:{fixtureRoot,sourceNode:fullStartupFixture.assetBindings.find(ref=>ref.path===join(fullStartupFixture.assets.cliBundle,'node')),sourceModelManifest:fullStartupFixture.sourceModelManifest}}:{}),
          previous: previousSample ?? undefined }).then(observed => {
          const sample = { ...observed.summary, ownershipObservation: observed.snapshotIdentity,
            ownershipCommands: observed.commandReferences ?? [] };
          samples.push(sample);
          previousSample = ['pass', 'inventory-proved'].includes(observed.summary.status) ? observed.summary : null;
        }).catch(error => {
          samples.push({ status: "blocked", rootPid, timestampMs: Date.now(), reason: String(error) });
          previousSample = null;
        }).finally(() => { pendingSample = null; });
        return pendingSample;
      }
      const sample = sampleProcessTree(rootPid, { previous: previousSample });
      samples.push(sample);
      if (sample.status === "pass") previousSample = sample;
    };
    collectSample();
    sampleTimer = setInterval(collectSample, 250);
    let readinessMessage, readyReceivedAtMs, readyReceivedAtMonotonicNs, readyAtMs, readyAtMonotonicNs;
    if (ownershipObservation) {
      const observed = await readinessPromise;
      if (getLaunchFailure()) throw getLaunchFailure();
      const body = JSON.parse(observed.raw.stdout);
      if (body?.schemaVersion !== 'phase-e-native-readiness-observation-v1' || body.status !== 'ready-observed' ||
          body.reportNonce !== reportNonce || body.reportFile !== reportFile || body.readyMessage?.kind !== 'ready') {
        throw new Error('independent native readiness output does not bind this run');
      }
      readinessMessage = body.readyMessage;
      readyAtMs = body.readyObservedAtMs;
      readyAtMonotonicNs = body.readyObservedAtMonotonicNs;
      readyReceivedAtMs = observed.raw.firstStdoutAtMs;
      readyReceivedAtMonotonicNs = observed.raw.firstStdoutAtMonotonicNs;
    } else {
      readinessMessage = await waitForNativeMessage({
        collector,
        reportFile,
        expectedNonce: reportNonce,
        predicate: isNativeReadinessMessage,
        timeoutMs,
        getFailure: getLaunchFailure,
      });
      readyAtMs = readyReceivedAtMs = Date.now();
    }
    if (readinessMessage.status === "blocked") {
      throw new Error(readinessMessage.error ?? "native harness reported blocked before readiness");
    }
    const readyMessage = readinessMessage;
    const finalMessage = await waitForNativeMessage({
      collector,
      reportFile,
      expectedNonce: reportNonce,
      predicate: (message) => message?.kind === "final" || message?.status === "blocked",
      timeoutMs,
      getFailure: getLaunchFailure,
    });
    await collectSample();
    if (sampleTimer) clearInterval(sampleTimer);
    if (finalMessage.status === "blocked") throw new Error(finalMessage.error ?? "native harness reported blocked");
    const longTaskApi = finalMessage.result?.longTaskApi;
    const mainThreadStallApi = finalMessage.result?.mainThreadStallApi;
    const usesLongTask = longTaskApi === "available";
    const usesFrameGap = mainThreadStallApi === "request-animation-frame-gap";
    if (usesLongTask === usesFrameGap) {
      throw new Error(
        `native harness must provide exactly one main-thread metric: longTaskApi=${String(longTaskApi ?? "missing")}, mainThreadStallApi=${String(mainThreadStallApi ?? "missing")}`,
      );
    }
    const webviewReadyAtMs = Number(
      readyMessage.result?.webviewReadyAtEpochMs ?? readyMessage.result?.readyAtEpochMs,
    );
    const finalAtMs = Date.now();
    const finalAtMonotonicNs = String(process.hrtime.bigint());
    let fullStartup;
    if(startupLogs){
      const deadline=Date.now()+timeoutMs;
      while(true){
        try{fullStartup=startupLogs.capture({rootIdentity,appPath});break;}
        catch(error){if(!/missing startup/.test(error.message)||Date.now()>=deadline)throw error;await wait(25);}
      }
      fullStartup.completedObservedAtMs=Date.now();
      fullStartup.completedObservedAtMonotonicNs=String(process.hrtime.bigint());
      fullStartup.coldReadinessUnchanged=true;
    }
    // The CLI always uses complete inventory admission. Trusted in-process
    // diagnostic adapters can retain their older interface; the formal series
    // verifier rejects it unless every phase and bound raw command rederives.
    if (ownershipObservation && (ownedSampler === collectOwnedXpcInventorySnapshot || samples.some(sample => sample.status === 'inventory-proved'))) {
      admittedReportArtifact = preserveOwnedNativeReport(reportFile, {...ownershipObservation, reportNonce});
      const admitted = admitNativeOwnedRunSamples({samples, reportNonce, reportArtifact: admittedReportArtifact,
        processRootPid: rootPid, readinessObservation, dispatchAtMs, dispatchAtMonotonicNs,
        readyAtMs, readyAtMonotonicNs, readyReceivedAtMs, readyReceivedAtMonotonicNs, finalAtMs, finalAtMonotonicNs},
      {...ownershipObservation, sourceRoot: ownershipObservation.sourceRoot ?? resolve(import.meta.dirname, '..'), bundlePath: appPath});
      samples.splice(0, samples.length, ...admitted);
    }
    const lastPassed = [...samples].reverse().find((sample) => sample.status === "pass");
    const history = ownershipObservation ? observedNativeProcessHistory(samples, rootIdentity) : null;
    const beforeExit = history && lastPassed ? { ...lastPassed,
      pids: [...new Set(history.identities.map(id => id.pid))] } : lastPassed;
    const exitedBeforeStop = launchMode === "launchservices-app"
      ? !processAlive(rootPid)
      : child.exitCode !== null || child.signalCode !== null;
    let shutdownSignalSent = false;
    let shutdownObservation;
    if (!exitedBeforeStop) {
      try {
        if (ownershipObservation) {
          const current = await ownedRootVerifier(rootPid, { ...ownershipObservation, bundlePath: appPath });
          if (!samePublicProcessIdentity(rootIdentity, current.identity)) throw new Error("refuse shutdown after owned root identity change");
          const signal = await recordOwnedObservation(['/bin/kill', '-TERM', String(rootPid)], ownershipObservation);
          shutdownObservation = { identity: current.reference, signal: signal.reference };
          shutdownSignalSent = signal.raw.exitCode === 0 && !signal.raw.timedOut && !signal.raw.outputTruncated && signal.raw.observerCleanup?.status === 'pass';
        } else {
          shutdownSignalSent = launchMode === "launchservices-app"
            ? process.kill(rootPid, "SIGTERM")
            : child.kill("SIGTERM");
        }
      } catch {
        shutdownSignalSent = false;
      }
    }
    let killEscalated = false;
    if (launchMode === "launchservices-app") {
      const exited = await waitForProcessExit(rootPid, 3_000);
      if (!exited) {
        try {
          if (ownershipObservation) {
            const current = await ownedRootVerifier(rootPid, { ...ownershipObservation, bundlePath: appPath });
            if (!samePublicProcessIdentity(rootIdentity, current.identity)) throw new Error('refuse escalation after owned root identity change');
            const signal = await recordOwnedObservation(['/bin/kill', '-KILL', String(rootPid)], ownershipObservation);
            shutdownObservation ??= {};
            shutdownObservation.escalation = { identity: current.reference, signal: signal.reference };
            killEscalated = signal.raw.exitCode === 0;
          } else { process.kill(rootPid, "SIGKILL"); killEscalated = true; }
        } catch {
          // The process may have exited between the bounded poll and SIGKILL.
        }
      }
    } else {
      await waitForExit(child, 3_000);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        killEscalated = true;
      }
    }
    await wait(500);
    let exitCheck = await waitForControlledExitCheck(beforeExit, {
      childPid: rootPid,
      exitedBeforeStop,
      shutdownSignalSent,
      killEscalated,
    });
    if (ownershipObservation) {
      ownedExitProof = await observeOwnedNativeProcessExits(history.identities, ownershipObservation);
      exitCheck = { ...exitCheck, publicExitObservations: ownedExitProof.observations,
        completeInventoryObserved: history.completeInventoryObserved,
        status: exitCheck.status === "pass" && history.completeInventoryObserved && ownedExitProof.status === 'pass' ? "pass" : "blocked" };
    }
    const reportMessages = readReportFileMessages(reportFile, { expectedNonce: reportNonce });
    terminalRun = {
      launchedAtMs,
      ...(birthAnchor?{birthAnchor}:{}),
      ...(fullStartup?{fullStartup}:{}),
      dispatchAtMs, dispatchAtMonotonicNs, appRootProven,
      ...(readinessObservation ? { readinessObservation, readyAtMonotonicNs, readyReceivedAtMonotonicNs } : {}),
      ...(Number.isFinite(processStartedAtMs) ? { processStartedAtMs } : {}),
      reportNonce,
      launchMode,
      processRootPid: rootPid,
      ...(processStartedMessage ? { processStartedMessage } : {}),
      readyAtMs,
      readyReceivedAtMs,
      ...(Number.isFinite(webviewReadyAtMs) ? { webviewReadyAtMs } : {}),
      finalAtMs, finalAtMonotonicNs,
      finalMessage,
      samples,
      reportMessages,
      nativeReportChannel: classifyNativeReportChannel(reportMessages),
      exitCheck,
      ...(shutdownObservation ? { shutdownObservation } : {}),
      samplingSchedule,
      fixtureCleanup,
      processOwnershipScope: ownershipObservation ? "tauri-app-plus-webkit-xpc-snapshots-only" : "tauri-app-ppid-descendants-only",
    };
    return terminalRun;
  } catch (error) {
    if (sampleTimer) clearInterval(sampleTimer);
    if (pendingSample) await pendingSample;
    if (error && typeof error === "object") {
      const reportMessages = readReportFileMessages(reportFile, { expectedNonce: reportNonce });
      error.nativeObservation = {
        pid: child.pid,
        processRootPid: appRootProven ? rootPid : null,
        dispatchAtMs, dispatchAtMonotonicNs, appRootProven,
        ...(readinessObservation ? { readinessObservation } : {}),
        reportNonce,
        sampleCount: samples.length,
        samples,
        lastSample: samples.at(-1) ?? null,
        reportMessages,
        nativeReportChannel: classifyNativeReportChannel(reportMessages),
        samplingSchedule, fixtureCleanup,
      };
      failedObservation = error.nativeObservation;
    }
    throw error;
  } finally {
    if(startupLogs){
      try{const diagnostics=startupLogs.captureRaw({rootIdentity,appPath});if(failedObservation)failedObservation.startupDiagnostics=diagnostics;}
      catch(error){if(failedObservation)failedObservation.startupDiagnostics={status:'blocked',reason:String(error)};}
    }
    startupLogs?.close();
    if (sampleTimer) clearInterval(sampleTimer);
    if (pendingSample) await pendingSample;
    await finishReadinessObserver();
    if (launchMode === "launchservices-app" && ownershipObservation && !rootIdentity) {
      const recovery = await recoverOwnedRootForCleanup({ ...ownershipObservation, bundlePath: appPath,
        executablePath: binary, dispatchAtMs });
      fixtureCleanup.rootRecovery = recovery;
      if (recovery.status === "pass-for-cleanup-only") { rootIdentity = recovery.identity; rootPid = rootIdentity.pid; appRootProven = true; }
    }
    if (launchMode === "launchservices-app" && processAlive(rootPid)) {
      try {
        if (ownershipObservation) {
          const current = await ownedRootVerifier(rootPid, { ...ownershipObservation, bundlePath: appPath });
          if (!rootIdentity || !samePublicProcessIdentity(rootIdentity, current.identity)) throw new Error("refuse cleanup after root identity change");
        }
        fixtureCleanup.fallbackShutdown = { signal: "SIGTERM", requestedAtMs: Date.now(), rootIdentity };
        process.kill(rootPid, "SIGTERM");
        if (!await waitForProcessExit(rootPid, 3_000)) {
          if (ownershipObservation) {
            const current = await ownedRootVerifier(rootPid, { ...ownershipObservation, bundlePath: appPath });
            if (!samePublicProcessIdentity(rootIdentity, current.identity)) throw new Error("refuse escalation after root identity change");
          }
          process.kill(rootPid, "SIGKILL"); fixtureCleanup.fallbackShutdown.escalated = true;
        }
      } catch {
        // The owned app may have exited while the report was being written.
      }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    let ownedCleanupProven = !ownershipObservation;
    if (ownershipObservation) {
      const history = observedNativeProcessHistory(samples, rootIdentity);
      try {
        ownedExitProof ??= await observeOwnedNativeProcessExits(history.identities, ownershipObservation);
        fixtureCleanup.processExitProof = ownedExitProof;
        fixtureCleanup.completeInventoryObserved = history.completeInventoryObserved;
        ownedCleanupProven = history.completeInventoryObserved && ownedExitProof.status === 'pass';
      } catch (error) { fixtureCleanup.processExitError = String(error); }
      try {
        const reportArtifact = admittedReportArtifact
          ? verifyOwnedNativeReportArchive(reportFile, admittedReportArtifact, ownershipObservation)
          : preserveOwnedNativeReport(reportFile, { ...ownershipObservation, reportNonce });
        if (terminalRun) terminalRun.reportArtifact = reportArtifact;
        if (failedObservation) failedObservation.reportArtifact = reportArtifact;
      } catch (error) {
        ownedCleanupProven = false;
        const blocked = { status: 'blocked', reason: String(error) };
        if (terminalRun) terminalRun.reportArchival = blocked;
        if (failedObservation) failedObservation.reportArchival = blocked;
      }
    }
    if (appRootProven && !processAlive(rootPid) && ownedCleanupProven) {
      const current = lstatSync(fixtureRoot);
      if (!current.isSymbolicLink() && current.isDirectory() && current.uid === process.getuid?.() &&
        current.ino === fixtureStat.ino && current.dev === fixtureStat.dev && (current.mode & 0o777) === 0o700) {
        let entries=0;
        const inspect=(directory,depth=0)=>{
          if(depth>32)throw new Error('fixture directory bound exceeded');
          for(const name of readdirSync(directory)){
            if(++entries>10000)throw new Error('fixture entry bound exceeded');
            const path=join(directory,name),file=lstatSync(path);
            if(file.isSymbolicLink()||file.uid!==process.getuid())throw new Error('unexpected fixture alias or owner');
            if(file.isDirectory()){if((file.mode&0o777)!==0o700)throw new Error('unexpected fixture directory mode');inspect(path,depth+1);}
            else if(!file.isFile()||file.nlink!==1)throw new Error('unexpected fixture file identity');
            else if(ownershipObservation){const copy=join(ownershipObservation.artifactRoot,`fixture-${reportNonce}-${entries}`);copyFileSync(path,copy,1);fixtureCleanup.artifacts.push(artifactIdentity(copy));}
          }
        };
        if(fullStartupFixture)fixtureCleanup.reason='preserve full startup fixture for explicit writer, lease and residue validation';
        else try{inspect(fixtureRoot);}catch(error){fixtureCleanup.reason=String(error);}
        if (!fixtureCleanup.reason) { rmSync(fixtureRoot, { recursive: true }); fixtureCleanup.removed = true; }
      }
    } else fixtureCleanup.reason = "complete owned inventory or process exits are unproven; preserve owned fixture";
  }
}

function blockedRecord({ command, reason, machine, artifact, referenceMachine, result = {} }) {
  return {
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "reference-performance",
    status: "blocked",
    command,
    result: {
      subject: "penguin-tauri-native-app",
      buildProfile: "release",
      referenceMachine: referenceMachine === true,
      machine,
      ...(artifact ? { artifact } : {}),
      ...result,
      blockedReason: reason,
    },
    limitations: [
      reason,
      "This record intentionally contains no §15.7 pass claim.",
      "The run does not prove Windows, external Pulsar, signing, notarization, rollback or SBOM evidence.",
    ],
  };
}

export async function runNativeReleaseReference({
  binary,
  app,
  output,
  reportPort = DEFAULT_REPORT_PORT,
  runs = REQUIRED_COLD_START_RUNS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowShortRun = false,
  readSession = readMacGuiSession,
  spawnProcess = spawn,
  ownershipControls,
  m2Freeze,
  fullStartupFixtures,
  fullStartupFixtureHandles,
  executionEntry,
  warmupStartPolicy='immediate',signal,
  // Trusted in-process dependency only; never accepted from CLI/JSON inputs.
  runAppOnce = runNativeAppOnce,
} = {}) {
  // Batch creator owns every supplied ORIGINAL loopback handle, including
  // fixtures not reached after preflight or an earlier native failure.
  const drainBrokerFixtures=async()=>{
    const receipts=[];
    for(const handle of fullStartupFixtureHandles??[]){
      try{const {closeNormalAppBrokerFixture}=await import('./broker-phase-e-normal-fixture.mjs');receipts.push(await closeNormalAppBrokerFixture(handle));}
      catch(error){receipts.push({closed:false,reason:String(error)});}
    }
    return receipts;
  };
  const sourceRoot=resolve(import.meta.dirname,'..');
  const launch = launchTarget({ binary, app });
  let executionEntryBinding;
  if(executionEntry){const {normalAppFormalEntryBinding}=await import('./broker-phase-e-normal-entry.mjs');executionEntryBinding=normalAppFormalEntryBinding(executionEntry,fullStartupFixtures,fullStartupFixtureHandles);if(JSON.stringify(executionEntryBinding.request.app)!==JSON.stringify(app)||executionEntryBinding.request.output!==output||executionEntryBinding.request.runs!==runs||executionEntryBinding.request.m2Freeze!==m2Freeze||executionEntryBinding.request.ownershipControls!==ownershipControls||(executionEntryBinding.request.warmupStartPolicy??'immediate')!==warmupStartPolicy)throw new TypeError('original formal entry options differ');}
  const command = executionEntryBinding?executionEntryBinding.actualArgv.map(value=>JSON.stringify(value)).join(' '):launch.launchMode === "launchservices-app"
    ? `rtk node scripts/broker-phase-e-native-run.mjs --app ${launch.appPath} --runs ${runs} --output ${output}`
    : `rtk node scripts/broker-phase-e-native-run.mjs --binary ${binary} --runs ${runs} --output ${output}`;
  const machine = readMacMetadata();
  const readGuiSession = () => {
    try {
      const session = readSession();
      return session && typeof session === "object"
        ? {
            status: session.status,
            ...(typeof session.locked === "boolean" ? { locked: session.locked } : {}),
            ...(typeof session.onConsole === "boolean" ? { onConsole: session.onConsole } : {}),
            ...(typeof session.reason === "string" ? { reason: session.reason } : {}),
          }
        : { status: "blocked", reason: "macOS GUI session preflight returned an invalid result" };
    } catch {
      return { status: "blocked", reason: "macOS GUI session preflight failed" };
    }
  };
  const initialGuiSession = readGuiSession();
  if (initialGuiSession.status !== "pass") {
    const record = blockedRecord({
      command,
      reason: initialGuiSession.reason ?? "macOS GUI session preflight did not pass",
      machine,
      referenceMachine: false,
      result: { guiSession: initialGuiSession },
    });
    mkdirSync(dirname(resolve(output)), { recursive: true });
    if(fullStartupFixtureHandles)record.result.brokerFixtureCleanup=await drainBrokerFixtures();
    if(executionEntryBinding)record.result.executionEntry=executionEntryBinding.evidence;
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, {flag:'wx',mode:0o600});
    return record;
  }
  let artifact;
  let launchBundle = null;
  try {
    artifact = artifactIdentity(launch.executable);
    if (launch.launchMode === "launchservices-app") {
      launchBundle = {
        path: launch.appPath,
        executable: artifact,
        infoPlist: artifactIdentity(join(launch.appPath, "Contents", "Info.plist")),
      };
    }
  } catch (error) {
    const record = blockedRecord({
      command,
      reason: `Release binary is unavailable: ${error.message}`,
      machine,
      referenceMachine: referenceMachineFromMetadata(machine),
      result: { launchMode: launch.launchMode },
    });
    mkdirSync(dirname(resolve(output)), { recursive: true });
    if(fullStartupFixtureHandles)record.result.brokerFixtureCleanup=await drainBrokerFixtures();
    if(executionEntryBinding)record.result.executionEntry=executionEntryBinding.evidence;
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, {flag:'wx',mode:0o600});
    return record;
  }
  if (!referenceMachineFromMetadata(machine)) {
    const record = blockedRecord({
      command,
      reason: "current macOS machine does not match the frozen Apple Silicon/24 GiB reference condition",
      machine,
      artifact,
      referenceMachine: false,
    });
    mkdirSync(dirname(resolve(output)), { recursive: true });
    if(fullStartupFixtureHandles)record.result.brokerFixtureCleanup=await drainBrokerFixtures();
    if(executionEntryBinding)record.result.executionEntry=executionEntryBinding.evidence;
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, {flag:'wx',mode:0o600});
    return record;
  }
  if (runs < REQUIRED_COLD_START_RUNS && !allowShortRun) {
    const record = blockedRecord({
      command,
      reason: `at least ${REQUIRED_COLD_START_RUNS} cold-start runs are required for the frozen p95 reference measurement`,
      machine,
      artifact,
      referenceMachine: true,
    });
    mkdirSync(dirname(resolve(output)), { recursive: true });
    if(fullStartupFixtureHandles)record.result.brokerFixtureCleanup=await drainBrokerFixtures();
    if(executionEntryBinding)record.result.executionEntry=executionEntryBinding.evidence;
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, {flag:'wx',mode:0o600});
    return record;
  }
  if (!allowShortRun || runs >= REQUIRED_COLD_START_RUNS) {
    try {
      const reference=typeof m2Freeze==='string'?artifactIdentity(resolve(m2Freeze)):m2Freeze;
      if(!reference)throw new TypeError('M2 freeze file reference is absent');
      const frozen=JSON.parse(readBoundOwnedBytes(reference,{artifactRoot:dirname(reference.path),maximumBytes:16*1024*1024}));
      const preflight=await captureM2MachineCondition({artifactRoot:dirname(reference.path),sourceInventorySha256:frozen.sourceInventory?.sha256,phase:'launch-preflight',interval:{nonce:randomUUID(),startedAtMs:Date.now()}});
      admitNativeM2Freeze(reference,{sourceRoot,artifactRoot:dirname(reference.path),artifact,launchBundle,machine,preflight});
      if(!Array.isArray(fullStartupFixtures)||fullStartupFixtures.length!==runs)throw new TypeError('M2 requires one checked full-startup fixture per cold run');
      for(const fixture of fullStartupFixtures)validateFullStartupFixture(fixture);
      if(!Array.isArray(fullStartupFixtureHandles)||fullStartupFixtureHandles.length!==runs)throw new TypeError('M2 normal-App runs require original live loopback fixture handles');
      const {normalAppBrokerFixtureBinding,validateNormalAppBrokerSeed}=await import('./broker-phase-e-normal-fixture.mjs');
      const {validateNormalAppFixturePairs}=await import('./broker-phase-e-normal-entry.mjs');
      validateNormalAppFixturePairs(fullStartupFixtures,fullStartupFixtureHandles,runs);
      if(!executionEntryBinding)throw new TypeError('formal normal App batch requires ORIGINAL same-process source/argv entry');
      if(new Set(fullStartupFixtures.map(f=>f.root)).size!==runs)throw new TypeError('M2 cold fixtures must have distinct owned roots');
    } catch(error) {
    const record=blockedRecord({command,machine,artifact,referenceMachine:true,
      reason:'M2 source/config/build/workload/overhead and native Release/security candidate freeze rejected: '+String(error),
      result:{launchMode:launch.launchMode,formalBatchEntry:'blocked-M2-freeze'}});
    mkdirSync(dirname(resolve(output)),{recursive:true});
    if(fullStartupFixtureHandles)record.result.brokerFixtureCleanup=await drainBrokerFixtures();
    if(executionEntryBinding)record.result.executionEntry=executionEntryBinding.evidence;
    writeFileSync(resolve(output),`${JSON.stringify(record,null,2)}\n`,{flag:'wx',mode:0o600});
    return record;
    }
  }

  const collector = createReportCollector(reportPort);
  const reportFiles = [];
  let reportFile = join(tmpdir(), `penguin-phase-e-native-${randomUUID()}.jsonl`);
  let ownershipObservation;
  let ownershipSetup;
  let errorStateRootPid = null;
  let terminalRecord;
  let parallelControls;
  let nativeOwnershipPacket;
  const rawRuns = [];
  let serverStarted = false;
  const outputPath = resolve(output);
  mkdirSync(dirname(outputPath), { recursive: true });
  // Reserve the exact result before compiling observers or launching an App.
  // Holding the descriptor prevents a later path substitution from overwriting
  // an earlier failure or another file.
  const outputFd = openSync(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const reservedOutput = fstatSync(outputFd);
  let rawSamplesPath;
  const preserveRawRuns = () => {
    if (rawSamplesPath) return rawSamplesPath;
    const path = `${outputPath}.raw-${randomUUID()}.json`;
    writeFileSync(path, `${JSON.stringify(rawRuns, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    rawSamplesPath = artifactIdentity(path);
    return rawSamplesPath;
  };
  try {
    if (ownershipControls) {
      const reference=typeof ownershipControls==='string' ? artifactIdentity(resolve(ownershipControls)) : ownershipControls;
      parallelControls=readNativeCandidateJson(reference,{sourceRoot});
      verifyNativeOwnedParallel(parallelControls,{sourceRoot,artifact});
    }
    if (launch.launchMode === "launchservices-app") {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      const artifactRoot = mkdtempSync(join(dirname(resolve(output)), "owned-xpc-"));
      const sourcePath = resolve(import.meta.dirname, "broker-phase-e-public-process-probe.c");
      const frozenSource = join(artifactRoot, "public-process-probe.c");
      copyFileSync(sourcePath, frozenSource, 1);
      const probePath = join(artifactRoot, "public-process-probe");
      const compiler = await recordOwnedObservation(["/usr/bin/xcrun", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
        frozenSource, "-o", probePath], { artifactRoot });
      ownershipSetup = { artifactRoot, compiler: compiler.reference, source: artifactIdentity(frozenSource) };
      if (compiler.raw.exitCode !== 0 || compiler.raw.timedOut || compiler.raw.observerCleanup?.status !== "pass") {
        throw new Error("owned public process observer compilation/cleanup did not pass");
      }
      ownershipSetup.probe = artifactIdentity(probePath);
      ownershipSetup.helperInputs = NATIVE_OWNERSHIP_HELPERS.map(name => artifactIdentity(join(sourceRoot, name)));
      ownershipObservation = { artifactRoot, probePath, sourceRoot };
    }
    await collector.listen();
    serverStarted = true;
    for (let index = 0; index < runs; index += 1) {
      reportFile = join(tmpdir(), `penguin-phase-e-native-${randomUUID()}.jsonl`);
      reportFiles.push(reportFile);
      const guiSession = readGuiSession();
      if (guiSession.status !== "pass") {
        const error = new Error(guiSession.reason ?? "macOS GUI session preflight did not pass");
        error.guiSession = guiSession;
        throw error;
      }
      rawRuns.push(await runAppOnce({
        binary: launch.executable,
        appPath: launch.appPath,
        launchMode: launch.launchMode,
        collector,
        reportFile,
        timeoutMs,
        spawnProcess,
        ownershipObservation,
        fullStartupFixture:fullStartupFixtures?.[index],
        brokerFixtureHandle:fullStartupFixtureHandles?.[index],
        warmupStartPolicy,signal,
      }));
    }
    if (!parallelControls) throw new Error('current verified owned parallel controls are required to produce a v2 native ownership packet');
    nativeOwnershipPacket=writeNativeOwnedSeriesPacket({sourceRoot,rawRuns,ownershipSetup,artifact,launchBundle,parallel:parallelControls});
    const { uiRuns, coldStartSamples, metricSampleCounts, processSamples, processEvidence, longTaskApi, mainThreadStallApi } = deriveNativeReferenceEvidence(rawRuns);
    const record = buildNativeReferenceRecord({
      rawRuns,sourceRoot,processOwnershipEvidence:nativeOwnershipPacket.evidence,
      uiRuns,
      coldStartSamples,
      metricSampleCounts,
      processSamples,
      buildProfile: "release",
      referenceMachine: true,
      dataSource: "fixture",
      uiEvidenceSource: "tauri-webview",
      command,
      machine,
      artifact,
      processEvidence,
      nativeReportChannel: rawRuns.every((run) => run.nativeReportChannel === "tauri-ipc-file")
        ? "tauri-ipc-file"
        : "http-collector",
      longTaskApi,
      ...(mainThreadStallApi ? { mainThreadStallApi } : {}),
      readyTimestampSource: "runner-observed",
      launchMode: launch.launchMode,
      processOwnershipScope: nativeOwnershipPacket.verification.scope,
      launchBundle,
      limitations: [
        `The reference run used ${runs} cold starts and ${uiRuns.length} native UI samples.`,
        "The fixture uses one connection and 1,000 deterministic Topic names; it does not connect to external Pulsar.",
        ...(longTaskApi !== "available"
          ? ["The WebView did not expose PerformanceObserver longtask; the accepted requestAnimationFrame frame-gap fallback is recorded as a separate main-thread stall metric."]
          : []),
        ...(rawRuns.some((run) => run.exitCheck.status !== "pass")
          ? ["At least one owned process-tree exit check did not pass."]
          : []),
      ],
    });
    record.result.rawSamplesPath = preserveRawRuns();
    if (allowShortRun && runs < REQUIRED_COLD_START_RUNS) {
      record.status = "blocked";
      record.result.blockedReason = `short smoke run: ${runs}/${REQUIRED_COLD_START_RUNS} cold starts; not reference evidence`;
      record.limitations.push("Short smoke runs are harness validation only and cannot satisfy the frozen cold-start p95 evidence requirement.");
    }
    mkdirSync(dirname(resolve(output)), { recursive: true });
    terminalRecord = record;
    return record;
  } catch (error) {
    errorStateRootPid = error?.nativeObservation?.processRootPid ?? null;
    const blockedResult = {
      rawRunCount: rawRuns.length,
      longTaskApi: rawRuns.length > 0 && rawRuns.every((run) => run.finalMessage.result?.longTaskApi === "available")
        ? "available"
        : "unavailable",
      ...(rawRuns.length > 0 && rawRuns.every((run) => run.finalMessage.result?.mainThreadStallApi === "request-animation-frame-gap")
        ? { mainThreadStallApi: "request-animation-frame-gap" }
        : {}),
      launchMode: launch.launchMode,
      processOwnershipScope: launch.launchMode === "launchservices-app"
        ? (nativeOwnershipPacket ? nativeOwnershipPacket.verification.scope : "tauri-app-plus-webkit-xpc-snapshots-only")
        : "bare-binary-root-ppid-descendants-only",
      ...(launchBundle ? { launchBundle } : {}),
      ...(ownershipSetup ? { ownershipSetup } : {}),
      ...(nativeOwnershipPacket ? { processOwnershipEvidence:nativeOwnershipPacket.evidence,
        ownershipContentVerification:nativeOwnershipPacket.verification } : {}),
      collectorMessages: collector.snapshot(),
      fileMessages: readReportFileMessages(reportFile),
      reportFile,
      ...(rawRuns.length > 0
        ? {
            runDiagnostics: rawRuns.map((run) => ({
              readyAtMs: run.readyAtMs,
              finalAtMs: run.finalAtMs,
              sampleCount: run.samples.length,
              ...(run.preauthSamples?{preauthSampleCount:run.preauthSamples.count,preauthSamples:run.preauthSamples,humanWait:run.humanWait}:{}),
              lastSample: run.samples.at(-1) ?? null,
              reportChannel: run.nativeReportChannel,
              exitCheck: run.exitCheck,
            })),
          }
        : {}),
      ...(error?.nativeObservation ? { nativeObservation: error.nativeObservation } : {}),
      ...(error?.guiSession ? { guiSession: error.guiSession } : {}),
    };
    if (rawRuns.length > 0) {
      blockedResult.rawSamplesPath = preserveRawRuns();
    }
    const record = blockedRecord({
      command,
      reason: `native Release harness execution was blocked: ${error.message}`,
      machine,
      artifact,
      referenceMachine: referenceMachineFromMetadata(machine),
      result: blockedResult,
    });
    mkdirSync(dirname(resolve(output)), { recursive: true });
    terminalRecord = record;
    return record;
  } finally {
    try {
      if (serverStarted) await collector.close();
      if(fullStartupFixtureHandles&&terminalRecord)terminalRecord.result.brokerFixtureCleanup=await drainBrokerFixtures();
      if (ownershipSetup?.artifactRoot) {
        ownershipSetup.reportArtifacts = [...rawRuns.map(run=>run.reportArtifact),terminalRecord?.result.nativeObservation?.reportArtifact].filter(Boolean);
      }
      // Only remove reports after every launched fixture root is known to have
      // exited; preserve a failed live fixture's last report for diagnosis.
      const failedPid = errorStateRootPid;
      const failedObservation = terminalRecord?.result.nativeObservation;
      const failedCleanupProven = !failedObservation || failedObservation.fixtureCleanup?.removed;
      if (failedCleanupProven && (!failedPid || !processAlive(failedPid)) && rawRuns.every(run => run.fixtureCleanup.removed && !processAlive(run.processRootPid))) {
        for (const path of reportFiles) rmSync(path);
      }
      if (terminalRecord) {
        if(executionEntryBinding)terminalRecord.result.executionEntry=executionEntryBinding.evidence;
        if (ownershipSetup) terminalRecord.result.ownershipSetup = ownershipSetup;
        const unchanged = stat => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
          stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600 && stat.size === 0 &&
          ['ino', 'dev', 'mtimeMs', 'ctimeMs'].every(key => stat[key] === reservedOutput[key]);
        if (!unchanged(fstatSync(outputFd)) || !unchanged(lstatSync(outputPath))) {
          throw new Error('reserved native result was modified or replaced; preserve existing evidence');
        }
        writeFileSync(outputFd, `${JSON.stringify(terminalRecord, null, 2)}\n`);
        const current = lstatSync(outputPath), written = fstatSync(outputFd);
        if (current.isSymbolicLink() || current.ino !== written.ino || current.dev !== written.dev || current.nlink !== 1) {
          throw new Error('native result path changed while writing the reserved evidence');
        }
      }
    } finally { closeSync(outputFd); }
  }
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    args[key] = argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[++index] : true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let fullStartupFixtures;
  if(typeof args['full-startup-contexts']==='string'){
    const file=checkedStartupFile(resolve(args['full-startup-contexts']),{privateFile:true,maxBytes:16*1024*1024});
    fullStartupFixtures=JSON.parse(readFileSync(file.path,'utf8')).fixtures;
    if(JSON.stringify(checkedStartupFile(file.path,{privateFile:true,maxBytes:16*1024*1024}))!==JSON.stringify(file))throw new Error('full startup contexts changed while read');
  }
  if ((typeof args.binary !== "string" && typeof args.app !== "string") || typeof args.output !== "string") {
    process.stderr.write("usage: node scripts/broker-phase-e-native-run.mjs (--binary <release-binary> | --app <release-app>) --output <evidence.json> [--runs 20] [--allow-short-run] [--ownership-controls <current-controls.json>]\n");
    process.exitCode = 2;
    return;
  }
  const record = await runNativeReleaseReference({
    binary: args.binary,
    app: args.app,
    output: args.output,
    reportPort: args.port ? Number(args.port) : DEFAULT_REPORT_PORT,
    runs: args.runs ? Number(args.runs) : REQUIRED_COLD_START_RUNS,
    timeoutMs: args["timeout-ms"] ? Number(args["timeout-ms"]) : DEFAULT_TIMEOUT_MS,
    allowShortRun: args["allow-short-run"] === true,
    ownershipControls: args["ownership-controls"],
    m2Freeze:args['m2-freeze'],
    fullStartupFixtures,
  });
  process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  if (record.status !== "pass") process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
