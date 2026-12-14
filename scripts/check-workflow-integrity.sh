#!/usr/bin/env bash
# Read-only workflow integrity diagnostic report for system administrators.
# Usage:
#   ./scripts/check-workflow-integrity.sh [--database <name>] [--format text|markdown|json] [--out <path>] [--limit <n>]
#   docker compose exec -T app ./scripts/check-workflow-integrity.sh --database db_training_x
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -x "$REPO_ROOT/node_modules/.bin/tsx" ]; then
	exec "$REPO_ROOT/node_modules/.bin/tsx" "$REPO_ROOT/scripts/check-workflow-integrity.ts" "$@"
fi

exec npx tsx "$REPO_ROOT/scripts/check-workflow-integrity.ts" "$@"
