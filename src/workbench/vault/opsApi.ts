// The Vault module's Tauri commands (src-tauri/src/ops): one command per operation, the same Rust function the AI
// tools of the same name run. Every argument goes as `args` (snake_case, checked by Rust: unknown fields refused).
// Credentials go in through `setCredential` and never come back: the WebView only learns whether one is set.
import { invoke } from '@tauri-apps/api/core'

import { getLanguage } from '../lib/i18n'
import type { EndpointStatus, PlatformWay } from '../sites/sitesApi'
import { forgetReads } from './opsCache'

/** The one error shape Rust answers with (the AI bridge's `BridgeError`). */
export interface OpsError {
  code: string
  message_zh: string
  message_en: string
  retryable: boolean
  /** What to do next (Rust's `with_details`): e.g. ROLE_DENIED's `candidates`, the owner's roles that can read it. */
  details?: unknown
}

export function isOpsError(value: unknown): value is OpsError {
  return typeof value === 'object' && value !== null && typeof (value as OpsError).code === 'string' && typeof (value as OpsError).message_en === 'string'
}

/** The sentence for the person, in the workbench's language. */
export function errorText(error: unknown): string {
  if (isOpsError(error)) return getLanguage() === 'en' ? error.message_en : error.message_zh
  return error instanceof Error ? error.message : String(error)
}

export const errorCode = (error: unknown): string | null => (isOpsError(error) ? error.code : null)
/** The platform refused its token (ended, or not accepted): only a new one (换令牌) helps. */
export const tokenRefused = (error: unknown): boolean => ['PLATFORM_TOKEN_EXPIRED', 'PLATFORM_TOKEN_REJECTED'].includes(errorCode(error) ?? '')

export interface Place { site: string; env: string }

const call = <T>(command: string, args: object): Promise<T> => invoke<T>(command, { args })

// --- Vault -----------------------------------------------------------------------------------------

export interface VaultMount { path: string; version: string }

export interface VaultSecret {
  path: string
  /** null: this version is deleted or destroyed. */
  data: Record<string, unknown> | null
  version: number
  createdTime: string | null
  deleted: boolean
  destroyed: boolean
  /** Read through the platform, which hid every value (each is `*******`): nothing here is the real value. */
  masked?: boolean
}

/** `deleted`: Rust's word for a deleted version (through the platform there is no `deletionTime`). */
export interface VaultVersion { version: number; createdTime: string | null; deletionTime: string | null; deleted?: boolean; destroyed: boolean }
export interface VaultVersions { path: string; currentVersion: number; updatedTime: string | null; versions: VaultVersion[] }

const where = (place: Place, mount: string) => ({ site: place.site, env: place.env, mount })

export const vaultMounts = (place: Place): Promise<VaultMount[]> => call('vault_mounts', { site: place.site, env: place.env })
export const vaultList = (place: Place, mount: string, path: string): Promise<string[]> => call('vault_list', { ...where(place, mount), path })
export const vaultRead = (place: Place, mount: string, path: string, version?: number): Promise<VaultSecret | null> =>
  call('vault_read', { ...where(place, mount), path, ...(version === undefined ? {} : { version }) })
export const vaultVersions = (place: Place, mount: string, path: string): Promise<VaultVersions | null> => call('vault_versions', { ...where(place, mount), path })
/** `cas`: the version the change was made on (0 creates); someone else's newer version is never overwritten. `reason`:
 *  a change through the platform's (it needs one). */
export const vaultWrite = (place: Place, mount: string, path: string, data: Record<string, unknown>, cas: number, reason?: string): Promise<{ version: number }> =>
  call('vault_write', { ...where(place, mount), path, data, cas, ...(reason === undefined ? {} : { reason }) })
/** One target of a 「按字段修改」 preview: each field it touches before and after (JSON held as text opened), values in full. */
export interface PatchTarget {
  mount: string
  path: string
  baseVersion: number
  writes: boolean
  changes: Array<{ op: string; path: string; from: string; skipped: boolean }>
  blocks: Array<{ field: string; asText: boolean; before: string | null; after: string | null }>
  /** Fields not touched. */
  rest: number
  /** The version read has a deletion time set. */
  scheduledDeletion?: boolean
}
export interface PatchPreview {
  planId: string
  readable: { warnings: Array<{ level: 'info' | 'warn' | 'danger'; text: { zh: string; en: string } }> } | null
  diff: { before: string; after: string } | null
  unchanged: boolean
  sources: Array<{ id: string; value: unknown; generated: boolean; origin: string }>
  targets: PatchTarget[]
}
export interface PatchApplied { status: 'applied' | 'unchanged'; targets: Array<{ mount: string; path: string; baseVersion: number; version: number | null }> }
/** Penguin reads and merges (vault_patch's own plan), writes nothing; the plan waits 300 s for `vaultPatchApply`. */
export const vaultPatchPreview = (args: Record<string, unknown>): Promise<PatchPreview> => call('vault_patch_preview', args)
/** Writes a previewed plan, once: never called again for the same plan (a used one writes nothing). */
export const vaultPatchApply = (planId: string): Promise<PatchApplied> => call('vault_patch_apply', { planId })
export const vaultDelete = (place: Place, mount: string, path: string, versions: number[] = []): Promise<unknown> => call('vault_delete', { ...where(place, mount), path, versions })
export const vaultUndelete = (place: Place, mount: string, path: string, versions: number[]): Promise<unknown> => call('vault_undelete', { ...where(place, mount), path, versions })
export const vaultDestroy = (place: Place, mount: string, path: string, versions: number[]): Promise<unknown> => call('vault_destroy', { ...where(place, mount), path, versions })

// --- Argo CD ---------------------------------------------------------------------------------------

export interface Verdict { level: 'problem' | 'busy' | 'ok'; zh: string; en: string }

export interface ArgoApp {
  name: string
  project: string
  namespace: string
  health: string
  sync: string
  operation: string | null
  revision: string | null
  autoSync: boolean
  verdict: Verdict
}

export interface ArgoResource { group: string; kind: string; namespace: string; name: string; health: string; message: string; sync: string; hook?: boolean }
export interface ArgoPod { name: string; namespace: string; health: string }
export interface ArgoHistory { id: number; revision: string; deployedAt: string; repo: string; path: string }

export interface ArgoAppDetail extends ArgoApp {
  repo: string
  path: string
  targetRevision: string
  operationMessage: string | null
  operationFinishedAt: string | null
  conditions: string[]
  resources: ArgoResource[]
  pods: ArgoPod[]
  /** Argo CD's resource tree: names and states only. */
  tree: ArgoTreeNode[]
  history: ArgoHistory[]
  /** What Rust names first, for the AI (argocd_app's hint): missing resources before logs. The page draws no button for
   *  it: the map's empty state and the Diff tab's count show missing resources (owner 2026-12-07). */
  nextStep?: { kind: 'missing_resources' | 'logs'; count: number; zh: string; en: string } | null
  /** While a rollout is in progress: each progressing workload's newest warning (what blocks it). The map's first line
   *  names the workload and links to its own 事件, where the warning is. */
  blocking?: Array<{ kind: string; name: string; namespace: string; reason: string; message: string; count: number; last: string | null }>
}

export interface ArgoTreeNode {
  uid: string; group: string; kind: string; namespace: string; name: string; health: string; message: string
  reason: string | null; parents: string[]; createdAt: string | null; revision: string | null
  version: string; images: string[]; nodeName: string | null; containers: string | null
  /** A Rollout / Deployment / StatefulSet the graph card tags: paused, or zero (no Pod under it). */
  workloadState?: 'paused' | 'zero' | null
}

export interface ArgoContainer { name: string; image: string; ready: boolean; restarts: number; state: 'running' | 'waiting' | 'terminated'; reason: string | null; message: string | null; since: string | null
  started: boolean; exitCode: number | null; last: { finishedAt: string | null; exitCode: number | null; reason: string | null; message: string | null } | null }
/** `state` / `stateMessage`: Argo CD's pod STATE / STATE DETAILS. */
export interface ArgoPodDetail { name: string; namespace: string; phase: string; nodeName: string | null; startedAt: string | null; state: string; stateMessage: string | null
  readinessGatesFalse: string[]; readinessGatesMissing: string[]; containers: ArgoContainer[] }
export interface ArgoLink { title: string; url: string; description?: string }
export interface ArgoEvent { kind: string; reason: string; message: string; count: number; first: string | null; last: string | null }

export interface ArgoDiff { group: string; kind: string; namespace: string; name: string; live: string | null; target: string | null
  /** Live and target are the same: they cannot explain the OutOfSync; then what Argo CD compares by and the whole states. */
  unexplained?: { zh: string; en: string }
  compare?: { ignoreDifferences: unknown[]; compareOptions: string; serverSideDiff: boolean; syncOptions: unknown[]; message: string | null; modified: unknown }
  rawLive?: string | null; rawTarget?: string | null }
export interface ArgoLogLine { content: string; time: string }

const app = (place: Place, name: string) => ({ site: place.site, env: place.env, app: name })

export const argoApps = (place: Place): Promise<ArgoApp[]> => call('argocd_list_apps', { site: place.site, env: place.env })
export const argoApp = (place: Place, name: string): Promise<ArgoAppDetail> => call('argocd_app', app(place, name))
export const argoDiff = (place: Place, name: string): Promise<ArgoDiff[]> => call('argocd_diff', app(place, name))
export const argoHistory = (place: Place, name: string): Promise<ArgoHistory[]> => call('argocd_history', app(place, name))
/** The newest lines that fit; `olderCursor` (passed back as `before`) reads the lines just older. */
export interface ArgoLogPage { lines: ArgoLogLine[]; olderCursor: string | null; olderOmitted: number }
export const argoLogs = (place: Place, name: string, pod: ArgoPod, tailLines = 500, before?: string, container?: string): Promise<ArgoLogPage> =>
  call<ArgoLogPage | ArgoLogLine[]>('argocd_logs', { ...app(place, name), pod: pod.name, ...(pod.namespace ? { namespace: pod.namespace } : {}), ...(container ? { container } : {}), tail_lines: tailLines, ...(before ? { before } : {}) })
    .then((page) => (Array.isArray(page) || !page ? { lines: page ?? [], olderCursor: null, olderOmitted: 0 } : page))
export const argoPod = (place: Place, name: string, pod: string, namespace: string): Promise<ArgoPodDetail> => call('argocd_pod', { ...app(place, name), pod, namespace })
/** Where a pod's logs are in SLS (Rust `pod_logs::resolve`, the AI's sls_pod_logs too). */
export type PodLogs = { state: 'ok'; site: string; env: string; project: string; logstore: string; field: string | null; query: string; hits: number | null; from: number; to: number; window: string; gone: boolean; link: string }
  | { state: 'no_logstore'; site: string; env: string }
export const podLogs = (place: Place, pod: { name: string; service?: string; startedAt?: string | null; gone: boolean }): Promise<PodLogs> =>
  call('sls_pod_logs', { site: place.site, env: place.env, pod: pod.name, ...(pod.service ? { service: pod.service } : {}), ...(pod.startedAt ? { started_at: pod.startedAt } : {}), ...(pod.gone ? { gone: true } : {}) })
/** `kind`: the platform reads events by kind (and only of some kinds: the page asks its capabilities first). */
export const argoEvents = (place: Place, name: string, node: { kind: string; name: string; namespace: string; uid: string }): Promise<ArgoEvent[]> =>
  call('argocd_events', { ...app(place, name), kind: node.kind, resource: node.name, namespace: node.namespace, ...(node.uid ? { uid: node.uid } : {}) })
/** A resource's live manifest (screen only: it can hold secret values, so it is never an AI tool). */
export const argoManifest = (place: Place, name: string, node: { kind: string; group: string; version: string; name: string; namespace: string }): Promise<unknown> =>
  call('argocd_manifest', { ...app(place, name), kind: node.kind, group: node.group, version: node.version || 'v1', resource: node.name, namespace: node.namespace })
/** A resource's deep links (Argo CD's LINKS row): web addresses only. Screen only, like the manifest. */
export const argoLinks = (place: Place, name: string, node: { kind: string; group: string; version: string; name: string; namespace: string }): Promise<ArgoLink[]> =>
  call('argocd_links', { ...app(place, name), kind: node.kind, group: node.group, version: node.version || 'v1', resource: node.name, namespace: node.namespace })
type Resource = { group: string; kind: string; version: string; name: string; namespace: string }
export const argoSyncResource = (place: Place, name: string, r: Resource): Promise<ArgoApp> =>
  call('argocd_sync_resource', { ...app(place, name), group: r.group, kind: r.kind, resource: r.name, namespace: r.namespace })
export const argoRestart = (place: Place, name: string, r: Resource, reason?: string): Promise<unknown> =>
  call('argocd_restart', { ...app(place, name), group: r.group, kind: r.kind, version: r.version || 'v1', resource: r.name, namespace: r.namespace, ...(reason === undefined ? {} : { reason }) })
export const argoRestartPod = (place: Place, name: string, pod: string, namespace: string): Promise<unknown> => call('argocd_restart_pod', { ...app(place, name), pod, namespace })
export const argoSync = (place: Place, name: string): Promise<ArgoApp> => call('argocd_sync', app(place, name))

// --- Jenkins ---------------------------------------------------------------------------------------

export type JobStatus = 'failed' | 'unstable' | 'success' | 'aborted' | 'building' | 'not_built' | 'disabled' | 'unknown'
export interface JenkinsJob { name: string; fullName: string; kind: 'folder' | 'job'; status: JobStatus; depth: number }
/** `multiple` null and `choicesNote` 选项未知: dynamic choices that could not be read (not single-choice). */
/** `control`: how Jenkins' form shows it (`hidden`: Jenkins fills it in, send its default; `unknown`: Active Choices not read,
 *  `choicesWhy` says why). `labels` pair with `choices` when they differ; `referenced`: read again when one of these changes. */
export interface JenkinsParam {
  name: string; kind: string; description: string; default: string | null; choices: string[]; multiple: boolean | null
  control?: 'text' | 'password' | 'toggle' | 'select' | 'checklist' | 'hidden' | 'unknown'; labels?: string[]; referenced?: string[]; required?: boolean
  /** The list's own line saying there is nothing to pick ("No services configured"). */
  emptyText?: string; choicesNote?: string; choicesWhy?: string
  /** A box of several lines: its line breaks are its value. */
  multiline?: boolean
}
/** `parameters`: what the build ran with (no passwords). `queueId`: the queue item it left (a trigger answers the same
 *  number). `rerunOf`: the build it ran again (penguin: started from this Mac; jenkins: Jenkins' own Rebuild). */
export interface JenkinsBuild {
  number: number; result: string | null; building: boolean; timestamp: number; durationMs: number; by: string | null; parameters: Record<string, string>
  queueId?: number; rerunOf?: { build: number; source: 'penguin' | 'jenkins' }
}
/** One parameter of a rerun (jenkins_builds rerunOf): what build #N had (`old`) and what goes now (`send`). */
export type JenkinsRerunState = 'same' | 'override' | 'added' | 'added_unknown' | 'removed' | 'password' | 'hidden' | 'unread' | 'lost' | 'stale' | 'file' | 'required' | 'too_big'
export interface JenkinsRerunRow { name: string; state: JenkinsRerunState; old?: string; send?: string; why?: string; gone?: string[] }
export interface JenkinsRerun { fromBuild: number; blocked: boolean; rows: JenkinsRerunRow[] }
/** What a build's console shows it did (jenkins_builds deploy_of): `steps` each ok or failed with the reason line, `services` it covered. */
export interface JenkinsDeploy {
  images: string[]; manifests: string[]; gitops_repo: string | null; gitops_branch: string | null; gitops_commit: string | null; app_repo: string | null; app_commit: string | null
  steps: Array<{ kind: 'manifests' | 'argo_refresh' | 'finish' | 'stage' | 'other'; name: string; ok: boolean; reason: string | null }>; services: string[]
  /** Child jobs: number and result only as the console prints them (never the parent's result). */
  children?: Array<{ job: string; number: number | null; result: string | null }>
  /** 总耗时 / 排队耗时 / 阶段耗时 from Jenkins; null each when Jenkins does not say. */
  timing?: { total_ms: number | null; queue_ms: number | null; stages: Array<{ name: string; status: string; duration_ms: number | null }> } | null
}
export interface JenkinsJobDetail {
  fullName: string; buildable: boolean; parameters: JenkinsParam[]; lastParameters: Record<string, string>; builds: JenkinsBuild[]; deploys?: Record<string, { deploy?: JenkinsDeploy; console_cut?: boolean; error?: string }>
  /** With rerunOf: what a rerun of that build sends; `parameters` then read at that build's values. */
  rerun?: JenkinsRerun
}
/** `cut`: stopped at the size limit, so the next piece is there already (read it without waiting). */
export interface ConsoleChunk { text: string; next: number; more: boolean; cut?: boolean }
export interface QueueItem { id: number; job: string; why: string; since: number; stuck: boolean; blocked: boolean }

export const jenkinsJobs = (folder: string, depth = 1): Promise<JenkinsJob[]> => call('jenkins_list_jobs', { ...(folder ? { folder } : {}), depth })
/** `pageChoices` also reads Active Choices parameters' choices as Jenkins' build form does (slower: for the build form),
 *  with the parameters they depend on at `values` (else their defaults). `rerunOf`: also what a rerun of that build sends. */
export const jenkinsBuilds = (job: string, opts: { limit?: number; pageChoices?: boolean; deployOf?: number[]; values?: Record<string, string>; rerunOf?: number } = {}): Promise<JenkinsJobDetail> =>
  call('jenkins_builds', { job, ...(opts.limit ? { limit: opts.limit } : {}), ...(opts.pageChoices ? { page_choices: true } : {}), ...(opts.values ? { choice_values: opts.values } : {}), ...(opts.deployOf ? { deploy_of: opts.deployOf } : {}), ...(opts.rerunOf ? { rerun_of: opts.rerunOf } : {}) })
export const jenkinsConsole = (job: string, build: number, start: number): Promise<ConsoleChunk> => call('jenkins_console', { job, build, start })
export const jenkinsQueue = (): Promise<QueueItem[]> => call('jenkins_queue', {})
/** A rerun's answer row: `sent` what went (left out where it is `old`; hidden and password values masked, as for an AI). */
export type JenkinsRerunSent = Omit<JenkinsRerunRow, 'send'> & { sent?: string }
/** `fromBuild`: a rerun of that build (its values, `parameters` changing single names); its answer says what `changed`
 *  from that build and what was `notCopied`. `shown`: the values the rerun popup showed for what Jenkins fills in; worked
 *  out otherwise by then, nothing starts (RERUN_CHANGED). */
export const jenkinsTrigger = (job: string, parameters: Record<string, string>, opts: { fromBuild?: number; shown?: Record<string, string> } = {}): Promise<{ queueId: number | null; changed?: JenkinsRerunSent[]; notCopied?: JenkinsRerunSent[] }> =>
  call('jenkins_trigger', { job, parameters, ...(opts.fromBuild ? { from_build: opts.fromBuild } : {}), ...(opts.shown && Object.keys(opts.shown).length > 0 ? { shown: opts.shown } : {}) })
export const jenkinsAbort = (job: string, build: number): Promise<unknown> => call('jenkins_abort', { job, build })

// --- Grafana (read only; one for the whole company, like Jenkins) ----------------------------------------

export interface GrafanaAlert {
  fingerprint: string; name: string; alertname: string; folder: string | null; severity: string | null; summary: string | null; description: string | null
  /** The rule's own evaluation error (its data source failed), when that is why it fires. */
  error: string | null
  startsAt: string; updatedAt: string; silenced: boolean; dashboardUid: string | null; panelId: number | null; ruleUid: string | null
}
export interface GrafanaHit { uid: string; title: string; folderTitle: string | null; tags: string[]; url: string }
export interface GrafanaDashboard { dashboard: Record<string, unknown>; folderTitle: string | null; folderUid: string | null }
export interface GrafanaSource { uid: string; name: string; type: string; isDefault: boolean }
/** One certificate as Rust reads it: who it is for, who signed it, its SHA-256 and its PEM text. */
export interface CertInfo { subject: string; issuer: string; sha256: string; selfSigned: boolean; pem: string }
/** Which dashboard Argo CD's "Grafana 图表" opens, and the variables an app's namespace and name fill. */
export interface GrafanaArgoLink { dashboardUid: string; namespaceVar: string; nameVar: string }
export interface GrafanaResults { results: Record<string, { status?: number; error?: string; frames?: unknown[] }> }

export const grafanaHealth = (): Promise<{ version: string; database: string }> => call('grafana_health', {})
export const grafanaAlerts = (): Promise<GrafanaAlert[]> => call('grafana_alerts', {})
export const grafanaSearch = (query?: string, limit?: number): Promise<GrafanaHit[]> => call('grafana_search', { ...(query ? { query } : {}), ...(limit ? { limit } : {}) })
export const grafanaDashboard = (uid: string): Promise<GrafanaDashboard> => call('grafana_dashboard', { uid })
export const grafanaDatasources = (): Promise<GrafanaSource[]> => call('grafana_datasources', {})
/** `start` / `end`: Unix seconds. */
export const grafanaLabelValues = (datasourceUid: string, label: string, match: readonly string[], start?: number, end?: number): Promise<string[]> =>
  call('grafana_label_values', { datasource_uid: datasourceUid, label, ...(match.length > 0 ? { match: [...match] } : {}), ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) })
/** `from` / `to`: epoch milliseconds as text. */
export const grafanaQuery = (from: string, to: string, queries: ReadonlyArray<Record<string, unknown>>): Promise<GrafanaResults> => call('grafana_query', { from, to, queries: [...queries] })
/** One panel as Rust's `grafana_dashboard_read` judged it (the AI reads the same): its verdict, numbers and sentence;
 *  `notes` are the Chinese additions to an English plain sentence. Only the fields the page uses. */
export interface GrafanaJudged {
  id: unknown; title: string; state: string | null; verdict: string | null; sentence: string | null
  typical?: number | null; peak?: number | null; peakAt?: string | null; latest?: number | null; current?: string; limit?: number | null; notes?: string[]
}
/** Only the panels: the read's summary, memory and completeness lines are the AI's; the page draws none of them (owner 2026-12-07). */
export interface GrafanaRead { panels: GrafanaJudged[] }
/** A container's last termination from Grafana's kube-state-metrics (grafana_pod_termination); 未知 when missing. */
export interface GrafanaEnd { container: string; reason: string; exit_code: number | string; finished_at: string; /** The data source that answered (set by the page). */ source?: string }
export const grafanaPodTermination = (datasourceUid: string, namespace: string, pod: string): Promise<{ containers: GrafanaEnd[] }> => call('grafana_pod_termination', { datasource_uid: datasourceUid, namespace, pod })
/** The dashboard read as the AI reads it. `from` / `to`: epoch milliseconds as text; `vars`: each variable's values. */
export const grafanaDashboardRead = (uid: string, from: string, to: string, vars: Record<string, string[]>): Promise<GrafanaRead> => call('grafana_dashboard_read', { uid, from, to, vars })

// Settings (the owner's alone: Rust refuses them inside an AI call). Plain arguments, not `args`.
export const grafanaUrl = (): Promise<string | null> => invoke<string | null>('grafana_url_get')
export const setGrafanaUrl = (url: string | null): Promise<string | null> => invoke<string | null>('grafana_url_set', { url }).then(forgotten('grafana'))
/** The certificates Grafana shows at `url` (the saved address when none), leaf first; the root may be missing. */
export const grafanaCaRead = (url?: string | null): Promise<CertInfo[]> => invoke<CertInfo[]>('grafana_ca_read', { url: url ?? null })
export const grafanaCa = (): Promise<CertInfo[] | null> => invoke<CertInfo[] | null>('grafana_ca_get')
export const setGrafanaCa = (pem: string | null): Promise<CertInfo[] | null> => invoke<CertInfo[] | null>('grafana_ca_set', { pem })
export const grafanaArgoLink = (): Promise<GrafanaArgoLink | null> => invoke<GrafanaArgoLink | null>('grafana_argo_link_get')
export const setGrafanaArgoLink = (link: GrafanaArgoLink | null): Promise<GrafanaArgoLink | null> => invoke<GrafanaArgoLink | null>('grafana_argo_link_set', { link })

// --- SLS (Alibaba Cloud Log Service; read only, one account for every site) ------------------------------

export interface SlsProject { name: string; description: string; region: string; status: string }
export interface SlsField { name: string; type: string; alias: string | null; jsonKeys: SlsField[] }
export interface SlsIndex { fullText: boolean; fields: SlsField[] }
export interface SlsBucket { from: number; to: number; count: number; complete: boolean }
/** The histogram split by level (sls_histogram by_level): each bucket's errors and warnings, in bucket order; `by`
 *  says how a level was told (the log's words, or a `level` field). Absent: the level could not be told. */
export interface SlsLevels { by: 'words' | 'level'; buckets: Array<{ bad: number; warn: number }>; bad: number; warn: number; complete: boolean }
/** `chartDenied`: the role can read logs but lacks chart permission. A null `total` means the count query also failed. */
export interface SlsHistogram { buckets: SlsBucket[]; total: number | null; complete: boolean; levels?: SlsLevels; chartDenied?: OpsError }
/** One log: `time` in unix seconds; `index` only in a context answer (negative before the chosen log, 0 for it). */
export interface SlsLog { time: number | null; source: string | null; topic: string | null; packId: string | null; packMeta: string | null; tags: Record<string, unknown>; fields: Record<string, unknown>; index?: number }
/** A search that matched nothing because it named an empty `_name_` field: the same search on its tag finds `count`. */
export interface SlsEmptyHint { fields: string[]; query: string; count: number; zh: string; en: string }
/** Why `sls_logs` with `at` did not place its log (sls::insight::locate): page 1 then. */
export type SlsWhy = 'gone' | 'not_in_search' | 'not_found' | 'outside_window' | 'analytic' | 'too_many' | 'too_deep' | 'incomplete' | 'timeout'
/** Where `sls_logs` with `at` found its log: its 0-based place in the search, its page (1-based) and row (0-based), or
 *  why not, with the number its words name: `read` (too_many), `before` (too_deep) or `seconds` (timeout). */
export type SlsLocated = { found: true; offset: number; page: number; row: number } | { found: false; why: SlsWhy; read?: number; before?: number; seconds?: number }
export interface SlsLogs { logs: SlsLog[]; count: number; nextCursor?: string; complete: boolean; processedRows: number | null; elapsedMs: number | null; emptyHint?: SlsEmptyHint; located?: SlsLocated }
export interface SlsFieldValues { field: string; values: Array<{ value: string | null; count: number }>; complete: boolean }
export interface SlsContext { logs: SlsLog[]; backLines: number; forwardLines: number; complete: boolean }
export interface SlsSettings { endpoint: string; region?: string | null; defaultProject?: string | null }
/** One search: `from` / `to` in unix seconds. */
export interface SlsSearch { project: string; logstore: string; from: number; to: number; query: string }

const search = (s: SlsSearch) => ({ project: s.project, logstore: s.logstore, from: s.from, to: s.to, query: s.query })

export const slsProjects = (): Promise<{ total: number; projects: SlsProject[] }> => call('sls_projects', { size: 500 })
export const slsLogstores = (project: string): Promise<{ total: number; logstores: string[] }> => call('sls_logstores', { project, size: 500 })
export const slsIndex = (project: string, logstore: string): Promise<SlsIndex> => call('sls_index', { project, logstore, examples: false })
// The page's logs call looks up the empty-field hint; its counts call does not do it again.
/** `byLevel`: also the error / warning split (two more SLS reads; 显示设置 › 彩色). */
export const slsHistogram = (s: SlsSearch, byLevel = false): Promise<SlsHistogram> => call('sls_histogram', { ...search(s), hint: false, ...(byLevel ? { by_level: true } : {}) })
/** `at`: one log to place, read as the page of `line` logs that holds it (`located` says where); Rust refuses it with an offset. */
export const slsLogs = (s: SlsSearch, line: number, offset: number, reverse: boolean, at?: { time: number; packId: string; packMeta: string }): Promise<SlsLogs> =>
  call('sls_logs', { ...search(s), line, reverse, ...(at ? { at: { time: at.time, pack_id: at.packId, pack_meta: at.packMeta } } : { offset }) })
export const slsFieldValues = (s: SlsSearch, field: string): Promise<SlsFieldValues> => call('sls_field_values', { ...search(s), field })
export const slsContext = (project: string, logstore: string, log: SlsLog, back: number, forward: number): Promise<SlsContext> =>
  call('sls_context', { project, logstore, pack_id: log.packId, pack_meta: log.packMeta, back_lines: back, forward_lines: forward })
// Settings (the owner's alone). Plain arguments, not `args`.
export const slsSettings = (): Promise<SlsSettings | null> => invoke<SlsSettings | null>('sls_settings_get')
export const setSlsSettings = (settings: SlsSettings | null): Promise<SlsSettings | null> => invoke<SlsSettings | null>('sls_settings_set', { settings })
/** The default project (Ops › 日志 › 切换); null clears it. Answers with the settings as saved. The AI's tool only sets one. */
export const setSlsDefaultProject = (project: string | null): Promise<SlsSettings> => invoke<SlsSettings>('sls_default_project_set', { project })
/** `expectedEndpoint`: the endpoint the form shows; Rust refuses (ADDRESS_CHANGED) when the saved one is another. */
export interface SlsRegion { region: string; endpoint: string; projects: number }
export interface SlsLocalKey { accessKeyId: string; accessKeySecret: string; from: string }
/** The regions where an AccessKey has projects: the one typed (not saved yet), or with no secret the one saved. */
export const slsRegionsFind = (key?: { accessKeyId: string; accessKeySecret: string; securityToken: string | null }): Promise<SlsRegion[]> =>
  invoke<SlsRegion[]>('sls_regions', { accessKeyId: key?.accessKeyId ?? null, accessKeySecret: key?.accessKeySecret ?? null, securityToken: key?.securityToken ?? null })
/** The AccessKey this computer's other SLS tools use, or null. */
export const slsLocalKey = (): Promise<SlsLocalKey | null> => invoke<SlsLocalKey | null>('sls_local_key')
export const setSlsCredential = (accessKeyId: string, accessKeySecret: string, securityToken: string | null, expectedEndpoint: string | null): Promise<CredentialStatus> =>
  invoke<CredentialStatus>('sls_credential_set', { accessKeyId, accessKeySecret, securityToken, expectedEndpoint })

// --- the platform (平台: one address and one 平台令牌 for every environment; Settings only) --------------

/** The token's `/me` as Rust reads it for the 平台 card (`ops/platform/me.rs` MeView), as of now. Only the fields the
 *  card uses; never the token itself. */
export interface PlatformMe {
  /** As the platform sent it (RFC 3339). */
  expiresAt: string
  /** Counted up (a day begun counts): 1 on the last day. */
  daysLeft: number
  /** Whole hours: 0 in the last hour. */
  hoursLeft: number
  /** valid: more than 7 days left; expiring: 7 days or less; expired: from `expiresAt` on. */
  state: 'valid' | 'expiring' | 'expired'
  /** Argo CD, then Vault. */
  systems: Array<{ system: 'argocd' | 'vault'; canView: boolean; canChange: boolean }>
  /** The 平台环境, in the platform's order; `features` empty: the token may use nothing there. */
  environments: Array<{ site: string; project: string; env: string; features: string[]; usable: boolean }>
}
/** The saved token as Rust judges it (`ops/platform/me.rs` TokenState), the one state every page shows: none (no address
 *  or no token), unread (no `/me` kept), valid, expiring (7 days or less), expired (its end has come), rejected (the
 *  platform refused it before its end). Expired and rejected stop everything that goes through the platform. */
export type TokenState = 'none' | 'unread' | 'valid' | 'expiring' | 'expired' | 'rejected'
/** The 平台 card: the saved address, whether a token is saved, the token's state, the last good `/me` for both (null:
 *  never read with this token) and when it was read, why the last read after it failed (kept until one succeeds or the
 *  token changes), and that last read in the panel's words (null: never read). */
/** `routed`: some place sends its Vault or Argo CD through the platform (a token that stopped stops something only then). */
export interface PlatformState { address: string | null; tokenSaved: boolean; token: TokenState; routed: boolean; me: PlatformMe | null; checkedAt: number | null; error: OpsError | null; status: EndpointStatus | null }
/** `refresh`: read `/me` again when the kept one is 10 minutes old or more (the card asks it when it opens and after a save). */
export const platformState = (refresh: boolean): Promise<PlatformState> => invoke<PlatformState>('platform_state', { refresh })
/** The address as saved (a pasted `…/api/v1` is cut off); null clears it. The saved 平台令牌 follows it. */
export const setPlatformUrl = (url: string | null): Promise<string | null> => invoke<string | null>('platform_url_set', { url }).then(forgotten('platform'))
/** Rust says the token's state changed (`ops/platform/watch.rs`, once per change: the clock, a refusal, a save, the
 *  address). Resolves to a no-op without Tauri. */
export const onPlatformToken = (handler: (token: TokenState) => void): Promise<() => void> =>
  import('@tauri-apps/api/event').then(({ listen }) => listen<{ token: TokenState }>('platform-token', (event) => handler(event.payload.token))).catch(() => () => {})

/** One Vault or Argo CD operation at a place, as Rust's table says it goes there (`ops/platform/capability.rs`).
 *  `of`: which part of the operation (`kinds`: only for `kinds`; `otherKinds`: for every other kind). `platform`: the
 *  platform does it at all. `via: 'none'`: it cannot be done there, and `why` says why. */
export interface CapabilityRow { op: string; of: 'any' | 'kinds' | 'otherKinds' | 'new' | 'existing'; platform: boolean; via: 'platform' | 'direct' | 'none'; kinds?: string[]; why?: OpsError }
/** `viewOnly`: the system goes through the platform there, which refuses this token every change (平台只给看). */
export interface SystemCapabilities { route: PlatformWay; viewOnly: boolean; rows: CapabilityRow[] }
/** `reason`: how long a change through the platform's reason is (Unicode characters); `linkRefused`: at a linked place, why
 *  a system could not newly be sent 经过平台 there (Rust's answer to that press); `token`: the platform token's state;
 *  `stopped`: something here goes through the platform and the token no longer works (Settings' 要处理的 counts it). */
export interface Capabilities { site: string; env: string; vault: SystemCapabilities; argocd: SystemCapabilities; reason: { min: number; max: number }; restartKinds: { direct: string[]; platform: string[] }; linkRefused?: OpsError; token: TokenState; stopped: boolean }
/** The way every Vault and Argo CD operation goes at a place (a system 经过平台 reads `/me` again first when it is stale). */
export const opsCapabilities = (place: Place): Promise<Capabilities> => invoke<Capabilities>('ops_capabilities', { site: place.site, env: place.env })

// --- credentials (Settings only) ---------------------------------------------------------------------

export type OpsSystem = 'vault' | 'argocd' | 'jenkins' | 'grafana' | 'sls' | 'platform'
export type SecretKind = 'token' | 'password'
/** A stored credential as Settings shows it: the secret included (the owner's decision: stored values are shown in full).
 *  SLS: `username` is the AccessKey ID, `secret` the AccessKey Secret, `securityToken` the optional STS token. */
export interface CredentialStatus { set: boolean; username: string | null; kind: SecretKind | null; secret: string | null; securityToken?: string | null }
export interface CheckResult { status: string; error: OpsError | null }

/** Saved for `system`: what its pages read in memory (opsCache sharedRead) with the last credential or address is
 *  forgotten, so another identity never sees it; so is what can be done at each place (capabilities.ts), which any
 *  of them changes. */
const forgotten = (system: string) => <T>(done: T): T => { forgetReads(`${system}:`); forgetReads('caps:'); return done }

const placeArgs = (place: Place | null) => ({ site: place?.site ?? null, env: place?.env ?? null })

export const credentialStatus = (system: OpsSystem, place: Place | null): Promise<CredentialStatus> =>
  invoke<CredentialStatus>('ops_credential_status', { system, ...placeArgs(place) })
/** `expectedAddress`: the address the form shows (null: none). Rust refuses the save (ADDRESS_CHANGED) when the
 *  address is another one now, so a secret never goes to an address the owner did not see. */
export const setCredential = (system: OpsSystem, place: Place | null, username: string | null, secret: string, kind: SecretKind, expectedAddress: string | null): Promise<CredentialStatus> =>
  invoke<CredentialStatus>('ops_credential_set', { system, ...placeArgs(place), username, secret, kind, expectedAddress }).then(forgotten(system))
export const clearCredential = (system: OpsSystem, place: Place | null): Promise<void> => invoke<void>('ops_credential_clear', { system, ...placeArgs(place) }).then(forgotten(system))
export const checkSystem = (system: OpsSystem, place: Place | null): Promise<CheckResult> => invoke<CheckResult>('ops_check', { system, ...placeArgs(place) })

/** A Jenkins build was started (a trigger or a rerun; from the UI or an AI tool) for this job, with its queue item.
 *  Resolves to a no-op without Tauri. */
export const onJenkinsChanged = (handler: (changed: { job: string; queueId: number | null }) => void): Promise<() => void> =>
  import('@tauri-apps/api/event').then(({ listen }) => listen<{ job: string; queueId: number | null }>('jenkins-job-changed', (event) => handler(event.payload))).catch(() => () => {})

/** An Argo CD write (sync, rollback, restart; from the UI or an AI tool) finished for this app. Resolves to a no-op without Tauri. */
export const onArgoChanged = (handler: (changed: Place & { app: string }) => void): Promise<() => void> =>
  import('@tauri-apps/api/event').then(({ listen }) => listen<Place & { app: string }>('argo-app-changed', (event) => handler(event.payload))).catch(() => () => {})

