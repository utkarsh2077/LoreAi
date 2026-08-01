/**
 * Tiny brief-quality eval: fixture projects + expected bullets.
 * Scores heuristic briefs (no API key).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../dist/db/database.js";
import { LoreGraph } from "../dist/db/graph.js";
import { getProjectBrief, scoreBrief } from "../dist/summarize/compressor.js";

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`);
  if (!cond) failures++;
}

delete process.env.ANTHROPIC_API_KEY;

const fixtures = [
  {
    name: "payments-split",
    expected: ["payments.js", "server-side", "webhook", "stripe"],
    seed(g) {
      g.insertNode({
        ts: 1,
        kind: "failed_attempt",
        platform: "manual",
        sessionId: null,
        title: "Client-only Stripe checkout",
        reasoning: "Webhook never fires in test mode without a server endpoint.",
        diff: null,
        files: ["cart.js"],
        meta: {},
      });
      g.insertNode({
        ts: 2,
        kind: "decision",
        platform: "manual",
        sessionId: null,
        title: "Server-side Checkout Session",
        reasoning: "Keep payment logic in payments.js separate from cart.js; stripe server-side sessions.",
        diff: null,
        files: ["payments.js", "cart.js"],
        meta: {},
      });
    },
  },
  {
    name: "sqlite-storage",
    expected: ["sqlite", "lore.db", "fts"],
    seed(g) {
      g.insertNode({
        ts: 1,
        kind: "decision",
        platform: "manual",
        sessionId: null,
        title: "Use SQLite for local graph",
        reasoning: "Store nodes in lore.db with FTS5 for search; no server dependency.",
        diff: null,
        files: [".lore/lore.db"],
        meta: {},
      });
    },
  },
  {
    name: "mcp-cold-start",
    expected: ["get_project_summary", "mcp", "cold start"],
    seed(g) {
      g.insertNode({
        ts: 1,
        kind: "decision",
        platform: "manual",
        sessionId: null,
        title: "Expose context over MCP",
        reasoning: "Agents call get_project_summary on cold start, then query_change_graph live.",
        diff: null,
        files: ["src/mcp/server.ts"],
        meta: {},
      });
    },
  },
];

for (const fx of fixtures) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `lore-eval-${fx.name}-`));
  const db = openDb(tmp, true);
  const g = new LoreGraph(db);
  fx.seed(g);
  const brief = await getProjectBrief(g, tmp, { refresh: true });
  const score = scoreBrief(brief, fx.expected);
  const ok = score.hit === score.total;
  check(
    `brief eval ${fx.name} (${score.hit}/${score.total})`,
    ok,
    `missing: ${score.missing.join(", ")}\n${brief.slice(0, 400)}`
  );
  // Structured sections present
  check(
    `brief eval ${fx.name} has structured sections`,
    brief.includes("## Key decisions") && brief.includes("## Hot files")
  );
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll brief evals passed." : `\n${failures} brief eval(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
