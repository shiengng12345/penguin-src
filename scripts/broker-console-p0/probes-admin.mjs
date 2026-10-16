// scripts/broker-console-p0/probes-admin.mjs
import { admin, exec, result, summarize, topicPath, topicUri, SAFE_STATS_QUERY, EARLIEST_STATS_QUERY, writeEvidence } from "./harness.mjs";

async function createTopic(ctx, name, partitions = 0, kind = "persistent") {
  const p = topicPath(ctx, name, kind);
  return partitions > 0
    ? admin(ctx, "PUT", `${p}/partitions`, { body: String(partitions) })
    : admin(ctx, "PUT", p);
}

async function produce(ctx, name, n, extra = []) {
  const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, name), "-m", "p0-msg", "-n", String(n), ...extra]);
  if (r.code !== 0) throw new Error(`produce ${name}: ${r.stderr}`);
}

async function createSub(ctx, name, sub) {
  return admin(ctx, "PUT", `${topicPath(ctx, name)}/subscription/${encodeURIComponent(sub)}`);
}

export const adminProbes = [
  {
    id: "V1",
    async run(ctx) {
      await createTopic(ctx, "v1-plain");
      await createSub(ctx, "v1-plain", "v1-sub");
      await produce(ctx, "v1-plain", 20);
      const r = await admin(ctx, "GET", `${topicPath(ctx, "v1-plain")}/stats?${SAFE_STATS_QUERY}`);
      const subs = r.json?.subscriptions ?? {};
      const s = subs["v1-sub"];
      const need = ["msgBacklog", "msgRateOut", "unackedMessages", "consumers", "type"];
      const missing = s ? need.filter((k) => !(k in s)) : need;
      const topNeed = ["msgRateIn", "msgRateOut", "storageSize", "publishers"];
      const topMissing = topNeed.filter((k) => !(k in (r.json ?? {})));
      await writeEvidence(ctx, "V1-stats.json", r.json);
      const ok = r.status === 200 && missing.length === 0 && topMissing.length === 0 && s.msgBacklog === 20;
      return result("V1", ok ? "confirmed" : "blocked",
        `status ${r.status}; sub fields missing: [${missing}]; topic fields missing: [${topMissing}]; backlog=${s?.msgBacklog}`,
        ["V1-stats.json"]);
    },
  },
  {
    id: "V2",
    async run(ctx) {
      await createTopic(ctx, "v2-part", 3);
      await createSub(ctx, "v2-part", "v2-sub");
      await produce(ctx, "v2-part", 30);
      const agg = await admin(ctx, "GET", `${topicPath(ctx, "v2-part")}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`);
      const per = await admin(ctx, "GET", `${topicPath(ctx, "v2-part")}/partitioned-stats?perPartition=true&${SAFE_STATS_QUERY}`);
      const sum = Object.values(per.json?.partitions ?? {}).reduce((a, p) => a + (p.subscriptions?.["v2-sub"]?.msgBacklog ?? 0), 0);
      const aggBacklog = agg.json?.subscriptions?.["v2-sub"]?.msgBacklog;
      await writeEvidence(ctx, "V2-partitioned-stats.json", { agg: agg.json, per: per.json });
      const ok = agg.status === 200 && aggBacklog === 30 && sum === 30;
      return result("V2", ok ? "confirmed" : "blocked", `agg backlog ${aggBacklog}, per-partition sum ${sum}, metadata.partitions=${agg.json?.metadata?.partitions}`, ["V2-partitioned-stats.json"]);
    },
  },
  {
    id: "V3",
    async run(ctx) {
      await createTopic(ctx, "v3-stats");
      const createdAt = performance.now();
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const freq = Number(cfg.json?.statsUpdateFrequencyInSecs ?? 60) || 60;
      const boundMs = (2 * freq + 10) * 1000;
      const needle = ctx.ns.split("/")[1];
      let polls = 0;
      let hit = null;
      let last = null;
      while (performance.now() - createdAt < boundMs) {
        const r = await admin(ctx, "GET", "/admin/v2/broker-stats/topics");
        polls++;
        last = { status: r.status, bytes: Buffer.byteLength(r.text), ms: r.ms };
        if (r.status === 200 && r.text.includes(needle)) {
          hit = { ...last, lagSecs: +((performance.now() - createdAt) / 1000).toFixed(1) };
          break;
        }
        await new Promise((res) => setTimeout(res, 5000));
      }
      const meta = { statsUpdateFrequencyInSecs: freq, configStatus: cfg.status, boundSecs: boundMs / 1000, polls, first: hit, last };
      await writeEvidence(ctx, "V3-broker-stats-topics.meta.json", meta);
      return result("V3", hit ? "constrained" : "blocked",
        hit
          ? `snapshot lags up to statsUpdateFrequencyInSecs (${freq}s); observed lag ${hit.lagSecs}s; ${hit.bytes} bytes, ${hit.ms} ms at first appearance; per-broker; needs superuser on secured clusters`
          : `scratch namespace never appeared within ${boundMs / 1000}s (${polls} polls, statsUpdateFrequencyInSecs=${freq}); last status ${last?.status}, ${last?.bytes} bytes`,
        ["V3-broker-stats-topics.meta.json"]);
    },
  },
  {
    id: "V4",
    async run(ctx) {
      const timings = {};
      for (const count of [200, 1000]) {
        const names = Array.from({ length: count }, (_, i) => `v4-${count}-${String(i).padStart(4, "0")}`);
        for (let i = 0; i < names.length; i += 16) await Promise.all(names.slice(i, i + 16).map((n) => createTopic(ctx, n)));
        const runs = [];
        for (let rep = 0; rep < 3; rep++) {
          const started = performance.now();
          let statusErrors = 0;
          let i = 0;
          const worker = async () => {
            while (i < names.length) {
              const n = names[i++];
              const r = await admin(ctx, "GET", `${topicPath(ctx, n)}/stats?${SAFE_STATS_QUERY}`);
              if (r.status !== 200) statusErrors++;
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          runs.push({ ms: performance.now() - started, statusErrors });
        }
        timings[count] = { ...summarize(runs.map((r) => r.ms)), statusErrors: runs.map((r) => r.statusErrors), rss: process.memoryUsage().rss };
      }
      await writeEvidence(ctx, "V4-bulk-timing.json", timings);
      const ok = timings[1000].statusErrors.every((e) => e === 0);
      return result("V4", ok ? "confirmed" : "constrained",
        `200 topics median ${timings[200].median.toFixed(0)} ms; 1000 topics median ${timings[1000].median.toFixed(0)} ms (p95 ${timings[1000].p95.toFixed(0)}), concurrency 4`,
        ["V4-bulk-timing.json"]);
    },
  },
  {
    id: "V5",
    async run(ctx) {
      await createTopic(ctx, "v5-redirect");
      const r = await admin(ctx, "GET", `${topicPath(ctx, "v5-redirect")}/stats?${SAFE_STATS_QUERY}`);
      const cluster = await admin(ctx, "GET", "/admin/v2/clusters");
      return result("V5", "constrained",
        `standalone single broker: status ${r.status}, location=${r.headers.get("location")}; clusters=${cluster.text}. Multi-broker 307 routing cannot be reproduced locally: accepted known-unknown, covered by adapter unit tests with a recorded 307 fixture.`,
        []);
    },
  },
  {
    id: "V6",
    async run(ctx) {
      const out = {};
      out.plain = (await createTopic(ctx, "v6-plain")).status;
      out.partitioned = (await createTopic(ctx, "v6-part", 4)).status;
      out.duplicatePlain = (await createTopic(ctx, "v6-plain")).status;
      out.duplicatePartitioned = (await createTopic(ctx, "v6-part", 4)).status;
      out.plainOverPartitioned = (await createTopic(ctx, "v6-part")).status;
      out.nonPersistentPlain = (await createTopic(ctx, "v6-np", 0, "non-persistent")).status;
      out.nonPersistentPartitioned = (await createTopic(ctx, "v6-np-part", 2, "non-persistent")).status;
      out.partitionSuffixName = (await createTopic(ctx, "v6-bad-partition-3")).status;
      const meta = await admin(ctx, "GET", `${topicPath(ctx, "v6-part")}/partitions`);
      out.partMetadata = meta.json;
      await writeEvidence(ctx, "V6-create.json", out);
      const ok = out.plain === 204 && out.partitioned === 204 && out.duplicatePlain === 409 && out.duplicatePartitioned === 409;
      return result("V6", ok ? "confirmed" : "constrained", JSON.stringify(out), ["V6-create.json"]);
    },
  },
  {
    id: "V1b",
    async run(ctx) {
      // Final review I2: how often do /stats rates change vs live counters? Steady produce at
      // ~10 msg/s for ~130 s while polling /stats every 2 s.
      const name = "v1b-rate";
      await createTopic(ctx, name);
      await createSub(ctx, name, "keepalive");
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const freq = Number(cfg.json?.statsUpdateFrequencyInSecs ?? 60) || 60;
      const started = performance.now();
      const perf = exec(ctx, ["bin/pulsar-perf", "produce", topicUri(ctx, name), "-r", "10", "-m", "1300", "-s", "100"]);
      let perfDone = false;
      perf.finally(() => { perfDone = true; });
      const samples = [];
      while (performance.now() - started < 150000) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/stats?${SAFE_STATS_QUERY}`);
        const j = r.json ?? {};
        samples.push({
          t: +((performance.now() - started) / 1000).toFixed(1), status: r.status,
          msgRateIn: j.msgRateIn ?? null, msgInCounter: j.msgInCounter ?? null, bytesInCounter: j.bytesInCounter ?? null,
          backlog: j.subscriptions?.keepalive?.msgBacklog ?? null, publishers: Array.isArray(j.publishers) ? j.publishers.length : null,
          publisherRate: j.publishers?.[0]?.msgRateIn ?? null, perfDone,
        });
        await new Promise((res) => setTimeout(res, 2000));
      }
      const perfResult = await perf;
      const changes = (key) => samples.filter((s, i) => i > 0 && s[key] !== samples[i - 1][key]).map((s) => s.t);
      const rateChanges = changes("msgRateIn");
      const counterChanges = changes("msgInCounter");
      const backlogChanges = changes("backlog");
      const firstCounter = samples.find((s) => (s.msgInCounter ?? 0) > 0)?.t ?? null;
      const firstBacklog = samples.find((s) => (s.backlog ?? 0) > 0)?.t ?? null;
      const firstRate = samples.find((s) => (s.msgRateIn ?? 0) > 0)?.t ?? null;
      const gaps = rateChanges.slice(1).map((t, i) => +(t - rateChanges[i]).toFixed(1));
      const ev = { statsUpdateFrequencyInSecs: freq, pollEverySecs: 2, perfExit: perfResult.code, firstCounter, firstBacklog, firstRate, rateChanges, rateChangeGaps: gaps, counterChangeCount: counterChanges.length, backlogChangeCount: backlogChanges.length, samples };
      await writeEvidence(ctx, "V1b-rate-refresh.json", ev);
      const ok = perfResult.code === 0 && firstRate !== null && firstCounter !== null && rateChanges.length >= 1;
      return result("V1b", ok ? "constrained" : "blocked",
        `statsUpdateFrequencyInSecs=${freq}; ${samples.length} polls @2s; msgInCounter first >0 at ${firstCounter}s and changed on ${counterChanges.length} polls; backlog first >0 at ${firstBacklog}s, changed on ${backlogChanges.length} polls; msgRateIn first >0 at ${firstRate}s, changed only at [${rateChanges}]s (gaps [${gaps}]s); perf exit ${perfResult.code}`,
        ["V1b-rate-refresh.json"]);
    },
  },
  {
    id: "V4b",
    async run(ctx) {
      // Final review I1: what does getEarliestTimeInBacklog=true return, and what does it cost
      // over 1,000 topics that each have a subscription with a backlog (c=4)?
      const pick = (j) => ({
        topicEarliest: j?.earliestMsgPublishTimeInBacklogs ?? null,
        oldestBacklogMessageAgeSeconds: j?.oldestBacklogMessageAgeSeconds ?? null,
        oldestBacklogMessageSubscriptionName: j?.oldestBacklogMessageSubscriptionName ?? null,
        subs: Object.fromEntries(Object.entries(j?.subscriptions ?? {}).map(([n, s]) => [n, { msgBacklog: s.msgBacklog, earliestMsgPublishTimeInBacklog: s.earliestMsgPublishTimeInBacklog ?? null }])),
      });
      const cfgQuota = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      // Part A: one topic, a subscription with backlog 20 and one with backlog 0.
      await createTopic(ctx, "v4b-one");
      await createSub(ctx, "v4b-one", "with-backlog");
      await produce(ctx, "v4b-one", 20);
      await createSub(ctx, "v4b-one", "caught-up");
      const producedAt = Date.now();
      const one = {};
      for (const [label, q] of [["false", SAFE_STATS_QUERY], ["true", EARLIEST_STATS_QUERY]]) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, "v4b-one")}/stats?${q}`);
        one[label] = { status: r.status, ms: r.ms, ...pick(r.json) };
      }
      const firstPub = (await admin(ctx, "GET", `${topicPath(ctx, "v4b-one")}/examinemessage?initialPosition=earliest&messagePosition=1`)).headers.get("x-pulsar-publish-time");
      // Partitioned aggregate with the true scope.
      await createTopic(ctx, "v4b-part", 2);
      await createSub(ctx, "v4b-part", "s");
      await produce(ctx, "v4b-part", 10);
      const pAgg = await admin(ctx, "GET", `${topicPath(ctx, "v4b-part")}/partitioned-stats?perPartition=false&${EARLIEST_STATS_QUERY}`);
      const partitioned = { status: pAgg.status, ...pick(pAgg.json) };

      // Part B: 1,000 topics, each with subscription "s", then pulsar-perf over all of them.
      const N = 1000;
      const names = Array.from({ length: N }, (_, i) => `v4b-bulk-${i}`);
      for (let i = 0; i < N; i += 16) {
        await Promise.all(names.slice(i, i + 16).map(async (n) => { await createTopic(ctx, n); await createSub(ctx, n, "s"); }));
      }
      const perf = await exec(ctx, ["bin/pulsar-perf", "produce", topicUri(ctx, "v4b-bulk"), "-t", String(N), "-r", "3000", "-m", String(N * 3), "-s", "100"]);
      const listed = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop());
      const unexpected = listed.filter((n) => n.startsWith("v4b-bulk") && !names.includes(n));
      const sweep = async (q) => {
        const t0 = performance.now();
        let i = 0, errors = 0, withBacklog = 0, earliestSet = 0, earliestMissing = 0;
        const worker = async () => {
          while (i < names.length) {
            const n = names[i++];
            const r = await admin(ctx, "GET", `${topicPath(ctx, n)}/stats?${q}`);
            if (r.status !== 200) { errors++; continue; }
            const s = r.json?.subscriptions?.s;
            if ((s?.msgBacklog ?? 0) > 0) {
              withBacklog++;
              const e = s.earliestMsgPublishTimeInBacklog;
              if (typeof e === "number" && e > 0) earliestSet++; else earliestMissing++;
            }
          }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        return { ms: performance.now() - t0, errors, withBacklog, earliestSet, earliestMissing };
      };
      const reps = { false: [], true: [] };
      for (let rep = 0; rep < 3; rep++) {
        reps.false.push(await sweep(SAFE_STATS_QUERY));
        reps.true.push(await sweep(EARLIEST_STATS_QUERY));
      }
      const timing = Object.fromEntries(Object.entries(reps).map(([k, v]) => [k, { ...summarize(v.map((x) => x.ms)), reps: v }]));
      // Part C: re-read the single topic once more than backlogQuotaCheckIntervalInSeconds (+10 s)
      // has passed, to see whether the periodic checker fills oldestBacklogMessageAgeSeconds.
      const quotaSecs = Number(cfgQuota.json?.backlogQuotaCheckIntervalInSeconds ?? 60) || 60;
      const waitMs = producedAt + (quotaSecs + 10) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
      const later = {};
      for (const [label, q] of [["false", SAFE_STATS_QUERY], ["true", EARLIEST_STATS_QUERY]]) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, "v4b-one")}/stats?${q}`);
        later[label] = { status: r.status, ...pick(r.json) };
      }
      const laterSecs = +((Date.now() - producedAt) / 1000).toFixed(1);
      const ev = { backlogQuotaCheckIntervalInSeconds: quotaSecs, singleTopic: { producedAt, firstPublishTime: firstPub, immediately: one, afterSecs: laterSecs, later }, partitioned, bulk: { topics: N, perfExit: perf.code, perfStderrTail: perf.stderr.slice(-400), unexpectedTopics: unexpected, timing } };
      await writeEvidence(ctx, "V4b-earliest-time-in-backlog.json", ev);
      const t = timing.true, f = timing.false;
      const allTrueSet = reps.true.every((r) => r.errors === 0 && r.earliestMissing === 0 && r.withBacklog > 0);
      const subE = one.true.subs["with-backlog"]?.earliestMsgPublishTimeInBacklog;
      const ok = perf.code === 0 && allTrueSet && typeof subE === "number" && subE > 0;
      return result("V4b", ok ? "confirmed" : "blocked",
        `single topic: false-scope sub earliest=${one.false.subs["with-backlog"]?.earliestMsgPublishTimeInBacklog}, oldestBacklogMessageAgeSeconds=${one.false.oldestBacklogMessageAgeSeconds}; true-scope sub earliest=${subE} (first publish ${firstPub}), caught-up sub=${one.true.subs["caught-up"]?.earliestMsgPublishTimeInBacklog}, topic earliest=${one.true.topicEarliest}, oldestBacklogMessageAgeSeconds=${one.true.oldestBacklogMessageAgeSeconds}; after ${laterSecs}s oldestBacklogMessageAgeSeconds false/true=${later.false.oldestBacklogMessageAgeSeconds}/${later.true.oldestBacklogMessageAgeSeconds}; partitioned agg sub earliest=${partitioned.subs.s?.earliestMsgPublishTimeInBacklog}. 1,000 topics c=4: false median ${f.median.toFixed(0)} ms (p95 ${f.p95.toFixed(0)}), true median ${t.median.toFixed(0)} ms (p95 ${t.p95.toFixed(0)}); withBacklog/earliestSet per true rep ${reps.true.map((r) => `${r.withBacklog}/${r.earliestSet}`)}; errors ${reps.true.map((r) => r.errors)}; unexpected topics ${unexpected.length}`,
        ["V4b-earliest-time-in-backlog.json"]);
    },
  },
  {
    id: "V6b",
    async run(ctx) {
      // Final review I3 + M7: does the broker's inactive-topic GC delete a freshly created topic,
      // which GETs reveal the effective policy, and what do create/existence checks see afterwards?
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const brokerPolicy = Object.fromEntries(Object.entries(cfg.json ?? {}).filter(([k]) => k.startsWith("brokerDeleteInactive")));
      const nsPolicy = await admin(ctx, "GET", `/admin/v2/namespaces/${ctx.ns}/inactiveTopicPolicies`);
      const created = {};
      created.plain = (await createTopic(ctx, "v6b-plain")).status;
      created.sentOnce = (await createTopic(ctx, "v6b-sent")).status;
      created.partitioned = (await createTopic(ctx, "v6b-part", 2)).status;
      // Partitioned variants whose partitions the broker has loaded: one sent to, one only read.
      created.partitionedSentOnce = (await createTopic(ctx, "v6b-psent", 2)).status;
      created.partitionedReadOnce = (await createTopic(ctx, "v6b-pread", 2)).status;
      const preadStats = await admin(ctx, "GET", `${topicPath(ctx, "v6b-pread")}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`);
      created.partitionedReadOnceStats = preadStats.status;
      created.keptBySub = (await createTopic(ctx, "v6b-kept")).status;
      await createSub(ctx, "v6b-kept", "keepalive");
      created.pinnedByTopicPolicy = (await createTopic(ctx, "v6b-pinned")).status;
      const setPolicy = await admin(ctx, "POST", `${topicPath(ctx, "v6b-pinned")}/inactiveTopicPolicies`, {
        body: JSON.stringify({ inactiveTopicDeleteMode: "delete_when_no_subscriptions", maxInactiveDurationSeconds: 60, deleteWhileInactive: false }),
      });
      await produce(ctx, "v6b-sent", 1);
      await produce(ctx, "v6b-psent", 2);
      // M7: partitioned create over an existing non-partitioned topic (kept alive by a subscription).
      await createTopic(ctx, "v6b-m7");
      await createSub(ctx, "v6b-m7", "keepalive");
      const m7 = await createTopic(ctx, "v6b-m7", 2);
      await new Promise((res) => setTimeout(res, 3000));
      const applied = {};
      for (const n of ["v6b-plain", "v6b-sent", "v6b-part", "v6b-psent", "v6b-pread", "v6b-kept", "v6b-pinned"]) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, n)}/inactiveTopicPolicies?applied=true`);
        const local = await admin(ctx, "GET", `${topicPath(ctx, n)}/inactiveTopicPolicies`);
        applied[n] = { applied: { status: r.status, body: r.json ?? r.text.slice(0, 200) }, topicLevel: { status: local.status, body: local.json ?? local.text.slice(0, 200) } };
      }
      const t0 = Date.now();
      const PARTED = ["v6b-part", "v6b-psent", "v6b-pread"];
      const watch = ["v6b-plain", "v6b-sent", ...PARTED.flatMap((n) => [`${n}-partition-0`, `${n}-partition-1`]), "v6b-kept", "v6b-pinned"];
      const goneAt = {};
      const polls = [];
      while (Date.now() - t0 < 210000) {
        const plain = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop());
        const parted = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}/partitioned`)).json ?? []).map((x) => x.split("/").pop());
        const meta = {};
        for (const n of PARTED) meta[n] = (await admin(ctx, "GET", `${topicPath(ctx, n)}/partitions`)).json?.partitions ?? null;
        const secs = +((Date.now() - t0) / 1000).toFixed(1);
        for (const n of watch) if (!plain.includes(n) && goneAt[n] === undefined) goneAt[n] = secs;
        polls.push({ secs, present: watch.filter((n) => plain.includes(n)), partitionedListed: PARTED.filter((n) => parted.includes(n)), partMetadata: meta });
        await new Promise((res) => setTimeout(res, 5000));
      }
      // After GC: what do the existence-check reads and a re-create see? Each partitioned topic is
      // checked; the interesting one is any whose partitions were deleted while its metadata stayed.
      const after = { partitioned: {} };
      const partitionedList = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}/partitioned`)).json ?? []).map((x) => x.split("/").pop());
      const plainList = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop());
      for (const n of PARTED) {
        const o = {};
        o.metadata = (await admin(ctx, "GET", `${topicPath(ctx, n)}/partitions`)).json;
        o.listedAsPartitioned = partitionedList.includes(n);
        o.partitionsListed = plainList.filter((x) => x.startsWith(`${n}-partition-`));
        // What the Phase 1 summary/workspace reads see on it, and whether they bring partitions back.
        const ps = await admin(ctx, "GET", `${topicPath(ctx, n)}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`);
        o.partitionedStats = { status: ps.status, body: ps.status === 200 ? { msgInCounter: ps.json?.msgInCounter, subscriptions: Object.keys(ps.json?.subscriptions ?? {}), publishers: ps.json?.publishers?.length ?? null } : ps.text.slice(0, 200) };
        const p0 = await admin(ctx, "GET", `${topicPath(ctx, `${n}-partition-0`)}/stats?${SAFE_STATS_QUERY}`);
        o.partition0Stats = { status: p0.status, body: p0.status === 200 ? "200" : p0.text.slice(0, 200) };
        o.partitionsListedAfterReads = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop()).filter((x) => x.startsWith(`${n}-partition-`));
        const reP = await createTopic(ctx, n, 2);
        o.recreatePartitioned = { status: reP.status, body: reP.text.slice(0, 200) };
        const reN = await createTopic(ctx, n);
        o.createPlainSameName = { status: reN.status, body: reN.text.slice(0, 200) };
        o.partitionsListedAfterCreateAttempts = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop()).filter((x) => x.startsWith(`${n}-partition-`));
        after.partitioned[n] = o;
      }
      const rePlain = await createTopic(ctx, "v6b-plain");
      after.recreatePlainAfterGc = rePlain.status;
      const statsGone = await admin(ctx, "GET", `${topicPath(ctx, "v6b-sent")}/stats?${SAFE_STATS_QUERY}`);
      after.statsOnGcTopic = { status: statsGone.status, body: statsGone.text.slice(0, 200) };
      const ev = { brokerPolicy, namespacePolicy: { status: nsPolicy.status, body: nsPolicy.json ?? nsPolicy.text.slice(0, 200) }, created, setTopicPolicy: { status: setPolicy.status, body: setPolicy.text.slice(0, 200) }, m7PartitionedOverPlain: { status: m7.status, body: m7.text.slice(0, 300) }, applied, goneAt, polls, after };
      await writeEvidence(ctx, "V6b-inactive-topic-gc.json", ev);
      const gcOn = String(brokerPolicy.brokerDeleteInactiveTopicsEnabled) === "true";
      const ok = gcOn && goneAt["v6b-plain"] !== undefined && goneAt["v6b-kept"] === undefined && goneAt["v6b-pinned"] === undefined;
      const partLine = PARTED.map((n) => { const o = after.partitioned[n]; return `${n}: partitions gone at ${JSON.stringify([goneAt[`${n}-partition-0`] ?? null, goneAt[`${n}-partition-1`] ?? null])}s, metadata ${JSON.stringify(o.metadata)}, listed ${o.listedAsPartitioned}, partitioned-stats ${o.partitionedStats.status}, partition-0 stats ${o.partition0Stats.status}, partitions after reads [${o.partitionsListedAfterReads}], re-create partitioned ${o.recreatePartitioned.status}, plain same name ${o.createPlainSameName.status}, partitions after attempts [${o.partitionsListedAfterCreateAttempts}]`; }).join("; ");
      // Constrained, not confirmed: create works, but on this broker a created topic does not
      // persist on its own, which the create flow must state (spec §4.6/§6.2).
      return result("V6b", ok ? "constrained" : "blocked",
        `broker ${JSON.stringify(brokerPolicy)}; namespace policy ${nsPolicy.status} ${JSON.stringify(nsPolicy.text.slice(0, 80))}; applied(v6b-plain)=${JSON.stringify(applied["v6b-plain"].applied.body)}; applied(v6b-pinned)=${JSON.stringify(applied["v6b-pinned"].applied.body)}; gone after (s) ${JSON.stringify(Object.fromEntries(Object.entries(goneAt).filter(([n]) => !n.includes("-partition-"))))}; ${partLine}; re-create GC'd plain -> ${rePlain.status}; stats on GC'd topic -> ${statsGone.status}; M7 partitioned over existing plain -> ${m7.status} ${m7.text.slice(0, 120)}`,
        ["V6b-inactive-topic-gc.json"]);
    },
  },
  {
    id: "V6c",
    async run(ctx) {
      // Re-review RI1 / ruling R20: which reads LOAD an unloaded, subscription-less topic, and does
      // that make it GC-eligible? One fresh subject topic per read; untouched controls.
      // "Loaded" = the topic shows up in broker-stats/topics (a snapshot that lags up to
      // statsUpdateFrequencyInSecs); "deleted" = gone from the namespace topic list (partitioned:
      // partitions gone). Both are observed for >= 3 GC cycles after the reads.
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const gcFreq = Number(cfg.json?.brokerDeleteInactiveTopicsFrequencySeconds ?? 60) || 60;
      const statsFreq = Number(cfg.json?.statsUpdateFrequencyInSecs ?? 60) || 60;
      const tp = (n) => topicPath(ctx, n);
      const q = `stats?${SAFE_STATS_QUERY}`;
      // [subject, kind, read label, path or null (namespace-wide reads are issued by the observer too)]
      const subjects = [
        ["v6c-p-control", "plain", "none (control)", null],
        ["v6c-p-list", "plain", "topic list", `/admin/v2/persistent/${ctx.ns}`],
        ["v6c-p-bstats", "plain", "broker-stats/topics", "/admin/v2/broker-stats/topics"],
        ["v6c-p-stats", "plain", "/stats", `${tp("v6c-p-stats")}/${q}`],
        ["v6c-p-pstats", "plain", "partitioned-stats", `${tp("v6c-p-pstats")}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`],
        ["v6c-p-internal", "plain", "internalStats", `${tp("v6c-p-internal")}/internalStats`],
        ["v6c-p-examine", "plain", "examinemessage latest/1", `${tp("v6c-p-examine")}/examinemessage?initialPosition=latest&messagePosition=1`],
        ["v6c-q-control", "partitioned", "none (control)", null],
        ["v6c-q-list", "partitioned", "topic list (+ partitioned list)", `/admin/v2/persistent/${ctx.ns}/partitioned`],
        ["v6c-q-bstats", "partitioned", "broker-stats/topics", "/admin/v2/broker-stats/topics"],
        ["v6c-q-stats", "partitioned", "/stats on the parent", `${tp("v6c-q-stats")}/${q}`],
        ["v6c-q-pstats", "partitioned", "partitioned-stats on the parent", `${tp("v6c-q-pstats")}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`],
        ["v6c-q-internal", "partitioned", "internalStats on the parent", `${tp("v6c-q-internal")}/internalStats`],
        ["v6c-q-examine", "partitioned", "examinemessage latest/1 on the parent", `${tp("v6c-q-examine")}/examinemessage?initialPosition=latest&messagePosition=1`],
        ["v6c-q-p0stats", "partitioned", "/stats on partition-0", `${tp("v6c-q-p0stats-partition-0")}/${q}`],
        ["v6c-q-p0internal", "partitioned", "internalStats on partition-0", `${tp("v6c-q-p0internal-partition-0")}/internalStats`],
        ["v6c-q-p0examine", "partitioned", "examinemessage latest/1 on partition-0", `${tp("v6c-q-p0examine-partition-0")}/examinemessage?initialPosition=latest&messagePosition=1`],
      ];
      const physical = (n, kind) => (kind === "plain" ? [n] : [`${n}-partition-0`, `${n}-partition-1`]);
      // Setup. Plain subjects hold one message (like an idle business topic) and are then unloaded;
      // partitioned subjects are created and never touched (V6b: their partitions stay unloaded).
      const setup = {};
      const plains = subjects.filter((s) => s[1] === "plain").map((s) => s[0]);
      for (const n of plains) setup[n] = { create: (await createTopic(ctx, n)).status };
      await Promise.all(plains.map((n) => produce(ctx, n, 1)));
      for (const n of plains) setup[n].unload = (await admin(ctx, "PUT", `${tp(n)}/unload`)).status;
      for (const [n, kind] of subjects.filter((s) => s[1] === "partitioned")) setup[n] = { create: (await createTopic(ctx, n, 2)).status };
      const loadedSet = (text) => new Set(subjects.flatMap(([n, kind]) => physical(n, kind)).filter((p) => text.includes(`"persistent://${ctx.ns}/${p}"`)));
      const snapshot = async () => {
        const plain = ((await admin(ctx, "GET", `/admin/v2/persistent/${ctx.ns}`)).json ?? []).map((x) => x.split("/").pop());
        const bs = await admin(ctx, "GET", "/admin/v2/broker-stats/topics");
        return { plain, loaded: loadedSet(bs.text) };
      };
      // Baseline: wait one stats cycle + 10 s so the unloads are reflected in broker-stats.
      const baseStart = Date.now();
      const baseline = [];
      while (Date.now() - baseStart < (statsFreq + 10) * 1000) {
        const s = await snapshot();
        baseline.push({ secs: +((Date.now() - baseStart) / 1000).toFixed(1), present: s.plain.filter((p) => p.startsWith("v6c-")).length, loaded: [...s.loaded] });
        await sleep(10000);
      }
      const loadedAtBaseline = baseline.at(-1).loaded;
      // The reads: one per subject, issued together.
      const t0 = Date.now();
      const reads = {};
      await Promise.all(subjects.map(async ([n, , label, path]) => {
        if (!path) { reads[n] = { label, status: null }; return; }
        const r = await admin(ctx, "GET", path);
        reads[n] = { label, status: r.status, body: r.status === 200 ? null : r.text.slice(0, 160) };
      }));
      // Observe >= 3 GC cycles.
      const observeSecs = Math.max(200, 3 * gcFreq + 20);
      const firstLoaded = {}, goneAt = {};
      const polls = [];
      while (Date.now() - t0 < observeSecs * 1000) {
        const s = await snapshot();
        const secs = +((Date.now() - t0) / 1000).toFixed(1);
        for (const [n, kind] of subjects) for (const p of physical(n, kind)) {
          if (s.loaded.has(p) && firstLoaded[p] === undefined) firstLoaded[p] = secs;
          if (!s.plain.includes(p) && goneAt[p] === undefined) goneAt[p] = secs;
        }
        polls.push({ secs, loaded: [...s.loaded], missing: subjects.flatMap(([n, k]) => physical(n, k)).filter((p) => !s.plain.includes(p)) });
        await sleep(10000);
      }
      const meta = {};
      for (const [n, kind] of subjects.filter((s) => s[1] === "partitioned")) meta[n] = (await admin(ctx, "GET", `${tp(n)}/partitions`)).json;
      const table = subjects.map(([n, kind, label]) => {
        const phys = physical(n, kind);
        const loaded = phys.some((p) => firstLoaded[p] !== undefined);
        const deleted = phys.some((p) => goneAt[p] !== undefined);
        return { subject: n, kind, read: label, status: reads[n].status, body: reads[n].body, loadedAfterRead: loaded, firstLoadedSecs: phys.map((p) => firstLoaded[p] ?? null), deleted, goneAtSecs: phys.map((p) => goneAt[p] ?? null), metadata: meta[n] ?? null };
      });
      await writeEvidence(ctx, "V6c-loading-reads.json", { gcFrequencySeconds: gcFreq, statsUpdateFrequencyInSecs: statsFreq, observeSecs, setup, baseline, loadedAtBaseline, reads, table, polls });
      const controls = table.filter((r) => r.read.startsWith("none"));
      const controlsOk = controls.every((r) => !r.loadedAfterRead && !r.deleted) && loadedAtBaseline.length === 0;
      const line = table.map((r) => `${r.subject} [${r.read}] ${r.status ?? "-"}: loaded=${r.loadedAfterRead}${r.loadedAfterRead ? `@${r.firstLoadedSecs.filter((x) => x !== null)}s` : ""} deleted=${r.deleted}${r.deleted ? `@${r.goneAtSecs.filter((x) => x !== null)}s` : ""}`).join(" | ");
      // Constrained: some reads load an idle topic and expose it to GC (or controls failed -> blocked).
      return result("V6c", controlsOk ? "constrained" : "blocked", `gc ${gcFreq}s, observed ${observeSecs}s after the reads; baseline loaded [${loadedAtBaseline}]; ${line}`, ["V6c-loading-reads.json"]);
    },
  },
];
