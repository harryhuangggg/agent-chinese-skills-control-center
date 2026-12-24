# macOS development and release notes

This guide targets an Apple Silicon Mac running macOS 14 or later. It documents a development and verification procedure; it is not evidence that this repository has been manually accepted on a particular Mac.

## Environment check

The repository provides a setup script for Apple's command-line tools, Homebrew, Node 24, Rust, GitHub CLI, and Git. Run it from the repository root:

```bash
./scripts/setup-macos-dev.sh
./scripts/check-macos-dev.sh
```

The setup script opens the official [Codex / ChatGPT download page](https://chatgpt.com/download/). Install Codex from that page and confirm its command-line entry point if you intend to use the MCP plugin. `gh auth login` remains a separate interactive step when GitHub CLI is not signed in.

The check script verifies the local environment. Its expected output includes:

```bash
uname -m                 # expected: arm64
sw_vers -productVersion  # expected: 14.x or later
node --version           # expected: v24.x or later
rustc --version
cargo --version
gh --version
codex --version          # if Codex CLI is installed
```

## Clone and verify

```bash
git clone https://github.com/harryhuangggg/agent-chinese-skills-control-center.git
cd agent-chinese-skills-control-center
./scripts/check-macos-dev.sh
npm ci
npm run lint
npm run build
npm run test:skill-center
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri:dev
```

The MCP tests need Node 24 because `mcp-server/core.mjs` imports `node:sqlite`. The project now includes a cross-platform Node installer with a POSIX macOS entry point. Install the local Skill Center plugin with:

```bash
./scripts/install-skill-center.sh
```

`./scripts/launch-chatgpt-skill-center.sh` can then ask macOS to open Skills Manager and Codex. These entry points are implemented; the full workflow is still awaiting manual verification on a physical Apple Silicon Mac.
