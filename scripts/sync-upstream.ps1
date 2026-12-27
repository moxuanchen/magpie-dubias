<#
.SYNOPSIS
  Sync bundled fingerprint banks from ModelDial, Ikaleio/dubias (main), and xqy2006/ModelTrace (main).
.DESCRIPTION
  Automatically detects Windows system proxy (or explicit -ProxyUrl), delegates to scripts/sync-upstream.mjs
  via Node.js or Magpie's bundled Bun runtime, verifies SHA-256 and binary/JSON schemas, and updates vendor/data/.
.EXAMPLE
  .\scripts\sync-upstream.ps1
  .\scripts\sync-upstream.ps1 -CheckOnly
  .\scripts\sync-upstream.ps1 -ProxyUrl http://127.0.0.1:<port> -Sources modeldial,modeltrace
#>
[CmdletBinding()]
param(
  [switch]$CheckOnly,
  [string]$ProxyUrl = '',
  [string]$Sources = 'modeldial,dubias,modeltrace'
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$mjsPath = Join-Path $scriptDir 'sync-upstream.mjs'

if (-not (Test-Path $mjsPath)) {
  throw "sync-upstream.mjs not found at $mjsPath"
}

# Detect Windows WinINET system proxy if HTTPS_PROXY is not already set
if (-not $ProxyUrl -and -not $env:HTTPS_PROXY -and -not $env:HTTP_PROXY) {
  try {
    $reg = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
    if ($reg -and $reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
      $srv = [string]$reg.ProxyServer
      if ($srv -match 'https=([^;]+)') { $srv = $Matches[1] }
      elseif ($srv -match 'http=([^;]+)') { $srv = $Matches[1] }
      if ($srv -and $srv -notmatch '^https?://') { $srv = "http://$srv" }
      $ProxyUrl = $srv
      Write-Host "[sync-upstream] Using Windows system proxy: $ProxyUrl"
    }
  } catch {}
}

$argsList = @($mjsPath, '--sources', $Sources)
if ($CheckOnly) { $argsList += '--dry-run' }
if ($ProxyUrl) { $argsList += @('--proxy', $ProxyUrl) }

$runtime = $null
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  $runtime = $nodeCmd.Source
} else {
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $bunCacheDir = Join-Path $env:USERPROFILE '.cache\magpie\bun'
    if (Test-Path -LiteralPath $bunCacheDir -PathType Container) {
      $magpieBun = Get-ChildItem -LiteralPath $bunCacheDir -Filter 'magpie-bun.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($magpieBun) {
        $runtime = $magpieBun.FullName
      }
    }
  }
}

if (-not $runtime) {
  throw 'Neither node nor Magpie bundled bun was found on PATH.'
}

Write-Host "[sync-upstream] Running with $runtime ..."
& $runtime @argsList
exit $LASTEXITCODE
