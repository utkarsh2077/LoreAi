/**
 * Core data model.
 *
 * Git versions code. Lore versions understanding.
 * The unit of Lore is a node: "a change + the reasoning that caused it".
 * Edges are causal links between nodes.
 */

export type NodeKind =
  | "change" // a code change with its chat context
  | "decision" // an architectural / product decision
  | "failed_attempt" // something that was tried and abandoned
  | "session" // an AI chat session (container for changes)
  | "note"; // free-form human annotation

export type Platform =
  | "cursor"
  | "lovable"
  | "bolt"
  | "v0"
  | "replit"
  | "windsurf"
  | "claude-code"
  | "manual"
  | "unknown";

export type EdgeRelation =
  | "causes" // src led to dst (the reasoning thread)
  | "follows" // temporal succession within a session
  | "supersedes" // src replaces dst's approach
  | "reverts" // src undoes dst
  | "part_of" // src belongs to dst (e.g. change -> session)
  | "relates_to"; // weak association (shared files, shared topic)

export interface LoreNode {
  id: string;
  ts: number; // epoch ms
  kind: NodeKind;
  platform: Platform;
  sessionId: string | null; // platform-native session/composer id
  title: string; // one-line summary
  reasoning: string | null; // the chat context / why this happened
  diff: string | null; // unified diff (what changed)
  files: string[]; // touched file paths
  meta: Record<string, unknown>; // platform-specific extras
}

export interface LoreEdge {
  src: string;
  dst: string;
  relation: EdgeRelation;
}

export interface CapturedMessage {
  role: "user" | "assistant";
  text: string;
  ts?: number;
}

/** What a platform adapter hands back to the capture pipeline. */
export interface CapturedSession {
  platform: Platform;
  sessionId: string;
  title: string;
  messages: CapturedMessage[];
  lastUpdated: number; // epoch ms
}

/** A platform adapter reads AI chat logs out of a tool's local storage. */
export interface CaptureAdapter {
  platform: Platform;
  /** Sessions touching this project, updated after `since` (epoch ms). */
  capture(projectRoot: string, since: number): Promise<CapturedSession[]>;
  /** Whether this platform's storage exists on this machine. */
  available(): boolean;
}
