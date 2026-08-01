/**
 * Unit tests for classification, FTS sanitization, diff attribution helpers,
 * edge semantics, brief cache invalidation, and file index.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb } from "../dist/db/database.js";
import { LoreGraph, THREAD_RELATIONS, CAUSAL_RELATIONS } from "../dist/db/graph.js";
import {
  classifyExchange,
  isAmbiguousExchange,
  toExchanges,
} from "../dist/capture/classify.js";
import {
  pathsMentionedInText,
  captureDiffForFiles,
  filesModifiedInWindow,
} from "../dist/capture/git.js";
import { runCapture } from "../dist/capture/pipeline.js";
import { getProjectBrief, scoreBrief } from "../dist/summarize/compressor.js";
import { ClaudeCodeAdapter, claudeProjectSlug } from "../dist/capture/claude-code.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`);
  if (!cond) failures++;
}

// --- classify --------------------------------------------------------------
{
  const failed = toExchanges([
    { role: "user", text: "That didn't work, revert the client-only Stripe flow." },
    { role: "assistant", text: "Reverted. Webhooks need a server endpoint." },
  ])[0];
  check("classify failed_attempt from user revert", classifyExchange(failed) === "failed_attempt");

  const decision = toExchanges([
    { role: "user", text: "Let's go with server-side Checkout Session." },
    { role: "assistant", text: "Decided: payments.js owns sessions; cart.js collects items." },
  ])[0];
  check("classify decision from let's go with", classifyExchange(decision) === "decision");

  const pivot = toExchanges([
    {
      role: "user",
      text: "Instead of cookies, let's go with JWT auth in auth.js — decided for API clients.",
    },
    {
      role: "assistant",
      text: "Decided: JWT bearer tokens in auth.js; cookies abandoned for API clients.",
    },
  ])[0];
  check("classify pivot 'abandoned for X' as decision", classifyExchange(pivot) === "decision");

  const noisy = toExchanges([
    { role: "user", text: "Please fix the failing unit test in parser.spec.ts" },
    { role: "assistant", text: "Updated the assertion; tests pass now." },
  ])[0];
  check("classify does not tag 'failing test' as failed_attempt", classifyExchange(noisy) === "change");

  check("ambiguous soft fail detected", isAmbiguousExchange(noisy) === true);
}

// --- paths mentioned -------------------------------------------------------
{
  const paths = pathsMentionedInText(
    "Move webhook handling into payments.js and leave cart.js alone"
  );
  check("pathsMentionedInText finds payments.js", paths.includes("payments.js"));
  check("pathsMentionedInText finds cart.js", paths.includes("cart.js"));
}

// --- graph: follows vs part_of thread walk ---------------------------------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lore-unit-"));
  const db = openDb(tmp, true);
  const g = new LoreGraph(db);
  const session = g.insertNode({
    ts: 1,
    kind: "session",
    platform: "manual",
    sessionId: "s1",
    title: "sess",
    reasoning: null,
    diff: null,
    files: [],
    meta: {},
  });
  const a = g.insertNode({
    ts: 2,
    kind: "change",
    platform: "manual",
    sessionId: "s1",
    title: "a",
    reasoning: "first",
    diff: null,
    files: ["a.ts"],
    meta: {},
  });
  const b = g.insertNode({
    ts: 3,
    kind: "decision",
    platform: "manual",
    sessionId: "s1",
    title: "b",
    reasoning: "second",
    diff: null,
    files: ["b.ts"],
    meta: {},
  });
  g.insertEdge(a.id, session.id, "part_of");
  g.insertEdge(b.id, session.id, "part_of");
  g.insertEdge(a.id, b.id, "follows");
  g.insertEdge(b.id, a.id, "supersedes");

  const t = g.thread(b.id);
  check("thread includes follows ancestor", t.ancestors.some((n) => n.id === a.id));
  check("thread excludes session via part_of", !t.ancestors.some((n) => n.kind === "session"));

  const causal = g.causalThread(b.id);
  check("causal thread includes supersedes", causal.descendants.some((n) => n.id === a.id) || causal.ancestors.some((n) => n.id === a.id));
  check("THREAD_RELATIONS omits part_of", !THREAD_RELATIONS.includes("part_of"));
  check("CAUSAL_RELATIONS omits follows", !CAUSAL_RELATIONS.includes("follows"));

  // exact file index
  const hits = g.nodesTouchingFile("a.ts");
  check("exact file index finds a.ts", hits.some((n) => n.id === a.id));
  const miss = g.nodesTouchingFile("nope.ts");
  check("exact file index misses unknown", miss.length === 0);

  // brief cache invalidates on content change not just count
  delete process.env.ANTHROPIC_API_KEY;
  const brief1 = await getProjectBrief(g, tmp);
  const brief2 = await getProjectBrief(g, tmp);
  check("brief cache returns same when unchanged", brief1 === brief2);
  g.attachDiff(a.id, "diff --git a/a.ts", ["a.ts"]);
  const brief3 = await getProjectBrief(g, tmp);
  check("brief regenerates after attachDiff", brief3 !== brief1 || brief3.includes("a.ts"));

  // set-kind correction path
  check("setKind works", g.setKind(a.id, "note") === true);
  check("setKind persisted", g.getNode(a.id)?.kind === "note");

  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- diff attribution time window ------------------------------------------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lore-diff-"));
  const project = path.join(tmp, "proj");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q"], { cwd: project });
  fs.writeFileSync(path.join(project, "app.js"), "v1\n");
  execFileSync("git", ["add", "."], { cwd: project });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
    cwd: project,
  });
  const t0 = Date.now() - 10_000;
  // touch file now
  fs.writeFileSync(path.join(project, "app.js"), "v2\n");
  const modified = filesModifiedInWindow(project, t0, Date.now() + 1000);
  check("filesModifiedInWindow sees app.js", modified.includes("app.js"));
  const snap = captureDiffForFiles(project, ["app.js"], null);
  check("captureDiffForFiles returns diff", snap.diff.includes("app.js") || snap.diff.includes("v2"), snap.diff.slice(0, 120));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- Claude Code adapter fixture -------------------------------------------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lore-claude-"));
  const project = path.join(tmp, "myapp");
  fs.mkdirSync(project);
  const claudeRoot = path.join(tmp, "claude-projects");
  const slug = claudeProjectSlug(project);
  const sessDir = path.join(claudeRoot, slug);
  fs.mkdirSync(sessDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    path.join(sessDir, "session-1.jsonl"),
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "Add auth" }, timestamp: now - 1000 }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: "I'll add JWT auth in auth.ts" },
        timestamp: now,
      }),
    ].join("\n")
  );
  process.env.LORE_CLAUDE_DIR = claudeRoot;
  const adapter = new ClaudeCodeAdapter();
  check("claude adapter available", adapter.available());
  const sessions = await adapter.capture(project, 0);
  check("claude adapter captures jsonl", sessions.length === 1 && sessions[0].messages.length === 2, String(sessions.length));
  delete process.env.LORE_CLAUDE_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- scoreBrief helper -----------------------------------------------------
{
  const s = scoreBrief("# Project Brief\n## Key decisions\n- use sqlite", ["sqlite", "postgres"]);
  check("scoreBrief counts hits", s.hit === 1 && s.total === 2 && s.missing.includes("postgres"));
}

console.log(failures === 0 ? "\nAll unit tests passed." : `\n${failures} unit test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
