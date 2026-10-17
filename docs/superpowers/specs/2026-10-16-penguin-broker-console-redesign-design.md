# Penguin Broker — Queue Console Redesign

- **Date:** 2026-10-16
- **Branch:** `feat/broker-module`
- **Status:** Design approved in conversation (sections 1–4 reviewed with mockups; the user then delegated all remaining recommendations: "全部按照你推荐的做").
- **Reviewers consulted:** Codex (cx) and DeepSeek (ds), independently, read-only. Their raw replies are summarised in §12.
- **Supersedes:** the five-destination information architecture from `2026-10-14-penguin-broker-visual-rebuild-design.md` and `2026-10-14-penguin-broker-workspace-design.md`, and spec rule **B-07** ("no topic create/delete") for **create only** (§7).
- **Mockups:** `.superpowers/brainstorm/78618-1792119070/content/section{2,3,4}-*.html` (local, git-ignored).

## 1. Problem and intent

The user is unhappy with the current Broker UI on every axis: it looks like an unstyled admin form, information is badly organised (many ▶ disclosures, flat label/value grids, a crowded resource-tree sidebar), there is too much explanatory text, and everyday workflows take too many steps. Overall it "feels weird".

**Who uses it:** the user and fellow developers, for integration work and troubleshooting. Not a cluster-wide SRE dashboard.

**Everyday jobs, in priority order:**
1. Pick a specific topic → send a Pulsar message to it.
2. Look at messages in a topic: latest N, a subscription's unconsumed backlog, from a time or message ID, filtered by key/content/property.
3. Troubleshoot backlog and slow / blocked / missing consumers.
4. Create a topic for integration work.

**Success criteria:**
- It reads as a professional queue console (reference class: Redpanda Console, Conduktor, Kafka UI).
- Each of the four jobs completes from one topic page without detours. For example, sending no longer means navigating to Playground and picking the topic a second time.
- The primary UI has no explanatory sentences. Provenance, freshness and evidence remain available on demand. Errors, partial coverage and consequences of actions keep one short sentence.
- Every existing safety invariant (§9) still holds and is tested.

## 2. Scope and phasing

Each phase gets its own implementation plan, full testing, a frozen candidate, and independent Spec + Quality review. Phase 0 runs first and validates the load-bearing assumptions of **every** later phase against the real local Pulsar 4.2.4, so no later phase discovers a blocker mid-flight.

| Phase | Delivers |
|---|---|
| **0 — Validation** | The probe matrix in §10, run only inside run-scoped scratch namespaces (§10). Each row is ✅ / ⚠️ / ⛔ with raw evidence. "Not validated" is not an allowed outcome. |
| **1 — Console rebuild** | New IA and navigation, visual system, Topics table backed by a bounded bulk-summary read, Topic workspace (Overview / Subscriptions / Producers / Config), Subscriptions ranking page, Send drawer (existing safety flow), Create Topic, Connections with full diagnostics, ⌘K across namespaces. The Messages tab exists as a navigable tab that states it arrives in Phase 2. It is not hidden and makes no false promise. |
| **2a — Message reading** | `broker_query_messages` with all four start modes (latest N, subscription backlog, from time, from message ID), per-partition reading, batch/compression handling, raw + UTF-8 + JSON rendering, Messages tab UI, cross-links (use as send template, locate sent message). |
| **2b — Filtering and decoding** | Key/content/property filters with bounded scanning and honest coverage, schema-version-aware decoding (JSON, Avro, Protobuf, KeyValue), chunked messages, transaction markers, encrypted/undecodable markers. |

2a and 2b are milestones inside Phase 2. Both are in scope. Nothing is deferred indefinitely.

## 3. Information architecture

```
Top bar: Broker | connection switcher | status popover | ⌘K | Home
Left nav (176px): Topics · Subscriptions · Connections
Topics (home)                 namespace-scoped table + summary row + "+ New topic"
 └ Topic workspace            tabs: Overview | Messages | Subscriptions | Producers | Config
     └ right drawer (shared)  Send message | Message detail | Consumer detail
Subscriptions                 cross-topic ranking within the selected namespace
Connections                   list + detail + full diagnostics/export
```

- **Removed as destinations:** Dashboard (folded into the Topics summary row and anomaly markers/filter), Explorer resource tree (replaced by tenant/namespace selectors + ⌘K + favorites/recent), Playground (now the Send drawer), Diagnostics (status popover summary + Connections detail).
- **Default landing:** Topics when a usable active connection exists; otherwise Connections.
- **Multiple open topics:** the existing topic tabs remain. Switching back restores that topic's filters, scroll position, selected message and send draft. A tab counts as **opened in this session** only after it was opened or activated through the §4.2 open rule since the app started and on the current connection. Tabs restored after an app restart, a reconnect or a connection switch are shown by name only and issue **no topic read** until the user activates one; activation goes through the §4.2 open rule (including its confirm) before any workspace read (Invariant 9).
- **Choosing a topic directly:** (a) ⌘K fuzzy search across namespaces (current namespace live, other namespaces via a lazily warmed name-only index, plus favorites and recent); (b) paste a full `persistent://…` / `non-persistent://…` URI into ⌘K or the Topics filter, which verifies the topic exists **from the namespace topic lists** (a non-loading read, Invariant 9) and then opens it through the §4.2 open rule; (c) the Send drawer's target is a chooser, and changing the target discards any frozen preview.
- The existing Penguin global navigation, Developer Mode login and module permission checks are unchanged.

### 3.1 Top bar
- **Connection switcher:** name, environment colour chip, and an amber 🔒 when the connection is read-only. Switching runs one connection test, as today.
- **Status:** three separate indicators: **Admin**, **Binary**, **Produce** (allowed / locked / unknown). They must never collapse into a single "healthy" dot. Clicking opens a popover with latency, last-check age, a retry action, and a link to the connection's full diagnostics in Connections.

### 3.2 Text rules
- Primary UI uses short labels, numbers and badges.
- Unavailable value: `—` plus an ⓘ that reveals the reason. A measured zero renders `0`; the two must never look alike.
- Approximate value: `≈` prefix. A non-zero backlog is always shown this way (see §6.1). A backlog the broker reports as 0 renders `0` without `≈`: it is the broker's own figure, not a verified empty backlog (under `getPreciseBacklog=false` it is an estimate too, and Phase 0 never compared a reported 0 against a precise read). The broker's `msgBacklog` is approximate both because the light stats query uses `getPreciseBacklog=false` **and** because it counts entries, not messages, for batched topics (Phase 0 V10b: 14 entries holding 29 messages, with and without `getPreciseBacklog`). No backlog value is ever labelled as a message count.
- Stale value: amber age badge. Not measured: grey badge. Read-only: amber lock. **Idle (not loaded):** grey "idle" badge with an ⓘ "Not loaded on the broker; opening it loads it" and no metric values at all; **unknown load state** (no usable snapshot): names only, treated as idle for the open confirm and the Send drawer (§4.1, Invariant 9).
- Errors, partial coverage ("Observed 48/200") and action consequences keep **one** short sentence, visible without expanding anything.
- Raw evidence (HTTP paths, raw keys, reasons, fingerprints) lives behind ⓘ popovers or an "Evidence" disclosure at the bottom of the relevant tab, never inline.

## 4. Screens

### 4.1 Topics (home)
- **Header row:** tenant ▾ / namespace ▾ selectors, last-updated age (ⓘ for provenance), refresh button, and **+ New topic** (disabled with a lock reason on read-only connections).
- **Summary row of 5 KPI cards:**
  - Topics: count plus "loaded X/Y" (idle topics are counted but carry no metrics, Invariant 9).
  - In msg/s and Out msg/s, labelled with the broker's rate window (`statsUpdateFrequencyInSecs`, 60 s locally) and the age of the last rate change (§6.1). Rates are periodic broker averages, not live values.
  - Largest subscription backlog: value plus `topic / subscription`. Labelled "Backlog" with an ⓘ tooltip stating it is the broker's `msgBacklog`, which counts entries for batched topics (§6.1); never "messages". Because batched and unbatched topics are compared, the ranking is by that broker figure, not by message count.
  - Problems: a count with a breakdown of problems the `broker-stats/topics` snapshot can show, e.g. "1 no consumer · 2 backlog growing", with "loaded X/Y" coverage. "Blocked" is not counted here: `blockedConsumerOnUnackedMsgs` is not in the snapshot, so it is shown only in an opened topic's workspace.
- **Filter bar:** text filter, "Problems only" chip, persistence kind ▾, ☆ favorites, and a coverage/sort caption on the right.
- **Table columns:**
  - Topic (monospace, with problem badges)
  - Partitions
  - **Slowest-subscription backlog** (the maximum over subscriptions, not a sum; the broker's `msgBacklog`, header "Backlog" with the §6.1 ⓘ tooltip, never "messages")
  - Backlog trend sparkline (session samples)
  - In msg/s, Out msg/s
  - Subscriptions
  - Producer / Consumer connections
  - Storage size
- **Table behaviour:**
  - Rows are 36px (a 44px comfortable mode is a setting). Numeric columns are right-aligned with `tabular-nums`.
  - Virtualised. Sortable by any column. A sort or "Problems only" filter over metrics states "within loaded X/Y" whenever idle topics exist (they have no metrics to sort or filter on).
- **Per-row unknowns:** if the `broker-stats/topics` snapshot entry for a loaded topic omits its subscriptions' consumers or its publishers, those counts render `—`. They are never 0. An idle topic has no snapshot entry and shows no counts at all.
- **Non-loading sources only (Invariant 9, Phase 0 V6c):** the table and the summary row are built only from the namespace topic lists and `broker-stats/topics` (which reports topics the broker already has loaded). A topic in the list but absent from `broker-stats/topics` renders as **idle (not loaded)** with no metrics, and is never read with `/stats`, `partitioned-stats`, `internalStats` or `examinemessage` from the table, the summary row, background coverage or ⌘K. Columns that `broker-stats/topics` does not carry (backlog age, delivered-not-acked, `blockedConsumerOnUnackedMsgs`) show "not measured" in the table and are filled when the topic is opened. When `broker-stats/topics` is unavailable (permissions, V3), every row is names-only with one sentence saying why, never a fallback `/stats` sweep. The KPI cards and "Problems only" state their coverage as "loaded X/Y". **Load state** per topic is *loaded* (in a snapshot no older than one `statsUpdateFrequencyInSecs`), *idle* (absent from such a snapshot) or *unknown* (no snapshot: unavailable or denied, or the latest one is older than one `statsUpdateFrequencyInSecs`, V3); unknown rows show names only and count as idle for every Invariant 9 decision (open confirm, Send drawer).

### 4.2 Topic workspace
- **Header:** topic short name (monospace) with the full URI on hover/copy, badges (partition count, problems), the primary **Send message** button, and a ⋯ menu (copy URI, favorite, refresh, pause auto-refresh, open evidence).
- **Opening a topic is the only way to start loading reads (Invariant 9):** the workspace's `/stats` / `partitioned-stats` / `internalStats` reads start only when the user opens a topic, or activates a restored tab (§3). If the topic's load state is idle **or unknown** (§4.1: no snapshot access, or the snapshot is older than one `statsUpdateFrequencyInSecs`) **and** its effective inactive-topic policy deletes topics, or the policy cannot be read (§6.2; before opening, the namespace policy and the broker keys are the only non-loading sources, so the topic-level `?applied=true` read is not used here), opening it first shows a confirm. Its one sentence is **generated from the effective policy**, like §4.6: the mode decides the condition (`delete_when_no_subscriptions` → "if it has no subscriptions"; `delete_when_subscriptions_caught_up` → "if it has no subscriptions or all its subscriptions are caught up") and `maxInactiveDurationSeconds` plus the broker check frequency give the time range. For the local default policy (mode `delete_when_no_subscriptions`, 60 s, check every 60 s) it reads, as observed in Phase 0 V6c (read → deleted at ≈ 120 s): "This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 1–2 min)." With an unknown policy: "…the broker may delete it…"; with an unknown load state it begins "This topic may be idle on the broker." **Topic-level policy (Ruling F5):** a topic's own inactive-topic policy overrides the namespace and broker ones, and before opening it is unread (its only source is the loading `?applied=true` read). So a namespace/broker policy that does not delete topics settles the question only when the broker reports `topicLevelPoliciesEnabled=false` (§6.1 settings read); when that key is `true` or unknown, an idle or unknown topic still gets the confirm, and its sentence says "…the namespace and broker policies do not delete it, but the topic's own policy may differ." Choices: **Open anyway** / **Cancel**; no read of the topic is issued before the choice. When the policy is known not to delete topics **and** `topicLevelPoliciesEnabled` is known `false`, or the topic is known to be loaded, the topic opens directly (cost if wrong: one extra click on brokers with topic-level policies enabled but unused). Opening a plain topic just created from §4.6 counts as confirmed (creating it already loads it, and the dialog already showed the consequence); a partitioned one is not auto-opened under a deleting or unknown policy and its **Open** goes through this rule (§4.6); **Open it** after "Already exists" goes through this rule. Once opened in this session, the workspace refresh (5–10 s, §6.1) runs for that tab while it is open, and stops when the tab is closed or the connection changes.
- **Partition loss before open — known limitation (Rulings B16, B17):** the partitioned metadata's partition count is a loading read, so before open the only evidence that partitions were deleted is a gap in the listed partition indices; a gap makes the topic `partial` in the table and at open alike (so opening it asks for the confirm). A loss of only the trailing partitions (listed `0..k`, metadata `n > k+1`) leaves no gap and cannot be detected before open. Phase 0 V6b/V6c saw GC delete all of a topic's partitions together, so this is unlikely; the cost if it happens is one open without a confirm of a topic whose remaining partitions are all loaded (opening them adds no new GC exposure). After open, each refresh compares the listed partitions with the reported count and marks partial coverage as lower bounds (`metricsAreLowerBounds`, Invariant 6).
- **Inactive-topic badge (Phase 0 V6b):** when the topic's effective inactive-topic policy deletes it (`…/inactiveTopicPolicies?applied=true`, §6.2) and it currently has no subscriptions, the header shows an amber "Deleted when inactive" badge with one consequence sentence in its ⓘ. If the topic later disappears (`topicGone`, or a partitioned topic whose partitions are gone), the page says "Deleted by the broker's inactive-topic policy" when that policy was on, instead of a generic error. Config shows the effective policy and where it comes from (topic, namespace or broker).
- **Overview:**
  - Two KPI cards: In / Out msg/s (with the rate window and "updated Ns ago", §6.1), and slowest-subscription backlog (labelled "Backlog" with the §6.1 ⓘ tooltip: broker `msgBacklog`, entries for batched topics) with the oldest backlog age (now − the oldest `earliestMsgPublishTimeInBacklog`, §6.1).
  - Two charts with axes: rates, and backlog over the session (the broker's `msgBacklog`, axis labelled "Backlog" with the §6.1 ⓘ tooltip, never "messages"). Gaps stay blank and unknown is never drawn as zero; the session-range label is visible. The **rate** series is a step series that takes a new point only when the broker's rate changes and is never sampled faster than `statsUpdateFrequencyInSecs` (§6.1); its caption shows the rate window. The backlog series may sample at the workspace cadence because `msgBacklog` is live.
  - A "Problem subscriptions" table.
  - Collapsed Producers / Partitions / Ledger detail sections at the bottom for depth.
- **Subscriptions:**
  - Table columns: subscription, type, backlog (the broker's `msgBacklog`; header "Backlog" with the §6.1 ⓘ tooltip, never "messages"), trend, oldest unconsumed age (from `earliestMsgPublishTimeInBacklog`, §6.1; `—` with ⓘ "not measured" where the row came from a scope that did not request it), out msg/s, delivered-not-acked, consumers, status.
  - Rows expand to consumers: name, address, permits, unacked, `blockedConsumerOnUnackedMsgs`.
  - Each row has a "View backlog messages" action that opens Messages in subscription-backlog mode.
- **Producers:** publisher table (name, address, rate, msg size, connected since).
- **Config:** schema (latest + version), namespace policies (retention, TTL, backlog quota), partition metadata.
- **Messages:** §4.4. In Phase 1 the tab shows a one-sentence notice that it arrives in Phase 2, and nothing else.

### 4.3 Send drawer
- **Layout:** right-side drawer, 640px by default, expandable to full width. It is the **single shared drawer container**: message detail and consumer detail reuse it, and drawers never stack.
- **Header:** "Send to `<topic>`" with the full URI. The target is a chooser.
- **Inactive-topic consequence (Invariant 9, Phase 0 V6b `v6b-sent`):** when the target's load state is idle or unknown (§4.1) and its effective policy deletes topics (or cannot be read), the drawer shows the §4.6 consequence sentence, generated the same way, e.g. "The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers." Sending a message loads the topic; after the producer closes, a subscription-less topic and the sent message are deleted at the next GC pass. The send flow itself is unchanged: no extra confirm step, no subscription added, and the target chooser checks existence from the topic lists only.
- **Tabs:** Edit / History.
- **Edit tab:**
  - Encoding (utf8 / json / base64), key, properties, templates (secondary).
  - CodeMirror editor with line numbers, highlighting and bounded undo/redo.
  - One primary action per stage: **Preview ⌘↵** → frozen preview → **Confirm send**.
- **History tab:** the existing local send history.
- **Safety:** the existing `send_prepare → frozen preview → send_execute` state machine is moved unchanged. The Unknown-outcome terminal state remains and is never auto-retried. A read-only connection disables produce, and the drawer shows the actual lock reason with a link to the connection settings. Writable configuration alone never grants Produce.
- **After a send:** after success, a **Locate this message** action opens Messages positioned at the returned message ID (Phase 2).
- **Dirty draft:** closing the drawer with an unsent draft keeps the draft per topic. Switching connection with a dirty draft asks once, using the existing guard pattern.

### 4.4 Messages tab (Phase 2)
- **Start mode** (segmented control):
  - **Latest:** N defaults to 100, max 500 per page.
  - **Subscription backlog:** subscription picker with backlog shown as the broker's `msgBacklog` ("Backlog" + §6.1 ⓘ tooltip). It counts entries for batched topics, so it can differ from the number of messages the read returns (up to the batch size per entry); the page's own scanned/matched counts are the message counts.
  - **From time:** publish time with explicit timezone.
  - **From message ID:** `ledger:entry:partition:batch`.
- Plus a partition selector (all / specific), page size, **Read** and **Stop**.
- **Shared filters:** key contains/equals, content contains, property `k=v`, and the decode mode (auto by schema version / raw / hex).
- **Layout:** list (left) + detail (right, resizable).
  - List columns: publish time, partition, key, content preview with match highlighting, size.
  - Detail: message ID, key, publish time, event time, producer, properties, schema/version, batch position; payload view switches Formatted / Raw / Hex. Actions: copy, **Use as send template** (opens the Send drawer with the message; a fresh preview is required).
- **Footer:** matches, scanned / total-in-scope, partitions covered, undecodable count, a truncation badge, and **Continue scan**.
- **Ordering:** across partitions, rows are ordered by publish time with ties broken by (partition, message ID). The UI never claims a global publish order.
- Refreshing keeps the reading position.

### 4.5 Subscriptions page
- Scope is the selected namespace. Scanning beyond it is not offered in this redesign.
- **Source (Invariant 9):** the ranking uses only `broker-stats/topics`, so it covers loaded topics' subscriptions; idle topics are listed in the caption count, not ranked. Fields the snapshot lacks (backlog age, delivered-not-acked, `blockedConsumerOnUnackedMsgs`) are "not measured" here and the rules that need them run when the topic is opened.
- Columns are as in §4.2 Subscriptions, plus a Topic column. "Problems only" is on by default.
- **Status rules:**
  - **Red:** blocked or failing (evaluated where measured: in the topic workspace, or from a snapshot field that shows it).
  - **Amber:** no consumers with backlog > 0, backlog growing over the session, or oldest backlog age above threshold (default 5 min, configurable per connection). Backlog here is the broker's `msgBacklog`, so these rules compare **entries** for batched topics (§6.1). The age rule is evaluated only on rows whose age was measured (§6.1); a row without a measured age is never amber or green on age alone, and while any row lacks it the coverage caption adds "age measured X/Y".
  - **Green:** otherwise.
  - A non-zero backlog alone is never red.
- Clicking a row opens the topic's Subscriptions tab. "View backlog messages" opens Messages in backlog mode.
- Coverage caption: "Loaded X/Y topics · snapshot Ns old".

### 4.6 Create Topic
- **Dialog fields:** tenant/namespace (prefilled), Persistent | Non-persistent, name, partitions (0 = non-partitioned). A live full-URI preview shows "persistent://t/ns/name · 4 partitions".
- **Validation:**
  - The name must satisfy Pulsar naming rules and must not end in `-partition-N`.
  - Non-persistent with partitions > 0 is allowed (Phase 0 V6 confirmed the endpoint returns 204).
- **Inactive-topic consequence (Phase 0 V6b):** the dialog reads the effective inactive-topic policy for the target namespace (§6.2) and, when deletion is on, shows **one** consequence sentence under the fields, e.g. "The broker deletes this topic about 1–2 min after it has no subscriptions and no producers." (built from the policy's mode and `maxInactiveDurationSeconds` plus the broker check frequency). For a partitioned topic the sentence says its partitions are deleted and the name stays taken. When the policy cannot be read, the sentence says "Inactive-topic policy unknown" with an ⓘ reason. The dialog never offers to add a subscription or to change the policy.
- **Primary action:** **Create**, disabled until the name is valid.
- **Read-only connection:** the button is disabled and shows the lock reason.
- **Result handling:**
  - Success opens the new topic, except a **partitioned** topic when the effective inactive-topic policy deletes topics or cannot be read: creating it does not load its partitions (V6b/V6c: untouched partitions survived 200 s+), but opening it would (`partitioned-stats`), after which the partitions are deleted while the name stays taken (re-create → 409, and the app has no delete). So success then shows the created state with an **Open** button that goes through the §4.2 open rule, including its confirm (Ruling R22, final re-review 3 m3).
  - Already exists covers a name whose partitions the broker already deleted: the partitioned metadata remains, so the broker still answers 409 (V6b).
  - Already exists → the error "Already exists" with an **Open it** action. The app never overwrites and never retries.
  - Any other error → one sentence plus evidence.

### 4.7 Connections
- **Left:** the connection list with environment chip, lock and active badge, plus **+ New**.
- **Right:** the selected connection's detail, in two columns:
  - Addresses, security and access: the existing fields, grouped; advanced fields collapsed.
  - **Diagnostics:** Admin / Binary / Produce status with latency, broker version, a capability summary (expandable to the full matrix), **Re-run diagnostics** and **Export diagnostics…** (existing export paths retained).
- **Edit mode:** the existing editor, reorganised into groups. Delete is a confirmed, low-emphasis action. The dirty-navigation guard is retained. Secrets keep the existing handle pattern and never enter app_kv.

## 5. Visual system

The visual system is implemented as Broker-scoped tokens in `src/components/broker/broker-workspace.css`, restructured, plus shared primitives.

- **One brand hue** (blue `#4C8DFF`-family) in both themes. This removes today's cyan-dark / blue-light split, one cause of the "weird" feel.
- **Dark tokens:** bg `#15191F`, panel `#1C222B`, raised `#212833`, line `#303946`, text `#E6EDF3`, muted `#8B97A6`. Light tokens are derived with the same roles. The existing eight Penguin themes keep working by mapping into these roles. The selected-text contrast fix from Task 4 is preserved, with a minimum of 4.5:1.
- **Semantic colour:**
  - Green = healthy, red = blocked/failed, amber = warning/stale/read-only, grey = unknown/not measured.
  - Backlog intensity uses a single-hue ramp.
  - Blue is only for actions and selection.
- **Density:** top bar 48px, nav 176px, table rows 36px, page gutters 20–24px, card padding 12px.
- **Type:** UI text 13px (body 13–14), section labels 11px uppercase with 0.05em tracking, topic title 18–20px monospace, KPI value 22–24px. Monospace (`JetBrains Mono` → `ui-monospace` fallback) for topic names, IDs, keys and payloads. `tabular-nums` everywhere numbers align.
- **Controls:** styled selects and popovers replace native selects, while retaining exact values and keyboard behaviour. Buttons have one primary per region.
- **Charts:** extend the existing `BrokerMetricCurve` / `useBrokerMetricSeries`; no new chart library. Sparklines are axis-free; detail charts have axes and a visible session-range label. Backlog sampling is added to the series hook.
- **Responsiveness:** verified at 1440×900, 1280×800, 1100×740 and 900×600. At narrow widths the nav collapses to icons and the drawer becomes full-width.

## 6. Backend additions

### 6.1 `broker_get_topic_summaries` (Phase 1)
- **Input:** `connection_id`, tenant, namespace, `include_non_persistent`, `include_snapshot` (optional, default `true`; Ruling F1), and an optional page window. With `include_snapshot: false` no `broker-stats/topics` read is issued and the result is names-only with snapshot state `notRequested`.
- **Two read classes (Invariant 9, Phase 0 V6c).** *Non-loading* reads leave the broker's set of loaded topics unchanged: the namespace topic lists (`GET …/persistent/{t}/{ns}`, `…/partitioned`) and `broker-stats/topics`. *Loading* reads make the broker load an idle topic, which under an inactive-topic delete policy exposes a subscription-less topic to the next GC pass: on Pulsar 4.2.4 (Phase 0 V6c, run `77546-1792161788815`), each successful `/stats`, `internalStats` and `examinemessage` on a plain topic or a partition, and `partitioned-stats` on a partitioned parent, loaded an idle subscription-less topic: it appeared in `broker-stats/topics` at the next snapshot (60 s) and the broker deleted it, or both partitions, at the next GC pass (≈ 120 s after the read). That includes a plain topic holding a message and an empty partition whose `examinemessage` answered 412. The untouched controls and the topics only seen through the topic lists and `broker-stats/topics` stayed unloaded and undeleted for the whole 270 s. Calls that failed with 404/405 (`partitioned-stats` on a plain topic, `/stats` and `internalStats` on a partitioned parent, `examinemessage` on a parent) loaded nothing, but an error response proves nothing about the success path, so they stay in the loading class; so do the unprobed `messageid`, `ledger/…`, `inactiveTopicPolicies?applied=true` and peek. The summary command issues **only non-loading reads**; loading reads belong to the topic workspace and run only for a topic opened in this session through the §4.2 rule (restored tabs only after activation, §3). A read not proven non-loading by V6c is treated as loading.
- **Output:** one row per **logical** topic, from the topic lists plus `broker-stats/topics` (physical partitions are summed per logical topic, never double-counted). A topic absent from `broker-stats/topics` is **idle (not loaded)** and has no metrics; with no usable snapshot the load state is unknown and counts as idle for Invariant 9 decisions (§4.1). For a loaded topic each row carries:
  - name and partitions
  - in/out rates
  - storage size
  - per-subscription `{name, type, msgBacklog, backlogAge?, msgRateOut, unackedMessages, consumerCount, blocked}`, from which the max backlog derives. `backlogAge` comes from the subscription's `earliestMsgPublishTimeInBacklog` in the opened-topic workspace query below (Phase 0 V4b; table rows from `broker-stats/topics` have no age, so it is "not measured" there): a positive value is the publish time (epoch ms) of the oldest unacknowledged entry and `backlogAge = observedAt − value`. That subtracts a broker/producer-stamped publish time from the app host's clock, so clock skew can make it wrong; a **negative** result is never clamped to 0 (Invariant 6): `backlogAge` is absent, the UI shows `—` with an ⓘ "Clock skew: the oldest backlog message's publish time is later than this computer's clock", and the §4.5 age rule treats it as not measured; `-1` means the subscription has no backlog (no age, not "0 s"); `0` means the scope did not request it (`getEarliestTimeInBacklog=false`) → `backlogAge` absent with unknown reason "not measured". The topic-level `oldestBacklogMessageAgeSeconds` is **not** used: it stayed `-1` with a 20-entry backlog both immediately and after 70 s (> `backlogQuotaCheckIntervalInSeconds`), so it is not a usable source on this broker (V1, V4b; Phase 0 did not establish when the broker fills it). `msgBacklog` is the broker's figure and counts **entries**, with or without `getPreciseBacklog` (Phase 0 V10b: 14 entries holding 29 messages). For batched topics it is not a message count; the UI labels it "Backlog" with an ⓘ tooltip saying so, and never "messages".
  - publisher count
  - observedAt and freshness
  - per-field unknown reasons
- **Partitioned topic with deleted partitions (Phase 0 V6b):** after inactive-topic GC, a partitioned topic keeps its metadata (`brokerDeleteInactivePartitionedTopicMetadataEnabled=false`) while its partitions are deleted, and `partitioned-stats` still answers **200 with all-zero counters and no subscriptions**, indistinguishable from an idle topic (per-partition `stats` → 404 "Topic partitions were not yet created"). A row is marked "partitions deleted" (grey, ⓘ) when the namespace topic list contains none of its `-partition-N` names; its zeros are then not shown as measured values (Invariant 6). The same row is never counted as "no consumer" or healthy.
- **Coverage:** loaded / total counts (total from the lists, loaded from the snapshot), plus the snapshot age.
- **Source strategy:**
  - **Table and summary row (R20, Phase 0 V3, V6c):** `broker-stats/topics` is the **only** metrics source. It is a periodic per-broker snapshot (lag up to `statsUpdateFrequencyInSecs`, V3) that covers loaded topics only; it carries per-topic rates, storage, backlog size, publishers and per-subscription `msgBacklog`, type, `msgRateOut` and consumers, but **not** `earliestMsgPublishTimeInBacklog`, `unackedMessages` or `blockedConsumerOnUnackedMsgs`, so those are "not measured" in the table and filled in the workspace. It needs superuser on secured clusters; without it the table is names-only (§4.1). It is merged per broker; multi-broker coverage is reported, never assumed. Snapshot rows carry the snapshot age as freshness and are never proof that a topic does not exist.
  - **Topic workspace (an opened topic only):** per-topic `/stats` (and `partitioned-stats?perPartition=false`) using the pinned query with **`getEarliestTimeInBacklog=true`**; every other parameter stays as in the existing pinned safe query (`getPreciseBacklog=false`, `subscriptionBacklogSize=false`, publishers and consumers included). This is a deliberate change to the shipped `TOPIC_STATS_REQUEST_SCOPE` (today `false`); its pinned test is updated with it. Bounded concurrency is **enforced in Rust** (4 in-flight Admin requests per connection). `internalStats`, schema and policies are read on demand in the same workspace. Phase 0 measured `/stats` with `true` over 1,000 topics at concurrency 4 (median 961 ms with `false` vs 1,016 ms with `true`, p95 1,403 / 1,041; an earlier run 774 / 866; every backlogged subscription's age populated, no errors, no 429s; V4/V4b). Since R20 those numbers bound a workspace refresh, not a namespace sweep: there is no bulk `/stats` sweep.
  - **Age cost:** with `true` the broker reads one entry per backlogged subscription of the opened topic; Phase 0 measured that cost only locally (V4b). With no bulk sweep the cost is bounded by one topic per workspace refresh; if a single workspace read exceeds its refresh interval, the workspace drops to `false` for that topic and shows the age as "not measured".
  - **Rates vs live counters (Phase 0 V1, V1b):** `msgRateIn` / `msgRateOut` (topic, subscription and publisher) are broker averages recomputed only every `statsUpdateFrequencyInSecs` (60 s locally). Under a steady 10 msg/s, polling every 2 s saw the rate change only at 18 s and 77 s (58 s apart, one stats tick), while `msgInCounter` and `msgBacklog` changed on 65 of 75 polls. The topic rate is the sum over **connected** publishers: it dropped to 0 the moment the producer disconnected, so a short-lived producer (such as one send from the drawer) can come and go without ever appearing in In msg/s. Consequences: (a) the UI labels rates with the rate window and the time since the rate last changed; (b) the rate series is never sampled faster than `statsUpdateFrequencyInSecs`, read from the broker runtime configuration (see "Broker settings read" below; if it is not readable, 60 s is assumed and shown as assumed); (c) "did my send arrive" is answered from the returned message ID and the live `msgInCounter`, never from In msg/s. Backlog, counters and connection counts are live.
  - **Failure handling:** 429 → backoff; 401/403 → stop auto-retry for that scope and surface the reason. A failed topic list fails the whole call (`envelope.error`). A failed `broker-stats/topics` read does not: the rows go names-only and the snapshot status is `unavailable` with the broker error `code` (`AUTHENTICATION_FAILED`, `FORBIDDEN`, `RATE_LIMITED`, …) next to its status and reason (Ruling F1), so the poller applies the same rules to it: after a snapshot 401/403 it keeps refreshing the lists with `include_snapshot: false` until a manual refresh or reconnect, and after a snapshot 429 it backs off. The adapter does not capture `Retry-After`, so the back-off uses the poller's own schedule.
  - **Admin redirects (307):** follow only the existing allowlist policy. Standalone never redirects (Phase 0 V5), so multi-broker 307 routing remains an **open item**: it is covered by adapter unit tests against a recorded 307 fixture (to be written in Phase 1) and listed as an accepted known-unknown in the Phase 0 report.
- **Broker settings read (new read-only `GET`, Phase 1):** `GET /admin/v2/brokers/configuration/runtime` is added to the allowlist as a read. The Rust adapter keeps only the named keys (`statsUpdateFrequencyInSecs`, `brokerDeleteInactiveTopicsEnabled`, `brokerDeleteInactiveTopicsMode`, `brokerDeleteInactiveTopicsFrequencySeconds`, `brokerDeleteInactiveTopicsMaxInactiveDurationSeconds`, `brokerDeleteInactivePartitionedTopicMetadataEnabled`, `topicLevelPoliciesEnabled` — seven keys; the seventh is Ruling F5, §4.2) and drops the rest of the response before it leaves the adapter; the full response is never logged, cached or exported. It needs superuser on secured clusters, so 401/403 is an expected outcome: each dependent value then shows as assumed or unknown, never as a guess presented as fact. It is read with the capability probe and on reconnect, not per refresh.
- **Refresh cadence:** visible page 15–30s with jitter (one `broker-stats/topics` read plus the topic lists per refresh, whatever the namespace size), topic workspace 5–10s for a topic opened in this session through the §4.2 rule (never for a restored tab that has not been activated, §3). The workspace cadence refreshes live values (backlog, counters, connections); rate values change at most once per `statsUpdateFrequencyInSecs` whatever the cadence. Refreshing pauses while the window is hidden or offline.
- **Large namespaces:** the table virtualises rows from the lists and the snapshot; there is no per-topic background coverage scan (R20), so a large namespace costs no extra Admin calls. A topic created moments ago, or loaded since the last snapshot, appears as idle until the next snapshot.

### 6.2 `broker_create_topic` (Phase 1)
- **Calls:**
  - `PUT /admin/v2/persistent/{t}/{ns}/{topic}` (non-partitioned)
  - `PUT …/{topic}/partitions` with body N (partitioned)
  - the non-persistent equivalents `PUT /admin/v2/non-persistent/…` and `…/partitions` (Phase 0 V6 confirmed both return 204)
- **Status semantics (Phase 0 V6, Pulsar 4.2.4):**
  - `204` → created (plain, partitioned, non-persistent plain and non-persistent partitioned alike).
  - `409` → `alreadyExists`, for a duplicate plain topic, a duplicate partitioned topic, a plain topic whose name is already a partitioned topic, a partitioned topic whose name is already a plain topic (V6b), **and** either kind over a partitioned topic whose partitions were deleted by inactive-topic GC (metadata still present, V6b). The 409 does not bring the partitions back.
  - `412` → `invalidName` for a name ending in `-partition-N`. The client-side validation in §4.6 still rejects it first; the 412 mapping is the backstop.
  - Any other `2xx` (a proxy may answer `200`, `201` or `202`) → created: the broker accepted the request (Ruling G1).
  - `401` / `403` → `forbidden`; any other `4xx` → `transport` ("The topic was not created: …"); a `3xx` is refused, never followed, and nothing is created.
  - **Only a definite answer says "not created" (Rulings B19, B20):** a connection that never opened (nothing was sent) → `transport`. A request that may have reached the broker without a definite answer — any `5xx`, or no status back (timeout, reset, unreadable response) — is resolved by one more non-loading read of the topic lists, never by sending it again: listed → created, reported with the layout the lists show (`partitioned`, and the listed partition count, which can be `0` for metadata only); absent, or the list read fails → `outcomeUnknown` ("The topic may have been created; refresh the list to check.").
- **Guards:** rejected in Rust when the connection is read-only, decided from the stored connection before its secret is read (a missing keychain entry still answers `readOnly`). A partition count outside `0…256` is `invalidPartitions` before anything is sent. An existence check runs before the PUT: the name exists if it is in the namespace's plain topic list **or** in its partitioned list (`GET …/partitioned`); the partitioned list is authoritative even when no `-partition-N` remains (metadata-only after GC), so "partitioned metadata present, partitions absent" is treated as existing. A 409 conflict maps to `alreadyExists`. No retry. No delete endpoint is added.
- **Inactive-topic GC (Phase 0 V6b, local Pulsar 4.2.4 with `brokerDeleteInactiveTopicsEnabled=true`, mode `delete_when_no_subscriptions`, frequency 60 s):** a created plain topic with no subscription, whether left untouched or sent one message, was deleted by the first GC pass that found it inactive: gone 65–86 s after observation started (a few seconds after creation) in three runs, inside the ≈ 120 s bound that a 60 s check interval and a 60 s inactivity limit imply; a partitioned topic whose partitions had been loaded (one send, or a single `partitioned-stats` read) lost its partitions at the same time and kept its metadata; a partitioned topic never touched after creation kept its partitions for the whole 200–210 s observation window in all three runs (V6c confirmed why: its partitions were never loaded, and the broker only GCs loaded topics; any loading read, including the app's own, makes them eligible, which is why Invariant 9 exists). A subscription, or a topic-level policy with `deleteWhileInactive=false`, kept a topic for the full window. Consequences:
  - The app reads the **effective** policy with `GET`s only: for an existing topic `GET …/{topic}/inactiveTopicPolicies?applied=true` (returns the merged topic → namespace → broker policy; V6b read the broker default through it, and the topic-level override for the pinned control); before creation, `GET /admin/v2/namespaces/{t}/{ns}/inactiveTopicPolicies` (200 with an empty body when unset) and then the broker keys from the settings read in §6.1. These are added to the allowlist as reads; Invariant 7's single write verb is unchanged.
  - The app never creates a subscription, sets a policy or produces to keep a topic alive: B-07's supersession stays **create only** (§7). The consequence is shown (§4.6, §4.2), not worked around.
- **Registration:** added to `ADMIN_OPERATION_IDS` and the endpoint guard as the **only** write operation. `docs/api-allowlist.md` is updated to record the B-07 supersession and the exact verb/path.

### 6.3 `broker_query_messages` (Phase 2)
- **Transport (decided by Phase 0 V16):** Admin REST only. Rules B-01/B-03 stay intact: the shipped app constructs no Consumer, Reader or TableView. Phase 0 measured the pinned-page method below at a p95 of 564–791 ms for a 500-message page across four runs, and > 1,000 entries/s sustained at concurrency 4 (numbers in `docs/broker/console-redesign-phase0-report.md`).
- **Port:** a new port, `BrokerMessageRead`, kept separate from `BrokerAdmin` so the audit boundaries stay distinct. It issues Admin REST `GET`s only, through the same endpoint guard, with bounded concurrency **4** enforced in Rust. This is **one shared per-connection pool of 4** with §6.1: while a message read is in flight it takes priority for all 4 slots and summary requests for that connection queue behind it (a read is bounded by the 10 s budget). Phase 0 V16 measured the read with the slots to itself (no competing summary traffic), and c=1 headroom is thin, so the read must not be left with fewer slots.
- **Endpoints (all `GET`; the four topic endpoints were proven by Phase 0 V9c not to create a missing topic, and the schema `GET` reads only the registry):**
  - `…/{topic}/examinemessage?initialPosition=latest|earliest&messagePosition=k`
  - `…/{topic}/ledger/{ledgerId}/entry/{entryId}`
  - `…/{topic}/messageid/{timestamp}`
  - `…/{topic}/internalStats` (ledger list and subscription cursors)
  - the schema registry `GET …/schema/{version}` for 2b decoding
  - Subscription peek (`…/subscription/{sub}/position/{n}`) is **never** used: Phase 0 V9/V9b showed it creates a missing subscription even with `allowAutoSubscriptionCreation=false`.
- **Request:** `{connection_id, topic, mode: latest{n} | backlog{subscription,n} | fromTime{ts,n} | fromId{id,n}, partitions?, filters?, budget?, cursor?}`.
- **Response:** `ResultEnvelope<{messages[], nextCursor?, scanned, matched, undecodable, partitionsCovered, truncated, warnings[]}>`. Message IDs and 64-bit values cross IPC as decimal strings, following the existing pattern.
- **Entry walk (shared by every mode):**
  - The ledger list comes from `internalStats.ledgers`. The open (last) ledger reports `entries: 0` there; its real count is `currentLedgerEntries`.
  - Entries are read with `ledger/{l}/entry/{e}`. The walk crosses ledger boundaries using that list and never computes `entryId − N` across ledgers.
  - Every response's `x-pulsar-message-id` must equal the requested `ledger:entry`; a mismatch is a `readIntegrity` error (§8), not a message.
  - A 5xx on one entry is retried with bounded backoff (Phase 0 saw one transient 500 in ~750 reads). The walk never requests a position past its pinned head or past `currentLedgerEntries`: on the open ledger that returns 500 "LastConfirmedEntry is l:e when reading entry n" (Phase 0 V16b), which a retry does not fix; if it happens anyway it is a `readIntegrity` error (§8), not retried as a transient 5xx.
  - A 404 is classified by its `reason` (Phase 0 V16b):
    - `Topic <uri> not found` → **`topicGone`**: the topic was deleted (for example by inactive-topic GC). The read ends with what it has and one sentence.
    - `Message id not found` on a topic that still exists → **`entryTrimmed`**, non-fatal: the ledger was removed by retention/TTL or after full consumption between the `internalStats` read and the walk (V16b: a consumed ledger readable as `6453:0` before returned this 404 while the topic still existed; the same reason is returned for a nonexistent ledger). The reader refreshes `internalStats.ledgers` **at most once per ledger and at most 3 times per read**, continues from the first surviving position (re-pinning if needed), and adds one sentence: "N entries were trimmed during the read". A ledger that is absent from the refreshed list is skipped and counted as trimmed. A 404 "Message id not found" for a ledger that the refreshed list still contains (a nonexistent ledger returns the same reason, V16b), or a 4th refresh in one read, ends the read with `readIntegrity` (§8). It is never reported as a deleted topic.
    - `Topic partitions were not yet created` on a `…-partition-N` read: re-read the partitioned metadata. If N is **outside** the metadata's partition count → `readIntegrity` immediately (Phase 0 V9d: an out-of-range index returns this reason and creates nothing). If N is **inside** it (for example just after a partition-count update) → retry that partition once after the metadata re-read, then `readIntegrity`. The in-metadata case was not probed in Phase 0 (it cannot be produced on demand); the single retry is the safe default. The partition list always comes from metadata and is never guessed.
- **Mechanics by mode:**
  - **Latest:** per partition, pin the head first with `examinemessage?initialPosition=latest&messagePosition=1` (its `x-pulsar-message-id` is the head). Then walk `ledger/entry` **backwards** from the pinned head, unbatching, until N messages are collected. Pinning is required for correctness: `latest/k` is relative to a moving head and would skip or duplicate entries under live production. `messagePosition` counts **entries**, not messages, and on a topic with messages a position past the end clamps to the last entry rather than failing, so it is used only for the head. **Empty topic:** on an existing topic (or partition) with no messages, `examinemessage` returns **412** `Could not examine messages due to the total message is zero` (Phase 0 V7b, earliest and latest, plain and per partition). That maps to an empty page for that partition (`messages: []`, the empty state), never an error; partitions are handled independently.
  - **Backlog:** per partition, read the subscription's cursor from `internalStats.cursors[sub]`. If the cursor is absent, return `subscriptionNotFound` (nothing is created). Otherwise walk forward from the first position in `internalStats.ledgers` that is after `markDeletePosition` (not "`markDeletePosition` + 1": markDelete can be `l:-1` or the last entry of a closed or trimmed ledger), up to a head pinned at the start of the read (the `x-pulsar-message-id` of `examinemessage?initialPosition=latest&messagePosition=1`, as in Latest; its 412 "total message is zero" means the partition has no entries, so the backlog page for it is empty), skipping every entry inside a range of `individuallyDeletedMessages` (already acknowledged). That field is a string `[(l:e..l:e], …]`; each range is open at the start and closed at the end, and `[]` means none. Cross-ledger ranges follow the same `(a..b]` rule; they were not observed live in Phase 0. The app never binds or peeks a business subscription.
    - **Constraint (Phase 0 V10b): acknowledgement state is entry-level only over Admin REST.** Batch-index acknowledgements (`acknowledgmentAtBatchIndexLevelEnabled=true`) are not exposed by `internalStats` (with or without `metadata=true`) or `stats` (with or without `getPreciseBacklog`), the endpoints Phase 0 searched, and a partially acknowledged batch entry is served whole. So the backlog read is exact for non-batched entries and for batches with no acknowledged message, and for a partially acknowledged batch it returns **every** message of that entry, including the already acknowledged ones. It never omits an unacknowledged message. Consequently the app never presents per-message acknowledgement state for messages of a batched entry in backlog mode; how the UI words this is a Phase 2 design item.
    - `msgBacklog` (from `stats`) counts **entries**, not messages, so the scanned/matched counts of a backlog page come from the walk, not from `msgBacklog`.
  - **From time:** per partition, pin the head first (as in Latest; 412 → empty page for that partition), then `messageid/{timestamp}` → walk forward up to the pinned head. The parent topic returns 405, so the parent is never asked. `messageid` returns the position of the first entry published at or after the timestamp, and **200 in every edge case Phase 0 probed** (V8b, Pulsar 4.2.4); the result is mapped as follows and never read blindly:
    - `l:e` at or before the pinned head (ts inside the data, equal to the first or last publish time, or before the first publish time) → start the walk at `l:e`. A timestamp in an already trimmed ledger returns the first surviving entry (V8b).
    - `-1:-1` (returned for `ts = 0` on every topic, empty or not, and on a trimmed topic) → "from the earliest": start at the first position in `internalStats.ledgers`. It is never read as a position: `ledger/-1/entry/-1` is 404 "Message id not found", which would be misread as `entryTrimmed`.
    - a position **after** the pinned head (ts after the last publish time, or any `ts > 0` on an empty topic or partition, where the broker returns `l:LAC+1`, e.g. `l:0` with LAC `l:-1`) → nothing was published at or after the timestamp: an empty page for that partition (`messages: []`), not an error. It is never read: that read returns 500 "LastConfirmedEntry …" (`readIntegrity`, §8).
    - 404 `Topic … not found` → `topicGone`; 404 `Topic partitions were not yet created` → the partition rule above (V9c, V9d). No other `messageid` status was observed; any other status is `transport` after the 5xx retry.
  - **From ID:** walk forward from the given `ledger:entry` (batch index skips earlier messages in that entry).
- **Budget:** per call at most 10,000 messages, 32 MiB or 10 s, whichever comes first. A separate memory cap applies to decompression and chunk reassembly. The response sets `truncated` and a resumable `cursor`. Calls are cancellable.
- **Decoding (per entry, from the REST headers and body):**
  - **Compression:** the broker decompresses before serving (LZ4, ZLIB, ZSTD, Snappy; batched and unbatched). The body length equals `x-pulsar-uncompressed-size`; `x-pulsar-compression` and `x-pulsar-batch-size` describe the stored form and may be shown. No codec crate is needed.
  - **Batched vs single:** branch on `x-pulsar-num-batch-message`, because one topic can mix both. A single entry carries its metadata in headers (`x-pulsar-partition-key` + `-b64-encoded`, `x-pulsar-property` as one JSON object, `x-pulsar-event-time`, `x-pulsar-publish-time`) and its body is the payload. A batched entry carries only per-entry headers; per-message key, properties and event time exist **only** inside the frame.
  - **`batch_frame.rs` extension:** `parse_batch` must decode `SingleMessageMetadata` fields 1 (properties), 2 (partition_key), 4 (compacted_out), 5 (event_time), 6 (partition_key_b64_encoded), 7 (ordering_key), 8 (sequence_id), 9 (null_value) and 10 (null_partition_key). Today it hard-codes empty properties and no key.
  - **Encrypted:** branch on `x-pulsar-is-encrypted: true` **before** parsing; the entry is flagged encrypted and never passed to `parse_batch`. Phase 2 detects encryption only; it does not decrypt.
  - **Chunks (2b):** each entry is one chunk (`x-pulsar-uuid`, `x-pulsar-chunk-id`, `x-pulsar-num-chunks-from-msg`, `x-pulsar-total-chunk-msg-size`). The reader reassembles by uuid in chunk-id order under the memory cap, or shows an incomplete chunk set as such. `examinemessage` returns one chunk entry, never the reassembled message (earliest/1 → chunk 0, latest/1 → the last chunk). Entry counts and `msgInCounter` count chunks, not messages. Chunk entries also carry `x-pulsar-property-chunk-id` and `x-pulsar-property-total-chunks` headers while `x-pulsar-property` is `{}`; they describe the chunk, not user properties. Phase 0 V12c reassembled a 3-chunk, 10,573,999-byte payload byte-exact in either read order.
  - **Schema version (2b):** `x-pulsar-base64-schema-version` is an 8-byte big-endian version, resolved with `GET …/schema/{version}`. KEY_VALUE schemas arrive as `{"key":<schema>,"value":<schema>}` with `kv.encoding.type`, `key.schema.type` and `value.schema.type` properties.
  - **Tombstones:** visible over REST as a key with a 0-byte payload. `compacted_out` and the compacted ledger are not reachable through `ledger/entry`.
  - 2a: batch, compression, raw/UTF-8/JSON.
  - 2b: schema-versioned JSON/Avro/Protobuf/KeyValue, chunked messages, and transactions (committed view, markers hidden).
  - Encrypted or undecodable messages are flagged and **never counted as non-matching**.
- **Privacy:** message bodies live in session memory only. They are never written to send history, diagnostics exports or logs.
- **Partitioned topics:** always read per partition; cross-partition pages are merged as in §4.4. Parent `messageid` returns 405; the app never calls a parent topic for message reading.
- **Non-persistent topics:** history browsing is not offered. The tab says so in one sentence.

## 7. B-07 supersession

B-07 forbade topic creation and deletion. The user explicitly approved **create only**. Deletion remains forbidden, and §11.9's ban on *automatic* creation still holds:
- Reads never create anything. Some reads do **load** an idle topic on the broker, and under an inactive-topic delete policy a loaded topic with no subscriptions is deleted by the next GC pass (Phase 0 V6b `v6b-pread`, V6c). So reads that load a topic are issued only for a topic opened in this session through the §4.2 rule (Invariant 9; restored tabs only after activation), never by the table, the Subscriptions page, ⌘K, the Send target chooser or any refresh outside an opened topic's workspace. Sending is an explicit action that loads its target; the drawer shows the consequence (§4.3). The Send **prepare** step's schema read (`latestSchema`, treated as loading) is part of that explicit action: it runs only when the user asks for the preview, after the drawer has shown the §4.6 consequence sentence (Ruling F6).
- The send path still requires the topic to exist.
- Create does not extend to keeping a topic alive: the app never adds a subscription or changes an inactive-topic policy so a created topic survives the broker's GC (Phase 0 V6b); it shows the consequence instead (§4.6).
- Message reading must not create subscriptions or topics. Phase 0 showed that Admin peek (`subscription/{sub}/position/{n}`) **does** create a missing subscription, even with `allowAutoSubscriptionCreation=false` (V9, V9b), so peek is never used. The endpoints message reading does use (`examinemessage`, `messageid/{timestamp}`, `ledger/{l}/entry/{e}`, `internalStats`) name no subscription and were shown not to create a missing topic (V9c). Both properties are regression-tested.

## 8. Error handling

- Every read returns the existing `ResultEnvelope` with freshness and source. The UI distinguishes measured-zero, cached-empty, unknown, pending, denied and failed for every value and list.
- **Partial results:** shown with coverage and one sentence, never hidden and never presented as complete.
- **Connection change mid-flight:** in-flight reads are cancelled, and late responses for a stale connection or scope are dropped (existing read-coordinator pattern).
- **Send:** existing error codes and the Unknown-outcome state are unchanged.
- **Create:** maps `alreadyExists` (including a name kept only by partitioned metadata after GC), `readOnly`, `forbidden`, `invalidName`, `invalidPartitions` and `transport` to one sentence each; `outcomeUnknown` (the request may have reached the broker without a definite answer, §6.2) says "The topic may have been created; refresh the list to check." and offers **Refresh list**, never a retry (Ruling B19). A topic that disappears after creation is reported on its page as deleted by the inactive-topic policy when that policy was on (§4.2), not as a create failure.
- **Message read:** maps `subscriptionNotFound` (never auto-created), `partitionedParent` (a defensive guard only: the app never calls a parent, so a 405 from one is a bug), `topicGone` (404 "Topic … not found"), `entryTrimmed` (404 "Message id not found" on a live topic; non-fatal, continue from the refreshed ledger list with one sentence), empty topic (412 "total message is zero" from `examinemessage` → empty page, not an error), From time with nothing at or after the timestamp (`messageid` returns a position after the pinned head → empty page, not an error; `-1:-1` → start from the earliest, §6.3), `budgetExceeded` (→ truncated, not an error), `decodeFailed` (per message), `readIntegrity` and `transport` (after bounded 5xx retry). `readIntegrity` is one code for every read that cannot be trusted: an `x-pulsar-message-id` that differs from the requested `ledger:entry`, a partition index outside the metadata (or still "not yet created" after one metadata re-read and retry), a read past the open ledger's last confirmed entry (500 "LastConfirmedEntry …", a programming error), and `entryTrimmed` exceeding its refresh bound; the read stops with what it has and one sentence.

## 9. Safety invariants (must hold, each with a test)

1. A read-only connection can neither produce nor create a topic; this is enforced in Rust, not only in the UI.
2. Send requires prepare → frozen preview → execute. Edits after freezing invalidate the preview. Unknown outcome is terminal and never auto-retried.
3. Viewing messages never changes any **business** subscription cursor (`markDeletePosition` and `readPosition` are identical before and after, with business consumers quiesced) and never creates a topic or subscription. Reading uses only the `GET` endpoints listed in §6.3; Phase 0 V9c proved the topic endpoints among them do not create a missing topic. Subscription peek is never used, because Phase 0 V9/V9b proved it creates a missing subscription even with the namespace policy off.
4. The shipped app constructs no Consumer, Reader or TableView (B-01/B-03 intact, Phase 0 V16). Message reading has no subscription of its own to clean up, and its path issues only Admin REST `GET`s.
5. Secrets never cross IPC in plaintext and never enter app_kv.
6. Unknown is never rendered as zero. Partial coverage is never presented as complete.
7. The admin allowlist contains exactly one write verb (create topic). Tests assert the full allowlist.
8. The shipped allowlist contains no subscription peek route (`subscription/*/position/*`). Phase 2 tests assert its absence alongside Invariant 7.
9. **A background read never loads a topic the user has not opened in this session.** The Topics table, summary row, Subscriptions page, ⌘K, the Send drawer's target chooser, and every periodic refresh outside the workspace of a topic opened in this session use only non-loading reads (namespace topic lists, `broker-stats/topics`; Phase 0 V6c). Loading reads (`/stats`, `partitioned-stats`, `internalStats`, `examinemessage` (each proven loading by V6c), and `messageid`, `ledger/…`, `inactiveTopicPolicies?applied=true`, and any read not proven non-loading) are issued only for a topic opened in this session through the §4.2 rule, including its 5–10 s workspace refresh while that tab is open. Tabs restored after an app restart, a reconnect or a connection switch issue no topic read until activated, and activation goes through the §4.2 rule. An idle or unknown load state requires the §4.2 confirm first unless the effective namespace/broker policy is known not to delete topics **and** the broker reports `topicLevelPoliciesEnabled=false` (Ruling F5). Sending (an explicit user action) loads the target, and so does its prepare step's `latestSchema` read, which runs only on the user's preview request after the drawer shows the consequence (§4.3, §7; Ruling F6). Phase 1 tests assert both scopes (§11).

## 10. Phase 0 validation matrix

All probes run inside a **run-scoped scratch namespace** on local Pulsar 4.2.4: `public/penguin-p0-<pid>-<ms>` (Node harness) or `public/penguin-p0-rs-<tag>-<pid>-<ms>` (Rust live probes). The namespace is the scratch boundary; topic names inside it are unprefixed. Every non-`GET` call is guarded to that namespace, business topics are never written to or read through subscriptions, and the namespace and everything in it are deleted afterwards (`scripts/broker-console-p0/sweep-orphans.mjs` removes one left by a killed run). Each Node row records its raw request/response.

| # | Assumption (phase) | Probe |
|---|---|---|
| V1 | Per-topic `/stats` with the pinned safe query returns subscriptions and consumer counts needed for §6.1 (P1) | GET on scratch partitioned + non-partitioned topics |
| V1b | How often do `/stats` rates change compared with live counters? (P1, added in the Phase 0 final fix wave) | Steady produce (~10 msg/s, ~130 s) to a scratch topic; poll `/stats` every 2 s; record when `msgRateIn`, `msgInCounter` and `msgBacklog` change |
| V2 | `partitioned-stats?perPartition=false` aggregates correctly (P1) | Compare with the per-partition sum |
| V3 | `broker-stats/topics` availability, shape, size (P1 accelerator) | GET; record permissions and payload size |
| V4 | Bulk timing: 200 / 1,000 scratch topics at concurrency 4 (P1) | Measure wall time, memory, 429s |
| V4b | Does `getEarliestTimeInBacklog=true` supply the oldest backlog age, and at what cost over 1,000 topics? (P1, added in the Phase 0 final fix wave) | One topic with a backlogged and a caught-up subscription, both scopes, again after > `backlogQuotaCheckIntervalInSeconds`; a partitioned aggregate; 1,000 topics each with a backlogged subscription, alternating `false`/`true` sweeps × 3 at c=4 |
| V5 | Admin 307 redirect behaviour on standalone (P1) | Observe; document the routing decision |
| V6 | Create topic: non-partitioned, partitioned, non-persistent, duplicate → status codes (P1) | PUT variants; duplicate → 409? |
| V6b | Does inactive-topic GC delete a freshly created topic, which reads reveal the effective policy, and what do create/existence checks see afterwards? Also partitioned create over an existing plain topic (P1, added in the Phase 0 final fix wave) | Create plain / sent-once / partitioned topics without subscriptions, a control kept by a subscription and one pinned by a topic-level policy; read broker, namespace and `applied` topic policies; poll listings for 200 s; then re-create and read metadata |
| V6c | Which reads **load** an unloaded, subscription-less topic and so expose it to inactive-topic GC? (P1, added in Phase 0 re-review round, ruling R20) | One fresh unloaded subject per read, plain (1 message, then unloaded) and partitioned (never touched): topic list, `broker-stats/topics`, `/stats`, `partitioned-stats`, `internalStats`, `examinemessage` (parent and partition-0); untouched controls; observe `broker-stats/topics` and the topic list for ≥ 3 GC cycles |
| V7 | `examinemessage` exists and positions correctly (P2a) | Seed 50 msgs; examine at latest/k |
| V8 | `messageid/{timestamp}` exists and resolves per partition (P2a) | Seed with known timestamps |
| V8b | `messageid/{ts}` edge cases (P2a, added in the Phase 0 final fix wave) | ts = first / before first / 0 / last / after last / now + 1 h on a seeded topic; an empty topic; an empty partition next to a non-empty one; a topic whose first ledger was trimmed. Every returned position is read back |
| V9 | Admin peek on a **missing** subscription: does it create it? (P2a) | Peek a nonexistent sub; list subs after |
| V9b | Same as V9 with the namespace policy `allowAutoSubscriptionCreation=false` (P2a, added in Phase 0) | Set the policy on the scratch namespace, read it back, peek a nonexistent sub; list subs after |
| V9c | Do the read endpoints (`examinemessage`, `messageid`, `ledger/entry`, peek, `internalStats`, `stats`) auto-create a **missing** topic? (P2a, added in Phase 0) | Call each on a missing scratch topic name with broker `allowAutoTopicCreation=true`; list topics after |
| V10 | Admin peek on an existing sub leaves `markDeletePosition`/`readPosition` unchanged (P2a) | internalStats before/after |
| V10b | Backlog mode without peek: the `internalStats` cursor (`markDeletePosition` plus a **non-empty** `individuallyDeletedMessages`) and a forward `ledger/entry` walk predict exactly the unacknowledged messages, including after batch-index acknowledgements (P2a, added in Phase 0, ruling R14) | Scratch topic with non-batched and batched entries; a durable scratch subscription acknowledged out of order and partially inside a batch; compare the prediction with peek on that existing subscription (cursor before/after) and with a consumer's redelivery |
| V7b | `examinemessage` on an existing topic with no messages (P2a, added in Phase 0 fix round) | Empty plain topic (earliest, latest) and empty partition; control after one message |
| V9d | Read endpoints on an out-of-range `…-partition-N` of a partitioned topic create nothing (P2a, added in Phase 0 fix round) | `internalStats`, `ledger/entry`, `examinemessage`, `messageid` on `-partition-9` of a 3-partition scratch topic; list topics and partition metadata after each |
| V11 | Vendored `pulsar` Reader with a non-durable random subscription leaves other subscriptions' cursors unchanged and leaves no residual subscription after close (P2a) | Durable control sub; compare; list subs |
| V12 | Vendored crate handles batching, LZ4/ZSTD/Snappy/ZLIB, chunked messages; exposes per-message key, properties, publish/event time, schema version (P2a/2b) | Produce variants via the Pulsar CLI in the container; read back |
| V12c | Chunked messages read through Admin REST reassemble byte-exact by `x-pulsar-uuid` / `x-pulsar-chunk-id` (P2b, added in Phase 0, ruling R14) | `pulsar-client produce -f <a multi-MB jar from the image> --chunking` and `pulsar-perf --chunking --size 6000000`; read every entry via `ledger/entry`; reassemble; compare with the original file copied out of the container |
| V16b | 404 classes on `ledger/entry`: deleted topic vs trimmed ledger on a live topic (P2a, added in Phase 0 fix round) | Missing topic; a consumed ledger trimmed by the broker (then `truncate`) on a live topic; nonexistent ledger; entry past the open ledger's end |
| V13 | Schema registry returns versioned schemas for JSON/Avro/Protobuf/KeyValue for decoding (P2b) | Upload scratch schemas; fetch by version |
| V13b | Messages read through Admin REST carry a schema version that resolves to the registry entry (P2b, added in Phase 0) | Produce with schema v0 then an evolved v1; read `x-pulsar-base64-schema-version` via `ledger/entry` and `examinemessage`; fetch each version |
| V14 | Transaction markers / aborted messages visibility through the Reader (P2b; original Phase 0 wording, superseded by the V16 decision below: no Reader) | If transactions are disabled on standalone, record as ⚠️ Constrained with fixture-based coverage |
| V15 | Peek on a partitioned parent returns 405; per-partition peek works (P2a) | GET both |
| V16 | **Transport decision for Phase 2.** Rules B-01/B-03 forbid the shipped app from constructing any Consumer, Reader or TableView. Can Admin REST alone (`examinemessage`, `ledger/{l}/entry/{e}`, `messageid/{ts}`, subscription peek) serve all four modes within budget? (P2a; original Phase 0 wording; peek was later excluded by V9/V9b, see the decision line below) | Measure entries/s and p95 latency reading 1,000 and 10,000 entries entry-by-entry via Admin REST on a scratch topic, including batched entries and partitioned topics |

**V16 decision: decided — Admin REST only; B-01/B-03 stay intact** (Phase 0 ruling R9: the decisive page metric is the pinned page of §6.3; the thresholds below are unchanged). Evidence, numbers and all earlier samples: `docs/broker/console-redesign-phase0-report.md`.

**V16 decision rule (recommended, user-delegated; original Phase 0 wording, superseded by the decision line above — §6.3 no longer has a Reader):**
- If Admin-REST-only reading sustains **≥ 200 entries/s** locally and reaches a 500-message page in **≤ 3 s p95**, Phase 2 uses Admin REST only. B-01/B-03 stay intact and §6.3's Reader becomes unnecessary.
- Otherwise B-01/B-03 are superseded for **exactly one** construct: a random-named, non-durable Reader subscription used only by `BrokerMessageRead`, guarded by Invariants 3–4 and an allowlist test proving no Consumer or TableView is constructed elsewhere.

The decision and its evidence are recorded in the Phase 0 report, and §6.3 is amended before Phase 2 planning.

A ⛔ result changes the affected phase's design **before** that phase starts. Physically unverifiable items, such as multi-broker clusters, authentication/TLS against a real QAT broker, and Windows, are listed as accepted known-unknowns with their test substitutes.

## 11. Testing strategy

- **Unit (Vitest):** every new component and state hook, including: the Topics table renders an idle topic as "idle (not loaded)" with no metrics and never calls the workspace query for it; opening an idle topic, or one whose load state is unknown, under a deleting or unknown policy shows the §4.2 confirm with the sentence generated from the policy (both modes, a non-default `maxInactiveDurationSeconds`, unknown policy, unknown load state) and issues no topic read until **Open anyway**; a restored tab shows its name only and issues no read until activated, and activation shows the same confirm; the Send drawer shows the consequence sentence for an idle or unknown target. These cover the value-state matrix (measured / zero / cached / unknown / pending / denied / failed), coverage captions (including "age measured X/Y"), sort-within-observed semantics, drawer state preservation, dirty guards, create-dialog validation and its inactive-topic consequence sentence, and the rate series never sampling faster than `statsUpdateFrequencyInSecs`.
- **Contract (Node `tests/*.test.mjs`):** broker-contracts parsers for the new DTOs. Unknown fields are rejected and 64-bit strings preserved.
- **Rust:**
  - Unit tests for summary aggregation (no partition double counting, max-not-sum backlog, unknown propagation, `earliestMsgPublishTimeInBacklog` mapping: positive → age, `-1` → no backlog, `0` → "not measured"; a partitioned row with no `-partition-N` listed → "partitions deleted", never measured zeros), create-topic guard/mapping, query budget/truncation/cursor, batch/metadata parsing, filters, and decode fallbacks.
  - Allowlist test asserting exactly one write verb.
  - Invariant 9, **with no topic opened in this session**: the summary command's request log (a recording transport) contains only namespace topic-list and `broker-stats/topics` requests for a namespace of idle and loaded topics, and no `/stats`, `partitioned-stats`, `internalStats`, `examinemessage`, `messageid`, `ledger/…` or `inactiveTopicPolicies?applied=true` request; the same for the Subscriptions-page, ⌘K and Send-target-chooser paths and for several background refresh ticks.
  - Invariant 9, **restored tabs**: after a simulated restart, reconnect and connection switch with restored topic tabs, the log contains no topic read for any restored tab until it is activated; after activation (through the confirm when required) the workspace reads and its refresh ticks appear for that topic only, and they stop when the tab closes.
  - Invariant 9, **opened topic**: with one topic opened, its workspace refresh issues loading reads for that topic only; every other topic still gets only non-loading reads.
- **Rust live integration (self-cleaning, inside a run-scoped scratch namespace):**
  - Invariant 9 live (the Phase 0 V6c shape): an idle, subscription-less scratch topic survives ≥ 3 GC cycles while the table and Subscriptions page refresh, and is absent from `broker-stats/topics` throughout
  - create-topic, including the inactive-topic consequence: the effective policy read (broker, namespace, `applied` topic policy), a created topic without subscriptions observed deleted by GC, `topicGone` on its page afterwards, and the existence check treating leftover partitioned metadata as existing (the Phase 0 V6b shape)
  - the opened-topic workspace query with `getEarliestTimeInBacklog=true`: a backlogged subscription yields an age, a caught-up one `-1` → no age, the `false` scope `0` → "not measured" (the Phase 0 V4b shape)
  - each message mode
  - the cursor-invariance proof (Invariant 3), including "no subscription and no topic created" after reading a missing subscription and a missing topic
  - the transport proof (Invariant 4): the message-read path issues Admin REST `GET`s only
  - partitioned topics
  - compression and batching
  - Latest on an empty topic and an empty partition (412 → empty page)
  - From time edge cases (the Phase 0 V8b shape): ts before the first publish, `ts = 0` (`-1:-1` → from the earliest, never read as a position), ts after the last publish and on an empty partition (position after the pinned head → empty page, never read), and a ts inside a trimmed ledger (first surviving entry)
  - backlog with out-of-order and batch-index acknowledgements (the Phase 0 V10b shape: non-empty `individuallyDeletedMessages`, a partially acknowledged batch, prediction vs peek on a scratch subscription and vs consumer redelivery)
  - chunk reassembly byte-exact against a known multi-MB original (the Phase 0 V12c shape)
  - `entryTrimmed` vs `topicGone` classification (the Phase 0 V16b shape), including the refresh bound: at most one ledger-list refresh per ledger and 3 per read, a ledger absent after refresh skipped as trimmed, a still-listed ledger that 404s or a 4th refresh → `readIntegrity`
  - `readIntegrity` for an out-of-range partition index (the Phase 0 V9d shape) and a message-id mismatch (fixture)
- **Browser (Playwright, isolated harness):**
  - all screens × states (no connection / empty / populated / stale / denied / failure / loading / long names / read-only)
  - all four viewports × dark/light/inherited palettes
  - screenshots inspected
  - no page-level horizontal scroll and no nested page scroll
- **Native:** build the ordinary app bundle and walk the five core flows in the real app on local Pulsar using only scratch topics. The flows are: choose topic → send → locate; view backlog; create topic; switch connection; read-only lock. In Phase 1, "locate" is verified by the receipt's message ID plus the opened topic's `msgInCounter` delta (never by the In msg/s rate, V1b); the **Locate this message** action itself ships in Phase 2 (§4.3) and the walkthrough repeats the step through it then (Ruling P2).
- **Review:** each phase ends with independent Spec + Quality review, one consolidated fix wave, and scoped re-review.

## 12. Reviewer input incorporated

- **Codex:**
  - Keep Admin / Binary / Produce as separate states.
  - Peek may create a missing subscription on 4.x, so it becomes Phase 0 gate V9.
  - The vendored Reader auto-acks its own subscription, so Invariant 3 is phrased as "business cursors unchanged".
  - Bulk IPC still means N Admin calls, so concurrency is enforced in Rust.
  - Slowest-subscription backlog, not the sum.
  - Scan budget 10k / 32 MiB / 10 s.
  - The batch parser drops properties and key and must be extended.
  - Drawer width 640px, expandable.
- **DeepSeek:**
  - Bulk stats must include subscriptions, as a Phase 1 hard dependency.
  - Full diagnostics belong in Connections.
  - A separate `BrokerMessageRead` port.
  - A single query command with an envelope.
  - Unify the brand hue across themes.
  - `≈` for imprecise backlog (imprecise query and, per Phase 0 V10b, entry-based counting; §3.2, §6.1).
  - A history tab inside the Send drawer.
- **Resolved disagreements:**
  - Resource tree removed in favour of selectors + ⌘K (DeepSeek), with favorites and recent retained (Codex).
  - Per-topic `/stats` as the primary source (Codex), with `broker-stats` as a probed accelerator (DeepSeek).
  - Schema decoding split into milestone 2b but kept in scope (both).
