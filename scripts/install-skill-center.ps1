param(
  [string]$NodePath = "",
  [string]$SkillCenterExe = "",
  [switch]$SkipDesktopShortcut
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$pluginName = "codex-chinese-skill-center"
$pluginTarget = Join-Path (Join-Path $env:USERPROFILE "plugins") $pluginName
$marketplacePath = Join-Path $env:USERPROFILE ".agents\plugins\marketplace.json"
$launcherPath = Join-Path $PSScriptRoot "launch-chatgpt-skill-center.ps1"
Import-Module (Join-Path $PSScriptRoot "SkillCenter.Install.psm1") -Force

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

function Install-PluginFiles {
  $pluginsRoot = Split-Path -Parent $pluginTarget
  New-Item -ItemType Directory -Path $pluginsRoot -Force | Out-Null
  $staging = Join-Path $pluginsRoot ".$pluginName.staging-$([Guid]::NewGuid().ToString('N'))"
  $backup = Join-Path $pluginsRoot ".$pluginName.backup-$([Guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path $staging | Out-Null
  try {
    foreach ($directory in @(".codex-plugin", "mcp-server", "skills")) {
      Copy-Item -LiteralPath (Join-Path $projectRoot $directory) -Destination $staging -Recurse
    }
    New-Item -ItemType Directory -Path (Join-Path $staging "scripts") | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "run-skill-center-mcp.ps1") -Destination (Join-Path $staging "scripts")
    Copy-Item -LiteralPath (Join-Path $projectRoot ".mcp.json") -Destination $staging

    $manifest = Get-Content -LiteralPath (Join-Path $staging ".codex-plugin\plugin.json") -Raw -Encoding UTF8 |
      ConvertFrom-Json
    if ($manifest.name -ne $pluginName) { throw "Plugin manifest name does not match the install directory." }

    if (Test-Path -LiteralPath $pluginTarget) {
      Move-Item -LiteralPath $pluginTarget -Destination $backup
    }
    Move-Item -LiteralPath $staging -Destination $pluginTarget
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
  } catch {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $pluginTarget)) {
      Move-Item -LiteralPath $backup -Destination $pluginTarget
    }
    throw
  }
}

function Update-PersonalMarketplace {
  $marketplaceDirectory = Split-Path -Parent $marketplacePath
  New-Item -ItemType Directory -Path $marketplaceDirectory -Force | Out-Null
  if (Test-Path -LiteralPath $marketplacePath) {
    $marketplace = Get-Content -LiteralPath $marketplacePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $marketplace.name) { throw "The existing personal Marketplace is missing its name field." }
    if (-not $marketplace.interface) {
      $marketplace | Add-Member -NotePropertyName interface -NotePropertyValue ([pscustomobject]@{ displayName = "Personal" })
    }
  } else {
    $marketplace = [pscustomobject]@{
      name = "personal"
      interface = [pscustomobject]@{ displayName = "Personal" }
      plugins = @()
    }
  }

  $entry = [pscustomobject]@{
    name = $pluginName
    source = [pscustomobject]@{ source = "local"; path = "./plugins/$pluginName" }
    policy = [pscustomobject]@{ installation = "AVAILABLE"; authentication = "ON_INSTALL" }
    category = "Developer Tools"
  }
  $others = @($marketplace.plugins | Where-Object { $_.name -ne $pluginName })
  $marketplace.plugins = @($others + $entry)
  Complete-MarketplaceDefaults -Marketplace $marketplace
  $temporary = "$marketplacePath.tmp-$([Guid]::NewGuid().ToString('N'))"
  Write-JsonUtf8NoBom -Value $marketplace -Path $temporary
  Move-Item -LiteralPath $temporary -Destination $marketplacePath -Force
  return $marketplace.name
}

$resolvedNode = Resolve-CompatibleNode -ExplicitPath $NodePath
& $resolvedNode --check (Join-Path $projectRoot "mcp-server\server.mjs")
if ($LASTEXITCODE -ne 0) { throw "MCP server syntax validation failed." }

Install-PluginFiles
$marketplaceName = Update-PersonalMarketplace
[Environment]::SetEnvironmentVariable("CODEX_SKILL_CENTER_NODE", $resolvedNode, "User")
$env:CODEX_SKILL_CENTER_NODE = $resolvedNode

$pluginRegistered = $false
$codexCandidates = @(
  Get-Command "codex.cmd" -ErrorAction SilentlyContinue
  Get-Command "codex.exe" -ErrorAction SilentlyContinue
) | Where-Object { $_ } | Sort-Object -Property Source -Unique
foreach ($codex in $codexCandidates) {
  try {
    & $codex.Source plugin add "$pluginName@$marketplaceName"
    if ($LASTEXITCODE -eq 0) {
      $pluginRegistered = $true
      break
    }
  } catch {
    Write-Warning "Codex CLI could not register the plugin from $($codex.Source): $($_.Exception.Message)"
  }
}
if (-not $pluginRegistered) {
  Write-Warning "Automatic Codex registration was unavailable. The plugin and personal Marketplace are ready; enable $pluginName from the Codex plugin UI after restart."
}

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
