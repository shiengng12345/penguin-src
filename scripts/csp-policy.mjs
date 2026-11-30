// The release CSP check for src-tauri/tauri.conf.json (tests/security-performance.test.mjs).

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
  // No <base> rewrite, no form posting anywhere, no plugins: nothing injected can redirect or carry data out.
  "base-uri": new Set(["'none'"]),
  "form-action": new Set(["'none'"]),
  "object-src": new Set(["'none'"]),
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
