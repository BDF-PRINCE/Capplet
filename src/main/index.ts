import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  Menu,
  nativeImage,
  powerMonitor,
  screen,
  Tray
} from 'electron'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AppSettings } from '../shared/types'
import { parseCliArgs, runCliSearch, usageText, runCliStatus, runCliExplain, runCliDiagnoseDupes } from './cli'
import { registerIpc } from './ipc'
import { CappletService } from './service'

if (process.env.CAPPLET_USER_DATA) {
  app.setPath('userData', process.env.CAPPLET_USER_DATA)
}

app.setName('Capplet')

const waylandSession =
  process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY)

// Some Wayland compositors do not let clients position themselves or keep a
// window above others. This opt-in lets users compare against XWayland without
// changing the default for everyone.
if (
  process.env.CAPPLET_OZONE_PLATFORM === 'x11' ||
  process.env.CAPPLET_OZONE_PLATFORM === 'wayland'
) {
  app.commandLine.appendSwitch('ozone-platform', process.env.CAPPLET_OZONE_PLATFORM)
}

// Electron's global shortcuts are X11-only unless Chromium is told to use the
// XDG GlobalShortcuts portal. Wayland compositors (Hyprland, KDE, GNOME) expose
// that portal, so enabling it is what makes Ctrl+Shift+Space work there.
if (waylandSession) {
  const requested = app.commandLine.getSwitchValue('enable-features')
  const features = new Set(
    requested
      .split(',')
      .map((feature) => feature.trim())
      .filter(Boolean)
  )
  if (!features.has('GlobalShortcutsPortal')) {
    features.add('GlobalShortcutsPortal')
    app.commandLine.appendSwitch('enable-features', [...features].join(','))
  }
}

const WINDOW_WIDTH = 600
const PROMPT_AND_PADDING = 46
const ROW_HEIGHT = 28
const MAX_ROWS = 10

// 16×16 lime dot, embedded so the tray works in dev and from an unpacked build.
const TRAY_ICON = nativeImage.createFromDataURL(
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAN0lEQVR42mNgoAVY/Mz0PzZMkWaiDCGkGa8hxGrGagipmjEMGTWACgZQHI1USUhUScpUyUykAgDKE6s8CpsXFgAAAABJRU5ErkJggg=='
)

let mainWindow: BrowserWindow | null = null
let settingsWindow: BrowserWindow | null = null
let tray: Tray | null = null
let service: CappletService | null = null
let launcherRows = 0
let launcherHasFocus = false
let hideOnBlur = false
let quitting = false

const userData = app.getPath('userData')
const invocation = parseCliArgs(process.argv)

if (invocation.mode === 'help') {
  // Wait for the write to flush: help output is often piped.
  process.stdout.write(`${usageText()}\n`, () => process.exit(0))
} else if (invocation.mode === 'status') {
  app.whenReady().then(() => app.exit(runCliStatus(userData)))
} else if (invocation.mode === 'explain') {
  app.whenReady().then(() =>
    app.exit(runCliExplain(invocation.query, invocation.args[1] ?? '', userData))
  )
} else if (invocation.mode === 'diagnose-dupes') {
  app.whenReady().then(() => app.exit(runCliDiagnoseDupes(userData)))
} else if (invocation.mode === 'search') {
  // Terminal searches read the index of the running launcher and must not take
  // its single-instance lock.
  app.whenReady().then(() => {
    const code = runCliSearch(invocation.query, userData)
    process.stdout.write('', () => app.exit(code))
  })
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes('--toggle')) toggleLauncher()
    else showLauncher()
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.capplet.searcher')

    if (process.env.CAPPLET_SELFTEST === '1') {
      await runSelfTest()
      return
    }

    Menu.setApplicationMenu(null)
    console.info(
      `[capplet] session=${waylandSession ? 'wayland' : 'x11-or-other'} ` +
        `ozone=${process.env.CAPPLET_OZONE_PLATFORM ?? 'auto'}`
    )

    createLauncherWindow()

    try {
      service = new CappletService({
        userData,
        dbPath: join(userData, 'index.db'),
        getWindow: () => mainWindow,
        onSettingsChanged: (settings) => applyPreferences(settings)
      })
    } catch (error) {
      dialog.showErrorBox(
        'Capplet could not open its index',
        error instanceof Error ? error.message : String(error)
      )
      app.quit()
      return
    }

    registerIpc(
      service,
      () => mainWindow,
      openSettingsWindow,
      resizeLauncher
    )
    applyPreferences(service.getSettings())
    createTray()

    // Show immediately; the index is allowed to finish in the background.
    if (invocation.toggle && mainWindow?.isVisible()) mainWindow.hide()
    else showLauncher()
    await service.initialize()

    powerMonitor.on('resume', () => {
      void service?.reconcileAll('system resume')
    })
    powerMonitor.on('unlock-screen', () => {
      void service?.reconcileAll('screen unlock')
    })

    app.on('activate', () => showLauncher())
  })

  app.on('window-all-closed', () => {
    // Capplet stays resident in the tray. Closing a window only hides it.
  })

  app.on('before-quit', () => {
    quitting = true
    globalShortcut.unregisterAll()
    service?.close()
    service = null
    tray?.destroy()
    tray = null
  })
}

function loadRendererPage(window: BrowserWindow, kind?: 'settings'): void {
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    const url = new URL(rendererUrl)
    if (kind) url.searchParams.set('window', kind)
    void window.loadURL(url.toString())
    return
  }

  const file = join(__dirname, '../renderer/index.html')
  if (kind) void window.loadFile(file, { query: { window: kind } })
  else void window.loadFile(file)
}

function createLauncherWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) return

  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: heightForRows(launcherRows),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: true,
    show: false,
    title: 'Capplet',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  })

  mainWindow.setMenuBarVisibility(false)
  mainWindow.setAlwaysOnTop(true, 'floating')
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())

  mainWindow.on('focus', () => {
    launcherHasFocus = true
  })

  mainWindow.on('blur', () => {
    // Wayland compositors may refuse focus to a window opened by a process
    // without an activation token. In that case the window never really had
    // focus, so hiding on the resulting blur would make it invisible. Only
    // auto-hide after focus was actually acquired, and only when the user asked
    // for it: the default is to keep the launcher open until Escape.
    const hadFocus = launcherHasFocus
    launcherHasFocus = false
    if (
      hadFocus &&
      hideOnBlur &&
      !quitting &&
      process.env.CAPPLET_DISABLE_HIDE_ON_BLUR !== '1'
    ) {
      mainWindow?.hide()
    }
  })

  mainWindow.on('hide', () => {
    launcherHasFocus = false
  })

  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.once('ready-to-show', () => showLauncher())

  mainWindow.webContents.on('did-finish-load', () => {
    sendFocusSearch()
  })

  loadRendererPage(mainWindow)
}

function createSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show()
    settingsWindow.focus()
    return
  }

  settingsWindow = new BrowserWindow({
    width: 560,
    height: 620,
    frame: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    type: 'dialog',
    title: 'Capplet settings',
    autoHideMenuBar: true,
    backgroundColor: '#191919',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  settingsWindow.setMenuBarVisibility(false)
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  settingsWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  settingsWindow.once('ready-to-show', () => {
    settingsWindow?.show()
    settingsWindow?.focus()
  })
  settingsWindow.on('closed', () => {
    settingsWindow = null
  })

  loadRendererPage(settingsWindow, 'settings')
}

function openSettingsWindow(): void {
  if (service) createSettingsWindow()
}

function createTray(): void {
  try {
    tray = new Tray(TRAY_ICON)
    tray.setToolTip('Capplet — file search')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show Capplet', click: () => showLauncher() },
        { label: 'Add Folder…', click: () => void addFolderFromTray() },
        { label: 'Settings…', click: () => openSettingsWindow() },
        { type: 'separator' },
        { label: 'Rebuild Index', click: () => service?.startIndex(true) },
        { type: 'separator' },
        {
          label: 'Quit Capplet',
          click: () => {
            quitting = true
            app.quit()
          }
        }
      ])
    )
    tray.on('click', () => toggleLauncher())
  } catch (error) {
    console.warn('[capplet] tray unavailable:', error)
  }
}

async function addFolderFromTray(): Promise<void> {
  if (!service) return
  const result = await dialog.showOpenDialog({
    title: 'Add a folder to Capplet',
    properties: ['openDirectory']
  })
  const selected = result.filePaths[0]
  if (result.canceled || !selected) return

  const added = await service.addRoot(selected)
  if (!added.ok) {
    dialog.showErrorBox('Could not add folder', added.error ?? 'Unknown error')
    return
  }
  openSettingsWindow()
}

function heightForRows(rows: number): number {
  const count = Math.max(0, Math.min(MAX_ROWS, Math.round(rows)))
  return PROMPT_AND_PADDING + count * ROW_HEIGHT
}

function resizeLauncher(rows: number): void {
  const count = Math.max(0, Math.min(MAX_ROWS, Math.round(rows)))
  launcherRows = count
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.setContentSize(WINDOW_WIDTH, heightForRows(count))
}

function showLauncher(): void {
  const started = performance.now()
  if (!mainWindow || mainWindow.isDestroyed()) createLauncherWindow()
  if (!mainWindow) return

  mainWindow.setContentSize(WINDOW_WIDTH, heightForRows(launcherRows))
  centerLauncher()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  mainWindow.moveTop()
  sendFocusSearch()
  console.info(
    `[capplet] shown ${WINDOW_WIDTH}×${heightForRows(launcherRows)} ` +
      `in ${(performance.now() - started).toFixed(1)} ms`
  )
}

let lastToggleAt = 0

function toggleLauncher(): void {
  // A Wayland compositor can deliver the same key twice: once through the
  // GlobalShortcuts portal and once through a user bind for `capplet --toggle`.
  // Two toggles in one key press would cancel each other out.
  const now = performance.now()
  if (now - lastToggleAt < 250) return
  lastToggleAt = now

  if (mainWindow?.isVisible()) mainWindow.hide()
  else showLauncher()
}

function sendFocusSearch(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('app:focus-search')
  }
}

function centerLauncher(): void {
  if (!mainWindow) return

  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const area = display.workArea
  const size = mainWindow.getSize()
  const width = size[0] ?? WINDOW_WIDTH
  const height = size[1] ?? heightForRows(launcherRows)
  const x = Math.round(area.x + (area.width - width) / 2)
  const y = Math.round(area.y + (area.height - height) / 2)
  mainWindow.setPosition(x, y, false)

  console.info(
    `[capplet] display=${display.id} workArea=${area.width}×${area.height}+${area.x}+${area.y} ` +
      `target=${x},${y} actual=${mainWindow.getBounds().x},${mainWindow.getBounds().y}`
  )
}

function applyPreferences(settings: AppSettings): void {
  hideOnBlur = settings.hideOnBlur
  globalShortcut.unregisterAll()

  try {
    const registered = globalShortcut.register(settings.hotkey, () => toggleLauncher())
    if (!registered) {
      console.warn(
        `[capplet] global shortcut unavailable (${settings.hotkey}). ` +
          'Bind it in your compositor instead, for example in Hyprland: ' +
          'bind = CTRL SHIFT, Space, exec, /path/to/capplet --toggle'
      )
    } else if (waylandSession) {
      console.info(
        `[capplet] global shortcut registered through the XDG portal (${settings.hotkey}). ` +
          'If the compositor does not deliver it, bind `capplet --toggle` instead.'
      )
    }
  } catch (error) {
    console.warn(
      '[capplet] global shortcut registration failed; bind `capplet --toggle` in your compositor:',
      error
    )
  }

  try {
    app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin })
  } catch {
    // Login items are optional and unsupported on some desktops.
  }
}

async function runSelfTest(): Promise<void> {
  const root = process.env.CAPPLET_SELFTEST_ROOT
  const query = process.env.CAPPLET_SELFTEST_QUERY ?? 'invoice'
  const selfTest = new CappletService({
    userData: app.getPath('userData'),
    dbPath: join(app.getPath('userData'), 'index.db'),
    getWindow: () => null
  })

  try {
    if (root) {
      const added = await selfTest.addRoot(root)
      if (!added.ok) throw new Error(added.error ?? 'could not add the self-test root')
    }

    const deadline = Date.now() + 60_000
    let status = selfTest.getStatus()
    while (Date.now() < deadline) {
      status = selfTest.getStatus()
      if (status.state !== 'scanning' && status.state !== 'reconciling') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (status.state === 'error') throw new Error(status.message ?? 'index failed')

    const response = selfTest.search(query)
    if (!response.best) throw new Error(`no result for “${query}”`)
    console.log(
      `selftest ok: ${response.best.name} in ${response.tookMs} ms ` +
        `(${status.files.toLocaleString()} files, ${status.dirs.toLocaleString()} folders)`
    )
    selfTest.close()
    app.exit(0)
  } catch (error) {
    console.error(`selftest failed: ${error instanceof Error ? error.message : String(error)}`)
    selfTest.close()
    app.exit(1)
  }
}
