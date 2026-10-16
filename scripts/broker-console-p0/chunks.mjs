// scripts/broker-console-p0/chunks.mjs
// Pure chunk reassembly for V12c (Phase 2b design input): group entries by X-Pulsar-uuid, order by
// X-Pulsar-chunk-id, and validate against X-Pulsar-num-chunks-from-msg / X-Pulsar-total-chunk-msg-size.

// Header names as Pulsar 4.2.4 serves them on ledger/entry and examinemessage (lower-cased).
export const CHUNK_HEADERS = {
  uuid: "x-pulsar-uuid",
  chunkId: "x-pulsar-chunk-id",
  numChunks: "x-pulsar-num-chunks-from-msg",
  totalSize: "x-pulsar-total-chunk-msg-size",
};

// Returns the chunk fields of one entry, or null when the entry is not a chunk.
export function chunkInfo(headers) {
  const get = (k) => (typeof headers?.get === "function" ? headers.get(k) : headers?.[k]) ?? null;
  const uuid = get(CHUNK_HEADERS.uuid);
  if (uuid === null) return null;
  const num = (k) => { const v = get(k); return v === null || !/^\d+$/.test(v) ? NaN : Number(v); };
  return { uuid, chunkId: num(CHUNK_HEADERS.chunkId), numChunks: num(CHUNK_HEADERS.numChunks), totalSize: num(CHUNK_HEADERS.totalSize) };
}

// entries: [{ position: "l:e", headers, body: Buffer }] in any order.
// Returns { messages: [{ uuid, numChunks, totalSize, positions, bytes }], incomplete: [...], problems: [...], unchunked }.
// A message is emitted only when chunk ids are exactly 0..numChunks-1 (no gaps, no duplicates), every
// chunk agrees on numChunks/totalSize, and the concatenated length equals totalSize.
export function reassembleChunks(entries) {
  const groups = new Map();
  const problems = [];
  let unchunked = 0;
  for (const e of entries) {
    const c = chunkInfo(e.headers);
    if (!c) { unchunked++; continue; }
    if (!Number.isInteger(c.chunkId) || !Number.isInteger(c.numChunks) || !Number.isInteger(c.totalSize) || c.numChunks < 1) {
      problems.push(`${e.position}: malformed chunk headers ${JSON.stringify(c)}`);
      continue;
    }
    if (!groups.has(c.uuid)) groups.set(c.uuid, []);
    groups.get(c.uuid).push({ ...c, position: e.position, body: e.body });
  }
  const messages = [];
  const incomplete = [];
  for (const [uuid, chunks] of groups) {
    const { numChunks, totalSize } = chunks[0];
    const bad = [];
    if (chunks.some((c) => c.numChunks !== numChunks || c.totalSize !== totalSize)) bad.push("chunks disagree on numChunks/totalSize");
    const byId = new Map();
    for (const c of chunks) {
      if (byId.has(c.chunkId)) bad.push(`duplicate chunk-id ${c.chunkId} at ${byId.get(c.chunkId).position} and ${c.position}`);
      else byId.set(c.chunkId, c);
    }
    if ([...byId.keys()].some((id) => id < 0 || id >= numChunks)) bad.push(`chunk-id out of range 0..${numChunks - 1}`);
    const missing = [];
    for (let i = 0; i < numChunks; i++) if (!byId.has(i)) missing.push(i);
    if (bad.length) { problems.push(`${uuid}: ${bad.join("; ")}`); continue; }
    if (missing.length) { incomplete.push({ uuid, numChunks, missing }); continue; }
    const ordered = Array.from({ length: numChunks }, (_, i) => byId.get(i));
    const bytes = Buffer.concat(ordered.map((c) => c.body));
    if (bytes.length !== totalSize) { problems.push(`${uuid}: reassembled ${bytes.length} B != total ${totalSize} B`); continue; }
    messages.push({ uuid, numChunks, totalSize, positions: ordered.map((c) => c.position), chunkSizes: ordered.map((c) => c.body.length), bytes });
  }
  return { messages, incomplete, problems, unchunked };
}
