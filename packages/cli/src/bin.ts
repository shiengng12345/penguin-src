#!/usr/bin/env node
import { join } from "node:path";
import { runCli } from "./index.js";
import { createLarkProcessRunner } from "./lark-document-client.js";
import { penguinNotesRoot } from "@penguin/core/node";

runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  out: (line) => process.stdout.write(line + "\n"),
  err: (line) => process.stderr.write(line + "\n"),
  // Existing previews stay where Penguin 2.0.x wrote them.
  apiDocPreviewRoot: process.env.PENGUIN_API_DOC_PREVIEWS ?? join(penguinNotesRoot(), "api-docs", "previews"),
  larkProcessRunner: createLarkProcessRunner(),
})
  // process.exitCode, not process.exit(): exit() drops un-flushed pipe writes and truncates large --json output.
  .then((code) => { process.exitCode = code; })
  .catch((e) => { process.stderr.write(String(e?.stack ?? e) + "\n"); process.exitCode = 1; });
