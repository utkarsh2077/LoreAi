import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import type { LoreGraph } from "../db/graph.js";
import type { LoreNode } from "../types.js";
import { recentCommits } from "../capture/git.js";

/**
 * The compression layer: distill the graph into a project brief a fresh AI
 * can genuinely reason from (Layer 1 / cold start).
 *
 * Uses Claude when ANTHROPIC_API_KEY is available; otherwise falls back to a
 * structured heuristic digest so Lore degrades gracefully offline.
 */

const MODEL = process.env.LORE_MODEL ?? "claude-opus-4-8";
const BRIEF_KEY = "project-brief";
const BRIEF_HASH_KEY = "project-brief-content-hash";

function fmtDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function nodeDigest(n: LoreNode, reasoningChars: number): string {
  const lines = [`[${fmtDate(n.ts)}] (${n.kind}, ${n.platform}) ${n.title}`];
  if (n.files.length) lines.push(`  files: ${n.files.slice(0, 12).join(", ")}`);
  if (n.reasoning) {
    lines.push(`  ${n.reasoning.slice(0, reasoningChars).replace(/\n/g, "\n  ")}`);
  }
  return lines.join("\n");
}

/** Raw material handed to the summarizer (or returned as the fallback). */
export function buildRawHistory(graph: LoreGraph, projectRoot: string): string {
  const nodes = graph.allNodes().filter((n) => n.kind !== "session");
  const decisions = nodes.filter((n) => n.kind === "decision");
  const failures = nodes.filter((n) => n.kind === "failed_attempt");
  const changes = nodes.filter((n) => n.kind === "change" || n.kind === "note");

  const sections: string[] = [];
  const commits = recentCommits(projectRoot, 15);
  if (commits) sections.push(`## Recent commits\n${commits}`);

  const hotFiles = [
    ...new Set(nodes.filter((n) => n.files.length).flatMap((n) => n.files)),
  ].slice(-40);
  if (hotFiles.length) {
    sections.push(`## Hot files\n${hotFiles.map((f) => `- ${f}`).join("\n")}`);
  }

  if (decisions.length) {
    sections.push(
      `## Decisions (${decisions.length})\n` +
        decisions.slice(-30).map((n) => nodeDigest(n, 800)).join("\n\n")
    );
  }
  if (failures.length) {
    sections.push(
      `## Failed attempts / reversals (${failures.length})\n` +
        failures.slice(-30).map((n) => nodeDigest(n, 800)).join("\n\n")
    );
  }
  if (changes.length) {
    sections.push(
      `## Changes (${changes.length}, most recent last)\n` +
        changes.slice(-60).map((n) => nodeDigest(n, 400)).join("\n\n")
    );
  }
  return sections.join("\n\n") || "(no captured history yet)";
}

const BRIEF_SYSTEM = `You compress the development history of a software project into a brief for an AI coding assistant that is opening the project for the first time on a different platform, with zero prior context.

You receive raw material: chat exchanges between a developer and previous AI assistants, decisions, failed attempts, file lists, diffs, and commit logs.

Write a project brief in markdown with exactly these sections:
# Project Brief
## What this project is — 2-4 sentences inferred from the history.
## Current architecture — components, key files, and how they fit together. Only state what the history supports.
## Key decisions — each as "decision — reasoning" bullets. Preserve the WHY; that is the entire point.
## Failed attempts — approaches that were tried and abandoned, and why, so the next AI does not retry them.
## Hot files — paths that appear most often in recent changes.
## Current state & loose ends — what was most recently worked on, anything left unfinished or known-broken.

Rules: be specific (file names, library names, error messages). Never invent facts not in the material. If a section has no support in the material, write "Nothing captured yet." Keep the whole brief under 800 words — it must be cheap to read on every cold start.`;

async function summarizeWithClaude(raw: string): Promise<string> {
  const client = new Anthropic();
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 4096,
    thinking: { type: "adaptive" },
    system: BRIEF_SYSTEM,
    messages: [
      {
        role: "user",
        content: `Raw project history follows. Compress it into the brief.\n\n${raw}`,
      },
    ],
  });
  const final = await stream.finalMessage();
  return final.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** Deterministic fallback brief when no API key is configured. */
export function heuristicBrief(graph: LoreGraph, projectRoot: string): string {
  const nodes = graph.allNodes().filter((n) => n.kind !== "session");
  const pick = (kind: string, n: number) =>
    nodes.filter((x) => x.kind === kind).slice(-n);

  const bullets = (xs: LoreNode[], chars = 240) =>
    xs.length
      ? xs
          .map((n) => {
            const why = n.reasoning
              ? ` — ${n.reasoning.replace(/\s+/g, " ").slice(0, chars)}`
              : "";
            return `- [${fmtDate(n.ts)}] ${n.title}${why}`;
          })
          .join("\n")
      : "Nothing captured yet.";

  const fileFreq = new Map<string, number>();
  for (const n of nodes) {
    for (const f of n.files) fileFreq.set(f, (fileFreq.get(f) ?? 0) + 1);
  }
  const hotFiles = [...fileFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([f]) => f);

  const commits = recentCommits(projectRoot, 10);
  const last = nodes[nodes.length - 1];
  const platforms = graph.counts().platforms.join(", ");

  return [
    "# Project Brief",
    "",
    "_Generated heuristically (set ANTHROPIC_API_KEY for LLM-compressed briefs)._",
    "",
    "## What this project is",
    last
      ? `A project with ${nodes.length} captured changes across platform(s): ${platforms}. Most recent work: "${last.title}".`
      : "Nothing captured yet.",
    "",
    "## Current architecture",
    hotFiles.length
      ? `Key files observed in history:\n${hotFiles
          .slice(0, 12)
          .map((f) => `- ${f}`)
          .join("\n")}`
      : "Nothing captured yet.",
    "",
    "## Key decisions",
    bullets(pick("decision", 15), 300),
    "",
    "## Failed attempts",
    bullets(pick("failed_attempt", 15), 300),
    "",
    "## Hot files",
    hotFiles.length ? hotFiles.map((f) => `- ${f}`).join("\n") : "Nothing captured yet.",
    "",
    "## Current state & loose ends",
    last
      ? `- Most recent: [${fmtDate(last.ts)}] ${last.title}`
      : "Nothing captured yet.",
    "",
    "## Recent changes",
    bullets(pick("change", 15)),
    "",
    "## Recent commits",
    commits || "Nothing captured yet.",
  ].join("\n");
}

export interface BriefOptions {
  refresh?: boolean;
}

/** Hash of graph content used to invalidate cached briefs. */
export function briefContentStamp(graph: LoreGraph): string {
  return graph.contentHash();
}

/**
 * Get the project brief, regenerating when graph content changes
 * (not merely when node count changes).
 */
export async function getProjectBrief(
  graph: LoreGraph,
  projectRoot: string,
  opts: BriefOptions = {}
): Promise<string> {
  const stamp = briefContentStamp(graph);
  const cached = graph.getMeta(BRIEF_KEY);
  const cachedStamp = graph.getMeta(BRIEF_HASH_KEY);
  if (cached && cachedStamp === stamp && !opts.refresh) return cached;

  let brief: string;
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      brief = await summarizeWithClaude(buildRawHistory(graph, projectRoot));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      brief = `${heuristicBrief(graph, projectRoot)}\n\n_(LLM summarization failed: ${reason})_`;
    }
  } else {
    brief = heuristicBrief(graph, projectRoot);
  }

  graph.setMeta(BRIEF_KEY, brief);
  graph.setMeta(BRIEF_HASH_KEY, stamp);
  // Keep legacy stamp cleared so old caches don't confuse status tooling.
  graph.setMeta("project-brief-node-count", "");
  return brief;
}

/** Evaluate a brief against expected substring bullets (for fixtures). */
export function scoreBrief(
  brief: string,
  expectedBullets: string[]
): { hit: number; total: number; missing: string[] } {
  const lower = brief.toLowerCase();
  const missing: string[] = [];
  let hit = 0;
  for (const b of expectedBullets) {
    if (lower.includes(b.toLowerCase())) hit++;
    else missing.push(b);
  }
  return { hit, total: expectedBullets.length, missing };
}

export function hashRaw(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
}
