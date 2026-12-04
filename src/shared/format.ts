/** Clamp a raw ranking score for display only. Sorting must use the raw value. */
export function displayScore(rawScore: number): number {
  if (!Number.isFinite(rawScore)) return 0
  return Math.min(100, Math.max(0, Math.round(rawScore)))
}
