import { AdapterError, failure, pathSegment } from './common'
import type { Expansion, ExpansionCursor, Folder, Selection } from './types'

interface Listing {
  prepare(file: Selection): Selection
  root(file: Selection): string
  page(root: Selection, folder: Folder, state: ExpansionCursor, seen: Set<string>):
    Promise<{ files: Selection[]; more: boolean }>
}

// Only the traversal state survives a page boundary. The caller supplies fresh
// provider credentials and a freshly bound listing for every continuation.
export async function expandFolders(files: Selection[], listing: Listing, cursor?: ExpansionCursor,
  pageLimit = 4): Promise<Expansion> {
  const state: ExpansionCursor = cursor ?? {
    remaining: [...files], pending: [], seen: [], found: false, pages: 0, entries: 0,
  }
  const until = state.pages + pageLimit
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
        while (state.pending.length) {
          if (state.pages >= 256) throw new AdapterError('QUOTA')
          if (state.pages >= until) {
            state.seen = [...seen]
            return { items, cursor: state }
          }
          state.pages++
          const { files, more } = await listing.page(root, state.pending[0], state, seen)
          if (files.length) state.found = true
          items.push(...files)
          if (!more) state.pending.shift()
        }
        if (!state.found) items.push(failure(root, 'NOT_FOUND'))
      }
    } catch (error) {
      // Do not advance an already staged cursor past a transient network failure.
      if (cursor && !(error instanceof AdapterError)) throw error
      items.splice(start, items.length - start, failure(file, error))
    }
    state.remaining.shift()
    state.pending = []
    state.found = false
    state.seen = []
  }
  return { items }
}
