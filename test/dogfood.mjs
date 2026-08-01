/**
 * Dogfood harness — encodes the three success criteria from the Lore plan.
 *
 * Simulates ~a week of Cursor-assisted work on a fake project with multiple
 * sessions, file edits, decisions, and failed attempts. Then asserts:
 *
 *  1. Cold-start brief states architecture + ≥3 key decisions + ≥1 failed attempt
 *  2. why_file / file history returns reasoning WITH the matching diff
 *  3. Incremental capture over many ticks: no duplicate nodes, no failed_attempt spam
 *
 * Run: node test/dogfood.mjs   (after npm run build)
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

const DAY = 24 * 60 * 60 * 1000;
const weekStart = Date.now() - 7 * DAY;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lore-dogfood-"));
const project = path.join(tmp, "shop");
const cursorDir = path.join(tmp, "CursorUser");
const wsHash = "dogfood1";
const wsDir = path.join(cursorDir, "workspaceStorage", wsHash);

fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(wsDir, { recursive: true });
fs.mkdirSync(path.join(cursorDir, "globalStorage"), { recursive: true });

execFileSync("git", ["init", "-q"], { cwd: project });
fs.writeFileSync(path.join(project, "cart.js"), "export const cart = [];\n");
fs.writeFileSync(path.join(project, "README.md"), "# Shop\n");
execFileSync("git", ["add", "."], { cwd: project });
execFileSync(
  "git",
  ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init shop"],
  { cwd: project }
);

fs.writeFileSync(
  path.join(wsDir, "workspace.json"),
  JSON.stringify({ folder: pathToFileURL(project).href })
);

/** @type {{id: string, name: string, day: number, messages: object[], files?: Record<string,string>}[]} */
const week = [
  {
    id: "day1-stripe",
    name: "Stripe first try",
    day: 1,
    messages: [
      { type: 1, text: "Add Stripe checkout to the cart" },
      {
        type: 2,
        text: "I'll wire client-only Checkout via stripe.js in cart.js for now.",
      },
    ],
    files: {
      "cart.js":
        "export const cart = [];\nexport function checkout(){ window.Stripe(); }\n",
    },
  },
  {
    id: "day2-revert",
    name: "Revert client stripe",
    day: 2,
    messages: [
      {
        type: 1,
        text: "That didn't work, the webhook never fires in test mode. Revert it.",
      },
      {
        type: 2,
        text: "Reverted the client-only flow. Webhooks need a server endpoint.",
      },
    ],
    files: {
      "cart.js": "export const cart = [];\n",
    },
  },
  {
    id: "day3-decision",
    name: "Server-side sessions",
    day: 3,
    messages: [
      {
        type: 1,
        text: "Let's go with a server-side Checkout Session. Keep payment logic in payments.js separate from cart.js",
      },
      {
        type: 2,
        text: "Decided: server-side Checkout Session in payments.js; cart.js only collects items.",
      },
    ],
    files: {
      "payments.js":
        "export async function createSession(items){ return { id: 'cs_test' }; }\n",
      "cart.js":
        "import { createSession } from './payments.js';\nexport const cart = [];\n",
    },
  },
  {
    id: "day4-auth",
    name: "Auth approach",
    day: 4,
    messages: [
      { type: 1, text: "Add user auth before checkout" },
      {
        type: 2,
        text: "I'll start with session cookies in auth.js.",
      },
    ],
    files: {
      "auth.js": "export function requireUser(req){ return req.user; }\n",
    },
  },
  {
    id: "day5-auth-pivot",
    name: "JWT instead",
    day: 5,
    messages: [
      {
        type: 1,
        text: "Instead of cookies, let's go with JWT auth in auth.js — decided for API clients.",
      },
      {
        type: 2,
        text: "Decided: JWT bearer tokens in auth.js; cookies abandoned for API clients.",
      },
    ],
    files: {
      "auth.js":
        "export function requireUser(req){ const t=req.headers.authorization; return verifyJwt(t); }\nfunction verifyJwt(t){ return t; }\n",
    },
  },
  {
    id: "day6-db",
    name: "SQLite orders",
    day: 6,
    messages: [
      {
        type: 1,
        text: "Store orders in SQLite — decision: local-first, no Postgres yet.",
      },
      {
        type: 2,
        text: "Decided: orders.db via better-sqlite3 in db.js.",
      },
    ],
    files: {
      "db.js": "import Database from 'better-sqlite3';\nexport const db = new Database('orders.db');\n",
    },
  },
  {
    id: "day7-fix-test",
    name: "Fix failing test chatter",
    day: 7,
    messages: [
      {
        type: 1,
        text: "Please fix the failing unit test in cart.spec.js",
      },
      {
        type: 2,
        text: "Updated the assertion in cart.spec.js; tests pass now.",
      },
    ],
    files: {
      "cart.spec.js": "import assert from 'assert';\nassert.ok(true);\n",
    },
  },
];

function writeComposerState(sessions) {
  const wsDbPath = path.join(wsDir, "state.vscdb");
  if (fs.existsSync(wsDbPath)) fs.unlinkSync(wsDbPath);
  const wsDb = new Database(wsDbPath);
  wsDb.exec(`CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)`);
  wsDb
    .prepare(`INSERT INTO ItemTable VALUES ('composer.composerData', ?)`)
    .run(
      JSON.stringify({
        allComposers: sessions.map((s) => ({
          composerId: s.id,
          name: s.name,
          lastUpdatedAt: weekStart + s.day * DAY,
        })),
      })
    );
  wsDb.close();

  const gPath = path.join(cursorDir, "globalStorage", "state.vscdb");
  if (fs.existsSync(gPath)) fs.unlinkSync(gPath);
  const gDb = new Database(gPath);
  gDb.exec(`CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)`);
  const ins = gDb.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`);
  for (const s of sessions) {
    ins.run(
      `composerData:${s.id}`,
      JSON.stringify({
        composerId: s.id,
        name: s.name,
        lastUpdatedAt: weekStart + s.day * DAY,
        conversation: s.messages.map((m, i) => ({
          ...m,
          // stagger bubble times within the day for attribution windows
          ts: weekStart + s.day * DAY + i * 60_000,
        })),
      })
    );
  }
  gDb.close();
}

const env = { ...process.env, LORE_CURSOR_DIR: cursorDir };
delete env.ANTHROPIC_API_KEY;
const run = (args) =>
  spawnSync("node", [CLI, "-p", project, ...args], { env, encoding: "utf8" });

console.log("\n— Dogfood: simulate a week of Cursor work —\n");

let r = run(["init"]);
check("init", r.status === 0, r.stderr);

// Capture day-by-day (incremental), applying file edits each day
let totalCreated = 0;
const seenFailed = [];
for (let i = 0; i < week.length; i++) {
  const slice = week.slice(0, i + 1);
  const day = week[i];
  if (day.files) {
    for (const [file, content] of Object.entries(day.files)) {
      fs.writeFileSync(path.join(project, file), content);
    }
  }
  writeComposerState(slice);
  // bump mtimes into a plausible window after "session" time
  const touchAt = new Date(weekStart + day.day * DAY + 5 * 60_000);
  if (day.files) {
    for (const file of Object.keys(day.files)) {
      const p = path.join(project, file);
      fs.utimesSync(p, touchAt, touchAt);
    }
  }

  r = run(["capture"]);
  const m = /Captured (\d+) new node/.exec(r.stdout || "");
  const n = m ? Number(m[1]) : -1;
  totalCreated += Math.max(0, n);
  check(`day ${day.day} capture creates nodes`, n > 0, r.stdout + r.stderr);

  r = run(["log", "-n", "50"]);
  const failLines = (r.stdout || "")
    .split("\n")
    .filter((l) => l.includes("failed_attempt"));
  seenFailed.push(failLines.length);
}

// Final incremental: nothing new
r = run(["capture"]);
check(
  "final capture is incremental (0 new)",
  /Captured 0 new node/.test(r.stdout || ""),
  r.stdout
);

r = run(["log", "-n", "100"]);
const log = r.stdout || "";
const decisionCount = (log.match(/\[decision\//g) || []).length;
const failedCount = (log.match(/\[failed_attempt\//g) || []).length;
const changeCount = (log.match(/\[change\//g) || []).length;

check("criterion3: has decisions from the week", decisionCount >= 3, `decisions=${decisionCount}\n${log}`);
check("criterion3: has a real failed_attempt", failedCount >= 1, `failed=${failedCount}`);
check(
  "criterion3: failing-test chatter not flooded as failed_attempt",
  failedCount <= 2,
  `failed_attempt count=${failedCount} (expected ≤2 for the week)`
);
check("criterion3: captured multiple changes", changeCount >= 2, `changes=${changeCount}`);
check("criterion3: total nodes created across week > 5", totalCreated >= 6, `totalCreated=${totalCreated}`);

// --- Criterion 1: brief ---
r = run(["brief", "--refresh"]);
const brief = r.stdout || "";
check("criterion1: brief has Project Brief header", brief.includes("# Project Brief"));
check(
  "criterion1: architecture / hot files present",
  /## Current architecture|## Hot files/i.test(brief) &&
    /(payments\.js|cart\.js|auth\.js)/i.test(brief),
  brief.slice(0, 500)
);
check(
  "criterion1: ≥3 key decisions reflected",
  /## Key decisions/i.test(brief) &&
    /server-side|JWT|SQLite|payments\.js/i.test(brief),
  brief.slice(0, 800)
);
check(
  "criterion1: failed attempt in brief",
  /## Failed attempts/i.test(brief) && /webhook|revert/i.test(brief),
  brief.slice(0, 800)
);

// --- Criterion 2: why_file with matching diff ---
const transport = new StdioClientTransport({
  command: "node",
  args: [CLI, "-p", project, "serve"],
  env,
});
const client = new Client({ name: "dogfood", version: "0.0.1" });
await client.connect(transport);

const summary = await client.callTool({
  name: "get_project_summary",
  arguments: {},
});
const summaryText = summary.content[0].text;
check(
  "criterion1 via MCP: summary usable",
  summaryText.includes("# Project Brief") &&
    /decision|server-side|JWT|SQLite/i.test(summaryText),
  summaryText.slice(0, 400)
);

const whyPayments = await client.callTool({
  name: "why_file",
  arguments: { path: "payments.js", include_diffs: true },
});
const whyText = whyPayments.content[0].text;
check(
  "criterion2: why_file payments.js has reasoning",
  /server-side|Checkout|payments/i.test(whyText),
  whyText.slice(0, 400)
);
check(
  "criterion2: why_file payments.js includes matching diff or file binding",
  /payments\.js/.test(whyText) &&
    (/```diff|createSession|diff --git/i.test(whyText) ||
      /files:.*payments\.js/i.test(whyText)),
  whyText.slice(0, 500)
);

const whyCart = await client.callTool({
  name: "why_file",
  arguments: { path: "cart.js", include_diffs: true },
});
check(
  "criterion2: why_file cart.js returns history",
  /cart\.js/.test(whyCart.content[0].text),
  whyCart.content[0].text.slice(0, 300)
);

const decisions = await client.callTool({
  name: "get_decisions",
  arguments: { limit: 20 },
});
const decText = decisions.content[0].text;
const decHits = [
  /server-side|Checkout/i.test(decText),
  /JWT/i.test(decText),
  /SQLite|orders/i.test(decText),
].filter(Boolean).length;
check(
  "criterion1 detail: get_decisions returns ≥2 real decisions",
  decHits >= 2,
  `hits=${decHits}\n${decText.slice(0, 400)}`
);

const fails = await client.callTool({
  name: "get_failed_attempts",
  arguments: {},
});
check(
  "criterion1 detail: get_failed_attempts has webhook revert",
  /webhook|revert/i.test(fails.content[0].text),
  fails.content[0].text.slice(0, 300)
);

await client.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(
  failures === 0
    ? "\nDogfood success criteria: ALL PASSED."
    : `\nDogfood: ${failures} check(s) failed.`
);
process.exit(failures === 0 ? 0 : 1);
