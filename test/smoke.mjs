/**
 * End-to-end smoke test.
 *
 * 1. Builds a fake project + fake Cursor storage (globalStorage/workspaceStorage
 *    SQLite files in the real schema) under a temp dir.
 * 2. Runs `lore init` + `lore capture` against it (real adapter code path).
 * 3. Checks the graph, search, brief.
 * 4. Connects a real MCP client over stdio to `lore serve` and calls both tools.
 */
import Database from "better-sqlite3";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "cli.js");

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`);
  if (!cond) failures++;
}

// --- 1. fake project -------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lore-smoke-"));
const project = path.join(tmp, "demo-app");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "app.js"), "console.log('v1');\n");
execFileSync("git", ["init", "-q"], { cwd: project });
execFileSync("git", ["add", "."], { cwd: project });
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: project });
// uncommitted change so captureDiff has something to attach
fs.writeFileSync(path.join(project, "app.js"), "console.log('v2 with stripe');\n");

// --- fake Cursor storage ----------------------------------------------------
const cursorDir = path.join(tmp, "CursorUser");
const wsHash = "abc123";
const wsDir = path.join(cursorDir, "workspaceStorage", wsHash);
fs.mkdirSync(wsDir, { recursive: true });
fs.mkdirSync(path.join(cursorDir, "globalStorage"), { recursive: true });
fs.writeFileSync(
  path.join(wsDir, "workspace.json"),
  JSON.stringify({ folder: pathToFileURL(project).href })
);

const composerId = "comp-001";
const now = Date.now();

const wsDb = new Database(path.join(wsDir, "state.vscdb"));
wsDb.exec(`CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)`);
wsDb
  .prepare(`INSERT INTO ItemTable VALUES ('composer.composerData', ?)`)
  .run(
    JSON.stringify({
      allComposers: [{ composerId, name: "Payments integration", lastUpdatedAt: now }],
    })
  );
wsDb.close();

const gDb = new Database(path.join(cursorDir, "globalStorage", "state.vscdb"));
gDb.exec(`CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)`);
gDb
  .prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`)
  .run(
    `composerData:${composerId}`,
    JSON.stringify({
      composerId,
      name: "Payments integration",
      lastUpdatedAt: now,
      conversation: [
        { type: 1, text: "Add Stripe checkout to the cart page" },
        { type: 2, text: "I'll add Stripe. First attempt: client-only Checkout via stripe.js redirect in cart.js." },
        { type: 1, text: "That didn't work, the webhook never fires in test mode. Revert it." },
        { type: 2, text: "Reverted the client-only flow. The webhook failed because test mode needs a server endpoint." },
        { type: 1, text: "Let's go with a server-side checkout session instead, keep payment logic in payments.js separate from cart.js" },
        { type: 2, text: "Decided: server-side Checkout Session in payments.js, cart.js only collects items. This split keeps webhook handling testable." },
      ],
    })
  );
gDb.close();

// --- 2. init + capture ------------------------------------------------------
const env = { ...process.env, LORE_CURSOR_DIR: cursorDir };
delete env.ANTHROPIC_API_KEY; // force heuristic brief — deterministic test
const run = (args) =>
  spawnSync("node", [CLI, "-p", project, ...args], { env, encoding: "utf8" });

let r = run(["init"]);
check("lore init", r.status === 0 && r.stdout.includes("Initialized"), r.stderr);

r = run(["capture"]);
check("lore capture finds session", r.status === 0 && /Captured [1-9]\d* new node/.test(r.stdout), r.stdout + r.stderr);

// idempotent: second capture creates nothing new
r = run(["capture"]);
check("capture is incremental", r.status === 0 && /Captured 0 new node/.test(r.stdout), r.stdout);

// --- 3. graph inspection ----------------------------------------------------
r = run(["log"]);
check("log shows failed_attempt", r.stdout.includes("failed_attempt"), r.stdout);
check("log shows decision", r.stdout.includes("decision"), r.stdout);

r = run(["query", "why is payment logic split"]);
check("FTS answers natural-language query", r.stdout.includes("payments.js"), r.stdout);

r = run(["brief"]);
check("brief has decisions section", r.stdout.includes("## Key decisions") && r.stdout.includes("server-side"), r.stdout);
check("brief has failed attempts", r.stdout.includes("## Failed attempts") && /webhook|revert/i.test(r.stdout), r.stdout);

r = run(["add", "Use SQLite for storage", "-m", "No server dependency", "-k", "decision"]);
check("manual add works", r.status === 0 && r.stdout.includes("Recorded decision"), r.stderr);

// --- 4. MCP server ----------------------------------------------------------
const transport = new StdioClientTransport({
  command: "node",
  args: [CLI, "-p", project, "serve"],
  env,
});
const client = new Client({ name: "smoke", version: "0.0.1" });
await client.connect(transport);

const tools = await client.listTools();
const names = tools.tools.map((t) => t.name).sort();
check(
  "MCP exposes lore tools",
  names.includes("get_project_summary") &&
    names.includes("query_change_graph") &&
    names.includes("why_file") &&
    names.includes("get_decisions") &&
    names.includes("get_failed_attempts"),
  names.join(",")
);

const summary = await client.callTool({ name: "get_project_summary", arguments: {} });
const summaryText = summary.content[0].text;
check("get_project_summary returns brief", summaryText.includes("# Project Brief"), summaryText.slice(0, 200));
check("summary includes graph stats", /Graph: \d+ nodes/.test(summaryText));

const q = await client.callTool({
  name: "query_change_graph",
  arguments: { mode: "search", query: "webhook test mode" },
});
check("query_change_graph search finds webhook failure", q.content[0].text.includes("webhook"), q.content[0].text.slice(0, 200));

// thread walk: search for the decision node, then walk its thread
const recent = await client.callTool({
  name: "query_change_graph",
  arguments: { mode: "recent", limit: 5 },
});
const idMatch = recent.content[0].text.match(/- id: ([0-9a-f]{16})/);
check("recent returns node ids", !!idMatch);
if (idMatch) {
  const thread = await client.callTool({
    name: "query_change_graph",
    arguments: { mode: "thread", query: idMatch[1] },
  });
  check("thread walk returns causal chain", thread.content[0].text.includes("What led here"), thread.content[0].text.slice(0, 200));
}

const fileQ = await client.callTool({
  name: "query_change_graph",
  arguments: { mode: "file", query: "app.js" },
});
check("file history finds diff-attached node", fileQ.content[0].text.includes("app.js"), fileQ.content[0].text.slice(0, 200));

const why = await client.callTool({
  name: "why_file",
  arguments: { path: "app.js" },
});
check("why_file returns history", why.content[0].text.includes("app.js"), why.content[0].text.slice(0, 200));

const decisions = await client.callTool({ name: "get_decisions", arguments: {} });
check("get_decisions returns decision", /server-side|decision|SQLite/i.test(decisions.content[0].text), decisions.content[0].text.slice(0, 200));

const fails = await client.callTool({ name: "get_failed_attempts", arguments: {} });
check("get_failed_attempts returns failure", /webhook|revert/i.test(fails.content[0].text), fails.content[0].text.slice(0, 200));

// set-kind correction
r = run(["log", "-n", "50"]);
const failId = (r.stdout.match(/^([0-9a-f]{16}).*failed_attempt/m) || [])[1];
if (failId) {
  r = run(["set-kind", failId, "note"]);
  check("set-kind corrects node", r.status === 0 && r.stdout.includes("failed_attempt → note"), r.stdout + r.stderr);
} else {
  check("set-kind corrects node", false, "no failed_attempt id in log");
}

await client.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(failures === 0 ? "\nAll smoke tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
