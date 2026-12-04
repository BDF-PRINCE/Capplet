import type Database from 'better-sqlite3'
import { app, BrowserWindow } from 'electron'
import { existsSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { Worker } from 'node:worker_threads'
import type {
  AppSettings,
  IndexProgress,
  IndexStatus,
  RootActionResult,
  SearchResponse
} from '../shared/types'
import { foldName } from '../shared/names'
import { openDb } from './db/connection'
import { startRootWatcher, inotifyHint, type RootWatcher } from './indexer/watcher'
import { rebuildVocabulary } from './indexer/vocab'
import { searchIndex } from './search/engine'
import { loadSettings, normalizeSettings, saveSettings } from './settings'

interface ScanJob {
  root: string
  full: boolean
  paths: Set<string>
}

interface WorkerDone {
  type: 'done'
  result: {
    phase: 'scanned' | 'error'
    root: string
    filesSeen: number
    dirsSeen: number
    inserted: number
    updated: number
    deleted: number
    errors: number
    elapsedMs: number
    error?: string
  }
}

type WorkerMessage =
  | WorkerDone
  | { type: 'cancelled' }
  | { type: 'error'; message: string }
  | {
      type: 'progress'
      progress: {
        phase: 'scanning' | 'diffing' | 'reconciling'
        filesSeen: number
        dirsSeen: number
        currentDir?: string
      }
    }

export class CappletService {
  readonly db: Database.Database
  private readonly userData: string
  private readonly dbPath: string
  private readonly getWindow: () => BrowserWindow | null
  private readonly onSettingsChanged: (settings: AppSettings) => void

  private settings: AppSettings
  private queue: ScanJob[] = []
  private current: ScanJob | null = null
  private worker: Worker | null = null
  private cancelState: Int32Array | null = null
  private currentStartedAt = 0
  private jobFinished = true
  private lastProgressPayload: IndexProgress | null = null
  private lastProgressSent = 0
  private lastStatusSent = 0
  private lastError: string | null = null
  private watcherWarning: string | null = null

  private files = 0
  private dirs = 0
  private lastUpdated: number | null = null

  private watchers = new Map<string, RootWatcher>()
  private watcherStarts = new Map<string, Promise<void>>()
  private snapshotTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(input: {
    userData: string
    dbPath: string
    getWindow: () => BrowserWindow | null
    onSettingsChanged?: (settings: AppSettings) => void
  }) {
    this.userData = input.userData
    this.dbPath = input.dbPath
    this.getWindow = input.getWindow
    this.onSettingsChanged = input.onSettingsChanged ?? (() => undefined)
    this.db = openDb(this.dbPath)
    this.settings = loadSettings(this.userData)
    this.refreshCounts()
  }

  async initialize(): Promise<void> {
    this.applyLoginItem()
    this.adoptEnvRoot()
    this.ensureDefaultHomeRoot()
    this.removeOrphanRoots()
    this.refreshCounts()

    this.snapshotTimer = setInterval(() => {
      for (const watcher of this.watchers.values()) void watcher.refreshSnapshot()
    }, 60_000)
    this.snapshotTimer.unref()

    await this.startExistingWatchers()

    if (process.env.CAPPLET_SKIP_STARTUP_SCAN !== '1') {
      for (const root of this.enabledRoots()) {
        this.requestScan(root, { full: true })
      }
    }

    this.broadcastStatus()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.snapshotTimer) clearInterval(this.snapshotTimer)
    if (this.cancelState) Atomics.store(this.cancelState, 0, 1)
    this.queue = []
    for (const watcher of this.watchers.values()) void watcher.stop()
    this.watchers.clear()
    this.worker?.terminate()
    this.worker = null
    try {
      this.db.close()
    } catch {
      // Closing a busy reader can fail during shutdown; the WAL is durable.
    }
  }

  getSettings(): AppSettings {
    return structuredClone(this.settings)
  }

  getStatus(): IndexStatus {
    const roots = this.enabledRoots()
    const scanning = this.current !== null
    const hint = inotifyHint()
    const state: IndexStatus['state'] = scanning
      ? this.current?.paths.size
        ? 'reconciling'
        : 'scanning'
      : roots.length === 0
        ? 'empty'
        : this.lastError
          ? 'error'
          : 'idle'

    let message: string
    if (state === 'empty') {
      message = 'Add a folder to start building the local index.'
    } else if (scanning) {
      message = this.current?.paths.size
        ? `Updating ${basename(this.current.root)}…`
        : `Scanning ${basename(this.current?.root ?? 'folder')}…`
    } else if (state === 'error') {
      message = this.lastError ?? 'Last scan failed.'
    } else {
      message = `${this.files.toLocaleString()} files · ${this.dirs.toLocaleString()} folders`
      if (this.watcherWarning) message += ` · ${this.watcherWarning}`
      else if (hint) message += ` · ${hint}`
    }

    return {
      state,
      files: this.files,
      dirs: this.dirs,
      roots,
      lastUpdated: this.lastUpdated,
      progress: this.lastProgressPayload
        ? {
            filesSeen: this.lastProgressPayload.filesSeen,
            dirsSeen: this.lastProgressPayload.dirsSeen,
            errors: this.lastProgressPayload.errors,
            etaMs: this.lastProgressPayload.etaMs
          }
        : undefined,
      message
    }
  }

  search(rawQuery: string): SearchResponse {
    if (this.enabledRoots().length === 0) {
      return {
        requestId: `empty-${Date.now()}`,
        query: rawQuery,
        best: null,
        results: [],
        tookMs: 0,
        totalCandidates: 0,
        relaxed: false,
        notice: 'Add a folder first. Capplet only searches folders you choose.'
      }
    }

    try {
      return searchIndex(this.db, rawQuery, {
        limit: this.settings.resultLimit
      })
    } catch (error) {
      console.error('Search failed', error)
      return {
        requestId: `error-${Date.now()}`,
        query: rawQuery,
        best: null,
        results: [],
        tookMs: 0,
        totalCandidates: 0,
        relaxed: false,
        notice: 'Search failed. The local index may still be finishing a scan.'
      }
    }
  }

  async addRoot(inputPath?: string): Promise<RootActionResult> {
    if (!inputPath) return { ok: false, error: 'No folder was selected.' }

    let realPath: string
    try {
      realPath = realpathSync(inputPath)
      if (!statSync(realPath).isDirectory()) {
        return { ok: false, error: 'Choose a folder, not a file.' }
      }
    } catch {
      return { ok: false, error: 'That folder cannot be opened.' }
    }

    if (this.settings.roots.some((root) => foldName(root.path) === foldName(realPath))) {
      return { ok: true, added: false, path: realPath }
    }

    const overlap = this.settings.roots.find((root) =>
      pathsOverlap(root.path, realPath)
    )
    if (overlap) {
      return {
        ok: false,
        error: `This overlaps “${overlap.path}”, which is already indexed. Remove that folder first.`
      }
    }

    this.settings = normalizeSettings({
      ...this.settings,
      roots: [...this.settings.roots, { path: realPath, enabled: true }]
    })
    saveSettings(this.userData, this.settings)
    this.onSettingsChanged(this.getSettings())
    this.requestScan(realPath, { full: true })
    this.broadcastStatus()
    return { ok: true, added: true, path: realPath }
  }

  async removeRoot(inputPath: string): Promise<RootActionResult> {
    const wanted = foldName(inputPath)
    const root = this.settings.roots.find(
      (candidate) => foldName(candidate.path) === wanted
    )
    if (!root) return { ok: false, error: 'That folder is not indexed.' }

    let realPath = root.path
    try {
      realPath = realpathSync(root.path)
    } catch {
      // The folder may have been moved or unmounted.
    }

    if (this.current && foldName(this.current.root) === foldName(realPath)) {
      return {
        ok: false,
        error: 'Stop the current scan before removing this folder.'
      }
    }

    this.settings = normalizeSettings({
      ...this.settings,
      roots: this.settings.roots.filter(
        (candidate) => foldName(candidate.path) !== wanted
      )
    })
    saveSettings(this.userData, this.settings)
    this.onSettingsChanged(this.getSettings())

    await this.stopWatcher(realPath)
    this.deleteRootRows(realPath)
    this.refreshCounts()
    this.broadcastStatus()
    return { ok: true, added: false, path: realPath }
  }

  updateSettings(input: Partial<AppSettings>): AppSettings {
    const previous = this.settings
    // Roots are managed through addRoot/removeRoot so a settings save cannot
    // race a running scan or delete indexed data by accident.
    this.settings = normalizeSettings({
      ...this.settings,
      ...input,
      roots: this.settings.roots
    })
    saveSettings(this.userData, this.settings)
    this.applyLoginItem()

    const exclusionsChanged =
      previous.excludes.join('\n') !== this.settings.excludes.join('\n') ||
      previous.respectGitignore !== this.settings.respectGitignore ||
      previous.smartExclusions !== this.settings.smartExclusions

    if (exclusionsChanged) {
      // @parcel/watcher's ignore list is fixed at subscription time. Re-arm
      // watchers after the reconcile scan has applied the new rules.
      for (const root of this.enabledRoots()) void this.stopWatcher(root)
      for (const root of this.enabledRoots()) this.requestScan(root, { full: true })
    }

    this.onSettingsChanged(this.getSettings())
    this.broadcastStatus()
    return this.getSettings()
  }

  startIndex(full = true): void {
    for (const root of this.enabledRoots()) {
      this.requestScan(root, { full })
    }
    this.broadcastStatus()
  }

  async reconcileAll(reason: string): Promise<void> {
    if (this.closed) return
    this.lastError = null
    for (const root of this.enabledRoots()) {
      this.requestScan(root, { full: true, reason })
    }
  }

  private requestScan(
    root: string,
    options: { full?: boolean; paths?: string[]; reason?: string }
  ): void {
    if (this.closed) return
    const full = options.full ?? false
    const paths = new Set((options.paths ?? []).filter(Boolean))

    if (!full && paths.size === 0) return

    if (full) {
      for (const job of this.queue) {
        if (foldName(job.root) === foldName(root) && job.full) return
      }
      this.queue = this.queue.filter(
        (job) => foldName(job.root) !== foldName(root)
      )
      this.queue.push({ root, full: true, paths: new Set() })
    } else {
      const existing = this.queue.find(
        (job) => foldName(job.root) === foldName(root)
      )
      if (existing) {
        if (existing.full) return
        for (const path of paths) existing.paths.add(path)
      } else {
        this.queue.push({ root, full: false, paths })
      }
    }

    this.startNext()
  }

  private startNext(): void {
    if (this.closed || this.current || this.queue.length === 0) return
    const job = this.queue.shift()
    if (!job) return

    this.current = job
    this.currentStartedAt = Date.now()
    this.lastProgressSent = 0
    this.lastProgressPayload = null
    this.lastError = null
    this.jobFinished = false

    const cancelBuffer = new SharedArrayBuffer(4)
    this.cancelState = new Int32Array(cancelBuffer)
    Atomics.store(this.cancelState, 0, 0)

    const rootSetting = this.settings.roots.find(
      (root) => foldName(root.path) === foldName(job.root)
    )
    const caseSensitive =
      rootSetting?.caseSensitive ?? (process.platform === 'linux')

    try {
      this.worker = new Worker(join(__dirname, 'index-worker.js'), {
        workerData: {
          dbPath: this.dbPath,
          root: job.root,
          options: {
            full: job.full,
            paths: [...job.paths],
            caseSensitive,
            excludes: this.settings.excludes,
            respectGitignore: this.settings.respectGitignore,
            smartExclusions: this.settings.smartExclusions
          },
          cancelBuffer
        }
      })
    } catch (error) {
      this.failJob(error instanceof Error ? error.message : String(error))
      return
    }

    this.worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'progress') {
        this.handleProgress(job, message)
      } else if (message.type === 'done') {
        this.jobFinished = true
        void this.finishJob(message.result)
      } else if (message.type === 'cancelled') {
        this.jobFinished = true
        this.handleCancelled()
      } else if (message.type === 'error') {
        this.jobFinished = true
        this.failJob(message.message)
      }
    })

    this.worker.on('error', (error) => {
      if (this.jobFinished) return
      this.jobFinished = true
      this.failJob(error.message)
    })

    this.worker.on('exit', (code) => {
      if (this.jobFinished) return
      this.jobFinished = true
      this.failJob(`Index worker exited unexpectedly (${code}).`)
    })

    this.broadcastStatus()
  }

  private handleProgress(job: ScanJob, message: Extract<WorkerMessage, { type: 'progress' }>): void {
    const progress: IndexProgress = {
      phase:
        message.progress.phase === 'reconciling'
          ? 'reconciling'
          : message.progress.phase === 'diffing'
            ? 'diffing'
            : 'scanning',
      root: job.root,
      filesSeen: message.progress.filesSeen,
      dirsSeen: message.progress.dirsSeen,
      filesChanged: 0,
      errors: 0,
      elapsedMs: Date.now() - this.currentStartedAt,
      etaMs: null
    }
    this.lastProgressPayload = progress

    const now = Date.now()
    if (now - this.lastProgressSent > 80) {
      this.lastProgressSent = now
      this.emit('index:progress', progress)
    }
    if (now - this.lastStatusSent > 350) {
      this.broadcastStatus()
    }
  }

  private async finishJob(result: WorkerDone['result']): Promise<void> {
    this.clearWorker()

    if (result.phase === 'error') {
      this.lastError = result.error
        ? `Could not scan ${basename(result.root)}: ${result.error}`
        : `Could not scan ${basename(result.root)}.`
    } else if (result.errors > 0) {
      this.lastError = null
      this.watcherWarning = `${result.errors} unreadable item${result.errors === 1 ? '' : 's'}`
    } else {
      this.lastError = null
      this.watcherWarning = null
    }

    this.refreshCounts()
    if (result.phase === 'scanned') {
      await this.ensureWatcher(result.root)
      const watcher = this.watchers.get(foldName(result.root))
      if (watcher) await watcher.refreshSnapshot()
    }
    this.broadcastStatus()
    this.startNext()
  }

  private handleCancelled(): void {
    this.clearWorker()
    this.lastError = null
    this.watcherWarning = null
    this.refreshCounts()
    this.broadcastStatus()
    this.startNext()
  }

  private failJob(message: string): void {
    const root = this.current?.root
    this.lastError = root
      ? `Scan of ${basename(root)} failed: ${message}`
      : `Scan failed: ${message}`
    this.clearWorker()
    this.refreshCounts()
    this.broadcastStatus()
    this.startNext()
  }

  private clearWorker(): void {
    this.current = null
    this.cancelState = null
    this.lastProgressPayload = null
    this.worker = null
  }

  private async startExistingWatchers(): Promise<void> {
    const rows = this.db
      .prepare<[], { path: string }>('SELECT path FROM roots WHERE enabled = 1')
      .all()
    await Promise.all(rows.map((row) => this.ensureWatcher(row.path)))
  }

  private async ensureWatcher(root: string): Promise<void> {
    if (this.closed) return
    const key = foldName(root)
    if (this.watchers.has(key) || this.watcherStarts.has(key)) {
      await this.watcherStarts.get(key)
      return
    }

    const start = (async () => {
      let realRoot = root
      try {
        realRoot = realpathSync(root)
      } catch {
        return
      }
      const row = this.db
        .prepare<[string], { id: number }>('SELECT id FROM roots WHERE path = ? LIMIT 1')
        .get(realRoot)
      if (!row) return

      try {
        const watcher = await startRootWatcher(
          realRoot,
          row.id,
          this.userData,
          {
            excludes: this.settings.excludes,
            respectGitignore: this.settings.respectGitignore
          },
          {
            onPaths: (paths) => this.requestScan(realRoot, { paths }),
            onFullReconcile: (reason) =>
              this.requestScan(realRoot, { full: true, reason }),
            onError: (message) => {
              this.watcherWarning = `Live updates paused: ${message}`
              this.broadcastStatus()
            }
          }
        )
        if (this.closed) {
          await watcher.stop()
          return
        }
        this.watchers.set(key, watcher)
        await watcher.refreshSnapshot()
      } catch (error) {
        this.watcherWarning =
          error instanceof Error ? `Live updates paused: ${error.message}` : null
      }
    })()

    this.watcherStarts.set(key, start)
    try {
      await start
    } finally {
      this.watcherStarts.delete(key)
    }
  }

  private async stopWatcher(root: string): Promise<void> {
    const key = foldName(root)
    const watcher = this.watchers.get(key)
    this.watchers.delete(key)
    if (watcher) await watcher.stop()

    try {
      const row = this.db
        .prepare<[string], { id: number }>('SELECT id FROM roots WHERE path = ? LIMIT 1')
        .get(root)
      if (row) {
        const snapshot = join(this.userData, 'snapshots', `${row.id}.txt`)
        if (existsSync(snapshot)) unlinkSync(snapshot)
      }
    } catch {
      // Snapshot cleanup is not critical.
    }
  }

  private deleteRootRows(root: string): void {
    const row = this.db
      .prepare<[string], { id: number; path: string }>(
        'SELECT id, path FROM roots WHERE path = ? LIMIT 1'
      )
      .get(root)
    if (!row) return
    this.db.prepare('DELETE FROM roots WHERE id = ?').run(row.id)
    this.db.prepare('DELETE FROM scan_errors WHERE root_id = ?').run(row.id)
    rebuildVocabulary(this.db)
  }

  private adoptEnvRoot(): void {
    const envRoot = process.env.CAPPLET_ROOT
    if (!envRoot || this.settings.roots.length > 0) return
    try {
      const realRoot = realpathSync(envRoot)
      if (!statSync(realRoot).isDirectory()) return
      this.settings = normalizeSettings({
        ...this.settings,
        roots: [{ path: realRoot, enabled: true }]
      })
      saveSettings(this.userData, this.settings)
    } catch {
      // Ignore a bad dev root; the UI still offers Add folder.
    }
  }

  /**
   * Version 0.1 indexed a few common folders by default. Search felt
   * unreliable because a folder such as ~/Documents was missing. Move that
   * one-time default to the whole home folder, while leaving deliberately
   * chosen custom roots alone.
   */
  private ensureDefaultHomeRoot(): void {
    const marker = 'default_home_root_v1'
    const applied = this.db
      .prepare<[string], { meta_value: string }>(
        'SELECT meta_value FROM meta WHERE meta_key = ? LIMIT 1'
      )
      .get(marker)
    if (applied) return

    let home: string
    try {
      home = realpathSync(homedir())
      if (!statSync(home).isDirectory()) return
    } catch {
      return
    }

    const commonNames = new Set([
      'Desktop',
      'Documents',
      'Downloads',
      'Pictures',
      'Music',
      'Videos'
    ])
    const active = this.settings.roots
    const replaceable =
      active.length === 0 ||
      active.every(
        (root) =>
          foldName(root.path) === foldName(home) ||
          (isInside(home, root.path) && commonNames.has(basename(root.path)))
      )

    if (replaceable && !active.some((root) => foldName(root.path) === foldName(home))) {
      this.settings = normalizeSettings({
        ...this.settings,
        roots: [{ path: home, enabled: true }]
      })
      saveSettings(this.userData, this.settings)
      this.onSettingsChanged(this.getSettings())
    }

    this.db
      .prepare(
        `INSERT INTO meta(meta_key, meta_value) VALUES (?, ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value`
      )
      .run(marker, JSON.stringify({ path: home, appliedAt: Date.now() }))
  }

  private removeOrphanRoots(): void {
    const configured = new Set(
      this.settings.roots
        .filter((root) => root.enabled)
        .map((root) => foldName(root.path))
    )
    const rows = this.db.prepare<[], { id: number; path: string }>('SELECT id, path FROM roots').all()
    let changed = false
    for (const row of rows) {
      if (configured.has(foldName(row.path))) continue
      this.db.prepare('DELETE FROM roots WHERE id = ?').run(row.id)
      changed = true
    }
    if (changed) rebuildVocabulary(this.db)
  }

  private refreshCounts(): void {
    try {
      const fileRow = this.db
        .prepare<[], { count: number }>('SELECT count(*) AS count FROM files')
        .get()
      const dirRow = this.db
        .prepare<[], { count: number }>('SELECT count(*) AS count FROM dirs')
        .get()
      const timestamp = this.db
        .prepare<[], { at: number | null }>('SELECT max(last_scan_at) AS at FROM roots')
        .get()
      this.files = fileRow?.count ?? 0
      this.dirs = dirRow?.count ?? 0
      this.lastUpdated = timestamp?.at ?? null
    } catch {
      this.files = 0
      this.dirs = 0
      this.lastUpdated = null
    }
  }

  private enabledRoots(): string[] {
    return this.settings.roots.filter((root) => root.enabled).map((root) => root.path)
  }

  private applyLoginItem(): void {
    try {
      app.setLoginItemSettings({ openAtLogin: this.settings.launchAtLogin })
    } catch {
      // Unsupported platforms simply ignore this preference.
    }
  }

  private emit(channel: string, payload: unknown): void {
    const window = this.getWindow()
    if (!window || window.isDestroyed()) return
    window.webContents.send(channel, payload)
  }

  private broadcastStatus(): void {
    this.lastStatusSent = Date.now()
    this.emit('index:status', this.getStatus())
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}

function pathsOverlap(left: string, right: string): boolean {
  return isInside(left, right) || isInside(right, left)
}
