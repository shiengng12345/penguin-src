// The Pod's 「来源」 (jenkins_image_origin), a workload's state (argocd_workload) and Grafana coverage (grafana_coverage):
// the same Rust the AI tools of the same names run (src-tauri/src/ops/pod_origin.rs, argocd/workload.rs,
// grafana/coverage.rs). Each answer carries its own zh / en sentence, as the AI reads it.
import { invoke } from '@tauri-apps/api/core'

import type { GrafanaLabel } from '../sites/sitesApi'
import type { ArgoTreeNode, Place } from './opsApi'

const call = <T>(command: string, args: object): Promise<T> => invoke<T>(command, { args })

export interface Said { zh: string; en: string }

export interface ImageOrigin extends Said {
  image: string
  state: 'matched' | 'none' | 'denied' | 'unknown_tag'
  /** `repo:tag`, the image name's last part. */
  name?: string
  branch?: string
  /** Epoch ms the tag names. */
  builtAt?: number
  build?: { job: string; number: number; url: string; result: string; startedAt: number; durationMs: number } | null
  code?: { repo: string; repoUrl: string; commit: string } | null
  previous?: { job: string; number: number; url: string; commit: string | null; startedAt: number } | null
  links?: { commit: string; compare: string | null; tree: string } | null
  searched?: { from: number; to: number } | null
  deniedFolder?: string | null
}

export const imageOrigins = (place: Place, images: readonly string[]): Promise<{ origins: ImageOrigin[]; utcOffsetMinutes: number }> =>
  call('jenkins_image_origin', { site: place.site, env: place.env, images: [...images] })

export type WorkloadKind = 'Rollout' | 'Deployment' | 'StatefulSet'
// Kubernetes kinds (wire values). i18n-ignore
export const WORKLOAD_KINDS: readonly string[] = ['Rollout', 'Deployment', 'StatefulSet']

export interface WorkloadState extends Said {
  kind: string
  state: 'running' | 'paused' | 'zero' | 'deleted' | 'missing' | 'progressing' | 'degraded'
  ready?: number
  desired?: number
  /** What holds a rollout up (Rust's blocker): a warning event (count set) or a failed condition (count null). */
  blocking?: { reason: string; message: string; count: number | null; last: string | null } | null
}

export const workloadState = (place: Place, app: string, node: Pick<ArgoTreeNode, 'kind' | 'name' | 'namespace'>): Promise<WorkloadState> =>
  call('argocd_workload', { site: place.site, env: place.env, app, kind: node.kind, resource: node.name, namespace: node.namespace })

export type CoverageState = 'covered' | 'not_covered' | 'down' | 'unknown' | 'by_logstore'

export interface CoverageSource extends Said { uid: string; name: string; type: string; state: CoverageState; reason: string | null }

export interface Coverage {
  place: { site: string; env: string; labels?: GrafanaLabel[] } | null
  datasources: CoverageSource[]
  /** The SLS queries asked about, each judged by its logstore. */
  slsQueries?: Array<CoverageSource & { project?: string; logstore?: string }>
  checkedAt?: number
  window?: { from: number; to: number }
}

export interface CoverageAsk {
  site?: string
  env?: string
  labels?: GrafanaLabel[]
  vars?: Record<string, string | string[]>
  datasource_uids?: string[]
  sls_queries?: Array<{ uid: string; project?: string; logstore: string }>
  from?: string
  to?: string
}

export const grafanaCoverage = (ask: CoverageAsk): Promise<Coverage> => call('grafana_coverage', ask)

// The Grafana page's 「看 … 怎么认」 opens Settings at that environment and asks its Grafana card to come into view.
let grafanaCardWanted = false
export const wantGrafanaCard = (): void => { grafanaCardWanted = true }
export const takeGrafanaCardWish = (): boolean => { const was = grafanaCardWanted; grafanaCardWanted = false; return was }
