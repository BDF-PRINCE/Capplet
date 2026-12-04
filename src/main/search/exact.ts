import type Database from 'better-sqlite3'
import { join } from 'node:path'
import { foldName } from '../../shared/names'

export interface ExactHit {
  path: string
  name: string
  size: number
  mtime: number
  ext: string
}

interface FileRow {
  id: number
  name: string
  dir_id: number
  size: number
  mtime: number
  ext: string
}

interface DirRow {
  id: number
  parent_id: number | null
  name: string
  root_id: number
}

/**
 * Reconstruct display paths from the normalized `roots` + `dirs` chain.
 * The cache makes a result list cheap even when many files share a directory.
 */
export function createPathResolver(db: Database.Database): (dirId: number) => string {
  const selectDir = db.prepare<[number], DirRow>(
    'SELECT id, parent_id, name, root_id FROM dirs WHERE id = ?'
  )
  const selectRoot = db.prepare<[number], { path: string }>('SELECT path FROM roots WHERE id = ?')
  const cache = new Map<number, string>()

  return (dirId: number): string => {
    const cached = cache.get(dirId)
    if (cached !== undefined) return cached

    const chain: DirRow[] = []
    const seen = new Set<number>()
    let current: number | null = dirId

    while (current !== null) {
      if (seen.has(current)) {
        throw new Error(`Directory cycle at id ${current}`)
      }
      seen.add(current)

      const row = selectDir.get(current)
      if (!row) throw new Error(`Missing directory row ${current}`)
      chain.push(row)
      current = row.parent_id
    }

    const rootRow = chain[chain.length - 1]
    if (!rootRow) throw new Error('Empty directory chain')

    const root = selectRoot.get(rootRow.root_id)
    if (!root) throw new Error(`Missing root row ${rootRow.root_id}`)

    let path = root.path
    cache.set(rootRow.id, path)

    for (let index = chain.length - 2; index >= 0; index--) {
      const dir = chain[index]
      if (!dir) continue
      path = join(path, dir.name)
      cache.set(dir.id, path)
    }

    return path
  }
}

/**
 * M1 exact-name search. Later search stages add FTS, postings, typo
 * correction, and the scorer; this remains the final verification step.
 */
export function searchExact(
  db: Database.Database,
  query: string,
  limit = 200
): ExactHit[] {
  const needle = foldName(query.trim())
  if (!needle) return []

  const rows = db
    .prepare<[string, number], FileRow>(
      `SELECT id, name, dir_id, size, mtime, ext
         FROM files
        WHERE name_fold = ?
        ORDER BY name COLLATE NOCASE, id
        LIMIT ?`
    )
    .all(needle, Math.max(1, Math.min(limit, 1000)))

  const resolveDir = createPathResolver(db)
  return rows.map((row) => ({
    path: join(resolveDir(row.dir_id), row.name),
    name: row.name,
    size: row.size,
    mtime: row.mtime,
    ext: row.ext
  }))
}
