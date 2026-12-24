#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
NODE_PATH=${CODEX_SKILL_CENTER_NODE:-}

if [ -z "$NODE_PATH" ]; then
  NODE_PATH=$(command -v node || true)
fi
if [ -z "$NODE_PATH" ]; then
  echo "Node.js 24 or newer was not found. Set CODEX_SKILL_CENTER_NODE." >&2
  exit 1
fi

NODE_VERSION=$("$NODE_PATH" --version 2>/dev/null || true)
NODE_MAJOR=$(printf '%s' "$NODE_VERSION" | sed 's/^v//; s/\..*$//')
case "$NODE_MAJOR" in
  ''|*[!0-9]*)
    echo "Could not read the Node.js version from $NODE_PATH." >&2
    exit 1
    ;;
esac
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Node.js 24 or newer is required; $NODE_PATH reported $NODE_VERSION." >&2
  exit 1
fi

exec "$NODE_PATH" "$SCRIPT_DIR/install-skill-center.mjs" \
  --project-root "$PROJECT_ROOT" \
  --node "$NODE_PATH" \
  "$@"
