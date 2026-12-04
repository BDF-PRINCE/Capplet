-- Capplet schema v1
-- Run with foreign_keys=ON. The indexer is the only writer.
-- Paths are reconstructed from roots.path + the dirs chain + files.name.

CREATE TABLE roots (
  id               INTEGER PRIMARY KEY,
  path             TEXT NOT NULL,
  path_key         TEXT NOT NULL UNIQUE,
  enabled          INTEGER NOT NULL DEFAULT 1,
  case_sensitive   INTEGER NOT NULL DEFAULT 1,
  last_scan_at     INTEGER
);

CREATE TABLE dirs (
  id         INTEGER PRIMARY KEY,
  root_id    INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
  parent_id  INTEGER REFERENCES dirs(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  name_fold  TEXT NOT NULL,
  name_key   TEXT NOT NULL,
  depth      INTEGER NOT NULL,
  dev        INTEGER NOT NULL DEFAULT 0,
  ino        INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX dirs_parent_name
  ON dirs(parent_id, name_key) WHERE parent_id IS NOT NULL;
CREATE UNIQUE INDEX dirs_root_name
  ON dirs(root_id, name_key) WHERE parent_id IS NULL;
CREATE INDEX dirs_name_fold ON dirs(name_fold);
CREATE INDEX dirs_parent ON dirs(parent_id);
-- Scanner inode move detection: WHERE root_id = ? AND dev = ? AND ino = ?.
CREATE INDEX dirs_dev_ino ON dirs(dev, ino) WHERE ino <> 0;

CREATE TABLE files (
  id           INTEGER PRIMARY KEY,
  dir_id       INTEGER NOT NULL REFERENCES dirs(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  name_fold    TEXT NOT NULL,
  stem_fold    TEXT NOT NULL,
  compact      TEXT NOT NULL,
  name_key     TEXT NOT NULL,
  ext          TEXT NOT NULL DEFAULT '',
  size        INTEGER NOT NULL DEFAULT 0,
  mtime        INTEGER NOT NULL,
  dev          INTEGER NOT NULL DEFAULT 0,
  ino          INTEGER NOT NULL DEFAULT 0,
  opens        INTEGER NOT NULL DEFAULT 0,
  last_open_at INTEGER
);

CREATE UNIQUE INDEX files_dir_name ON files(dir_id, name_key);
CREATE INDEX files_name_fold ON files(name_fold);
CREATE INDEX files_stem_fold ON files(stem_fold);
CREATE INDEX files_compact ON files(compact);
-- Scanner inode move detection: WHERE dev = ? AND ino = ? on a root's files.
CREATE INDEX files_dev_ino ON files(dev, ino) WHERE ino <> 0;

-- detail=full is required: detail=none rejects quoted phrases longer than
-- 3 characters. Verified in bench/fts-spike.md.
CREATE VIRTUAL TABLE files_fts USING fts5(
  name_fold,
  content = 'files',
  content_rowid = 'id',
  tokenize = 'trigram',
  detail = 'full'
);

CREATE VIRTUAL TABLE dirs_fts USING fts5(
  name_fold,
  content = 'dirs',
  content_rowid = 'id',
  tokenize = 'trigram',
  detail = 'full'
);

CREATE TRIGGER files_ai AFTER INSERT ON files BEGIN
  INSERT INTO files_fts(rowid, name_fold) VALUES (new.id, new.name_fold);
END;

CREATE TRIGGER files_ad AFTER DELETE ON files BEGIN
  INSERT INTO files_fts(files_fts, rowid, name_fold)
  VALUES ('delete', old.id, old.name_fold);
END;

CREATE TRIGGER files_au AFTER UPDATE ON files
WHEN old.name_fold <> new.name_fold
BEGIN
  INSERT INTO files_fts(files_fts, rowid, name_fold)
  VALUES ('delete', old.id, old.name_fold);
  INSERT INTO files_fts(rowid, name_fold) VALUES (new.id, new.name_fold);
END;

CREATE TRIGGER dirs_ai AFTER INSERT ON dirs BEGIN
  INSERT INTO dirs_fts(rowid, name_fold) VALUES (new.id, new.name_fold);
END;

CREATE TRIGGER dirs_ad AFTER DELETE ON dirs BEGIN
  INSERT INTO dirs_fts(dirs_fts, rowid, name_fold)
  VALUES ('delete', old.id, old.name_fold);
END;

CREATE TRIGGER dirs_au AFTER UPDATE ON dirs
WHEN old.name_fold <> new.name_fold
BEGIN
  INSERT INTO dirs_fts(dirs_fts, rowid, name_fold)
  VALUES ('delete', old.id, old.name_fold);
  INSERT INTO dirs_fts(rowid, name_fold) VALUES (new.id, new.name_fold);
END;

CREATE TABLE vocab (
  id    INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  df    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE file_tokens (
  token_id INTEGER NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (token_id, file_id)
) WITHOUT ROWID;

CREATE INDEX file_tokens_file ON file_tokens(file_id);

CREATE TABLE vocab_deletes (
  delete_key TEXT NOT NULL,
  token_id   INTEGER NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  PRIMARY KEY (delete_key, token_id)
) WITHOUT ROWID;

CREATE TABLE scan_errors (
  id      INTEGER PRIMARY KEY,
  root_id INTEGER,
  path    TEXT NOT NULL,
  code    TEXT NOT NULL,
  at      INTEGER NOT NULL
);

CREATE TABLE meta (
  meta_key   TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);
