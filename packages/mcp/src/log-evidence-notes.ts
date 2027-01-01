// SLS evidence notes: one Markdown file per target and topic, the file being the only store (no index). Written by
// capture_log_investigation; listed, reviewed and checked by the evidence tools.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { EvidenceClaim, EvidenceGap, EvidenceObservation, EvidenceProvenance, TargetEvidencePacket } from "./log-evidence-correlator.js";
import type { SlsTarget } from "./sls-target-registry.js";

export type EvidenceLifecycle = "draft" | "reviewed" | "verified" | "resolved" | "archived";
const EVIDENCE_TRANSITIONS: Record<EvidenceLifecycle, EvidenceLifecycle[]> = {
  draft: ["reviewed"], reviewed: ["verified"], verified: ["resolved"], resolved: ["archived"], archived: [],
};

export type EvidenceCaptureResult =
  | { status: "created" | "updated" | "duplicate_observed"; targetId: string; topicHash: string; evidenceHash: string; slug: string; path: string; observationCount: number; warnings: string[] }
  | { status: "failed"; targetId: string; topicHash: string; warnings: string[]; reason: string };

export interface EvidenceFileSummary {
  slug: string;
  path: string;
  title: string;
  targetId: string;
  environment: string;
  region: string;
  project: string;
  logstore: string;
  status: EvidenceLifecycle;
  firstSeen?: string;
  lastSeen?: string;
  observationCount: number;
  topicHash?: string;
  evidenceHash?: string;
  sensitive: boolean;
  mcpAccess: string;
}

export interface EvidenceDoctorReport { files: number; malformed: string[]; staleLocks: string[] }

interface EvidenceDocument {
  id: string; title: string; target: SlsTarget; topicHash: string; lastEvidenceHash: string;
  firstSeen: string; lastSeen: string; observationCount: number; status: EvidenceLifecycle;
  slsFacts: EvidenceClaim[]; inferences: EvidenceClaim[]; gaps: EvidenceGap[]; observations: EvidenceObservation[]; evidence: EvidenceProvenance[];
}

interface ParsedNote { title: string; frontmatter: Record<string, unknown>; body: string }

// Minimal frontmatter: `key: value` lines and `- item` lists between leading `---` fences (all the notes need).
function parseFrontmatter(source: string): { data: Record<string, unknown>; body: string } {
  if (!source.startsWith("---")) return { data: {}, body: source };
  const end = source.indexOf("\n---", 3);
  if (end === -1) return { data: {}, body: source };
  const block = source.slice(source.indexOf("\n") + 1, end);
  const body = source.slice(end + 4).replace(/^\r?\n/, "");
  const data: Record<string, unknown> = {};
  const scalar = (raw: string): unknown => {
    const value = raw.trim().replace(/^["']|["']$/g, "");
    if (value === "null" || value === "~") return null;
    if (value === "true") return true;
    if (value === "false") return false;
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(value)) return Number(value);
    if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1).split(",").map((item) => scalar(item)).filter((item) => item !== "");
    return value;
  };
  const lines = block.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const m = lines[index].match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m) continue;
    if (!m[2].trim()) {
      const items: unknown[] = [];
      let cursor = index + 1;
      while (cursor < lines.length) {
        const item = lines[cursor].match(/^\s+-\s+(.*)$/);
        if (!item) break;
        items.push(scalar(item[1]));
        cursor += 1;
      }
      if (items.length) { data[m[1]] = items; index = cursor - 1; continue; }
    }
    data[m[1]] = scalar(m[2]);
  }
  return { data, body };
}

export function parseNote(path: string, source: string): ParsedNote {
  const { data, body } = parseFrontmatter(source);
  const h1 = body.match(/^#\s+(.+)$/m);
  return { title: String(data.title ?? h1?.[1] ?? basename(path).replace(/\.md$/i, "")).trim(), frontmatter: data, body };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function sha(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function safeSlug(targetId: string, topicHash: string): string { return `evidence-${targetId.replace(/[^a-zA-Z0-9_-]+/g, "-")}-${topicHash.slice(0, 16)}`; }

export function evidenceHash(packet: TargetEvidencePacket): string {
  return sha({ target: packet.target, facts: [packet.slsFacts, packet.inferences], gaps: packet.gaps, observations: packet.observations });
}

function parseExisting(source: string): { frontmatter: Record<string, string>; observations: EvidenceObservation[]; evidenceHash?: string; count: number } {
  const parsed = parseNote("evidence.md", source);
  const frontmatter: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.frontmatter)) frontmatter[key] = String(value);
  const observations: EvidenceObservation[] = [];
  for (const match of parsed.body.matchAll(/### Observation\s+([^\n]+)\n```json\n([\s\S]*?)\n```/g)) {
    try { observations.push(JSON.parse(match[2]) as EvidenceObservation); } catch { /* keep malformed historical body readable */ }
  }
  return { frontmatter, observations, evidenceHash: frontmatter.evidence_hash, count: Number(frontmatter.observation_count ?? observations.length) || 0 };
}

function mergeEvidenceDocument(existingSource: string | null, packet: TargetEvidencePacket, now: string): EvidenceDocument {
  const hash = evidenceHash(packet);
  const current = existingSource ? parseExisting(existingSource) : null;
  const priorObservations = current?.observations ?? [];
  const duplicate = current?.evidenceHash === hash;
  const observations = duplicate ? priorObservations : [...priorObservations, ...packet.observations.filter((candidate) => !priorObservations.some((prior) => prior.observationId === candidate.observationId))];
  return {
    id: current?.frontmatter.id ?? `evidence_${randomUUID()}`,
    title: current?.frontmatter.title ?? `Evidence ${packet.target.targetId} ${packet.topicHash.slice(0, 8)}`,
    target: packet.target,
    topicHash: packet.topicHash,
    lastEvidenceHash: hash,
    firstSeen: current?.frontmatter.first_seen ?? now,
    lastSeen: now,
    observationCount: (current?.count ?? 0) + packet.observations.length,
    status: (current?.frontmatter.status as EvidenceLifecycle | undefined) ?? "draft",
    slsFacts: packet.slsFacts, inferences: packet.inferences, gaps: packet.gaps, observations, evidence: packet.evidence,
  };
}

function renderEvidenceMarkdown(document: EvidenceDocument): string {
  const f = document.target;
  const frontmatter = [
    `id: ${document.id}`, `title: ${document.title}`, "type: evidence", `status: ${document.status}`,
    `target_id: ${f.targetId}`, `environment: ${f.environment}`, `region: ${f.regionId}`, `project: ${f.project}`, `logstore: ${f.logstore}`,
    `topic_hash: ${document.topicHash}`, `evidence_hash: ${document.lastEvidenceHash}`, `first_seen: ${document.firstSeen}`, `last_seen: ${document.lastSeen}`, `observation_count: ${document.observationCount}`,
    "sensitive: true", "mcp_access: allowed",
  ].join("\n");
  const claims = (title: string, items: EvidenceClaim[]) => [`## ${title}`, ...(items.length ? items.map((item) => `- ${item.statement} [evidence: ${item.evidenceIds.join(", ")}]`) : ["_(none)_"]), ""];
  const fence = "```";
  const observations = ["## Observations", ...(document.observations.length ? document.observations.map((observation) => `### Observation ${observation.observationId}\n${fence}json\n${JSON.stringify(observation, null, 2)}\n${fence}`) : ["_(none)_"]), ""];
  const gaps = ["## Evidence Gaps", ...(document.gaps.length ? document.gaps.map((gap) => `- **${gap.code}**: ${gap.message}`) : ["_(none)_"]), ""];
  return `---\n${frontmatter}\n---\n\n# ${document.title}\n\n## Scope\n- target: ${f.targetId}\n- environment: ${f.environment}\n- region: ${f.regionId}\n- project: ${f.project}\n- logstore: ${f.logstore}\n\n${claims("Verified SLS Facts", document.slsFacts).join("\n")}${claims("Inferences", document.inferences).join("\n")}${gaps.join("\n")}\n${observations.join("\n")}Related evidence: ${document.evidence.map((item) => item.evidenceId).join(", ")}\n`;
}

/** Write (or merge into) the target's note, atomically and under a per-note lock. Never throws: a failure is a result. */
export function upsertEvidenceNote(notesDir: string, packet: TargetEvidencePacket, now = new Date()): EvidenceCaptureResult {
  const hash = evidenceHash(packet);
  const slug = safeSlug(packet.target.targetId, packet.topicHash);
  const path = join(notesDir, `${slug}.md`);
  const lockPath = join(notesDir, `${slug}.lock`);
  let lockFd: number | undefined;
  try {
    mkdirSync(notesDir, { recursive: true });
    lockFd = openSync(lockPath, "wx", 0o600);
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    const existingSource = existsSync(path) ? readFileSync(path, "utf8") : null;
    const existingHash = existingSource ? parseExisting(existingSource).evidenceHash : undefined;
    const document = mergeEvidenceDocument(existingSource, packet, now.toISOString());
    const status = existingSource == null ? "created" : existingHash === hash ? "duplicate_observed" : "updated";
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, renderEvidenceMarkdown(document), { mode: 0o600 });
    const fd = openSync(temporary, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    return { status, targetId: packet.target.targetId, topicHash: packet.topicHash, evidenceHash: hash, slug, path, observationCount: document.observationCount, warnings: [] };
  } catch (error) {
    return { status: "failed", targetId: packet.target.targetId, topicHash: packet.topicHash, warnings: [], reason: String((error as Error).message ?? error) };
  } finally {
    if (lockFd !== undefined) {
      closeSync(lockFd);
      try { unlinkSync(lockPath); } catch { /* already removed */ }
    }
  }
}

function listMarkdown(notesDir: string): string[] {
  if (!existsSync(notesDir)) return [];
  const walk = (dir: string, prefix = ""): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walk(join(dir, entry.name), relative);
    return /\.(md|canvas)$/i.test(entry.name) ? [relative] : [];
  });
  return walk(notesDir).sort();
}

function evidenceFiles(notesDir: string): string[] {
  return listMarkdown(notesDir).filter((file) => {
    try { return parseNote(file, readFileSync(join(notesDir, file), "utf8")).frontmatter.type === "evidence"; } catch { return false; }
  });
}

export function listEvidenceNotes(input: { notesDir: string; targetId?: string; status?: EvidenceLifecycle; limit?: number }): EvidenceFileSummary[] {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 100);
  return evidenceFiles(input.notesDir).map((file) => {
    const parsed = parseNote(file, readFileSync(join(input.notesDir, file), "utf8"));
    const f = parsed.frontmatter;
    return { slug: file.replace(/\.md$/, ""), path: join(input.notesDir, file), title: parsed.title, targetId: String(f.target_id ?? ""), environment: String(f.environment ?? ""), region: String(f.region ?? ""), project: String(f.project ?? ""), logstore: String(f.logstore ?? ""), status: String(f.status ?? "draft") as EvidenceLifecycle, ...(f.first_seen ? { firstSeen: String(f.first_seen) } : {}), ...(f.last_seen ? { lastSeen: String(f.last_seen) } : {}), observationCount: Number(f.observation_count ?? 0) || 0, ...(f.topic_hash ? { topicHash: String(f.topic_hash) } : {}), ...(f.evidence_hash ? { evidenceHash: String(f.evidence_hash) } : {}), sensitive: f.sensitive === true, mcpAccess: String(f.mcp_access ?? "allowed") };
  }).filter((item) => (!input.targetId || item.targetId === input.targetId) && (!input.status || item.status === input.status)).slice(0, limit);
}

/** The read-only projection the tools return: provenance made explicit rather than dropped. */
export function publicEvidenceSummaries(rows: EvidenceFileSummary[]) {
  return rows.map((row) => ({
    ...row,
    source: { kind: "markdown" as const, path: row.path },
    timestamp: row.lastSeen ?? row.firstSeen ?? null,
    scope: { targetId: row.targetId || null, environment: row.environment || null },
    revision: null,
    sensitivity: row.sensitive ? "sensitive" as const : "normal" as const,
    permission: { mcpAccess: row.mcpAccess },
    provenanceGaps: [
      ...(row.lastSeen || row.firstSeen ? [] : ["source_timestamp_unavailable"]),
      ...(row.targetId ? [] : ["target_scope_unavailable"]),
    ],
  }));
}

export function setEvidenceStatus(input: { notesDir: string; slug: string; from?: EvidenceLifecycle; to: EvidenceLifecycle }): EvidenceFileSummary {
  const file = `${input.slug}.md`;
  const full = join(input.notesDir, file);
  if (!existsSync(full)) throw new Error(`evidence note not found: ${input.slug}`);
  const source = readFileSync(full, "utf8");
  const parsed = parseNote(file, source);
  if (parsed.frontmatter.type !== "evidence") throw new Error(`${input.slug} is not an evidence note`);
  const current = String(parsed.frontmatter.status ?? "draft") as EvidenceLifecycle;
  if (input.from && current !== input.from) throw new Error(`status conflict: expected ${input.from}, found ${current}`);
  if (!EVIDENCE_TRANSITIONS[current]?.includes(input.to)) throw new Error(`invalid evidence status transition ${current} -> ${input.to}`);
  const end = source.indexOf("\n---", 3);
  if (end < 0) throw new Error("evidence frontmatter is malformed");
  const block = source.slice(0, end).replace(/^status:\s*[^\n]+$/m, `status: ${input.to}`);
  const temp = `${full}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${block}${source.slice(end)}`);
  renameSync(temp, full);
  const row = listEvidenceNotes({ notesDir: input.notesDir }).find((item) => item.slug === input.slug);
  if (!row) throw new Error("evidence status update could not be read back");
  return row;
}

export function evidenceDoctor(notesDir: string): EvidenceDoctorReport {
  const evidence = listMarkdown(notesDir).filter((file) => file.startsWith("evidence-") && file.endsWith(".md"));
  const malformed: string[] = [];
  for (const file of evidence) {
    try {
      const parsed = parseNote(file, readFileSync(join(notesDir, file), "utf8"));
      if (parsed.frontmatter.type !== "evidence" || !parsed.frontmatter.target_id || !parsed.frontmatter.topic_hash) malformed.push(file);
    } catch { malformed.push(file); }
  }
  // Locks are not Markdown: look at the directory itself, or an interrupted write is never found.
  const staleLocks = existsSync(notesDir)
    ? readdirSync(notesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".lock") && (() => { try { return Date.now() - statSync(join(notesDir, entry.name)).mtimeMs > 5 * 60_000; } catch { return false; } })()).map((entry) => entry.name)
    : [];
  return { files: evidence.length, malformed, staleLocks };
}

export function repairEvidence(notesDir: string): EvidenceDoctorReport & { removedLocks: number } {
  const before = evidenceDoctor(notesDir);
  let removedLocks = 0;
  for (const lock of before.staleLocks) { try { unlinkSync(join(notesDir, lock)); removedLocks += 1; } catch { /* concurrent repair */ } }
  return { ...evidenceDoctor(notesDir), removedLocks };
}
