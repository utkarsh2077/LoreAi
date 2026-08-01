import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Snapshot of what changed in the working tree / recent commits. */
export interface DiffSnapshot {
  diff: string; // unified diff text (possibly truncated)
  files: string[]; // touched file paths
  headSha: string | null;
}

export interface FileMtime {
  file: string;
  mtimeMs: number;
}

const MAX_DIFF_BYTES = 200_000;

const IGNORE_DIRS = new Set([
  ".git",
  ".lore",
  "node_modules",
  "dist",
  ".next",
  "coverage",
  ".turbo",
]);

function git(projectRoot: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function isGitRepo(projectRoot: string): boolean {
  try {
    return git(projectRoot, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

function truncate(diff: string): string {
  if (Buffer.byteLength(diff) <= MAX_DIFF_BYTES) return diff;
  return diff.slice(0, MAX_DIFF_BYTES) + "\n... [diff truncated by lore]\n";
}

/**
 * Capture what changed since a prior SHA (exclusive). If `sinceSha` is null
 * or unreachable, falls back to uncommitted changes plus the latest commit.
 * Untracked files are included (as synthetic new-file diffs) so attribution
 * works before the first commit of a new path.
 */
export function captureDiff(projectRoot: string, sinceSha: string | null): DiffSnapshot {
  if (!isGitRepo(projectRoot)) return { diff: "", files: [], headSha: null };

  let headSha: string | null = null;
  try {
    headSha = git(projectRoot, ["rev-parse", "HEAD"]).trim();
  } catch {
    /* empty repo */
  }

  const pieces: string[] = [];
  const files = new Set<string>();

  const collect = (args: string[], nameArgs: string[]) => {
    try {
      const d = git(projectRoot, args);
      if (d.trim()) {
        pieces.push(d);
        for (const f of git(projectRoot, nameArgs).split("\n")) {
          if (f.trim()) files.add(f.trim());
        }
      }
    } catch {
      /* range invalid — ignore */
    }
  };

  if (sinceSha && headSha && sinceSha !== headSha) {
    collect(
      ["diff", `${sinceSha}..${headSha}`],
      ["diff", "--name-only", `${sinceSha}..${headSha}`]
    );
  }
  // Always include uncommitted work.
  collect(["diff", "HEAD"], ["diff", "--name-only", "HEAD"]);

  // Untracked files (new paths not yet in HEAD).
  const untracked = listUntracked(projectRoot);
  for (const f of untracked) {
    files.add(f);
    const synth = syntheticNewFileDiff(projectRoot, f);
    if (synth) pieces.push(synth);
  }

  return {
    diff: truncate(pieces.join("\n")),
    files: [...files],
    headSha,
  };
}

function listUntracked(projectRoot: string): string[] {
  try {
    return git(projectRoot, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ])
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function syntheticNewFileDiff(projectRoot: string, file: string): string {
  try {
    const full = path.join(projectRoot, file);
    const body = fs.readFileSync(full, "utf8");
    const clipped =
      Buffer.byteLength(body) > 50_000
        ? body.slice(0, 50_000) + "\n... [truncated] ...\n"
        : body;
    const lines = clipped.split("\n");
    return [
      `diff --git a/${file} b/${file}`,
      `new file mode 100644`,
      `--- /dev/null`,
      `+++ b/${file}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ].join("\n");
  } catch {
    return `diff --git a/${file} b/${file}\nnew file mode 100644\n`;
  }
}

/** Unified diff for a specific set of paths (working tree vs HEAD + range). */
export function captureDiffForFiles(
  projectRoot: string,
  files: string[],
  sinceSha: string | null = null
): DiffSnapshot {
  if (!isGitRepo(projectRoot) || files.length === 0) {
    return { diff: "", files: [], headSha: null };
  }

  let headSha: string | null = null;
  try {
    headSha = git(projectRoot, ["rev-parse", "HEAD"]).trim();
  } catch {
    /* empty */
  }

  const unique = [...new Set(files.map((f) => f.replace(/^\.\//, "")))];
  const pieces: string[] = [];
  const touched = new Set<string>();

  const collect = (rangeArgs: string[]) => {
    try {
      const d = git(projectRoot, [...rangeArgs, "--", ...unique]);
      if (d.trim()) {
        pieces.push(d);
        const names = git(projectRoot, [
          "diff",
          "--name-only",
          ...rangeArgs.slice(1),
          "--",
          ...unique,
        ]);
        for (const f of names.split("\n")) {
          if (f.trim()) touched.add(f.trim());
        }
      }
    } catch {
      /* ignore */
    }
  };

  if (sinceSha && headSha && sinceSha !== headSha) {
    collect(["diff", `${sinceSha}..${headSha}`]);
  }
  collect(["diff", "HEAD"]);

  const untracked = new Set(listUntracked(projectRoot));
  for (const f of unique) {
    if (untracked.has(f)) {
      touched.add(f);
      const synth = syntheticNewFileDiff(projectRoot, f);
      if (synth) pieces.push(synth);
    } else if (!touched.has(f)) {
      // Still record the path if it exists — attribution binding matters even
      // when git has nothing to say (e.g. content identical to HEAD).
      try {
        if (fs.existsSync(path.join(projectRoot, f))) touched.add(f);
      } catch {
        /* ignore */
      }
    }
  }

  return {
    diff: truncate(pieces.join("\n")),
    files: [...touched],
    headSha,
  };
}

/**
 * Walk the project tree and return relative paths with mtimes.
 * Used to attribute file changes to exchange time windows.
 */
export function listProjectFileMtimes(projectRoot: string): FileMtime[] {
  const out: FileMtime[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith(".git")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          out.push({
            file: path.relative(projectRoot, full).split(path.sep).join("/"),
            mtimeMs: st.mtimeMs,
          });
        } catch {
          /* skip */
        }
      }
    }
  };
  walk(projectRoot);
  return out;
}

/**
 * Files whose mtime falls in (startMs, endMs]. Prefer git-tracked dirty
 * files when available so we don't attribute node_modules noise.
 */
export function filesModifiedInWindow(
  projectRoot: string,
  startMs: number,
  endMs: number,
  candidates?: string[]
): string[] {
  const mtimes = listProjectFileMtimes(projectRoot);
  const allow = candidates ? new Set(candidates) : null;
  return mtimes
    .filter((f) => {
      if (f.mtimeMs <= startMs || f.mtimeMs > endMs) return false;
      if (allow && !allow.has(f.file)) return false;
      return true;
    })
    .map((f) => f.file);
}

/** Paths mentioned in free text (simple heuristic for attribution hints). */
export function pathsMentionedInText(text: string): string[] {
  const hits = new Set<string>();
  // Paths with directories: src/foo/bar.ts
  const withDirs = text.matchAll(
    /(?:^|[\s`'"(])((?:[\w.-]+\/)+[\w.-]+\.[\w]+)(?=[\s`'"),:]|$)/g
  );
  for (const m of withDirs) hits.add(m[1]);
  // Bare filenames: payments.js, cart.ts
  const bare = text.matchAll(
    /(?:^|[\s`'"(])([\w.-]+\.[a-zA-Z][\w]*)(?=[\s`'"),:]|$)/g
  );
  for (const m of bare) {
    // Skip obvious non-code tokens
    if (!/\.(js|ts|tsx|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|css|scss|json|md|sql|vue|svelte)$/i.test(m[1])) {
      continue;
    }
    hits.add(m[1]);
  }
  return [...hits];
}

/** One-line log of recent commits, for brief generation context. */
export function recentCommits(projectRoot: string, limit = 20): string {
  if (!isGitRepo(projectRoot)) return "";
  try {
    return git(projectRoot, [
      "log",
      `--max-count=${limit}`,
      "--pretty=format:%h %ad %s",
      "--date=short",
    ]);
  } catch {
    return "";
  }
}
