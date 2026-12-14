#!/usr/bin/env bash
# Read-only hazardous event attachments migration audit report for system administrators.
# Usage:
#   ./scripts/check-he-attachments-migration.sh [--database <name>] [--format text|markdown|json] [--out <path>] [--limit <n>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -x "$REPO_ROOT/node_modules/.bin/tsx" ]; then
	exec "$REPO_ROOT/node_modules/.bin/tsx" "$REPO_ROOT/scripts/check-he-attachments-migration.ts" "$@"
fi

exec npx tsx "$REPO_ROOT/scripts/check-he-attachments-migration.ts" "$@"
