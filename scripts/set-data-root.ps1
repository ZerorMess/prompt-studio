<#
  把「資料夾位置」寫進 %APPDATA%\PromptStudio\config.json，讓安裝版（可自動更新）繼續使用既有的 data\ 資料夾。
  用法：powershell -ExecutionPolicy Bypass -File scripts\set-data-root.ps1 -Path "D:\你的資料夾"
  -Path 指向「裡面有 data\dictionary.json 的那一層」。這個腳本不會搬動、複製或刪除任何資料。
#>
param([Parameter(Mandatory = $true)][string]$Path)
$full = (Resolve-Path -LiteralPath $Path).Path
if (-not (Test-Path -LiteralPath (Join-Path $full 'data'))) { throw "找不到 $full\data" }
$dir = Join-Path $env:APPDATA 'PromptStudio'
New-Item -ItemType Directory -Force $dir | Out-Null
$cfg = Join-Path $dir 'config.json'
$json = (@{ data_root = $full } | ConvertTo-Json)
[IO.File]::WriteAllText($cfg, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "已寫入 $cfg"
Write-Host "data_root = $full"
