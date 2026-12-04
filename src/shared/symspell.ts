/**
 * SymSpell delete-variant generation.
 *
 * A token of length <= 8 gets distance-1 deletes; longer tokens get
 * distance-2 deletes. The scan-time indexer and the search-time query both use
 * this so a typo and its vocabulary candidate meet in `vocab_deletes`.
 */
export function* deletionVariants(
  token: string,
  max = 20
): Generator<string> {
  if (token.length < 3 || token.length > 32 || max <= 0) return

  const chars = [...token]
  const distance = token.length <= 8 ? 1 : 2
  const seen = new Set<string>()
  let emitted = 0

  if (distance === 1) {
    for (let i = 0; i < chars.length; i++) {
      const variant = chars.slice(0, i).concat(chars.slice(i + 1)).join('')
      if (variant === token || seen.has(variant)) continue
      seen.add(variant)
      yield variant
      if (++emitted >= max) return
    }
    return
  }

  for (let i = 0; i < chars.length; i++) {
    for (let j = i + 1; j < chars.length; j++) {
      const variant = chars
        .filter((_, index) => index !== i && index !== j)
        .join('')
      if (variant === token || seen.has(variant)) continue
      seen.add(variant)
      yield variant
      if (++emitted >= max) return
    }
  }
}

export function listDeletionVariants(token: string, max = 20): string[] {
  return [...deletionVariants(token, max)]
}
