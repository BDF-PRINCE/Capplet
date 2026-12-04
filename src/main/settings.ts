import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { AppSettings } from '../shared/types'

const rootSchema = z.object({
  path: z.string().trim().min(1),
  enabled: z.boolean().optional(),
  caseSensitive: z.boolean().optional()
})

export const storedSettingsSchema = z
  .object({
    version: z.literal(1).optional(),
    roots: z.array(rootSchema).optional(),
    excludes: z.array(z.string()).optional(),
    hotkey: z.string().optional(),
    launchAtLogin: z.boolean().optional(),
    hideOnBlur: z.boolean().optional(),
    resultLimit: z.number().optional(),
    respectGitignore: z.boolean().optional(),
    smartExclusions: z.boolean().optional()
  })
  .passthrough()

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  roots: [],
  excludes: [],
  hotkey: 'CommandOrControl+Shift+Space',
  launchAtLogin: false,
  hideOnBlur: false,
  resultLimit: 50,
  respectGitignore: true,
  smartExclusions: true
}

export function settingsPath(userData: string): string {
  return join(userData, 'settings.json')
}

export function loadSettings(userData: string): AppSettings {
  const filename = settingsPath(userData)
  if (!existsSync(filename)) return cloneDefaults()

  try {
    const raw = JSON.parse(readFileSync(filename, 'utf8')) as unknown
    const parsed = storedSettingsSchema.safeParse(raw)
    if (!parsed.success) return cloneDefaults()
    return normalizeSettings(parsed.data)
  } catch {
    return cloneDefaults()
  }
}

export function saveSettings(userData: string, input: AppSettings): AppSettings {
  const settings = normalizeSettings(input)
  const filename = settingsPath(userData)
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.tmp-${process.pid}`

  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temporary, 0o600)
  renameSync(temporary, filename)
  chmodSync(filename, 0o600)
  return settings
}

export function normalizeSettings(input: Partial<AppSettings> | z.infer<typeof storedSettingsSchema>): AppSettings {
  const roots = (input.roots ?? [])
    .filter((root) => typeof root.path === 'string' && root.path.trim().length > 0)
    .map((root) => ({
      path: root.path.trim(),
      enabled: root.enabled ?? true,
      ...(root.caseSensitive === undefined ? {} : { caseSensitive: root.caseSensitive })
    }))

  const seen = new Set<string>()
  const uniqueRoots = roots.filter((root) => {
    if (seen.has(root.path)) return false
    seen.add(root.path)
    return true
  })

  return {
    version: 1,
    roots: uniqueRoots,
    excludes: (input.excludes ?? [])
      .map((pattern) => pattern.trim())
      .filter(Boolean)
      .slice(0, 200),
    hotkey: (input.hotkey?.trim() || DEFAULT_SETTINGS.hotkey).slice(0, 100),
    launchAtLogin: input.launchAtLogin ?? DEFAULT_SETTINGS.launchAtLogin,
    hideOnBlur: input.hideOnBlur ?? DEFAULT_SETTINGS.hideOnBlur,
    resultLimit: Math.max(
      1,
      Math.min(200, Math.round(input.resultLimit ?? DEFAULT_SETTINGS.resultLimit))
    ),
    respectGitignore: input.respectGitignore ?? DEFAULT_SETTINGS.respectGitignore,
    smartExclusions: input.smartExclusions ?? DEFAULT_SETTINGS.smartExclusions
  }
}

function cloneDefaults(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    roots: [],
    excludes: []
  }
}
