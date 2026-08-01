import crypto from "node:crypto";
import type { LoreGraph } from "../db/graph.js";
import type { CaptureAdapter, CapturedSession, LoreNode } from "../types.js";
import {
  classifyExchangeMaybeLlm,
  toExchanges,
  type Exchange,
} from "./classify.js";
import {
  captureDiff,
  captureDiffForFiles,
  filesModifiedInWindow,
  pathsMentionedInText,
} from "./git.js";
import { inferSupersedesAndReverts } from "./link.js";

const MAX_REASONING_CHARS = 6_000;

function exchangeReasoning(ex: Exchange): string {
  const parts = [
    `User: ${ex.user.text.trim()}`,
    ...ex.assistant.map((a) => `Assistant: ${a.text.trim()}`),
  ];
  let s = parts.join("\n\n");
  if (s.length > MAX_REASONING_CHARS) {
    const head = s.slice(0, MAX_REASONING_CHARS * 0.6);
    const tail = s.slice(-MAX_REASONING_CHARS * 0.4);
    s = `${head}\n... [middle elided by lore] ...\n${tail}`;
  }
  return s;
}

export interface CaptureResult {
  sessionsSeen: number;
  nodesCreated: number;
  diffsAttributed: number;
}

export interface CaptureOptions {
  /** Extra dirty paths from a live filesystem watcher. */
  hintFiles?: string[];
}

/**
 * Pull new sessions from the adapters, convert each new user/assistant
 * exchange into a graph node, link temporal follows + part_of edges, then
 * attribute git/file changes to exchanges by time window (and path hints).
 */
export async function runCapture(
  graph: LoreGraph,
  projectRoot: string,
  adapters: CaptureAdapter[],
  opts: CaptureOptions = {}
): Promise<CaptureResult> {
  let nodesCreated = 0;
  let sessionsSeen = 0;
  const createdBySession = new Map<string, LoreNode[]>();

  const captureStartedAt = Date.now();
  const lastCaptureAt = Number(graph.getMeta("last-capture-at") ?? 0);
  const windowStart = lastCaptureAt > 0 ? lastCaptureAt : captureStartedAt - 86_400_000;

  // Merge live watcher hints stored across ticks.
  const pendingRaw = graph.getMeta("pending-fs-files");
  const pendingHints: string[] = pendingRaw ? JSON.parse(pendingRaw) : [];
  const hintFiles = [
    ...new Set([...(opts.hintFiles ?? []), ...pendingHints]),
  ];

  for (const adapter of adapters) {
    if (!adapter.available()) continue;
    const sinceKey = `capture-since:${adapter.platform}`;
    const since = Number(graph.getMeta(sinceKey) ?? 0);
    let maxSeen = since;

    const sessions = await adapter.capture(projectRoot, since);
    for (const session of sessions) {
      sessionsSeen++;
      maxSeen = Math.max(maxSeen, session.lastUpdated);
      const created = await ingestSession(graph, session);
      nodesCreated += created.length;
      if (created.length) {
        const key = `${session.platform}:${session.sessionId}`;
        createdBySession.set(key, created);
      }
    }
    if (maxSeen > since) graph.setMeta(sinceKey, String(maxSeen));
  }

  const allCreated = [...createdBySession.values()].flat();
  const lastSha = graph.getMeta("last-head-sha");
  const snap = captureDiff(projectRoot, lastSha);
  if (snap.headSha) graph.setMeta("last-head-sha", snap.headSha);

  const dirtyFiles = [...new Set([...snap.files, ...hintFiles])];

  const diffsAttributed = attributeDiffsToExchanges(
    graph,
    projectRoot,
    allCreated,
    dirtyFiles,
    windowStart,
    captureStartedAt,
    lastSha
  );

  // Infer supersedes/reverts among newly created + recent nodes.
  await inferSupersedesAndReverts(graph, allCreated);

  graph.setMeta("last-capture-at", String(captureStartedAt));
  graph.setMeta("pending-fs-files", "[]");
  graph.touchMutation();

  return { sessionsSeen, nodesCreated, diffsAttributed };
}

/** Record filesystem changes between capture ticks (used by `lore watch`). */
export function noteFsChanges(graph: LoreGraph, files: string[]): void {
  const pendingRaw = graph.getMeta("pending-fs-files");
  const pending: string[] = pendingRaw ? JSON.parse(pendingRaw) : [];
  const merged = [...new Set([...pending, ...files.filter(Boolean)])];
  graph.setMeta("pending-fs-files", JSON.stringify(merged.slice(-500)));
}

/**
 * Attribute file changes to exchange nodes:
 * 1. Time-window: files modified between this exchange and the next.
 * 2. Path hints: paths mentioned in the exchange text (from the dirty set).
 * 3. Leftover dirty files go to the newest `change`/`decision`/`failed_attempt`
 *    node that still lacks a diff (never to pure notes/sessions).
 */
function attributeDiffsToExchanges(
  graph: LoreGraph,
  projectRoot: string,
  created: LoreNode[],
  dirtyFiles: string[],
  windowStart: number,
  windowEnd: number,
  sinceSha: string | null
): number {
  if (!created.length && !dirtyFiles.length) return 0;

  const sorted = [...created].sort((a, b) => a.ts - b.ts);
  const claimed = new Set<string>();
  let attributed = 0;

  const attach = (node: LoreNode, files: string[]) => {
    const unique = [...new Set(files)].filter((f) => !claimed.has(f));
    if (!unique.length) return;
    const snap = captureDiffForFiles(projectRoot, unique, sinceSha);
    const useFiles = snap.files.length ? snap.files : unique;
    if (!snap.diff.trim() && !useFiles.length) return;
    graph.attachDiff(
      node.id,
      snap.diff || node.diff || "",
      [...new Set([...node.files, ...useFiles])]
    );
    for (const f of useFiles) claimed.add(f);
    attributed++;
  };

  for (let i = 0; i < sorted.length; i++) {
    const node = sorted[i];
    if (node.kind === "session" || node.kind === "note") continue;
    const start = i === 0 ? Math.min(windowStart, node.ts - 1) : sorted[i - 1].ts;
    const end = i + 1 < sorted.length ? sorted[i + 1].ts : windowEnd;
    const inWindow = filesModifiedInWindow(
      projectRoot,
      start,
      end,
      dirtyFiles.length ? dirtyFiles : undefined
    );
    const mentioned = pathsMentionedInText(
      `${node.title}\n${node.reasoning ?? ""}`
    ).filter((p) => dirtyFiles.includes(p) || inWindow.includes(p));
    const files = [...new Set([...inWindow, ...mentioned])];
    if (files.length) attach(node, files);
  }

  const leftover = dirtyFiles.filter((f) => !claimed.has(f));
  if (leftover.length) {
    const target =
      [...sorted]
        .reverse()
        .find(
          (n) =>
            (n.kind === "change" ||
              n.kind === "decision" ||
              n.kind === "failed_attempt") &&
            !graph.getNode(n.id)?.diff
        ) ??
      [...sorted]
        .reverse()
        .find(
          (n) =>
            n.kind === "change" ||
            n.kind === "decision" ||
            n.kind === "failed_attempt"
        );
    if (target) attach(target, leftover);
  }

  return attributed;
}

/** Ingest one session: session node + one node per new exchange. */
async function ingestSession(
  graph: LoreGraph,
  session: CapturedSession
): Promise<LoreNode[]> {
  // Dedup: if Cursor reshuffles session ids but title+fingerprint match, reuse.
  const fingerprint = sessionFingerprint(session);
  const dedupKey = `session-fingerprint:${session.platform}:${fingerprint}`;
  const existingByFp = graph.getMeta(dedupKey);

  const sessionNodeKey = `session-node:${session.platform}:${session.sessionId}`;
  let sessionNodeId = graph.getMeta(sessionNodeKey) ?? existingByFp;

  if (sessionNodeId && !graph.getNode(sessionNodeId)) {
    sessionNodeId = null;
  }

  if (!sessionNodeId) {
    const n = graph.insertNode({
      ts: session.lastUpdated,
      kind: "session",
      platform: session.platform,
      sessionId: session.sessionId,
      title: session.title,
      reasoning: null,
      diff: null,
      files: [],
      meta: { messageCount: session.messages.length, fingerprint },
    });
    sessionNodeId = n.id;
  } else {
    // Merge: point new session id at existing node when fingerprint matches.
    const node = graph.getNode(sessionNodeId);
    if (node && node.sessionId !== session.sessionId) {
      graph.setMeta(
        `session-alias:${session.platform}:${session.sessionId}`,
        sessionNodeId
      );
    }
  }

  graph.setMeta(sessionNodeKey, sessionNodeId);
  graph.setMeta(dedupKey, sessionNodeId);

  const exchanges = toExchanges(session.messages);
  const doneKey = `exchanges-ingested:${session.platform}:${session.sessionId}`;
  // Also check alias/fingerprint ingestion count for deduped sessions.
  const fpDoneKey = `exchanges-ingested-fp:${session.platform}:${fingerprint}`;
  const alreadyIngested = Math.max(
    Number(graph.getMeta(doneKey) ?? 0),
    Number(graph.getMeta(fpDoneKey) ?? 0)
  );
  const prevTailKey = `session-tail:${session.platform}:${session.sessionId}`;
  const fpTailKey = `session-tail-fp:${session.platform}:${fingerprint}`;
  let prevNodeId = graph.getMeta(prevTailKey) ?? graph.getMeta(fpTailKey);

  const useLlm = Boolean(process.env.ANTHROPIC_API_KEY);
  const created: LoreNode[] = [];
  for (let i = alreadyIngested; i < exchanges.length; i++) {
    const ex = exchanges[i];
    const kind = await classifyExchangeMaybeLlm(ex, { useLlm });
    const node = graph.insertNode({
      ts: ex.user.ts ?? session.lastUpdated,
      kind,
      platform: session.platform,
      sessionId: session.sessionId,
      title: ex.user.text.trim().split("\n")[0].slice(0, 120) || "(empty prompt)",
      reasoning: exchangeReasoning(ex),
      diff: null,
      files: [],
      meta: { exchangeIndex: i, fingerprint },
    });
    // Membership edge — not causal.
    graph.insertEdge(node.id, sessionNodeId, "part_of");
    // Temporal succession within the session.
    if (prevNodeId) {
      graph.insertEdge(prevNodeId, node.id, "follows");
    }
    prevNodeId = node.id;
    created.push(node);
  }

  if (exchanges.length > alreadyIngested) {
    graph.setMeta(doneKey, String(exchanges.length));
    graph.setMeta(fpDoneKey, String(exchanges.length));
    if (prevNodeId) {
      graph.setMeta(prevTailKey, prevNodeId);
      graph.setMeta(fpTailKey, prevNodeId);
    }
  }
  return created;
}

function sessionFingerprint(session: CapturedSession): string {
  const firstUser =
    session.messages.find((m) => m.role === "user")?.text.slice(0, 200) ?? "";
  const raw = `${session.title}|${session.messages.length}|${firstUser}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export { exchangeReasoning, toExchanges };
