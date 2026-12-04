import type Database from 'better-sqlite3'
import { tokenizeName } from '../../shared/names'
import { deletionVariants } from '../../shared/symspell'

/**
 * Vocabulary/postings writer.
 *
 * Postings are what make `q1`, `报表`, and typo corrections possible without
 * scanning the million-row `files` table. The scanner calls this inside the
 * same per-directory transaction as the files row change.
 *
 * Delete variants (`vocab_deletes`) are generated as tokens enter the
 * vocabulary so M2 can look up typo candidates without a scan. The writer also
 * keeps `vocab.df` and `file_tokens` correct.
 */
export interface VocabWriter {
  addFile(fileId: number, name: string): void
  removeFile(fileId: number): void
  replaceFile(fileId: number, name: string): void
  removeDirTree(dirId: number): void
  pruneEmpty(): number
}

const MAX_DELETE_TOKENS = 200_000
const MAX_DELETE_ROWS = 3_000_000

export function createVocabWriter(db: Database.Database): VocabWriter {
  const selectToken = db.prepare<[string], { id: number }>('SELECT id FROM vocab WHERE token = ?')
  const insertToken = db.prepare('INSERT INTO vocab(token, df) VALUES (?, 0)')
  const addPosting = db.prepare(
    'INSERT OR IGNORE INTO file_tokens(token_id, file_id) VALUES (?, ?)'
  )
  const bumpDf = db.prepare('UPDATE vocab SET df = df + 1 WHERE id = ?')
  const addDelete = db.prepare(
    'INSERT OR IGNORE INTO vocab_deletes(delete_key, token_id) VALUES (?, ?)'
  )
  const countDeleteRows = db.prepare<[], { count: number }>(
    'SELECT count(*) AS count FROM vocab_deletes'
  )
  const countDeleteTokens = db.prepare<[], { count: number }>(
    'SELECT count(DISTINCT token_id) AS count FROM vocab_deletes'
  )

  // The delete index is budgeted independently of the file index. Stop adding
  // candidates once either cap is reached; a later rebuild can rebalance by df.
  let deleteRows = countDeleteRows.get()?.count ?? 0
  let deleteTokens = countDeleteTokens.get()?.count ?? 0
  // Tokens this writer has already considered. The database is still the
  // authority (INSERT OR IGNORE), but without this set every repeated token
  // would re-scan `vocab_deletes` by token_id, which has no index of its own.
  const seenDeleteTokens = new Set<number>()
  const selectFileTokens = db.prepare<[number], { token_id: number }>(
    'SELECT token_id FROM file_tokens WHERE file_id = ?'
  )
  const deleteFileTokens = db.prepare('DELETE FROM file_tokens WHERE file_id = ?')
  const decrementDf = db.prepare('UPDATE vocab SET df = MAX(df - 1, 0) WHERE id = ?')
  const decrementDfBy = db.prepare('UPDATE vocab SET df = MAX(df - ?, 0) WHERE id = ?')
  const pruneEmpty = db.prepare('DELETE FROM vocab WHERE df <= 0')

  const selectDirTreeTokenCounts = db.prepare<
    [number],
    { token_id: number; count: number }
  >(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM dirs WHERE id = ?
       UNION ALL
       SELECT d.id FROM dirs d JOIN subtree s ON d.parent_id = s.id
     )
     SELECT ft.token_id AS token_id, count(*) AS count
       FROM file_tokens ft
       JOIN files f ON f.id = ft.file_id
      WHERE f.dir_id IN (SELECT id FROM subtree)
      GROUP BY ft.token_id`
  )
  const deleteDirTreeTokens = db.prepare<[number]>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM dirs WHERE id = ?
       UNION ALL
       SELECT d.id FROM dirs d JOIN subtree s ON d.parent_id = s.id
     )
     DELETE FROM file_tokens
      WHERE file_id IN (
        SELECT f.id FROM files f WHERE f.dir_id IN (SELECT id FROM subtree)
      )`
  )

  function ensureDeletes(tokenId: number, token: string): void {
    if (token.length < 3 || token.length > 32) return
    if (seenDeleteTokens.has(tokenId)) return
    seenDeleteTokens.add(tokenId)
    if (deleteTokens >= MAX_DELETE_TOKENS || deleteRows >= MAX_DELETE_ROWS) return

    let emittedForToken = 0
    for (const variant of deletionVariants(token)) {
      if (deleteRows >= MAX_DELETE_ROWS) break
      const inserted = addDelete.run(variant, tokenId)
      if (inserted.changes > 0) {
        deleteRows += inserted.changes
        emittedForToken += inserted.changes
      }
    }

    if (emittedForToken > 0) deleteTokens++
  }

  function addFile(fileId: number, name: string): void {
    for (const token of tokenizeName(name)) {
      const existing = selectToken.get(token)
      const tokenId = existing
        ? existing.id
        : Number(insertToken.run(token).lastInsertRowid)

      ensureDeletes(tokenId, token)
      const inserted = addPosting.run(tokenId, fileId)
      if (inserted.changes > 0) bumpDf.run(tokenId)
    }
  }

  function removeFile(fileId: number): void {
    const tokenIds = selectFileTokens.all(fileId)
    if (tokenIds.length === 0) return

    deleteFileTokens.run(fileId)
    for (const { token_id: tokenId } of tokenIds) decrementDf.run(tokenId)
  }

  return {
    addFile,
    removeFile,
    replaceFile(fileId, name) {
      removeFile(fileId)
      addFile(fileId, name)
    },
    removeDirTree(dirId) {
      const counts = selectDirTreeTokenCounts.all(dirId)
      deleteDirTreeTokens.run(dirId)
      for (const { token_id: tokenId, count } of counts) {
        decrementDfBy.run(count, tokenId)
      }
    },
    pruneEmpty() {
      const removed = pruneEmpty.run().changes
      if (removed > 0) {
        deleteRows = countDeleteRows.get()?.count ?? 0
        deleteTokens = countDeleteTokens.get()?.count ?? 0
      }
      return removed
    }
  }
}

/**
 * Recompute vocabulary document frequencies after an operation that bypasses
 * the scanner (for example removing an entire root). Empty tokens and their
 * delete variants are removed so the vocabulary does not retain dead entries.
 */
export function rebuildVocabulary(db: Database.Database): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE vocab
          SET df = (SELECT count(*) FROM file_tokens ft WHERE ft.token_id = vocab.id)`
    ).run()
    db.prepare('DELETE FROM vocab WHERE df <= 0').run()
  })()
}
