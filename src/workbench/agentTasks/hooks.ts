// Reading runs while they run: a run is read once a second until it ends, the list every 3 s while one runs.
import { useCallback, useEffect, useState } from 'react'

import { cliStatus, listRuns, listTemplates, readRun, type CliStatus, type Run, type RunDetail, type Template } from './api'

export function useRun(id: string | null): { detail: RunDetail | null; error: unknown; reload(): void } {
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!id) { setDetail(null); return }
    let live = true
    let timer = 0
    const read = (): void => {
      readRun(id).then((found) => {
        if (!live) return
        setDetail(found); setError(null)
        if (found.run.status === 'running') timer = window.setTimeout(read, 1000)
      }).catch((failure) => { if (live) setError(failure) })
    }
    read()
    return () => { live = false; window.clearTimeout(timer) }
  }, [id, tick])
  return { detail, error, reload: useCallback(() => setTick((n) => n + 1), []) }
}

export function useRuns(filter: { templateId?: string; site?: string; env?: string; limit?: number } = {}): { runs: Run[] | null; reload(): void } {
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [tick, setTick] = useState(0)
  const key = JSON.stringify(filter)
  useEffect(() => {
    let live = true
    let timer = 0
    const read = (): void => {
      listRuns(JSON.parse(key) as typeof filter).then((found) => {
        if (!live) return
        setRuns(found)
        if (found.some((run) => run.status === 'running')) timer = window.setTimeout(read, 3000)
      }).catch(() => { if (live) setRuns([]) })
    }
    read()
    return () => { live = false; window.clearTimeout(timer) }
  }, [key, tick])
  return { runs, reload: useCallback(() => setTick((n) => n + 1), []) }
}

export function useTemplates(): { templates: Template[] | null; reload(): void } {
  const [templates, setTemplates] = useState<Template[] | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => { let live = true; listTemplates().then((found) => { if (live) setTemplates(found) }).catch(() => { if (live) setTemplates([]) }); return () => { live = false } }, [tick])
  return { templates, reload: useCallback(() => setTick((n) => n + 1), []) }
}

export function useCli(): { cli: CliStatus | null; checking: boolean; recheck(): void } {
  const [cli, setCli] = useState<CliStatus | null>(null)
  const [checking, setChecking] = useState(true)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setChecking(true)
    cliStatus().then((found) => { if (live) setCli(found) }).catch(() => { if (live) setCli(null) }).finally(() => { if (live) setChecking(false) })
    return () => { live = false }
  }, [tick])
  return { cli, checking, recheck: useCallback(() => setTick((n) => n + 1), []) }
}
