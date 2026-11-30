// Owner 11-29 「这个功能暂时隐藏起来」: Agent 任务 is hidden (the Ops tab, the in-page AI 排查 buttons and cards, the
// settings card). The code and its MCP tools stay; set this to true to bring it back.
let shown = false

export const agentTasksShown = (): boolean => shown

export function setAgentTasksShownForTests(value: boolean): void {
  shown = value
}
