import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CaptureAdapter,
  CapturedMessage,
  CapturedSession,
} from "../types.js";

/**
 * Claude Code adapter.
 *
 * Claude Code writes JSONL transcripts under ~/.claude/projects/<slug>/
 * (or CLAUDE_PROJECT_DIR). Each line is a JSON object with type/user/assistant
 * messages. We map one transcript file to one CapturedSession.
 */

export function claudeProjectsDir(): string {
  const env = process.env.LORE_CLAUDE_DIR;
  if (env) return env;
  return path.join(os.homedir(), ".claude", "projects");
}

/** Encode an absolute project path the way Claude Code slugs directories. */
export function claudeProjectSlug(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  // Claude Code replaces path separators and leading slash with '-'.
  return resolved.replace(/\\/g, "/").replace(/\//g, "-");
}

function projectDirsFor(projectRoot: string): string[] {
  const root = claudeProjectsDir();
  if (!fs.existsSync(root)) return [];
  const slug = claudeProjectSlug(projectRoot);
  const candidates = [
    path.join(root, slug),
    path.join(root, slug.replace(/^-/, "")),
  ];
  // Also accept dirs whose name ends with the slug (defensive).
  try {
    for (const ent of fs.readdirSync(root)) {
      if (ent === slug || ent.endsWith(slug) || slug.endsWith(ent)) {
        candidates.push(path.join(root, ent));
      }
    }
  } catch {
    /* ignore */
  }
  return [...new Set(candidates)].filter((d) => fs.existsSync(d));
}

function parseJsonlMessages(file: string): {
  messages: CapturedMessage[];
  lastUpdated: number;
  title: string;
} | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const messages: CapturedMessage[] = [];
  let lastUpdated = 0;
  let title = "";

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts =
      Number(obj.timestamp ?? obj.ts ?? 0) ||
      (typeof obj.timestamp === "string"
        ? Date.parse(obj.timestamp)
        : 0) ||
      0;
    if (ts) lastUpdated = Math.max(lastUpdated, ts);

    const roleRaw = String(obj.role ?? obj.type ?? "").toLowerCase();
    let role: "user" | "assistant" | null = null;
    if (roleRaw === "user" || roleRaw === "human") role = "user";
    if (
      roleRaw === "assistant" ||
      roleRaw === "ai" ||
      roleRaw === "model" ||
      roleRaw === "assistant_message"
    ) {
      role = "assistant";
    }

    // Nested message shapes: { type: "user", message: { role, content } }
    const nested = obj.message as Record<string, unknown> | undefined;
    if (!role && nested) {
      const nr = String(nested.role ?? "").toLowerCase();
      if (nr === "user") role = "user";
      if (nr === "assistant") role = "assistant";
    }

    if (!role) continue;

    let text = "";
    const content = nested?.content ?? obj.content ?? obj.text;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((c) => {
          if (typeof c === "string") return c;
          if (c && typeof c === "object" && "text" in c) {
            return String((c as { text: unknown }).text ?? "");
          }
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    text = text.trim();
    if (!text) continue;

    if (!title && role === "user") title = text.split("\n")[0].slice(0, 120);
    messages.push({ role, text, ts: ts || undefined });
  }

  if (!messages.length) return null;
  const st = fs.statSync(file);
  if (!lastUpdated) lastUpdated = st.mtimeMs;
  return {
    messages,
    lastUpdated,
    title: title || path.basename(file, path.extname(file)),
  };
}

export class ClaudeCodeAdapter implements CaptureAdapter {
  platform = "claude-code" as const;

  available(): boolean {
    return fs.existsSync(claudeProjectsDir());
  }

  async capture(projectRoot: string, since: number): Promise<CapturedSession[]> {
    const sessions: CapturedSession[] = [];
    for (const dir of projectDirsFor(projectRoot)) {
      let files: string[] = [];
      try {
        files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".jsonl") || f.endsWith(".json"))
          .map((f) => path.join(dir, f));
      } catch {
        continue;
      }
      for (const file of files) {
        try {
          const st = fs.statSync(file);
          if (st.mtimeMs <= since && st.mtimeMs <= since) {
            // Still parse if mtime is old but content may have lastUpdated > since
          }
          const parsed = parseJsonlMessages(file);
          if (!parsed) continue;
          if (parsed.lastUpdated <= since) continue;
          sessions.push({
            platform: "claude-code",
            sessionId: path.basename(file),
            title: parsed.title,
            messages: parsed.messages,
            lastUpdated: parsed.lastUpdated,
          });
        } catch {
          /* skip malformed transcript */
        }
      }
    }
    return sessions.sort((a, b) => a.lastUpdated - b.lastUpdated);
  }
}
