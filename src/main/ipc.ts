import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { z } from 'zod'
import type { AppSettings, OpenResult, RecentEntry } from '../shared/types'
import type { CappletService } from './service'
import {
  findIndexedEntry,
  openIndexedFile,
  openWithFileManager,
  revealIndexedFile
} from './files/actions'
import { storedSettingsSchema } from './settings'
import { createPathResolver } from './search/exact'

const queryInput = z.object({ query: z.string().max(512) })
const pathInput = z.object({
  path: z.string().min(1).max(4096).refine((value) => !value.includes('\0'))
})
const openInput = pathInput.extend({ inTerminal: z.boolean().optional() })
const addRootInput = z.object({
  path: z.string().min(1).max(4096).optional()
})
const startIndexInput = z.object({ full: z.boolean().optional() })
const resizeInput = z.object({ rows: z.number().int().min(0).max(10) })

export function registerIpc(
  service: CappletService,
  getLauncherWindow: () => BrowserWindow | null,
  openSettings: () => void,
  resizeLauncher: (rows: number) => void
): void {
  ipcMain.handle('index:status', () => service.getStatus())

  ipcMain.handle('search:query', (_event, payload: unknown) => {
    const { query } = queryInput.parse(payload)
    return service.search(query)
  })

  ipcMain.handle('settings:get', () => service.getSettings())

  ipcMain.handle('settings:set', (_event, payload: unknown) => {
    const parsed = storedSettingsSchema.parse(payload)
    return service.updateSettings(parsed as Partial<AppSettings>)
  })

  ipcMain.handle('roots:add', async (event, payload: unknown) => {
    const { path } = addRootInput.parse(payload)
    let selected = path

    if (!selected) {
      const parent = BrowserWindow.fromWebContents(event.sender)
      const result = parent
        ? await dialog.showOpenDialog(parent, {
            title: 'Add a folder to Capplet',
            properties: ['openDirectory']
          })
        : await dialog.showOpenDialog({
            title: 'Add a folder to Capplet',
            properties: ['openDirectory']
          })
      if (result.canceled || !result.filePaths[0]) {
        return { ok: false, error: 'No folder selected.' }
      }
      selected = result.filePaths[0]
    }

    return service.addRoot(selected)
  })

  ipcMain.handle('roots:remove', (_event, payload: unknown) => {
    const { path } = pathInput.parse(payload)
    return service.removeRoot(path)
  })

  ipcMain.handle('index:start', (_event, payload: unknown) => {
    const { full } = startIndexInput.parse(payload ?? {})
    service.startIndex(full ?? true)
    return { ok: true }
  })

  ipcMain.handle('app:get-recents', (): RecentEntry[] => {
    try {
      const db = service.db
      const resolveDir = createPathResolver(db)
      const rows = db
        .prepare<
          [],
          {
            id: number
            name: string
            dir_id: number
            last_open_at: number | null
            opens: number
          }
        >(
          `SELECT id, name, dir_id, last_open_at, opens
             FROM files
            WHERE last_open_at IS NOT NULL
            ORDER BY last_open_at DESC, opens DESC
            LIMIT 50`
        )
        .all()

      const seen = new Set<string>()
      const recents: RecentEntry[] = []
      for (const row of rows) {
        const parent = resolveDir(row.dir_id)
        if (!parent) continue
        const path = join(parent, row.name)
        if (seen.has(path)) continue
        seen.add(path)
        recents.push({
          path,
          name: row.name,
          parent,
          kind: 'file',
          last_open_at: row.last_open_at ?? 0,
          opens: row.opens
        })
        if (recents.length >= 8) break
      }
      return recents
    } catch {
      return []
    }
  })

  ipcMain.handle('app:open', async (event, payload: unknown): Promise<OpenResult> => {
    const { path, inTerminal } = openInput.parse(payload)
    const hide = (): void => BrowserWindow.fromWebContents(event.sender)?.hide()

    if (inTerminal) {
      const result = await openIndexedFile(service.db, path, true, { inTerminal: true })
      if (result.ok) hide()
      return result
    }

    const entry = findIndexedEntry(service.db, path)
    if (!entry) {
      return {
        ok: false,
        reason: 'not-indexed',
        message: 'That item is outside the indexed folders.'
      }
    }

    if (entry.executable) {
      return {
        ok: false,
        blocked: true,
        reason: 'executable',
        message: 'Executable not opened. Ctrl+Enter reveals it instead.'
      }
    }

    if (entry.kind === 'directory') {
      const result = await openWithFileManager(entry.path)
      if (result.ok) hide()
      return result
    }

    // Files use the desktop's default handler (never the terminal on Enter).
    const error = await shell.openPath(entry.path)
    if (error) return { ok: false, reason: 'error', message: error }
    try {
      service.db
        .prepare('UPDATE files SET opens = opens + 1, last_open_at = ? WHERE id = ?')
        .run(Date.now(), entry.id)
    } catch {
      // Usage is a ranking bonus, never a reason to fail an open.
    }
    hide()
    return { ok: true }
  })

  ipcMain.handle('app:reveal', (event, payload: unknown): OpenResult => {
    const { path } = pathInput.parse(payload)
    const result = revealIndexedFile(service.db, path)
    if (result.ok) BrowserWindow.fromWebContents(event.sender)?.hide()
    return result
  })

  ipcMain.handle('path:copy', async (event, payload: unknown) => {
    const { path } = pathInput.parse(payload)
    await writeClipboard(path)
    BrowserWindow.fromWebContents(event.sender)?.hide()
    return { ok: true as const }
  })

  ipcMain.handle('app:hide', () => {
    getLauncherWindow()?.hide()
  })

  ipcMain.handle('app:open-settings', () => {
    getLauncherWindow()?.hide()
    openSettings()
  })

  ipcMain.handle('app:resize', (_event, payload: unknown) => {
    const { rows } = resizeInput.parse(payload)
    resizeLauncher(rows)
  })
}

let clipboardOwner: ChildProcess | null = null

/**
 * Chromium's clipboard bridge can silently lose writes on some Wayland
 * compositors. Prefer the compositor's native helper when it is available and
 * fall back to Electron's clipboard on systems without it. wl-copy must stay in
 * the foreground to remain the selection owner, so it is kept alive until the
 * next copy or app exit.
 */
async function writeClipboard(text: string): Promise<void> {
  if (process.platform === 'linux' && process.env.WAYLAND_DISPLAY) {
    if (await writeWithWlCopy(text)) return
  }

  if (process.platform === 'linux' && !process.env.WAYLAND_DISPLAY) {
    for (const [command, args] of [
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']]
    ] as Array<[string, string[]]>) {
      if (await runClipboardCommand(command, args, text)) return
    }
  }

  clipboard.writeText(text)
}

function writeWithWlCopy(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn('wl-copy', ['--foreground'], {
        stdio: ['pipe', 'ignore', 'ignore']
      })
    } catch {
      resolve(false)
      return
    }

    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    child.on('error', () => finish(false))
    child.on('exit', () => finish(false))
    child.stdin?.end(text)

    setTimeout(() => {
      if (child.exitCode !== null || child.killed) return
      clipboardOwner?.kill()
      clipboardOwner = child
      finish(true)
    }, 50).unref()
  })
}

function runClipboardCommand(
  command: string,
  args: string[],
  text: string
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    try {
      const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
      child.on('error', () => finish(false))
      child.on('close', (code) => finish(code === 0))
      child.stdin?.end(text)
    } catch {
      finish(false)
    }
  })
}

app.once('will-quit', () => {
  clipboardOwner?.kill()
  clipboardOwner = null
})
