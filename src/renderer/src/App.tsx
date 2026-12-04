import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import type {
  ExplainData,
  IndexStatus,
  RecentEntry,
  SearchHit
} from '../../shared/types'
import { QUERY_TAGS, hasHelpTag } from '../../shared/tags'

const RECENT_MAX = 8
const MAX_VISIBLE = 10

interface Row {
  key: string
  path: string
  name: string
  parent: string
  kind: 'file' | 'directory'
  ext: string
  hit?: SearchHit
}

export default function App(): ReactElement {
  const [query, setQuery] = useState('')
  const [recents, setRecents] = useState<RecentEntry[]>([])
  const [hits, setHits] = useState<SearchHit[]>([])
  const [selected, setSelected] = useState(0)
  const [searching, setSearching] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [debug, setDebug] = useState(false)
  const [status, setStatus] = useState<IndexStatus | null>(null)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const requestSeq = useRef(0)
  const lastRows = useRef(-1)

  const loadRecents = useCallback(async () => {
    try {
      const list = await window.capplet.getRecents()
      if (Array.isArray(list)) setRecents(list.slice(0, RECENT_MAX))
    } catch {
      setRecents([])
    }
  }, [])

  const focusSearch = useCallback(() => {
    setQuery('')
    setHits([])
    setSelected(0)
    setNotice(null)
    setSearching(false)
    void loadRecents()
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }, [loadRecents])

  useEffect(() => {
    void loadRecents()
    void window.capplet.getIndexStatus().then(setStatus).catch(() => undefined)
    inputRef.current?.focus()

    const unlisten = window.capplet.onFocusSearch(() => focusSearch())
    const unlistenStatus = window.capplet.onIndexStatus((next) => setStatus(next))
    return () => {
      unlisten()
      unlistenStatus()
    }
  }, [focusSearch, loadRecents])

  const helpMode = useMemo(() => hasHelpTag(query), [query])

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed || helpMode) {
      requestSeq.current += 1
      setHits([])
      setSearching(false)
      return
    }

    setSearching(true)
    const sequence = ++requestSeq.current
    const timer = window.setTimeout(() => {
      window.capplet
        .search(query)
        .then((response) => {
          if (sequence !== requestSeq.current) return
          setHits((response.results ?? []).slice(0, MAX_VISIBLE))
          setSelected(0)
        })
        .catch(() => {
          if (sequence !== requestSeq.current) return
          setHits([])
        })
        .finally(() => {
          if (sequence === requestSeq.current) setSearching(false)
        })
    }, 12)

    return () => window.clearTimeout(timer)
  }, [helpMode, query])

  const rows = useMemo<Row[]>(() => {
    if (helpMode) return []
    if (!query.trim()) {
      return recents.slice(0, RECENT_MAX).map((entry) => ({
        key: `recent:${entry.path}`,
        path: entry.path,
        name: entry.name,
        parent: entry.parent,
        kind: entry.kind,
        ext: extensionOf(entry.name)
      }))
    }

    return hits.slice(0, MAX_VISIBLE).map((hit) => ({
      key: `hit:${hit.path}`,
      path: hit.path,
      name: hit.name,
      parent: hit.parent,
      kind: hit.kind,
      ext: hit.ext,
      hit
    }))
  }, [helpMode, hits, query, recents])

  const noMatch =
    Boolean(query.trim()) && !helpMode && !searching && rows.length === 0 && !notice
  const shownRows = rows.slice(0, MAX_VISIBLE - (notice ? 1 : 0) - (noMatch ? 1 : 0))
  const visibleRows = helpMode
    ? QUERY_TAGS.length
    : shownRows.length + (notice ? 1 : 0) + (noMatch ? 1 : 0)

  useEffect(() => {
    const count = Math.min(MAX_VISIBLE, visibleRows)
    if (count === lastRows.current) return
    lastRows.current = count
    void window.capplet.resizeLauncher(count)
  }, [visibleRows])

  useEffect(() => {
    if (shownRows.length === 0) {
      setSelected(0)
      return
    }
    setSelected((current) => Math.min(current, shownRows.length - 1))
  }, [shownRows.length])

  const openSelected = useCallback(async (): Promise<void> => {
    const row = shownRows[selected]
    if (!row) return
    setNotice(null)
    const result = await window.capplet.open(row.path)
    if (!result.ok) {
      setNotice(result.message ?? 'Could not open that item.')
    }
  }, [shownRows, selected])

  const revealSelected = useCallback(async (): Promise<void> => {
    const row = shownRows[selected]
    if (!row) return
    setNotice(null)
    const result = await window.capplet.reveal(row.path)
    if (!result.ok) setNotice(result.message ?? 'Could not reveal that item.')
  }, [shownRows, selected])

  const copySelected = useCallback(async (): Promise<void> => {
    const row = shownRows[selected]
    if (!row) return
    setNotice(null)
    await window.capplet.copy(row.path)
  }, [shownRows, selected])

  const openSettings = useCallback((): void => {
    void window.capplet.openSettings()
  }, [])

  const move = useCallback(
    (delta: number): void => {
      if (shownRows.length === 0) return
      setSelected((current) => {
        const next = current + delta
        return Math.max(0, Math.min(shownRows.length - 1, next))
      })
    },
    [shownRows.length]
  )

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const key = event.key
    const lower = key.toLowerCase()

    if (key === 'Escape') {
      event.preventDefault()
      void window.capplet.hide()
      return
    }

    if (event.ctrlKey && key === ',') {
      event.preventDefault()
      openSettings()
      return
    }

    if (event.ctrlKey && lower === 'd') {
      event.preventDefault()
      setDebug((value) => !value)
      return
    }

    if (
      key === 'ArrowDown' ||
      (event.ctrlKey && (lower === 'n' || lower === 'j'))
    ) {
      event.preventDefault()
      move(1)
      return
    }

    if (
      key === 'ArrowUp' ||
      (event.ctrlKey && (lower === 'p' || lower === 'k'))
    ) {
      event.preventDefault()
      move(-1)
      return
    }

    if (key === 'Enter') {
      event.preventDefault()
      if (event.ctrlKey) {
        // On Ctrl+Enter, open in terminal
        const row = shownRows[selected]
        if (row) {
          setNotice(null)
          void window.capplet.open(row.path, { inTerminal: true }).then((result) => {
            if (!result.ok) setNotice(result.message ?? 'Could not open in terminal.')
          })
        }
      } else {
        void openSelected()
      }
      return
    }

    if (event.altKey && lower === 'c') {
      event.preventDefault()
      void copySelected()
    }
  }

  return (
    <div className="launcher">
      <div className="prompt">
        <span className="prompt-mark" aria-hidden="true">
          &gt;&nbsp;
        </span>
        <input
          ref={inputRef}
          className="query"
          type="text"
          role="combobox"
          aria-label="Search files"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="result-list"
          aria-activedescendant={
            shownRows.length > 0 ? `result-option-${selected}` : undefined
          }
          value={query}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          onChange={(event) => {
            setNotice(null)
            setQuery(event.target.value)
          }}
          onKeyDown={onKeyDown}
        />
      </div>

      <ul id="result-list" className="results" role="listbox" aria-label="Results">
        {helpMode
          ? QUERY_TAGS.map((tag) => (
              <li
                key={tag.flag}
                className="help-row"
                role="option"
                aria-selected="false"
                aria-disabled="true"
              >
                <span className="help-flag">{tag.flag}</span>
                <span className="help-text">{tag.description}</span>
              </li>
            ))
          : null}

        {notice && !helpMode ? (
          <li className="message-row" role="option" aria-selected="false" aria-disabled="true">
            <span className="message-text">{notice}</span>
          </li>
        ) : null}

        {shownRows.map((row, index) => (
          <li
            id={`result-option-${index}`}
            key={row.key}
            className={
              `result${index === selected ? ' selected' : ''}${debug ? ' with-debug' : ''}`
            }
            role="option"
            aria-selected={index === selected}
            onMouseEnter={() => setSelected(index)}
            onClick={() => {
              setSelected(index)
              setNotice(null)
              void window.capplet.open(row.path).then((result) => {
                if (!result.ok) setNotice(result.message ?? 'Could not open that item.')
              })
            }}
          >
            <span className="file-type" aria-hidden="true">
              {iconLabel(row)}
            </span>
            <span className="result-name">
              {row.hit ? renderHighlights(row.name, row.hit.highlights) : row.name}
            </span>
            {debug && row.hit?.explain ? (
              <span className="debug-score" title={debugTitle(row.hit.explain)}>
                {debugScores(row.hit)}
              </span>
            ) : null}
            <span className="result-path" title={row.parent}>
              {middleTruncate(row.parent, debug ? 25 : 34)}
            </span>
          </li>
        ))}

        {noMatch ? (
          <li className="message-row" role="option" aria-selected="false" aria-disabled="true">
            <span className="message-text">
              No match · {(status?.files ?? 0).toLocaleString()} files indexed · Ctrl+, to add
              folders
            </span>
          </li>
        ) : null}
      </ul>
    </div>
  )
}

function iconLabel(row: Row): string {
  if (row.kind === 'directory') return 'DIR'
  const ext = row.ext.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3)
  return ext || '·'
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1) : ''
}

function middleTruncate(value: string, max: number): string {
  if (value.length <= max) return value
  const start = Math.max(1, Math.floor(max * 0.32))
  const end = Math.max(1, max - start - 1)
  return `${value.slice(0, start)}…${value.slice(-end)}`
}

function renderHighlights(name: string, ranges: Array<[number, number]>): ReactElement {
  if (!ranges || ranges.length === 0) return <>{name}</>

  const nodes: Array<ReactElement | string> = []
  let cursor = 0
  const sorted = [...ranges]
    .filter(([start, end]) => start >= 0 && end >= start && start < name.length)
    .sort((left, right) => left[0] - right[0])

  for (let index = 0; index < sorted.length; index++) {
    const range = sorted[index]
    if (!range) continue
    const [start, end] = range
    if (start < cursor) continue
    if (start > cursor) nodes.push(name.slice(cursor, start))
    nodes.push(
      <span className="match" key={`match-${index}`}>
        {name.slice(start, Math.min(name.length, end))}
      </span>
    )
    cursor = Math.min(name.length, end)
  }

  if (cursor < name.length) nodes.push(name.slice(cursor))
  return <>{nodes}</>
}

function debugScores(hit: SearchHit): string {
  const explain = hit.explain
  if (!explain) return ''
  return [
    hit.matchKind,
    `n${Math.round(explain.nameScore)}`,
    `p${Math.round(explain.support.path)}`,
    `r${Math.round(explain.support.recency)}`,
    `u${Math.round(explain.support.usage)}`,
    `x${Math.round(explain.penalties)}`
  ].join(' ')
}

function debugTitle(explain: ExplainData): string {
  return (
    `name ${explain.nameScore} · path ${explain.support.path} · ` +
    `recency ${explain.support.recency} · usage ${explain.support.usage} · ` +
    `penalties ${explain.penalties} · raw ${Math.round(explain.rawScore)}`
  )
}
