param(
  [string]$NodePath = "",
  [string]$SkillCenterExe = "",
  [switch]$SkipDesktopShortcut
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$launcherPath = Join-Path $PSScriptRoot "launch-chatgpt-skill-center.ps1"
$installerPath = Join-Path $PSScriptRoot "install-skill-center.mjs"

function Resolve-CompatibleNode {
  param([string]$ExplicitPath)
  $candidates = @($ExplicitPath, $env:CODEX_SKILL_CENTER_NODE)
  $command = Get-Command "node.exe" -ErrorAction SilentlyContinue
  if ($command) { $candidates += $command.Source }
  $runtimeRoot = Join-Path $env:USERPROFILE ".cache\codex-runtimes"
  if (Test-Path -LiteralPath $runtimeRoot -PathType Container) {
    $candidates += Get-ChildItem -LiteralPath $runtimeRoot -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty FullName
  }
  foreach ($candidate in $candidates) {
    if (-not $candidate -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    try {
      $version = & $candidate --version 2>$null
      if ([int](($version -replace '^v', '').Split('.')[0]) -ge 24) {
        return (Resolve-Path -LiteralPath $candidate).Path
      }
    } catch { }
  }
  throw "Node.js 24 or newer was not found. Specify node.exe with -NodePath."
}

$resolvedNode = Resolve-CompatibleNode -ExplicitPath $NodePath
& $resolvedNode $installerPath --project-root $projectRoot --home $env:USERPROFILE --node $resolvedNode
if ($LASTEXITCODE -ne 0) { throw "Skill Center installation failed with exit code $LASTEXITCODE." }

[Environment]::SetEnvironmentVariable("CODEX_SKILL_CENTER_NODE", $resolvedNode, "User")
$env:CODEX_SKILL_CENTER_NODE = $resolvedNode

if (-not $SkipDesktopShortcut) {
  $desktop = [Environment]::GetFolderPath("Desktop")
  $shortcutPath = Join-Path $desktop "ChatGPT + Skill Center.lnk"
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = "powershell.exe"
  $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$launcherPath`""
  if ($SkillCenterExe) { $arguments += " -SkillCenterExe `"$SkillCenterExe`"" }
  $shortcut.Arguments = $arguments
  $shortcut.WorkingDirectory = $projectRoot
  $shortcut.Description = "Launch ChatGPT/Codex and the Chinese Skill Center"
  $shortcut.Save()
  Write-Host "Desktop shortcut created: $shortcutPath"
}

Write-Host "Codex Chinese Skill Center is installed. Restart Codex and invoke `$chinese-skill-center in a new task."
