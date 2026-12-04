import Database from 'better-sqlite3'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const SCHEMA_VERSION = 1

/**
 * Open the index database and apply the v1 schema when needed.
 *
 * The indexer is the only writer. The search worker will open a separate
 * read-mostly connection in M2; SQLite WAL keeps readers and the writer from
 * blocking each other.
 */
export function openDb(filename: string): Database.Database {
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  }

  const db = new Database(filename)

  try {
    if (filename !== ':memory:') {
      // The index contains paths and local metadata. Keep it private even when
      // the process umask is permissive.
      chmodSync(filename, 0o600)
    }

    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 5000')
    db.pragma('temp_store = MEMORY')
    db.pragma('cache_size = -65536')

    if (filename !== ':memory:') {
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('wal_autocheckpoint = 1000')
    }

    migrate(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function migrate(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true }) as number

  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Index schema ${version} is newer than this build (${SCHEMA_VERSION}). ` +
        'Update Capplet before opening this index.'
    )
  }

  if (version === SCHEMA_VERSION) return

  if (version === 0) {
    // Adopt a database created by the schema spike instead of trying to run
    // CREATE TABLE over it. A fresh index has no core tables yet.
    const core = db
      .prepare(
        `SELECT count(*) AS count
           FROM sqlite_master
          WHERE type = 'table' AND name IN ('roots', 'dirs', 'files')`
      )
      .get() as { count: number }

    if (core.count === 3) {
      db.pragma(`user_version = ${SCHEMA_VERSION}`)
      return
    }

    const schema = readSchema()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(schema)
      db.pragma(`user_version = ${SCHEMA_VERSION}`)
      db.prepare(
        `INSERT INTO meta(meta_key, meta_value) VALUES ('schema_version', ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value`
      ).run(String(SCHEMA_VERSION))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

function readSchema(): string {
  const candidates = [
    process.env.CAPPLET_SCHEMA,
    typeof __dirname === 'string' ? join(__dirname, 'schema.sql') : undefined,
    join(process.cwd(), 'src/main/db/schema.sql'),
    join(process.cwd(), 'out/main/schema.sql'),
    join(process.cwd(), 'schema.sql')
  ].filter((candidate): candidate is string => Boolean(candidate))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }

  throw new Error(
    `Could not find schema.sql. Looked in:\n${candidates.map((p) => `  - ${p}`).join('\n')}`
  )
}
