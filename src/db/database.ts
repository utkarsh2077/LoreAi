import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const LORE_DIR = ".lore";
export const DB_FILE = "lore.db";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id         TEXT PRIMARY KEY,
  ts         INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  platform   TEXT NOT NULL,
  session_id TEXT,
  title      TEXT NOT NULL,
  reasoning  TEXT,
  diff       TEXT,
  files      TEXT NOT NULL DEFAULT '[]',
  meta       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_nodes_ts ON nodes(ts);
CREATE INDEX IF NOT EXISTS idx_nodes_session ON nodes(session_id);
CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);

CREATE TABLE IF NOT EXISTS edges (
  src      TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  dst      TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  PRIMARY KEY (src, dst, relation)
);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  title, reasoning, files,
  content='nodes', content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, title, reasoning, files)
  VALUES (new.rowid, new.title, new.reasoning, new.files);
END;
CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, title, reasoning, files)
  VALUES ('delete', old.rowid, old.title, old.reasoning, old.files);
END;
CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, title, reasoning, files)
  VALUES ('delete', old.rowid, old.title, old.reasoning, old.files);
  INSERT INTO nodes_fts(rowid, title, reasoning, files)
  VALUES (new.rowid, new.title, new.reasoning, new.files);
END;
`;

export function loreDir(projectRoot: string): string {
  return path.join(projectRoot, LORE_DIR);
}

export function dbPath(projectRoot: string): string {
  return path.join(loreDir(projectRoot), DB_FILE);
}

export function isInitialized(projectRoot: string): boolean {
  return fs.existsSync(dbPath(projectRoot));
}

export function openDb(projectRoot: string, create = false): Database.Database {
  const file = dbPath(projectRoot);
  if (!create && !fs.existsSync(file)) {
    throw new Error(
      `No Lore database at ${file}. Run \`lore init\` in the project root first.`
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}
