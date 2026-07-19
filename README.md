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
| `query_change_graph` | `search` / `file` / `thread` / `recent` queries over the reasoning graph |

### LLM-compressed briefs

Set `ANTHROPIC_API_KEY` and Lore distills the raw history with Claude (`claude-opus-4-8` by default; override with `LORE_MODEL`). Without a key it falls back to a deterministic heuristic digest, so nothing breaks offline. Briefs are cached and regenerate only when the graph grows.

## CLI reference

| Command | What it does |
|---|---|
| `lore init` | Create `.lore/lore.db` in the project |
| `lore capture` | One-shot capture from supported platforms |
| `lore watch [-i 60]` | Capture daemon (polling) |
| `lore add <title> -m <why> -k decision\|failed_attempt\|note` | Manually record reasoning |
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
  db/database.ts           SQLite schema (nodes, edges, meta, FTS5)
  db/graph.ts              graph operations: insert, search, thread walk
  capture/cursor.ts        Cursor adapter — reads workspaceStorage/globalStorage state.vscdb
  capture/git.ts           diff + commit capture
  capture/pipeline.ts      sessions → exchange nodes + causal edges + diff attachment
  summarize/compressor.ts  LLM (Claude) brief compression + heuristic fallback
  mcp/server.ts            MCP server: get_project_summary, query_change_graph
  cli.ts                   commander CLI + watch daemon
```

**Node kinds:** `change`, `decision`, `failed_attempt`, `session`, `note`. Exchanges are classified heuristically at capture time (e.g. "revert / didn't work" → `failed_attempt`; "let's go with / decided" → `decision`).

**Edges:** `causes` (the reasoning thread), `part_of` (exchange → session), plus `supersedes` / `reverts` / `follows` / `relates_to` reserved for richer linking.

**Cursor adapter:** finds the `workspaceStorage/<hash>/workspace.json` matching your project, lists composer sessions from `composer.composerData`, loads conversations from `globalStorage/state.vscdb` (`composerData:*`, with `bubbleId:*` fallback for newer builds), and also reads the legacy `aichat` panel format. All parsing is defensive — Cursor's format is undocumented and shifts between releases. Capture is incremental (cursors stored in the `meta` table).

## Testing

```sh
npm test
```

The smoke test builds a fake project plus fake Cursor storage (real SQLite schema), runs init/capture/query/brief through the CLI, then connects a real MCP client over stdio and exercises both tools — 16 assertions end to end.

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

- Adapters: Claude Code (JSONL transcripts), Windsurf, Lovable/Bolt/v0 (API-based)
- Per-exchange diff attribution (filesystem watcher correlating saves to chat turns)
- LLM-assisted edge inference (`supersedes`/`reverts` detection at capture time)
- Brief quality iteration — this is the surface where the product lives or dies
