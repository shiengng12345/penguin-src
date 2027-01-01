// The SLS log-investigation tools this MCP process serves itself: list_sls_targets, plan_log_investigation,
// capture_log_investigation, list_evidence_notes, set_evidence_status, evidence_doctor, repair_evidence.
// Evidence is Markdown under penguinNotesRoot()/notes; investigation state under penguinNotesRoot()/investigations.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { penguinNotesRoot } from "@penguin/core/node";
import { bridgeCall } from "./bridge-client.js";
import { correlateInvestigationEvidence } from "./log-evidence-correlator.js";
import { evidenceDoctor, listEvidenceNotes, publicEvidenceSummaries, repairEvidence, setEvidenceStatus, upsertEvidenceNote, type EvidenceLifecycle } from "./log-evidence-notes.js";
import { continueLogInvestigation, planLogInvestigation } from "./log-investigation.js";
import type { InvestigationContinuation, InvestigationRequest } from "./log-investigation-contract.js";
import { FileInvestigationStateStore } from "./log-investigation-store.js";
import { slsTargetsFromSites } from "./sls-target-registry.js";
import { normalizeToolError, toolErrorEnvelope } from "./tool-errors.js";

const notesDir = () => join(penguinNotesRoot(), "notes");
const investigationStateStore = () => new FileInvestigationStateStore(join(penguinNotesRoot(), "investigations"));

// The SLS targets are the logstores the owner set per site × environment (Settings › 站点与环境 › SLS 日志), read
// from the app (one Rust implementation); nothing is hardcoded.
async function slsRegistry() {
  return slsTargetsFromSites(await bridgeCall("sites_list", {}));
}

/** Tools that change evidence files: refused unless the MCP client's own configuration enables them and signs the
 * exact request (PENGUIN_MCP_MUTATIONS=enabled + an HMAC confirmation_token). Penguin never sets either. */
const MUTATING: Record<string, string> = { set_evidence_status: "evidence.status.set", repair_evidence: "evidence.repair" };

function mutationInputDigest(input: Record<string, unknown>): string {
  const copy = { ...input };
  delete copy.confirmation_token;
  return createHash("sha256").update(JSON.stringify(copy, Object.keys(copy).sort())).digest("hex");
}

function mutationScopeHash(input: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify({ repo: input.repo ?? input.repo_id ?? null, branch: input.branch ?? null, snapshot: input.snapshot_id ?? null })).digest("hex");
}

function mutationRefusal(name: string, input: Record<string, unknown>): { error: string; capabilityId: string } | null {
  const capabilityId = MUTATING[name];
  if (!capabilityId) return null;
  if (process.env.PENGUIN_MCP_MUTATIONS !== "enabled") return { error: "MUTATION_DISABLED", capabilityId };
  const secret = process.env.PENGUIN_MCP_CONFIRMATION_SECRET;
  const token = typeof input.confirmation_token === "string" ? input.confirmation_token : "";
  if (!secret || !token) return { error: "CONFIRMATION_TOKEN_REQUIRED", capabilityId };
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return { error: "CONFIRMATION_TOKEN_INVALID", capabilityId };
  const expected = createHmac("sha256", secret).update(encoded).digest("base64url");
  let validSignature = false;
  try { validSignature = timingSafeEqual(Buffer.from(signature), Buffer.from(expected)); } catch { validSignature = false; }
  if (!validSignature) return { error: "CONFIRMATION_TOKEN_INVALID", capabilityId };
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { capabilityId?: string; scopeHash?: string; inputDigest?: string; expiresAt?: number };
    if (payload.capabilityId !== capabilityId || payload.scopeHash !== mutationScopeHash(input) || payload.inputDigest !== mutationInputDigest(input) || typeof payload.expiresAt !== "number" || !Number.isFinite(payload.expiresAt) || payload.expiresAt < Date.now()) return { error: "CONFIRMATION_TOKEN_INVALID", capabilityId };
  } catch { return { error: "CONFIRMATION_TOKEN_INVALID", capabilityId }; }
  return null;
}

const NOT_SET_UP = "Evidence notes are not set up on this computer yet: none have been captured (capture_log_investigation creates the first one).";

async function route(name: string, a: Record<string, unknown>): Promise<unknown> {
  const refusal = mutationRefusal(name, a);
  if (refusal) return refusal;
  if (name === "list_sls_targets") return (await slsRegistry()).filter((target) => a.include_disabled === true || target.enabled);
  if (name === "plan_log_investigation") {
    const request = { ...a, timeRange: a.time_range, targetIds: a.target_ids, slsUrls: a.sls_urls } as unknown as InvestigationRequest;
    return await planLogInvestigation(request, { registry: await slsRegistry(), stateStore: investigationStateStore(), now: () => new Date(), delay: async (ms, signal) => { await new Promise<void>((resolve, reject) => { const timer = setTimeout(resolve, ms); signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true }); }); } });
  }
  if (name === "capture_log_investigation") {
    const result = await continueLogInvestigation(a.continuation as InvestigationContinuation, (a.results ?? []) as never[], { registry: await slsRegistry(), stateStore: investigationStateStore(), now: () => new Date(), delay: async () => {} });
    if (result.status === "awaiting_sls_execution" || result.status === "no_targets") return result;
    const packet = await correlateInvestigationEvidence(result);
    const captures = packet.targetPackets.map((targetPacket) => upsertEvidenceNote(notesDir(), targetPacket));
    if (!captures.some((capture) => capture.status === "failed")) investigationStateStore().remove(result.sessionId);
    return { ...result, captures, packet: { investigationId: packet.investigationId, targetIds: packet.targetPackets.map((item) => item.target.targetId) } };
  }
  const notes = notesDir();
  const none = listEvidenceNotes({ notesDir: notes, limit: 1 }).length === 0;
  if (name === "list_evidence_notes") {
    if (none) return { status: "not_set_up", message: NOT_SET_UP, notes: [] };
    const items = publicEvidenceSummaries(listEvidenceNotes({ notesDir: notes, targetId: a.target_id as string | undefined, status: a.status as EvidenceLifecycle | undefined, limit: Number(a.limit ?? 100) }));
    return { items, returnedCount: items.length, gaps: items.flatMap((row) => row.provenanceGaps) };
  }
  if (name === "evidence_doctor") return none ? { status: "not_set_up", message: NOT_SET_UP } : evidenceDoctor(notes);
  if (none) return { error: { code: "EVIDENCE_NOT_SET_UP", message: `${NOT_SET_UP} Nothing was changed.`, retryable: false, remediation: "capture evidence with plan_log_investigation and capture_log_investigation first" } };
  if (name === "set_evidence_status") return setEvidenceStatus({ notesDir: notes, slug: String(a.slug ?? ""), to: String(a.status ?? "") as EvidenceLifecycle, from: a.from as EvidenceLifecycle | undefined });
  if (name === "repair_evidence") return repairEvidence(notes);
  throw new Error(`not a log investigation tool: ${name}`);
}

/** An { error } result as the typed envelope: a bare code string becomes { code, message }. */
function normalizeResult(result: unknown): unknown {
  if (result === null || typeof result !== "object" || Array.isArray(result) || !("error" in result)) return result;
  const record = result as Record<string, unknown>;
  if (typeof record.error === "string") {
    const code = /^([A-Z][A-Z0-9_]*)(?::|$)/u.exec(record.error)?.[1] ?? "INTERNAL";
    return { ...record, error: toolErrorEnvelope(code, typeof record.message === "string" && record.message ? record.message : record.error) };
  }
  return { ...record, error: normalizeToolError(record.error) };
}

/** list_evidence_notes reports how long it took (timingsMs.total), as it always has. */
function withTiming(name: string, result: unknown, startedAt: number): unknown {
  if (name !== "list_evidence_notes" || result === null || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), timingsMs: { total: Math.round((performance.now() - startedAt) * 1_000) / 1_000 } };
}

export async function runLogEvidenceTool(name: string, a: Record<string, unknown>): Promise<unknown> {
  const startedAt = performance.now();
  try {
    return withTiming(name, normalizeResult(await route(name, a)), startedAt);
  } catch (error) {
    return withTiming(name, { error: normalizeToolError(error) }, startedAt);
  }
}
