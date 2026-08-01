import type Database from "better-sqlite3";
import crypto from "node:crypto";
import type { EdgeRelation, LoreEdge, LoreNode, NodeKind } from "../types.js";

interface NodeRow {
  id: string;
  ts: number;
  kind: string;
  platform: string;
  session_id: string | null;
  title: string;
  reasoning: string | null;
  diff: string | null;
  files: string;
  meta: string;
}

/** Relations that form a reasoning thread (not membership or pure time). */
export const CAUSAL_RELATIONS: EdgeRelation[] = [
  "causes",
  "supersedes",
  "reverts",
];

/** Relations walked for "what happened around this node" including time order. */
export const THREAD_RELATIONS: EdgeRelation[] = [
  "causes",
  "follows",
  "supersedes",
  "reverts",
];

function rowToNode(r: NodeRow): LoreNode {
  return {
    id: r.id,
    ts: r.ts,
    kind: r.kind as LoreNode["kind"],
    platform: r.platform as LoreNode["platform"],
    sessionId: r.session_id,
    title: r.title,
    reasoning: r.reasoning,
    diff: r.diff,
    files: JSON.parse(r.files),
    meta: JSON.parse(r.meta),
  };
}

export class LoreGraph {
  constructor(private db: Database.Database) {}

  newId(): string {
    return crypto.randomBytes(8).toString("hex");
  }

  insertNode(node: Omit<LoreNode, "id"> & { id?: string }): LoreNode {
    const id = node.id ?? this.newId();
    this.db
      .prepare(
        `INSERT INTO nodes (id, ts, kind, platform, session_id, title, reasoning, diff, files, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        node.ts,
        node.kind,
        node.platform,
        node.sessionId,
        node.title,
        node.reasoning,
        node.diff,
        JSON.stringify(node.files),
        JSON.stringify(node.meta)
      );
    this.syncNodeFiles(id, node.files);
    this.touchMutation();
    return { ...node, id };
  }

  attachDiff(id: string, diff: string, files: string[]): void {
    this.db
      .prepare(`UPDATE nodes SET diff = ?, files = ? WHERE id = ?`)
      .run(diff, JSON.stringify(files), id);
    this.syncNodeFiles(id, files);
    this.touchMutation();
  }

  setKind(id: string, kind: NodeKind): boolean {
    const node = this.getNode(id);
    if (!node) return false;
    this.db.prepare(`UPDATE nodes SET kind = ? WHERE id = ?`).run(kind, id);
    this.touchMutation();
    return true;
  }

  insertEdge(src: string, dst: string, relation: EdgeRelation): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO edges (src, dst, relation) VALUES (?, ?, ?)`
      )
      .run(src, dst, relation);
    this.touchMutation();
  }

  getNode(id: string): LoreNode | null {
    const r = this.db
      .prepare(`SELECT * FROM nodes WHERE id = ?`)
      .get(id) as NodeRow | undefined;
    return r ? rowToNode(r) : null;
  }

  /** Most recent nodes, newest first. */
  recentNodes(limit = 50, kind?: NodeKind): LoreNode[] {
    const rows = (
      kind
        ? this.db
            .prepare(`SELECT * FROM nodes WHERE kind = ? ORDER BY ts DESC LIMIT ?`)
            .all(kind, limit)
        : this.db
            .prepare(`SELECT * FROM nodes ORDER BY ts DESC LIMIT ?`)
            .all(limit)
    ) as NodeRow[];
    return rows.map(rowToNode);
  }

  allNodes(): LoreNode[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes ORDER BY ts ASC`)
      .all() as NodeRow[];
    return rows.map(rowToNode);
  }

  nodesBySession(sessionId: string): LoreNode[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE session_id = ? ORDER BY ts ASC`)
      .all(sessionId) as NodeRow[];
    return rows.map(rowToNode);
  }

  edgesFrom(id: string, relations?: EdgeRelation[]): LoreEdge[] {
    if (!relations?.length) {
      return this.db
        .prepare(`SELECT src, dst, relation FROM edges WHERE src = ?`)
        .all(id) as LoreEdge[];
    }
    const placeholders = relations.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT src, dst, relation FROM edges WHERE src = ? AND relation IN (${placeholders})`
      )
      .all(id, ...relations) as LoreEdge[];
  }

  edgesTo(id: string, relations?: EdgeRelation[]): LoreEdge[] {
    if (!relations?.length) {
      return this.db
        .prepare(`SELECT src, dst, relation FROM edges WHERE dst = ?`)
        .all(id) as LoreEdge[];
    }
    const placeholders = relations.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT src, dst, relation FROM edges WHERE dst = ? AND relation IN (${placeholders})`
      )
      .all(id, ...relations) as LoreEdge[];
  }

  /** Full-text search over titles, reasoning and file paths. */
  search(query: string, limit = 20): LoreNode[] {
    const terms = query
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((t) => t.length > 1)
      .map((t) => `"${t}"*`);
    if (terms.length === 0) return [];
    const match = terms.join(" OR ");
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes_fts f
         JOIN nodes n ON n.rowid = f.rowid
         WHERE nodes_fts MATCH ?
         ORDER BY bm25(nodes_fts) LIMIT ?`
      )
      .all(match, limit) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Exact file-path lookup via node_files index. Falls back to normalized
   * suffix match when an exact path is not stored.
   */
  nodesTouchingFile(filePath: string, limit = 20): LoreNode[] {
    const normalized = filePath.replace(/^\.\//, "").replace(/\\/g, "/");
    const exact = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         JOIN node_files nf ON nf.node_id = n.id
         WHERE nf.path = ? OR nf.path = ?
         ORDER BY n.ts DESC LIMIT ?`
      )
      .all(normalized, filePath, limit) as NodeRow[];
    if (exact.length) return exact.map(rowToNode);

    // Suffix match for basename or partial path (still exact path segments).
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         JOIN node_files nf ON nf.node_id = n.id
         WHERE nf.path = ? OR nf.path LIKE ? OR nf.path LIKE ?
         ORDER BY n.ts DESC LIMIT ?`
      )
      .all(
        normalized,
        `%/${normalized}`,
        normalized.includes("/") ? normalized : `%/${normalized}`,
        limit
      ) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Walk the reasoning thread around a node.
   * By default skips `part_of` (membership) so session containers do not
   * pollute causal chains. Includes `follows` for temporal context plus
   * true causal relations (`causes` / `supersedes` / `reverts`).
   */
  thread(
    id: string,
    depth = 5,
    relations: EdgeRelation[] = THREAD_RELATIONS
  ): { ancestors: LoreNode[]; node: LoreNode | null; descendants: LoreNode[] } {
    const node = this.getNode(id);
    if (!node) return { ancestors: [], node: null, descendants: [] };

    const walk = (start: string, dir: "up" | "down"): LoreNode[] => {
      const out: LoreNode[] = [];
      const seen = new Set<string>([start]);
      let frontier = [start];
      for (let d = 0; d < depth && frontier.length; d++) {
        const next: string[] = [];
        for (const cur of frontier) {
          const edges =
            dir === "up"
              ? this.edgesTo(cur, relations)
              : this.edgesFrom(cur, relations);
          for (const e of edges) {
            const other = dir === "up" ? e.src : e.dst;
            if (seen.has(other)) continue;
            seen.add(other);
            const n = this.getNode(other);
            if (n) {
              out.push(n);
              next.push(other);
            }
          }
        }
        frontier = next;
      }
      return out.sort((a, b) => a.ts - b.ts);
    };

    return { ancestors: walk(id, "up"), node, descendants: walk(id, "down") };
  }

  /** Causal-only walk (no follows / part_of). */
  causalThread(id: string, depth = 5) {
    return this.thread(id, depth, CAUSAL_RELATIONS);
  }

  counts(): { nodes: number; edges: number; sessions: number; platforms: string[] } {
    const nodes = (this.db.prepare(`SELECT COUNT(*) c FROM nodes`).get() as { c: number }).c;
    const edges = (this.db.prepare(`SELECT COUNT(*) c FROM edges`).get() as { c: number }).c;
    const sessions = (
      this.db
        .prepare(`SELECT COUNT(DISTINCT session_id) c FROM nodes WHERE session_id IS NOT NULL`)
        .get() as { c: number }
    ).c;
    const platforms = (
      this.db.prepare(`SELECT DISTINCT platform p FROM nodes`).all() as { p: string }[]
    ).map((r) => r.p);
    return { nodes, edges, sessions, platforms };
  }

  /** Content fingerprint for brief cache invalidation. */
  contentHash(): string {
    const explicit = this.db
      .prepare(
        `SELECT id || '|' || kind || '|' || title || '|' || IFNULL(reasoning,'') || '|' || IFNULL(diff,'') || '|' || files AS payload
         FROM nodes ORDER BY id`
      )
      .all() as { payload: string }[];
    const h = crypto.createHash("sha256");
    for (const r of explicit) h.update(r.payload);
    h.update(`|edges:${this.counts().edges}`);
    return h.digest("hex").slice(0, 24);
  }

  touchMutation(): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES ('graph-mutated-at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(String(Date.now()));
  }

  // -- key/value meta (capture cursors, cached brief) ----------------------

  getMeta(key: string): string | null {
    const r = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return r?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  private syncNodeFiles(nodeId: string, files: string[]): void {
    this.db.prepare(`DELETE FROM node_files WHERE node_id = ?`).run(nodeId);
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO node_files (node_id, path) VALUES (?, ?)`
    );
    for (const f of files) {
      if (typeof f === "string" && f.trim()) {
        ins.run(nodeId, f.replace(/\\/g, "/"));
      }
    }
  }
}
