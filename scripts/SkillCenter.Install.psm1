function Write-JsonUtf8NoBom {
  param(
    [Parameter(Mandatory = $true)]$Value,
    [Parameter(Mandatory = $true)][string]$Path
  )

  $json = $Value | ConvertTo-Json -Depth 20
  $utf8WithoutBom = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($Path, $json, $utf8WithoutBom)
}

function Complete-MarketplaceDefaults {
  param(
    [Parameter(Mandatory = $true)]$Marketplace
  )

  foreach ($entry in @($Marketplace.plugins)) {
    if (-not $entry.PSObject.Properties["category"]) {
      $entry | Add-Member -NotePropertyName category -NotePropertyValue "Productivity"
    } elseif (-not $entry.category) {
      $entry.category = "Productivity"
    }
  }
}

Export-ModuleMember -Function Write-JsonUtf8NoBom, Complete-MarketplaceDefaults
