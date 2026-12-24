#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This setup must run on macOS." >&2
  exit 1
fi
if [ "$(uname -m)" != "arm64" ]; then
  echo "This setup targets Apple Silicon (arm64)." >&2
  exit 1
fi

if ! xcode-select -p >/dev/null 2>&1; then
  echo "Starting the Xcode Command Line Tools installer. Rerun this script after it finishes."
  xcode-select --install
  exit 2
fi

if ! command -v brew >/dev/null 2>&1; then
  echo "Installing Homebrew from brew.sh. The official installer may ask for your macOS password."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  if [ -x /opt/homebrew/bin/brew ]; then
    eval "$(/opt/homebrew/bin/brew shellenv)"
  fi
fi

brew install node@24 rustup gh git
brew link --overwrite node@24
rustup default stable

echo "Opening the official Codex/ChatGPT for macOS download page."
open "https://chatgpt.com/download/"

echo "Run 'gh auth login' if GitHub CLI is not signed in yet."
"$SCRIPT_DIR/check-macos-dev.sh"
