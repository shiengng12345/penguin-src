// The chats an app bot is in, page by page (Lark's `page_token`): shared by 概要 (the grid) and 发消息 (the picker).
import { useCallback, useEffect, useRef, useState } from 'react'

import { botChats, type Chat } from './botsApi'

export interface Chats {
  items: Chat[]
  hasMore: boolean
  loading: boolean
  error: unknown
  /** When the first page was read from Lark (ms), if Rust said. */
  readAt: number | null
  more(): void
  refresh(): void
  /** The page whose read failed, read again (a network problem reading by itself): the chats shown stay. */
  again(): void
}

export function useChats(id: string | null): Chats {
  const [state, setState] = useState<{ items: Chat[]; token: string | null; hasMore: boolean; loading: boolean; error: unknown; readAt: number | null }>({ items: [], token: null, hasMore: false, loading: false, error: null, readAt: null })
  // A page that lands after another bot was picked is dropped.
  const shown = useRef(id)
  shown.current = id
  // The page whose read failed last (null: the first).
  const failed = useRef<string | null>(null)
  const load = useCallback((token: string | null, fresh = false) => {
    if (id === null) return
    setState((now) => ({ ...now, loading: true, error: null, ...(token === null ? { items: [] } : {}) }))
    botChats(id, token ?? undefined, fresh)
      .then((page) => shown.current === id && setState((now) => ({ items: [...(token === null ? [] : now.items), ...page.items], token: page.pageToken, hasMore: page.hasMore, loading: false, error: null, readAt: token === null ? page.readAt ?? null : now.readAt })))
      .catch((error: unknown) => { if (shown.current === id) { failed.current = token; setState((now) => ({ ...now, loading: false, error })) } })
  }, [id])
  useEffect(() => { setState({ items: [], token: null, hasMore: false, loading: false, error: null, readAt: null }); load(null) }, [load])
  return { items: state.items, hasMore: state.hasMore && state.token !== null, loading: state.loading, error: state.error, readAt: state.readAt, more: () => load(state.token), refresh: () => load(null, true), again: () => load(failed.current) }
}
