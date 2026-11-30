// Agent 任务's words: the `agentTasks.*` entries of the workbench catalogs (lib/i18n/en.ts, zh.ts).
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type AgentTasksKey = KeysUnder<'agentTasks.'>

export function a(key: AgentTasksKey, params?: Record<string, string | number>): string {
  return tOr(`agentTasks.${key}`, key, params)
}

export const useAgentTasksLanguage = useLanguage
