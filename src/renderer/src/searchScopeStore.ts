/**
 * Where each search box looks: only the conversation's working folder (`local`, the default) or everywhere (`global`).
 * Owner decision 2026-12-31: one value per box, remembered per conversation.
 *
 * It only decides what is laid out: the query still returns both sections ("this folder" and "everywhere", item 100), so the toggle
 * answers at once without a new search. The memory is this window's `localStorage`; only conversations that left the default are kept.
 */
import { create } from 'zustand'
import type { SearchTarget } from './shortcuts.js'
import { safeStorage, type PrefStorage } from './uiPrefs.js'

export type SearchScope = 'local' | 'global'
/** The boxes of one conversation that are `global`. A box that is absent is `local`. */
export type ThreadScopes = Readonly<Partial<Record<SearchTarget, 'global'>>>
export type ScopeTable = Readonly<Record<string, ThreadScopes>>

export const SEARCH_SCOPE_KEY = 'aios.search.scope'
/** How many conversations are remembered. The oldest written goes first. */
export const SEARCH_SCOPE_LIMIT = 200
const TARGETS: readonly SearchTarget[] = ['files', 'names', 'conversation']

/** Without a conversation there is no working folder to narrow to: everywhere. */
export function scopeOf(table: ScopeTable, threadId: string | null, target: SearchTarget): SearchScope {
  if (threadId === null) return 'global'
  return table[threadId]?.[target] === 'global' ? 'global' : 'local'
}

/** The table after one box of one conversation is flipped. The conversation moves to the end (the newest), and the oldest fall off. */
export function toggledScopes(table: ScopeTable, threadId: string, target: SearchTarget, limit = SEARCH_SCOPE_LIMIT): ScopeTable {
  const { [threadId]: old = {}, ...rest } = table
  const { [target]: was, ...others } = old
  const next: ThreadScopes = was === 'global' ? others : { ...others, [target]: 'global' }
  const entries = Object.entries(rest)
  if (Object.keys(next).length > 0) entries.push([threadId, next])
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - limit)))
}

/** Reads the stored table. Anything that is not the expected shape is dropped (a corrupt value must not break rendering). */
export function parseScopes(raw: string | null): ScopeTable {
  if (raw === null) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, ThreadScopes> = {}
  for (const [threadId, boxes] of Object.entries(value)) {
    if (typeof boxes !== 'object' || boxes === null) continue
    const kept: Partial<Record<SearchTarget, 'global'>> = {}
    for (const target of TARGETS) if ((boxes as Record<string, unknown>)[target] === 'global') kept[target] = 'global'
    if (Object.keys(kept).length > 0) out[threadId] = kept
  }
  return out
}

function load(storage: PrefStorage | undefined): ScopeTable {
  try {
    return parseScopes(storage?.getItem(SEARCH_SCOPE_KEY) ?? null)
  } catch {
    return {}
  }
}

interface SearchScopeState {
  table: ScopeTable
  toggle(threadId: string, target: SearchTarget): void
}

export const useSearchScope = create<SearchScopeState>((set, get) => ({
  table: load(safeStorage()),
  toggle(threadId, target): void {
    const table = toggledScopes(get().table, threadId, target)
    set({ table })
    try {
      safeStorage()?.setItem(SEARCH_SCOPE_KEY, JSON.stringify(table))
    } catch {
      /* Not saved. The choice still holds for this session. */
    }
  }
}))
