import type { LoreGraph } from "../db/graph.js";
import type { LoreNode } from "../types.js";

/**
 * Infer supersedes / reverts edges between recent nodes.
 * Heuristic by default; optional LLM when ANTHROPIC_API_KEY is set and
 * LORE_LLM_EDGES=1 (kept opt-in to avoid capture latency/cost).
 */
export async function inferSupersedesAndReverts(
  graph: LoreGraph,
  newlyCreated: LoreNode[]
): Promise<number> {
  if (!newlyCreated.length) return 0;

  const recent = graph
    .recentNodes(80)
    .filter((n) => n.kind !== "session" && n.kind !== "note");

  let added = 0;

  for (const node of newlyCreated) {
    if (node.kind === "session" || node.kind === "note") continue;

    const text = `${node.title}\n${node.reasoning ?? ""}`.toLowerCase();
    const isRevert =
      node.kind === "failed_attempt" ||
      /\b(revert(ed)?|roll(ed|ing)?\s*back|undo|abandon(ed)?)\b/.test(text);
    const isSupersede =
      node.kind === "decision" ||
      /\b(instead of|switch(ed|ing)? to|replace(d|s)?|now we|going with)\b/.test(
        text
      );

    if (!isRevert && !isSupersede) continue;

    // Prefer earlier nodes that share files, else same session, else prior change.
    const candidates = recent.filter(
      (o) =>
        o.id !== node.id &&
        o.ts <= node.ts &&
        (shareFiles(node, o) ||
          (node.sessionId && o.sessionId === node.sessionId) ||
          o.kind === "change" ||
          o.kind === "decision" ||
          o.kind === "failed_attempt")
    );

    const target = pickBestTarget(node, candidates);
    if (!target) continue;

    if (isRevert) {
      graph.insertEdge(node.id, target.id, "reverts");
      added++;
    } else if (isSupersede) {
      graph.insertEdge(node.id, target.id, "supersedes");
      added++;
    }
  }

  if (process.env.ANTHROPIC_API_KEY && process.env.LORE_LLM_EDGES === "1") {
    added += await llmEdgePass(graph, newlyCreated, recent);
  }

  return added;
}

function shareFiles(a: LoreNode, b: LoreNode): boolean {
  if (!a.files.length || !b.files.length) return false;
  const set = new Set(b.files);
  return a.files.some((f) => set.has(f));
}

function pickBestTarget(node: LoreNode, candidates: LoreNode[]): LoreNode | null {
  if (!candidates.length) return null;
  const scored = candidates.map((c) => {
    let score = 0;
    if (shareFiles(node, c)) score += 5;
    if (node.sessionId && c.sessionId === node.sessionId) score += 3;
    if (c.kind === "change" || c.kind === "decision") score += 1;
    // Prefer nearest prior in time.
    score += Math.max(0, 2 - (node.ts - c.ts) / (1000 * 60 * 60 * 24));
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score || b.c.ts - a.c.ts);
  return scored[0]?.c ?? null;
}

async function llmEdgePass(
  graph: LoreGraph,
  newlyCreated: LoreNode[],
  recent: LoreNode[]
): Promise<number> {
  try {
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    const client = new Anthropic();
    const model = process.env.LORE_MODEL ?? "claude-opus-4-8";
    let added = 0;
    for (const node of newlyCreated.slice(0, 5)) {
      const priors = recent
        .filter((o) => o.id !== node.id && o.ts <= node.ts)
        .slice(0, 8);
      if (!priors.length) continue;
      const catalog = priors
        .map((p) => `- ${p.id} [${p.kind}] ${p.title}`)
        .join("\n");
      const msg = await client.messages.create({
        model,
        max_tokens: 80,
        messages: [
          {
            role: "user",
            content: `Given a new exchange and prior nodes, reply with one line:
supersedes <id> | reverts <id> | none

New: [${node.kind}] ${node.title}
${(node.reasoning ?? "").slice(0, 800)}

Priors:
${catalog}`,
          },
        ],
      });
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim()
        .toLowerCase();
      const m = text.match(/\b(supersedes|reverts)\s+([0-9a-f]{8,})\b/);
      if (m && priors.some((p) => p.id.startsWith(m[2]) || p.id === m[2])) {
        const id = priors.find((p) => p.id.startsWith(m[2]) || p.id === m[2])!.id;
        graph.insertEdge(node.id, id, m[1] as "supersedes" | "reverts");
        added++;
      }
    }
    return added;
  } catch {
    return 0;
  }
}
