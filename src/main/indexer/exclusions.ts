import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import picomatch from 'picomatch'

export interface ExclusionOptions {
  excludes?: string[]
  respectGitignore?: boolean
  smartExclusions?: boolean
}

interface Rule {
  base: string
  matcher: (candidate: string) => boolean
  negated: boolean
  dirOnly: boolean
}

/**
 * Conditional build-output directories from §7.2. These are never excluded
 * blanket: `dist/` and `build/` only count as build output when a sibling
 * `package.json` exists, and `target/` only when a sibling `Cargo.toml` exists.
 * A folder with that name inside a source tree is otherwise a normal folder.
 */
const CONDITIONAL_EXCLUDES: Record<string, string> = {
  dist: 'package.json',
  build: 'package.json',
  target: 'Cargo.toml'
}

const SMART_PATTERNS = [
  '.local/share/Trash/',
  '.local/share/baloo/',
  '.local/share/recently-used.xbel',
  '.cache/',
  '.npm/_cacache/',
  '.config/google-chrome/*/Cache/',
  '.config/chromium/*/Cache/',
  '.config/BraveSoftware/*/Cache/',
  'Library/Caches/',
  'AppData/Local/Temp/',
  'AppData/Local/Packages/*/LocalCache/',
  'snap/',
  'flatpak/',
  'lost+found/',
  '.Trash-*/',
  '.thumbnails/'
]

/**
 * Applies always-on smart exclusions, user globs, and (optionally) nested
 * `.gitignore` rules. The matcher is lazy: nested ignore files are loaded only
 * when the scanner reaches that directory.
 */
export function createExclusionMatcher(
  root: string,
  options: ExclusionOptions = {}
): (fullPath: string, isDirectory: boolean) => boolean {
  const absoluteRoot = resolve(root)
  const userRules = compileRules(absoluteRoot, [
    ...(options.smartExclusions ? SMART_PATTERNS : []),
    ...(options.excludes ?? [])
  ])
  const gitRules = new Map<string, Rule[]>()
  const rulesByDirectory = new Map<string, Rule[]>()
  const respectGitignore = options.respectGitignore ?? false
  const markerCache = new Map<string, boolean>()

  /** True when `directory` contains the marker file that makes a conditional
   * sibling directory a build-output directory. */
  function hasMarker(directory: string, marker: string): boolean {
    const key = `${directory}\u0000${marker}`
    const cached = markerCache.get(key)
    if (cached !== undefined) return cached
    let found = false
    try {
      found = existsSync(resolve(directory, marker))
    } catch {
      found = false
    }
    markerCache.set(key, found)
    return found
  }

  /**
   * Checks a candidate against the conditional rules. A file is excluded when
   * it lives inside an excluded conditional directory, so path-driven
   * reconcile scans hit the same answer as a full walk.
   */
  function conditionalExcluded(absolute: string, isDirectory: boolean): boolean {
    let current = isDirectory ? absolute : dirname(absolute)
    while (isInside(absoluteRoot, current)) {
      if (current === absoluteRoot) break
      const marker = CONDITIONAL_EXCLUDES[basename(current)]
      if (marker && hasMarker(dirname(current), marker)) return true
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return false
  }

  function rulesForDirectory(directory: string): Rule[] {
    const cached = rulesByDirectory.get(directory)
    if (cached) return cached

    const parent = dirname(directory)
    const inherited =
      parent !== directory && isInside(absoluteRoot, parent)
        ? rulesForDirectory(parent)
        : userRules

    let rules = inherited
    if (respectGitignore) {
      const ignoreFile = resolve(directory, '.gitignore')
      let fileRules = gitRules.get(ignoreFile)
      if (!fileRules) {
        fileRules = readGitignore(ignoreFile, directory)
        gitRules.set(ignoreFile, fileRules)
      }
      if (fileRules.length) rules = [...inherited, ...fileRules]
    }

    rulesByDirectory.set(directory, rules)
    return rules
  }

  return (fullPath: string, isDirectory: boolean): boolean => {
    const absolute = resolve(fullPath)
    if (!isInside(absoluteRoot, absolute)) return false
    if (conditionalExcluded(absolute, isDirectory)) return true

    const rules = rulesForDirectory(dirname(absolute))
    let ignored = false

    for (const rule of rules) {
      if (rule.dirOnly && !isDirectory) continue
      const candidate = relative(rule.base, absolute)
      if (!candidate || candidate.startsWith('..')) continue
      if (rule.matcher(candidate)) ignored = !rule.negated
    }

    return ignored
  }
}

function compileRules(base: string, patterns: string[]): Rule[] {
  const rules: Rule[] = []

  for (const raw of patterns) {
    const parsed = parseRule(raw, base)
    if (parsed) rules.push(parsed)
  }

  return rules
}

function readGitignore(filename: string, base: string): Rule[] {
  try {
    return readFileSync(filename, 'utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => parseRule(line, base))
      .filter((rule): rule is Rule => rule !== null)
  } catch {
    return []
  }
}

function parseRule(raw: string, base: string): Rule | null {
  let line = raw.trim()
  if (!line || line.startsWith('#')) return null

  let negated = false
  if (line.startsWith('!')) {
    negated = true
    line = line.slice(1)
  }
  if (!line) return null

  const dirOnly = line.endsWith('/')
  if (dirOnly) line = line.slice(0, -1)

  let anchored = line.startsWith('/')
  if (anchored) line = line.slice(1)
  if (!line) return null

  if (!anchored && !line.includes('/')) {
    // A bare pattern matches a basename at any depth.
    try {
      const matcher = picomatch(`**/${line}`, { dot: true })
      return { base, matcher, negated, dirOnly }
    } catch {
      return null
    }
  }

  try {
    const matcher = picomatch(line, { dot: true })
    return { base, matcher, negated, dirOnly }
  } catch {
    return null
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}
