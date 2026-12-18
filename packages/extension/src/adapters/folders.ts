import { AdapterError, failure, pathSegment } from './common'
import type { Expansion, ExpansionCursor, Folder, Selection } from './types'

const maxInlineWait = 10_000

interface Listing {
  prepare(file: Selection): Selection
  root(file: Selection): string
  page(root: Selection, folder: Folder, state: ExpansionCursor, seen: Set<string>):
    Promise<{ files: Selection[]; more: boolean }>
}

// Only the traversal state survives a page boundary. The caller supplies fresh
// provider credentials and a freshly bound listing for every continuation.
export async function expandFolders(files: Selection[], listing: Listing, cursor?: ExpansionCursor,
  pageLimit: number | 'all' = 4): Promise<Expansion> {
  const state: ExpansionCursor = cursor ? structuredClone(cursor) : {
    remaining: [...files], pending: [], seen: [], found: false, pages: 0, entries: 0,
  }
  const until = pageLimit === 'all' ? Infinity : state.pages + pageLimit
  const items: Expansion['items'] = []
  while (state.remaining.length) {
    const file = state.remaining[0]
    const start = items.length
    try {
      const root = listing.prepare(file)
      if (!root.folder) items.push(root)
      else {
        if (!state.pending.length) {
          const id = listing.root(root)
          state.pending.push({ id, path: pathSegment(root.name), depth: 1 })
          state.seen.push(id)
        }
        const seen = new Set(state.seen)
        let retries = 0
        while (state.pending.length) {
          if (state.pages >= 256) throw new AdapterError('QUOTA')
          const wait = (state.retryAt ?? 0) - Date.now()
          if (state.pages >= until || wait > maxInlineWait) {
            state.seen = [...seen]
            return { items, cursor: state }
          }
          if (wait > 0) await new Promise(done => setTimeout(done, wait))
          delete state.retryAt
          try {
            // Both adapters fetch before committing markers, children or entry counts.
            const { files, more } = await listing.page(root, state.pending[0], state, seen)
            state.pages++
            retries = 0
            if (files.length) state.found = true
            items.push(...files)
            if (!more) state.pending.shift()
          } catch (error) {
            if (!(error instanceof AdapterError) || !error.retryable) throw error
            const delay = Math.max(error.retryAfterMs ?? 0, 1000 * 2 ** retries)
            if (++retries <= 2 && delay <= maxInlineWait) {
              await new Promise(done => setTimeout(done, delay))
              continue
            }
            // Eager callers have no continuation. A repeated stall on an already
            // checkpointed page leaves the last commit available for manual retry.
            if (pageLimit === 'all' || (cursor?.retryAt && state.pages === cursor.pages)) throw error
            state.retryAt = Date.now() + delay
            state.seen = [...seen]
            return { items, cursor: state }
          }
        }
        if (!state.found) items.push(failure(root, 'NOT_FOUND'))
      }
    } catch (error) {
      // Do not advance an already staged cursor past a transient network failure.
      if (cursor && (!(error instanceof AdapterError) || error.retryable)) throw error
      items.splice(start, items.length - start, failure(file, error))
    }
    state.remaining.shift()
    state.pending = []
    state.found = false
    state.seen = []
  }
  return { items }
}
