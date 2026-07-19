import type { LoreGraph } from "../db/graph.js";
import type {
  CaptureAdapter,
  CapturedMessage,
  CapturedSession,
  LoreNode,
  NodeKind,
} from "../types.js";
import { captureDiff } from "./git.js";

const MAX_REASONING_CHARS = 6_000;

/** One user turn plus the assistant replies that answered it. */
interface Exchange {
  user: CapturedMessage;
  assistant: CapturedMessage[];
}

function toExchanges(messages: CapturedMessage[]): Exchange[] {
  const out: Exchange[] = [];
  let cur: Exchange | null = null;
  for (const m of messages) {
    if (m.role === "user") {
      if (cur) out.push(cur);
      cur = { user: m, assistant: [] };
    } else if (cur) {
      cur.assistant.push(m);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Cheap signal for whether an exchange records a decision or a dead end. */
function classifyExchange(ex: Exchange): NodeKind {
  const text = [ex.user.text, ...ex.assistant.map((a) => a.text)]
    .join("\n")
    .toLowerCase();
  if (/\b(revert(ed)?|didn'?t work|doesn'?t work|failed|broke|undo|roll(ing)? back|abandon)/.test(text)) {
    return "failed_attempt";
  }
  if (/\b(decid(e|ed)|decision|let'?s go with|we'?ll use|switch(ing)? to|instead of|chose|choosing)/.test(text)) {
    return "decision";
  }
  return "change";
}

function exchangeReasoning(ex: Exchange): string {
  const parts = [
    `User: ${ex.user.text.trim()}`,
    ...ex.assistant.map((a) => `Assistant: ${a.text.trim()}`),
  ];
  let s = parts.join("\n\n");
  if (s.length > MAX_REASONING_CHARS) {
    // Keep the head (the ask) and the tail (the conclusion) — the middle of
    // long assistant output is the least information-dense part.
    const head = s.slice(0, MAX_REASONING_CHARS * 0.6);
    const tail = s.slice(-MAX_REASONING_CHARS * 0.4);
    s = `${head}\n... [middle elided by lore] ...\n${tail}`;
  }
  return s;
}

export interface CaptureResult {
  sessionsSeen: number;
  nodesCreated: number;
}

/**
 * Pull new sessions from the adapters, convert each new user/assistant
 * exchange into a graph node, link the causal chain, and attach the current
 * git diff to the newest node so the "what changed" rides with the "why".
 */
export async function runCapture(
  graph: LoreGraph,
  projectRoot: string,
  adapters: CaptureAdapter[]
): Promise<CaptureResult> {
  let nodesCreated = 0;
  let sessionsSeen = 0;
  let newestNode: LoreNode | null = null;

  for (const adapter of adapters) {
    if (!adapter.available()) continue;
    const sinceKey = `capture-since:${adapter.platform}`;
    const since = Number(graph.getMeta(sinceKey) ?? 0);
    let maxSeen = since;

    const sessions = await adapter.capture(projectRoot, since);
    for (const session of sessions) {
      sessionsSeen++;
      maxSeen = Math.max(maxSeen, session.lastUpdated);
      const created = ingestSession(graph, session);
      nodesCreated += created.length;
      const last = created[created.length - 1];
      if (last && (!newestNode || last.ts >= newestNode.ts)) newestNode = last;
    }
    if (maxSeen > since) graph.setMeta(sinceKey, String(maxSeen));
  }

  // Attach what actually changed on disk since the previous capture to the
  // most recent reasoning node, so diff and chat context live together.
  const lastSha = graph.getMeta("last-head-sha");
  const snap = captureDiff(projectRoot, lastSha);
  if (snap.headSha) graph.setMeta("last-head-sha", snap.headSha);
  if (snap.diff.trim() && newestNode) {
    graph.attachDiff(
      newestNode.id,
      snap.diff,
      [...new Set([...newestNode.files, ...snap.files])]
    );
  }

  return { sessionsSeen, nodesCreated };
}

/** Ingest one session: session node + one node per new exchange. */
function ingestSession(graph: LoreGraph, session: CapturedSession): LoreNode[] {
  const sessionNodeKey = `session-node:${session.platform}:${session.sessionId}`;
  let sessionNodeId = graph.getMeta(sessionNodeKey);
  if (!sessionNodeId || !graph.getNode(sessionNodeId)) {
    const n = graph.insertNode({
      ts: session.lastUpdated,
      kind: "session",
      platform: session.platform,
      sessionId: session.sessionId,
      title: session.title,
      reasoning: null,
      diff: null,
      files: [],
      meta: { messageCount: session.messages.length },
    });
    sessionNodeId = n.id;
    graph.setMeta(sessionNodeKey, sessionNodeId);
  }

  const exchanges = toExchanges(session.messages);
  const doneKey = `exchanges-ingested:${session.platform}:${session.sessionId}`;
  const alreadyIngested = Number(graph.getMeta(doneKey) ?? 0);
  const prevTailKey = `session-tail:${session.platform}:${session.sessionId}`;
  let prevNodeId = graph.getMeta(prevTailKey);

  const created: LoreNode[] = [];
  for (let i = alreadyIngested; i < exchanges.length; i++) {
    const ex = exchanges[i];
    const node = graph.insertNode({
      ts: ex.user.ts ?? session.lastUpdated,
      kind: classifyExchange(ex),
      platform: session.platform,
      sessionId: session.sessionId,
      title: ex.user.text.trim().split("\n")[0].slice(0, 120) || "(empty prompt)",
      reasoning: exchangeReasoning(ex),
      diff: null,
      files: [],
      meta: { exchangeIndex: i },
    });
    graph.insertEdge(node.id, sessionNodeId, "part_of");
    if (prevNodeId) {
      graph.insertEdge(prevNodeId, node.id, "causes");
    }
    prevNodeId = node.id;
    created.push(node);
  }

  if (exchanges.length > alreadyIngested) {
    graph.setMeta(doneKey, String(exchanges.length));
    if (prevNodeId) graph.setMeta(prevTailKey, prevNodeId);
  }
  return created;
}
