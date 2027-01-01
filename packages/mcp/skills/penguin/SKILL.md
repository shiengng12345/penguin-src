---
name: penguin
description: "Use when the user says 「用 Penguin」 / use Penguin, or asks to call a gRPC/REST method, find or open SLS logs, check Grafana alerts, Jenkins builds or consoles, Argo CD apps and pods, what changed in an environment, Vault paths or Pulsar topics through the Penguin MCP server. Picks the right first tool and arguments, follows Penguin's links, never guesses."
---

# Penguin

Penguin is a desktop app the user runs. Its MCP server (`penguin`) reaches SLS logs, Grafana, Jenkins, Argo CD, Vault, Pulsar and gRPC/REST calls with the user's own access. This skill says which tool to start with.

## Rules

1. Reply in the user's language. Penguin's owner writes Simplified Chinese: answer in 简体中文 unless they write otherwise. Keep tool names, ids and field names as they are.
2. Start from the playbook below. Follow `nextTools` / `meta.nextTools` in answers.
3. Some tools are listed without arguments (to keep the tool list short). Call `penguin_tools` with `module` (or `query`): its answer gives each tool's full `description` and `inputSchema`; then call the tool by name.
4. Never guess a site, environment, logstore, id or URL. Read them (`sites_list`, `list_environments`). When Penguin cannot read something, tell the user and quote the reason; do not page through history to guess.
5. An error with `details.candidates` / `details.retry`: pick the candidate you mean and send its `retry` as it is. Several candidates and no way to tell: ask the user, never guess.
6. Give the user the `openInPenguin` link of what you found, or call `penguin_open`.
7. Before anything that changes a running system (Jenkins trigger/rerun/abort, Argo CD sync/restart/rollback, Vault write, settings) say what you will do and wait for a yes. Penguin cannot delete; do not look for a way. Change fields of an existing Vault secret with `vault_patch` (new secret values come from its `sources`, never from you); `vault_write` only creates a new secret.
8. If an answer is a gate (Penguin not open, sign-in, 使用须知, update required), stop and tell the user what to do in Penguin. `NETWORK_DOWN`: that one service (Vault / Argo CD / Jenkins / Grafana at that place) cannot be reached right now; say so, keep using other tools, and `network_status` with `recheck: true` checks again. You cannot get past it yourself; if the check is wrong, the user can press 仍然打开（检查可能有误） in Penguin, which opens that page and lets your calls to that service and place through until it answers again or a new outage starts (`network_status` shows `openedAnyway: true`).
9. Never print secrets. Penguin returns secret names, not values. One exception: vault_read_values returns the values of the keys you name, when the owner allows it (Penguin may ask them first). Ask only for the keys the task needs; use the values for that task only; never put one in a reply, a file, a commit, a ticket, a log or another tool's arguments unless the user asks for exactly that.

## A. Send a request → find its log → open it

1. `call_method` with `trace: true`, `methodName`, the environment as `environmentId` (from `list_environments`) or `environmentName` + `site`, and `body`. One name with two entries on a site (one adds `x-env-tag`): Penguin uses the one without it and names both in `picked`.
2. Read the answer: `status` is the transport; `businessStatus` is what the body says (`failed` for e.g. `STATUS_INTERNAL_ERROR`, even with transport OK); `headers.x-penguin-id` is the real request id; `trace.state`:
   - `found`: `trace.hits` (each with `openInPenguin`) and `trace.openInPenguin` (the newest hit).
   - `notYet`: SLS has not got the log yet. Give `trace.openInPenguin` (the search, ready to open). To read again, wait ~30–60 s and call `sls_find` with `trace.retryLogs.args`. That reads logs only; never send the request again for its logs.
   - `failed`: the lookup failed (the call was still made once); `trace.error` says why.
3. `EMPTY_HEADER`: nothing was sent because a header would go empty (the environment's `TOKEN` / `X_ENV_TAG` left empty, or one you gave empty). Tell the user; the owner fills it in Penguin.

## B. Why did a pod fail

1. `ops_pod_triage` (`site`, `env`, `app`, optional `pod`): `verdict`, ranked `evidence` (pod state, events, its log, SLS errors, image), each part `ok` / `error` / `skipped`, links and `nextTools`.
2. Never say OOM unless a reason says OOMKilled. More detail: the `nextTools` it gives (`argocd_logs`, `sls_logs`, `jenkins_image_origin`).
3. `ops_investigate` bundles Grafana + SLS + Argo + Jenkins for a wider question.

## C. What changed in an environment

1. `ops_env_changes` (`site`, `env`, `since`): one timeline, newest first, of Argo CD syncs and the Jenkins builds behind them (who, what, when, links), apps out of sync with their diff.
2. Deeper: its `nextTools` (`argocd_diff`, `jenkins_console`).

## D. Jenkins builds and logs

1. Job path unknown: `jenkins_list_jobs` (`folder`). Jobs are full paths, folders joined by `/`.
2. `jenkins_builds` with `page_choices: true` whenever you need a parameter's choices (services, namespaces); pass `choice_values` for lists that depend on another parameter. An answer with `needsPageChoices` gives the `retry` to send. If a parameter has `choicesWhy` / `emptyText`, report it as it is: do not page through old builds to guess.
3. `jenkins_console` (`job`, `build`), reading on from `next` until `moreLog` and `running` are both false.

Rerun a build with its parameters: `jenkins_trigger` with `from_build` (that build's number) and only the parameters the user wants changed. Never copy values out of `jenkins_builds` yourself: password and hidden values are not shown to you, and Penguin checks the copy. To show the user first what would be sent: `jenkins_builds` with `rerun_of`. `RERUN_BLOCKED`: nothing was triggered; tell the user which parameters and why, and ask for the values (a file parameter: rerun on the Jenkins page). The new build is the one in `jenkins_builds` whose `queueId` is the answer's `queueId`.

## E. SLS search rules

- One id (request / trace / x-penguin-id): `sls_find` with `site` + `env` and no `logstore`: it searches the logstores set there (`sites_list` → `slsLogstores`), the id fields first and, when they find nothing, the quoted id in full text (`fallback: "full_text"`). Its top-level `openInPenguin` opens the newest hit, or the search itself when nothing was found yet.
- Never pick a logstore by its name. Ask the user if none is configured.
- "Any errors?": `sls_error_summary` first, then `sls_logs` for examples. Full-text search for an id in `sls_logs` is the quoted id: `"<id>"`.
- `from` / `to`: unix seconds, epoch ms or ISO 8601 with a zone; answers give the window in UTC and MYT.
- Unsure a query is valid: `sls_validate_query`.
- To show the user one log: give its `openInPenguin` as it is; with `penguin_open`, pass `log` and `mark` with the `query`, `from`, `to` and `reverse` it was read with, so Penguin opens it in its place.
- `sls_logs` with `at` (where one log sits in a search): pass `line: 20`, because a page of 100 can be too long for the client to read; the `openInPenguin` it returns keeps that page size.
