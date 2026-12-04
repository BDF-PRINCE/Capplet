export interface QueryTag {
  flag: string
  name: string
  description: string
}

/** Tags understood by the launcher search box and by the `capplet` command. */
export const QUERY_TAGS: readonly QueryTag[] = [
  {
    flag: '-app',
    name: 'app',
    description: 'Only applications: .desktop entries, AppImages and executables'
  },
  {
    flag: '-dir',
    name: 'dir',
    description: 'Only folders'
  },
  {
    flag: '-file',
    name: 'file',
    description: 'Only files, for example .md, .txt or .config'
  },
  {
    flag: '-help',
    name: 'help',
    description: 'List these tags'
  }
]

export const TAG_NAMES: readonly string[] = QUERY_TAGS.map((tag) => tag.name)

export interface TagMatch {
  name: string
  start: number
  end: number
}

/**
 * A tag is a standalone `-word` token. `-file-name` is not a tag, so a tag
 * must be followed by whitespace or the end of the query.
 */
const TAG_PATTERN = /(^|\s)-(app|dir|file|help)(?=\s|$)/gi

export function matchQueryTags(query: string): TagMatch[] {
  const matches: TagMatch[] = []
  TAG_PATTERN.lastIndex = 0
  for (let match = TAG_PATTERN.exec(query); match; match = TAG_PATTERN.exec(query)) {
    const name = (match[2] ?? '').toLowerCase()
    if (!TAG_NAMES.includes(name)) continue
    const start = match.index + (match[1]?.length ?? 0)
    matches.push({ name, start, end: start + 1 + name.length })
  }
  return matches
}

export function hasHelpTag(query: string): boolean {
  return matchQueryTags(query).some((tag) => tag.name === 'help')
}

export function tagHelpText(): string {
  const width = Math.max(...QUERY_TAGS.map((tag) => tag.flag.length)) + 2
  return QUERY_TAGS.map((tag) => `  ${tag.flag.padEnd(width)}${tag.description}`).join('\n')
}
