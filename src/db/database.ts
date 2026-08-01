import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const LORE_DIR = ".lore";
export const DB_FILE = "lore.db";
export const SCHEMA_VERSION = 2;

const BASE_SCHEMA = `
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

const V2_NODE_FILES = `
CREATE TABLE IF NOT EXISTS node_files (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  path    TEXT NOT NULL,
  PRIMARY KEY (node_id, path)
);
CREATE INDEX IF NOT EXISTS idx_node_files_path ON node_files(path);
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

function getSchemaVersion(db: Database.Database): number {
  try {
    const r = db.prepare(`SELECT value FROM meta WHERE key = 'schema-version'`).get() as
      | { value: string }
      | undefined;
    return r ? Number(r.value) : 1;
  } catch {
    return 1;
  }
}

function setSchemaVersion(db: Database.Database, v: number): void {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES ('schema-version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(v));
}

/** Rebuild exact file index from nodes.files JSON. */
export function rebuildNodeFilesIndex(db: Database.Database): void {
  db.exec(`DELETE FROM node_files`);
  const rows = db.prepare(`SELECT id, files FROM nodes`).all() as {
    id: string;
    files: string;
  }[];
  const ins = db.prepare(
    `INSERT OR IGNORE INTO node_files (node_id, path) VALUES (?, ?)`
  );
  const tx = db.transaction(() => {
    for (const r of rows) {
      let files: string[] = [];
      try {
        files = JSON.parse(r.files);
      } catch {
        files = [];
      }
      for (const f of files) {
        if (typeof f === "string" && f.trim()) ins.run(r.id, f);
      }
    }
  });
  tx();
}

function migrate(db: Database.Database): void {
  let version = getSchemaVersion(db);

  if (version < 2) {
    db.exec(V2_NODE_FILES);
    rebuildNodeFilesIndex(db);
    version = 2;
    setSchemaVersion(db, version);
  }

  if (version < SCHEMA_VERSION) {
    setSchemaVersion(db, SCHEMA_VERSION);
  } else if (!db.prepare(`SELECT value FROM meta WHERE key = 'schema-version'`).get()) {
    setSchemaVersion(db, SCHEMA_VERSION);
  }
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
  db.exec(BASE_SCHEMA);
  // Ensure meta exists before migrate reads it.
  const hasMeta = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`)
    .get();
  if (hasMeta) {
    const ver = getSchemaVersion(db);
    if (!db.prepare(`SELECT value FROM meta WHERE key = 'schema-version'`).get()) {
      // Fresh DB after BASE_SCHEMA — apply v2 tables then stamp.
      db.exec(V2_NODE_FILES);
      setSchemaVersion(db, SCHEMA_VERSION);
    } else if (ver < SCHEMA_VERSION) {
      migrate(db);
    } else {
      // Ensure node_files exists even if version already stamped (idempotent).
      db.exec(V2_NODE_FILES);
    }
  }
  return db;
}
