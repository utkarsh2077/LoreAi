#!/usr/bin/env node
import { Command } from "commander";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dbPath, isInitialized, openDb } from "./db/database.js";
import { LoreGraph } from "./db/graph.js";
import { CursorAdapter } from "./capture/cursor.js";
import { ClaudeCodeAdapter } from "./capture/claude-code.js";
import { WindsurfAdapter } from "./capture/windsurf.js";
import { noteFsChanges, runCapture } from "./capture/pipeline.js";
import { watchProjectFiles } from "./capture/fs-watch.js";
import { getProjectBrief } from "./summarize/compressor.js";
import { startMcpServer } from "./mcp/server.js";
import type { CaptureAdapter, NodeKind } from "./types.js";

const program = new Command();

function projectRoot(opts: { project?: string }): string {
  return path.resolve(opts.project ?? process.cwd());
}

function graphFor(root: string): LoreGraph {
  return new LoreGraph(openDb(root));
}

function adapters(): CaptureAdapter[] {
  return [new CursorAdapter(), new ClaudeCodeAdapter(), new WindsurfAdapter()];
}

program
  .name("lore")
  .description("Git versions code. Lore versions understanding.")
  .version("0.1.0")
  .option("-p, --project <dir>", "project root (default: cwd)");

program
  .command("init")
  .description("Initialize Lore for this project")
  .action(() => {
    const root = projectRoot(program.opts());
    const existed = isInitialized(root);
    openDb(root, true).close();
    console.log(
      existed
        ? `Lore already initialized at ${dbPath(root)}`
        : `Initialized Lore at ${dbPath(root)}\nNext: \`lore capture\` to ingest existing AI sessions, \`lore serve\` to expose context over MCP.`
    );
  });

program
  .command("capture")
  .description("Capture new AI sessions + diffs from supported platforms (one shot)")
  .action(async () => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const result = await runCapture(graph, root, adapters());
    console.log(
      `Captured ${result.nodesCreated} new node(s) from ${result.sessionsSeen} session(s)` +
        (result.diffsAttributed
          ? `, attributed diffs to ${result.diffsAttributed} node(s).`
          : ".")
    );
  });

program
  .command("watch")
  .description("Run the capture daemon: poll platforms + watch filesystem for diffs")
  .option("-i, --interval <seconds>", "poll interval", "60")
  .option("--no-fs", "disable live filesystem watching")
  .action(async (opts: { interval: string; fs?: boolean }) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const interval = Math.max(5, Number(opts.interval)) * 1000;
    const useFs = opts.fs !== false;
    console.log(
      `lore: watching AI sessions every ${interval / 1000}s` +
        (useFs ? " + filesystem changes" : "") +
        " (ctrl-c to stop)"
    );
    let running = false;
    const tick = async (reason: string) => {
      if (running) {
        console.warn(`[lore] skipping tick (${reason}) — previous capture still running`);
        return;
      }
      running = true;
      try {
        const r = await runCapture(graph, root, adapters());
        if (r.nodesCreated > 0 || r.diffsAttributed > 0) {
          console.log(
            `[${new Date().toISOString()}] +${r.nodesCreated} node(s) from ${r.sessionsSeen} session(s)` +
              (r.diffsAttributed ? ` (diffs→${r.diffsAttributed})` : "") +
              ` [${reason}]`
          );
        }
      } catch (err) {
        console.error(`[lore] capture error:`, err instanceof Error ? err.message : err);
      } finally {
        running = false;
      }
    };
    await tick("startup");
    setInterval(() => tick("poll"), interval);

    if (useFs) {
      const watcher = watchProjectFiles(root, async (files) => {
        noteFsChanges(graph, files);
        await tick(`fs:${files.slice(0, 3).join(",")}${files.length > 3 ? "…" : ""}`);
      });
      const stop = () => {
        watcher.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    }
  });

program
  .command("add <title>")
  .description("Manually record a decision, failed attempt, or note")
  .option("-m, --reasoning <text>", "the why behind it")
  .option(
    "-k, --kind <kind>",
    "decision | failed_attempt | note | change",
    "decision"
  )
  .option("-f, --files <files>", "comma-separated file paths")
  .action((title: string, opts: { reasoning?: string; kind: string; files?: string }) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const kinds: NodeKind[] = ["decision", "failed_attempt", "note", "change"];
    if (!kinds.includes(opts.kind as NodeKind)) {
      console.error(`kind must be one of: ${kinds.join(", ")}`);
      process.exit(1);
    }
    const node = graph.insertNode({
      ts: Date.now(),
      kind: opts.kind as NodeKind,
      platform: "manual",
      sessionId: null,
      title,
      reasoning: opts.reasoning ?? null,
      diff: null,
      files: opts.files ? opts.files.split(",").map((f) => f.trim()) : [],
      meta: {},
    });
    console.log(`Recorded ${node.kind} ${node.id}: ${node.title}`);
  });

program
  .command("set-kind <id> <kind>")
  .description("Correct a node's kind (feeds future classification quality)")
  .action((id: string, kind: string) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const kinds: NodeKind[] = ["decision", "failed_attempt", "note", "change", "session"];
    if (!kinds.includes(kind as NodeKind)) {
      console.error(`kind must be one of: ${kinds.join(", ")}`);
      process.exit(1);
    }
    const prev = graph.getNode(id);
    if (!prev) {
      console.error(`No node ${id}`);
      process.exit(1);
    }
    graph.setKind(id, kind as NodeKind);
    // Record correction for future classifier tuning.
    const corrections = graph.getMeta("kind-corrections");
    const list: unknown[] = corrections ? JSON.parse(corrections) : [];
    list.push({
      id,
      from: prev.kind,
      to: kind,
      at: Date.now(),
      title: prev.title,
    });
    graph.setMeta("kind-corrections", JSON.stringify(list.slice(-200)));
    console.log(`Updated ${id}: ${prev.kind} → ${kind}`);
  });

program
  .command("log")
  .description("Show recent nodes in the graph")
  .option("-n, --limit <n>", "max nodes", "20")
  .action((opts: { limit: string }) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const nodes = graph.recentNodes(Number(opts.limit));
    if (!nodes.length) {
      console.log("Graph is empty. Run `lore capture` or `lore add`.");
      return;
    }
    for (const n of nodes) {
      const when = new Date(n.ts).toISOString().replace("T", " ").slice(0, 16);
      console.log(`${n.id}  ${when}  [${n.kind}/${n.platform}]  ${n.title}`);
    }
  });

program
  .command("show <id>")
  .description("Show a node and its causal thread")
  .action((id: string) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const t = graph.thread(id);
    if (!t.node) {
      console.error(`No node ${id}`);
      process.exit(1);
    }
    const print = (label: string, ns: typeof t.ancestors) => {
      if (!ns.length) return;
      console.log(`\n— ${label} —`);
      for (const n of ns) console.log(`  ${n.id}  [${n.kind}]  ${n.title}`);
    };
    print("led here", t.ancestors);
    console.log(`\n=== ${t.node.title} ===`);
    console.log(`id: ${t.node.id} | kind: ${t.node.kind} | platform: ${t.node.platform}`);
    console.log(`when: ${new Date(t.node.ts).toISOString()}`);
    if (t.node.files.length) console.log(`files: ${t.node.files.join(", ")}`);
    if (t.node.reasoning) console.log(`\n${t.node.reasoning}`);
    if (t.node.diff) console.log(`\n${t.node.diff.slice(0, 4000)}`);
    print("followed", t.descendants);
  });

program
  .command("query <text>")
  .description("Full-text search the graph (titles, reasoning, files)")
  .option("-n, --limit <n>", "max results", "10")
  .action((text: string, opts: { limit: string }) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const hits = graph.search(text, Number(opts.limit));
    if (!hits.length) {
      console.log("No matches.");
      return;
    }
    for (const n of hits) {
      console.log(`${n.id}  [${n.kind}/${n.platform}]  ${n.title}`);
      if (n.reasoning) {
        console.log(`    ${n.reasoning.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
  });

program
  .command("brief")
  .description("Print the compressed project brief (what a new AI reads first)")
  .option("-r, --refresh", "force regeneration")
  .action(async (opts: { refresh?: boolean }) => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    console.log(await getProjectBrief(graph, root, { refresh: opts.refresh }));
  });

program
  .command("status")
  .description("Show graph stats and capture sources")
  .action(() => {
    const root = projectRoot(program.opts());
    const graph = graphFor(root);
    const c = graph.counts();
    console.log(`db: ${dbPath(root)}`);
    console.log(`nodes: ${c.nodes} | edges: ${c.edges} | sessions: ${c.sessions}`);
    console.log(`platforms captured: ${c.platforms.join(", ") || "(none)"}`);
    for (const a of adapters()) {
      console.log(`adapter ${a.platform}: ${a.available() ? "available" : "not found"}`);
    }
    console.log(
      `summarizer: ${process.env.ANTHROPIC_API_KEY ? "Claude (" + (process.env.LORE_MODEL ?? "claude-opus-4-8") + ")" : "heuristic (set ANTHROPIC_API_KEY for LLM briefs)"}`
    );
  });

program
  .command("serve")
  .description("Start the MCP server (stdio) exposing Lore tools")
  .action(async () => {
    const root = projectRoot(program.opts());
    await startMcpServer(root);
  });

program
  .command("mcp-config")
  .description("Print MCP client config JSON for this project")
  .action(() => {
    const root = projectRoot(program.opts());
    // Prefer the built CLI next to this file when running from a checkout;
    // fall back to npx for published installs.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const localCli = path.join(here, "cli.js");
    const config = {
      mcpServers: {
        lore: {
          command: "node",
          args: [localCli, "-p", root, "serve"],
        },
      },
    };
    console.log(JSON.stringify(config, null, 2));
  });

program.parseAsync().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
