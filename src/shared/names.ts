/**
 * Name normalization shared by the indexer and the search path.
 *
 * `name_fold` keeps punctuation so trigram FTS can match literal substrings
 * such as `invoice_2024`. `tokenizeName` is deliberately more aggressive and
 * produces the vocabulary/postings tokens used for short and typo queries.
 */

export function foldName(value: string): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFC')
}

export function nameKey(value: string, caseSensitive: boolean): string {
  return caseSensitive ? value.normalize('NFC') : foldName(value)
}

/**
 * Fold separators to single spaces. This is used only for class detection, so
 * `Invoice 2024.pdf` and `Invoice_2024.pdf` can be compared as one query.
 */
export function spaceFold(value: string): string {
  return foldName(value)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export interface FoldedWithMap {
  folded: string
  /** Original UTF-16 start offset for each folded UTF-16 code unit. */
  starts: number[]
  /** Original UTF-16 end offset for each folded UTF-16 code unit. */
  ends: number[]
}

/**
 * Fold text while retaining a map back to the original string. Highlights need
 * to point at bytes the user can see after accents are stripped for matching.
 */
export function foldWithMap(value: string): FoldedWithMap {
  let folded = ''
  const starts: number[] = []
  const ends: number[] = []
  let offset = 0

  for (const character of value) {
    const characterStart = offset
    offset += character.length
    const piece = foldName(character)

    folded += piece
    for (let index = 0; index < piece.length; index++) {
      starts.push(characterStart)
      ends.push(offset)
    }
  }

  return { folded, starts, ends }
}

/** Split a single string into folded search tokens without deduplicating. */
export function splitNameTokens(value: string): string[] {
  const tokens: string[] = []

  for (const part of value.normalize('NFC').split(/[^\p{L}\p{N}]+/u)) {
    if (!part) continue

    for (const piece of part.split(/(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u)) {
      const token = foldName(piece)
      if (!token || [...token].length > 64) continue
      tokens.push(token)
    }
  }

  return tokens
}

export interface FileNameParts {
  nameFold: string
  stemFold: string
  compact: string
  ext: string
}

export function fileNameParts(name: string): FileNameParts {
  const nameFold = foldName(name)
  const dot = nameFold.lastIndexOf('.')
  const hasExtension = dot > 0 && dot < nameFold.length - 1
  return {
    nameFold,
    stemFold: hasExtension ? nameFold.slice(0, dot) : nameFold,
    compact: nameFold.replace(/[^\p{L}\p{N}]+/gu, ''),
    ext: hasExtension ? nameFold.slice(dot + 1) : ''
  }
}

export function isCjkToken(token: string): boolean {
  return /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(
    token
  )
}

/**
 * Split a filename into vocabulary tokens.
 *
 * - split on non-alphanumeric characters
 * - split camelCase (`fooBar` -> `foo`, `bar`)
 * - keep letter/digit runs together (`Q1` -> `q1`)
 * - keep CJK runs intact
 * - drop one-character non-CJK tokens (they are too noisy)
 */
export function tokenizeName(name: string): string[] {
  return [
    ...new Set(
      splitNameTokens(name).filter(
        (token) => [...token].length > 1 || isCjkToken(token)
      )
    )
  ]
}

/**
 * Query tokenization keeps one-character tokens so the UI can show a useful
 * "type one more character" hint, and deduplicates repeated words.
 */
export function tokenizeQuery(value: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []

  for (const token of splitNameTokens(value)) {
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
  }

  return tokens
}
