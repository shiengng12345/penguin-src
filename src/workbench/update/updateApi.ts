// The update gate's real dependencies: the updater plugin (check, download with its signature check, install), the
// app_update_* commands (src-tauri/src/app_update: the remembered requirement, the MCP's state file, running work)
// and the restart. One controller for the whole window (the gate and the settings card read the same one).
import { useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { relaunch } from '@tauri-apps/plugin-process'
import { check } from '@tauri-apps/plugin-updater'

import { createUpdateController, type Deps, type Snapshot, type UpdateController, type UpdateHandle, type UpdateView } from '@/lib/update-gate/controller'
import type { BusyItem } from '@/lib/update-gate/busy'

export const realDeps: Deps = {
  devBuild: import.meta.env.DEV,
  check: async (): Promise<UpdateHandle | null> => {
    const update = await check()
    if (!update) return null
    return {
      version: update.version,
      body: update.body ?? null,
      download: (onEvent) => update.download(onEvent),
      install: () => update.install(),
    }
  },
  state: () => invoke<UpdateView>('app_update_state'),
  record: (report) => invoke<UpdateView>('app_update_record_check', { check: report }),
  phase: (phase, downloaded = null, total = null) => invoke<void>('app_update_set_phase', { phase, downloaded, total }),
  busy: () => invoke<BusyItem[]>('app_update_busy'),
  stopBusy: () => invoke<void>('app_update_stop_busy'),
  restart: async () => {
    // Best effort: macOS otherwise keeps showing the old version's Dock icon.
    await invoke('refresh_app_icon_cache').catch(() => {})
    await relaunch()
  },
  monoNow: () => performance.now(),
  wallNow: () => Date.now(),
  onFocus: (listener) => {
    window.addEventListener('focus', listener)
    return () => window.removeEventListener('focus', listener)
  },
}

let shared: UpdateController | null = null

/** The window's one controller (made on first use). */
export function appUpdateController(): UpdateController {
  shared ??= createUpdateController(realDeps)
  return shared
}

/** The update state for the settings card: what the gate knows, live. */
export function useAppUpdate(): Snapshot & { checkNow(): Promise<void> } {
  const controller = appUpdateController()
  const snap = useSyncExternalStore(controller.subscribe, controller.snapshot)
  return { ...snap, checkNow: controller.checkNow }
}
