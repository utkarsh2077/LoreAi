import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CaptureAdapter,
  CapturedMessage,
  CapturedSession,
} from "../types.js";

/**
 * Windsurf adapter (VS Code fork / Codeium Cascade).
 *
 * Storage layout mirrors VS Code: workspaceStorage/<hash>/workspace.json
 * maps to a folder, and chat/cascade data lives in state.vscdb ItemTable
 * and/or globalStorage. Formats drift; parsing is defensive.
 */

export function windsurfUserDir(): string {
  const env = process.env.LORE_WINDSURF_DIR;
  if (env) return env;
  const home = os.homedir();
  switch (process.platform) {
    case "darwin":
      return path.join(
        home,
        "Library",
        "Application Support",
        "Windsurf",
        "User"
      );
    case "win32":
      return path.join(
        process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
        "Windsurf",
        "User"
      );
    default:
      return path.join(home, ".config", "Windsurf", "User");
  }
}

function openReadonly(file: string): Database.Database | null {
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
}

function tryJson<T>(s: unknown): T | null {
  if (typeof s !== "string") return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function workspaceStorageDirsFor(projectRoot: string): string[] {
  const wsRoot = path.join(windsurfUserDir(), "workspaceStorage");
  if (!fs.existsSync(wsRoot)) return [];
  const want = pathToFileURL(path.resolve(projectRoot))
    .href.replace(/\/$/, "")
    .toLowerCase();
  const out: string[] = [];
  for (const entry of fs.readdirSync(wsRoot)) {
    const wsJson = path.join(wsRoot, entry, "workspace.json");
    try {
      const cfg = JSON.parse(fs.readFileSync(wsJson, "utf8")) as {
        folder?: string;
      };
      if (cfg.folder && cfg.folder.replace(/\/$/, "").toLowerCase() === want) {
        out.push(path.join(wsRoot, entry));
      }
    } catch {
      /* skip */
    }
  }
  return out;
}

function extractMessages(payload: unknown): CapturedMessage[] {
  const messages: CapturedMessage[] = [];
  const visit = (node: unknown): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    const roleRaw = String(o.role ?? o.type ?? o.sender ?? "").toLowerCase();
    let role: "user" | "assistant" | null = null;
    if (["user", "human", "1"].includes(roleRaw)) role = "user";
    if (["assistant", "ai", "bot", "model", "cascade", "2"].includes(roleRaw)) {
      role = "assistant";
    }
    const text =
      (typeof o.text === "string" && o.text) ||
      (typeof o.content === "string" && o.content) ||
      (typeof o.message === "string" && o.message) ||
      "";
    if (role && text.trim()) {
      messages.push({
        role,
        text: text.trim(),
        ts: Number(o.timestamp ?? o.ts ?? o.createdAt ?? 0) || undefined,
      });
    }
    for (const v of Object.values(o)) {
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(payload);
  return messages;
}

function sessionsFromDb(db: Database.Database, prefix: string): CapturedSession[] {
  const sessions: CapturedSession[] = [];
  try {
    const rows = db
      .prepare(`SELECT key, value FROM ItemTable`)
      .all() as { key: string; value: string }[];
    for (const row of rows) {
      const key = row.key.toLowerCase();
      if (
        !key.includes("cascade") &&
        !key.includes("chat") &&
        !key.includes("conversation") &&
        !key.includes("composer")
      ) {
        continue;
      }
      const data = tryJson<unknown>(row.value);
      if (!data) continue;
      const messages = extractMessages(data);
      if (messages.length < 2) continue;
      const title =
        messages.find((m) => m.role === "user")?.text.split("\n")[0].slice(0, 120) ||
        row.key.slice(0, 120);
      const lastUpdated =
        Math.max(
          0,
          ...messages.map((m) => m.ts ?? 0),
          Number(
            (data as { lastUpdatedAt?: number; updatedAt?: number })
              .lastUpdatedAt ??
              (data as { updatedAt?: number }).updatedAt ??
              0
          )
        ) || Date.now();
      sessions.push({
        platform: "windsurf",
        sessionId: `${prefix}:${row.key}`.slice(0, 200),
        title,
        messages,
        lastUpdated,
      });
    }
  } catch {
    /* skip */
  }
  return sessions;
}

export class WindsurfAdapter implements CaptureAdapter {
  platform = "windsurf" as const;

  available(): boolean {
    return fs.existsSync(windsurfUserDir());
  }

  async capture(projectRoot: string, since: number): Promise<CapturedSession[]> {
    const map = new Map<string, CapturedSession>();

    for (const wsDir of workspaceStorageDirsFor(projectRoot)) {
      const db = openReadonly(path.join(wsDir, "state.vscdb"));
      if (!db) continue;
      try {
        for (const s of sessionsFromDb(db, path.basename(wsDir))) {
          if (s.lastUpdated > since) map.set(s.sessionId, s);
        }
      } finally {
        db.close();
      }
    }

    const globalDb = openReadonly(
      path.join(windsurfUserDir(), "globalStorage", "state.vscdb")
    );
    if (globalDb) {
      try {
        for (const s of sessionsFromDb(globalDb, "global")) {
          if (s.lastUpdated > since && !map.has(s.sessionId)) {
            map.set(s.sessionId, s);
          }
        }
      } finally {
        globalDb.close();
      }
    }

    return [...map.values()].sort((a, b) => a.lastUpdated - b.lastUpdated);
  }
}
