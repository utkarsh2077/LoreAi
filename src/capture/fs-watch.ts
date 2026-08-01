import fs from "node:fs";
import path from "node:path";

export type WatchHandler = (changedPaths: string[]) => void | Promise<void>;

const IGNORE = new Set([
  ".git",
  ".lore",
  "node_modules",
  "dist",
  ".next",
  "coverage",
  ".turbo",
]);

/**
 * Debounced recursive filesystem watcher for live diff attribution.
 * Collects changed paths and flushes to `onChange` after `debounceMs`.
 */
export function watchProjectFiles(
  projectRoot: string,
  onChange: WatchHandler,
  opts: { debounceMs?: number } = {}
): { close: () => void } {
  const debounceMs = opts.debounceMs ?? 750;
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  const watchers: fs.FSWatcher[] = [];

  const flush = () => {
    timer = null;
    if (closed || pending.size === 0) return;
    const batch = [...pending];
    pending.clear();
    Promise.resolve(onChange(batch)).catch((err) => {
      console.error(
        "[lore] fs watch handler error:",
        err instanceof Error ? err.message : err
      );
    });
  };

  const schedule = (rel: string) => {
    if (closed) return;
    pending.add(rel);
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  };

  const watchDir = (dir: string) => {
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(dir, { persistent: true }, (event, filename) => {
        if (!filename) return;
        const name = filename.toString();
        if (IGNORE.has(name) || name.startsWith(".git")) return;
        const full = path.join(dir, name);
        const rel = path.relative(projectRoot, full).split(path.sep).join("/");

        let isDir = false;
        try {
          isDir = fs.statSync(full).isDirectory();
        } catch {
          // deleted — still report the path
          schedule(rel);
          return;
        }

        if (isDir) {
          if (!watchers.some((w) => (w as { __loreDir?: string }).__loreDir === full)) {
            watchDir(full);
          }
          return;
        }
        schedule(rel);
        void event;
      });
      (watcher as { __loreDir?: string }).__loreDir = dir;
      watcher.on("error", () => {
        /* ignore transient watch errors */
      });
      watchers.push(watcher);
    } catch {
      return;
    }

    // Seed child dirs (non-recursive fs.watch on linux is per-directory).
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (IGNORE.has(ent.name) || ent.name.startsWith(".git")) continue;
      watchDir(path.join(dir, ent.name));
    }
  };

  watchDir(projectRoot);

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
      watchers.length = 0;
    },
  };
}
