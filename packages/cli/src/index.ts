/** The `penguin` command: `call` (one backend RPC), `api-doc` (API documentation previews and their Lark
 * documents) and `version`. Used by the binary and by tests. */
import type { DocumentationSourceAdapter, LarkSectionClient } from "@penguin/api-doc-generator";
import { runApiDocCommand } from "./api-doc-command.js";
import { runCallCommand } from "./call-command.js";
import { LarkCliDocumentClient, type LarkProcessRunner } from "./lark-document-client.js";
import { runtimeIdentity } from "./runtime-identity.js";

export { LarkDocumentBindingStore, type LarkDocumentBinding, type ExplicitBindingInput, type LarkBindingCandidate } from "./api-doc-binding-store.js";

export interface CliDeps {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin?: () => Promise<string>;
  apiDocPreviewRoot?: string;
  apiDocBindingPath?: string;
  /** Where `api-doc generate` reads API facts from; none is built in, so generate says it is not configured. */
  apiDocSourceAdapter?: DocumentationSourceAdapter;
  apiDocLarkClient?: LarkSectionClient;
  larkProcessRunner?: LarkProcessRunner;
}

export const HELP = `penguin — Penguin command line

usage:
  penguin call <package.Service.Method> --env <ENV> [--body <json>] [--json]
  penguin api-doc list|show|diff|export|bind|unbind|sync|draft|repair ... [--json]
  penguin version [--json]
  penguin help`;

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const verb = argv[0];
  const json = argv.includes("--json");
  if (verb === "--version" || verb === "version") {
    const identity = runtimeIdentity();
    deps.out(json ? JSON.stringify(identity) : `${identity.appVersion} (${identity.buildId})`);
    return 0;
  }
  if (verb === "api-doc") {
    return runApiDocCommand(argv.slice(1), {
      cwd: deps.cwd, out: deps.out, err: deps.err, json,
      previewRoot: deps.apiDocPreviewRoot ?? `${deps.cwd}/.penguin/api-docs/previews`,
      sourceAdapter: deps.apiDocSourceAdapter,
      readStdin: deps.readStdin,
      bindingPath: deps.apiDocBindingPath,
      larkClient: deps.apiDocLarkClient ?? (deps.larkProcessRunner ? new LarkCliDocumentClient(deps.larkProcessRunner) : undefined),
    });
  }
  if (verb === "call") {
    try {
      return await runCallCommand(argv.slice(1), { out: deps.out, err: deps.err, json });
    } catch (error) {
      deps.err(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (!verb || verb === "help" || verb === "--help") {
    deps.out(json ? JSON.stringify({ commands: ["call", "api-doc", "version", "help"] }) : HELP);
    return 0;
  }
  deps.err(`unknown command: ${verb}\n\n${HELP}`);
  return 2;
}
