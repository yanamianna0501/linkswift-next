import type { ExpectedHash, Source } from '@linkswift/protocol'

export type RequiredHeader = 'referer' | 'cookie' | 'userAgent'

export interface TempSaved {
  driveId: string
  fileId: string
  name: string
  folderName: 'LinkSwift转存'
}

export interface ResolveOptions {
  refresh?: boolean
  saveShareToDrive?: boolean
}

export interface Selection {
  id: string
  name: string
  size: string | null
  sha256?: string | null
  expectedHash?: ExpectedHash
  folder?: boolean
  relativePath?: string
  tempSaved?: TempSaved
  meta?: Record<string, unknown>
}

export type AdapterCode =
  | 'AUTH_REQUIRED'
  | 'FOLDER'
  | 'INVALID_SELECTION'
  | 'NOT_FOUND'
  | 'PROVIDER_ERROR'
  | 'QUOTA'
  | 'SHARE_SAVE_REQUIRED'
  | 'UNSUPPORTED_REFRESH'
  | 'UNSUPPORTED_SHARE'

export interface Resolution {
  file: Selection
  source: Source | null
  expiresAt?: number
  error?: AdapterCode
  retryAfterMs?: number
  requiredHeaders?: RequiredHeader[]
  mirror?: string[]
  mirrors?: string[]
  exportHeaders?: Record<string, string>
}

export interface AdapterContext extends ResolveOptions {
  page: URL
  mode?: 'home' | 'share'
  request(url: URL, init?: RequestInit): Promise<Response>
  storage?: Record<string, string>
  cookies?(url: URL): Promise<Source['cookies']>
  share?: Record<string, unknown>
  now?(): number
}

export interface Folder {
  id: string
  path: string
  depth: number
  start?: number
  markers?: string[]
}

export interface ExpansionCursor {
  remaining: Selection[]
  pending: Folder[]
  seen: string[]
  found: boolean
  retryAt?: number
  pages: number
  entries: number
}

export type Expansion = { items: (Selection | Resolution)[]; cursor?: ExpansionCursor }

export interface Adapter {
  capabilities: { share: boolean; refresh: boolean }
  expandPage?(files: Selection[], ctx: AdapterContext, cursor?: ExpansionCursor): Promise<Expansion>
  expand?(files: Selection[], ctx: AdapterContext): Promise<(Selection | Resolution)[]>
  resolve(files: Selection[], ctx: AdapterContext): Promise<Resolution[]>
  cleanupTempFiles?(files: TempSaved[], ctx: AdapterContext): Promise<void>
}
