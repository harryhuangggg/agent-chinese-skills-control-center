$ErrorActionPreference = "Stop"

$modulePath = Join-Path (Split-Path -Parent $PSScriptRoot) "SkillCenter.Install.psm1"
Import-Module $modulePath -Force

$temporary = Join-Path ([IO.Path]::GetTempPath()) "skill-center-marketplace-$([Guid]::NewGuid().ToString('N')).json"
try {
  $marketplace = [pscustomobject]@{
    name = "personal"
    plugins = @(
      [pscustomobject]@{
        name = "existing-plugin"
        source = [pscustomobject]@{ source = "local"; path = "./plugins/existing-plugin" }
        policy = [pscustomobject]@{ installation = "AVAILABLE"; authentication = "ON_INSTALL" }
      }
    )
  }
  Complete-MarketplaceDefaults -Marketplace $marketplace
  Write-JsonUtf8NoBom -Value $marketplace -Path $temporary

  $bytes = [IO.File]::ReadAllBytes($temporary)
  if ($bytes.Length -lt 1 -or $bytes[0] -ne [byte][char]'{' ) {
    throw "Marketplace JSON must start with '{' and must not contain a UTF-8 BOM."
  }

  $parsed = Get-Content -LiteralPath $temporary -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($parsed.name -ne "personal") {
    throw "Marketplace JSON did not round-trip."
  }
  if ($parsed.plugins[0].category -ne "Productivity") {
    throw "Existing marketplace entries must receive the required category default."
  }

  Write-Output "PASS: marketplace JSON is UTF-8 without BOM"
} finally {
  if (Test-Path -LiteralPath $temporary) {
    Remove-Item -LiteralPath $temporary -Force
  }
}
