import type Database from 'better-sqlite3'
import { listDeletionVariants } from '../../shared/symspell'

export interface VocabToken {
  id: number
  token: string
  df: number
}

export interface Correction {
  query: string
  suggestion: string
  distance: number
  similarity: number
  df: number
  tokenId: number
}

export interface VocabularyLookup {
  exact(token: string): VocabToken | undefined
  prefix(token: string, limit?: number): VocabToken[]
  substring(token: string, limit?: number): VocabToken[]
  corrections(token: string, limit?: number): Correction[]
}

/** Damerau-Levenshtein distance over Unicode code points. */
export function damerauLevenshtein(left: string, right: string): number {
  const a = [...left]
  const b = [...right]
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const rows = a.length + 1
  const cols = b.length + 1
  const matrix: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0))

  for (let row = 0; row < rows; row++) matrix[row]![0] = row
  for (let col = 0; col < cols; col++) matrix[0]![col] = col

  for (let row = 1; row < rows; row++) {
    for (let col = 1; col < cols; col++) {
      const cost = a[row - 1] === b[col - 1] ? 0 : 1
      let value = Math.min(
        matrix[row - 1]![col]! + 1,
        matrix[row]![col - 1]! + 1,
        matrix[row - 1]![col - 1]! + cost
      )

      if (
        row > 1 &&
        col > 1 &&
        a[row - 1] === b[col - 2] &&
        a[row - 2] === b[col - 1]
      ) {
        value = Math.min(value, matrix[row - 2]![col - 2]! + 1)
      }
      matrix[row]![col] = value
    }
  }

  return matrix[a.length]![b.length]!
}

/**
 * Similarity is deliberately slightly generous for one short edit: the
 * canonical `invoce → invoice` pair is 0.875, which makes the worked example
 * in the plan (53/100) reproducible.
 */
export function correctionSimilarity(query: string, suggestion: string): number {
  const longer = Math.max([...query].length, [...suggestion].length)
  return 1 - damerauLevenshtein(query, suggestion) / (longer + 1)
}

export function createVocabularyLookup(db: Database.Database): VocabularyLookup {
  const selectExact = db.prepare<[string], VocabToken>(
    'SELECT id, token, df FROM vocab WHERE token = ? LIMIT 1'
  )
  const selectPrefix = db.prepare<[string, string, number], VocabToken>(
    `SELECT id, token, df FROM vocab
      WHERE token >= ? AND token < ?
      ORDER BY length(token), df DESC
      LIMIT ?`
  )
  const selectSubstring = db.prepare<[string, number], VocabToken>(
    `SELECT id, token, df FROM vocab
      WHERE token LIKE '%' || ? || '%'
      ORDER BY df DESC, length(token)
      LIMIT ?`
  )
  const selectByDeleteKeys = db.prepare<[string], VocabToken>(
    `SELECT DISTINCT v.id, v.token, v.df
       FROM vocab_deletes d
       JOIN vocab v ON v.id = d.token_id
      WHERE d.delete_key IN (SELECT value FROM json_each(?))
      LIMIT 400`
  )
  const selectByTokens = db.prepare<[string], VocabToken>(
    `SELECT id, token, df FROM vocab
      WHERE id IN (SELECT value FROM json_each(?))
      LIMIT 400`
  )
  const selectFirstChar = db.prepare<[string, string, number], VocabToken>(
    `SELECT id, token, df FROM vocab
      WHERE token >= ? AND token < ?
      ORDER BY df DESC
      LIMIT ?`
  )

  function prefix(token: string, limit = 20): VocabToken[] {
    return selectPrefix.all(token, `${token}\u{10ffff}`, Math.max(1, Math.min(limit, 100)))
  }

  function substring(token: string, limit = 20): VocabToken[] {
    return selectSubstring.all(token, Math.max(1, Math.min(limit, 100)))
  }

  function corrections(token: string, limit = 3): Correction[] {
    const length = [...token].length
    if (length < 3) return []

    const deletes = listDeletionVariants(token, 200)
    const variants = [...new Set([token, ...deletes])]
    const candidates = new Map<number, VocabToken>()

    // A deletion in the vocabulary covers a missing character in the query.
    for (const row of selectByDeleteKeys.all(JSON.stringify(variants))) {
      candidates.set(row.id, row)
    }

    // A deletion in the query covers an extra character in the vocabulary.
    for (const row of selectByTokens.all(JSON.stringify(deletes))) {
      candidates.set(row.id, row)
    }

    const maxDistance = length <= 8 ? 1 : 2

    function rank(rows: Iterable<VocabToken>): Correction[] {
      const ranked: Correction[] = []
      for (const row of rows) {
        if (row.token === token) continue
        const distance = damerauLevenshtein(token, row.token)
        if (distance > maxDistance) continue
        const similarity = correctionSimilarity(token, row.token)
        if (similarity < 0.75) continue
        ranked.push({
          query: token,
          suggestion: row.token,
          distance,
          similarity,
          df: row.df,
          tokenId: row.id
        })
      }

      ranked.sort((left, right) => {
        const samePrefixLeft = left.suggestion[0] === token[0] ? 0 : 1
        const samePrefixRight = right.suggestion[0] === token[0] ? 0 : 1
        return (
          left.distance - right.distance ||
          samePrefixLeft - samePrefixRight ||
          right.df - left.df ||
          left.suggestion.length - right.suggestion.length ||
          left.suggestion.localeCompare(right.suggestion)
        )
      })
      return ranked
    }

    let ranked = rank(candidates.values())

    // Transpositions are not covered by symmetric deletes. A bounded scan of
    // the same first letter (never the files table) catches them.
    if (ranked.length === 0) {
      const first = [...token][0]
      if (first) {
        const scanned = selectFirstChar.all(first, `${first}\u{10ffff}`, 5_000)
        ranked = rank(scanned)
      }
    }

    return ranked.slice(0, Math.max(1, Math.min(limit, 10)))
  }

  return {
    exact: (token) => selectExact.get(token),
    prefix,
    substring,
    corrections
  }
}

export function isSubsequence(needle: string, haystack: string): boolean {
  const a = [...needle]
  const b = [...haystack]
  let index = 0
  for (const character of b) {
    if (character === a[index]) index++
    if (index === a.length) return true
  }
  return a.length === 0
}
