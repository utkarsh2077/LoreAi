import { execFileSync } from "node:child_process";

/** Snapshot of what changed in the working tree / recent commits. */
export interface DiffSnapshot {
  diff: string; // unified diff text (possibly truncated)
  files: string[]; // touched file paths
  headSha: string | null;
}

const MAX_DIFF_BYTES = 200_000;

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

  return {
    diff: truncate(pieces.join("\n")),
    files: [...files],
    headSha,
  };
}

/** One-line log of recent commits, for brief generation context. */
export function recentCommits(projectRoot: string, limit = 20): string {
  if (!isGitRepo(projectRoot)) return "";
  try {
    return git(projectRoot, ["log", `--max-count=${limit}`, "--pretty=format:%h %ad %s", "--date=short"]);
  } catch {
    return "";
  }
}
