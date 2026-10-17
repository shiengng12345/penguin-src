// scripts/broker-console-p0/sweep-orphans.mjs
// Removes Phase 0 scratch namespaces left behind by a run that was killed (SIGINT/SIGKILL)
// before its own cleanup ran. Final review M9 / ruling R19.
//
//   node scripts/broker-console-p0/sweep-orphans.mjs           # dry run: list candidates only
//   node scripts/broker-console-p0/sweep-orphans.mjs --apply   # delete them
//
// Only namespaces named exactly like a Phase 0 or Phase 1 scratch namespace are candidates:
//   public/penguin-p0-<pid>-<ms>             (Node harness)
//   public/penguin-p0-rs-<tag>-<pid>-<ms>    (Rust live probes)
//   public/penguin-p1-rs-<tag>-<pid>-<ms>    (Phase 1 Rust live suites)
// and only when <pid> is not a live local process (a running probe owns its namespace).
// Deletion reuses the guarded harness cleanup (runWithScratchWith), so every call passes the
// same scratch guard as a normal run, and each sweep keeps its own admin-log.jsonl.
import { pathToFileURL } from "node:url";
import { admin, prepareEvidenceDir, runWithScratchWith } from "./harness.mjs";

export const ORPHAN_RE = /^public\/penguin-p0-((?:rs-[a-z0-9]+-)?(\d+)-(\d{13}))$/;
// Phase 1 Rust live suites (`tests/support/scratch.rs`): public/penguin-p1-rs-<tag>-<pid>-<ms>,
// <tag> ASCII alphanumeric (review m6).
// Its runId keeps the `p1-` so sweep evidence directories never collide with Phase 0's.
export const P1_ORPHAN_RE = /^public\/penguin-(p1-rs-[A-Za-z0-9]+-(\d+)-(\d{13}))$/;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// Pure: which listed namespaces are orphaned Phase 0 / Phase 1 scratch namespaces?
export function orphanCandidates(namespaces, isAlive = pidAlive) {
  const out = [];
  for (const ns of namespaces) {
    const m = ORPHAN_RE.exec(ns) ?? P1_ORPHAN_RE.exec(ns);
    if (!m) continue;
    const pid = Number(m[2]);
    if (isAlive(pid)) continue;
    out.push({ ns, runId: m[1], pid, startedMs: Number(m[3]) });
  }
  return out;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const probeCtx = { ns: "public/penguin-p0-sweep-0", log: [] };
  const list = await admin(probeCtx, "GET", "/admin/v2/namespaces/public");
  if (list.status !== 200 || !Array.isArray(list.json)) throw new Error(`namespace listing failed: HTTP ${list.status}`);
  const candidates = orphanCandidates(list.json);
  console.log(`namespaces: ${JSON.stringify(list.json)}`);
  console.log(`orphan candidates: ${JSON.stringify(candidates.map((c) => c.ns))}`);
  if (!apply || candidates.length === 0) {
    if (!apply && candidates.length) console.log("dry run: pass --apply to delete them");
    return;
  }
  for (const c of candidates) {
    const dir = await prepareEvidenceDir(`sweep-${c.runId}`);
    // The namespace already exists: skip the harness's create PUT, run only its cleanup path.
    const fn = (ctx, m, p, o) => (m === "PUT" && p === `/admin/v2/namespaces/${ctx.ns}`)
      ? Promise.resolve({ status: 204, text: "", json: null })
      : admin(ctx, m, p, o);
    await runWithScratchWith(fn, c.runId, dir, async () => null, { ns: c.ns });
    console.log(`removed ${c.ns} (log: ${dir}/admin-log.jsonl)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
