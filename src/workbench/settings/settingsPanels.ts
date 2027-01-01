// Panels other parts of Penguin put into Settings: the AI bridge fills AI permissions, AI activity and the network
// check; Vault / Argo CD / Jenkins add their addresses and credential forms. Settings shows a quiet
// placeholder until a panel is registered, so the page never depends on those modules being there.
import { useSyncExternalStore, type ComponentType } from 'react'

export interface SiteEnvPanelProps {
  site: string
  env: string
}

export interface SettingsPanels {
  /** AI 权限: the permission table (read by AI, changed only here). */
  aiPermissions?: ComponentType
  /** AI 操作记录. */
  aiAudit?: ComponentType
  /** 网络检查 (the network check). */
  sase?: ComponentType
  /** 连接与凭据: Jenkins, and Vault / Argo CD per site × environment — addresses and credentials. */
  opsCredentials?: ComponentType
}

let panels: SettingsPanels = {}
const listeners = new Set<() => void>()

export function registerSettingsPanels(next: SettingsPanels): void {
  panels = { ...panels, ...next }
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const read = (): SettingsPanels => panels

export function useSettingsPanels(): SettingsPanels {
  return useSyncExternalStore(subscribe, read, read)
}
