// scripts/broker-console-p0/probes-messages.mjs
import { admin, adminBytes, copyFromContainer, exec, result, summarize, topicPath, topicUri, writeEvidence } from "./harness.mjs";
import { createHash } from "node:crypto";
import { reassembleChunks } from "./chunks.mjs";

async function mkTopic(ctx, name, partitions = 0) {
  const p = topicPath(ctx, name);
  const r = partitions ? await admin(ctx, "PUT", `${p}/partitions`, { body: String(partitions) }) : await admin(ctx, "PUT", p);
  if (r.status !== 204) throw new Error(`create ${name}: ${r.status} ${r.text}`);
}
async function mkSub(ctx, name, sub) {
  const r = await admin(ctx, "PUT", `${topicPath(ctx, name)}/subscription/${encodeURIComponent(sub)}`);
  if (r.status !== 204) throw new Error(`sub ${sub}: ${r.status} ${r.text}`);
}
async function produce(ctx, name, n, extra = []) {
  const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, name), "-m", "p0-msg", "-n", String(n), ...extra]);
  if (r.code !== 0) throw new Error(`produce ${name}: ${r.stderr}`);
}
async function perfProduce(ctx, name, n, extra = []) {
  // pulsar-perf gives batching/compression control; -r rate, -m total messages.
  const r = await exec(ctx, ["bin/pulsar-perf", "produce", topicUri(ctx, name), "-m", String(n), "-r", "5000", "-s", "256", ...extra]);
  if (r.code !== 0) throw new Error(`pulsar-perf ${name}: ${r.stderr.slice(-2000)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parseId = (s) => { const [l, e] = s.split(":").map(Number); return { l, e }; };
// Real message count of a response: batch header when present, else 1 (unbatched).
const msgsIn = (r) => Number(r.headers.get("x-pulsar-num-batch-message") ?? 1);

// Ledger list from internalStats; the open ledger reports entries:0, its real count is currentLedgerEntries.
async function ledgerList(ctx, name) {
  const internal = (await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`)).json;
  const lastId = internal.ledgers.at(-1)?.ledgerId;
  const ledgers = internal.ledgers
    .map((l) => (l.ledgerId === lastId && l.entries === 0 ? { ...l, entries: internal.currentLedgerEntries } : l))
    .filter((l) => l.entries > 0);
  return { ledgers, internal };
}

// Positions walking backwards from head (ledger:entry) across ledger boundaries.
function* backwardPositions(ledgers, head) {
  for (let i = ledgers.length - 1; i >= 0; i--) {
    const L = ledgers[i];
    if (L.ledgerId > head.l) continue;
    for (let e = L.ledgerId === head.l ? head.e : L.entries - 1; e >= 0; e--) yield { l: L.ledgerId, e };
  }
}

// Metric A (original rule): sequential examinemessage latest/k until >= target real messages.
async function metricA(ctx, name, target = 500) {
  const started = performance.now();
  let msgs = 0, k = 0;
  while (msgs < target) {
    k++;
    const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=latest&messagePosition=${k}`);
    if (r.status !== 200) throw new Error(`examinemessage ${k}: ${r.status}`);
    msgs += msgsIn(r);
  }
  return { ms: performance.now() - started, calls: k, messages: msgs };
}

// Metric B (Phase 2 design): pinned page. Read head via examinemessage latest/1, then walk
// ledger/{l}/entry/{e} backwards with a bounded worker pool until >= target real messages.
async function pinnedPage(ctx, name, { target = 500, conc = 4, head = null } = {}) {
  const started = performance.now();
  if (!head) {
    const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=latest&messagePosition=1`);
    if (r.status !== 200) throw new Error(`head examinemessage: ${r.status}`);
    head = parseId(r.headers.get("x-pulsar-message-id"));
  }
  const { ledgers } = await ledgerList(ctx, name);
  const it = backwardPositions(ledgers, head);
  const items = [];
  let doneMsgs = 0, inflight = 0, exhausted = false, error = null;
  const idMismatches = [];
  const worker = async () => {
    while (!error) {
      if (doneMsgs >= target || (exhausted && inflight === 0)) return;
      if (doneMsgs + inflight >= target || exhausted) { await sleep(1); continue; }
      const nx = it.next();
      if (nx.done) { exhausted = true; continue; }
      const pos = nx.value;
      inflight++;
      try {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${pos.l}/entry/${pos.e}`);
        if (r.status !== 200) throw new Error(`ledger/entry ${pos.l}/${pos.e}: ${r.status}`);
        const m = msgsIn(r);
        const gotId = r.headers.get("x-pulsar-message-id"); // format "ledger:entry"
        if (gotId !== `${pos.l}:${pos.e}`) idMismatches.push({ requested: `${pos.l}:${pos.e}`, got: gotId });
        items.push({ ...pos, msgs: m, payload: r.text });
        doneMsgs += m;
      } catch (err) { error = err; } finally { inflight--; }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  if (error) throw error;
  items.sort((a, b) => a.l - b.l || a.e - b.e);
  return { ms: performance.now() - started, messages: doneMsgs, entries: items.length, short: doneMsgs < target, head, items, idMismatches };
}

// Integrity: no duplicates, no gaps. Per ledger entry ids strictly consecutive; consecutive ledgers
// join at the previous ledger's last entry -> entry 0.
function checkContiguous(items, ledgers) {
  const problems = [];
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1], b = items[i];
    if (a.l === b.l) { if (b.e !== a.e + 1) problems.push(`gap/dup in ledger ${a.l}: ${a.e} -> ${b.e}`); }
    else {
      const prev = ledgers.find((x) => x.ledgerId === a.l);
      const nextIdx = ledgers.findIndex((x) => x.ledgerId === a.l) + 1;
      if (a.e !== prev.entries - 1) problems.push(`ledger ${a.l} window ends at ${a.e}, not its last entry ${prev.entries - 1}`);
      if (ledgers[nextIdx]?.ledgerId !== b.l || b.e !== 0) problems.push(`ledger ${a.l} -> ${b.l}:${b.e} is not the next ledger's entry 0`);
    }
  }
  return problems;
}

// 1 discarded warm-up repetition (labelled), then n measured repetitions; nearest-rank p95.
async function measure(fn, n = 20) {
  const warmup = await fn();
  const reps = [];
  for (let i = 0; i < n; i++) reps.push(await fn());
  return { warmupDiscardedMs: warmup.ms, n, repsMs: reps.map((r) => r.ms), summary: summarize(reps.map((r) => r.ms)), idMismatchTotal: reps.reduce((a, r) => a + (r.idMismatches?.length ?? 0), 0) + (warmup.idMismatches?.length ?? 0), shortReps: reps.filter((r) => r.short).length, lastRep: { ...reps.at(-1), items: undefined } };
}

// Read every entry via ledger/entry, sequential (conc 1) or with a worker pool; counts real messages.
async function sustained(ctx, name, conc) {
  const { ledgers } = await ledgerList(ctx, name);
  const positions = ledgers.flatMap((l) => Array.from({ length: l.entries }, (_, e) => ({ l: l.ledgerId, e })));
  let idx = 0, msgs = 0, error = null;
  const started = performance.now();
  const worker = async () => {
    while (!error && idx < positions.length) {
      const pos = positions[idx++];
      const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${pos.l}/entry/${pos.e}`);
      if (r.status !== 200) { error = new Error(`ledger/entry ${pos.l}/${pos.e}: ${r.status}`); return; }
      msgs += msgsIn(r);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  if (error) throw error;
  const secs = (performance.now() - started) / 1000;
  return { conc, entries: positions.length, messages: msgs, secs, entriesPerSec: positions.length / secs, messagesPerSec: msgs / secs };
}

async function topicExists(ctx, name) {
  const plain = (await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? [];
  const parted = (await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}/partitioned`)).json ?? [];
  return [...plain, ...parted].some((n) => n.endsWith(`/${name}`) || n.includes(`/${name}-partition-`));
}

async function listSubs(ctx, name) {
  return (await admin(ctx, "GET", `${topicPath(ctx, name)}/subscriptions`)).json ?? [];
}
async function cursor(ctx, name, sub) {
  const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`);
  const c = r.json?.cursors?.[sub];
  return c ? { markDeletePosition: c.markDeletePosition, readPosition: c.readPosition, messagesConsumedCounter: c.messagesConsumedCounter } : null;
}

export const messageProbes = [
  {
    id: "V7",
    async run(ctx) {
      await mkTopic(ctx, "v7");
      await produce(ctx, "v7", 50); // one message per entry: entries 0..49
      const get = (init, pos) => admin(ctx, "GET", `${topicPath(ctx, "v7")}/examinemessage?initialPosition=${init}&messagePosition=${pos}`);
      const probes = [["latest", 1, 49], ["latest", 10, 40], ["earliest", 1, 0]];
      const ids = [];
      for (const [init, pos, expectEntry] of probes) {
        const r = await get(init, pos);
        const id = r.headers.get("x-pulsar-message-id");
        ids.push({ init, pos, expectEntry, status: r.status, id, entry: id ? parseId(id).e : null, pub: r.headers.get("x-pulsar-publish-time") });
      }
      await writeEvidence(ctx, "V7-examinemessage.json", ids);
      const ok = ids.every((x) => x.status === 200 && x.id && x.entry === x.expectEntry);
      return result("V7", ok ? "confirmed" : "blocked", JSON.stringify(ids), ["V7-examinemessage.json"]);
    },
  },
  {
    id: "V8",
    async run(ctx) {
      await mkTopic(ctx, "v8", 2);
      await produce(ctx, "v8", 10);
      const mid = Date.now();
      await new Promise((r) => setTimeout(r, 1500));
      await produce(ctx, "v8", 10);
      const out = [];
      for (const part of [0, 1]) {
        const tp = topicPath(ctx, `v8-partition-${part}`);
        const r = await admin(ctx, "GET", `${tp}/messageid/${mid}`);
        const o = { part, status: r.status, body: r.json ?? r.text };
        if (r.status === 200 && r.json?.ledgerId !== undefined) {
          // Boundary check: the returned entry is the first published at/after mid; its predecessor is before mid.
          const at = await admin(ctx, "GET", `${tp}/ledger/${r.json.ledgerId}/entry/${r.json.entryId}`);
          o.pubAt = at.headers.get("x-pulsar-publish-time");
          o.atOrAfterMid = Date.parse(o.pubAt) >= mid;
          if (r.json.entryId > 0) {
            const prev = await admin(ctx, "GET", `${tp}/ledger/${r.json.ledgerId}/entry/${r.json.entryId - 1}`);
            o.pubPrev = prev.headers.get("x-pulsar-publish-time");
            o.prevBeforeMid = Date.parse(o.pubPrev) < mid;
          } else o.prevBeforeMid = true;
        }
        out.push(o);
      }
      out.push({ mid, midIso: new Date(mid).toISOString() });
      const parent = await admin(ctx, "GET", `${topicPath(ctx, "v8")}/messageid/${mid}`);
      out.push({ part: "parent", status: parent.status, body: parent.json ?? parent.text });
      await writeEvidence(ctx, "V8-messageid-by-time.json", out);
      const ok = out.filter((o) => o.part === 0 || o.part === 1).every((o) => o.status === 200 && o.body?.ledgerId !== undefined && o.atOrAfterMid === true && o.prevBeforeMid === true);
      return result("V8", ok ? "confirmed" : "blocked", JSON.stringify(out), ["V8-messageid-by-time.json"]);
    },
  },
  {
    id: "V8b",
    async run(ctx) {
      // Final review I4: messageid/{ts} edge cases. Every 200 is followed by a read of the
      // returned position so the mapping says what a From-time walk would start on.
      const pubOf = async (name, init) => {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=${init}&messagePosition=1`);
        return { id: r.headers.get("x-pulsar-message-id"), pub: Date.parse(r.headers.get("x-pulsar-publish-time")) };
      };
      const ask = async (name, label, ts) => {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/messageid/${ts}`);
        const o = { topic: name, case: label, ts, status: r.status, body: r.json ?? r.text.slice(0, 300) };
        if (r.status === 200 && r.json?.ledgerId !== undefined) {
          const at = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${r.json.ledgerId}/entry/${r.json.entryId}`);
          o.readReturned = { status: at.status, id: at.headers.get("x-pulsar-message-id"), pub: at.headers.get("x-pulsar-publish-time"), body: at.status === 200 ? null : at.text.slice(0, 200) };
        }
        const internal = (await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`)).json;
        o.lac = internal?.lastConfirmedEntry ?? null;
        o.ledgers = internal?.ledgers?.map((l) => [l.ledgerId, l.entries]) ?? null;
        return o;
      };
      const out = [];
      // (1) A plain topic with two batches of 5 messages, 1.5 s apart.
      await mkTopic(ctx, "v8b");
      await mkSub(ctx, "v8b", "keepalive");
      await produce(ctx, "v8b", 5);
      await sleep(1500);
      await produce(ctx, "v8b", 5);
      const first = await pubOf("v8b", "earliest");
      const last = await pubOf("v8b", "latest");
      out.push({ topic: "v8b", first, last });
      for (const [label, ts] of [
        ["ts = first publish", first.pub], ["ts < first publish (first - 1 ms)", first.pub - 1], ["ts = 0", 0],
        ["ts = last publish", last.pub], ["ts > last publish (last + 1 ms)", last.pub + 1], ["ts = now + 1 h", Date.now() + 3600000],
      ]) out.push(await ask("v8b", label, ts));
      // (2) An existing topic with no messages, and an empty partition next to a non-empty one.
      await mkTopic(ctx, "v8b-empty");
      await mkSub(ctx, "v8b-empty", "keepalive");
      out.push(await ask("v8b-empty", "empty topic, ts = now", Date.now()));
      out.push(await ask("v8b-empty", "empty topic, ts = 0", 0));
      await mkTopic(ctx, "v8b-part", 2);
      await mkSub(ctx, "v8b-part", "keepalive");
      await produce(ctx, "v8b-part-partition-1", 3);
      out.push(await ask("v8b-part-partition-0", "empty partition, ts = 0", 0));
      out.push(await ask("v8b-part-partition-0", "empty partition, ts = now", Date.now()));
      out.push(await ask("v8b-part-partition-1", "non-empty sibling partition, ts = 0", 0));
      // (3) A topic whose earlier ledger was trimmed (V16b recipe: unload, produce, skip_all, truncate).
      await mkTopic(ctx, "v8b-trim");
      await mkSub(ctx, "v8b-trim", "keepalive");
      await produce(ctx, "v8b-trim", 5);
      const trimFirst = await pubOf("v8b-trim", "earliest");
      const { ledgers: lt1 } = await ledgerList(ctx, "v8b-trim");
      await admin(ctx, "PUT", `${topicPath(ctx, "v8b-trim")}/unload`);
      await sleep(1500);
      await produce(ctx, "v8b-trim", 5);
      const trimLast = await pubOf("v8b-trim", "latest");
      await admin(ctx, "POST", `${topicPath(ctx, "v8b-trim")}/subscription/keepalive/skip_all`);
      const truncate = await admin(ctx, "DELETE", `${topicPath(ctx, "v8b-trim")}/truncate`);
      let ledgersNow = null;
      for (let i = 0; i < 15; i++) {
        await sleep(1000);
        ledgersNow = (await admin(ctx, "GET", `${topicPath(ctx, "v8b-trim")}/internalStats`)).json?.ledgers?.map((l) => l.ledgerId) ?? [];
        if (!ledgersNow.includes(lt1[0].ledgerId)) break;
      }
      out.push({ topic: "v8b-trim", firstLedger: lt1[0].ledgerId, trimFirst, trimLast, truncateStatus: truncate.status, ledgersAfterTrim: ledgersNow });
      for (const [label, ts] of [
        ["trimmed: ts = first publish (in a trimmed ledger)", trimFirst.pub], ["trimmed: ts = 0", 0],
        ["trimmed: ts = last publish", trimLast.pub], ["trimmed: ts > last publish", trimLast.pub + 1],
      ]) out.push(await ask("v8b-trim", label, ts));
      const examineAfterTrim = await admin(ctx, "GET", `${topicPath(ctx, "v8b-trim")}/examinemessage?initialPosition=earliest&messagePosition=1`);
      out.push({ topic: "v8b-trim", examineEarliestAfterTrim: { status: examineAfterTrim.status, body: examineAfterTrim.text.slice(0, 200), id: examineAfterTrim.headers.get("x-pulsar-message-id") } });
      await writeEvidence(ctx, "V8b-messageid-edges.json", out);
      const cases = out.filter((o) => o.case);
      const unclassified = cases.filter((o) => ![200, 404].includes(o.status));
      const line = cases.map((o) => `${o.topic} [${o.case}] -> ${o.status} ${o.status === 200 ? `${o.body.ledgerId}:${o.body.entryId} (read ${o.readReturned?.status} ${o.readReturned?.id ?? ""} ${o.readReturned?.body ?? ""}; LAC ${o.lac})` : JSON.stringify(o.body).slice(0, 100)}`).join(" | ");
      return result("V8b", unclassified.length ? "blocked" : "confirmed", line, ["V8b-messageid-edges.json"]);
    },
  },
  {
    id: "V9",
    async run(ctx) {
      await mkTopic(ctx, "v9");
      await produce(ctx, "v9", 5);
      const before = await listSubs(ctx, "v9");
      const peek = await admin(ctx, "GET", `${topicPath(ctx, "v9")}/subscription/does-not-exist/position/1`);
      const after = await listSubs(ctx, "v9");
      const autoCreatePolicy = await admin(ctx, "GET", `/admin/v2/namespaces/${ctx.ns}/autoSubscriptionCreation`);
      const created = after.some((s) => s.includes("does-not-exist"));
      await writeEvidence(ctx, "V9-peek-missing-sub.json", { before, peekStatus: peek.status, peekText: peek.text.slice(0, 500), after, autoCreatePolicy: autoCreatePolicy.text });
      return result("V9", created ? "blocked" : "confirmed",
        `peek status ${peek.status}; subscription created by peek: ${created}; subs before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
        ["V9-peek-missing-sub.json"]);
    },
  },
  {
    id: "V9b",
    async run(ctx) {
      // Scratch-only: does peek still create a subscription when the namespace forbids auto-creation?
      await mkTopic(ctx, "v9b");
      const setPolicy = await admin(ctx, "POST", `/admin/v2/namespaces/${ctx.ns}/autoSubscriptionCreation`, { body: JSON.stringify({ allowAutoSubscriptionCreation: false }) });
      const readBack = await admin(ctx, "GET", `/admin/v2/namespaces/${ctx.ns}/autoSubscriptionCreation`);
      await sleep(1500); // let the broker's policy cache observe the change
      await produce(ctx, "v9b", 3);
      const before = await listSubs(ctx, "v9b");
      const peek = await admin(ctx, "GET", `${topicPath(ctx, "v9b")}/subscription/does-not-exist/position/1`);
      const after = await listSubs(ctx, "v9b");
      const created = after.some((s) => s.includes("does-not-exist"));
      const ev = { setPolicyStatus: setPolicy.status, readBack: readBack.json ?? readBack.text, before, peekStatus: peek.status, peekText: peek.text.slice(0, 300), after, created };
      await writeEvidence(ctx, "V9b-peek-policy-off.json", ev);
      const policyOff = readBack.json?.allowAutoSubscriptionCreation === false;
      if (!policyOff) return result("V9b", "blocked", `could not set policy off (set ${setPolicy.status}, read back ${readBack.text})`, ["V9b-peek-policy-off.json"]);
      const summary = `policy read back off; peek status ${peek.status}; subscription created by peek: ${created}; subs before=${JSON.stringify(before)} after=${JSON.stringify(after)}`;
      return result("V9b", created ? "blocked" : "constrained",
        created ? summary : `peek obeys the namespace policy; the app cannot rely on policy on others' namespaces. ${summary}`,
        ["V9b-peek-policy-off.json"]);
    },
  },
  {
    id: "V9c",
    async run(ctx) {
      // Do read endpoints against a MISSING topic auto-create it?
      const name = "v9c-missing";
      const tp = topicPath(ctx, name);
      const calls = [
        ["examinemessage latest/1", `${tp}/examinemessage?initialPosition=latest&messagePosition=1`],
        ["messageid/{now}", `${tp}/messageid/${Date.now()}`],
        ["ledger/1/entry/0", `${tp}/ledger/1/entry/0`],
        ["subscription/x/position/1", `${tp}/subscription/x/position/1`],
        ["internalStats", `${tp}/internalStats`],
        ["stats", `${tp}/stats`],
      ];
      const out = [];
      const existsBefore = await topicExists(ctx, name);
      if (existsBefore) throw new Error("precondition: v9c-missing already exists");
      for (const [label, path] of calls) {
        const r = await admin(ctx, "GET", path);
        const created = await topicExists(ctx, name);
        out.push({ endpoint: label, status: r.status, body: r.text.slice(0, 160), createdTopic: created });
        if (created) await admin(ctx, "DELETE", `${tp}?force=true`); // keep later endpoints independent
      }
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const allowAutoTopicCreation = cfg.json?.allowAutoTopicCreation ?? null;
      const allowAutoTopicCreationType = cfg.json?.allowAutoTopicCreationType ?? null;
      await writeEvidence(ctx, "V9c-missing-topic.json", { brokerAllowAutoTopicCreation: allowAutoTopicCreation, brokerAllowAutoTopicCreationType: allowAutoTopicCreationType, calls: out });
      const creators = out.filter((o) => o.createdTopic).map((o) => o.endpoint);
      return result("V9c", creators.length ? "blocked" : "confirmed",
        creators.length ? `endpoints that created the topic: ${creators.join(", ")}. broker allowAutoTopicCreation=${allowAutoTopicCreation} (type ${allowAutoTopicCreationType}). ${JSON.stringify(out)}` : `no endpoint created the topic (broker allowAutoTopicCreation=${allowAutoTopicCreation}, type ${allowAutoTopicCreationType}). ${JSON.stringify(out)}`,
        ["V9c-missing-topic.json"]);
    },
  },
  {
    id: "V10",
    async run(ctx) {
      await mkTopic(ctx, "v10");
      await mkSub(ctx, "v10", "biz-control");
      await produce(ctx, "v10", 40);
      const before = await cursor(ctx, "v10", "biz-control");
      const backlogBefore = (await admin(ctx, "GET", `${topicPath(ctx, "v10")}/stats`)).json?.subscriptions?.["biz-control"]?.msgBacklog;
      if (!(backlogBefore > 0)) throw new Error(`control backlog must be > 0, got ${backlogBefore}`);
      const peeks = [];
      for (const pos of [1, 5, 40]) peeks.push((await admin(ctx, "GET", `${topicPath(ctx, "v10")}/subscription/biz-control/position/${pos}`)).status);
      const after = await cursor(ctx, "v10", "biz-control");
      await writeEvidence(ctx, "V10-peek-cursor.json", { before, after, backlogBefore, peeks });
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      return result("V10", unchanged ? "confirmed" : "blocked", `peeks ${peeks}; cursor unchanged: ${unchanged}; backlogBefore ${backlogBefore}`, ["V10-peek-cursor.json"]);
    },
  },
  {
    id: "V12c",
    async run(ctx) {
      // Ruling R14: chunking as a saved, reproducible probe (replaces ad hoc run 88064).
      // Case "file": pulsar-client produces one known multi-MB file (a jar shipped in the image) with
      // chunking; the same file is copied out read-only, so reassembly is checked byte-exact against an
      // independent original. Case "perf": pulsar-perf --chunking (the 88064 shape); its payload exists
      // only inside the JVM, so it is checked for self-consistency (size, A-Z, identical across messages).
      const sha = (b) => createHash("sha256").update(b).digest("hex");
      const JAR = "/pulsar/lib/io.grpc-grpc-netty-shaded-1.75.0.jar";
      const PERF_N = 3, PERF_SIZE = 6000000;
      const readAll = async (name) => {
        const { ledgers, internal } = await ledgerList(ctx, name);
        const entries = [];
        for (const L of ledgers) {
          for (let e = 0; e < L.entries; e++) {
            const r = await adminBytes(ctx, `${topicPath(ctx, name)}/ledger/${L.ledgerId}/entry/${e}`);
            if (r.status !== 200) throw new Error(`${name} ledger/${L.ledgerId}/entry/${e}: ${r.status}`);
            entries.push({ position: `${L.ledgerId}:${e}`, headers: r.headers, body: r.body });
          }
        }
        const stats = (await admin(ctx, "GET", `${topicPath(ctx, name)}/stats`)).json;
        const examine = {};
        for (const init of ["earliest", "latest"]) {
          const r = await adminBytes(ctx, `${topicPath(ctx, name)}/examinemessage?initialPosition=${init}&messagePosition=1`);
          examine[init] = { status: r.status, bytes: r.body.length, headers: r.headers };
        }
        return { entries, ledgers: internal.ledgers, msgInCounter: stats?.msgInCounter ?? null, examine };
      };
      const describe = (entries) => entries.map((e) => ({ position: e.position, bytes: e.body.length, sha256: sha(e.body), headers: e.headers }));
      const out = { jar: JAR };
      const problems = [];

      // Case "file".
      await mkTopic(ctx, "v12c-file");
      await mkSub(ctx, "v12c-file", "keepalive");
      const original = await copyFromContainer(ctx, JAR);
      out.file = { originalBytes: original.length, originalSha256: sha(original) };
      const pf = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, "v12c-file"), "-f", JAR, "--chunking", "--disable-batching", "-n", "1"]);
      out.file.produce = { code: pf.code, stdoutTail: pf.stdout.slice(-800), stderrTail: pf.stderr.slice(-800) };
      if (pf.code !== 0) problems.push(`file produce exit ${pf.code}`);
      const rf = await readAll("v12c-file");
      const af = reassembleChunks(rf.entries);
      out.file.entries = describe(rf.entries);
      out.file.ledgers = rf.ledgers;
      out.file.msgInCounter = rf.msgInCounter;
      out.file.examine = rf.examine;
      out.file.reassembly = { problems: af.problems, incomplete: af.incomplete, unchunked: af.unchunked,
        messages: af.messages.map((m) => ({ uuid: m.uuid, numChunks: m.numChunks, totalSize: m.totalSize, positions: m.positions, chunkSizes: m.chunkSizes, sha256: sha(m.bytes), byteEqualToOriginal: m.bytes.equals(original) })) };
      if (af.messages.length !== 1) problems.push(`file: ${af.messages.length} reassembled messages, expected 1`);
      if (af.problems.length || af.incomplete.length || af.unchunked) problems.push(`file: reassembly problems ${JSON.stringify({ p: af.problems, i: af.incomplete, u: af.unchunked })}`);
      const fileExact = af.messages.length === 1 && af.messages[0].bytes.equals(original);
      const fileMultiChunk = af.messages[0]?.numChunks >= 2;
      if (!fileExact) problems.push("file: reassembled bytes differ from the original jar");
      if (!fileMultiChunk) problems.push("file: payload was not chunked");
      // Reassembly must not depend on read order: shuffle (reverse) and reassemble again.
      const rev = reassembleChunks([...rf.entries].reverse());
      out.file.reverseOrderByteEqual = rev.messages.length === 1 && rev.messages[0].bytes.equals(original);
      if (!out.file.reverseOrderByteEqual) problems.push("file: reverse-order reassembly differs");
      out.file.examineIsChunk0 = rf.examine.earliest.headers["x-pulsar-chunk-id"] === "0";

      // Case "perf".
      await mkTopic(ctx, "v12c-perf");
      await mkSub(ctx, "v12c-perf", "keepalive");
      const pp = await exec(ctx, ["bin/pulsar-perf", "produce", topicUri(ctx, "v12c-perf"), "-m", String(PERF_N), "-r", "10", "--size", String(PERF_SIZE), "--chunking", "--disable-batching"]);
      out.perf = { requested: { messages: PERF_N, size: PERF_SIZE }, produce: { code: pp.code, stdoutTail: pp.stdout.slice(-800), stderrTail: pp.stderr.slice(-800) } };
      if (pp.code !== 0) problems.push(`perf produce exit ${pp.code}`);
      const rp = await readAll("v12c-perf");
      const ap = reassembleChunks(rp.entries);
      const first = ap.messages[0]?.bytes;
      const az = (b) => b.every((x) => x >= 65 && x <= 90);
      out.perf.entries = describe(rp.entries);
      out.perf.ledgers = rp.ledgers;
      out.perf.msgInCounter = rp.msgInCounter;
      out.perf.examine = rp.examine;
      out.perf.reassembly = { problems: ap.problems, incomplete: ap.incomplete, unchunked: ap.unchunked,
        messages: ap.messages.map((m) => ({ uuid: m.uuid, numChunks: m.numChunks, totalSize: m.totalSize, positions: m.positions, chunkSizes: m.chunkSizes, sha256: sha(m.bytes), sizeOk: m.bytes.length === PERF_SIZE, allAZ: az(m.bytes), equalToFirst: first ? m.bytes.equals(first) : false })) };
      if (ap.messages.length < PERF_N) problems.push(`perf: ${ap.messages.length} reassembled messages, expected >= ${PERF_N}`);
      if (ap.problems.length || ap.incomplete.length || ap.unchunked) problems.push(`perf: reassembly problems ${JSON.stringify({ p: ap.problems, i: ap.incomplete, u: ap.unchunked })}`);
      if (!out.perf.reassembly.messages.every((m) => m.sizeOk && m.allAZ && m.equalToFirst && m.numChunks >= 2)) problems.push("perf: a reassembled message is not a chunked, 6,000,000-byte, A-Z payload identical to the others");

      out.problems = problems;
      await writeEvidence(ctx, "V12c-chunking.json", out);
      const fm = out.file.reassembly.messages[0];
      const line = `file: ${out.file.originalBytes} B jar -> ${fm?.numChunks ?? "?"} chunks (${fm?.chunkSizes?.join(" + ") ?? "?"} B) at ${fm?.positions?.join(", ") ?? "?"}; reassembled by uuid/chunk-id byte-equal to the original: ${fileExact} (sha256 ${out.file.originalSha256.slice(0, 16)}…; reverse read order also equal: ${out.file.reverseOrderByteEqual}); examinemessage earliest/1 is chunk 0 only: ${out.file.examineIsChunk0} (${rf.examine.earliest.bytes} B); msgInCounter ${rf.msgInCounter} (counts chunks). perf: ${ap.messages.length} msgs x ${PERF_SIZE} B -> ${rp.entries.length} entries; every reassembled message ${PERF_SIZE} B, A-Z, identical: ${problems.every((p) => !p.startsWith("perf"))}; msgInCounter ${rp.msgInCounter}.`;
      return result("V12c", problems.length ? "blocked" : "confirmed", problems.length ? `PROBLEMS: ${problems.join("; ")}. ${line}` : line, ["V12c-chunking.json"]);
    },
  },
  {
    id: "V7b",
    async run(ctx) {
      // Fix round 1 (review I3): Latest-mode head pin on an EXISTING topic with no messages.
      await mkTopic(ctx, "v7b-empty");
      await mkSub(ctx, "v7b-empty", "keepalive");
      await mkTopic(ctx, "v7b-emptyp", 2);
      const out = [];
      for (const [name, init] of [["v7b-empty", "latest"], ["v7b-empty", "earliest"], ["v7b-emptyp-partition-0", "latest"]]) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=${init}&messagePosition=1`);
        out.push({ topic: name, init, status: r.status, body: r.text.slice(0, 300) });
      }
      // Control: one message makes latest/1 succeed.
      await produce(ctx, "v7b-empty", 1);
      const after = await admin(ctx, "GET", `${topicPath(ctx, "v7b-empty")}/examinemessage?initialPosition=latest&messagePosition=1`);
      out.push({ topic: "v7b-empty", init: "latest", afterOneMessage: true, status: after.status, id: after.headers.get("x-pulsar-message-id") });
      await writeEvidence(ctx, "V7b-empty-topic-examine.json", out);
      const empties = out.filter((o) => !o.afterOneMessage);
      const ok = empties.every((o) => o.status === 412 && /total message is zero/.test(o.body)) && after.status === 200;
      return result("V7b", ok ? "confirmed" : "blocked", `empty-topic examinemessage: ${JSON.stringify(empties.map((o) => [o.topic, o.init, o.status, o.body]))}; after 1 message latest/1 -> ${after.status} ${after.headers.get("x-pulsar-message-id")}`, ["V7b-empty-topic-examine.json"]);
    },
  },
  {
    id: "V16b",
    async run(ctx) {
      // Fix round 1 (review I2): which 404 reason does a reader get for (a) a deleted topic and
      // (b) a trimmed ledger / missing entry on a LIVE topic?
      const name = "v16b";
      await mkTopic(ctx, name);
      await mkSub(ctx, name, "keepalive");
      await produce(ctx, name, 5);
      const { ledgers: l1 } = await ledgerList(ctx, name);
      const oldLedger = l1[0].ledgerId;
      const control = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${oldLedger}/entry/0`);
      const unload = await admin(ctx, "PUT", `${topicPath(ctx, name)}/unload`);
      await produce(ctx, name, 5);
      // Move keepalive past everything so the old ledger is no longer needed, then truncate.
      const skip = await admin(ctx, "POST", `${topicPath(ctx, name)}/subscription/keepalive/skip_all`);
      // With no retention, the broker may already trim the fully consumed ledger here (before truncate).
      const before = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${oldLedger}/entry/0`);
      const truncate = await admin(ctx, "DELETE", `${topicPath(ctx, name)}/truncate`);
      let afterTrim = null, ledgersAfter = null;
      for (let i = 0; i < 10; i++) {
        await sleep(1000);
        ledgersAfter = (await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`)).json?.ledgers?.map((l) => l.ledgerId);
        afterTrim = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${oldLedger}/entry/0`);
        if (afterTrim.status !== 200) break;
      }
      const { ledgers: l2 } = await ledgerList(ctx, name);
      const live = l2.at(-1);
      const pastEnd = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${live.ledgerId}/entry/${live.entries + 5}`);
      const noLedger = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/999999999/entry/0`);
      const stillExists = await topicExists(ctx, name);
      const missing = await admin(ctx, "GET", `${topicPath(ctx, "v16b-missing")}/ledger/1/entry/0`);
      const ev = {
        oldLedger, unloadStatus: unload.status, skipAllStatus: skip.status, truncateStatus: truncate.status, truncateText: truncate.text.slice(0, 300),
        ledgersBefore: l1.map((l) => l.ledgerId), ledgersAfter,
        oldLedgerControlRead: { status: control.status, id: control.headers.get("x-pulsar-message-id") },
        oldLedgerAfterSkipAllBeforeTruncate: { status: before.status, body: before.text.slice(0, 300) },
        oldLedgerAfterTruncate: { status: afterTrim.status, body: afterTrim.text.slice(0, 300) },
        entryPastEndOfLiveLedger: { status: pastEnd.status, body: pastEnd.text.slice(0, 300) },
        nonexistentLedgerOnLiveTopic: { status: noLedger.status, body: noLedger.text.slice(0, 300) },
        liveTopicStillExists: stillExists,
        missingTopic: { status: missing.status, body: missing.text.slice(0, 300) },
      };
      await writeEvidence(ctx, "V16b-404-reasons.json", ev);
      const topicGone = missing.status === 404 && /Topic .* not found/.test(missing.text);
      const trimmed = control.status === 200 && afterTrim.status === 404 && !/Topic .* not found/.test(afterTrim.text) && stillExists;
      const verdict = topicGone && trimmed ? "confirmed" : "blocked";
      return result("V16b", verdict, `missing topic -> ${missing.status} ${missing.text.slice(0, 120)}; trimmed ledger ${oldLedger} on live topic (truncate ${truncate.status}) -> ${afterTrim.status} ${afterTrim.text.slice(0, 120)}; entry past end of live ledger -> ${pastEnd.status} ${pastEnd.text.slice(0, 120)}; nonexistent ledger -> ${noLedger.status} ${noLedger.text.slice(0, 120)}; topic still exists: ${stillExists}`, ["V16b-404-reasons.json"]);
    },
  },
  {
    id: "V9d",
    async run(ctx) {
      // Fix round 1 (review M13): read endpoints on an OUT-OF-RANGE partition name of a partitioned topic.
      await mkTopic(ctx, "v9d", 3);
      const name = "v9d-partition-9";
      const calls = [
        ["internalStats", `${topicPath(ctx, name)}/internalStats`],
        ["ledger/1/entry/0", `${topicPath(ctx, name)}/ledger/1/entry/0`],
        ["examinemessage latest/1", `${topicPath(ctx, name)}/examinemessage?initialPosition=latest&messagePosition=1`],
        ["messageid/{now}", `${topicPath(ctx, name)}/messageid/${Date.now()}`],
      ];
      const out = [];
      for (const [label, path] of calls) {
        const r = await admin(ctx, "GET", path);
        const plain = (await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? [];
        const meta = (await admin(ctx, "GET", `${topicPath(ctx, "v9d")}/partitions`)).json;
        out.push({ endpoint: label, status: r.status, body: r.text.slice(0, 200), listed: plain.filter((n) => n.includes("v9d")), partitionsMeta: meta?.partitions ?? null });
      }
      await writeEvidence(ctx, "V9d-out-of-range-partition.json", out);
      const created = out.some((o) => o.listed.some((n) => n.endsWith("/v9d-partition-9")) || o.partitionsMeta !== 3);
      return result("V9d", created ? "blocked" : "confirmed", `out-of-range partition ${name}: ${JSON.stringify(out.map((o) => [o.endpoint, o.status, o.body.slice(0, 90)]))}; created/changed: ${created}`, ["V9d-out-of-range-partition.json"]);
    },
  },
  {
    id: "V15",
    async run(ctx) {
      await mkTopic(ctx, "v15", 2);
      await mkSub(ctx, "v15", "s");
      await produce(ctx, "v15", 10);
      const parent = await admin(ctx, "GET", `${topicPath(ctx, "v15")}/subscription/s/position/1`);
      const p0 = await admin(ctx, "GET", `${topicPath(ctx, "v15-partition-0")}/subscription/s/position/1`);
      await writeEvidence(ctx, "V15-partitioned-peek.json", { parent: [parent.status, parent.text.slice(0, 300)], p0: p0.status });
      const ok = parent.status === 405 && p0.status === 200;
      return result("V15", ok ? "confirmed" : "constrained", `parent ${parent.status}, partition-0 ${p0.status}`, ["V15-partitioned-peek.json"]);
    },
  },
  {
    id: "V16",
    async run(ctx) {
      // Pre-registered (ruling R9). Metric A: sequential examinemessage latest/k (original rule).
      // Metric B (decisive): pinned page via ledger/entry with a worker pool. 1 warm-up + N=20, nearest-rank p95.
      // Note: every admin() call appends to admin-log.jsonl, so page timings include that per-call logging.
      const N = 20;
      await mkTopic(ctx, "v16-unbatched");
      await mkTopic(ctx, "v16-batched");
      // Adaptation: a long run outlives the broker's inactive-topic GC (no producer + no subscription -> deleted,
      // observed as "Topic not found" mid-run). A keep-alive subscription prevents that; reads are unaffected.
      await mkSub(ctx, "v16-unbatched", "keepalive");
      await mkSub(ctx, "v16-batched", "keepalive");
      await perfProduce(ctx, "v16-unbatched", 10000, ["--disable-batching"]);
      await perfProduce(ctx, "v16-batched", 10000, ["-bm", "10"]);
      const out = {};
      for (const name of ["v16-unbatched", "v16-batched"]) {
        const { ledgers } = await ledgerList(ctx, name);
        const o = { ledgers: ledgers.length, entriesTotal: ledgers.reduce((a, l) => a + l.entries, 0) };
        o.metricA = await measure(() => metricA(ctx, name), N);
        o.metricB_c4 = await measure(() => pinnedPage(ctx, name, { conc: 4 }), N);
        o.metricB_c1 = await measure(() => pinnedPage(ctx, name, { conc: 1 }), N);
        o.sustainedSeq = await sustained(ctx, name, 1);
        o.sustainedC4 = await sustained(ctx, name, 4);
        out[name] = o;
      }

      // Ledger rollover: ~3000 msgs, unload, ~3000 more; window of 500 straddling the boundary.
      await mkTopic(ctx, "v16-roll");
      await mkSub(ctx, "v16-roll", "keepalive");
      const label = (i) => `chunk-${String(i).padStart(2, "0")}`;
      const chunk = async (i) => {
        const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, "v16-roll"), "-m", label(i), "-n", "250"]);
        if (r.code !== 0) throw new Error(`produce chunk ${i}: ${r.stderr}`);
      };
      for (let i = 0; i < 12; i++) await chunk(i);
      const unload = await admin(ctx, "PUT", `${topicPath(ctx, "v16-roll")}/unload`);
      for (let i = 12; i < 24; i++) await chunk(i);
      const roll = await ledgerList(ctx, "v16-roll");
      const rollOut = { unloadStatus: unload.status, ledgers: roll.ledgers };
      const problems = [];
      if (roll.ledgers.length < 2) problems.push(`expected >= 2 ledgers with entries, got ${roll.ledgers.length}`);
      else {
        const [L1, L2] = roll.ledgers;
        const page = await pinnedPage(ctx, "v16-roll", { target: 500, conc: 4, head: { l: L2.ledgerId, e: 249 } });
        problems.push(...checkContiguous(page.items, roll.ledgers));
        if (page.idMismatches.length) problems.push(`${page.idMismatches.length} x-pulsar-message-id header(s) differ from the requested ledger:entry, e.g. ${JSON.stringify(page.idMismatches[0])}`);
        rollOut.idMismatches = page.idMismatches.length;
        if (page.items.length !== 500) problems.push(`window has ${page.items.length} entries, expected 500`);
        for (const it of page.items) {
          const expect = label(Math.floor(((it.l === L1.ledgerId ? 0 : L1.entries) + it.e) / 250));
          if (it.payload !== expect) { problems.push(`payload at ${it.l}:${it.e} is ${it.payload}, expected ${expect}`); break; }
        }
        rollOut.window = { head: page.head, entries: page.entries, ledgersCovered: [...new Set(page.items.map((i) => i.l))], first: page.items[0] && { l: page.items[0].l, e: page.items[0].e, payload: page.items[0].payload }, last: page.items.at(-1) && { l: page.items.at(-1).l, e: page.items.at(-1).e, payload: page.items.at(-1).payload }, ms: page.ms };
      }
      rollOut.problems = problems;
      out.rollover = rollOut;

      // Partitioned: 3 partitions, >= 1500 messages (unbatched), metric B per partition (1 warm-up + 5 reps).
      await mkTopic(ctx, "v16-part", 3);
      await mkSub(ctx, "v16-part", "keepalive");
      await perfProduce(ctx, "v16-part", 1800, ["--disable-batching"]);
      out.partitioned = {};
      for (let i = 0; i < 3; i++) {
        const pn = `v16-part-partition-${i}`;
        const { ledgers } = await ledgerList(ctx, pn);
        const m = await measure(() => pinnedPage(ctx, pn, { conc: 4 }), 5);
        out.partitioned[pn] = { entriesTotal: ledgers.reduce((a, l) => a + l.entries, 0), reps: "1 warm-up + 5", metricB_c4: m };
      }

      await writeEvidence(ctx, "V16-admin-read-throughput.json", out);
      const u = out["v16-unbatched"];
      const sustainedBest = Math.max(u.sustainedSeq.entriesPerSec, u.sustainedC4.entriesPerSec);
      const ruleA = u.metricA.summary.p95 <= 3000;
      // Integrity gate: any gap/dup/short page/id mismatch/straddle-not-run => blocked (not a timing matter).
      const integrityProblems = [...rollOut.problems];
      for (const n of ["v16-unbatched", "v16-batched"]) {
        for (const k of ["metricB_c4", "metricB_c1"]) {
          if (out[n][k].idMismatchTotal) integrityProblems.push(`${n} ${k}: ${out[n][k].idMismatchTotal} message-id header mismatch(es)`);
          if (out[n][k].shortReps) integrityProblems.push(`${n} ${k}: ${out[n][k].shortReps} short page(s)`);
        }
      }
      for (const [pn, v] of Object.entries(out.partitioned)) {
        if (v.metricB_c4.shortReps || v.metricB_c4.lastRep.short) integrityProblems.push(`${pn}: short page (${v.metricB_c4.shortReps} of ${v.metricB_c4.n} reps)`);
        if (v.metricB_c4.idMismatchTotal) integrityProblems.push(`${pn}: ${v.metricB_c4.idMismatchTotal} message-id header mismatch(es)`);
      }
      const timingPass = sustainedBest >= 200 && u.metricB_c4.summary.p95 <= 3000;
      const integrity = integrityProblems.length ? `INTEGRITY PROBLEMS: ${integrityProblems.join("; ")}. ` : "integrity ok (rollover straddle ran, no gaps/dups, message-id headers match, no short pages). ";
      const line = `unbatched: sustained seq ${u.sustainedSeq.entriesPerSec.toFixed(1)} / c4 ${u.sustainedC4.entriesPerSec.toFixed(1)} entries/s; metric B(c4) p95 ${u.metricB_c4.summary.p95.toFixed(0)} ms (c1 p95 ${u.metricB_c1.summary.p95.toFixed(0)} ms); metric A p95 ${u.metricA.summary.p95.toFixed(0)} ms (original rule ${ruleA ? "met" : "NOT met"}). batched: B(c4) p95 ${out["v16-batched"].metricB_c4.summary.p95.toFixed(0)} ms, c4 ${out["v16-batched"].sustainedC4.messagesPerSec.toFixed(0)} real msgs/s. ${integrity}`;
      const verdict = integrityProblems.length ? "blocked" : timingPass ? "confirmed" : "constrained";
      const lead = integrityProblems.length ? "Integrity gate failed: pinned reads cannot be trusted" : timingPass ? "Decision (sustained >= 200 entries/s AND metric B p95 <= 3000 ms, integrity ok): keep B-01/B-03" : "Timing rule not met: supersede B-01/B-03 for a non-durable Reader only";
      return result("V16", verdict,
        `${lead}. ${line}`,
        ["V16-admin-read-throughput.json"]);
    },
  },
];
