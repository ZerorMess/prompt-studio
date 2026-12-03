<#
  Write the data-folder location into %APPDATA%\PromptStudio\config.json so the
  installed (auto-updating) app keeps using an existing data\ directory.
  Usage: powershell -ExecutionPolicy Bypass -File scripts\set-data-root.ps1 -Path "D:\your folder"
  -Path must be the folder that contains data\dictionary.json.
  This script does not move, copy, or delete any data.
#>
param([Parameter(Mandatory = $true)][string]$Path)
$full = (Resolve-Path -LiteralPath $Path).Path
if (-not (Test-Path -LiteralPath (Join-Path $full 'data'))) { throw "data folder not found: $full\data" }
$dir = Join-Path $env:APPDATA 'PromptStudio'
New-Item -ItemType Directory -Force $dir | Out-Null
$cfg = Join-Path $dir 'config.json'
$json = (@{ data_root = $full } | ConvertTo-Json)
[IO.File]::WriteAllText($cfg, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote $cfg"
Write-Host "data_root = $full"
