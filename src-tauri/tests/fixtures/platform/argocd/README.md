# Argo CD fixtures of the platform API

Cut from the answers captured on 2026-12-22 (`inputs/retest/ev-*.json`, times UTC) and from SRE's guide (`inputs/retest/api-docs-today.txt`).
Written by R2a (Phase 0). The reasoning behind every file is in `phase0/R2a-contract-argocd.md`.
Checked on 2026-12-23 by the independent checker: every body compared with the evidence and searched for real names (none found); three notes sharpened (marked `(checker)`), no body changed. Details: "Checker's notes" in the contract file.

## How to read them

- Each file is the exact body of one answer. The HTTP status is the number in the file name; `index.json` has the same list for a fake server (method, path, query, body, status).
- Keys are sorted by name, as the platform sends them (every raw body in the evidence is sorted).
- Every request also carries the scope in the query string: `site=alpha&project=alpha-shop&env=qat`, and the header `Authorization: Bearer pa_test_0000`.
- Base address in tests: `https://platform.example.net/api/v1` (or a `127.0.0.1` fake).
- **OBSERVED**: the body, or every field of it, is in the evidence. **RECONSTRUCTED**: the evidence holds only a summary (keys, counts, types, some fields); the rest follows the guide and is named in the note. **DOCUMENTED_ONLY**: never captured; only the plain error envelope `{ok: false, error: <code>}` with a code from the guide.
- A RECONSTRUCTED file is good for writing code against, not for proving the platform behaves so. What each one guesses is in its note and in the known-unknowns of the contract file.

## Names (all made up, the same in every file)

| What | Value |
|---|---|
| site | `alpha` |
| project | `alpha-shop` |
| env | `qat` |
| app | `alpha-shop-api` (others in the list: `alpha-shop-web`, `alpha-shop-jobs`, `alpha-shop-routes`) |
| namespace | `alpha-qat` |
| workloads | Deployment `shop-api`, Deployment `shop-worker`, Rollout `shop-gateway`, StatefulSet `shop-cache`, RestateDeployment `shop-flow` |
| pods | `shop-api-6d5f7c9b8d-x2k4q` (healthy), `shop-worker-7f8c6d5b4c-m9n3p` (failing) |
| host | `example.net` (`registry.example.net`, `git.example.net`, `node-a.example.net`) |
| uids | `11111111-1111-4111-8111-0000000000NN` |
| audit ids | `000000000000000000000000000000NN` |
| env values, URLs | `dummy-value`, `http://127.0.0.1:0/dummy` |

Enums, kinds, statuses, flags, counts and time formats are the captured ones.

## Not written, on purpose

- A successful `POST …/sync` and any `POST …/pods/delete` answer: never captured (sync answered 403; delete was not called). The guide only says "status, results".
- `workload.pods[]`, `env.workloads[]` and `vault.paths[]` items of `GET argocd/workload`: their shape was never captured, so the lists are left empty.
- A diff row with `state` other than `differs`, a `truncated: true` diff, a restart `reason` other than `not_in_app` / `unavailable`, a restart `status: unknown`: never captured.

## Apps list

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `apps.ok.200.json` | 200 | `GET /api/v1/argocd/apps` | RECONSTRUCTED | ev-sweep.json out[].{app,health,sync,auto}; ev-scopes.json out[].apps (extraKeys []) | Top-level keys and name / health / sync / auto_sync (bool) are observed. namespace, operation_phase, sync_revision come from the guide: their types, the length of sync_revision and the null in the last row are assumed. |
| `apps.empty.200.json` | 200 | `GET /api/v1/argocd/apps` | RECONSTRUCTED | ev-scopes.json (shape of the list); no scope answered 200 with zero apps | An empty list was not captured: the smallest observed list has 1 app. |
| `apps.no-access.403.json` | 403 | `GET /api/v1/argocd/apps` | OBSERVED | ev-scopes.json out[scope with features []].apps; ev-errors.json 'scope that does not exist' |  |
| `apps.argocd-down.502.json` | 502 | `GET /api/v1/argocd/apps` | RECONSTRUCTED | ev-trip.json out.other ('qat apps list 502') | Only the status was captured for the list; the code is the one resource-tree and workload gave at the same moment (it could be upstream_error). |

## App detail

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `app.ok.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api` | RECONSTRUCTED | ev-write-argo.json out.before (sync, health, operation); ev-sweep.json out[].detail (extraKeys [], res rows) | Observed: keys ok/app/resources; app.sync, app.health, app.operation{phase,message,finished_at}; resources[].kind/name/namespace/sync/health (health null for RestateDeployment). From the guide only: app.name, namespace, sync_revision, auto_sync, source{}, conditions item shape, resources[].replicas and image (their types are assumed). |
| `app.sync-retrying.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api` | RECONSTRUCTED | ev-extra1.json out.oos[2] (operation Running with a finished_at and Argo CD's own long message; a Missing + OutOfSync Deployment) | The operation object and the Missing / OutOfSync resource row are observed. A non-empty conditions list was never captured (all four captured were []): its item is from the guide. The captured answer this file is cut from had conditions: [] (checker). |
| `app.only-hidden-kinds.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api` | RECONSTRUCTED | ev-sweep.json (73 of 392 apps answered resources: []; 71 OutOfSync apps had no OutOfSync resource listed); ev-diff2.json (op null on 7 apps) | Quirk case: every resource of the app is of a kind this account may not see, so the app is OutOfSync with nothing listed. operation: null is the guide's wording; the capture only shows that phase was missing. |
| `app.no-access.403.json` | 403 | `GET /api/v1/argocd/apps/does-not-exist` | OBSERVED | ev-errors.json 'app that does not exist' | An app that does not exist answers 403, not 404. |

## Resource tree

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `resource-tree.ok.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource-tree` | RECONSTRUCTED | ev-write-argo.json out.before.pods (name, uid, health.status, createdAt); ev-extra2.json out.resource (group and version per kind); ev-sweep.json out[].tree (extraKeys [], kinds); common.js treeOf / j-events.js (parentRefs[0].uid, kind, namespace) | Observed: keys ok/nodes; node uid, group, version, kind, namespace, name, createdAt, health.status, parentRefs[].uid. From the guide only: images, health.message, the other parentRefs fields and info. The SHAPE OF info IS ASSUMED to be Argo CD's own [{name, value}] list; the guide only names its four entries. The empty group of a Pod and the missing health of RestateDeployment are assumed. |
| `resource-tree.empty.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource-tree` | OBSERVED | ev-sweep.json (70 of 392 apps: no kinds); ev-scopes.json picked[].tree n=0 | An app whose resources are all of kinds this account may not see (the author's reading; 3 apps with resources [] still had a StatefulSet and Pods in the tree). The capture read nodes with `\|\| []`, so an empty list and a null or missing nodes key cannot be told apart: a reader must take all three as empty (checker). |
| `resource-tree.argocd-down.502.json` | 502 | `GET /api/v1/argocd/apps/alpha-shop-api/resource-tree` | OBSERVED | ev-stab.json out.bad (24 times); ev-trip.json out.bad, out.recovery[0..1] |  |
| `resource-tree.argocd-down.403.json` | 403 | `GET /api/v1/argocd/apps/alpha-shop-api/resource-tree` | OBSERVED | ev-trip.json out.recovery[2..28] (27 answers, 06:31:02 to 06:31:59 UTC) | Quirk: while Argo CD is down an app that was readable seconds before answers 403 no_access. Byte-identical to the answer for an app that does not exist. |

## Resource (live manifest)

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `resource.pod.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Pod&name=shop-worker-7f8c6d5b4c-m9n3p&namespace=alpha-qat&version=v1` | RECONSTRUCTED | ev-scopes.json picked[].podResource; ev-extra2.json out.previous (manifest.status.containerStatuses[].restartCount, .lastState.terminated.finishedAt read from the object) | Observed: keys ok/manifest/masked/env_hidden; manifest is a JSON OBJECT (direct Argo CD gives a string); status.containerStatuses[].name/restartCount/lastState.terminated.finishedAt and spec.containers[].env exist. The rest of the manifest is a plain Kubernetes Pod written by hand. A Pod needs no group. Annotations and managedFields are left out as the guide says. |
| `resource.pod-env-hidden.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Pod&name=shop-worker-7f8c6d5b4c-m9n3p&namespace=alpha-qat&version=v1` | RECONSTRUCTED | ev-extra2.json out.prodKinds (the Pod rows: 58 of 58 env_hidden, anyEnvKey 0, envFrom 0); ev-scopes.json podResource env_hidden true | A scope without argocd_env: env and envFrom are absent from every container and env_hidden is true. masked: true was captured on workload kinds; on a Pod it is assumed. |
| `resource.deployment.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Deployment&group=apps&version=v1&name=shop-api&namespace=alpha-qat` | RECONSTRUCTED | ev-scopes.json picked[].resource (s 200, env_hidden false, masked false, extraKeys [], env counts); ev-prodenv.json (the 82 rows of scopes that have argocd_env) | Envelope and flags observed; manifest.spec.template.spec.containers[].env[] with name/value and .volumes[].configMap.name are read by the capture scripts. The manifest text itself is a plain Kubernetes Deployment written by hand. group is needed (see resource.upstream-error.502.json). |
| `resource.deployment-env-hidden.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Deployment&group=apps&version=v1&name=shop-api&namespace=alpha-qat` | RECONSTRUCTED | ev-prodenv.json (349 of 349 workloads of the two scopes without argocd_env: res.env_hidden true, res.masked true, hasEnvField 0) | masked: true and env_hidden: true together, no env key in any container. Which other values are starred when masked is true was not captured. |
| `resource.rollout-paused.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Rollout&group=argoproj.io&version=v1alpha1&name=shop-gateway&namespace=alpha-qat` | RECONSTRUCTED | ev-extra2.json out.resource ('Rollout: group + version' 200); ev-prodenv.json (135 Rollout reads, all 200) | Only the status and the flags were captured for a Rollout. The guide says the manifest carries 'Rollout steps / pause state'; this body is a plain Argo Rollout written by hand for workload::state_of. |
| `resource.upstream-error.502.json` | 502 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Deployment&group=apps&name=does-not-exist&namespace=alpha-qat` | OBSERVED | ev-extra1.json out.resource_missing, out.resource_no_group, out.pod_missing (raw bodies); ev-extra2.json out.resource | Same answer for three different causes: the resource does not exist; a Deployment / ReplicaSet asked without group; a Rollout / RestateDeployment asked without version. Also what a resource read answers while Argo CD is down (ev-stab.json: 11 times). |
| `resource.hidden-kind.403.json` | 403 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?kind=Service&name=shop-api-svc&namespace=alpha-qat` | OBSERVED | ev-errors.json 'resource Service (hidden section)' | A kind whose section this account may not see. |
| `resource.no-kind.400.json` | 400 | `GET /api/v1/argocd/apps/alpha-shop-api/resource` `?name=shop-api&namespace=alpha-qat` | OBSERVED | ev-errors.json 'resource without kind' (keys error, ok: no detail) |  |

## Events

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `events.pod.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?namespace=alpha-qat&name=shop-api-6d5f7c9b8d-x2k4q&kind=Pod&uid=11111111-1111-4111-8111-000000000005` | OBSERVED | ev-write-argo.json out.newPodEvents (keys, eventKeys, sample of 3 in full, reasons of all 6) | Newest first. The capture kept the first 3 events in full and the reasons of the rest; the last two rows' messages are written by hand. One cloud-specific event was dropped. |
| `events.workload.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?namespace=alpha-qat&name=shop-api&kind=Deployment` | OBSERVED | ev-write-argo.json out.deployEvents (all 3 events in full) | The events of a Deployment right after a restart through the platform. uid left out: it is optional. |
| `events.warnings.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?namespace=alpha-qat&name=shop-worker-7f8c6d5b4c-m9n3p&kind=Pod&uid=11111111-1111-4111-8111-000000000006` | OBSERVED | ev-events.json out[].rows[].sample (381 reads; one sample per reason was taken, texts neutralised) | Large counts and a message with line breaks, as captured. Newest first by last_ts. |
| `events.empty.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?namespace=alpha-qat&name=shop-api-6d5f7c9b8d&kind=ReplicaSet` | OBSERVED | ev-events.json (256 of 381 reads: n 0, keys events, ok) |  |
| `events.no-access.403.json` | 403 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?namespace=alpha-qat&name=does-not-exist&kind=Pod` | OBSERVED | ev-errors.json 'events of a pod that does not exist', 'events of a Service (hidden section)', 'events of an Ingress (hidden section)'; ev-extra3.json out.events 'wrong uid', 'wrong kind' | One answer for four causes: the resource does not exist; the uid is wrong; the kind is wrong; the kind is in a section this account may not see. |
| `events.bad-request.400.json` | 400 | `GET /api/v1/argocd/apps/alpha-shop-api/events` `?name=shop-api-6d5f7c9b8d-x2k4q&namespace=alpha-qat` | OBSERVED | ev-errors.json 'events by name without kind', 'events with no filter at all', 'events by uid only'; ev-extra3.json out.events 'without namespace' / 'without kind' / 'without name' | namespace, name and kind are all required; no detail field. |

## Diff

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `diff.ok.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/diff` | RECONSTRUCTED | ev-sweep.json out[].diff (row keys diff,group,kind,name,namespace,state,status; state differs / status OutOfSync on all 53 rows; diff a string of 239 to 4072 characters; truncated false) | THE DIFF TEXT WAS NEVER CAPTURED, only its length and line counts (12 to 141 lines). The guide calls it a unified diff, target vs live; the headers and the YAML body here are a guess. |
| `diff.empty.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/diff` | OBSERVED | ev-sweep.json (380 of 388 answers have no rows; 71 of them for an OutOfSync app) | In sync, or OutOfSync only in kinds this account may not see: the answer does not say which. |
| `diff.upstream-error.502.json` | 502 | `GET /api/v1/argocd/apps/alpha-shop-api/diff` | OBSERVED | ev-extra1.json out.diff (13 of 16), ev-diff2.json (4 apps), ev-extra4.json out.diff (3 of 4) | Every read of an app that has a visible resource missing in the cluster (4 apps), also when narrowed to one resource with kind/name/namespace. One more app answered 502 on every read with no visible resource Missing (its OutOfSync resources were Degraded / Healthy / Progressing and its sync kept retrying), so the 502 cannot be predicted from the resource list (checker). |
| `diff.no-access.403.json` | 403 | `GET /api/v1/argocd/apps/does-not-exist/diff` | OBSERVED | ev-errors.json 'diff of an app that does not exist' |  |

## History

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `history.ok.200.json` | 200 | `GET /api/v1/argocd/apps/alpha-shop-api/history` | RECONSTRUCTED | ev-scopes.json out[].picked[].history (43 reads: s 200, n from 1 to 10) | ONLY THE COUNT WAS CAPTURED (never more than 10 entries). Every field name is from the guide: id, revision, deployed_at, source (repo, path, target_revision), newest first. Note the guide writes source.repo here and source.repo_url in the app detail. |

## Logs

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `logs.ok.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-api-6d5f7c9b8d-x2k4q&tail_lines=4` | OBSERVED | ev-extra3.json out.sabLogs.entries (8 entries in full); ev-scopes.json picked[].logs (keys entries, lines, ok, previous; text equals lines[i] on all 2,419 lines) | time is RFC 3339 with a +08:00 offset and 8 or 9 fraction digits (trailing zeros dropped); oldest first. The same text is in lines[i] and entries[i].text. |
| `logs.previous.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-worker-7f8c6d5b4c-m9n3p&container=shop-worker&previous=1&tail_lines=300` | OBSERVED | ev-extra2.json out.previous (3 pods: s 200, 3 to 15 entries, every line timed) | Only counts and times were captured; the two texts are dummies. previous: true is taken from the raw body of logs.previous-not-found.200.json. |
| `logs.empty.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-api-6d5f7c9b8d-x2k4q&tail_lines=100` | OBSERVED | ev-scopes.json picked[].logs (2 answers with nLines 0, nEntries 0) |  |
| `logs.wrong-container.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-api-6d5f7c9b8d-x2k4q&container=does-not-exist&tail_lines=5` | OBSERVED | ev-extra1.json out.log_wrong_container (raw body) | Quirk: an error arrives as HTTP 200, ok true, one line, time 0001-01-01T00:00:00Z. |
| `logs.previous-not-found.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-api-6d5f7c9b8d-x2k4q&previous=1&tail_lines=5` | OBSERVED | ev-extra1.json out.log_previous_never_restarted (raw body) | Same quirk for previous=1 on a pod that never restarted. |
| `logs.not-started.200.json` | 200 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=shop-worker-7f8c6d5b4c-m9n3p&tail_lines=100` | RECONSTRUCTED | ev-scopes.json picked[].logs (3 answers: 1 line, first and last 0001-01-01T00:00:00Z, pod not Healthy) | The zero time and the single line are observed; THE TEXT WAS NOT CAPTURED. It is Kubernetes' usual sentence, the one mod.rs:1058 already matches on the direct path. |
| `logs.not-found.404.json` | 404 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat&pod=does-not-exist&tail_lines=5` | OBSERVED | ev-extra1.json out.log_missing_pod (raw body); ev-errors.json 'logs of a pod that does not exist' |  |
| `logs.bad-request.400.json` | 400 | `GET /api/v1/argocd/logs` `?app=alpha-shop-api&namespace=alpha-qat` | OBSERVED | ev-errors.json 'logs without pod' (keys error, ok) |  |

## Workload

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `workload.ok.200.json` | 200 | `GET /api/v1/argocd/workload` `?app=alpha-shop-api&kind=Deployment&name=shop-api&namespace=alpha-qat` | RECONSTRUCTED | ev-scopes.json picked[].workload (keys configmaps, env, env_hidden, ok, vault, workload; env an object of 2 keys); ev-extra3.json out.cm.sampleKeys (data, name, namespace); ev-extra2.json out.vaultField | workload.pods AND env.workloads ARE LEFT EMPTY ON PURPOSE: their item shapes were never captured. image as a string, configmaps[].data as an object of strings and vault.paths items are assumed. The app does not need this endpoint (see the gap table in phase0/R2a-contract-argocd.md). |
| `workload.missing.200.json` | 200 | `GET /api/v1/argocd/workload` `?app=alpha-shop-api&kind=Deployment&name=does-not-exist&namespace=alpha-qat` | OBSERVED | ev-extra1.json out.workload_missing (raw body, whole) | Quirk: a workload that does not exist answers HTTP 200 with empty content. |
| `workload.env-hidden.200.json` | 200 | `GET /api/v1/argocd/workload` `?app=alpha-shop-api&kind=Deployment&name=shop-api&namespace=alpha-qat` | RECONSTRUCTED | ev-prodenv.json (349 workloads: wl.env_hidden true, env null, configmaps 0, no top-level masked key); ev-extra2.json out.vaultField (70 of 80 as here) | A scope without argocd_env: env is null, env_hidden true, configmaps always empty even when the workload mounts one. 10 of 80 had vault {found: true, path_masked: true, paths: [..], source: <set>}: not written here because the items were not captured. |
| `workload.argocd-down.502.json` | 502 | `GET /api/v1/argocd/workload` `?app=alpha-shop-api&kind=Deployment&name=shop-api&namespace=alpha-qat` | OBSERVED | ev-stab.json out.bad (7 times); ev-trip.json out.bad |  |

## Restart

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `restart.done.200.json` | 200 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "shop-api", "namespace": "alpha-qat"}], "reason": "restart after config change", "idempotency_key": "test-key-0001"}` | OBSERVED | ev-write-argo.json out.docsForm, out.emptyGroup, out.sameKeyAgain | No group / version in the target (also accepted: both as empty strings). Repeating the call with the same idempotency_key returns this same body with the same audit_id and does not restart again. |
| `restart.failed-not-in-app.200.json` | 200 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "does-not-exist", "namespace": "alpha-qat"}], "reason": "restart after config change"}` | OBSERVED | ev-write-argo.json out.unknown, out.wrongNamespace, out.wrongGroup, out.serviceMissing, out.rolloutMissing | Quirk: HTTP 200 with ok false. Same answer for a wrong name, a wrong namespace and a wrong group. |
| `restart.failed-unavailable.200.json` | 200 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Service", "name": "shop-api-svc", "namespace": "alpha-qat"}], "reason": "restart after config change"}` | OBSERVED | ev-write-argo.json out.service, out.podKind | Quirk: a kind that cannot be restarted (Service, Pod) answers reason unavailable, not not_restartable. Nothing was done. |
| `restart.partial.200.json` | 200 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "shop-worker", "namespace": "alpha-qat"}, {"app": "alpha-shop-api", "kind": "Deployment", "name": "does-not-exist", "namespace": "alpha-qat"}], "reason": "restart after config change"}` | OBSERVED | ev-write-argo.json out.partial | Quirk: ok is TRUE while one target failed. Read status and every results[].ok. |
| `restart.in-progress.409.json` | 409 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "shop-api", "namespace": "alpha-qat"}], "reason": "restart after config change", "idempotency_key": "test-key-0001"}` | OBSERVED | ev-write-argo.json out.sameKeyAtOnce | The same idempotency_key while the first call still runs. |
| `restart.idempotency-conflict.409.json` | 409 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "shop-api", "namespace": "alpha-qat"}], "reason": "another reason text", "idempotency_key": "test-key-0001"}` | OBSERVED | ev-write-argo.json out.sameKeyOtherBody | The same idempotency_key with another body. |
| `restart.reason-required.400.json` | 400 | `POST /api/v1/argocd/restart`<br>body `{"targets": [{"app": "alpha-shop-api", "kind": "Deployment", "name": "shop-api", "namespace": "alpha-qat"}]}` | OBSERVED | ev-write-argo.json out.noReason | No audit_id, no results. |
| `restart.no-targets.400.json` | 400 | `POST /api/v1/argocd/restart`<br>body `{"targets": [], "reason": "restart after config change"}` | OBSERVED | ev-write-argo.json out.emptyTargets | This 400 carries audit_id, results and status as well. |

## Sync

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `sync.no-access.403.json` | 403 | `POST /api/v1/argocd/apps/alpha-shop-api/sync`<br>body `{"reason": "restart after config change", "resources": [{"group": "apps", "kind": "Deployment", "namespace": "alpha-qat", "name": "shop-api"}]}` | OBSERVED | ev-write-argo.json out.syncNoReason, out.syncResource, out.syncApp | A scope without argocd_sync. The permission is checked before the body: the call without a reason also answered 403, not 400. A successful sync was never captured. |

## Every endpoint

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `error.invalid-token.401.json` | 401 | `GET /api/v1/argocd/apps` | OBSERVED | ev-errors.json 'no token', 'wrong token' | Status and code captured; the body keys were not listed for these two calls. |
| `error.scope-required.400.json` | 400 | `GET /api/v1/argocd/apps` (no scope) | OBSERVED | ev-errors.json 'no scope' |  |
| `error.method-not-allowed.405.json` | 405 | `GET /api/v1/argocd/restart` | OBSERVED | ev-errors.json 'GET on a POST endpoint' |  |
| `error.unknown-path.404.html` | 404 | `GET /api/v1/does-not-exist` | OBSERVED | ev-errors.json 'path that does not exist' (first 100 characters) | NOT JSON. The first 100 characters are as captured; the rest of the sentence is the web framework's usual text. |

## From the guide only

| File | Status | Request | Source | Cut from | Note |
|---|---|---|---|---|---|
| `documented-only/rate-limited.429.json` | 429 | `GET /api/v1/argocd/apps` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | Over 600 reads a minute. Comes with a Retry-After header (seconds). Never triggered in the test (r429: 0 in every capture). |
| `documented-only/write-rate-limited.429.json` | 429 | `POST /api/v1/argocd/restart` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | Over 60 writes a minute, with Retry-After. Never triggered. |
| `documented-only/write-not-allowed.403.json` | 403 | `POST /api/v1/argocd/restart` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | A token made without Allow changes. The test token had it. |
| `documented-only/prod-read-only.403.json` | 403 | `POST /api/v1/argocd/restart` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | A scope the platform counts as PROD. Not tried on purpose. |
| `documented-only/not-enabled-here.403.json` | 403 | `POST /api/v1/argocd/restart` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | The namespace is not enabled for this change in this scope. |
| `documented-only/unavailable.503.json` | 503 | `POST /api/v1/argocd/restart` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | The change could not be sent (agent offline); nothing ran. |
| `documented-only/api-tokens-disabled.503.json` | 503 | `GET /api/v1/argocd/apps` | DOCUMENTED_ONLY | api-docs-today.txt section 8 (Errors) | An admin switched API tokens off. |

