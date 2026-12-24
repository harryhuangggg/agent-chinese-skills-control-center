#!/bin/sh
set -u

failures=0

check_command() {
  name=$1
  if command -v "$name" >/dev/null 2>&1; then
    printf 'OK   %-12s %s\n' "$name" "$(command -v "$name")"
  else
    printf 'MISS %-12s not found\n' "$name" >&2
    failures=$((failures + 1))
  fi
}

OS_NAME=$(uname -s)
ARCH=$(uname -m)
printf 'OS           %s\n' "$OS_NAME"
printf 'Architecture %s\n' "$ARCH"
if [ "$OS_NAME" != "Darwin" ]; then
  echo "This check must run on macOS." >&2
  failures=$((failures + 1))
else
  sw_vers
  MACOS_VERSION=$(sw_vers -productVersion)
  MACOS_MAJOR=$(printf '%s' "$MACOS_VERSION" | sed 's/\..*$//')
  if [ -z "$MACOS_MAJOR" ] || [ "$MACOS_MAJOR" -lt 14 ] 2>/dev/null; then
    echo "macOS 14 or newer is required; found $MACOS_VERSION." >&2
    failures=$((failures + 1))
  fi
fi
if [ "$ARCH" != "arm64" ]; then
  echo "Expected Apple Silicon arm64; got $ARCH." >&2
  failures=$((failures + 1))
fi

if xcode-select -p >/dev/null 2>&1; then
  printf 'OK   %-12s %s\n' "Xcode CLT" "$(xcode-select -p)"
else
  echo "MISS Xcode Command Line Tools; run: xcode-select --install" >&2
  failures=$((failures + 1))
fi

for command_name in brew node npm rustc cargo git gh; do
  check_command "$command_name"
done

if command -v node >/dev/null 2>&1; then
  NODE_VERSION=$(node --version 2>/dev/null || true)
  NODE_MAJOR=$(printf '%s' "$NODE_VERSION" | sed 's/^v//; s/\..*$//')
  if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 24 ] 2>/dev/null; then
    echo "Node.js 24 or newer is required; found $NODE_VERSION." >&2
    failures=$((failures + 1))
  fi
fi

if command -v gh >/dev/null 2>&1; then
  gh auth status || failures=$((failures + 1))
fi

if [ "$failures" -ne 0 ]; then
  printf '\nEnvironment check failed with %s issue(s).\n' "$failures" >&2
  exit 1
fi

echo "Environment check passed for Apple Silicon macOS development."
