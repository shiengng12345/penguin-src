import { useRef, useState } from 'react'

import { notify } from './noticeStore'

// One write, however many times it is pressed: what every page repeated by hand as
// setBusy, setError, notify. The API results already have this shape.

export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; details?: Record<string, unknown> }

export interface ActionOptions<T> {
  /** The words of the success notice; without it, none. */
  success?(data: T): string
  onDone?(data: T): void
  /** Takes over a failure from `error`, for an action with no place to show one. */
  onError?(message: string): void
}

export interface ActionState {
  busy: boolean
  error: string | null
  /** What the failed answer carried beyond its sentence. */
  details?: Record<string, unknown>
}

export const ACTION_IDLE: ActionState = { busy: false, error: null }

/** The same action, with a throw turned into a failure: whatever waits on it is always let go. */
export function neverThrows<A extends unknown[], T>(action: (...args: A) => Promise<ActionResult<T>>) {
  return async (...args: A): Promise<ActionResult<T>> => {
    try {
      return await action(...args)
    } catch (thrown) {
      return { ok: false, message: thrown instanceof Error ? thrown.message : String(thrown) }
    }
  }
}

export interface ActionSource<A extends unknown[], T> {
  action(...args: A): Promise<ActionResult<T>>
  options: ActionOptions<T>
}

/**
 * The action outside React, so its rules can be tested. A press during a run does
 * nothing: `busy` only disables the button after a render, and two clicks can land
 * before one. `read` gives the newest closures, so a run sees the page as it is now.
 */
export function actionRunner<A extends unknown[], T>(
  read: () => ActionSource<A, T>,
  publish: (state: ActionState) => void,
) {
  let running = false
  return async (...args: A): Promise<T | undefined> => {
    if (running) return undefined
    running = true
    publish({ busy: true, error: null })
    const result = await neverThrows(read().action)(...args)
    running = false
    const { success, onDone, onError } = read().options
    if (!result.ok) {
      publish(onError === undefined ? { busy: false, error: result.message, details: result.details } : ACTION_IDLE)
      onError?.(result.message)
      return undefined
    }
    publish(ACTION_IDLE)
    if (success !== undefined) notify('success', success(result.data))
    onDone?.(result.data)
    return result.data
  }
}

export function useAction<A extends unknown[], T>(
  action: ActionSource<A, T>['action'],
  options: ActionOptions<T> = {},
) {
  const [state, setState] = useState(ACTION_IDLE)
  const latest = useRef<ActionSource<A, T>>({ action, options })
  latest.current = { action, options }
  const runner = useRef<ReturnType<typeof actionRunner<A, T>> | null>(null)
  runner.current ??= actionRunner(() => latest.current, setState)
  return { busy: state.busy, error: state.error, details: state.details, run: runner.current }
}
