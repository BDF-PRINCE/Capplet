import type Database from 'better-sqlite3'
import { dialog, shell } from 'electron'
import { realpathSync, statSync } from 'node:fs'
import { extname, dirname, relative, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { nameKey } from '../../shared/names'
import type { OpenResult } from '../../shared/types'

const EXECUTABLE_EXTENSIONS = new Set([
  'app',
  'exe',
  'bat',
  'cmd',
  'com',
  'scr',
  'msi',
  'pkg',
  'dmg',
  'sh',
  'command',
  'desktop',
  'lnk',
  'ps1',
  'vbs',
  'jar'
])

interface RootRow {
  id: number
  path: string
  case_sensitive: number
}

interface IndexedEntry {
  id: number
  kind: 'file' | 'directory'
  path: string
  realPath: string
  executable: boolean
}

function roots(db: Database.Database): RootRow[] {
  return db
    .prepare<[], RootRow>('SELECT id, path, case_sensitive FROM roots WHERE enabled = 1')
    .all()
    .sort((left, right) => right.path.length - left.path.length)
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * Resolve a path against the normalized dirs/files tree. This prevents opening
 * arbitrary filesystem paths even when the renderer is compromised.
 */
export function findIndexedEntry(
  db: Database.Database,
  inputPath: string
): IndexedEntry | null {
  if (!inputPath || inputPath.includes('\0') || inputPath.length > 4096) return null

  let realPath: string
  let stats
  try {
    realPath = realpathSync(resolve(inputPath))
    stats = statSync(realPath)
  } catch {
    return null
  }

  const root = roots(db).find((candidate) => isInside(candidate.path, realPath))
  if (!root) return null

  const caseSensitive = root.case_sensitive !== 0
  const rel = relative(root.path, realPath)
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean)
  const selectRootDir = db.prepare<[number], { id: number }>(
    'SELECT id FROM dirs WHERE root_id = ? AND parent_id IS NULL'
  )
  const selectChildDir = db.prepare<[number, string], { id: number }>(
    'SELECT id FROM dirs WHERE parent_id = ? AND name_key = ? LIMIT 1'
  )
  const selectFile = db.prepare<[number, string], { id: number }>(
    'SELECT id FROM files WHERE dir_id = ? AND name_key = ? LIMIT 1'
  )

  const rootDir = selectRootDir.get(root.id)
  if (!rootDir) return null
  if (segments.length === 0) {
    return {
      id: rootDir.id,
      kind: 'directory',
      path: root.path,
      realPath,
      executable: false
    }
  }

  let dirId = rootDir.id
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index] ?? ''
    const child = selectChildDir.get(dirId, nameKey(segment, caseSensitive))
    if (!child) return null
    dirId = child.id
  }

  const finalName = segments[segments.length - 1] ?? ''
  const finalKey = nameKey(finalName, caseSensitive)
  const file = selectFile.get(dirId, finalKey)
  const extension = extname(realPath).slice(1).toLowerCase()
  const executable =
    EXECUTABLE_EXTENSIONS.has(extension) ||
    ((stats.mode & 0o111) !== 0 && stats.isFile())

  if (file) {
    return { id: file.id, kind: 'file', path: realPath, realPath, executable }
  }

  const directory = selectChildDir.get(dirId, finalKey)
  if (directory && stats.isDirectory()) {
    return { id: directory.id, kind: 'directory', path: realPath, realPath, executable: false }
  }

  return null
}

function getDefaultTerminal(): string[] {
  // Try common terminals
  const candidates = [
    process.env.TERMINAL,
    'kitty',
    'alacritty',
    'wezterm',
    'foot',
    'gnome-terminal',
    'xfce4-terminal',
    'konsole',
    'terminator',
    'tilix',
    'xterm',
    'x-terminal-emulator'
  ].filter(Boolean) as string[]
  for (const c of candidates) {
    try {
      const res = spawnSync('which', [c])
      if (res.status === 0) return [c]
    } catch {}
  }
  return ['x-terminal-emulator']
}

function openInTerminal(targetPath: string, isDirectory: boolean): OpenResult {
  try {
    const dir = isDirectory ? targetPath : dirname(targetPath)
    const cmd = getDefaultTerminal()[0]
    if (!cmd) return { ok: false, reason: 'error', message: 'No terminal found' }
    // Each terminal takes its working directory through a different flag.
    const args = /kitty|alacritty|foot|wezterm|gnome-terminal|xfce4-terminal/.test(cmd)
      ? ['--working-directory', dir]
      : /konsole/.test(cmd)
        ? ['--workdir', dir]
        : [dir]
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref()
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: 'error', message: e instanceof Error ? e.message : String(e) }
  }
}

export function openWithFileManager(targetPath: string): Promise<OpenResult> {
  try {
    const candidates = ['nautilus', 'nemo', 'thunar', 'dolphin', 'pcmanfm', 'pcmanfm-qt', 'caja', 'peony']
    for (const candidate of candidates) {
      if (spawnSync('which', [candidate]).status === 0) {
        spawn(candidate, [targetPath], { detached: true, stdio: 'ignore' }).unref()
        return Promise.resolve({ ok: true })
      }
    }
    // No known file manager: fall back to the desktop's default handler.
    return shell.openPath(targetPath).then((error) => {
      if (error) return { ok: false, reason: 'error', message: error }
      return { ok: true }
    })
  } catch (e) {
    return Promise.resolve({ ok: false, reason: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}

export async function openIndexedFile(
  db: Database.Database,
  inputPath: string,
  confirmExecutable: boolean,
  options?: { inTerminal?: boolean }
): Promise<OpenResult> {
  const entry = findIndexedEntry(db, inputPath)
  if (!entry) {
    return {
      ok: false,
      reason: 'not-indexed',
      message: 'That file is not in the index or is outside every indexed folder.'
    }
  }

  if (entry.executable) {
    if (!confirmExecutable) {
      return {
        ok: false,
        blocked: true,
        reason: 'executable',
        message: 'This looks executable. Use “Open anyway” to confirm.'
      }
    }

    const response = await dialog.showMessageBox({
      type: 'warning',
      title: 'Open executable?',
      message: `Open “${entry.path.split(sep).pop() ?? entry.path}”?`,
      detail:
        'Executable files can run code. Capplet only opens files you explicitly confirm.',
      buttons: ['Cancel', 'Open anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (response.response !== 1) {
      return { ok: false, blocked: true, reason: 'executable', message: 'Open cancelled.' }
    }
  }

  if (options?.inTerminal) {
    const res = openInTerminal(entry.path, entry.kind === 'directory')
    if (res.ok && entry.kind === 'file') {
      try {
        db.prepare('UPDATE files SET opens = opens + 1, last_open_at = ? WHERE id = ?').run(
          Date.now(),
          entry.id
        )
      } catch {}
    }
    return res
  }

  // Directories and files both go to the file manager; never the terminal.
  if (entry.kind === 'directory') return openWithFileManager(entry.path)

  const res = await openWithFileManager(entry.path)
  if (!res.ok) {
    const error = await shell.openPath(entry.path)
    if (error) return { ok: false, reason: 'error', message: error }
  }

  if (entry.kind === 'file') {
    try {
      db.prepare('UPDATE files SET opens = opens + 1, last_open_at = ? WHERE id = ?').run(
        Date.now(),
        entry.id
      )
    } catch {
      // Usage is a ranking bonus, never a reason to fail an open.
    }
  }
  return { ok: true }
}

export function revealIndexedFile(db: Database.Database, inputPath: string): OpenResult {
  const entry = findIndexedEntry(db, inputPath)
  if (!entry) return { ok: false, reason: 'not-indexed' }

  try {
    shell.showItemInFolder(entry.path)
    return { ok: true }
  } catch {
    // Some Linux desktops do not implement org.freedesktop.FileManager1.
    // Opening the containing folder is the portable (and non-Nautilus-specific)
    // fallback.
    void shell.openPath(dirname(entry.path))
    return { ok: true }
  }
}
