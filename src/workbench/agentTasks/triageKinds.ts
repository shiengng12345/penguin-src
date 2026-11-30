// The three in-page buttons and the built-in templates they run (src-tauri/src/agent_tasks/templates.rs).
export type TriageKind = 'alert' | 'pod' | 'release'

export const BUILTIN: Record<TriageKind, string> = { alert: 'builtin-alert', pod: 'builtin-pod', release: 'builtin-release' }
