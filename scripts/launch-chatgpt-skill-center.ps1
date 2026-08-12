param(
  [string]$SkillCenterExe = "",
  [string]$ChatGptExe = ""
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot

function Resolve-SkillCenterExecutable {
  param([string]$ExplicitPath)
  $candidates = @(
    $ExplicitPath,
    $env:SKILL_CENTER_EXE,
    (Join-Path $projectRoot "src-tauri\target\release\skills-manager.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\skills-manager\skills-manager.exe"),
    (Join-Path $env:LOCALAPPDATA "Skills Manager\skills-manager.exe")
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }
  if ($candidates.Count -gt 0) { return (Resolve-Path -LiteralPath $candidates[0]).Path }
  $command = Get-Command "skills-manager.exe" -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  return $null
}

function Start-ChatGpt {
  param([string]$ExplicitPath)
  $configured = @($ExplicitPath, $env:CHATGPT_EXE) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }
  if ($configured.Count -gt 0) {
    Start-Process -FilePath $configured[0]
    return $true
  }
  $startApp = Get-StartApps | Where-Object { $_.Name -match "ChatGPT|Codex" } | Select-Object -First 1
  if ($startApp) {
    Start-Process -FilePath "explorer.exe" -ArgumentList "shell:AppsFolder\$($startApp.AppID)"
    return $true
  }
  return $false
}

$skillCenter = Resolve-SkillCenterExecutable -ExplicitPath $SkillCenterExe
if ($skillCenter) {
  # The Tauri single-instance plugin focuses the existing window instead of creating duplicates.
  Start-Process -FilePath $skillCenter
} else {
  Write-Warning "未找到 Skills Manager。请先构建/安装应用，或通过 -SkillCenterExe 指定路径。"
}

if (-not (Start-ChatGpt -ExplicitPath $ChatGptExe)) {
  Write-Warning "未找到 ChatGPT/Codex 桌面应用。可通过 -ChatGptExe 或 CHATGPT_EXE 指定路径。"
}
