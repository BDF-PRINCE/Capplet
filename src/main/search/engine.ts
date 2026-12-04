import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  fileNameParts,
  foldName,
  foldWithMap,
  isCjkToken,
  spaceFold,
  tokenizeName
} from '../../shared/names'
import type {
  Confidence,
  ExplainData,
  ExplainToken,
  MatchKind,
  SearchHit,
  SearchResponse
} from '../../shared/types'
import { displayScore } from '../../shared/format'
import { createPathResolver } from './exact'
import {
  extensionLooksLikeApp,
  extensionMatchesType,
  ftsQuery,
  matchesComparison,
  parseQuery,
  QUERY_TAG_HELP,
  type ParsedQuery
} from './query-parser'
import {
  createVocabularyLookup,
  isSubsequence,
  type Correction,
  type VocabToken
} from './typo'

export interface SearchOptions {
  requestId?: string
  limit?: number
  now?: number
}

interface FileRow {
  id: number
  name: string
  name_fold: string
  stem_fold: string
  compact: string
  ext: string
  size: number
  mtime: number
  opens: number
  last_open_at: number | null
  dir_id: number
  depth: number
  root_id: number
}

interface DirRow {
  id: number
  name: string
  name_fold: string
  parent_id: number | null
  depth: number
  root_id: number
}

interface Candidate {
  id: number
  kind: 'file' | 'directory'
  name: string
  nameFold: string
  stemFold: string
  compact: string
  ext: string
  size: number
  mtime: number
  opens: number
  lastOpenAt: number | null
  depth: number
  parentPath: string
  path: string
  sources: Set<string>
}

interface AnalyzedToken {
  fold: string
  length: number
  cjk: boolean
  exact: VocabToken | null
  prefixTokens: VocabToken[]
  substringTokens: VocabToken[]
  correction: Correction | null
}

interface TokenScore {
  query: string
  matched: string | null
  kind: ExplainToken['kind']
  score: number
  correctedTo?: string
  usedCorrection: boolean
}

interface ScoredCandidate {
  hit: SearchHit
  coverage: number
  depth: number
  explain: ExplainData
  highlightTerms: string[]
}

/** Per-search scoring inputs shared by every candidate. */
interface ScoreContext {
  parsed: ParsedQuery
  analyzed: AnalyzedToken[]
  now: number
  ftsQuery: string | null
  compactQuery: string
  pathFacts: (path: string) => PathFacts
}

/** Folded path facts, cached per directory for the duration of one search. */
interface PathFacts {
  fold: string
  segments: string[]
  hidden: boolean
  junk: boolean
}

const JUNK_SEGMENT = /^(node_modules|\.git|\.cache|dist|build|target)$/i

function createPathFacts(): (path: string) => PathFacts {
  const cache = new Map<string, PathFacts>()
  return (path) => {
    const cached = cache.get(path)
    if (cached) return cached
    const rawSegments = path.split(/[\\/]+/).filter(Boolean)
    const facts: PathFacts = {
      fold: foldName(path),
      segments: rawSegments.map((segment) => foldName(segment)),
      hidden: rawSegments.some((segment) => segment.startsWith('.')),
      junk: rawSegments.some((segment) => JUNK_SEGMENT.test(segment))
    }
    cache.set(path, facts)
    return facts
  }
}

const MAX_CANDIDATES = 2_000
const MAX_SOURCE_ROWS = 1_500

export function searchIndex(
  db: Database.Database,
  rawQuery: string,
  options: SearchOptions = {}
): SearchResponse {
  const requestId = options.requestId ?? randomUUID()
  const started = performance.now()
  const now = options.now ?? Date.now()
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
  const parsed = parseQuery(rawQuery, now)

  if (parsed.help) {
    return {
      ...emptyResponse(requestId, rawQuery, started),
      notice: `Available tags:\n${QUERY_TAG_HELP}`
    }
  }

  if (!rawQuery.trim()) {
    return emptyResponse(requestId, rawQuery, started)
  }

  if (parsed.needsMoreCharacters) {
    return {
      ...emptyResponse(requestId, rawQuery, started),
      notice: 'Type one more character to start searching.'
    }
  }

  if (parsed.tokens.length === 0) {
    return {
      ...emptyResponse(requestId, rawQuery, started),
      notice:
        parsed.hints[0] ?? 'Add a word to search, or clear the active filters.'
    }
  }

  const vocab = createVocabularyLookup(db)
  const analyzed = parsed.tokens.map((token) => analyzeToken(token, vocab))
  const sources = retrieveCandidates(db, parsed, analyzed)

  const totalCandidates = sources.fileIds.size + sources.dirIds.size
  if (totalCandidates === 0) {
    return {
      ...emptyResponse(requestId, rawQuery, started),
      notice: noResultsNotice(parsed)
    }
  }

  const resolveDir = createPathResolver(db)
  const selectRoot = db.prepare<[number], { path: string }>(
    'SELECT path FROM roots WHERE id = ?'
  )

  const context: ScoreContext = {
    parsed,
    analyzed,
    now,
    ftsQuery: sources.ftsQuery,
    compactQuery: parsed.fullFold.replace(/[^\p{L}\p{N}]+/gu, ''),
    pathFacts: createPathFacts()
  }

  const candidates = [
    ...fetchFiles(db, sources.fileIds, sources.fileSources, resolveDir),
    ...fetchDirs(db, sources.dirIds, sources.dirSources, resolveDir, selectRoot)
  ].filter((candidate) => passesFilters(candidate, parsed, context.pathFacts))

  const scored = candidates
    .map((candidate) => scoreCandidate(candidate, context))
    .filter(
      (candidate): candidate is ScoredCandidate =>
        candidate !== null && (candidate.coverage > 0 || candidate.hit.rawScore > 0)
    )
    .sort(compareScored)

  const fullCoverage = scored.filter((candidate) => candidate.coverage === 1)
  const relaxed = fullCoverage.length === 0
  const pool = relaxed
    ? scored.filter((candidate) => candidate.coverage >= 0.5)
    : fullCoverage

  if (pool.length === 0) {
    return {
      ...emptyResponse(requestId, rawQuery, started),
      totalCandidates,
      notice: noResultsNotice(parsed)
    }
  }

  const results = pool.slice(0, limit).map((candidate) => {
    // Highlights and explain data are only needed for the rows we return, not
    // for all candidates that were scored.
    candidate.hit.highlights = makeHighlights(candidate.hit.name, candidate.highlightTerms)
    candidate.hit.explain = candidate.explain
    return candidate.hit
  })
  const best = results[0] ?? null
  const bestScored = pool[0]

  let notice = parsed.hints.length ? parsed.hints.join(' ') : undefined
  if (relaxed && bestScored) {
    const missing = bestScored.explain.tokens
      .filter((token) => token.kind === 'none')
      .map((token) => token.query)
    if (missing.length) {
      notice = `Only a partial match. Missing ${missing.map((token) => `“${token}”`).join(', ')}.`
    }
  }

  return {
    requestId,
    query: rawQuery,
    best,
    results,
    tookMs: Math.max(0, Math.round(performance.now() - started)),
    totalCandidates,
    relaxed,
    notice,
    explain: bestScored?.explain
  }
}

function emptyResponse(
  requestId: string,
  query: string,
  started: number
): SearchResponse {
  return {
    requestId,
    query,
    best: null,
    results: [],
    tookMs: Math.max(0, Math.round(performance.now() - started)),
    totalCandidates: 0,
    relaxed: false
  }
}

function noResultsNotice(parsed: ParsedQuery): string {
  const hint = parsed.hints[0]
  if (hint) return hint
  if (Object.keys(parsed.filters).length > 0) {
    return 'No indexed files match those words and filters.'
  }
  return 'No indexed file matches that. Try fewer words or add a folder.'
}

function analyzeToken(token: string, vocab: ReturnType<typeof createVocabularyLookup>): AnalyzedToken {
  const length = [...token].length
  const cjk = isCjkToken(token)
  const exact = vocab.exact(token) ?? null
  let prefixTokens: VocabToken[] = []
  let substringTokens: VocabToken[] = []

  if (!exact) {
    if (length < 3 || cjk) {
      substringTokens = vocab.substring(token, 24)
    } else {
      prefixTokens = vocab.prefix(token, 20)
    }
  }

  const hasLiteralEvidence =
    exact !== null || prefixTokens.length > 0 || substringTokens.length > 0
  const correction =
    !hasLiteralEvidence && length >= 3 ? (vocab.corrections(token, 1)[0] ?? null) : null

  return {
    fold: token,
    length,
    cjk,
    exact,
    prefixTokens,
    substringTokens,
    correction
  }
}

interface CandidateSources {
  fileIds: Set<number>
  dirIds: Set<number>
  fileSources: Map<number, Set<string>>
  dirSources: Map<number, Set<string>>
  ftsQuery: string | null
}

function retrieveCandidates(
  db: Database.Database,
  parsed: ParsedQuery,
  analyzed: AnalyzedToken[]
): CandidateSources {
  const fileIds = new Set<number>()
  const dirIds = new Set<number>()
  const fileSources = new Map<number, Set<string>>()
  const dirSources = new Map<number, Set<string>>()

  const addFiles = (ids: Iterable<number>, source: string): void => {
    for (const id of ids) {
      if (fileIds.size >= MAX_CANDIDATES && !fileIds.has(id)) continue
      fileIds.add(id)
      let set = fileSources.get(id)
      if (!set) {
        set = new Set()
        fileSources.set(id, set)
      }
      set.add(source)
    }
  }
  const addDirs = (ids: Iterable<number>, source: string): void => {
    for (const id of ids) {
      if (dirIds.size >= MAX_CANDIDATES && !dirIds.has(id)) continue
      dirIds.add(id)
      let set = dirSources.get(id)
      if (!set) {
        set = new Set()
        dirSources.set(id, set)
      }
      set.add(source)
    }
  }

  const includeFiles = parsed.filters.kind !== 'directory'
  const includeDirs = parsed.filters.kind !== 'file' && parsed.filters.app !== true

  if (includeFiles) {
    const direct = db.prepare<[string, string], { id: number }>(
      `SELECT id FROM files
        WHERE name_fold = ? OR stem_fold = ?
        LIMIT 500`
    )
    addFiles(
      direct.all(parsed.fullFold, parsed.fullFold).map((row) => row.id),
      'exact-name'
    )

    if (parsed.fullFold && !parsed.fullFold.includes(' ')) {
      const prefixEnd = `${parsed.fullFold}\u{10ffff}`
      const prefixes = db.prepare<[string, string, number], { id: number }>(
        `SELECT id FROM files
          WHERE name_fold >= ? AND name_fold < ?
          ORDER BY length(name_fold)
          LIMIT ?`
      )
      addFiles(
        prefixes.all(parsed.fullFold, prefixEnd, 300).map((row) => row.id),
        'prefix'
      )
    }
  }

  if (includeDirs) {
    const directDirs = db.prepare<[string], { id: number }>(
      'SELECT id FROM dirs WHERE name_fold = ? LIMIT 300'
    )
    addDirs(
      directDirs.all(parsed.fullFold).map((row) => row.id),
      'folder-exact'
    )

    if (parsed.fullFold) {
      const prefixEnd = `${parsed.fullFold}\u{10ffff}`
      const prefixes = db.prepare<[string, string, number], { id: number }>(
        `SELECT id FROM dirs
          WHERE name_fold >= ? AND name_fold < ?
          ORDER BY length(name_fold)
          LIMIT ?`
      )
      addDirs(
        prefixes.all(parsed.fullFold, prefixEnd, 300).map((row) => row.id),
        'folder-prefix'
      )
    }
  }

  const primaryTerms = analyzed
    .map((token) => token.correction?.suggestion ?? token.fold)
    .filter((token) => [...token].length >= 3)
  const literalTerms = analyzed.map((token) => token.fold).filter((token) => [...token].length >= 3)
  const match = ftsQuery(primaryTerms)
  const literalMatch = ftsQuery(literalTerms)
  let usedFtsQuery: string | null = match || null

  if (primaryTerms.length > 0) {
    try {
      const rows = db
        .prepare<[string, number], { id: number }>(
          `SELECT rowid AS id FROM files_fts
            WHERE files_fts MATCH ?
            ORDER BY length(name_fold)
            LIMIT ?`
        )
        .all(match, 600)
      addFiles(rows.map((row) => row.id), 'trigram')
    } catch {
      // Search must remain useful if FTS rejects a pathological query.
    }

    if (includeDirs) {
      try {
        const rows = db
          .prepare<[string, number], { id: number }>(
            `SELECT rowid AS id FROM dirs_fts
              WHERE dirs_fts MATCH ?
              ORDER BY length(name_fold)
              LIMIT ?`
          )
          .all(match, 500)
        addDirs(rows.map((row) => row.id), 'folder-trigram')
      } catch {
        // The JS verifier still protects the other candidate sources.
      }
    }
  }

  if (literalMatch && literalMatch !== match) {
    try {
      const rows = db
        .prepare<[string, number], { id: number }>(
          `SELECT rowid AS id FROM files_fts
            WHERE files_fts MATCH ?
            ORDER BY length(name_fold)
            LIMIT ?`
        )
        .all(literalMatch, 400)
      addFiles(rows.map((row) => row.id), 'trigram-literal')
      usedFtsQuery = `${match} OR ${literalMatch}`
    } catch {
      // Keep the corrected FTS results.
    }
  }

  for (const token of analyzed) {
    const literalIds = new Set<number>()
    if (token.exact) literalIds.add(token.exact.id)
    for (const row of token.prefixTokens) literalIds.add(row.id)
    for (const row of token.substringTokens) literalIds.add(row.id)

    if (literalIds.size) {
      addFiles(postings(db, [...literalIds]), 'postings')
    }
    if (token.correction) {
      addFiles(postings(db, [token.correction.tokenId]), 'typo-postings')
    }
  }

  // Short directory names cannot use the trigram index.
  if (includeDirs) {
    for (const token of analyzed) {
      if (token.length >= 3 && !token.cjk) continue
      if (token.correction) continue
      const rows = db
        .prepare<[string, number], { id: number }>(
          `SELECT id FROM dirs
            WHERE name_fold LIKE '%' || ? || '%'
            LIMIT ?`
        )
        .all(token.fold, 200)
      addDirs(rows.map((row) => row.id), 'folder-substring')
    }
  }

  return { fileIds, dirIds, fileSources, dirSources, ftsQuery: usedFtsQuery }
}

function postings(db: Database.Database, tokenIds: number[]): number[] {
  if (tokenIds.length === 0) return []
  const bounded = tokenIds.slice(0, 80)
  const placeholders = bounded.map(() => '?').join(',')
  try {
    return db
      .prepare<number[], { file_id: number }>(
        `SELECT DISTINCT file_id FROM file_tokens
          WHERE token_id IN (${placeholders})
          LIMIT ?`
      )
      .all(...bounded, MAX_SOURCE_ROWS)
      .map((row) => row.file_id)
  } catch {
    return []
  }
}

function fetchFiles(
  db: Database.Database,
  ids: Set<number>,
  sources: Map<number, Set<string>>,
  resolveDir: (dirId: number) => string
): Candidate[] {
  const rows = fetchByIds<FileRow>(
    db,
    `SELECT f.id, f.name, f.name_fold, f.stem_fold, f.compact, f.ext,
            f.size, f.mtime, f.opens, f.last_open_at, f.dir_id,
            d.depth, d.root_id
       FROM files f
       JOIN dirs d ON d.id = f.dir_id`,
    ids,
    'f.id'
  )

  return rows.map((row) => {
    const parentPath = resolveDir(row.dir_id)
    return {
      id: row.id,
      kind: 'file' as const,
      name: row.name,
      nameFold: row.name_fold,
      stemFold: row.stem_fold,
      compact: row.compact,
      ext: row.ext,
      size: row.size,
      mtime: row.mtime,
      opens: row.opens,
      lastOpenAt: row.last_open_at,
      depth: row.depth,
      parentPath,
      path: join(parentPath, row.name),
      sources: sources.get(row.id) ?? new Set()
    }
  })
}

function fetchDirs(
  db: Database.Database,
  ids: Set<number>,
  sources: Map<number, Set<string>>,
  resolveDir: (dirId: number) => string,
  selectRoot: Database.Statement<[number], { path: string }>
): Candidate[] {
  const rows = fetchByIds<DirRow>(
    db,
    `SELECT id, name, name_fold, parent_id, depth, root_id FROM dirs`,
    ids,
    'id'
  )

  return rows.map((row) => {
    const parentPath =
      row.parent_id === null
        ? (selectRoot.get(row.root_id)?.path ?? '/')
        : resolveDir(row.parent_id)
    const parts = fileNameParts(row.name)
    return {
      id: row.id,
      kind: 'directory' as const,
      name: row.name,
      nameFold: row.name_fold,
      stemFold: row.name_fold,
      compact: parts.compact,
      ext: '',
      size: 0,
      mtime: 0,
      opens: 0,
      lastOpenAt: null,
      depth: row.depth,
      parentPath,
      path: join(parentPath, row.name),
      sources: sources.get(row.id) ?? new Set()
    }
  })
}

function fetchByIds<T extends { id: number }>(
  db: Database.Database,
  selectPrefix: string,
  ids: Set<number>,
  idColumn: string
): T[] {
  if (ids.size === 0) return []
  const selected = [...ids].slice(0, MAX_CANDIDATES)
  const placeholders = selected.map(() => '?').join(',')
  return db
    .prepare<number[], T>(`${selectPrefix} WHERE ${idColumn} IN (${placeholders})`)
    .all(...selected)
}

function passesFilters(
  candidate: Candidate,
  parsed: ParsedQuery,
  pathFacts: (path: string) => PathFacts
): boolean {
  const filters = parsed.filters
  if (filters.kind && filters.kind !== candidate.kind) return false

  const hidden = isHidden(candidate, pathFacts)
  if (filters.hidden !== undefined && filters.hidden !== hidden) return false

  if (candidate.kind === 'directory') {
    if (filters.ext || filters.type || filters.size || filters.modified) return false
    if (filters.inDir && !hasPathSegment(candidate.path, filters.inDir)) return false
    return true
  }

  if (filters.ext && !filters.ext.includes(candidate.ext)) return false
  if (filters.app && !extensionLooksLikeApp(candidate.ext)) return false
  if (filters.type && !extensionMatchesType(candidate.ext, filters.type)) return false
  if (filters.size && !matchesComparison(candidate.size, filters.size)) return false
  if (filters.modified && !matchesComparison(candidate.mtime, filters.modified)) return false
  if (filters.inDir && !hasPathSegment(candidate.parentPath, filters.inDir)) return false
  return true
}

function isHidden(
  candidate: Candidate,
  pathFacts: (path: string) => PathFacts
): boolean {
  if (candidate.name.startsWith('.')) return true
  return pathFacts(candidate.parentPath).hidden
}

function hasPathSegment(path: string, requested: string): boolean {
  const wanted = foldName(requested)
  return path
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => foldName(segment) === wanted)
}

function scoreCandidate(candidate: Candidate, context: ScoreContext): ScoredCandidate | null {
  const { parsed, analyzed } = context
  const candidateTokens = tokenizeName(candidate.name)
  const tokenScores: TokenScore[] = []
  let matchedTokens = 0
  let totalLength = 0
  const highlightTerms: string[] = []
  let usedCorrection = false
  let minimumCorrectionSimilarity = 1

  const analysis: ScoringToken[] = analyzed.map((token) => ({
    fold: token.fold,
    length: token.length,
    correction: token.correction
  }))
  for (const token of analysis) {
    totalLength += token.length
    let best = 0
    let kind: ExplainToken['kind'] = 'none'
    let matched: string | null = null
    let correctionUsed = false

    for (const candidateToken of candidateTokens) {
      if (candidateToken === token.fold) {
        if (best < 1) {
          best = 1
          kind = 'exact'
          matched = candidateToken
          correctionUsed = false
        }
        continue
      }
      if (candidateToken.startsWith(token.fold) && best < 0.95) {
        best = 0.95
        kind = 'prefix'
        matched = candidateToken
        correctionUsed = false
        continue
      }
      if (candidateToken.includes(token.fold) && best < 0.85) {
        best = 0.85
        kind = 'substring'
        matched = candidateToken
        correctionUsed = false
      }
      if (token.correction) {
        const typoScore = 0.75 * token.correction.similarity
        if (
          (candidateToken === token.correction.suggestion ||
            candidateToken.includes(token.correction.suggestion)) &&
          typoScore > best
        ) {
          best = typoScore
          kind = 'typo'
          matched = candidateToken
          correctionUsed = true
        }
      }
    }

    if (best === 0 && token.length >= 3 && candidate.nameFold.includes(token.fold)) {
      best = 0.85
      kind = 'substring'
      matched = token.fold
    }

    if (best > 0) {
      matchedTokens++
      highlightTerms.push(
        correctionUsed && token.correction ? token.correction.suggestion : token.fold
      )
      if (correctionUsed) {
        usedCorrection = true
        minimumCorrectionSimilarity = Math.min(
          minimumCorrectionSimilarity,
          token.correction?.similarity ?? 1
        )
      }
    }

    tokenScores.push({
      query: token.fold,
      matched,
      kind,
      score: best,
      correctedTo: correctionUsed ? token.correction?.suggestion : undefined,
      usedCorrection: correctionUsed
    })
  }

  // totalLength is accumulated while the token scores are built.
  const coverage = analysis.length === 0 ? 0 : matchedTokens / analysis.length
  const quality =
    totalLength === 0
      ? 0
      : tokenScores.reduce((sum, token, index) => {
          const source = analysis[index]
          return sum + (source ? (source.length / totalLength) * token.score : 0)
        }, 0)
  const computed = 100 * (0.75 * quality + 0.25 * coverage)

  // `spaceFold` allocates a normalized string, so it is computed lazily and
  // only behind cheap equality/prefix gates that must hold anyway.
  let spacedName: string | null = null
  let spacedStem: string | null = null
  const nameSpaced = (): string => (spacedName ??= spaceFold(candidate.name))
  const stemSpaced = (): string => (spacedStem ??= spaceFold(candidate.stemFold))
  const firstToken = analysis[0]?.fold ?? '\u0000'

  const exactName =
    candidate.nameFold === parsed.fullFold ||
    (candidate.compact === context.compactQuery && nameSpaced() === parsed.spaced)
  const exactStem =
    candidate.kind === 'file' &&
    (candidate.stemFold === parsed.fullFold ||
      (candidate.compact.startsWith(context.compactQuery) && stemSpaced() === parsed.spaced))
  const prefix =
    parsed.spaced.length > 0 &&
    candidate.compact.startsWith(context.compactQuery) &&
    (nameSpaced().startsWith(parsed.spaced) || candidate.nameFold.startsWith(parsed.fullFold))
  const singleTokenSubstring =
    analysis.length === 1 &&
    (analysis[0]?.length ?? 0) >= 3 &&
    (candidate.nameFold.includes(firstToken) || nameSpaced().includes(parsed.spaced))
  const subsequence =
    coverage < 1 &&
    context.compactQuery.length > 0 &&
    isSubsequence(context.compactQuery, candidate.compact)

  let cap = 60
  let matchKind: MatchKind = 'tokens'

  if (exactName) {
    cap = 100
    matchKind = 'exact'
  } else if (exactStem) {
    cap = 90
    matchKind = 'stem'
  } else if (usedCorrection) {
    cap = 50 * minimumCorrectionSimilarity
    matchKind = 'typo'
  } else if (prefix) {
    cap = 80
    matchKind = 'prefix'
  } else if (singleTokenSubstring) {
    cap = 70
    matchKind = 'substring'
  } else if (coverage === 1) {
    cap = 60
    matchKind = 'tokens'
  } else if (subsequence) {
    cap = 40
    matchKind = 'subsequence'
  } else {
    cap = 45
    matchKind = 'tokens'
  }

  if (coverage < 1 && matchKind !== 'subsequence') cap = Math.min(cap, 45)
  const nameScore = Math.min(computed, cap)

  const support = supportScore(candidate, context)
  const penalties = penaltyScore(candidate, context.pathFacts)
  const rawScore =
    nameScore +
    0.25 * (support.path + support.recency + support.type + support.usage) -
    penalties
  const display = displayScore(rawScore)
  const confidence = confidenceFor(rawScore, matchKind)

  const reason = reasonFor(matchKind, parsed, tokenScores)
  const explain: ExplainData = {
    tokens: tokenScores.map(({ query, matched, kind, score, correctedTo }) => ({
      query,
      matched,
      kind,
      score,
      ...(correctedTo ? { correctedTo } : {})
    })),
    nameScore,
    cap,
    coverage,
    support,
    penalties,
    rawScore,
    displayScore: display,
    sources: [...candidate.sources],
    ftsQuery: context.ftsQuery
  }

  if (computed <= 0 && rawScore <= 0) return null

  return {
    hit: {
      path: candidate.path,
      name: candidate.name,
      parent: candidate.parentPath,
      ext: candidate.ext,
      kind: candidate.kind,
      size: candidate.size,
      mtime: candidate.mtime,
      score: display,
      rawScore,
      confidence,
      matchKind,
      highlights: [],
      reason
    },
    coverage,
    depth: candidate.depth,
    explain,
    highlightTerms
  }
}

interface ScoringToken {
  fold: string
  length: number
  correction: Correction | null
}

function supportScore(candidate: Candidate, context: ScoreContext): ExplainData['support'] {
  const { parsed, analyzed, now } = context
  const facts = context.pathFacts(candidate.parentPath)
  const pathFold = facts.fold
  const segments = facts.segments

  const pathTokens = analyzed.map((token) => ({
    text: token.correction?.suggestion ?? token.fold,
    cjk: token.cjk
  }))

  let bestSegment = 0
  for (const token of pathTokens) {
    if (token.text.length < 2 && !token.cjk) continue
    for (const segment of segments) {
      if (segment === token.text) bestSegment = Math.max(bestSegment, 15)
      else if (segment.startsWith(token.text)) bestSegment = Math.max(bestSegment, 10)
      else if (segment.includes(token.text)) bestSegment = Math.max(bestSegment, 6)
    }
  }

  const usablePathTokens = pathTokens.filter(
    (token) => token.text.length >= 2 || token.cjk
  )
  const allPathTokens =
    usablePathTokens.length > 0 &&
    usablePathTokens.every((token) => pathFold.includes(token.text))
  const path = Math.min(18, bestSegment + (allPathTokens ? 3 : 0))

  const ageDays = candidate.mtime > 0 ? Math.max(0, now - candidate.mtime) / 86_400_000 : Infinity
  const recency = Number.isFinite(ageDays) ? Math.exp(-ageDays / 180) * 6 : 0

  let type = 0
  if (candidate.ext) {
    if (parsed.filters.ext?.includes(candidate.ext)) type = 6
    else if (parsed.filters.type && extensionMatchesType(candidate.ext, parsed.filters.type)) {
      type = 6
    } else if (parsed.tokens.includes(candidate.ext)) {
      type = 6
    }
  }

  let usage = 0
  if (candidate.opens > 0) {
    const base = Math.min(6, 2 * Math.log2(1 + candidate.opens))
    const idleDays =
      candidate.lastOpenAt && candidate.lastOpenAt > 0
        ? Math.max(0, now - candidate.lastOpenAt) / 86_400_000
        : Infinity
    const decay = idleDays > 90 ? Math.max(0.25, Math.exp(-(idleDays - 90) / 180)) : 1
    usage = base * decay
  }

  return { path, recency, type, usage }
}

function penaltyScore(
  candidate: Candidate,
  pathFacts: (path: string) => PathFacts
): number {
  let penalty = 0
  const facts = pathFacts(candidate.parentPath)
  if (candidate.name.startsWith('.') || facts.hidden) penalty -= 10
  if (candidate.depth > 6) penalty -= Math.min(6, candidate.depth - 6)
  if (facts.junk) penalty -= 25

  return Math.abs(penalty)
}

function confidenceFor(rawScore: number, matchKind: MatchKind): Confidence {
  if (matchKind === 'exact' || matchKind === 'stem') return 'exact'
  if (rawScore >= 80) return 'strong'
  if (rawScore >= 50) return 'likely'
  if (rawScore >= 30) return 'closest'
  return 'low'
}

function reasonFor(
  matchKind: MatchKind,
  parsed: ParsedQuery,
  tokenScores: TokenScore[]
): string {
  switch (matchKind) {
    case 'exact':
      return 'Exact filename'
    case 'stem':
      return 'Filename without extension matches'
    case 'prefix':
      return `Starts with “${parsed.clean}”`
    case 'substring':
      return `Contains “${parsed.clean}”`
    case 'typo': {
      const corrected = tokenScores.find((token) => token.usedCorrection)?.correctedTo
      return corrected ? `Name close to “${corrected}”` : 'Close spelling match'
    }
    case 'subsequence':
      return 'Characters appear in order'
    default:
      return 'All words match'
  }
}

function compareScored(left: ScoredCandidate, right: ScoredCandidate): number {
  return (
    right.hit.rawScore - left.hit.rawScore ||
    [...left.hit.name].length - [...right.hit.name].length ||
    left.depth - right.depth ||
    right.hit.mtime - left.hit.mtime ||
    left.hit.path.localeCompare(right.hit.path)
  )
}

function makeHighlights(name: string, terms: string[]): Array<[number, number]> {
  const folded = foldWithMap(name)
  const intervals: Array<[number, number]> = []

  for (const term of [...new Set(terms)]) {
    if (!term) continue
    let from = 0
    while (from <= folded.folded.length && intervals.length < 16) {
      const index = folded.folded.indexOf(term, from)
      if (index < 0) break
      const start = folded.starts[index]
      const end = folded.ends[index + term.length - 1]
      if (start !== undefined && end !== undefined) intervals.push([start, end])
      from = index + Math.max(1, term.length)
    }
  }

  intervals.sort((left, right) => left[0] - right[0] || right[1] - left[1])
  const merged: Array<[number, number]> = []
  for (const interval of intervals) {
    const previous = merged[merged.length - 1]
    if (previous && interval[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], interval[1])
    } else {
      merged.push([...interval])
    }
  }
  return merged
}
