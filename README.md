# Lore

**Git versions code. Lore versions understanding.**

Lore is a platform-agnostic tool for capturing AI-assisted development context, storing it in a queryable graph, and serving it back to any coding agent through MCP.

AI coding platforms (Cursor, Lovable, Bolt, v0, Replit, Windsurf) are walled gardens. When you move a project between them, the code transfers via Git — but the decisions, failed attempts, and reasoning behind every change are lost. You re-explain the entire project to a new AI from scratch, every time.

Lore is a platform-agnostic plugin that captures AI chat logs, decisions, and reasoning alongside code diffs, stores them as a queryable graph in SQLite, and serves that context to **any** AI coding tool via [MCP](https://modelcontextprotocol.io).

## How it works

Each node in Lore's graph is *a change plus the reasoning that caused it*: the code diff (what), the AI chat exchange that produced it (why), the platform, a timestamp, and causal edges to related nodes. Two layers serve it back:

- **Layer 1 — Cold start.** A new AI platform opening the project reads one compressed brief (`get_project_summary`): what the project is, current architecture, key decisions, failed attempts, loose ends.
- **Layer 2 — Live queries.** While working, the AI queries the graph interactively (`query_change_graph`): *"why is payment logic split across two files?"*, *"what was tried before this approach?"* — and walks the exact reasoning thread.

## Install & quick start

### Prerequisites

- Node.js 20+
- npm

### Local setup

```sh
npm install && npm run build

# in your project directory:
node /path/to/lore/dist/cli.js init       # creates .lore/lore.db
node /path/to/lore/dist/cli.js capture    # one-shot: ingest existing Cursor sessions
node /path/to/lore/dist/cli.js watch      # or run as a daemon (polls every 60s)
```

(Or `npm link` in this repo to get a global `lore` command.)

### Connect an AI tool via MCP

`lore mcp-config` prints the snippet; the shape is:

```json
{
  "mcpServers": {
    "lore": {
      "command": "node",
      "args": ["/path/to/lore/dist/cli.js", "-p", "/path/to/your/project", "serve"]
    }
  }
}
```

Add it to any MCP-capable tool (Claude Code, Cursor, Windsurf, …). The tool gets:

| MCP tool | Purpose |
|---|---|
| `get_project_summary` | Compressed project brief — read once on cold start |
| `why_file` | Reasoning (+ diffs) for a specific path |
| `get_decisions` | Curated architectural/product decisions |
| `get_failed_attempts` | Abandoned approaches — call before retrying |
| `query_change_graph` | `search` / `file` / `thread` / `recent` over the reasoning graph |

### LLM-compressed briefs

Set `ANTHROPIC_API_KEY` and Lore distills the raw history with Claude (`claude-opus-4-8` by default; override with `LORE_MODEL`). Without a key it falls back to a deterministic heuristic digest, so nothing breaks offline. Briefs are cached and regenerate only when the graph grows.

## CLI reference

| Command | What it does |
|---|---|
| `lore init` | Create `.lore/lore.db` in the project |
| `lore capture` | One-shot capture from supported platforms |
| `lore watch [-i 60]` | Capture daemon (polling) |
| `lore add <title> -m <why> -k decision\|failed_attempt\|note` | Manually record reasoning |
| `lore set-kind <id> <kind>` | Correct a node's kind (stored as training signal) |
| `lore log` / `lore show <id>` | Inspect the graph / walk a node's causal thread |
| `lore query <text>` | Full-text search reasoning, titles, files |
| `lore brief [--refresh]` | Print the cold-start brief |
| `lore status` | Graph stats + adapter availability |
| `lore serve` | MCP server on stdio |
| `lore mcp-config` | Print MCP client config JSON |

## Architecture

```
src/
  types.ts                 node/edge/adapter contracts
  db/database.ts           SQLite schema + versioned migrations (nodes, edges, meta, FTS5, node_files)
  db/graph.ts              graph ops: insert, exact file index, causal/temporal thread walks
  capture/cursor.ts        Cursor adapter — workspaceStorage/globalStorage state.vscdb
  capture/claude-code.ts   Claude Code adapter — ~/.claude/projects JSONL transcripts
  capture/windsurf.ts      Windsurf adapter — VS Code-like state.vscdb chat/cascade keys
  capture/classify.ts      exchange kind heuristics (+ optional LLM for ambiguous cases)
  capture/link.ts          supersedes/reverts inference
  capture/git.ts           diff capture, per-file diffs, mtime windows
  capture/pipeline.ts      sessions → exchange nodes + follows/part_of + time-window diff attribution
  summarize/compressor.ts  LLM (Claude) brief compression + heuristic fallback + content-hash cache
  mcp/server.ts            MCP: get_project_summary, query_change_graph, why_file, get_decisions, get_failed_attempts
  cli.ts                   commander CLI + non-overlapping watch daemon
```

**Node kinds:** `change`, `decision`, `failed_attempt`, `session`, `note`. Exchanges are classified from user intent + assistant conclusion (not the whole blob). Correct with `lore set-kind <id> <kind>`.

**Edges:** `follows` (turn order in a session), `part_of` (exchange → session), `supersedes` / `reverts` (inferred), `causes` / `relates_to` reserved. Thread walks exclude `part_of` so session containers do not pollute reasoning chains.

**Diff attribution:** files modified in an exchange's time window (and paths mentioned in the exchange) are attached to that node — not the whole working-tree diff on the newest node.

**Adapters:** Cursor (primary), Claude Code (JSONL), Windsurf (local storage). Capture is incremental (cursors in `meta`); sessions are deduped by content fingerprint when platform IDs reshuffle.

## Testing

```sh
npm test
```

`npm test` runs the TypeScript build, an end-to-end smoke test (fake Cursor storage → CLI → MCP), unit tests (classification, edge semantics, file index, brief cache, Claude adapter fixture), and a small brief-quality eval over fixture projects.

## Publish to GitHub

1. Create a new repository on GitHub.
2. In this project folder, run:

```sh
git init
git branch -M main
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

3. If you want, enable GitHub Actions for CI; the workflow in [.github/workflows/ci.yml](.github/workflows/ci.yml) will run your tests automatically.

## Roadmap

- Lovable / Bolt / v0 adapters (API / export based)
- Brief quality iteration with larger eval sets — this is the surface where the product lives or dies
- Richer `causes` linking beyond temporal `follows` + inferred supersedes/reverts

## Dogfooding

Success criteria are automated in `npm run dogfood` (week-long simulated Cursor project):

1. Cold-start brief covers architecture + key decisions + failed attempts
2. `why_file` returns reasoning with matching file/diff binding
3. Incremental capture over many days without `failed_attempt` spam

On a real machine with Cursor installed:

```sh
lore init && lore capture && lore brief
lore watch          # polls adapters + watches filesystem for live diff hints
lore serve          # MCP for your coding agent
```
