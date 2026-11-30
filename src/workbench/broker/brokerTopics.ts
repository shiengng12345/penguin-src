// A Pulsar's topics are listed one namespace at a time, when a person asks: a real one can have many, and a
// token often has no right on most of them. Pulsar's list has no pages, so a namespace comes whole or not at all.
import { useCallback, useEffect, useRef, useState } from 'react'

import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

import { brokerApi } from './brokerApi'

/** `tenant/namespace` of a full topic name, or null. */
export function namespaceOf(topic: string | null | undefined): string | null {
  const match = /^(?:persistent|non-persistent):\/\/([^/]+\/[^/]+)\//.exec(topic ?? '')
  return match?.[1] ?? null
}

export const isNamespace = (text: string): boolean => /^[^/\s]+\/[^/\s]+$/.test(text.trim())

export type LoadedNamespace =
  | { state: 'loading' }
  | { state: 'found'; topics: string[] }
  | { state: 'refused'; message: string }
  /** Stopped by the person before Pulsar answered: nothing is known about it. */
  | { state: 'cancelled' }

export interface LoadedNamespaces {
  namespaces: Readonly<Record<string, LoadedNamespace>>
  load(namespace: string): void
  cancel(namespace: string): void
}

/** What has been listed so far on this Pulsar. Nothing here calls Pulsar until `load`. */
export function useLoadedNamespaces(connectionId: string): LoadedNamespaces {
  const [namespaces, setNamespaces] = useState<Record<string, LoadedNamespace>>({})
  const running = useRef(new Map<string, AbortController>())
  const load = useCallback((namespace: string): void => {
    running.current.get(namespace)?.abort()
    const control = new AbortController()
    running.current.set(namespace, control)
    setNamespaces((now) => ({ ...now, [namespace]: { state: 'loading' } }))
    void brokerApi.listTopics({ signal: control.signal }, connectionId, namespace).then((answer) => {
      if (control.signal.aborted) return
      running.current.delete(namespace)
      setNamespaces((now) => ({
        ...now,
        [namespace]: answer.ok ? { state: 'found', topics: answer.data.items } : { state: 'refused', message: answer.message },
      }))
    })
  }, [connectionId])
  // Nobody is left to read what comes back.
  useEffect(() => () => {
    for (const control of running.current.values()) control.abort()
    running.current.clear()
  }, [])
  const cancel = useCallback((namespace: string): void => {
    running.current.get(namespace)?.abort()
    running.current.delete(namespace)
    setNamespaces((now) => ({ ...now, [namespace]: { state: 'cancelled' } }))
  }, [])
  return { namespaces, load, cancel }
}

/** Topics listed so far, each once. */
export const loadedTopics = (namespaces: LoadedNamespaces['namespaces']): string[] =>
  [...new Set(Object.values(namespaces).flatMap((one) => one.state === 'found' ? one.topics : []))]

/** Known and listed topics under their namespaces, in order. A topic with no namespace in its name stands alone. */
export function groupByNamespace(topics: readonly string[]): Array<{ namespace: string; topics: string[] }> {
  const groups = new Map<string, string[]>()
  for (const topic of [...new Set(topics)].sort()) {
    const namespace = namespaceOf(topic) ?? ''
    groups.set(namespace, [...(groups.get(namespace) ?? []), topic])
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([namespace, listed]) => ({ namespace, topics: listed }))
}

const storageKey = (connectionId: string): string => `penguin.broker.namespace.${connectionId}` /* i18n-ignore */

/** Only a convenience, in Penguin's app storage: refused or lost, the box is simply empty again. */
export function rememberedNamespace(connectionId: string): string {
  try { return getPersistedValue(storageKey(connectionId)) ?? '' } catch { return '' }
}

export function rememberNamespace(connectionId: string, namespace: string): void {
  try { setPersistedValue(storageKey(connectionId), namespace) } catch { /* not remembered: it still works */ }
}
