# Broker Console Redesign — Phase 0 Report

- **Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§10 matrix; amended by this report, see "Spec amendments")
- **Plan:** `docs/superpowers/plans/2026-10-16-penguin-broker-console-phase0.md`
- **Broker:** Apache Pulsar `4.2.4` standalone, container `broker-pulsar-local`, image `apachepulsar/pulsar@sha256:cd5d4a64a32c0770d5d2dbb526169a70081605bbec4b59b73471b68d0a451fb4` (from `docker inspect broker-pulsar-local --format '{{.Image}}'`), Colima Docker on macOS (Darwin 25.5.0). Unauthenticated, no TLS, `forceDeleteNamespaceAllowed=false`, `allowAutoTopicCreation=true` (non-partitioned), `transactionCoordinatorEnabled=false`, `statsUpdateFrequencyInSecs=60`.

## The authoritative full run

This report cites **one complete clean run**. Partial runs from Tasks 2–5 are history evidence only; where they differ from the full run, the difference is listed under "Disagreements with the per-task runs".

| Part | Command | Run ID / log | Started → finished (UTC) | Outcome |
|---|---|---|---|---|
| Node probes (all, no `--only`) | `node scripts/broker-console-p0/run.mjs` | `47819-1792137445526` → `evidence/broker-console-p0/47819-1792137445526/` | `2026-10-16T07:57:25.527Z` → `2026-10-16T08:03:44.319Z` | exit 0; 17 results (V1–V8, V9, V9b, V9c, V10, V13, V13b, V14, V15, V16) |
| Rust live probes | `cd src-tauri && rtk proxy cargo test --test broker_console_p0 -- --ignored --nocapture --test-threads=1 2>&1 \| tee ../evidence/broker-console-p0/rust-20261016-160355.log` | `evidence/broker-console-p0/rust-20261016-160355.log`; scratch namespaces `public/penguin-p0-rs-v11-69428-1792137838285`, `public/penguin-p0-rs-v12-69428-1792137840780` | 2026-10-16 08:03:55 → ≈ 08:05:40 (local log name is UTC+8) | `test result: ok. 2 passed; 0 failed; 0 ignored … finished in 102.62s`; `V12-integrity` problems `[]` |

**R14 supplementary runs** (ruling R14 closed two gaps after the full run; each is a saved, repeatable probe, run in its own scratch namespace):

| Part | Command | Run ID / log | Outcome |
|---|---|---|---|
| V10b (Rust live) | `cd src-tauri && rtk proxy cargo test --test broker_console_p0 v10b -- --ignored --nocapture --test-threads=1 2>&1 \| tee ../evidence/broker-console-p0/rust-v10b-20261016-215003.log` | `evidence/broker-console-p0/rust-v10b-20261016-215003.log`; scratch `public/penguin-p0-rs-v10b-21552-1792158610614` | `test result: ok. 1 passed … finished in 46.21s` (the test now also asserts the verdict is not `blocked` and nothing was missed, and searches `internalStats?metadata=true`); `integrity: []`; `P0-PROCS … "stragglers":false`; `P0-CLEANUP … verifiedGone: true` |
| V12c (Node) | `node scripts/broker-console-p0/run.mjs --only=V12c` | `evidence/broker-console-p0/57061-1792157709227/` (`V12c-chunking.json`, `admin-log.jsonl`) | exit 0; `V12c confirmed`; `problems: []` |

| V7b, V9d (Node, fix round 1) | `node scripts/broker-console-p0/run.mjs --only=V7b,V16b,V9d` | `evidence/broker-console-p0/17514-1792158552570/` | exit 0; V7b, V9d confirmed (its V16b result is superseded by the next row, which adds a control read) |
| V16b (Node, fix round 1) | `node scripts/broker-console-p0/run.mjs --only=V16b` | `evidence/broker-console-p0/19322-1792158583499/` (`V16b-404-reasons.json`) | exit 0; V16b confirmed |

**Final fix wave runs** (final review I1–I4, ruling R19; each probe is saved in `scripts/broker-console-p0/` and ran in its own scratch namespace):

| Part | Command | Run ID / log | Outcome |
|---|---|---|---|
| V1b, V4b, V8b (Node) | `node scripts/broker-console-p0/run.mjs --only=V1b,V4b,V6b,V8b` | `evidence/broker-console-p0/393-1792160061117/` (`V1b-rate-refresh.json`, `V4b-earliest-time-in-backlog.json`, `V8b-messageid-edges.json`) | exit 0; V1b constrained, V4b confirmed, V8b confirmed. Its V6b result is superseded (a verdict bug compared the string `"true"` with a boolean; the evidence itself is valid and agrees with the row below) |
| V6b (Node) | `node scripts/broker-console-p0/run.mjs --only=V6b` | `evidence/broker-console-p0/39950-1792160836597/` (`V6b-inactive-topic-gc.json`) | exit 0; V6b constrained. Supersedes `29436-1792160589807` (same probe before the post-GC read checks were added; same timings and statuses) |
| Preliminary single-probe runs | `--only=V8b`, `--only=V4b` | `96375-1792159964306`, `97815-1792160002321` | same verdicts and shapes as `393` (V4b 1,000 topics: `false` median 774 ms, `true` 866 ms); history only |
| V10b (Rust live, guard regression) | `cd src-tauri && rtk proxy cargo test --test broker_console_p0 v10b -- --ignored --nocapture --test-threads=1` | `evidence/broker-console-p0/rust-v10b-final-20261016-222055.log`; scratch `public/penguin-p0-rs-v10b-22352-1792160456835` | `test result: ok. 1 passed … 45.54s` with the new boundary-checked `scratch_guard` and `docker_host()`; `stragglers:false`; cleanup ok |

Final-wave audit (same `jq` as under "Evidence retention"): 0 non-`GET` requests outside the run's scratch namespace in each of `393` (9,324 requests: GET 6,278, PUT 2,029, DELETE 1,015, POST 2; statuses 200 × 6,267, 204 × 3,042, 404 × 6, 405 × 1, 409 × 3, 500 × 5 = the five V8b reads past the last confirmed entry, by design; no 429), `39950` (279), `29436` (270), `96375` (75) and `97815` (9,022). `namespaces/public` was `["public/default","public/functions"]` after every run.

**Re-review round run** (RI1, ruling R20): `node scripts/broker-console-p0/run.mjs --only=V6c` → `evidence/broker-console-p0/77546-1792161788815/` (`V6c-loading-reads.json`); exit 0; V6c constrained. Audit: 126 requests (200 × 80, 204 × 40, 404 × 3, 405 × 2, 412 × 1, all by design), 0 non-`GET` outside the scratch namespace; `namespaces/public` clean and no `penguin-p0` process in the container afterwards.

Earlier V10b runs (`rust-v10b-20261016-213009.log`, before the consumer-redelivery check; `rust-v10b-20261016-213142.log`, before the verdict assertion and the `metadata=true` search) gave the same sets and the same verdict; `215003` is the cited one. Fix-round Node runs: 0 non-GET requests outside their scratch namespaces (`17514`: 47 requests; `19322`: 25 requests).

**Rust runs have no request-level audit.** The business-safety audit below covers the Node runs only. The Rust live probes (V11, V12, V10b: scratch PUTs incl. `subscription/biz`, binary producers/consumers, the in-container Java consume) are protected by `Scratch::guard` / `Scratch::path`, the scratch-URI checks on every `docker exec`, and the cleanup + `pgrep` checks, but no per-request log was kept. Phase 2 live tests must log every HTTP call and binary-client topic URI.

**Cleanup verification.** `curl -s localhost:8080/admin/v2/namespaces/public` returned `["public/default","public/functions"]` before the Node run, between the Node and Rust runs, and after the Rust run. The Rust log records `P0-PROCS v11/v12 … "stragglers":false` and `P0-CLEANUP v11/v12 Ok(… verifiedGone …)`.

**Business-safety audit of the full Node run** (`admin-log.jsonl`, 75,311 requests): GET 74,045, PUT 1,239, POST 7, DELETE 20. **Non-GET requests outside the scratch namespace `public/penguin-p0-47819-1792137445526`: 0.** Status counts: 200 × 74,042, 204 × 1,254, 404 × 6 (V9c by design), 405 × 3 (V8 parent, V15 parent, cleanup force-delete refused by `forceDeleteNamespaceAllowed=false`, all by design), 409 × 4 (3 × V6, 1 × V13 re-PUT of an existing scratch topic) and 412 × 1 (V6, by design), 503 × 1 (V14 coordinators by design). No 429, no other 5xx. 57,777 `ledger/{l}/entry/{e}` reads, 0 failures.

**No rerun was made.** Both parts passed first time, so no environmental rerun was needed.

**Evidence retention (final review I5, ruling R19).** The per-request logs `evidence/**/admin-log.jsonl` (up to ≈ 56 MB per full run) and the duplicate `admin-log.full.json` that `run.mjs` used to write (it no longer does) are git-ignored by `evidence/**/admin-log*` and are **not** committed, in any form. Everything else under `evidence/broker-console-p0/` (each run's `results.json` and `V*.json`, the `rust-*.log` files: 140 files, ≈ 3.5 MB after this wave; the Rust logs are un-ignored explicitly with `!evidence/broker-console-p0/rust-*.log`, because the repo-wide `*.log` rule would otherwise have dropped every `R` citation) is what this report cites and is meant to be committed with Phase 0. The audit-cited logs are pinned by sha256 so a retained local copy can be checked:

| Run | Cited for | Bytes | sha256 of `admin-log.jsonl` |
|---|---|---|---|
| `47819-1792137445526` | full-run business-safety audit | 54,323,206 | `8be0d9ac5184ca38dbc820d336617218d1e2d7f892c8bed7bd43293a25d14f68` |
| `17514-1792158552570` | fix-round 1 audit (V7b, V9d) | 17,099 | `270afafb400c6ea006551fd4d1b9f3678c8410d9de3e62daee39ea7ffd8a53e1` |
| `19322-1792158583499` | fix-round 1 audit (V16b) | 9,171 | `f8447ec9b6784c7fbabd4d61bf8ae5afc538d7798d3a75cb436d9a1e929ded72` |
| `57061-1792157709227` | V12c request trail | 26,890 | `763aafed71eff7ee5f2eff3598ed2838513ee93efe8601f2750b03c327af2cff` |
| `84915-1792132418379` | runtime-config response (inactive-topic GC settings) | 46,730 | `b3a04425b76f0a14ccdbb38bc0189c35593d7e14e4ea8d24ef65741175cd563a` |
| `393-1792160061117` | final fix wave V1b, V4b, V8b (and superseded V6b) | 22,079,621 | `76044e7ae92e9c62bf5d4a2e5c96f12870774a433e922cb63f5ae49c123518e2` |
| `39950-1792160836597` | final fix wave V6b | 131,011 | `5ecaf1a3ff99e834a314065c66f30b2bcdafe8452353d415abadf08acfba6288` |
| `29436-1792160589807` | V6b before post-GC reads (superseded) | 123,242 | `931024e791c493dc9df02169282ac662aeb83da489f13305275f57eb0f5a0e82` |
| `96375-1792159964306` | preliminary V8b | 38,249 | `c42f3568654762f4bf95fe5800d9fe0151d17b201d5e46ca1e958447febb6a87` |
| `77546-1792161788815` | re-review round V6c | 341,677 | `c2a09a60467b01f712e82ec48e7a0c4e7dec197a4b9adcdbcc1a89b5be4710b6` |
| `97815-1792160002321` | preliminary V4b | 18,891,085 | `32a1b26b348e76c25b5b8f6b03e05eba9a90e9de8c01d2d207f4a846a4c87d7c` |

The audit is reproducible from any such log with one `jq` call (replace the run ID); it prints the number of non-`GET` requests outside the run's scratch namespace, matched at a segment boundary, and must print `0`:

```sh
jq -r --arg ns "public/penguin-p0-47819-1792137445526" 'select(.method != null and .method != "GET" and (.path | test("^/admin/v2/[a-z-]+/" + $ns + "(/|\\?|$)") | not)) | "\(.method) \(.path)"' admin-log.jsonl | wc -l
```

Rerun on `47819` during the final fix wave: `0`; method counts (`jq -r '.method // empty' | sort | uniq -c`) DELETE 20, GET 74,045, POST 7, PUT 1,239, matching the audit above.

## Verdict table

✅ confirmed · ⚠️ constrained (holds with a stated limit or required change) · ⛔ blocked (the assumption is false; the design changes)

Paths below are relative to `evidence/broker-console-p0/`; `F/` = `47819-1792137445526/`, `R` = `rust-20261016-160355.log`.

| # | Assumption | Verdict | Evidence summary | Consequence for phase |
|---|---|---|---|---|
| V1 | Per-topic `/stats` with the pinned safe query returns subscriptions and consumer counts (P1) | ✅ | 200; required subscription fields missing `[]`, topic fields missing `[]`; `msgBacklog` 20 = seeded 20. `F/V1-stats.json` | §6.1 primary source stands. |
| V1b | `/stats` rates are fresh enough to refresh every 5–10 s in the workspace (P1, final fix wave, review I2) | ⚠️ | Steady `pulsar-perf` at 10 msg/s for ≈ 130 s, `/stats` polled every 2 s (75 polls), `statsUpdateFrequencyInSecs`=60. `msgInCounter` and the subscription's `msgBacklog` were live (non-zero from the 2 s poll, changed on 65/75 polls, i.e. every poll while producing). `msgRateIn` stayed 0 until **18.2 s**, changed to 10.0 at 18.2 s and next at **76.6 s** (58.4 s later = one stats tick within the 2 s poll), and fell to 0 at 130.9 s, the first poll after the producer disconnected (`publishers` 1 → 0): the topic rate is the sum over connected publishers. `393-1792160061117/V1b-rate-refresh.json` | Rates are periodic broker averages: label the rate window and its age, never sample the rate series faster than `statsUpdateFrequencyInSecs`, and never use In msg/s to show that a send arrived (a short-lived producer can vanish between ticks); backlog and counters are live (§4.1, §4.2, §6.1 amended). |
| V2 | `partitioned-stats?perPartition=false` aggregates correctly (P1) | ✅ | Aggregate backlog 30 = per-partition sum 30; metadata partitions 3. `F/V2-partitioned-stats.json` | Logical-topic aggregation as specified; no double counting. |
| V3 | `broker-stats/topics` availability, shape, size (P1 accelerator) | ⚠️ | 200, 8,676 B, 3.9 ms. A freshly created scratch topic first appeared after **50.3 s** (11 polls, bound 130 s); `statsUpdateFrequencyInSecs`=60. Per-broker snapshot; superuser on secured clusters. `F/V3-broker-stats-topics.meta.json`. Earlier run `84915-1792132418379`: lag 10 s. | Accelerator only, with snapshot age as freshness; never proof of absence (§6.1 amended). |
| V4 | Bulk `/stats`: 200 / 1,000 topics at concurrency 4 (P1) | ✅ | 200 topics median 205 ms (p95 225); 1,000 topics median 967 ms (p95 996), n=3 each so p95 = max; non-2xx 0/0/0 per rep; 0 × 429 in the whole run; rss 109 MB / 161 MB (includes the in-memory admin log). `F/V4-bulk-timing.json` | Per-topic `/stats` at c=4 refreshes 1,000 topics in < 1 s locally; well inside the 15–30 s cadence. *Superseded for the table by V6c/Invariant 9: `/stats` loads idle topics, so it is used only for an opened topic.* |
| V4b | `getEarliestTimeInBacklog=true` supplies the oldest backlog age at an acceptable bulk cost (P1, final fix wave, review I1) | ✅ | Single topic, 20 entries: with `false` the backlogged subscription's `earliestMsgPublishTimeInBacklog` = **0**, with `true` = `1792160213695` = the first publish time (examinemessage earliest/1); a caught-up subscription (backlog 0) = **-1** with `true`, 0 with `false`; topic-level `earliestMsgPublishTimeInBacklogs` = the same ms with `true`. `oldestBacklogMessageAgeSeconds` = **-1** in both scopes, immediately and again after 70 s (> `backlogQuotaCheckIntervalInSeconds` 60). Partitioned aggregate (`partitioned-stats?perPartition=false`, 2 partitions) carries the subscription's earliest time. 1,000 topics, each with subscription `s` and a backlog (`pulsar-perf -t 1000`, 3,000 msgs; no stray topics), alternating sweeps at c=4: `false` median **961** ms (p95 = max 1,403), `true` median **1,016** ms (p95 = max 1,041), n=3 each; `true` populated the age for 1,000/1,000 backlogged subscriptions in every rep; 0 errors, 0 × 429. Preliminary run `97815`: 774 / 866 ms. `393-1792160061117/V4b-earliest-time-in-backlog.json` | The summary query switches to `getEarliestTimeInBacklog=true` (a deliberate change to the shipped pinned scope); `backlogAge` = observedAt − `earliestMsgPublishTimeInBacklog` (`-1` no backlog, `0` not requested); `oldestBacklogMessageAgeSeconds` is not used (§4.2, §4.5, §6.1 amended). *Since R20/V6c the scope applies to the opened topic's workspace only; the table no longer sweeps `/stats`, so the 1,000-topic numbers bound nothing in the table and the background cost guard is replaced by a per-topic one.* |
| V5 | Admin 307 redirect behaviour on standalone (P1) | ⚠️ | 200, `location=null`, clusters `["standalone"]`: standalone never redirects. **Correction:** the probe summary says "covered by adapter unit tests with a recorded 307 fixture"; **no such fixture exists yet**. It is a Phase 1 follow-up. `F/results.json` (V5) | Multi-broker 307 stays an open item (§6.1 amended); Phase 1 writes the recorded-307 fixture tests. |
| V6 | Create topic status codes (P1) | ✅ | plain 204, partitioned 204, duplicate plain 409, duplicate partitioned 409, plain-over-partitioned 409, non-persistent plain 204, non-persistent partitioned 204, `-partition-N` name 412; partition metadata 4. `F/V6-create.json` | §6.2 status mapping fixed (amended); §4.6 allows non-persistent partitioned. |
| V6b | A created topic stays available for integration work; the effective inactive-topic policy is readable (P1, final fix wave, review I3 and M7) | ⚠️ | Broker: `brokerDeleteInactiveTopicsEnabled=true`, mode `delete_when_no_subscriptions`, frequency 60 s, max-inactive unset (= 60 s), `…PartitionedTopicMetadataEnabled=false`. Namespace `GET …/inactiveTopicPolicies` → 200, empty body (unset). Topic `GET …/inactiveTopicPolicies?applied=true` → `{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":true}` (the broker default) and, for a control with a topic-level policy, `deleteWhileInactive:false`. Polled 207 s: plain topic without subscription and a plain topic sent 1 message both **gone at 65.5 s** (85.7 s in `393`, 75.5 s in `29436`); a 2-partition topic sent 2 messages, and one only read once with `partitioned-stats`, lost both partitions at 65.5 s and **kept its metadata** (`{"partitions":2,"deleted":false}`, still in the partitioned list); a 2-partition topic never touched after creation kept its partitions all 207 s (in `393`/`29436` too: 200/210 s); the subscription-kept and policy-pinned controls survived. After GC: metadata-only topic `partitioned-stats` → **200 with all-zero counters and no subscriptions**, `partition-0/stats` → 404 "Topic partitions were not yet created", neither recreated a partition; re-create partitioned → **409**, plain with the same name → **409**, partitions still absent; re-create the GC'd plain topic → 204; `stats` on the GC'd plain topic → 404 "Topic … not found". **M7:** partitioned create over an existing plain topic → **409** "This topic already exists". `39950-1792160836597/V6b-inactive-topic-gc.json` | Create works but a created topic does not persist by itself on this broker: §4.6/§4.2 show the effective policy's consequence; §6.2 existence check treats partitioned metadata as existing and lists every 409 case; §6.1 marks metadata-only partitioned rows instead of showing zeros; the app never adds a keepalive subscription (B-07 stays create-only, §7). |
| V6c | Background reads can show metrics for idle topics without changing their fate (P1, re-review round, RI1, ruling R20) | ⚠️ | 17 fresh scratch subjects, one per read, all without subscriptions: 7 plain (1 message each, then `unload` 204) and 10 partitioned (2 partitions, never touched). Baseline 70 s: none in `broker-stats/topics`. All reads issued together, then `broker-stats/topics` + topic list polled every 10 s for 200 s (3 GC cycles of 60 s). **Loaded (first in `broker-stats/topics` at 60.2 s) and deleted (gone from the list at 120.5 s):** plain `/stats` 200, plain `internalStats` 200, plain `examinemessage latest/1` 200 (the topic held a message), parent `partitioned-stats` 200 (both partitions), partition-0 `/stats` 200, partition-0 `internalStats` 200, partition-0 `examinemessage` **412** (empty partition: the failed-looking read still loaded it). **Not loaded, not deleted:** both controls, topic list (plain + partitioned) 200, `broker-stats/topics` 200, and the calls that failed: `partitioned-stats` on a plain topic 404 "Partitioned Topic … not found", `/stats` and `internalStats` on a partitioned parent 404 "Topic … not found", `examinemessage` on a parent 405. Partitioned metadata stayed `{"partitions":2}` for all. `77546-1792161788815/V6c-loading-reads.json` | **Invariant 9 (spec §9):** the table, summary row, Subscriptions page, ⌘K and every refresh use only the topic lists and `broker-stats/topics`; idle topics show "idle (not loaded)" with no metrics; loading reads (every successful per-topic read above, plus unprobed `messageid`/`ledger`/`?applied=true`) only for a topic the user opens, behind a confirm when the policy deletes topics or is unknown (§3.2, §4.1, §4.2, §4.5, §6.1, §7, §11). The 404/405 non-loads are not used as a safe path. |
| V7 | `examinemessage` exists and positions correctly (P2a) | ✅ | 50 msgs: latest/1 → `6357:49`, latest/10 → `6357:40`, earliest/1 → `6357:0`, all asserted. `F/V7-examinemessage.json` | Used only to pin the head (positions count entries; see Phase 2 requirements). |
| V7b | `examinemessage` on an existing topic with no messages (P2a, fix round 1) | ✅ | Empty plain topic: latest/1 and earliest/1 → **412** `{"reason":"Could not examine messages due to the total message is zero"}`; empty `…-partition-0` latest/1 → the same 412. Control: after one message latest/1 → 200 `6444:0`. Matches history run `11184-1792136931377` (`v13b` earliest/1..4 → 412). `17514-1792158552570/V7b-empty-topic-examine.json` | Latest on an empty topic or partition = empty page, not an error (§6.3, §8 amended; Phase 2 requirement 6). |
| V8 | `messageid/{timestamp}` resolves per partition (P2a) | ✅ | p0 → 6358:6, p1 → 6359:4; each returned entry published ≥ mid and its predecessor < mid; parent 405 "Get message ID by timestamp on a partitioned topic is not allowed…". `F/V8-messageid-by-time.json` | From-time mode per partition, never the parent. |
| V8b | `messageid/{ts}` edge cases are classifiable for From time (P2a, final fix wave, review I4) | ✅ | Every case returned **200**; each position was read back. Seeded plain topic (entries `10514:0–9`): ts = first publish → `10514:0`; first − 1 ms → `10514:0`; ts = last publish → `10514:9`; last + 1 ms and now + 1 h → **`10514:10` = LAC + 1**, whose read is **500** "LastConfirmedEntry is 10514:9 when reading entry 10"; **ts = 0 → `-1:-1`**, whose read is 404 "Message id not found". Empty topic: ts = now → `10516:0` with LAC `10516:-1` (read → 500), ts = 0 → `-1:-1`. Empty partition beside a non-empty one: ts = now → `10518:0`, LAC `10518:-1` (read → 500); ts = 0 → `-1:-1` on both partitions. Trimmed topic (ledger 10522 trimmed after `skip_all` + `truncate`, ledgers `[10524]`): ts = first publish (inside the trimmed ledger) → `10524:0` = the first surviving entry (= examinemessage earliest/1); ts = 0 → `-1:-1`; ts > last → `10524:5` = LAC + 1. No 404 for an existing topic. `393-1792160061117/V8b-messageid-edges.json` (same in preliminary `96375`) | §6.3 From time and §8 amended: `l:e` ≤ pinned head → start there; `-1:-1` → start at the earliest ledger position, never read as a position; a position after the pinned head → empty page, never read; 404 reasons as V9c/V9d. |
| V9 | Admin peek on a **missing** subscription does not create it (P2a) | ⛔ | Peek 200 (returned `p0-msg`); subs before `[]`, after `["does-not-exist"]`; namespace policy unset. `F/V9-peek-missing-sub.json` | **Peek is never used.** Backlog mode reads the cursor from internalStats (see "V9 consequence"). |
| V9b | Same, with `allowAutoSubscriptionCreation=false` (P2a) | ⛔ | Policy set 204, read back `false`; peek 200; subs before `[]`, after `["does-not-exist"]`, `created: true`. `F/V9b-peek-policy-off.json` | The policy does not protect: peek creates regardless. Confirms the V9 consequence. |
| V9c | Read endpoints do not auto-create a missing topic (P2a) | ✅ | (Non-partitioned names only; out-of-range partition names are covered by V9d.) Broker `allowAutoTopicCreation=true` (non-partitioned). `examinemessage latest/1`, `messageid/{now}`, `ledger/1/entry/0`, `subscription/x/position/1`, `internalStats`, `stats` on a missing name: all 404 "Topic … not found", `createdTopic:false` for every call. `F/V9c-missing-topic.json` | Invariant 3: reading may use the topic GETs among these, **not** peek (`subscription/x/position/1`, banned by V9/V9b) (amended). A 404 with reason "Topic … not found" means the topic does not exist / is gone; other 404 reasons on read are classified by V16b ("Message id not found" → `entryTrimmed`) and V9d ("Topic partitions were not yet created"). |
| V9d | Read endpoints on an out-of-range partition name create nothing (P2a, fix round 1) | ✅ | 3-partition scratch `v9d`; `internalStats`, `ledger/1/entry/0`, `examinemessage latest/1`, `messageid/{now}` on `v9d-partition-9` → all 404 `{"reason":"Topic partitions were not yet created"}`; after each call no `v9d-partition-9` listed and partition metadata still 3. `17514-1792158552570/V9d-out-of-range-partition.json` | Partition list comes from metadata; an index outside it is `readIntegrity` immediately; an index inside it that returns this reason (unprobed: cannot be produced on demand) gets one metadata re-read + retry, then `readIntegrity` (§6.3, §8). |
| V10 | Peek on an existing sub leaves cursors unchanged (P2a) | ✅ | Backlog 40; peeks at 1/5/40 → 200/200/200; markDelete `6362:-1`, read `6362:0`, consumed 0 before and after. `F/V10-peek-cursor.json` | Informational only: peek is not shipped (V9). |
| V10b | Backlog mode without peek: cursor + `ledger/entry` walk predicts the unacknowledged messages, with a non-empty `individuallyDeletedMessages` and batch-index acks (P2a, R14) | ⚠️ | Scratch topic: 30 non-batched entries (i=0–29) + 3 batches of 10 (entries 30/31/32: i=30–39, 40–49, 50–59). Durable scratch sub `biz`: acked 0–9, 12, 13, 15, 20–24 individually; batch-index acks (ack set built by the probe; the vendored crate never sends one) for 41, 44, 47 in entry 31; whole entry 32. Cursor: markDelete `6459:9`, `individuallyDeletedMessages` `[(6459:11..6459:13],(6459:14..6459:15],(6459:19..6459:24],(6459:31..6459:32]]` (open start, closed end; parsed). Entry-level prediction = 14 entries `10,11,14,16–19,25–31` = **peek on existing `biz` (14 entries, position 15 → 404), cursor unchanged before/after, subs unchanged**. Messages: truth from the ack pattern = 29 (`10,11,14,16–19,25–40,42,43,45,46,48,49`); **a Java consumer's redelivery on `biz` received exactly those 29** (the broker tracks the batch-index acks); prediction and peek both = those 29 **plus 41, 44, 47**. No field mentioning "batch" exists in `internalStats`, `internalStats?metadata=true`, `stats` or `stats?getPreciseBacklog=true` (the endpoints searched). `msgBacklog` = 14 with and without `getPreciseBacklog` (entries, not 29 messages). The test asserts the verdict is not `blocked` and that nothing was missed. `rust-v10b-20261016-215003.log` (P0-EVIDENCE id V10b) | **Constrained:** Admin REST exposes acknowledgement state at entry level only. Exact for non-batched entries and untouched batches; for a partially acked batch it returns every message of the entry (a superset, never a miss). §6.3 amended. |
| V11 | Vendored non-durable Reader leaves business cursors unchanged and no residual sub (P2a) | ✅ | Durable `biz-control`: markDelete/read `6396:-1 / 6396:0` before, during, after (`positionsPresent:true`); backlog 30 → 30; reader read 30; subs during `[penguin-reader-481f…, keepalive, biz-control]`, after `[keepalive, biz-control]`; `residualReaderSub:false`. `R` (P0-EVIDENCE id V11) | Fallback-design evidence only. No Reader ships (V16). |
| V12(a) | Unbatched + compressed entries are readable over REST (P2a) | ✅ | `perf-lz4-unbatched` (`-s 8000 --disable-batching -z LZ4`): 61 entries, header `x-pulsar-compression: LZ4`, `x-pulsar-uncompressed-size: 8000` = body length 8000, plain A-Z payloads, `restBodyCompressed:false`, recovered 61 = msgInCounter 61. **The stored 8,078 B/msg figure is not evidence of compression** (it is larger than the payload); the evidence is the header plus the plain body. `R` (V12-summary) | Broker decompresses unbatched entries; no codec crate. |
| V12(b) | Keys inside a compressed batch are recoverable (P2a) | ✅ | `perf-zstd-keyed` (`-mk autoIncrement -z ZSTD -bm 10`): 9 entries (8 batched), 75 msgs; frame walker found keys in 74/74 batched frames (`"0","1",…`); `parse_batch` returned none; the one unbatched entry carries `x-pulsar-partition-key`. `R` | Keys exist only in the frame for batched entries → parse_batch row. |
| V12(t) | Tombstones / `null_value` / `compacted_out` visible over REST (P2b) | ⚠️ | Empty-value messages (vendored batch + `pulsar-client produce -m "" -k k-2`) appear as key + 0-byte payload; SingleMessageMetadata fields 4/9/10 never set by these producers; no `x-pulsar-null-value` header. Compaction PUT 204 → `SUCCESS`; compacted ledger 6421 (2 entries) → `ledger/6421/entry/0,1` 404 "Message id not found". `R` (tombstone-compaction) | Tombstone = key + empty payload in the UI. `null_value` and `compacted_out` are accepted known-unknowns; decoder still reads fields 4/9/10. |
| V12(d) | Encrypted entries are detectable and do not break decoding (P2b) | ✅ | `perf-encrypted` (throwaway RSA key): 9 batched entries, 89 msgs; headers `x-pulsar-is-encrypted: true`, `x-pulsar-base64-encryption-keys`, `-param`, `x-pulsar-num-batch-message`; `parse_batch` fails cleanly (`Err`, no panic) on 9/9 with a garbage frame length of **104,677,070 – 3,697,977,844 bytes** (≈ 105 MB – 3.7 GB; earlier run 68 MB – 4.0 GB). Container key file removed and verified. `R` | Branch on `x-pulsar-is-encrypted` before parsing; detect only, no decryption. |
| V12 chunking (history) | Chunked messages are readable over REST (P2b) | — superseded by V12c, not counted | `pulsar-perf -s 6000000 --chunking --disable-batching`: 30 msgs → 60 entries (5,242,845 + 757,155 B); each entry is one chunk with `x-pulsar-uuid`, `x-pulsar-chunk-id`, `x-pulsar-num-chunks-from-msg: 2`, `x-pulsar-total-chunk-msg-size: 6000000`; `examinemessage` returns one chunk; `msgInCounter` 60 counts chunks. Originally from ad hoc run `88064-1792135273489/V12-chunk.json` (script not preserved); **now re-established by the saved, repeatable V12c probe** (row below, run `57061-1792157709227`). | Phase 2b reassembles by uuid/chunk-id under the memory cap. |
| V12c | Chunked messages reassemble byte-exact from Admin REST reads (P2b, R14) | ✅ | **File case:** `pulsar-client produce -f /pulsar/lib/io.grpc-grpc-netty-shaded-1.75.0.jar --chunking --disable-batching -n 1` (jar copied out read-only with `docker cp`, 10,573,999 B, sha256 `d33d47a9720a3925…`) → 3 entries `6438:0–2` (5,242,844 + 5,242,844 + 88,311 B), each with `x-pulsar-uuid: standalone-2280-2848-0`, `x-pulsar-chunk-id` 0/1/2, `x-pulsar-num-chunks-from-msg: 3`, `x-pulsar-total-chunk-msg-size: 10573999`; reassembled by uuid/chunk-id **byte-equal to the original**, also in reverse read order. `examinemessage` earliest/1 = chunk 0 (5,242,844 B), latest/1 = chunk 2; `msgInCounter` 3. **Perf case:** `pulsar-perf --chunking --disable-batching --size 6000000 -m 3` produced 6 messages (perf overshoots `-m`) → 12 entries (5,242,844 + 757,156 B each); all 6 reassemble to 6,000,000 B, A-Z, identical to each other; `msgInCounter` 12. Chunk entries also carry `x-pulsar-property-chunk-id` / `x-pulsar-property-total-chunks` while `x-pulsar-property` is `{}`. `57061-1792157709227/V12c-chunking.json` | Reassembly by uuid in chunk-id order is proven; it does not depend on read order. Pure helper `scripts/broker-console-p0/chunks.mjs` with offline tests. |
| V12 decompression | Batched LZ4/ZLIB/ZSTD/Snappy are readable via REST (P2a) | ✅ | perf-lz4 24/24 parsed, 240 msgs; zlib 15/15, 151; zstd 17/17, 169; snappy 23/23, 229; every payload byte-equal to perf-none; body length = `x-pulsar-uncompressed-size` (e.g. LZ4 entry 0: batch-size 1104 stored, uncompressed 10090 = body); `restBodyCompressed:false` everywhere; `examinemessage` also decompressed. `R` | No `compression` feature or codec crate needed for reading. |
| V12 parse_batch metadata | `parse_batch` exposes per-message key, properties, event time (P2a) | ⚠️ | `vendored-none` (batch 10): 2 entries, 20 msgs; payloads match, **keysMatch false, propsMatch false**; frame walker: keys/props/event_time in body 20/20. Batched entries carry no partition-key/event-time header and `x-pulsar-property` is `{}`. `vendored-nobatch`: keys, props, event time in headers, all match. `R` | Required change: extend `batch_frame.rs` to decode SingleMessageMetadata fields 1, 2, 4, 5, 6, 7, 8, 9, 10 (§6.3 amended). |
| V12 vendored producer compression | The vendored producer can emit LZ4/ZLIB/ZSTD/Snappy (P2a/Stage C) | ⚠️ | `Compression::Lz4/Zlib/Zstd/Snappy` do not exist at compile time: cfg-gated behind the crate's `compression` feature, which `src-tauri/Cargo.toml` leaves off. Recorded `supported:false` for all four. `R` | Reading is unaffected. Sending compressed messages needs a Cargo feature decision if Stage C wants it. |
| V12 5xx | `ledger/entry` reads are reliable (P2a) | ⚠️ | Full run: 0 failures in 57,777 Node reads and 0 `entryFailures` in every Rust row. Task 4 run 1 (`rust-20261016-151446.log`): one HTTP 500 ("An unexpected error occurred in the server") on `vendored-nobatch` entry 0, ≈ 1 in 750 reads, not recurring. | Phase 2 retries a 5xx on one entry with bounded backoff, then reports `transport`. |
| V13 | Schema registry versions for JSON/Avro/Protobuf/KeyValue (P2b) | ✅ | AVRO v0/v1 upload 200/200, fetch by version 200/200 with matching data; JSON 200/200; PROTOBUF_NATIVE (hand-encoded FileDescriptorSet) 200/200; KEY_VALUE 200/200. `F/V13-schemas.json` | 2b decoders can fetch by version. Encoding facts for KEY_VALUE/PROTOBUF_NATIVE recorded below. |
| V13b | Messages carry a schema version that resolves (P2b) | ✅ | Produced v0 `{"id":1}` ×2 and evolved v1 `{"id":2,"note":null}` ×2 (`--disable-batching`); 8 reads (ledger/entry + examinemessage), 8 with `x-pulsar-base64-schema-version`; `AAAAAAAAAAA=` → 0, `AAAAAAAAAAE=` → 1, both fetched 200. `F/V13b-schema-version-on-messages.json` | Decode the header as an 8-byte big-endian version, resolve with `GET …/schema/{v}`. |
| V14 | Transaction markers / aborted messages visible (P2b) | ⚠️ | Observed but semantics untested: every entry read over REST carries `x-pulsar-txn-uncommitted: false` (222 occurrences in `rust-20261016-160355.log`). `GET /admin/v3/transactions/coordinators` 503 "This Broker is not configured with transactionCoordinatorEnabled=true."; runtime config `transactionCoordinatorEnabled=false`. Broker not reconfigured. `F/V14-transactions.json` | Accepted known-unknown; Phase 2b uses recorded binary fixtures of marker and aborted entries. |
| V15 | Parent peek 405, per-partition works (P2a) | ✅ | Parent 405 "Peek messages on a partitioned topic is not allowed"; partition-0 200. `F/V15-partitioned-peek.json` | Partitions always read per partition (peek itself is not shipped). |
| V16 metric A | Sequential `examinemessage latest/k` reaches a 500-message page ≤ 3 s p95 (informational under R9) | ⚠️ | Unbatched N=20: median 1,675, **p95 2,357**, max 2,364 ms (warm-up 2,598 discarded) — meets the original rule in this run. Across runs it straddles the line: run `97978` p95 **3,454** ms (fails). Batched (≥ 500 real msgs, 89 calls): p95 451 ms. `F/V16-admin-read-throughput.json` | Not used: it is also incorrect under live production (moving head). Not decisive. |
| V16 metric B | Pinned page (latest/1 → backward `ledger/entry`, c=4) reaches 500 messages ≤ 3 s p95 (decisive, R9) | ✅ | Unbatched N=20: median 531, **p95 791**, max 1,161 ms; 0 id mismatches, 0 short pages. Batched: p95 183 ms (91 entries / 513 msgs). c=1 (informational): p95 2,432, **max 3,541** ms. | **Keep B-01/B-03; Admin-REST-only reading.** Use the c=4 pool; c=1 headroom is thin. |
| V16 sustained | ≥ 200 entries/s sustained | ✅ | Unbatched 10,001 entries: sequential **340.0**, c=4 **1,086.1** entries/s. Batched 1,742 entries / 10,011 msgs: sequential 395.4 entries/s (2,272 msgs/s), c=4 1,404.6 entries/s (8,072 msgs/s). | Budget of 10,000 msgs / 10 s is reachable at c=4. |
| V16 rollover | A pinned page across a ledger boundary is contiguous | ✅ | Unload 204 → ledgers 6372 (3,000) and 6374 (3,000; open ledger, `entries` reported via `currentLedgerEntries`); window 6372:2750 → 6374:249 = 500 entries, payload chunk-11 → chunk-12, 0 gaps/dups, 0 id mismatches, 468 ms. | Walk uses the internalStats ledger list; never `entryId − N`. |
| V16 partitioned | Per-partition pinned pages meet the rule | ✅ | 3 partitions × 602 entries, 1 warm-up + 5 reps, c=4: p95 448 / 483 / 584 ms; 0 mismatches, 0 short reps. Per-partition only, not a merged page. | Partitions read independently and merged in the app (§4.4 ordering). |
| V16b | 404 classes on `ledger/entry` (P2a, fix round 1) | ✅ | Missing topic → 404 `{"reason":"Topic persistent://…/v16b-missing not found"}`. Live topic `v16b`: ledger 6453 read 200 (`6453:0`) as a control; after unload + `skip_all` the broker trimmed the consumed ledger itself (no retention) and the same read → 404 `{"reason":"Message id not found"}` while the topic still existed (`truncate` 204 afterwards, same 404; ledgers `[6453]` → `[6455]`). Nonexistent ledger on the live topic → the same 404 "Message id not found". **Entry past the open ledger's end → 500** `LastConfirmedEntry is 6455:4 when reading entry 10`. Also seen earlier: 404 "Message id not found" on compacted ledger 6421 (V12(t)) and 404 "Topic … not found" on inactive-topic GC (run `51592`). `19322-1792158583499/V16b-404-reasons.json` | 404 reason decides: `topicGone` vs non-fatal `entryTrimmed` (§6.3, §8 amended; Phase 2 requirement 2). Never read past the pinned head / `currentLedgerEntries` (requirement 19). |

**Count:** 40 counted rows — ✅ 26 · ⚠️ 12 · ⛔ 2. The re-review round added V6c ⚠️ (previously 39 — ✅ 26 · ⚠️ 11 · ⛔ 2). The final fix wave added V1b ⚠️, V4b ✅, V6b ⚠️ and V8b ✅ (previously 35 — ✅ 24 · ⚠️ 9 · ⛔ 2). R14 added V10b ⚠️ and V12c ✅; fix round 1 added V7b ✅, V9d ✅ and V16b ✅ and took the history "V12 chunking" row out of the count (V12c supersedes it, review M3). The V12 sub-row tombstones is now labelled V12(t) so it no longer collides with the V12c probe id.

## V16 transport decision

**Rule (spec §10, unchanged thresholds):** Admin-REST-only reading must sustain **≥ 200 entries/s** and reach a 500-message page in **≤ 3,000 ms p95**. Under ruling R9 (recorded before the N=20 measurement) the decisive page metric is **metric B** — the pinned page that Phase 2 must use anyway for correctness — and metric A is reported for transparency only. The gate also requires integrity (rollover straddle ran, no gaps/duplicates, every `x-pulsar-message-id` equals the requested `ledger:entry`, no short pages).

| Measure | Full run `47819` | Threshold | Pass |
|---|---|---|---|
| Sustained, unbatched, best of seq / c=4 | 340.0 / **1,086.1** entries/s | ≥ 200 | yes (sequential alone also passes) |
| Metric B (c=4) p95, unbatched 500 msgs | **791 ms** | ≤ 3,000 | yes (max 1,161) |
| Metric B (c=4) p95, batched ≥ 500 msgs | 183 ms | ≤ 3,000 | yes |
| Integrity | 0 mismatches, 0 gaps/dups, 0 short pages | must hold | yes |
| Metric A p95 (informational) | 2,357 ms | ≤ 3,000 | yes in this run; failed in run 97978 |

**Decision: keep B-01/B-03. Phase 2 reads messages through Admin REST only; the shipped app constructs no Consumer, Reader or TableView.** Every N=20 run (`61767`, `76413`, `9952`, `47819`) agrees: metric B (c=4) p95 564–791 ms, sustained c=4 1,086–1,582 entries/s.

Caveats carried into Phase 2:
- Concurrency 1 is not safe headroom: metric B c=1 p95 reached 2,531 ms (run 61767) and 2,432 ms here, with a max of 3,541 ms. Phase 2 must use the c=4 pool.
- Every timing includes the probe's per-call `admin-log.jsonl` append, so the numbers are slightly pessimistic.
- Local loopback only; a remote QAT broker adds network latency per entry (see known-unknowns).

## V9 consequence: backlog mode never peeks

V9 and V9b show that `GET …/subscription/{sub}/position/{n}` on a missing subscription returns 200 **and creates the subscription**, even with `allowAutoSubscriptionCreation=false`. A check-then-peek would leave a race window in which a deleted business subscription is recreated by a read, so peek is removed from the design entirely.

**Replacement (adopted in §6.3):**
1. `GET …/internalStats` on the partition. If `cursors[sub]` is absent → `subscriptionNotFound`; nothing is created (internalStats on a missing topic is 404 and creates nothing, V9c).
2. Start at the first position in `internalStats.ledgers` after `markDeletePosition` (not "+ 1": markDelete can be `l:-1`, as in V11 `6396:-1`, or the last entry of a closed or trimmed ledger; V10b enumerates all ledger positions and filters `> markDelete`).
3. Skip the acknowledged ranges listed in `individuallyDeletedMessages`.
4. Walk forward with `ledger/{l}/entry/{e}` (V16 proved the walk, including across ledgers) up to a head pinned at the start of the read.

Evidence status of the replacement: proven by V10b (ruling R14). With out-of-order acks, `individuallyDeletedMessages` was the non-empty string `[(6459:11..6459:13],(6459:14..6459:15],(6459:19..6459:24],(6459:31..6459:32]]`; ranges are open at the start and closed at the end. Starting at the first ledger position after markDelete and skipping those ranges predicted exactly the 14 entries that peek on the existing subscription returned. The one limit is batch-index acknowledgement: none of the endpoints searched (`internalStats` ± `metadata=true`, `stats` ± `getPreciseBacklog`) exposes it, so for a partially acknowledged batch the walk returns every message of that entry (in V10b: 41, 44, 47 were acknowledged and still returned, while a consumer's redelivery confirmed the broker had recorded them). The read never omits an unacknowledged message. §6.3 states this constraint.

## Spec amendments

All edits are in `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md`.

### §6.1 Source strategy

Before:
> - **Primary:** per-topic `/stats` using the existing pinned safe query, with bounded concurrency **enforced in Rust** (4 in-flight Admin requests per connection, visible priority first). `/stats` only. `internalStats`, schema and policies stay on-demand in the topic workspace.
> - **Accelerator:** `/admin/v2/broker-stats/topics`, used only if Phase 0 confirms availability and permissions and the capability probe reports it. It is merged per broker; multi-broker coverage is reported, never assumed.
> - **Admin redirects (307):** follow only the existing allowlist policy. Phase 0 decides the routing design.

After:
> - **Primary (confirmed by Phase 0 V1/V2/V4):** per-topic `/stats` using the existing pinned safe query, with bounded concurrency **enforced in Rust** (4 in-flight Admin requests per connection, visible priority first). `/stats` only. `internalStats`, schema and policies stay on-demand in the topic workspace. Phase 0 measured 1,000 topics at concurrency 4 well inside one refresh interval with no 429s (numbers in the Phase 0 report).
> - **Accelerator (constrained by Phase 0 V3):** `/admin/v2/broker-stats/topics`, used only if the capability probe reports it. It is a periodic per-broker snapshot that lags live state by up to the broker's `statsUpdateFrequencyInSecs` (60 s on the local broker), so a topic created moments ago can be absent. Rows from it carry the snapshot age as freshness and are never treated as proof that a topic does not exist. It is merged per broker; multi-broker coverage is reported, never assumed. It needs superuser on secured clusters.
> - **Admin redirects (307):** follow only the existing allowlist policy. Standalone never redirects (Phase 0 V5), so multi-broker 307 routing remains an **open item**: it is covered by adapter unit tests against a recorded 307 fixture (to be written in Phase 1) and listed as an accepted known-unknown in the Phase 0 report.

(The failure-handling bullet between them is unchanged.)

### §6.2 Create semantics

Before:
> - the non-persistent equivalents, if Phase 0 confirms them

After:
> - the non-persistent equivalents `PUT /admin/v2/non-persistent/…` and `…/partitions` (Phase 0 V6 confirmed both return 204)
> - **Status semantics (Phase 0 V6, Pulsar 4.2.4):**
>   - `204` → created (plain, partitioned, non-persistent plain and non-persistent partitioned alike).
>   - `409` → `alreadyExists`, for a duplicate plain topic, a duplicate partitioned topic, **and** a plain topic whose name is already a partitioned topic.
>   - `412` → `invalidName` for a name ending in `-partition-N`. The client-side validation in §4.6 still rejects it first; the 412 mapping is the backstop.

### §4.6 Create Topic validation (follows from V6)

Before:
> - Non-persistent with partitions > 0 is allowed only if Phase 0 confirms the endpoint supports it.

After:
> - Non-persistent with partitions > 0 is allowed (Phase 0 V6 confirmed the endpoint returns 204).

### §6.3 `broker_query_messages` — rewritten for Admin-REST-only reading

Before (mechanics, decoding and partition bullets):
> - **Port:** a new port, `BrokerMessageRead`, kept separate from `BrokerAdmin` so the audit boundaries stay distinct.
> - …
> - **Mechanics by mode:**
>   - **Latest:** per partition, `examinemessage?initialPosition=latest&messagePosition=k` (or the Phase-0-chosen equivalent) locates a start. A Reader on a **random-named non-durable subscription** then reads forward to the recorded upper bound, unbatches, and keeps the newest N. The app never computes `entryId − N` across ledgers.
>   - **Backlog:** per partition, `subscription/{sub}/position/{n}` (Admin peek), only if Phase 0 proves it does not create a missing subscription on 4.2.4. Otherwise a design fallback is chosen in Phase 0 (for example, pre-verifying the subscription exists and accepting only that race window after documenting it, or a Reader from the subscription's `markDeletePosition` read via internal stats). The app never binds a business subscription.
>   - **From time:** per partition, `messageid/{timestamp}` → Reader seek → read forward, with boundaries verified.
>   - **From ID:** Reader seek to the ID → read forward.
> - …
> - **Decoding:** … The existing `batch_frame.rs` parser is extended to keep per-message properties and partition key.
> - **Partitioned topics:** always read per partition. Parent-topic peek is known to return 405.

After (abridged here; the full text is in the spec):
> - **Transport (decided by Phase 0 V16):** Admin REST only. Rules B-01/B-03 stay intact: the shipped app constructs no Consumer, Reader or TableView. Phase 0 measured the pinned-page method below at a p95 of 564–791 ms for a 500-message page across four runs, and > 1,000 entries/s sustained at concurrency 4 …
> - **Port:** … It issues Admin REST `GET`s only, through the same endpoint guard, with bounded concurrency **4** enforced in Rust (the same per-connection budget as §6.1).
> - **Endpoints (all `GET`; the four topic endpoints were proven by Phase 0 V9c not to create a missing topic, and the schema `GET` reads only the registry):** `examinemessage`, `ledger/{ledgerId}/entry/{entryId}`, `messageid/{timestamp}`, `internalStats`, schema `GET …/schema/{version}`. Subscription peek is **never** used: Phase 0 V9/V9b showed it creates a missing subscription even with `allowAutoSubscriptionCreation=false`.
> - **Entry walk (shared by every mode):** ledger list from `internalStats.ledgers`, open ledger via `currentLedgerEntries`; never `entryId − N` across ledgers; `x-pulsar-message-id` must equal the requested `ledger:entry`; 5xx → bounded retry with backoff; 404 mid-read → topic gone, one-sentence warning. *(Superseded by Fix round 1/2 — see "Fix round 1 amendments" and "Fix round 2 amendments" below and the current spec.)*
> - **Latest:** pin the head with `examinemessage … latest&messagePosition=1`, then walk `ledger/entry` backwards, unbatching, until N messages. Pinning is required for correctness. `messagePosition` counts entries and clamps past the end, so it is used only for the head.
> - **Backlog:** `internalStats.cursors[sub]`; absent → `subscriptionNotFound`; otherwise walk forward from `markDeletePosition` + 1, skipping `individuallyDeletedMessages`, up to a pinned head. Never binds or peeks a business subscription. *(Superseded by Fix round 1/2 — see "Fix round 1 amendments" and "Fix round 2 amendments" below and the current spec.)*
> - **From time:** per partition, `messageid/{timestamp}` → walk forward. The parent returns 405 and is never asked.
> - **From ID:** walk forward from the given `ledger:entry`.
> - **Decoding:** broker-side decompression (no codec crate); branch on `x-pulsar-num-batch-message`; single-entry metadata from headers; batched metadata only in the frame; `parse_batch` decodes SingleMessageMetadata fields 1, 2, 4, 5, 6, 7, 8, 9, 10; branch on `x-pulsar-is-encrypted` before parsing (detect only); chunk reassembly by `x-pulsar-uuid` / `x-pulsar-chunk-id` under the memory cap; `x-pulsar-base64-schema-version` as an 8-byte big-endian version; KEY_VALUE schema shape; tombstone = key + 0-byte payload, `compacted_out` not reachable through `ledger/entry`.
> - **Partitioned topics:** always read per partition; cross-partition pages are merged as in §4.4. Parent-topic peek and parent `messageid` both return 405. *(Superseded by Fix round 1/2 — see "Fix round 1 amendments" and "Fix round 2 amendments" below and the current spec.)*

Removed: every mention of a Reader, Reader seek and the "design fallback chosen in Phase 0" in §6.3. The Request, Response, Budget, Privacy and Non-persistent bullets are unchanged.

### §8 Error handling (follows from §6.3)

Before:
> - **Message read:** maps `subscriptionNotFound` (never auto-created), `partitionedParentPeek`, `budgetExceeded` (→ truncated, not an error), `decodeFailed` (per message) and `transport`.

After:
> - **Message read:** maps `subscriptionNotFound` (never auto-created), `partitionedParent` (a parent-topic call that returns 405), `topicGone` (404 mid-read), `budgetExceeded` (→ truncated, not an error), `decodeFailed` (per message) and `transport` (after bounded 5xx retry). *(Superseded by Fix round 1/2 — see "Fix round 1 amendments" and "Fix round 2 amendments" below and the current spec.)*

### §9 Safety invariants

Invariant 3, before:
> 3. Viewing messages never changes any **business** subscription cursor (`markDeletePosition` and `readPosition` are identical before and after, with business consumers quiesced) and never creates a topic or subscription.

After:
> 3. Viewing messages never changes any **business** subscription cursor (`markDeletePosition` and `readPosition` are identical before and after, with business consumers quiesced) and never creates a topic or subscription. Reading uses only the `GET` endpoints listed in §6.3; Phase 0 V9c proved the topic endpoints among them do not create a missing topic. Subscription peek is never used, because Phase 0 V9/V9b proved it creates a missing subscription even with the namespace policy off.

Invariant 4, before:
> 4. Reader subscriptions are random-named, non-durable, and cleaned up on completion, cancel, error and app quit.

After:
> 4. The shipped app constructs no Consumer, Reader or TableView (B-01/B-03 intact, Phase 0 V16). Message reading has no subscription of its own to clean up, and its path issues only Admin REST `GET`s.

Added:
> 8. The shipped allowlist contains no subscription peek route (`subscription/*/position/*`). Phase 2 tests assert its absence alongside Invariant 7.

### §10 Phase 0 validation matrix

Added rows (after V9 and V13):
> | V9b | Same as V9 with the namespace policy `allowAutoSubscriptionCreation=false` (P2a, added in Phase 0) | Set the policy on the scratch namespace, read it back, peek a nonexistent sub; list subs after |
> | V9c | Do the read endpoints (`examinemessage`, `messageid`, `ledger/entry`, peek, `internalStats`, `stats`) auto-create a **missing** topic? (P2a, added in Phase 0) | Call each on a missing scratch topic name with broker `allowAutoTopicCreation=true`; list topics after |
> | V13b | Messages read through Admin REST carry a schema version that resolves to the registry entry (P2b, added in Phase 0) | Produce with schema v0 then an evolved v1; read `x-pulsar-base64-schema-version` via `ledger/entry` and `examinemessage`; fetch each version |

Added before the decision rule:
> **V16 decision: decided — Admin REST only; B-01/B-03 stay intact** (Phase 0 ruling R9: the decisive page metric is the pinned page of §6.3; the thresholds below are unchanged). Evidence, numbers and all earlier samples: `docs/broker/console-redesign-phase0-report.md`.

### §11 Testing strategy (follows from Invariant 4)

Before:
> - the cursor-invariance proof (Invariant 3)
> - Reader subscription cleanup (Invariant 4)

After:
> - the cursor-invariance proof (Invariant 3), including "no subscription and no topic created" after reading a missing subscription and a missing topic
> - the transport proof (Invariant 4): the message-read path issues Admin REST `GET`s only

### R14 amendments (§6.3 backlog and chunks, §7, §10)

- **§6.3 Backlog:** now states the `individuallyDeletedMessages` format (`[(l:e..l:e], …]`, open start, closed end, may cross ledgers) and the V10b constraint: acknowledgement state over Admin REST is entry-level only; batch-index acks are not exposed; a partially acknowledged batch is returned whole (superset, never a miss); the app never presents per-message ack state for batched entries in backlog mode; `msgBacklog` counts entries.
- **§6.3 Chunks:** "`examinemessage` returns only chunk 0" corrected to "returns one chunk entry (earliest/1 → chunk 0, latest/1 → the last chunk)"; the `x-pulsar-property-chunk-id` / `-total-chunks` headers are recorded; V12c cited. Evidence-forced by V12c.
- **§7:** "Message reading must not create subscriptions or topics. This is proven in Phase 0 and regression-tested." → peek **does** create a missing subscription (V9/V9b), so it is never used; the endpoints used (`examinemessage`, `messageid`, `ledger/entry`, `internalStats`) name no subscription and do not create a missing topic (V9c); both properties are regression-tested.
- **§10:** rows V10b and V12c added.

### Fix round 1 amendments (review I1–I3, M4–M6, M11, M12; rulings R16, R17)

- **§3.2, §4.1, §4.2, §4.4, §4.5, §6.1, §12 (R16, I1):** every place that shows `msgBacklog` now says it is the broker's figure, which counts **entries** for batched topics with or without `getPreciseBacklog` (V10b: 14 entries holding 29 messages, `msgBacklog` 14 in both queries). It is labelled "Backlog" with an ⓘ tooltip, never "messages"; §3.2 no longer implies that a precise backlog is an exact message count; §4.5 notes that its thresholds compare entries.
- **§6.3 entry walk and §8 (I2, V16b, V9d):** 404 classified by reason — "Topic … not found" → `topicGone`; "Message id not found" on a live topic → new non-fatal `entryTrimmed` (refresh ledgers, continue, one sentence); "Topic partitions were not yet created" → integrity error. Never read past the pinned head / `currentLedgerEntries` (500 LastConfirmedEntry).
- **§6.3 Latest and §8 (I3, V7b):** 412 "total message is zero" on an empty topic or partition → empty page, not an error.
- **§6.3 Backlog (M5, M6, M12):** batch-index state "not exposed by `internalStats` (± `metadata=true`) or `stats` (± `getPreciseBacklog`), the endpoints searched" instead of "any other GET"; cross-ledger ranges "not observed live"; start at the first ledger position after `markDeletePosition`, not "+ 1".
- **§6.3 Partitioned, §8, §10 (M4):** parent peek removed from §6.3; `partitionedParent` kept as a defensive guard only; §10 V14/V16 rows and the V16 decision rule tagged as original Phase 0 wording superseded by the decision line.
- **§10:** rows V7b, V9d, V16b added. **§11 (M11, I3):** live tests added for Latest on an empty topic, the V10b backlog shape, the V12c chunk shape and the V16b 404 classification.

### Fix round 2 amendments (re-review N1–N4 + cosmetic; ruling R18)

- **§8 (N1):** one new code `readIntegrity` covers a message-id mismatch, a partition index outside metadata (or still "not yet created" after one re-read + retry), a read past the open ledger's last confirmed entry (500 "LastConfirmedEntry …"), and `entryTrimmed` exceeding its bound. §6.3 references it at each of those rules.
- **§6.3 (N2):** "Topic partitions were not yet created": index outside the partitioned metadata → `readIntegrity` immediately (V9d); index inside → re-read metadata, retry once, then `readIntegrity`. The in-metadata case is unprobed (cannot be produced on demand); the retry is the safe default.
- **§6.3 (N3):** `entryTrimmed` refreshes the ledger list at most once per ledger and 3 times per read; a ledger absent after refresh is skipped as trimmed; a still-listed ledger that 404s, or a 4th refresh → `readIntegrity`. §11 tests added for the bound and for `readIntegrity`.
- **Report (N4):** the original "After" quotes for §6.3 entry walk, Backlog, Partitioned and §8 Message read are marked superseded.
- **§3.2 (cosmetic):** `≈` only for a non-zero backlog; 0 is exact and renders `0`. *(Wording superseded by the final fix wave, M5: 0 is the broker's reported figure, not "exact"; it still renders `0` without `≈`.)*

### Final fix wave amendments (final review I1–I5, M1–M9; ruling R19)

- **§6.1, §4.1, §4.2, §4.5 (I1, V4b):** the summary query uses `getEarliestTimeInBacklog=true` (all other pinned parameters unchanged; the shipped `TOPIC_STATS_REQUEST_SCOPE` and its pinned test change deliberately). `backlogAge` = observedAt − `earliestMsgPublishTimeInBacklog`; `-1` → no backlog, `0` → "not measured"; `oldestBacklogMessageAgeSeconds` is not used. Cost guard: if a background pass exceeds half the visible refresh interval, background coverage falls back to `false` and its rows show age "not measured"; the §4.5 amber age rule runs only where the age was measured, with an "age measured X/Y" caption.
- **§6.1, §4.1, §4.2 (I2, V1b):** rates are broker averages refreshed every `statsUpdateFrequencyInSecs`; rate KPIs show the window and "updated Ns ago"; the rate chart is a step series never sampled faster than that interval; "did my send arrive" uses the returned message ID and the live `msgInCounter`, never In msg/s. New read-only `GET /admin/v2/brokers/configuration/runtime`, reduced in Rust to the named keys and never logged or exported; 401/403 → assumed/unknown.
- **§4.6, §4.2, §6.1, §6.2, §7, §8 (I3, M7, V6b):** the create dialog and the topic page show the effective inactive-topic policy's consequence (one sentence / amber badge); a later disappearance is reported as deleted by that policy; new read-only `GET`s for `…/{topic}/inactiveTopicPolicies?applied=true` and `namespaces/{t}/{ns}/inactiveTopicPolicies`; the existence check treats the partitioned list as authoritative (metadata-only after GC = exists); 409 now lists partitioned-over-plain (M7) and either kind over metadata-only; a partitioned row with no partitions listed is marked "partitions deleted", not shown as measured zeros; the app never adds a keepalive subscription or changes a policy (B-07 stays create-only).
- **§6.3 From time, §8 (I4, V8b):** pin the head first; `l:e` ≤ head → start there; `-1:-1` → from the earliest ledger position, never read; a position after the head (LAC + 1, or `l:0` with LAC `l:-1` on an empty partition) → empty page, never read; 404 reasons per V9c/V9d.
- **§6.3 port (M4):** one shared per-connection pool of 4; a message read takes all 4 slots while in flight and summary requests queue behind it, matching V16's measurement conditions.
- **§3.2 (M5):** a broker-reported 0 renders `0` without `≈`, described as the broker's figure, not a verified empty backlog. This replaces the fix-round-2 "0 is exact" wording.
- **§6.3 Backlog (M6):** the head is pinned with `examinemessage latest/1`'s `x-pulsar-message-id`; its 412 means an empty page for that partition.
- **§2, §10 (M3):** the scratch boundary is the run-scoped namespace (`public/penguin-p0-<pid>-<ms>` / `public/penguin-p0-rs-<tag>-<pid>-<ms>`), topic names inside are unprefixed.
- **§10:** rows V1b, V4b, V6b, V8b added. **§11:** unit tests for the age mapping, metadata-only rows, the create-dialog consequence sentence and the rate sampling floor; live tests for create + GC, the `true` summary scope and the From-time edge cases.
- **Report (M1, M2):** the V9 consequence paragraph no longer says "markDelete + 1"; the V9c consequence excludes peek and points other 404 reasons to V16b/V9d.
- **Tooling (I5, M8, M9):** `evidence/**/admin-log*` git-ignored and audit logs pinned by sha256 ("Evidence retention"); `run.mjs` no longer writes `admin-log.full.json`; Rust `scratch_guard` checks the segment boundary (offline test); `DOCKER_HOST` read from the environment in Node and Rust; `sweep-orphans.mjs` for namespaces left by killed runs. `.superpowers/` (including `sdd/`) was already git-ignored (`.gitignore` line 37), so nothing changed there.

### Re-review round amendments (RI1, m1, m2; ruling R20)

- **§9 Invariant 9 (new), §3.2, §4.1, §4.2, §4.5, §6.1, §7 (RI1, V6c):** a background read never loads an unloaded topic. The summary command reads only the topic lists and `broker-stats/topics` (now the only table metrics source; no bulk `/stats` sweep, so V4/V4b bound a workspace refresh, not a namespace scan); idle topics render "idle (not loaded)" with no metrics; captions say "loaded X/Y"; ⌘K verifies a pasted URI from the lists; the Subscriptions page ranks loaded topics only. Opening an idle topic under a deleting or unknown inactive-topic policy first shows a confirm worded from V6c ("…if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 1–2 min)"). §6.2's "why did untouched partitions survive" is now answered by V6c.
- **§10, §11:** row V6c; unit tests (idle row never queried; confirm before any read), a Rust recording-transport test that the summary, Subscriptions-page, ⌘K and refresh paths issue only list and `broker-stats/topics` requests, and a live test that an idle scratch topic survives ≥ 3 GC cycles of table refreshes.
- **§3.2 (m1):** capitalisation fixed. **§6.1 (m2):** a negative `backlogAge` (host clock behind the broker/producer clock) is never clamped to 0: it renders `—` with an ⓘ clock-skew note and counts as not measured.

### Re-review 2 amendments (RR1–RR5; ruling R21, spec text only)

- **§9 Invariant 9, §3, §6.1, §7 (RR1):** scoped to topics the user has not opened in this session; an opened topic's 5–10 s workspace refresh is allowed while its tab is open; tabs restored after restart, reconnect or connection switch issue no topic read until activated, and activation goes through the §4.2 rule.
- **§4.2 (RR2, RR3):** the open confirm is generated from the effective policy (mode + `maxInactiveDurationSeconds` + check frequency), with the V6c sentence as the default-policy instance; an unknown load state (no snapshot access, or snapshot older than one `statsUpdateFrequencyInSecs`) counts as idle (§3.2, §4.1 define the three load states).
- **§4.3 (RR4):** the Send drawer shows the §4.6 consequence sentence when the target is idle or unknown and the policy deletes (or is unknown); the send flow is unchanged.
- **§4.1 (RR5):** the Problems card counts only snapshot-measurable problems ("blocked" only in the workspace); per-row unknowns refer to the `broker-stats/topics` snapshot.
- **§11:** the recording-transport test is scoped to "no topic opened in this session"; restored-tab and opened-topic cases added; Vitest covers the generated confirm text, unknown load state, restored tabs and the drawer sentence.

## Phase 1 requirements discovered

1. **Summary query scope (V4b):** `getEarliestTimeInBacklog=true`; map `earliestMsgPublishTimeInBacklog` positive → age, `-1` → no backlog, `0` → not measured; ignore `oldestBacklogMessageAgeSeconds` (it stayed `-1` with a 20-entry backlog in V1 and V4b, also after 70 s). Since V6c this applies to the opened topic only (no bulk `/stats` pass); if one workspace read exceeds its refresh interval, that topic drops to `false`.
2. **Rates are periodic (V1b):** never sample rates faster than `statsUpdateFrequencyInSecs`; show the window and the age of the last change; never infer delivery of a send from In msg/s (the topic rate is the sum over connected publishers and drops to 0 when a short-lived producer disconnects).
3. **Inactive-topic GC (V6b):** read the effective policy with `?applied=true` (existing topic) or namespace policy + broker keys (before creation); show the consequence; treat partitioned metadata without partitions as existing (create → 409) and as "partitions deleted" in the table (its `partitioned-stats` is 200 with zeros, not a measurement).
4. **New read-only routes:** `GET /admin/v2/brokers/configuration/runtime` (named keys only, superuser on secured clusters), `GET /admin/v2/namespaces/{t}/{ns}/inactiveTopicPolicies`, `GET …/{topic}/inactiveTopicPolicies?applied=true`. They are reads; Invariant 7 (exactly one write verb) is unchanged.
5. **No loading read in the background (V6c, Invariant 9):** `/stats`, `partitioned-stats`, `internalStats` and `examinemessage` each loaded an idle subscription-less topic, which the broker then deleted at the next GC pass (≈ 120 s), data included; only the topic lists and `broker-stats/topics` are non-loading. Phase 1 builds the table from those two, and loads a topic only when the user opens it (confirm first when the policy deletes or is unknown).

## Phase 2 requirements discovered

1. **Retry/backoff on 5xx from `ledger/entry`.** One transient 500 in ≈ 750 reads (Task 4 run 1); 0 in the full run. Retry the single entry with bounded backoff, then `transport`.
2. **Classify a 404 by its reason (V16b).** `Topic <uri> not found` = **topic gone** (the broker garbage-collects inactive topics; the V16 probe hit it mid-read in run `51592-1792133206494`, `ledger/4765/entry/9882`, before it added a keepalive subscription; V9c shows the same body). `Message id not found` on a topic that still exists = **entry/ledger trimmed** (V16b: a consumed ledger trimmed by the broker, then `truncate`; also compacted ledger 6421 in V12(t), `rust-20261016-160355.log`): non-fatal `entryTrimmed` — refresh `internalStats.ledgers` (at most once per ledger, 3 times per read; a ledger absent after refresh is skipped as trimmed; beyond the bound → `readIntegrity`), continue from the first surviving position, warn "N entries were trimmed during the read". Retention/TTL on real topics makes this likely in backlog mode. For topicGone: return what was read plus a one-sentence `topicGone` warning.
3. **`parse_batch` must decode SingleMessageMetadata fields 1 (properties), 2 (partition_key), 4 (compacted_out), 5 (event_time), 6 (partition_key_b64_encoded), 7 (ordering_key), 8 (sequence_id), 9 (null_value), 10 (null_partition_key).** Today `batch_frame.rs` hard-codes empty properties and no key.
4. **Branch on `x-pulsar-is-encrypted: true`** (the header is present on every entry, `false` on 212 and `true` on 10 in `rust-20261016-160355.log`; branch on its value, not its presence) before any parse; on ciphertext `parse_batch` reads a random 4-byte length (68 MB – 4 GB) and must never be reached.
5. **Reassemble chunks by `x-pulsar-uuid` / `x-pulsar-chunk-id`** (with `x-pulsar-num-chunks-from-msg`, `x-pulsar-total-chunk-msg-size`) under the memory cap; `examinemessage` returns one chunk (earliest/1 → chunk 0, latest/1 → last chunk); entry counts and `msgInCounter` count chunks. Proven byte-exact by V12c; the reference algorithm is `scripts/broker-console-p0/chunks.mjs`. Do not assume a fixed chunk size: the first chunk was 5,242,845 B in run 88064 and 5,242,844 B in run 57061. Do not show `x-pulsar-property-chunk-id` / `-total-chunks` as user properties.
6. **`examinemessage` `messagePosition` counts entries, not messages**, and on a non-empty topic a position past the end returns 200 clamped to the last entry (Task 3 ad hoc check: 100 msgs, `-bm 10` → 69 entries; position 70 → last entry). Use it only to pin the head. **On an existing topic or partition with no messages it returns 412 `Could not examine messages due to the total message is zero`** (V7b; history run `11184-1792136931377`): Latest treats that partition as empty (empty page / empty state), never as an error.
7. **Use `currentLedgerEntries` for the open ledger**; internalStats reports `entries: 0` for it.
8. **Pin the head for correctness.** `latest/k` is relative to a moving head and skips or duplicates under live production.
9. **Use the c=4 pool.** Metric B c=1 p95 reached 2,531 ms (run 61767) and max 3,541 ms (full run).
10. **KEY_VALUE schema encoding:** `schema = {"key":<schema JSON object>,"value":<schema JSON object>}` with properties `kv.encoding.type=SEPARATED`, `key.schema.type`, `value.schema.type`. Key/value given as schema *strings* are silently stored empty (`{"key":"","value":""}`); string definitions plus `key.schema.type` are rejected 422 "Invalid schema definition data for AVRO schema" (Task 5 evidence `29960-1792137160698`, `30055-1792137162187`).
11. **PROTOBUF_NATIVE** schemas carry a base64 `FileDescriptorSet` (validated by broker acceptance and round trip; the 2b decoder needs a descriptor parser).
12. **`event_time` arrives as a header (`x-pulsar-event-time`, ISO-8601) only on non-batched entries**; for batched entries it exists only in the frame (field 5). Publish time is per entry.
13. **Mixed topics:** one topic can mix batched and non-batched entries (full run: perf-none, perf-zlib, perf-zstd, perf-snappy and perf-zstd-keyed each had one non-batched entry); branch per entry on `x-pulsar-num-batch-message`.
14. **`x-pulsar-batch-size` is a byte size**, not a message count (compressed stored size when compressed; body + 10 B otherwise). The message count is `x-pulsar-num-batch-message`.
15. **`x-pulsar-property` is one JSON object** (not per-key headers) on non-batched entries, and `{}` on batched entries.
16. **Backlog mode is entry-level for acknowledgements (V10b).** Start at the first ledger position after `markDeletePosition` (it can be `l:-1` or the end of a closed/trimmed ledger), not "markDelete + 1". Parse `individuallyDeletedMessages` as `(a..b]` ranges (cross-ledger ranges not observed live) (reference: `parse_deleted_ranges` / `entry_unacked` in `src-tauri/tests/broker_console_p0.rs`, with an offline test on the live string). A partially batch-index-acknowledged entry is returned whole; never present per-message ack state for batched entries.
17. **`msgBacklog` counts entries, not messages** (V10b: 14 entries holding 29 unacknowledged messages). Backlog page counts come from the walk.
18. **The vendored crate never sends a batch-index ack set** (`ack_set` stays empty), so acking one message of a batch with it acks the whole entry. Irrelevant to reading (no Consumer ships), relevant to any future consumer feature.
19. **Never read past the pinned head or `currentLedgerEntries`.** `ledger/{l}/entry/{e}` past the open ledger's last confirmed entry returns **500** `LastConfirmedEntry is l:e when reading entry n` (V16b), which the 5xx retry of requirement 1 cannot fix; it maps to `readIntegrity`.
20. **`x-pulsar-txn-uncommitted`** is present on every entry (`false` in all Phase 0 reads); its `true` semantics are untested (transactions off, V14). Useful input for the 2b transaction design and fixtures.
21. **From time maps `messageid/{ts}` before reading (V8b).** It answers 200 for every probed edge: `-1:-1` (ts = 0, on any topic) means "from the earliest" and must never be read (`ledger/-1/entry/-1` is 404 "Message id not found", which would be misclassified as `entryTrimmed`); a position after the pinned head (LAC + 1 for a ts after the last publish; `l:0` with LAC `l:-1` on an empty topic or partition) means nothing at or after ts → empty page, never read (500, requirement 19); a ts inside a trimmed ledger returns the first surviving entry.

## Accepted known-unknowns

| Unknown | Why it cannot be validated locally | Substitute |
|---|---|---|
| Multi-broker 307 routing (V5) | Standalone has one broker and never redirects | Phase 1 adapter unit tests with a recorded 307 fixture (does not exist yet; a Phase 1 task), plus the existing allowlist redirect policy |
| Authenticated/TLS QAT broker | Local broker is unauthenticated; no QAT access in Phase 0 | Existing local-secure profile tests (`infra/broker/docker-compose.secure.yml`); V3 superuser need recorded; latency over a real network is untested |
| Transactions: markers and aborted entries (V14) | `transactionCoordinatorEnabled=false`; the broker is not reconfigured | Phase 2b unit tests with recorded binary fixtures of marker and aborted entries |
| `null_value` tombstones | Neither the vendored producer nor `pulsar-client` can set field 9 | Decoder reads field 9 anyway; unit fixture with field 9 set; UI shows key + empty payload |
| `compacted_out` over REST | Compacted ledger is not served by `ledger/entry` (404) | Decoder reads field 4; compacted view is out of scope without a `readCompacted` consumer (B-01/B-03) |
| Encrypted payload decoding | Phase 2 detects encryption only | Header-based detection, proven in V12(d); no decryption |
| Vendored producer compression | Cargo `compression` feature off | Reading needs none (broker decompresses). Stage C decides the feature if Send must offer compression |
| `broker-stats/topics` per-broker coverage | One broker locally | Merge per broker, report coverage; never assumed complete |
| Cost of `getEarliestTimeInBacklog=true` on a remote broker (V4b) | Measured only on loopback with BookKeeper local; the flag reads one entry per backlogged subscription | Now one opened topic per workspace refresh (no bulk sweep since V6c); the per-topic guard drops that topic to `false` if it is too slow |
| Inactive-topic GC on other configurations (V6b) | Only the local broker's settings (`delete_when_no_subscriptions`, 60 s) were observed; `delete_when_subscriptions_caught_up` and namespace-level overrides were not exercised | The app reads the effective policy (`?applied=true`, namespace, broker keys) and words the consequence from it, so it does not depend on the local values |
| `statsUpdateFrequencyInSecs` when the runtime configuration is unreadable | Secured clusters need superuser for `brokers/configuration/runtime` | 60 s assumed and shown as assumed (§6.1) |

## Disagreements with the per-task runs

None changes a verdict. Numbers differ as follows:

| Item | Per-task run | Full run |
|---|---|---|
| V3 observed lag | 10 s (run 84915; 5 s poll quantisation) | 50.3 s (still < 60 s frequency) |
| V4 1,000 topics | median 845 ms, p95 878 (run 46922) | median 967 ms, p95 996 |
| V16 metric B c=4 p95 | 564 ms (9952), 573 (76413), 574 (61767) | 791 ms |
| V16 metric A p95 | 1,882 (9952), 1,562 (76413), 2,393 (61767) | 2,357 ms |
| V16 metric B c=1 max | 1,783 (9952) | 3,541 ms |
| V16 sustained c=4 | 1,190 (9952), 1,582 (76413) | 1,086 entries/s |
| V12 row counts | e.g. perf-encrypted 34 entries incl. 1 unbatched (rust-153617) | 9 entries, all batched; pulsar-perf ignores `-m` as a cap, so counts vary by run |
| V12(d) garbage frame length | 68,106,589 – 4,043,094,264 (rust-153617) | 104,677,070 – 3,697,977,844 |
| `ledger/entry` 5xx | 1 × 500 (rust-151446) | 0 |

The full run is somewhat slower across the board (host load), and it is the result reported.

## Appendix A: all V16 page samples

**Old method (metric A, 3 reps, no warm-up; only min/median/max kept):**

| Run | Unbatched page500 ms (min / median / max = p95) | Batched page ms | Reported verdict |
|---|---|---|---|
| `97978-1792132537885` | 2,304 / 2,645 / **3,454** (fails the 3,000 ms rule) | 324 / 377 / 444 (50 entries ≈ 330 msgs, mislabelled) | constrained, but its entries/s loop was broken by the open-ledger bug (0 entries/s); the page samples are valid |
| `2501-1792132608628` | 2,080 / 2,323 / 2,791 | 202 / 206 / 233 (50 entries) | confirmed (sustained 302.8 entries/s, 1,000 entries) |
| `51592-1792133206494` | — | — | probe threw `ledger/entry 4765/9882: 404` (inactive-topic GC, before keepalive) |

**R9 method (1 warm-up discarded + N=20, nearest-rank p95; ms):**

| Run | Unbatched A med / p95 / max | Unbatched B c=4 med / p95 / max | Unbatched B c=1 med / p95 / max | Sustained seq / c=4 entries/s | Batched A p95 | Batched B c=4 p95 |
|---|---|---|---|---|---|---|
| `61767-1792133342465` | 1,511 / 2,393 / 2,496 | 352 / 574 / 599 | 1,366 / 2,531 / 3,014 | 407.3 / 1,520.7 | 332 | 86 |
| `76413-1792133606647` | 1,205 / 1,562 / 1,613 | 360 / 573 / 1,155 | 1,059 / 1,211 / 1,248 | 450.5 / 1,581.7 | 206 | 67 |
| `9952-1792134143044` | 1,500 / 1,882 / 2,891 | 390 / 564 / 675 | 1,199 / 1,528 / 1,783 | 381.9 / 1,190.0 | 304 | 77 |
| **`47819-1792137445526` (full run)** | 1,675 / 2,357 / 2,364 | 531 / **791** / 1,161 | 1,724 / 2,432 / 3,541 | 340.0 / 1,086.1 | 451 | 183 |

Metric A straddles the 3,000 ms line across runs; metric B (c=4) never exceeds 1,161 ms in any rep of any run.

## Appendix B: deferred minors from the ledger

Every `minor (deferred)` line in `.superpowers/sdd/2026-10-16-penguin-broker-console-phase0/progress.md`, with its disposition. "Probe-only" means the item is in Phase 0 test tooling, which does not ship.

**Task 1**
- No fetch timeout → **resolved** in Task 1 fix round 1 (`AbortSignal.timeout(30000)` in `harness.mjs`).
- Evidence-write failure is misreported as a cleanup failure → **accepted**, probe-only; no evidence write failed in any run.
- ENOENT code is a string → **accepted**, probe-only, cosmetic.
- runId not validated → **accepted**: runIds come only from `createRunId()`.
- `summarize([])` gives NaN → **accepted**: no probe summarises an empty set; every summary in the evidence is numeric.
- No leaked-namespace sweep after SIGKILL → **resolved** in the final fix wave (review M9): `scripts/broker-console-p0/sweep-orphans.mjs` lists `public/penguin-p0-<pid>-<ms>` / `public/penguin-p0-rs-<tag>-<pid>-<ms>` namespaces whose pid is not alive (dry run by default; `--apply` deletes through the guarded `runWithScratchWith` cleanup and keeps an admin log). Offline tests cover the name filter and that the deletion stays inside the orphan namespace. It does not stop in-container JVMs; a straggling producer would make the namespace delete fail, which the cleanup verification reports.
- pulsar-perf extra bare positional topic passes `assertScratchExec` → **resolved** by ruling R6 (any positional after the topic is rejected).
- Scheme-less `--admin-url` not blocked → **resolved** by R6 (`--admin-url`, `--service-url`, `-u`, `--url` rejected outright).
- `://` inside `-m` is a false positive → **accepted**: fails closed (rejects), never opens.
- A create timeout that succeeds on the server leaks the namespace → **accepted**; did not occur; the before/after namespace check would expose it.
- `assertScratchWrite` name is misleading → **accepted**, naming only.

**Task 2**
- Leftover cleanup via scratchpad `clean.mjs` has no evidence trail → **recorded here.** First run `44493-1792131976365` failed cleanup (405 on force namespace delete) and left `public/penguin-p0-44493-1792131976365` with ≈ 1,200 scratch topics. It was removed with this session-scratchpad script, which reuses the guarded harness (every DELETE passed `assertScratchWrite` for that scratch namespace):
  ```js
  import { runWithScratchWith, admin } from ".../scripts/broker-console-p0/harness.mjs";
  const id = process.argv[2];
  const fn = (ctx, m, p, o) => (m === "PUT" && p === `/admin/v2/namespaces/${ctx.ns}`) ? Promise.resolve({ status: 204, text: "", json: null }) : admin(ctx, m, p, o);
  await runWithScratchWith(fn, id, undefined, async () => 1);
  ```
  It ran with no evidence directory, so no admin log was kept. The only trail is the subsequent `namespaces/public` listing `["public/default","public/functions"]` (Task 2 report) and every later run's clean before-check. Accepted: scratch-only, guarded, verified by absence.
- Per-topic DELETE statuses ignored → **accepted**; cleanup success is gated on the final namespace DELETE (204) and the namespace being absent from the list.
- The V5 wording claims a 307 fixture that does not exist → **corrected** in the V5 row and in known-unknowns; the fixture is a Phase 1 follow-up.
- V4 rss includes `ctx.log` → **stated** in the V4 row; rss is not a decision input.
- n=3 means p95 == max → **stated** in the V4 row.
- V3 lag is quantised by the 5 s poll (single sample) → **accepted**; the full run's 50.3 s and the earlier 10 s are both below the 60 s frequency, which is the design input.
- admin-log stores the full runtime config response → **accepted**: local unauthenticated broker, no secrets. The evidence-size question is **resolved** in the final fix wave (review I5): `evidence/**/admin-log*` is git-ignored, the audit-cited logs are recorded by sha256 (section "Evidence retention"), and everything else under `evidence/broker-console-p0/` (results, `V*.json`, Rust logs) is meant to be committed with Phase 0.

**Task 3**
- V7/V8 position assertions, stale comment → **resolved** in Task 3 fix round 1.
- Page timing includes `appendFile` logging → **stated** in the V16 decision caveats.
- Integrity check should assert `x-pulsar-message-id` == requested `l:e` → **resolved** in fix round 2; full run 0 mismatches.
- V9b leaves the policy on the shared scratch namespace → **accepted**: V9b runs after V9, and the namespace is deleted at the end of the run.
- Partitioned check is per partition, not a merged page → **stated** in the V16 partitioned row; merging is app-side (§4.4).
- Metric B c=1 p95 2,531 ms in run 61767 → **Phase 2 requirement 9** (use the pool).
- V9c does not record `allowAutoTopicCreation` → **resolved** in fix round 2 (`true`, non-partitioned).
- V8 edge at entryId 0 → **resolved** in the final fix wave by V8b (ts before the first entry → entry 0; ts = 0 → `-1:-1`), with a Phase 2 live test (§11).
- `sustained()` not integrity-asserted → **accepted**: sustained is a throughput figure; integrity is gated on metric B pages and the rollover straddle.
- Warm-up `shortReps` not counted → **accepted**; no short rep occurred in any counted rep.
- Metric A informational only → **by design** (R9); reported in the table and Appendix A.

**Task 4**
- Comment on `sequence_id` → **accepted**, test-only comment accuracy.
- Hard-coded `DOCKER_HOST` in `broker_console_p0.rs` → **resolved** in the final fix wave (review M9): both `broker_console_p0.rs` (`docker_host()`) and `harness.mjs` read `DOCKER_HOST` from the environment and fall back to `$HOME/.colima/default/docker.sock`; offline tests in both.
- Rust guard prefix boundary (`starts_with` without a trailing `/`) → **resolved** in the final fix wave (review M8): `scratch_guard` requires `/`, `?` or the end of the string after the namespace and also rejects empty/dot segments, `%`, `\`, `#`, `;` and control characters; offline `#[test] scratch_guard_offline` covers the boundary and each bypass class.
- zcheck/chunk script provenance → **recorded**: the scripts that produced `80944-1792135140534/V12-zcheck.json` and `88064-1792135273489/V12-chunk.json` were session-scratchpad scripts using the guarded harness and are not preserved. Their evidence files and admin logs are. **Chunking is now re-established by the saved V12c probe** (R14, run `57061-1792157709227`); zcheck remains ad hoc and is corroborated by the full-run V12(a) row.
- Report wording on batch-size → **resolved** here (Phase 2 requirement 14).
- The RTK empty log note → **recorded**: the first Task 4 attempt used plain `cargo test`; the RTK hook rewrote it and dropped stdout, so `rust-20261016-151325.log` held only a test count. It was deleted, and every later run (including the full run) uses `rtk proxy`.
- (a) The storage figure is not evidence → **corrected** in the V12(a) row.
- (d) The "needed ~28 MB" figure is wrong → **corrected** in the V12(d) row: 68 MB – 4.0 GB (rust-153617), 105 MB – 3.7 GB (full run).
- `produce_encrypted` blocking Commands have no timeout → **accepted**: test-only; `openssl`/`docker cp` completed in every run; perf runs are under `-time 15` and a 90 s kill-on-drop.
- Stragglers after pkill not asserted → **accepted**: `pgrep` before cleanup returned code 1 (no stragglers) in every run, so pkill never ran.
- `-time` can be overridden → **accepted**: test code sets it; no caller overrides.
- Tombstone row does not check results → **accepted**: V12(t) is record-only and verdict ⚠️ for exactly that reason.
- No saved panic self-check log → **accepted**: the self-check is described in the Task 4 report (cleanup ran, panic resurfaced, namespace absent); Phase 2's live tests must keep an equivalent check with a saved log.

**Task 5**
- Dead if-block in V13b → **resolved** in fix round 1.
- V13b body-to-payload mapping relies on ordering → **accepted**: produce is sequential and non-batched; the version mapping (entries 0–1 → v0, 2–3 → v1) matches.
- Flag values not inspected (pre-existing) → **accepted**, probe-only.
- KEY_VALUE and PROTOBUF_NATIVE encoding facts → **recorded** in Phase 2 requirements 10–11 and the §6.3 decoding bullet.
- AVRO fetch should compare type + data → **accepted**: the evidence shows `type: AVRO` and identical data for v0/v1 (`F/V13-schemas.json`); the probe gate compares data.
- KV properties not asserted → **accepted**: the Task 5 fix-round evidence shows the round-tripped properties identical; Phase 2b fixtures assert them.

## Open items for Phase 2

- **Backlog mode** (V10b, ⚠️): the skip logic is proven in Phase 0; Phase 2's live test re-runs it against the shipped decoder, and Phase 2 decides how the UI words the entry-level limit for partially acknowledged batches (Phase 2 requirement 16).
- **Chunk reassembly** (V12c, ✅): proven by a saved probe; Phase 2b ports the algorithm into Rust under the memory cap and keeps a live test.
- **404 classification and empty topics** (V16b, V7b): Phase 2 implements `entryTrimmed` / `topicGone` and the 412 empty-page rule with live tests (spec §11).
- **307 fixture** tests are a Phase 1 deliverable.
- **From time** (V8b, ✅): Phase 2 implements the `messageid` mapping (`-1:-1`, past-head, in-range) with the §11 live test.

## Open items for Phase 1

- **Backlog age** (V4b): switch the pinned per-topic scope used by the opened-topic workspace to `getEarliestTimeInBacklog=true` deliberately (pinned test updated with it); the table shows age as "not measured" (V6c).
- **Rates** (V1b): rate window, last-change age and the sampling floor in the KPI cards and the rate chart.
- **Create Topic and inactive-topic GC** (V6b): the consequence sentence, the topic-page badge, the metadata-only partitioned row and the three new read-only `GET` routes.
- **Invariant 9** (V6c): the table from topic lists + `broker-stats/topics` only, the idle state, the open confirm, and the recording-transport test.
