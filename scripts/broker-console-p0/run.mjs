// scripts/broker-console-p0/run.mjs
import { writeFile } from "node:fs/promises";
import { createRunId, prepareEvidenceDir, runWithScratch, detectContainer, ADMIN } from "./harness.mjs";
import { adminProbes } from "./probes-admin.mjs";
import { loadOptional } from "./load-optional.mjs";

const loaders = [
  async () => adminProbes,
  () => loadOptional("probes-messages.mjs", "messageProbes"),
  () => loadOptional("probes-schema.mjs", "schemaProbes"),
];

const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const only = onlyArg ? new Set(onlyArg.slice(7).split(",")) : null;

const runId = createRunId();
const evidenceDir = await prepareEvidenceDir(runId);
const startedAt = new Date().toISOString();
const brokerVersion = await (await fetch(`${ADMIN}/admin/v2/brokers/version`)).text();
const probes = (await Promise.all(loaders.map((l) => l()))).flat().filter((p) => !only || only.has(p.id));

const results = await runWithScratch(runId, evidenceDir, async (ctx) => {
  ctx.container = await detectContainer();
  const out = [];
  for (const p of probes) {
    try {
      out.push(await p.run(ctx));
    } catch (err) {
      out.push({ id: p.id, verdict: "blocked", summary: `probe threw: ${err.message}`, evidence: [] });
    }
    console.log(`${out.at(-1).id} ${out.at(-1).verdict} — ${out.at(-1).summary}`);
  }
  // The per-request log is admin-log.jsonl (appended by admin()); no duplicate full-log file.
  return out;
});

const doc = { runId, startedAt, finishedAt: new Date().toISOString(), brokerVersion, results };
await writeFile(`${evidenceDir}/results.json`, JSON.stringify(doc, null, 2));
console.log(`evidence: ${evidenceDir}`);
