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
 * Cursor adapter.
 *
 * Cursor (a VS Code fork) keeps AI chat history in SQLite files:
 *
 *  - <appdata>/Cursor/User/workspaceStorage/<hash>/workspace.json
 *      maps a storage hash to a project folder
 *  - <appdata>/Cursor/User/workspaceStorage/<hash>/state.vscdb
 *      table ItemTable: key 'composer.composerData' lists composer (chat)
 *      sessions for that workspace; legacy key
 *      'workbench.panel.aichat.view.aichat.chatdata' holds older chat tabs
 *  - <appdata>/Cursor/User/globalStorage/state.vscdb
 *      table cursorDiskKV: 'composerData:<id>' holds a composer's
 *      conversation; newer builds store each message separately under
 *      'bubbleId:<composerId>:<bubbleId>'
 *
 * All parsing is defensive: Cursor's formats are undocumented and shift
 * between releases, so unknown shapes are skipped rather than fatal.
 */

export function cursorUserDir(): string {
  const env = process.env.LORE_CURSOR_DIR; // test/dev override
  if (env) return env;
  const home = os.homedir();
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support", "Cursor", "User");
    case "win32":
      return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Cursor", "User");
    default:
      return path.join(home, ".config", "Cursor", "User");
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

/** Extract plain text from a Cursor bubble (message), tolerating shape drift. */
function bubbleText(b: Record<string, unknown>): string {
  if (typeof b.text === "string" && b.text.trim()) return b.text;
  // richText is a serialized Lexical editor state; pull out text leaves.
  const rich = tryJson<Record<string, unknown>>(b.richText) ?? (typeof b.richText === "object" ? (b.richText as Record<string, unknown>) : null);
  if (rich) {
    const parts: string[] = [];
    const walk = (n: unknown): void => {
      if (!n || typeof n !== "object") return;
      const o = n as Record<string, unknown>;
      if (typeof o.text === "string") parts.push(o.text);
      if (Array.isArray(o.children)) o.children.forEach(walk);
      if (o.root) walk(o.root);
    };
    walk(rich);
    if (parts.length) return parts.join("");
  }
  return "";
}

function bubbleRole(b: Record<string, unknown>): "user" | "assistant" {
  // type 1 = user, 2 = assistant in composer bubbles
  return b.type === 1 || b.type === "user" ? "user" : "assistant";
}

function bubbleTs(b: Record<string, unknown>): number | undefined {
  const n = Number(
    b.ts ??
      b.timestamp ??
      b.createdAt ??
      (b.timingInfo as { clientEndTime?: number } | undefined)?.clientEndTime ??
      0
  );
  return n > 0 ? n : undefined;
}

/** Find workspaceStorage dirs whose workspace.json points at projectRoot. */
function workspaceStorageDirsFor(projectRoot: string): string[] {
  const wsRoot = path.join(cursorUserDir(), "workspaceStorage");
  if (!fs.existsSync(wsRoot)) return [];
  const want = pathToFileURL(path.resolve(projectRoot)).href.replace(/\/$/, "").toLowerCase();
  const out: string[] = [];
  for (const entry of fs.readdirSync(wsRoot)) {
    const wsJson = path.join(wsRoot, entry, "workspace.json");
    try {
      const cfg = JSON.parse(fs.readFileSync(wsJson, "utf8")) as { folder?: string };
      if (cfg.folder && cfg.folder.replace(/\/$/, "").toLowerCase() === want) {
        out.push(path.join(wsRoot, entry));
      }
    } catch {
      /* not a workspace dir */
    }
  }
  return out;
}

interface ComposerHandle {
  composerId: string;
  name?: string;
  lastUpdatedAt?: number;
}

/** Composer (chat session) ids registered in a workspace's state.vscdb. */
function composersInWorkspace(wsDir: string): ComposerHandle[] {
  const db = openReadonly(path.join(wsDir, "state.vscdb"));
  if (!db) return [];
  try {
    const row = db
      .prepare(`SELECT value FROM ItemTable WHERE key = 'composer.composerData'`)
      .get() as { value: string } | undefined;
    const data = tryJson<{ allComposers?: ComposerHandle[] }>(row?.value);
    return (data?.allComposers ?? []).filter((c) => c.composerId);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Legacy aichat panel data stored per-workspace. */
function legacyChatSessions(wsDir: string): CapturedSession[] {
  const db = openReadonly(path.join(wsDir, "state.vscdb"));
  if (!db) return [];
  try {
    const row = db
      .prepare(
        `SELECT value FROM ItemTable WHERE key = 'workbench.panel.aichat.view.aichat.chatdata'`
      )
      .get() as { value: string } | undefined;
    const data = tryJson<{ tabs?: Record<string, unknown>[] }>(row?.value);
    if (!data?.tabs) return [];
    const sessions: CapturedSession[] = [];
    for (const tab of data.tabs) {
      const bubbles = Array.isArray(tab.bubbles) ? (tab.bubbles as Record<string, unknown>[]) : [];
      const messages: CapturedMessage[] = bubbles
        .map((b) => ({
          role: bubbleRole(b),
          text: bubbleText(b),
          ts: bubbleTs(b),
        }))
        .filter((m) => m.text.trim());
      if (!messages.length) continue;
      sessions.push({
        platform: "cursor",
        sessionId: String(tab.tabId ?? tab.id ?? `legacy-${sessions.length}`),
        title: String(tab.chatTitle ?? "Cursor chat").split("\n")[0].slice(0, 120),
        messages,
        lastUpdated: Number(tab.lastSendTime ?? 0) || Date.now(),
      });
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Load a composer's full conversation from global storage. */
function loadComposer(
  globalDb: Database.Database,
  handle: ComposerHandle
): CapturedSession | null {
  const row = globalDb
    .prepare(`SELECT value FROM cursorDiskKV WHERE key = ?`)
    .get(`composerData:${handle.composerId}`) as { value: string } | undefined;
  const data = tryJson<Record<string, unknown>>(row?.value);
  if (!data) return null;

  let bubbles: Record<string, unknown>[] = [];
  if (Array.isArray(data.conversation) && data.conversation.length) {
    bubbles = data.conversation as Record<string, unknown>[];
  } else if (Array.isArray(data.fullConversationHeadersOnly)) {
    // Newer builds: headers reference bubbles stored under their own keys.
    const headers = data.fullConversationHeadersOnly as { bubbleId?: string }[];
    const stmt = globalDb.prepare(`SELECT value FROM cursorDiskKV WHERE key = ?`);
    for (const h of headers) {
      if (!h.bubbleId) continue;
      const bRow = stmt.get(`bubbleId:${handle.composerId}:${h.bubbleId}`) as
        | { value: string }
        | undefined;
      const b = tryJson<Record<string, unknown>>(bRow?.value);
      if (b) bubbles.push(b);
    }
  }

  const messages: CapturedMessage[] = bubbles
    .map((b) => ({
      role: bubbleRole(b),
      text: bubbleText(b),
      ts: bubbleTs(b),
    }))
    .filter((m) => m.text.trim());
  if (!messages.length) return null;

  const lastUpdated =
    Number(data.lastUpdatedAt ?? handle.lastUpdatedAt ?? data.createdAt ?? 0) ||
    Date.now();
  const title =
    String(data.name ?? handle.name ?? "").trim() ||
    messages.find((m) => m.role === "user")?.text.split("\n")[0].slice(0, 120) ||
    "Cursor session";

  return {
    platform: "cursor",
    sessionId: handle.composerId,
    title: title.slice(0, 120),
    messages,
    lastUpdated,
  };
}

export class CursorAdapter implements CaptureAdapter {
  platform = "cursor" as const;

  available(): boolean {
    return fs.existsSync(cursorUserDir());
  }

  async capture(projectRoot: string, since: number): Promise<CapturedSession[]> {
    const sessions = new Map<string, CapturedSession>();

    const wsDirs = workspaceStorageDirsFor(projectRoot);
    const globalDb = openReadonly(
      path.join(cursorUserDir(), "globalStorage", "state.vscdb")
    );

    try {
      for (const wsDir of wsDirs) {
        // Modern composer sessions
        if (globalDb) {
          for (const handle of composersInWorkspace(wsDir)) {
            try {
              const s = loadComposer(globalDb, handle);
              if (s && s.lastUpdated > since) sessions.set(s.sessionId, s);
            } catch {
              /* skip malformed composer */
            }
          }
        }
        // Legacy aichat panel sessions
        for (const s of legacyChatSessions(wsDir)) {
          if (s.lastUpdated > since && !sessions.has(s.sessionId)) {
            sessions.set(s.sessionId, s);
          }
        }
      }
    } finally {
      globalDb?.close();
    }

    return [...sessions.values()].sort((a, b) => a.lastUpdated - b.lastUpdated);
  }
}
