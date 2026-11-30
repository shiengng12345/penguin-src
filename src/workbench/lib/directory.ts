// A paged list's shape, as the kit's tables and pagers read it.

export interface DirectoryPage<T> {
  items: T[]
  next_cursor: string | null
  has_more: boolean
  /** Keyset lists: first page only. Offset lists: every page. */
  total: number | null
  offset: number | null
}

export type DirectoryResult<T> =
  | { state: 'success'; data: DirectoryPage<T> }
  | { state: 'error'; status: number; code: string; message: string }

export type DirectoryQuery = Record<string, string | number | boolean | null | undefined>

export const PAGE_SIZES = [20, 50, 100] as const
