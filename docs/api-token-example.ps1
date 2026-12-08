# Prompt Studio local API with a token: Windows PowerShell 5.1 (also runs in PowerShell 7).
# Reads the token from config.local.json and the port from data\port.txt, then reads the
# dictionary. With -SaveBack it also posts the document back (a save makes a backup in data\_old).
# Works in every auth_mode, including the default "required".
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File api-token-example.ps1 [-Root <data folder>] [-SaveBack]
#
# Without -Root the data folder is found the way the desktop app finds it:
# PROMPT_STUDIO_ROOT, then "data_root" in %APPDATA%\PromptStudio\config.json, then %APPDATA%\PromptStudio.
param([string]$Root, [switch]$SaveBack)

$ErrorActionPreference = 'Stop'

function Read-Utf8Json([string]$Path) {
    # Get-Content in 5.1 reads files without BOM as the ANSI code page; read bytes as UTF-8 instead.
    $text = [System.IO.File]::ReadAllText($Path, (New-Object System.Text.UTF8Encoding $false))
    return ($text.TrimStart([char]0xFEFF) | ConvertFrom-Json)
}

if (-not $Root) { $Root = $env:PROMPT_STUDIO_ROOT }
if (-not $Root) {
    $appRoot = Join-Path $env:APPDATA 'PromptStudio'
    $pointer = Join-Path $appRoot 'config.json'
    $Root = $appRoot
    if (Test-Path -LiteralPath $pointer) {
        $moved = (Read-Utf8Json $pointer).data_root
        if ($moved -and $moved.Trim()) { $Root = $moved.Trim() }
    }
}

$token = (Read-Utf8Json (Join-Path $Root 'config.local.json')).token
if (-not $token) { throw "No token in $(Join-Path $Root 'config.local.json'); start Prompt Studio once to create it." }

$portFile = Join-Path (Join-Path $Root 'data') 'port.txt'
$port = 8765
if (Test-Path -LiteralPath $portFile) {
    $first = (Get-Content -LiteralPath $portFile -TotalCount 1)
    if ($first -match '^\s*(\d+)\s*$') { $port = [int]$Matches[1] }
}
$base = "http://127.0.0.1:$port"
$headers = @{ Authorization = "Bearer $token" }

$health = Invoke-RestMethod -Uri "$base/api/health" -UseBasicParsing
Write-Host "health: ok=$($health.ok) auth_mode=$($health.auth_mode) entries=$($health.entries)"

try {
    $doc = Invoke-RestMethod -Uri "$base/api/data" -Headers $headers -UseBasicParsing
} catch {
    $response = $_.Exception.Response
    if ($response -and [int]$response.StatusCode -eq 401) {
        # auth_mode "required" (the default) refused the token: it is not the one the app loaded.
        throw "401 unauthorized: the token in $(Join-Path $Root 'config.local.json') was not accepted. " +
            "Check that -Root is the app's data folder; after editing the file, restart the app."
    }
    throw
}
Write-Host "read: $(@($doc.entries).Count) entries, $(@($doc.templates).Count) templates"
if (-not $SaveBack) { return }

# Edit $doc here. POST takes the whole document: ids left out are archived, never deleted.
# A string body goes out as ISO-8859-1 in 5.1, so send UTF-8 bytes.
$body = [System.Text.Encoding]::UTF8.GetBytes(($doc | ConvertTo-Json -Depth 100))
$saved = Invoke-RestMethod -Uri "$base/api/data" -Method Post -Headers $headers `
    -ContentType 'application/json; charset=utf-8' -Body $body -UseBasicParsing
Write-Host "save: ok=$($saved.ok)"
