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
 * Layer 2 (live queries): query_change_graph — search the graph and walk the
 * causal thread behind any change.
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
        "Read this FIRST when starting work on this project. Returns a compressed brief of the project's full development history captured across AI coding platforms: what it is, current architecture, key decisions and their reasoning, failed attempts not to repeat, and current loose ends.",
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
            text: `${brief}\n\n---\n_Graph: ${c.nodes} nodes, ${c.edges} edges, ${c.sessions} sessions, platforms: ${c.platforms.join(", ") || "none"}. Use query_change_graph for specifics._`,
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
        "Query the project's change-and-reasoning graph. Call this when you need to know WHY code is the way it is, what was tried before, or the history of a file. Modes: 'search' (full-text over reasoning/titles/files), 'file' (history of a path), 'thread' (walk the causal chain around a node id from a previous result), 'recent' (latest activity).",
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

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Keep the process alive; transport closes on stdin EOF.
}

function errText(msg: string) {
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}
