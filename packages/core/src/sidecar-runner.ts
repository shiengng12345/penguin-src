// Abstraction over how the host runs a Node.js sidecar script. Penguin desktop
// implements this with a Rust command (`node_sidecar_run`), Node consumers
// (MCP server, CLI, CI) with child_process.spawn. Core never reaches for
// either directly — that keeps the protocol clients usable in both
// environments without polyfills.

export interface SidecarOutput {
  stdout: string;
  stderr: string;
  code: number;
}

// The only scripts a sidecar may run. The desktop host sends just the kind;
// Rust embeds both bodies (src-tauri/sidecar-scripts/, emitted from this
// package by scripts/emit-sidecar-scripts.mjs) and refuses anything else.
export type SidecarKind = "grpc-native" | "sdk";

// One sidecar call: the script body and its JSON input, kept apart so the
// input (URL, body, metadata including auth) never lands in a command line.
export interface SidecarScript {
  kind: SidecarKind;
  script: string;
  input: string;
}

// Runs `script` (the body for `kind`) in a fresh `node -` process. The runner
// must deliver both halves over the child's stdin, composed by
// `composeSidecarStdin`; neither may appear in argv or the environment. A
// runner that cannot accept caller code (the desktop) runs its own copy of
// the script for `kind` instead.
export type SidecarRunner = (script: string, input: string, kind: SidecarKind) => Promise<SidecarOutput>;

// The exact bytes a runner writes to `node -`. The generated scripts read
// their input from process.argv[1] and clear it right after parsing.
export function composeSidecarStdin(script: string, input: string): string {
  JSON.parse(input); // reject non-JSON before it reaches a child
  return `process.argv[1] = ${JSON.stringify(input)};\n${script}`;
}

// The only parent variables a sidecar child may see. Everything else (tokens,
// NODE_OPTIONS, npm config pointing elsewhere) is dropped. The gRPC and TLS
// variables keep corporate CA bundles, cipher overrides, tracing and internal
// self-signed endpoints working. The Rust runner in
// src-tauri/src/node_sidecar.rs keeps the same list.
export const SIDECAR_ENV_ALLOWLIST = [
  "HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_TLS_REJECT_UNAUTHORIZED",
  "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "GRPC_SSL_CIPHER_SUITES", "GRPC_TRACE", "GRPC_VERBOSITY",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "grpc_proxy",
] as const;

// Per-call wall clock and per-stream output limits shared by every runner.
export const SIDECAR_DEFAULT_TIMEOUT_MS = 300_000;
export const SIDECAR_OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
