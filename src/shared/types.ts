export type Confidence = 'exact' | 'strong' | 'likely' | 'closest' | 'low'

export type MatchKind =
  | 'exact'
  | 'stem'
  | 'prefix'
  | 'substring'
  | 'tokens'
  | 'typo'
  | 'subsequence'

export interface SearchHit {
  path: string
  name: string
  parent: string
  ext: string
  kind: 'file' | 'directory'
  size: number
  mtime: number
  /** Clamped 0..100 value for display. Never use this for sorting. */
  score: number
  /** Unclamped value used for ordering. */
  rawScore: number
  confidence: Confidence
  matchKind: MatchKind
  highlights: Array<[number, number]>
  reason: string
  explain?: ExplainData
}

export interface ExplainToken {
  query: string
  matched: string | null
  kind: 'exact' | 'prefix' | 'substring' | 'typo' | 'none'
  score: number
  correctedTo?: string
}

export interface ExplainData {
  tokens: ExplainToken[]
  nameScore: number
  cap: number
  coverage: number
  support: { path: number; recency: number; type: number; usage: number }
  penalties: number
  rawScore: number
  displayScore: number
  sources: string[]
  ftsQuery: string | null
}

export interface SearchResponse {
  requestId: string
  query: string
  best: SearchHit | null
  results: SearchHit[]
  tookMs: number
  totalCandidates: number
  relaxed: boolean
  notice?: string
  /** Dev builds only; describes the top hit. */
  explain?: ExplainData
}

export interface IndexProgress {
  phase: 'scanning' | 'diffing' | 'reconciling' | 'watching'
  root: string
  filesSeen: number
  dirsSeen: number
  filesChanged: number
  errors: number
  elapsedMs: number
  etaMs: number | null
}

export interface IndexStatus {
  state: 'empty' | 'idle' | 'scanning' | 'reconciling' | 'error'
  files: number
  dirs: number
  roots: string[]
  lastUpdated: number | null
  progress?: {
    filesSeen: number
    dirsSeen: number
    errors: number
    etaMs: number | null
  }
  message?: string
}

export interface AppSettings {
  version: 1
  roots: Array<{ path: string; enabled: boolean; caseSensitive?: boolean }>
  excludes: string[]
  hotkey: string
  launchAtLogin: boolean
  hideOnBlur: boolean
  resultLimit: number
  respectGitignore: boolean
  smartExclusions: boolean
}

export interface OpenResult {
  ok: boolean
  blocked?: boolean
  reason?: 'executable' | 'outside-roots' | 'missing' | 'not-indexed' | 'error'
  message?: string
}

export interface RootActionResult {
  ok: boolean
  path?: string
  added?: boolean
  error?: string
}

export interface RecentEntry {
  path: string
  name: string
  parent: string
  kind: 'file' | 'directory'
  last_open_at: number
  opens: number
}

export interface CappletApi {
  search(query: string): Promise<SearchResponse>
  getIndexStatus(): Promise<IndexStatus>
  getSettings(): Promise<AppSettings>
  setSettings(settings: Partial<AppSettings>): Promise<AppSettings>
  addRoot(path?: string): Promise<RootActionResult>
  removeRoot(path: string): Promise<RootActionResult>
  startIndex(full?: boolean): Promise<{ ok: boolean }>
  getRecents(): Promise<RecentEntry[]>
  open(path: string, opts?: { inTerminal?: boolean }): Promise<OpenResult>
  reveal(path: string): Promise<OpenResult>
  copy(path: string): Promise<{ ok: boolean }>
  hide(): Promise<void>
  openSettings(): Promise<void>
  resizeLauncher(rows: number): Promise<void>
  onIndexStatus(listener: (status: IndexStatus) => void): () => void
  onIndexProgress(listener: (progress: IndexProgress) => void): () => void
  onFocusSearch(listener: () => void): () => void
}
