#!/usr/bin/env bash
# Dogfood Lore on your real machine against a real project + Cursor history.
#
# Usage:
#   ./scripts/dogfood-local.sh [/path/to/your/project]
#
# Defaults to the current working directory.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT="${1:-$(pwd)}"
PROJECT="$(cd "$PROJECT" && pwd)"

CLI="$ROOT/dist/cli.js"

echo "==> Building lore…"
cd "$ROOT"
npm install --silent
npm run build --silent

if [[ ! -f "$CLI" ]]; then
  echo "Build failed: $CLI missing" >&2
  exit 1
fi

echo "==> Project: $PROJECT"
echo "==> Checking adapters…"
node "$CLI" -p "$PROJECT" init
node "$CLI" -p "$PROJECT" status

echo ""
echo "==> Capturing AI sessions + diffs…"
node "$CLI" -p "$PROJECT" capture

echo ""
echo "==> Graph snapshot…"
node "$CLI" -p "$PROJECT" status
node "$CLI" -p "$PROJECT" log -n 15

echo ""
echo "==> Cold-start brief (criterion 1)…"
node "$CLI" -p "$PROJECT" brief

echo ""
echo "==> MCP client config — paste into Cursor MCP settings:"
node "$CLI" -p "$PROJECT" mcp-config

cat <<EOF

==> Next manual checks on this machine

1. In Cursor MCP settings, add the JSON printed above, then restart MCP / Cursor.
2. In a new agent chat on this project, call:
     get_project_summary
   Expect: architecture + key decisions + failed attempts without re-explaining.
3. Call:
     why_file  path=<some file you changed with AI>
   Expect: reasoning thread + matching files/diff — not a random recent chat.
4. Leave capture running while you work:
     node "$CLI" -p "$PROJECT" watch
5. After a few real sessions, re-check:
     node "$CLI" -p "$PROJECT" brief --refresh
     node "$CLI" -p "$PROJECT" log -n 30

Optional LLM briefs:
  export ANTHROPIC_API_KEY=sk-...
  node "$CLI" -p "$PROJECT" brief --refresh

Dogfood automated criteria (fixtures): npm run dogfood
EOF
