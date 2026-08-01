import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openDb } from "../db/database.js";
import { LoreGraph } from "../db/graph.js";
import { getProjectBrief } from "../summarize/compressor.js";
import type { LoreNode } from "../types.js";

/**
 * MCP serving layer.
 *
 * Layer 1 (cold start): get_project_summary — one read, instant orientation.
 * Layer 2 (live queries): query_change_graph + focused helpers
 * (get_decisions, get_failed_attempts, why_file).
 */

function fmtNode(n: LoreNode, opts: { withDiff?: boolean } = {}): string {
  const lines = [
    `### ${n.title}`,
    `- id: ${n.id}`,
    `- when: ${new Date(n.ts).toISOString()}`,
    `- kind: ${n.kind} | platform: ${n.platform}`,
  ];
  if (n.files.length) lines.push(`- files: ${n.files.join(", ")}`);
  if (n.reasoning) lines.push(`\n${n.reasoning}`);
  if (opts.withDiff && n.diff) {
    lines.push("\n```diff\n" + n.diff.slice(0, 8000) + "\n```");
  }
  return lines.join("\n");
}

export async function startMcpServer(projectRoot: string): Promise<void> {
  const db = openDb(projectRoot);
  const graph = new LoreGraph(db);

  const server = new McpServer({
    name: "lore",
    version: "0.1.0",
  });

  server.registerTool(
    "get_project_summary",
    {
      title: "Get project summary",
      description:
        "Call FIRST on cold start before exploring code. Returns a short project brief: what the project is, architecture, key decisions (with why), failed attempts not to repeat, hot files, and loose ends. Prefer this over asking the user for project context. Use refresh=true only after substantial new capture.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("Force regeneration instead of using the cached brief"),
      },
    },
    async ({ refresh }) => {
      const brief = await getProjectBrief(graph, projectRoot, { refresh });
      const c = graph.counts();
      return {
        content: [
          {
            type: "text",
            text: `${brief}\n\n---\n_Graph: ${c.nodes} nodes, ${c.edges} edges, ${c.sessions} sessions, platforms: ${c.platforms.join(", ") || "none"}. For specifics: why_file for a path, get_decisions / get_failed_attempts for curated lists, query_change_graph for search/thread._`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "query_change_graph",
    {
      title: "Query the change graph",
      description:
        "Search or walk the change-and-reasoning graph when you need WHY code is the way it is. Prefer why_file for a single path, get_decisions for architecture choices, get_failed_attempts before retrying an approach. Modes: 'search' (FTS over reasoning/titles/files), 'file' (exact path history), 'thread' (temporal+causal chain around a node id — excludes session membership edges), 'recent' (latest activity).",
      inputSchema: {
        mode: z
          .enum(["search", "file", "thread", "recent"])
          .describe("Query mode"),
        query: z
          .string()
          .optional()
          .describe(
            "search: free-text question or keywords. file: a file path. thread: a node id. recent: ignored."
          ),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)"),
        include_diffs: z
          .boolean()
          .optional()
          .describe("Include code diffs in results (default false)"),
      },
    },
    async ({ mode, query, limit = 10, include_diffs = false }) => {
      const withDiff = { withDiff: include_diffs };
      let text: string;

      switch (mode) {
        case "search": {
          if (!query) return errText("mode 'search' requires `query`.");
          const hits = graph.search(query, limit);
          text = hits.length
            ? `Found ${hits.length} node(s) for "${query}":\n\n` +
              hits.map((n) => fmtNode(n, withDiff)).join("\n\n---\n\n")
            : `No nodes matched "${query}". Try broader keywords or mode 'recent'.`;
          break;
        }
        case "file": {
          if (!query) return errText("mode 'file' requires `query` (a file path).");
          const hits = graph.nodesTouchingFile(query, limit);
          text = hits.length
            ? `History of ${query} (${hits.length} node(s), newest first):\n\n` +
              hits.map((n) => fmtNode(n, withDiff)).join("\n\n---\n\n")
            : `No captured changes touching "${query}".`;
          break;
        }
        case "thread": {
          if (!query) return errText("mode 'thread' requires `query` (a node id).");
          const t = graph.thread(query);
          if (!t.node) return errText(`No node with id "${query}".`);
          const fmt = (ns: LoreNode[]) =>
            ns.length ? ns.map((n) => fmtNode(n, withDiff)).join("\n\n") : "(none)";
          text = [
            `## What led here (oldest first)\n${fmt(t.ancestors)}`,
            `## This node\n${fmtNode(t.node, { withDiff: true })}`,
            `## What followed\n${fmt(t.descendants)}`,
          ].join("\n\n---\n\n");
          break;
        }
        case "recent": {
          const hits = graph
            .recentNodes(limit)
            .filter((n) => n.kind !== "session");
          text = hits.length
            ? `Most recent activity:\n\n` +
              hits.map((n) => fmtNode(n, withDiff)).join("\n\n---\n\n")
            : "Nothing captured yet.";
          break;
        }
      }

      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.registerTool(
    "get_decisions",
    {
      title: "Get key decisions",
      description:
        "Return recorded architectural/product decisions with their reasoning. Use when you need the WHY behind structure, library choices, or approach — before proposing a redesign.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Max decisions (default 15)"),
      },
    },
    async ({ limit = 15 }) => {
      const hits = graph.recentNodes(limit, "decision");
      const text = hits.length
        ? hits.map((n) => fmtNode(n)).join("\n\n---\n\n")
        : "No decisions recorded yet. Use lore add -k decision, or capture sessions that contain decisions.";
      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.registerTool(
    "get_failed_attempts",
    {
      title: "Get failed attempts",
      description:
        "Return approaches that were tried and abandoned. Call this BEFORE retrying a similar approach so you do not repeat known dead ends.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 15)"),
      },
    },
    async ({ limit = 15 }) => {
      const hits = graph.recentNodes(limit, "failed_attempt");
      const text = hits.length
        ? hits.map((n) => fmtNode(n, { withDiff: true })).join("\n\n---\n\n")
        : "No failed attempts recorded yet.";
      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.registerTool(
    "why_file",
    {
      title: "Why is this file the way it is?",
      description:
        "Best entry point for file-specific history. Returns nodes that exactly touch the path (with reasoning and optional diffs), newest first. Prefer over query_change_graph mode=file when answering 'why does this file look like this?'.",
      inputSchema: {
        path: z.string().describe("Project-relative file path"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)"),
        include_diffs: z
          .boolean()
          .optional()
          .describe("Include code diffs (default true)"),
      },
    },
    async ({ path: filePath, limit = 10, include_diffs = true }) => {
      const hits = graph.nodesTouchingFile(filePath, limit);
      if (!hits.length) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No captured reasoning for "${filePath}". Try query_change_graph search with related keywords.`,
            },
          ],
        };
      }
      const text =
        `Why ${filePath} looks this way (${hits.length} node(s)):\n\n` +
        hits.map((n) => fmtNode(n, { withDiff: include_diffs })).join("\n\n---\n\n");
      return { content: [{ type: "text" as const, text }] };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function errText(msg: string) {
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}
