import type Database from 'better-sqlite3'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileNameParts, foldName, nameKey } from '../../shared/names'
import { createExclusionMatcher } from './exclusions'
import { createVocabWriter, type VocabWriter } from './vocab'

export interface ScanProgress {
  phase: 'scanning' | 'diffing' | 'reconciling'
  filesSeen: number
  dirsSeen: number
  currentDir?: string
}

export interface ScanOptions {
  caseSensitive?: boolean
  detectMoves?: boolean
  onProgress?: (progress: ScanProgress) => void
  /** Abort between directories. The index remains transactionally valid. */
  shouldCancel?: () => boolean
  /** User globs and optional smart exclusions, relative to the root. */
  excludes?: string[]
  respectGitignore?: boolean
  smartExclusions?: boolean
  /**
   * Reconcile only the parent directories of these paths. Used by the file
   * watcher for sub-second updates. Missing/new parent chains fall back to a
   * full scan.
   */
  paths?: string[]
}

export class ScanCancelledError extends Error {
  constructor() {
    super('scan cancelled')
    this.name = 'ScanCancelledError'
  }
}

export interface ScanResult {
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

interface Entry {
  name: string
  nameFold: string
  nameKey: string
  size: number
  mtime: number
  dev: number
  ino: number
  nlink: number
  leaf: boolean
}

interface DbFile {
  id: number
  dir_id: number
  name: string
  name_fold: string
  name_key: string
  size: number
  mtime: number
  dev: number
  ino: number
}

interface DbDir {
  id: number
  name: string
  name_fold: string
  name_key: string
  depth: number
  dev: number
  ino: number
}

interface ChildDir {
  id: number
  path: string
  depth: number
  leaf: boolean
  isNew: boolean
}

interface PendingDelete {
  kind: 'file' | 'dir'
  id: number
}

interface DirectoryListing {
  ok: boolean
  files: Entry[]
  dirs: Entry[]
  uncertainKeys: Set<string>
}

/**
 * Directories that are index noise on every platform. This is deliberately a
 * small, conservative list: anything conditional (build output) or user
 * configured lives in `exclusions.ts` and settings instead.
 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.cache',
  '.capplet-dev',
  '.trash',
  '.spotlight-v100',
  '.fseventsd',
  '$recycle.bin',
  'system volume information',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.gradle',
  '.m2',
  'pods'
])

/**
 * Packages are indexed as folders but not descended into. Their contents are
 * opaque app resources, not useful filename matches.
 */
const LEAF_DIRS = new Set([
  '.app',
  '.framework',
  '.bundle',
  '.xcodeproj',
  '.xcworkspace',
  '.photoslibrary',
  '.rtfd'
])

export function scanRoot(
  db: Database.Database,
  rootInput: string,
  options: ScanOptions = {}
): ScanResult {
  const started = performance.now()
  const resolvedRoot = resolve(rootInput)
  const caseSensitive = options.caseSensitive ?? process.platform === 'linux'
  const detectMoves = options.detectMoves ?? true

  let rootPath: string
  let rootStat: ReturnType<typeof statSync>
  try {
    rootPath = realpathSync(resolvedRoot)
    rootStat = statSync(rootPath)
    if (!rootStat.isDirectory()) throw new Error('not a directory')
  } catch (error) {
    return {
      phase: 'error',
      root: resolvedRoot,
      filesSeen: 0,
      dirsSeen: 0,
      inserted: 0,
      updated: 0,
      deleted: 0,
      errors: 1,
      elapsedMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error)
    }
  }

  const result: ScanResult = {
    phase: 'scanned',
    root: rootPath,
    filesSeen: 0,
    dirsSeen: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    errors: 0,
    elapsedMs: 0
  }

  const pathKey = nameKey(rootPath, caseSensitive)
  const rootName = rootPath === '/' ? '/' : basename(rootPath)
  const rootNameFold = foldName(rootName)
  const rootNameKey = nameKey(rootName, caseSensitive)

  let root = db
    .prepare<[string], { id: number; path: string; case_sensitive: number; enabled: number }>(
      'SELECT id, path, case_sensitive, enabled FROM roots WHERE path_key = ?'
    )
    .get(pathKey)

  if (!root) {
    const byPath = db
      .prepare<[string], { id: number }>('SELECT id FROM roots WHERE path = ? LIMIT 1')
      .get(rootPath)

    if (byPath) {
      db.prepare(
        'UPDATE roots SET path_key = ?, case_sensitive = ?, enabled = 1 WHERE id = ?'
      ).run(pathKey, caseSensitive ? 1 : 0, byPath.id)
      root = { id: byPath.id, path: rootPath, case_sensitive: caseSensitive ? 1 : 0, enabled: 1 }
    } else {
      const inserted = db
        .prepare(
          'INSERT INTO roots(path, path_key, case_sensitive, enabled) VALUES (?, ?, ?, 1)'
        )
        .run(rootPath, pathKey, caseSensitive ? 1 : 0)
      root = {
        id: Number(inserted.lastInsertRowid),
        path: rootPath,
        case_sensitive: caseSensitive ? 1 : 0,
        enabled: 1
      }
    }
  } else if (
    root.path !== rootPath ||
    root.case_sensitive !== (caseSensitive ? 1 : 0) ||
    root.enabled !== 1
  ) {
    db.prepare('UPDATE roots SET path = ?, case_sensitive = ?, enabled = 1 WHERE id = ?').run(
      rootPath,
      caseSensitive ? 1 : 0,
      root.id
    )
  }

  const rootId = root.id

  const selectRootDir = db.prepare<
    [number],
    { id: number; name: string; name_key: string; depth: number; dev: number; ino: number }
  >('SELECT id, name, name_key, depth, dev, ino FROM dirs WHERE root_id = ? AND parent_id IS NULL')
  const updateRootDir = db.prepare(
    'UPDATE dirs SET name = ?, name_fold = ?, name_key = ?, depth = 0, dev = ?, ino = ? WHERE id = ?'
  )
  const insertRootDir = db.prepare(
    `INSERT INTO dirs(root_id, parent_id, name, name_fold, name_key, depth, dev, ino)
     VALUES (?, NULL, ?, ?, ?, 0, ?, ?)`
  )

  const rootDir = selectRootDir.get(rootId)
  let rootDirId: number
  if (!rootDir) {
    const inserted = insertRootDir.run(
      rootId,
      rootName,
      rootNameFold,
      rootNameKey,
      rootStat.dev,
      rootStat.ino
    )
    rootDirId = Number(inserted.lastInsertRowid)
  } else {
    rootDirId = rootDir.id
    if (
      rootDir.name !== rootName ||
      rootDir.name_key !== rootNameKey ||
      rootDir.depth !== 0 ||
      rootDir.dev !== rootStat.dev ||
      rootDir.ino !== rootStat.ino
    ) {
      updateRootDir.run(
        rootName,
        rootNameFold,
        rootNameKey,
        rootStat.dev,
        rootStat.ino,
        rootDirId
      )
    }
  }

  result.dirsSeen = 1

  const exclusionMatcher = createExclusionMatcher(rootPath, {
    excludes: options.excludes,
    respectGitignore: options.respectGitignore,
    smartExclusions: options.smartExclusions
  })
  const vocab: VocabWriter = createVocabWriter(db)
  const pendingDeletes = new Map<string, PendingDelete>()
  const claimedFiles = new Set<number>()
  const claimedDirs = new Set<number>()

  const selectFiles = db.prepare<[number], DbFile>(
    `SELECT id, dir_id, name, name_fold, name_key, size, mtime, dev, ino
       FROM files WHERE dir_id = ?`
  )
  const selectDirs = db.prepare<[number], DbDir>(
    `SELECT id, name, name_fold, name_key, depth, dev, ino
       FROM dirs WHERE parent_id = ?`
  )
  const selectChildDir = db.prepare<[number, string], { id: number; depth: number }>(
    'SELECT id, depth FROM dirs WHERE parent_id = ? AND name_key = ? LIMIT 1'
  )
  const selectFileByInode = db.prepare<[number, number, number], DbFile>(
    `SELECT f.id, f.dir_id, f.name, f.name_fold, f.name_key, f.size, f.mtime, f.dev, f.ino
       FROM files f
       JOIN dirs d ON d.id = f.dir_id
      WHERE d.root_id = ? AND f.dev = ? AND f.ino = ? AND f.ino <> 0
      LIMIT 8`
  )
  const selectDirByInode = db.prepare<
    [number, number, number],
    {
      id: number
      name: string
      name_fold: string
      name_key: string
      depth: number
      dev: number
      ino: number
    }
  >(
    `SELECT id, name, name_fold, name_key, depth, dev, ino
       FROM dirs
      WHERE root_id = ? AND dev = ? AND ino = ? AND ino <> 0
      LIMIT 8`
  )
  const insertFile = db.prepare(
    `INSERT INTO files(
       dir_id, name, name_fold, stem_fold, compact, name_key, ext,
       size, mtime, dev, ino
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const updateFile = db.prepare(
    `UPDATE files
        SET dir_id = ?, name = ?, name_fold = ?, stem_fold = ?, compact = ?,
            name_key = ?, ext = ?, size = ?, mtime = ?, dev = ?, ino = ?
      WHERE id = ?`
  )
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?')
  const insertDir = db.prepare(
    `INSERT INTO dirs(root_id, parent_id, name, name_fold, name_key, depth, dev, ino)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const updateDir = db.prepare(
    `UPDATE dirs
        SET parent_id = ?, name = ?, name_fold = ?, name_key = ?, depth = ?, dev = ?, ino = ?
      WHERE id = ?`
  )
  const deleteDir = db.prepare('DELETE FROM dirs WHERE id = ?')
  const countDirTree = db.prepare<[number, number], { files: number; dirs: number }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM dirs WHERE id = ?
       UNION ALL
       SELECT d.id FROM dirs d JOIN subtree s ON d.parent_id = s.id
     )
     SELECT
       (SELECT count(*) FROM files WHERE dir_id IN (SELECT id FROM subtree)) AS files,
       (SELECT count(*) FROM dirs WHERE id IN (SELECT id FROM subtree) AND id <> ?) AS dirs`
  )
  const updateDescendantDepths = db.prepare(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM dirs WHERE parent_id = ?
       UNION ALL
       SELECT d.id FROM dirs d JOIN subtree s ON d.parent_id = s.id
     )
     UPDATE dirs SET depth = depth + ? WHERE id IN (SELECT id FROM subtree)`
  )
  const finishRoot = db.prepare('UPDATE roots SET last_scan_at = ? WHERE id = ?')
  const insertError = db.prepare(
    'INSERT INTO scan_errors(root_id, path, code, at) VALUES (?, ?, ?, ?)'
  )

  function recordError(path: string, error: unknown): void {
    result.errors++
    const code =
      error instanceof Error && 'code' in error
        ? String((error as NodeJS.ErrnoException).code)
        : 'EUNKNOWN'
    try {
      insertError.run(rootId, path, code, Date.now())
    } catch {
      // A scan error must never take down the indexer.
    }
  }

  function readDirectory(dirPath: string): DirectoryListing {
    const files: Entry[] = []
    const dirs: Entry[] = []
    const uncertainKeys = new Set<string>()
    const seen = new Set<string>()

    let entries
    try {
      entries = readdirSync(dirPath, { withFileTypes: true })
    } catch (error) {
      recordError(dirPath, error)
      return { ok: false, files, dirs, uncertainKeys }
    }

    for (const dirent of entries) {
      if (options.shouldCancel?.()) throw new ScanCancelledError()
      if (dirent.isSymbolicLink()) continue

      const fullPath = join(dirPath, dirent.name)
      const key = nameKey(dirent.name, caseSensitive)
      let stats
      try {
        stats = lstatSync(fullPath)
      } catch (error) {
        uncertainKeys.add(key)
        recordError(fullPath, error)
        continue
      }

      if (stats.isDirectory()) {
        if (shouldSkipDir(dirent.name) || exclusionMatcher(fullPath, true)) continue

        if (seen.has(key)) {
          uncertainKeys.add(key)
          recordError(fullPath, new Error('duplicate name key in directory'))
          continue
        }
        seen.add(key)

        dirs.push({
          name: dirent.name.normalize('NFC'),
          nameFold: foldName(dirent.name),
          nameKey: key,
          size: 0,
          mtime: 0,
          dev: stats.dev,
          ino: stats.ino,
          nlink: stats.nlink,
          leaf: isLeafDir(dirent.name)
        })
        result.dirsSeen++
      } else if (stats.isFile()) {
        if (exclusionMatcher(fullPath, false)) continue
        if (seen.has(key)) {
          uncertainKeys.add(key)
          recordError(fullPath, new Error('duplicate name key in directory'))
          continue
        }
        seen.add(key)

        const parts = fileNameParts(dirent.name)
        files.push({
          name: dirent.name.normalize('NFC'),
          nameFold: parts.nameFold,
          nameKey: key,
          size: stats.size,
          mtime: Math.trunc(stats.mtimeMs),
          dev: stats.dev,
          ino: stats.ino,
          nlink: stats.nlink,
          leaf: false
        })
        result.filesSeen++
      }
    }

    return { ok: true, files, dirs, uncertainKeys }
  }

  function processDirectory(
    dirPath: string,
    dirId: number,
    depth: number,
    currentFiles: Entry[],
    currentDirs: Entry[],
    uncertainKeys: Set<string>
  ): ChildDir[] {
    const dbFiles = selectFiles.all(dirId)
    const dbDirs = selectDirs.all(dirId)
    const filesByName = new Map(dbFiles.map((row) => [row.name_key, row]))
    const dirsByName = new Map(dbDirs.map((row) => [row.name_key, row]))
    const matchedFiles = new Set<number>()
    const matchedDirs = new Set<number>()
    const childDirs: ChildDir[] = []
    const childDepth = depth + 1

    for (const entry of currentFiles) {
      const byName = filesByName.get(entry.nameKey)
      const parts = fileNameParts(entry.name)

      if (byName) {
        matchedFiles.add(byName.id)
        claimedFiles.add(byName.id)

        if (
          byName.name !== entry.name ||
          byName.size !== entry.size ||
          byName.mtime !== entry.mtime ||
          byName.dev !== entry.dev ||
          byName.ino !== entry.ino
        ) {
          updateFile.run(
            dirId,
            entry.name,
            parts.nameFold,
            parts.stemFold,
            parts.compact,
            entry.nameKey,
            parts.ext,
            entry.size,
            entry.mtime,
            entry.dev,
            entry.ino,
            byName.id
          )
          if (byName.name_fold !== parts.nameFold) {
            vocab.replaceFile(byName.id, entry.name)
          }
          result.updated++
        }
        continue
      }

      let moved: DbFile | undefined
      if (detectMoves && entry.ino !== 0 && entry.nlink <= 1) {
        const candidates = selectFileByInode
          .all(rootId, entry.dev, entry.ino)
          .filter((row) => !claimedFiles.has(row.id))
        if (candidates.length === 1) moved = candidates[0]
      }

      if (moved) {
        matchedFiles.add(moved.id)
        claimedFiles.add(moved.id)

        updateFile.run(
          dirId,
          entry.name,
          parts.nameFold,
          parts.stemFold,
          parts.compact,
          entry.nameKey,
          parts.ext,
          entry.size,
          entry.mtime,
          entry.dev,
          entry.ino,
          moved.id
        )
        if (moved.name_fold !== parts.nameFold) {
          vocab.replaceFile(moved.id, entry.name)
        }
        result.updated++
        continue
      }

      const inserted = insertFile.run(
        dirId,
        entry.name,
        parts.nameFold,
        parts.stemFold,
        parts.compact,
        entry.nameKey,
        parts.ext,
        entry.size,
        entry.mtime,
        entry.dev,
        entry.ino
      )
      const fileId = Number(inserted.lastInsertRowid)
      claimedFiles.add(fileId)
      vocab.addFile(fileId, entry.name)
      result.inserted++
    }

    for (const row of dbFiles) {
      if (matchedFiles.has(row.id) || claimedFiles.has(row.id)) continue
      if (uncertainKeys.has(row.name_key)) continue
      pendingDeletes.set(`file:${row.id}`, { kind: 'file', id: row.id })
    }

    for (const entry of currentDirs) {
      const byName = dirsByName.get(entry.nameKey)
      const childPath = join(dirPath, entry.name)

      if (byName) {
        matchedDirs.add(byName.id)
        claimedDirs.add(byName.id)

        if (
          byName.name !== entry.name ||
          byName.dev !== entry.dev ||
          byName.ino !== entry.ino ||
          byName.depth !== childDepth
        ) {
          const delta = childDepth - byName.depth
          updateDir.run(
            dirId,
            entry.name,
            entry.nameFold,
            entry.nameKey,
            childDepth,
            entry.dev,
            entry.ino,
            byName.id
          )
          if (delta !== 0) updateDescendantDepths.run(byName.id, delta)
          result.updated++
        }

        childDirs.push({
          id: byName.id,
          path: childPath,
          depth: childDepth,
          leaf: entry.leaf,
          isNew: false
        })
        continue
      }

      let moved:
        | {
            id: number
            name: string
            name_fold: string
            name_key: string
            depth: number
            dev: number
            ino: number
          }
        | undefined

      if (detectMoves && entry.ino !== 0) {
        const candidates = selectDirByInode
          .all(rootId, entry.dev, entry.ino)
          .filter((row) => !claimedDirs.has(row.id))
        if (candidates.length === 1) moved = candidates[0]
      }

      if (moved) {
        claimedDirs.add(moved.id)
        const delta = childDepth - moved.depth
        updateDir.run(
          dirId,
          entry.name,
          entry.nameFold,
          entry.nameKey,
          childDepth,
          entry.dev,
          entry.ino,
          moved.id
        )
        if (delta !== 0) updateDescendantDepths.run(moved.id, delta)
        result.updated++

        childDirs.push({
          id: moved.id,
          path: childPath,
          depth: childDepth,
          leaf: entry.leaf,
          isNew: false
        })
        continue
      }

      const inserted = insertDir.run(
        rootId,
        dirId,
        entry.name,
        entry.nameFold,
        entry.nameKey,
        childDepth,
        entry.dev,
        entry.ino
      )
      const id = Number(inserted.lastInsertRowid)
      claimedDirs.add(id)
      result.inserted++
      childDirs.push({ id, path: childPath, depth: childDepth, leaf: entry.leaf, isNew: true })
    }

    for (const row of dbDirs) {
      if (matchedDirs.has(row.id) || claimedDirs.has(row.id)) continue
      if (uncertainKeys.has(row.name_key)) continue
      pendingDeletes.set(`dir:${row.id}`, { kind: 'dir', id: row.id })
    }

    return childDirs
  }

  function findDirByPath(directoryPath: string): { id: number; depth: number } | null {
    const rel = relative(rootPath, directoryPath)
    if (rel === '') return { id: rootDirId, depth: 0 }
    if (rel === '..' || rel.startsWith(`..${sep}`)) return null

    let id = rootDirId
    let depth = 0
    for (const segment of rel.split(sep).filter(Boolean)) {
      const child = selectChildDir.get(id, nameKey(segment, caseSensitive))
      if (!child) return null
      id = child.id
      depth = child.depth
    }
    return { id, depth }
  }

  let targets: Map<number, { path: string; depth: number }> | null = null
  if (options.paths?.length) {
    targets = new Map()
    for (const changedPath of options.paths) {
      const absolute = resolve(changedPath)
      const rel = relative(rootPath, absolute)
      if (rel === '..' || rel.startsWith(`..${sep}`)) continue

      const parent = dirname(absolute)
      const found = findDirByPath(parent)
      if (!found) {
        // A file appeared inside a directory we have never indexed (or a path
        // changed shape). A single full reconcile is the safe fallback.
        targets = null
        break
      }
      targets.set(found.id, { path: parent, depth: found.depth })
    }
  }

  function visitDir(
    dirId: number,
    dirPath: string,
    depth: number,
    leaf: boolean,
    recurseAll: boolean
  ): void {
    if (leaf) return
    if (options.shouldCancel?.()) throw new ScanCancelledError()

    options.onProgress?.({
      phase: targets ? 'reconciling' : 'scanning',
      filesSeen: result.filesSeen,
      dirsSeen: result.dirsSeen,
      currentDir: dirPath
    })

    const listing = readDirectory(dirPath)
    if (!listing.ok) return

    const run = db.transaction(() =>
      processDirectory(
        dirPath,
        dirId,
        depth,
        listing.files,
        listing.dirs,
        listing.uncertainKeys
      )
    )
    const children = run()

    for (const child of children) {
      if (recurseAll || child.isNew) {
        visitDir(child.id, child.path, child.depth, child.leaf, recurseAll || child.isNew)
      }
    }
  }

  if (targets) {
    for (const [id, target] of targets) {
      visitDir(id, target.path, target.depth, false, false)
    }
  } else {
    visitDir(rootDirId, rootPath, 0, false, true)
  }

  const finalize = db.transaction(() => {
    for (const pending of pendingDeletes.values()) {
      if (pending.kind !== 'file' || claimedFiles.has(pending.id)) continue
      vocab.removeFile(pending.id)
      result.deleted += deleteFile.run(pending.id).changes
    }

    for (const pending of pendingDeletes.values()) {
      if (pending.kind !== 'dir' || claimedDirs.has(pending.id)) continue
      const subtree = countDirTree.get(pending.id, pending.id)
      vocab.removeDirTree(pending.id)
      const removed = deleteDir.run(pending.id).changes
      if (removed > 0) {
        result.deleted += removed + (subtree?.files ?? 0) + (subtree?.dirs ?? 0)
      }
    }

    vocab.pruneEmpty()
    finishRoot.run(Date.now(), rootId)
  })
  finalize()

  result.elapsedMs = Math.round(performance.now() - started)
  return result
}

function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(foldName(name))
}

function isLeafDir(name: string): boolean {
  const folded = foldName(name)
  for (const suffix of LEAF_DIRS) {
    if (folded.endsWith(suffix)) return true
  }
  return false
}
