param([string]$NodePath = "")

$ErrorActionPreference = "Stop"
$pluginRoot = Split-Path -Parent $PSScriptRoot
$serverPath = Join-Path $pluginRoot "mcp-server\server.mjs"

function Test-CompatibleNode {
  param([string]$Candidate)
  if (-not $Candidate -or -not (Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
  try {
    $version = & $Candidate --version 2>$null
    return [int](($version -replace '^v', '').Split('.')[0]) -ge 24
  } catch {
    return $false
  }
}

$candidates = @($NodePath, $env:CODEX_SKILL_CENTER_NODE)
$command = Get-Command "node.exe" -ErrorAction SilentlyContinue
if ($command) { $candidates += $command.Source }

$runtimeRoot = Join-Path $env:USERPROFILE ".cache\codex-runtimes"
if (Test-Path -LiteralPath $runtimeRoot -PathType Container) {
  $candidates += Get-ChildItem -LiteralPath $runtimeRoot -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty FullName
}

$node = $candidates | Where-Object { Test-CompatibleNode $_ } | Select-Object -First 1
if (-not $node) {
  throw "Codex Chinese Skill Center requires Node.js 24 or newer. Set CODEX_SKILL_CENTER_NODE."
}
if (-not (Test-Path -LiteralPath $serverPath -PathType Leaf)) {
  throw "Skill Center MCP server was not found: $serverPath"
}

& $node $serverPath
exit $LASTEXITCODE
