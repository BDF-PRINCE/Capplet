import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  CappletApi,
  IndexProgress,
  IndexStatus,
  OpenResult,
  RecentEntry,
  RootActionResult,
  SearchResponse
} from '../shared/types'

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

const api: CappletApi = {
  search:(query: string): Promise<SearchResponse> =>
    ipcRenderer.invoke('search:query', { query }),
  getIndexStatus: (): Promise<IndexStatus> => ipcRenderer.invoke('index:status'),
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  setSettings: (settings: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:set', settings),
  addRoot: (path?: string): Promise<RootActionResult> =>
    ipcRenderer.invoke('roots:add', { path }),
  removeRoot: (path: string): Promise<RootActionResult> =>
    ipcRenderer.invoke('roots:remove', { path }),
  startIndex: (full?: boolean) => ipcRenderer.invoke('index:start', { full: full ?? true }),
  getRecents: (): Promise<RecentEntry[]> => ipcRenderer.invoke('app:get-recents'),
  open: (path: string, opts?: { inTerminal?: boolean }): Promise<OpenResult> =>
    ipcRenderer.invoke('app:open', { path, ...opts }),
  reveal: (path: string): Promise<OpenResult> => ipcRenderer.invoke('app:reveal', { path }),
  copy: (path: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('path:copy', { path }),
  hide: () => ipcRenderer.invoke('app:hide'),
  openSettings: () => ipcRenderer.invoke('app:open-settings'),
  resizeLauncher: (rows: number) => ipcRenderer.invoke('app:resize', { rows }),
  onIndexProgress: (listener: (progress: IndexProgress) => void) =>
    subscribe('index:progress', listener),
  onIndexStatus: (listener: (status: IndexStatus) => void) =>
    subscribe('index:status', listener),
  onFocusSearch: (listener: () => void) => subscribe<void>('app:focus-search', listener)
}

contextBridge.exposeInMainWorld('capplet', api)
