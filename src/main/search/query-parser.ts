import { foldName, isCjkToken, spaceFold, tokenizeQuery } from '../../shared/names'
import { matchQueryTags, tagHelpText } from '../../shared/tags'

export type TypeFilter = 'image' | 'video' | 'audio' | 'doc' | 'code' | 'archive'
export type Comparison = 'lt' | 'lte' | 'gt' | 'gte'

export interface NumericFilter {
  op: Comparison
  value: number
}

export interface ModifiedFilter {
  op: Comparison
  at: number
}

export interface SearchFilters {
  ext?: string[]
  type?: TypeFilter
  inDir?: string
  kind?: 'file' | 'directory'
  /** `-app`: files that look like applications. */
  app?: boolean
  size?: NumericFilter
  modified?: ModifiedFilter
  hidden?: boolean
}

/**
 * Extensions that count as an application for the `-app` tag. Scripts such as
 * `.sh` are deliberately excluded: they are files, not launchers.
 */
export const APP_EXTENSIONS: readonly string[] = [
  'desktop',
  'appimage',
  'app',
  'exe',
  'run',
  'bin',
  'msi',
  'pkg',
  'dmg',
  'lnk',
  'jar'
]

export function extensionLooksLikeApp(extension: string): boolean {
  return APP_EXTENSIONS.includes(extension)
}

export interface ParsedQuery {
  clean: string
  tokens: string[]
  /** Folded full query, including punctuation. */
  fullFold: string
  /** Separator-normalized full query, for human-friendly exact checks. */
  spaced: string
  filters: SearchFilters
  hints: string[]
  /** True when the query asked for the tag list with `-help`. */
  help: boolean
  /** True when a non-CJK one-character query should ask for another char. */
  needsMoreCharacters: boolean
}

export const EXTENSION_GROUPS: Record<TypeFilter, readonly string[]> = {
  image: [
    'jpg',
    'jpeg',
    'png',
    'gif',
    'webp',
    'heic',
    'heif',
    'avif',
    'svg',
    'bmp',
    'tif',
    'tiff',
    'raw',
    'cr2',
    'nef',
    'arw'
  ],
  video: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'mpg', 'mpeg', 'wmv', 'flv'],
  audio: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'oga', 'aac', 'opus', 'wma', 'aiff'],
  doc: [
    'pdf',
    'doc',
    'docx',
    'txt',
    'md',
    'rtf',
    'odt',
    'xls',
    'xlsx',
    'csv',
    'ppt',
    'pptx',
    'odp',
    'ods',
    'key',
    'pages',
    'numbers',
    'epub'
  ],
  code: [
    'ts',
    'tsx',
    'js',
    'jsx',
    'mjs',
    'cjs',
    'json',
    'jsonc',
    'html',
    'css',
    'scss',
    'py',
    'rb',
    'go',
    'rs',
    'java',
    'c',
    'h',
    'cpp',
    'hpp',
    'cs',
    'php',
    'sh',
    'sql',
    'yml',
    'yaml',
    'toml',
    'xml',
    'vue',
    'svelte'
  ],
  archive: ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst']
}

const FILTER_PATTERN =
  /(^|\s)(ext|in|type|size|modified|is|hidden):(?:"([^"]*)"|([^\s]+))/gi

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4
}

const TYPE_FILTERS = new Set<TypeFilter>(['image', 'video', 'audio', 'doc', 'code', 'archive'])

export function parseQuery(raw: string, now = Date.now()): ParsedQuery {
  const filters: SearchFilters = {}
  const hints: string[] = []
  const spans: Array<[number, number]> = []
  let help = false

  for (const tag of matchQueryTags(raw)) {
    spans.push([tag.start, tag.end])
    switch (tag.name) {
      case 'dir':
        filters.kind = 'directory'
        break
      case 'file':
        filters.kind = 'file'
        break
      case 'app':
        filters.kind = 'file'
        filters.app = true
        break
      case 'help':
        help = true
        break
    }
  }

  FILTER_PATTERN.lastIndex = 0
  for (let match = FILTER_PATTERN.exec(raw); match; match = FILTER_PATTERN.exec(raw)) {
    const name = (match[2] ?? '').toLowerCase()
    const value = match[3] ?? match[4] ?? ''
    const start = match.index + (match[1]?.length ?? 0)
    spans.push([start, match.index + match[0].length])

    switch (name) {
      case 'ext': {
        const extensions = value
          .split(',')
          .map((part) => part.trim().toLowerCase().replace(/^\./, ''))
          .filter((part) => /^[a-z0-9]{1,16}$/.test(part))
        if (!extensions.length) {
          hints.push('Ignored an empty extension filter.')
        } else {
          filters.ext = [...new Set([...(filters.ext ?? []), ...extensions])]
        }
        break
      }
      case 'type': {
        const type = value.toLowerCase() as TypeFilter
        if (TYPE_FILTERS.has(type)) filters.type = type
        else hints.push(`Unknown type “${value}”.`)
        break
      }
      case 'in': {
        const directory = value.trim()
        if (directory) filters.inDir = directory
        else hints.push('Ignored an empty folder filter.')
        break
      }
      case 'is': {
        const kind = value.toLowerCase()
        if (kind === 'dir' || kind === 'directory' || kind === 'folder') {
          filters.kind = 'directory'
        } else if (kind === 'file') {
          filters.kind = 'file'
        } else {
          hints.push(`Use is:file or is:dir, not “${value}”.`)
        }
        break
      }
      case 'hidden': {
        const hidden = value.toLowerCase()
        if (hidden === 'true' || hidden === 'yes' || hidden === '1') filters.hidden = true
        else if (hidden === 'false' || hidden === 'no' || hidden === '0') filters.hidden = false
        else hints.push('Use hidden:true or hidden:false.')
        break
      }
      case 'size': {
        const parsed = parseSize(value)
        if (parsed) filters.size = parsed
        else hints.push(`Could not read size “${value}”.`)
        break
      }
      case 'modified': {
        const parsed = parseModified(value, now)
        if (parsed) filters.modified = parsed
        else hints.push(`Could not read modified “${value}”.`)
        break
      }
    }
  }

  let clean = ''
  let cursor = 0
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start > cursor) clean += raw.slice(cursor, start)
    clean += ' '
    cursor = Math.max(cursor, end)
  }
  clean += raw.slice(cursor)
  clean = clean.replace(/\s+/g, ' ').trim()

  const tokens = tokenizeQuery(clean)
  const fullFold = foldName(clean.trim())
  const spaced = spaceFold(clean)
  const nonCjkSingle =
    tokens.length === 1 &&
    [...(tokens[0] ?? '')].length === 1 &&
    !isCjkToken(tokens[0] ?? '')

  return {
    clean,
    tokens,
    fullFold,
    spaced,
    filters,
    hints,
    help,
    needsMoreCharacters: nonCjkSingle
  }
}

export const QUERY_TAG_HELP = tagHelpText()

function parseSize(value: string): NumericFilter | undefined {
  const match = /^(<=|>=|<|>|=)?\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i.exec(value.trim())
  if (!match) return undefined

  const amount = Number(match[2])
  if (!Number.isFinite(amount)) return undefined
  const multiplier = SIZE_UNITS[(match[3] ?? 'b').toLowerCase()] ?? 1
  const op = (match[1] ?? '=') as Comparison | '='
  return { op: op === '=' ? 'gte' : op, value: Math.round(amount * multiplier) }
}

function parseModified(value: string, now: number): ModifiedFilter | undefined {
  const relative = /^(<=|>=|<|>)?\s*(\d+)\s*(d|w|m|y)$/i.exec(value.trim())
  if (relative) {
    const amount = Number(relative[2])
    const unitDays = { d: 1, w: 7, m: 30, y: 365 }[
      (relative[3] ?? 'd').toLowerCase() as 'd' | 'w' | 'm' | 'y'
    ]
    const requested = relative[1] ?? '<'
    const at = now - amount * unitDays * 86_400_000

    // For relative filters, "modified:<7d" means "within seven days".
    const op: Comparison =
      requested === '<' || requested === '<='
        ? 'gte'
        : requested === '>' || requested === '>='
          ? 'lt'
          : 'gte'
    return { op, at }
  }

  if (!/^(<=|>=|<|>)?\s*\d{4}-\d{2}-\d{2}$/.test(value.trim())) return undefined
  const match = /^(<=|>=|<|>)?\s*(\d{4}-\d{2}-\d{2})$/.exec(value.trim())
  if (!match) return undefined
  const at = Date.parse(`${match[2]}T00:00:00`)
  if (!Number.isFinite(at)) return undefined

  const requested = match[1]
  const op: Comparison =
    requested === '>' ? 'gt' : requested === '>=' ? 'gte' : requested === '<=' ? 'lte' : 'lt'
  return { op, at }
}

export function matchesComparison(actual: number, filter: NumericFilter | ModifiedFilter): boolean {
  const expected = 'at' in filter ? filter.at : filter.value
  switch (filter.op) {
    case 'lt':
      return actual < expected
    case 'lte':
      return actual <= expected
    case 'gt':
      return actual > expected
    case 'gte':
      return actual >= expected
  }
}

export function extensionMatchesType(extension: string, type: TypeFilter): boolean {
  return EXTENSION_GROUPS[type].includes(extension)
}

/**
 * Build the only constructed `MATCH` string. All operators remain inside a
 * quoted phrase; bound values are never interpolated anywhere else.
 */
export function ftsPhrase(token: string): string {
  if (!token) return ''
  if (token.includes('\0')) throw new Error('NUL in query')
  const bounded = [...token].slice(0, 512).join('')
  return `"${bounded.replaceAll('"', '""')}"`
}

export function ftsQuery(tokens: string[]): string {
  return tokens.map(ftsPhrase).filter(Boolean).join(' AND ')
}
