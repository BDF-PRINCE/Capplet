import * as watcher from '@parcel/watcher'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface WatcherCallbacks {
  onPaths(paths: string[]): void
  onFullReconcile(reason: string): void
  onError(message: string): void
}

export interface RootWatcher {
  stop(): Promise<void>
  refreshSnapshot(): Promise<void>
}

const IGNORE_PATTERNS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/.cache/**',
  '**/.capplet-dev/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/venv/**',
  '**/.tox/**',
  '**/.gradle/**',
  '**/.m2/**',
  '**/Pods/**',
  '**/.DS_Store',
  '**/Thumbs.db'
]

const DEBOUNCE_MS = 120
const OVERFLOW_PATHS = 250

export async function startRootWatcher(
  root: string,
  rootId: number,
  userData: string,
  options: { excludes: string[]; respectGitignore: boolean },
  callbacks: WatcherCallbacks
): Promise<RootWatcher> {
  const snapshotDir = join(userData, 'snapshots')
  mkdirSync(snapshotDir, { recursive: true, mode: 0o700 })
  const snapshotFile = join(snapshotDir, `${rootId}.txt`)
  const ignore = [...IGNORE_PATTERNS, ...userIgnorePatterns(options.excludes)]

  const pending = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let closed = false
  let overflow = false

  const flush = (): void => {
    timer = null
    if (closed) return
    if (overflow) {
      overflow = false
      pending.clear()
      callbacks.onFullReconcile('too many filesystem events')
      return
    }
    if (pending.size === 0) return
    const paths = [...pending]
    pending.clear()
    callbacks.onPaths(paths)
  }

  const onEvents = (error: Error | null, events: watcher.Event[]): void => {
    if (closed) return
    if (error) {
      callbacks.onError(error.message)
      return
    }

    for (const event of events) {
      pending.add(event.path)
      if (pending.size > OVERFLOW_PATHS) {
        overflow = true
        break
      }
    }

    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, DEBOUNCE_MS)
  }

  let subscription: watcher.AsyncSubscription
  try {
    subscription = await watcher.subscribe(root, onEvents, {
      ignore,
      backend: process.platform === 'linux' ? 'inotify' : undefined
    })
  } catch (error) {
    callbacks.onError(error instanceof Error ? error.message : String(error))
    throw error
  }

  // On protocols with event history, replay anything that happened while the
  // app was closed. Linux/inotify usually returns an empty list.
  if (existsSync(snapshotFile)) {
    try {
      const missed = await watcher.getEventsSince(root, snapshotFile, { ignore })
      if (missed.length > 0) callbacks.onPaths(missed.map((event) => event.path))
    } catch {
      callbacks.onFullReconcile('watcher snapshot could not be replayed')
    }
  }

  return {
    async stop() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      await subscription.unsubscribe().catch(() => undefined)
    },
    async refreshSnapshot() {
      if (closed) return
      try {
        await watcher.writeSnapshot(root, snapshotFile, { ignore })
      } catch {
        // Snapshot support is best-effort; live watching still works.
      }
    }
  }
}

function userIgnorePatterns(excludes: string[]): string[] {
  return excludes.flatMap((pattern) => {
    const trimmed = pattern.trim()
    if (!trimmed || trimmed.startsWith('!')) return []
    if (trimmed.includes('/')) return [trimmed, `${trimmed.replace(/\/$/, '')}/**`]
    return [`**/${trimmed}`, `**/${trimmed}/**`]
  })
}

export function inotifyHint(): string | null {
  if (process.platform !== 'linux') return null
  try {
    const raw = readFileSync('/proc/sys/fs/inotify/max_user_watches', 'utf8')
    const max = Number.parseInt(raw.trim(), 10)
    if (Number.isFinite(max) && max < 16_384) {
      return `inotify allows only ${max.toLocaleString()} watches. Consider raising fs.inotify.max_user_watches.`
    }
  } catch {
    // The proc file is absent in some containers.
  }
  return null
}
