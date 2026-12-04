import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { AppSettings, IndexStatus } from '../../shared/types'

export default function SettingsApp(): ReactElement {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [excludesText, setExcludesText] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const [next, nextStatus] = await Promise.all([
      window.capplet.getSettings(),
      window.capplet.getIndexStatus()
    ])
    setSettings(next)
    setExcludesText(next.excludes.join('\n'))
    setStatus(nextStatus)
  }, [])

  useEffect(() => {
    void load()
    return window.capplet.onIndexStatus((next) => setStatus(next))
  }, [load])

  const save = async (): Promise<void> => {
    if (!settings) return
    setSaving(true)
    setMessage('')
    try {
      const next = await window.capplet.setSettings({
        ...settings,
        excludes: excludesText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      })
      setSettings(next)
      setExcludesText(next.excludes.join('\n'))
      setMessage('Saved.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save settings.')
    } finally {
      setSaving(false)
    }
  }

  const addFolder = async (): Promise<void> => {
    const result = await window.capplet.addRoot()
    if (!result.ok) {
      if (result.error && result.error !== 'No folder selected.') {
        setMessage(result.error)
      }
      return
    }
    await load()
    setMessage(`Added ${result.path ?? 'folder'}. Indexing started.`)
  }

  const removeFolder = async (path: string): Promise<void> => {
    const result = await window.capplet.removeRoot(path)
    if (!result.ok) {
      setMessage(result.error ?? 'Could not remove that folder.')
      return
    }
    await load()
    setMessage(`Removed ${path}.`)
  }

  if (!settings) {
    return <main className="settings-view settings-loading">Loading…</main>
  }

  return (
    <main className="settings-view">
      <header className="settings-head">
        <h1>Settings</h1>
        <p className="muted">
          {status
            ? `${status.files.toLocaleString()} files · ${status.dirs.toLocaleString()} folders · ${status.state}`
            : 'Reading index status…'}
        </p>
      </header>

      <section className="settings-section">
        <div className="section-title">
          <h2>Indexed folders</h2>
          <button className="button" type="button" onClick={() => void addFolder()}>
            Add folder
          </button>
        </div>
        <ul className="root-list">
          {settings.roots.length === 0 ? (
            <li className="muted">No folders indexed yet.</li>
          ) : (
            settings.roots.map((root) => (
              <li key={root.path} className="root-row">
                <span className="root-path" title={root.path}>
                  {displayPath(root.path)}
                </span>
                <button
                  className="link-button"
                  type="button"
                  onClick={() => void removeFolder(root.path)}
                >
                  Remove
                </button>
              </li>
            ))
          )}
        </ul>
      </section>

      <section className="settings-section">
        <h2>Behavior</h2>
        <label className="field">
          <span>Global shortcut</span>
          <input
            className="text-input"
            value={settings.hotkey}
            onChange={(event) =>
              setSettings({ ...settings, hotkey: event.target.value })
            }
            spellCheck={false}
          />
        </label>
        <p className="hint">
          On Wayland, bind a desktop shortcut to <code>capplet --toggle</code> if the
          global shortcut does not register.
        </p>

        <label className="check">
          <input
            type="checkbox"
            checked={settings.launchAtLogin}
            onChange={(event) =>
              setSettings({ ...settings, launchAtLogin: event.target.checked })
            }
          />
          <span>Start Capplet at login</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.respectGitignore}
            onChange={(event) =>
              setSettings({ ...settings, respectGitignore: event.target.checked })
            }
          />
          <span>Respect .gitignore files</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.smartExclusions}
            onChange={(event) =>
              setSettings({ ...settings, smartExclusions: event.target.checked })
            }
          />
          <span>Skip caches, trash and build noise</span>
        </label>
      </section>

      <section className="settings-section">
        <h2>Exclude patterns</h2>
        <textarea
          className="text-area"
          value={excludesText}
          onChange={(event) => setExcludesText(event.target.value)}
          placeholder={'One glob per line, for example:\n**/*.log\nArchive/**'}
          spellCheck={false}
        />
      </section>

      <footer className="settings-actions">
        <span className="message">{message}</span>
        <button
          className="button"
          type="button"
          onClick={() => void window.capplet.startIndex(true)}
        >
          Rebuild index
        </button>
        <button className="button primary" type="button" disabled={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </footer>
    </main>
  )
}

function displayPath(path: string): string {
  const home = '/home/'
  if (path.startsWith(home)) {
    const rest = path.slice(home.length)
    const slash = rest.indexOf('/')
    return slash < 0 ? '~' : `~/${rest.slice(slash + 1)}`
  }
  return path
}
