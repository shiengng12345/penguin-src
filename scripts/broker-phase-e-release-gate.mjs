import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function addFinding(findings, code, status, message) {
  findings.push({ code, status, message });
}

const RELEASE_CSP_ALLOWLIST = Object.freeze({
  "default-src": new Set(["'self'"]),
  "script-src": new Set(["'self'"]),
  "style-src": new Set(["'self'"]),
  "img-src": new Set(["'self'", "asset:", "data:", "blob:"]),
  "font-src": new Set(["'self'", "data:"]),
  "connect-src": new Set(["'self'", "ipc:", "http://ipc.localhost", "https://www.google.com", "https://raw.githubusercontent.com"]),
  "frame-src": new Set(["'none'"]),
});

export function parseCsp(csp) {
  if (typeof csp !== "string" || csp.trim() === "") throw new TypeError("CSP must be a non-empty string");
  const directives = Object.create(null);
  for (const clause of csp.split(";")) {
    const tokens = clause.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const [name, ...sources] = tokens;
    directives[name] = [...new Set([...(directives[name] ?? []), ...sources])];
  }
  return directives;
}

export function evaluateCspPolicy(csp, { mode = "release" } = {}) {
  const directives = parseCsp(csp);
  const findings = [];
  const script = directives["script-src"] ?? directives["default-src"] ?? [];
  const connect = directives["connect-src"] ?? directives["default-src"] ?? [];
  const frame = directives["frame-src"] ?? directives["default-src"] ?? [];
  const image = directives["img-src"] ?? directives["default-src"] ?? [];

  if (!connect.includes("'self'") || !connect.includes("ipc:")) {
    addFinding(findings, "missing-required-connect", "blocked", "CSP must retain self and Tauri IPC connectivity");
  }
  if (script.includes("'unsafe-inline'")) {
    addFinding(findings, "unsafe-inline-script", "blocked", "inline scripts are allowed");
  }
  if (script.includes("'unsafe-eval'")) {
    addFinding(findings, "unsafe-eval-script", "blocked", "eval-like scripts are allowed");
  }
  if (connect.includes("http:") || connect.includes("https:")) {
    addFinding(findings, "broad-connect-network", "blocked", "connect-src allows every HTTP(S) origin");
  }
  if (frame.some((source) => ["http:", "https:", "data:", "blob:"].includes(source))) {
    addFinding(findings, "broad-frame-source", "blocked", "frame-src allows broad remote or opaque origins");
  }
  if (image.some((source) => ["http:", "https:"].includes(source))) {
    addFinding(findings, "broad-img-source", "blocked", "img-src allows every HTTP(S) origin");
  }
  if (mode === "release") {
    const knownDirectives = new Set(Object.keys(RELEASE_CSP_ALLOWLIST));
    for (const directive of Object.keys(directives)) {
      if (!knownDirectives.has(directive)) {
        addFinding(findings, "release-unknown-directive", "blocked", `${directive} is not part of the frozen release CSP directive allowlist`);
      }
    }
    for (const directive of Object.keys(RELEASE_CSP_ALLOWLIST)) {
      if (!Array.isArray(directives[directive])) {
        addFinding(findings, "missing-release-directive", "blocked", `${directive} is required in the release CSP`);
        continue;
      }
      const allowed = RELEASE_CSP_ALLOWLIST[directive];
      for (const source of directives[directive]) {
        if (!allowed.has(source)) {
          const code = source === "blob:" && directive === "script-src"
            ? "release-opaque-script"
            : /^(?:https?:\/\/localhost|https?:\/\/127\.0\.0\.1|ws:|wss:)/u.test(source)
              ? "release-dev-origin"
              : directive === "style-src" && source === "'unsafe-inline'"
                ? "unsafe-inline-style"
                : `release-${directive}-source`;
          addFinding(findings, code, "blocked", `${directive} contains a source outside the frozen release allowlist: ${source}`);
        }
      }
    }
  }
  return {
    status: findings.some((finding) => finding.status === "blocked") ? "blocked" : "pass",
    mode,
    directives,
    findings,
  };
}

function extractCargoVersion(cargoManifest) {
  if (cargoManifest && typeof cargoManifest === "object") return cargoManifest.package?.version;
  if (typeof cargoManifest !== "string") return undefined;
  const packageSection = cargoManifest.match(/\[package\]([\s\S]*?)(?=\n\[|$)/)?.[1] ?? "";
  return packageSection.match(/^version\s*=\s*["']([^"']+)["']/m)?.[1];
}

function isPlaceholderVersion(version) {
  return typeof version !== "string" || version.trim() === "" || version === "0.0.0";
}

function requireExplicitVersion(version, label) {
  if (isPlaceholderVersion(version)) throw new Error(`${label} has a placeholder version`);
  return version;
}

function sourceFileIdentity(path) {
  const absolutePath = resolve(path);
  const bytes = readFileSync(absolutePath);
  return {
    path: absolutePath,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function validateReleaseConfiguration({
  tauriConfig,
  cargoManifest,
  packageJson,
  signingEvidence,
  rollbackEvidence,
  requireReleaseEvidence = true,
}) {
  if (!tauriConfig || typeof tauriConfig !== "object") throw new TypeError("tauriConfig is required");
  if (!packageJson || typeof packageJson !== "object") throw new TypeError("packageJson is required");

  const versions = {
    package: requireExplicitVersion(packageJson.version, "package version"),
    tauri: requireExplicitVersion(tauriConfig.version, "Tauri version"),
    cargo: requireExplicitVersion(extractCargoVersion(cargoManifest), "Cargo version"),
  };
  if (new Set(Object.values(versions)).size !== 1) {
    throw new Error(`application versions are inconsistent: ${JSON.stringify(versions)}`);
  }

  const targets = tauriConfig.bundle?.targets;
  if (
    !Array.isArray(targets) ||
    targets.length === 0 ||
    !targets.every((target) => typeof target === "string" && target.trim() !== "") ||
    targets.includes("all")
  ) {
    throw new Error("explicit bundle targets are required");
  }

  const updater = tauriConfig.plugins?.updater;
  if (!updater || typeof updater !== "object") throw new Error("updater metadata is required");
  if (typeof updater.pubkey !== "string" || updater.pubkey.trim() === "") {
    throw new Error("updater public key is required");
  }
  if (
    !Array.isArray(updater.endpoints) ||
    updater.endpoints.length === 0 ||
    !updater.endpoints.every((endpoint) => typeof endpoint === "string" && endpoint.startsWith("https://"))
  ) {
    throw new Error("updater endpoints must be explicit HTTPS URLs");
  }

  const findings = [];
  const cargoText = typeof cargoManifest === "string" ? cargoManifest : "";
  if (!/^\[profile\.release\]/m.test(cargoText)) {
    addFinding(findings, "missing-release-profile", "blocked", "Cargo release profile is not frozen");
  }
  if (requireReleaseEvidence) {
    if (!signingEvidence || signingEvidence.status !== "pass") {
      addFinding(findings, "signing-evidence-not-run", "blocked", "artifact signing/notarization evidence is not available");
    }
    if (!rollbackEvidence || rollbackEvidence.status !== "pass") {
      addFinding(findings, "rollback-evidence-not-run", "blocked", "upgrade rollback evidence is not available");
    }
  }

  return {
    status: findings.some((finding) => finding.status === "blocked") ? "blocked" : "pass",
    versions,
    targets: [...targets],
    updater: {
      endpoints: [...updater.endpoints],
      hasPublicKey: true,
    },
    findings,
  };
}

export function buildArtifactManifest({ artifacts, version, target, sourceIdentity, buildProfile, nativeHarness, buildInputs }) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) throw new TypeError("artifacts must be a non-empty explicit file list");
  if (isPlaceholderVersion(version)) throw new TypeError("artifact version must be explicit");
  if (typeof target !== "string" || target.trim() === "") throw new TypeError("artifact target is required");
  if (typeof sourceIdentity !== "string" || sourceIdentity.trim() === "") throw new TypeError("sourceIdentity is required");

  const entries = artifacts.map((artifact) => {
    const path = resolve(artifact?.path ?? "");
    let stats;
    try {
      stats = statSync(path);
    } catch {
      throw new Error(`artifact file does not exist: ${path}`);
    }
    if (!stats.isFile()) throw new Error(`artifact file is not regular: ${path}`);
    const bytes = readFileSync(path);
    return {
      path,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });

  const manifest = {
    schemaVersion: "phase-e-artifact-v1",
    version,
    target,
    sourceIdentity,
    artifacts: entries.sort((left, right) => left.path.localeCompare(right.path)),
  };
  if (buildProfile !== undefined) manifest.buildProfile = buildProfile;
  if (nativeHarness !== undefined) manifest.nativeHarness = nativeHarness;
  if (buildInputs !== undefined) manifest.buildInputs = buildInputs;
  return manifest;
}

export function validateReleaseEvidence({
  artifactManifest,
  compatibility,
  upgrade,
  rollback,
  sbom,
  signing,
}) {
  const findings = [];
  if (
    !artifactManifest ||
    artifactManifest.schemaVersion !== "phase-e-artifact-v1" ||
    !Array.isArray(artifactManifest.artifacts) ||
    artifactManifest.artifacts.length === 0 ||
    !artifactManifest.artifacts.every((artifact) => typeof artifact.sha256 === "string" && artifact.sha256.length === 64)
  ) {
    addFinding(findings, "artifact-manifest", "blocked", "artifact manifest is missing or has no verified SHA-256 entries");
  }
  for (const [code, evidence, message] of [
    ["compatibility", compatibility, "target OS/Broker/SDK compatibility matrix is not passing"],
    ["upgrade", upgrade, "N-1/N-2 upgrade evidence is not passing"],
    ["rollback", rollback, "rollback evidence is not passing"],
    ["sbom", sbom, "SBOM evidence is not passing"],
    ["signing", signing, "signing/notarization evidence is not passing"],
  ]) {
    if (!evidence || evidence.status !== "pass") addFinding(findings, code, "blocked", message);
  }
  return {
    status: findings.length === 0 ? "pass" : "blocked",
    findings,
  };
}

export function runReleaseCheck({
  tauriPath = "src-tauri/tauri.conf.json",
  cargoPath = "src-tauri/Cargo.toml",
  packagePath = "package.json",
} = {}) {
  const tauriConfig = JSON.parse(readFileSync(tauriPath, "utf8"));
  const cargoManifest = readFileSync(cargoPath, "utf8");
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
  const policy = tauriConfig.app?.security?.csp;
  const configuration = validateReleaseConfiguration({
    tauriConfig,
    cargoManifest,
    packageJson,
    requireReleaseEvidence: false,
  });
  return {
    configuration: {
      ...configuration,
      sourceFiles: {
        packageJson: sourceFileIdentity(packagePath),
        tauriConfig: sourceFileIdentity(tauriPath),
        cargoManifest: sourceFileIdentity(cargoPath),
      },
    },
    csp: { ...evaluateCspPolicy(policy, { mode: "release" }), policy },
  };
}

function main() {
  const argumentsAfterSeparator = process.argv.slice(2).filter((argument) => argument !== "--");
  if (argumentsAfterSeparator.some((argument) => argument !== "--check")) {
    throw new Error("release gate accepts only --check; it is read-only");
  }
  const result = runReleaseCheck();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.configuration.status === "blocked" || result.csp.status === "blocked") process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
