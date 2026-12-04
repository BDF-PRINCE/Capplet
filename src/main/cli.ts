import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { QUERY_TAGS, hasHelpTag } from '../shared/tags'
import { searchIndex } from './search/engine'
import { parseQuery, QUERY_TAG_HELP } from './search/query-parser'
import { loadSettings } from './settings'

export type CliMode = 'gui' | 'help' | 'search' | 'status' | 'explain' | 'diagnose-dupes'

export interface CliInvocation {
  mode: CliMode
  /** `--toggle` asks a running launcher to show or hide. */
  toggle: boolean
  /** Query text, tags included. Only meaningful in `search` mode. */
  query: string
  /** Extra positional args for subcommands (explain needs query+path, bench/diagnose-dupes may take flags) */
  args: string[]
}

/** Tags and words only; the Electron executable and app path are skipped. */
export function parseCliArgs(argv: string[]): CliInvocation {
  const args = argv.slice(process.defaultApp ? 2 : 1)
  let toggle = false
  let usage = false
  const words: string[] = []
  const positional: string[] = []

  for (const arg of args) {
    if (arg === '--toggle') {
      toggle = true
      continue
    }
    if (arg === '--show') continue
    if (arg === '-h' || arg === '--help') {
      usage = true
      continue
    }
    // Electron and Chromium switches such as --remote-debugging-port are not
    // search words; `capplet -file x` still keeps its single-dash tag.
    if (arg.startsWith('--')) continue
    // Check for subcommands
    if (positional.length === 0 && (arg === 'status' || arg === 'explain' || arg === 'diagnose-dupes')) {
      positional.push(arg)
      continue
    }
    if (positional.length === 1 && (positional[0] === 'explain' || positional[0] === 'diagnose-dupes')) {
      positional.push(arg)
      continue
    }
    if (positional.length === 2 && positional[0] === 'explain') {
      positional.push(arg)
      continue
    }
    words.push(arg)
  }

  const query = words.join(' ').trim()
  if (usage || hasHelpTag(query)) return { mode: 'help', toggle, query, args: [] }
  // Subcommands. For explain: args[0]=query, args[1]=path.
  if (positional[0] === 'explain') {
    return { mode: 'explain', toggle, query: positional[1] ?? query, args: [positional[1] ?? '', positional[2] ?? ''] }
  }
  if (positional[0] === 'diagnose-dupes') {
    return { mode: 'diagnose-dupes', toggle, query, args: positional.slice(1) }
  }
  if (positional[0] === 'status') {
    return { mode: 'status', toggle, query, args: positional.slice(1) }
  }
  if (query) return { mode: 'search', toggle, query, args: [] }
  return { mode: 'gui', toggle, query, args: [] }
}

export function usageText(): string {
  const lines = [
    'Capplet — fast local file search.',
    '',
    'Usage:',
    '  capplet                 open the launcher',
    '  capplet --toggle        show or hide a running launcher',
    '  capplet --show          show a running launcher',
    '  capplet -file invoice   search files and print their paths',
    '  capplet -app firefox    search applications only',
    '  capplet -dir projects   search folders only',
    '',
    'Commands (Phase 0):',
    '  capplet status          show roots, entry count, last scan time, etc.',
    '  capplet explain <q> <path>  print ranking details for a specific result',
    '  capplet diagnose-dupes  group duplicates by basename and show causes',
    '',
    'Tags:',
    QUERY_TAG_HELP,
    '',
    'Search prints one path per line and exits with 1 when nothing matched.',
    '',
    'Hyprland: bind the launcher to a key in ~/.config/hypr/custom/keybinds.lua,',
    'for example `bind = CTRL SHIFT, Space, exec, /path/to/capplet --toggle`.',
    'Compositors often run commands with a bare PATH, so spell out the path.'
  ]
  return lines.join('\n')
}

/**
 * Run a search against the existing index without starting the launcher.
 *
 * The GUI instance keeps the index open for writing, so this opens the
 * database read-only: SQLite readers and the single writer coexist under WAL.
 */
export function runCliSearch(query: string, userData: string): number {
  const dbPath = join(userData, 'index.db')
  if (!existsSync(dbPath)) {
    console.error('Capplet has no index yet. Open `capplet` once and add a folder.')
    return 1
  }

  const parsed = parseQuery(query)
  if (parsed.tokens.length === 0) {
    console.error(`Nothing to search for. ${describeFilters(parsed.filters)}`)
    console.error('Example: capplet -app firefox')
    return 1
  }

  let db: Database.Database
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    db.pragma('busy_timeout = 2000')
  } catch (error) {
    console.error(
      `Could not read the index: ${error instanceof Error ? error.message : String(error)}`
    )
    return 1
  }

  try {
    const settings = loadSettings(userData)
    const response = searchIndex(db, query, { limit: settings.resultLimit })
    if (response.results.length === 0) {
      console.error(response.notice ?? 'No match.')
      return 1
    }

    for (const hit of response.results) {
      console.log(hit.path)
    }
    return 0
  } catch (error) {
    console.error(
      `Search failed: ${error instanceof Error ? error.message : String(error)}`
    )
    return 1
  } finally {
    db.close()
  }
}

function openReadOnlyDb(userData: string): Database.Database | null {
  const dbPath = join(userData, 'index.db')
  if (!existsSync(dbPath)) return null
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    db.pragma('busy_timeout = 2000')
    return db
  } catch {
    return null
  }
}

export function runCliStatus(userData: string): number {
  const db = openReadOnlyDb(userData)
  if (!db) {
    console.error('Capplet has no index yet. Open `capplet` once and add a folder.')
    return 1
  }
  try {
    const roots = db.prepare('SELECT id, path, enabled, last_scan_at FROM roots ORDER BY id').all() as Array<any>
    const files = db.prepare('SELECT COUNT(*) as c FROM files').get() as any
    const dirs = db.prepare('SELECT COUNT(*) as c FROM dirs').get() as any
    const errors = db.prepare('SELECT COUNT(*) as c FROM scan_errors').get() as any
    const meta = db.prepare('SELECT meta_key, meta_value FROM meta').all() as Array<any>
    console.log('Capplet status')
    console.log(`Index: ${join(userData, 'index.db')}`)
    console.log(`Entries: files=${files?.c ?? 0} dirs=${dirs?.c ?? 0}`)
    console.log(`Scan errors: ${errors?.c ?? 0}`)
    console.log('Roots:')
    for (const r of roots) {
      const last = r.last_scan_at ? new Date(r.last_scan_at).toISOString() : 'never'
      console.log(`  [${r.enabled ? 'on' : 'off'}] ${r.path} (last_scan: ${last})`)
    }
    if (meta.length) {
      console.log('Meta:')
      for (const m of meta) console.log(`  ${m.meta_key}=${m.meta_value}`)
    }
    return 0
  } catch (e) {
    console.error(`status failed: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  } finally {
    db.close()
  }
}

export function runCliExplain(query: string, targetPath: string, userData: string): number {
  if (!targetPath) {
    console.error('Usage: capplet explain <query> <path>')
    return 1
  }
  const db = openReadOnlyDb(userData)
  if (!db) {
    console.error('Capplet has no index yet. Open `capplet` once and add a folder.')
    return 1
  }
  try {
    const settings = loadSettings(userData)
    const response = searchIndex(db, query, { limit: Math.max(settings.resultLimit, 200) })
    const hit = response.results.find((h) => h.path === targetPath) || (response.best?.path === targetPath ? response.best : null)
    if (!hit) {
      // try to find by endsWith
      const hit2 = response.results.find((h) => h.path.endsWith(targetPath) || targetPath.endsWith(h.path.split('/').pop() || ''))
      if (!hit2) {
        console.error(`Path not found in results for query "${query}": ${targetPath}`)
        console.error(`Top results:`)
        for (const r of response.results.slice(0, 10)) console.error(`  ${r.path}`)
        return 1
      }
      console.log(JSON.stringify(hit2.explain ?? { path: hit2.path, rawScore: hit2.rawScore }, null, 2))
      return 0
    }
    console.log(JSON.stringify(hit.explain ?? { path: hit.path, rawScore: hit.rawScore }, null, 2))
    return 0
  } catch (e) {
    console.error(`explain failed: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  } finally {
    db.close()
  }
}

export function runCliDiagnoseDupes(userData: string): number {
  const db = openReadOnlyDb(userData)
  if (!db) {
    console.error('Capplet has no index yet. Open `capplet` once and add a folder.')
    return 1
  }
  try {
    const rows = db.prepare(`
      SELECT f.name, f.id as file_id, f.dir_id, f.dev, f.ino, d.root_id, r.path as root_path
      FROM files f
      JOIN dirs d ON d.id = f.dir_id
      JOIN roots r ON r.id = d.root_id
      ORDER BY f.name
    `).all() as Array<any>
    const groups = new Map<string, Array<any>>()
    for (const r of rows) {
      const key = r.name
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(r)
    }
    let found = 0
    for (const [name, list] of groups) {
      if (list.length > 1) {
        found++
        console.log(`\n=== ${name} (${list.length} entries) ===`)
        for (const item of list) {
          console.log(`  root=${item.root_path} dev=${item.dev} ino=${item.ino} file_id=${item.file_id} dir_id=${item.dir_id}`)
        }
      }
    }
    if (found === 0) {
      console.log('No duplicate basenames found.')
    }
    console.log(`\nTotal duplicate groups: ${found}`)
    return 0
  } catch (e) {
    console.error(`diagnose-dupes failed: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  } finally {
    db.close()
  }
}

function describeFilters(filters: ReturnType<typeof parseQuery>['filters']): string {
  const active: string[] = []
  if (filters.app) active.push(QUERY_TAGS[0]?.flag ?? '-app')
  if (filters.kind === 'directory') active.push('-dir')
  if (filters.kind === 'file' && !filters.app) active.push('-file')
  if (active.length === 0) return 'Add words to search for.'
  return `Add words to search for, for example: capplet ${active.join(' ')} firefox`
}
