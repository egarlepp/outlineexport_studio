
<#
.SYNOPSIS
  Run-OutlineExporter.ps1 - installs dependencies, sets the environment, and starts Outline Export Studio.

.DESCRIPTION
  The Outline API key is never stored in this script. It is taken, in order, from:
    1. the -ApiKey parameter (avoid this on shared machines: it ends up in shell history);
    2. the OUTLINE_API_KEY environment variable;
    3. a hidden prompt.

  The server listens on 127.0.0.1 only, and every export is written inside -ExportBase.
  -AllowAnyOutDir is accepted for older scripts but no longer has any effect; point -ExportBase
  at the folder you want instead.

.EXAMPLE
  $env:OUTLINE_API_KEY = "<your Outline API key>"
  .\Run-OutlineExporter.ps1 -OutlineBase "https://your-team.getoutline.com/api" -ExportBase "C:\OutlineBackups" -OpenBrowser
#>
[CmdletBinding()]
param(
  [string]$OutlineBase = "https://app.getoutline.com/api",
  [string]$ApiKey = "",
  [string]$ExportBase = "C:\OutlineBackups",
  [ValidateRange(1, 65535)][int]$Port = 8787,
  [int]$RateDelayMs = 600,
  [int]$RateRetries = 6,
  [int]$RateJitterMs = 250,
  [string]$FallbackSuffix = "",
  [switch]$OpenBrowser,
  [switch]$AllowAnyOutDir
)
$ErrorActionPreference = "Stop"
$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $AppDir
function Info($m){ $ts=(Get-Date).ToString("HH:mm:ss"); Write-Host "[$ts] $m" -ForegroundColor Cyan }

if (-not $ApiKey) { $ApiKey = $env:OUTLINE_API_KEY }
if (-not $ApiKey) {
  $secure = Read-Host -AsSecureString "Outline API key"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $ApiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if (-not $ApiKey) { throw "An Outline API key is required (set OUTLINE_API_KEY or enter it at the prompt)." }

$PublicDir = Join-Path $AppDir "public"
New-Item -ItemType Directory -Force -Path $PublicDir | Out-Null
if (-not (Test-Path (Join-Path $PublicDir "index.html"))) {
  "<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:24px'><h1>Outline Exporter</h1><p>Place the UI at <code>public/index.html</code>.</p></body>" | Set-Content -Encoding UTF8 (Join-Path $PublicDir "index.html")
}
Info "Installing npm packages from package.json (pinned versions)..."
npm install --no-audit --no-fund | Out-Null
try { (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) | % { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force } } catch {}
$LogDir = Join-Path $AppDir "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$ts = Get-Date -Format "yyyyMMdd-HHmmss"
$SrvOut = Join-Path $LogDir "server-$ts.out.log"
$SrvErr = Join-Path $LogDir "server-$ts.err.log"
$env:OUTLINE_BASE = $OutlineBase
$env:OUTLINE_API_KEY = $ApiKey
$env:EXPORT_BASE = $ExportBase
$env:RATE_LIMIT_DELAY_MS = "$RateDelayMs"
$env:RATE_LIMIT_MAX_RETRIES = "$RateRetries"
$env:RATE_LIMIT_JITTER_MS = "$RateJitterMs"
$env:FALLBACK_SUFFIX = $FallbackSuffix
$env:UI_DIR = $PublicDir
$env:PORT = "$Port"
$env:HOST = "127.0.0.1"
if ($AllowAnyOutDir) { Write-Warning "-AllowAnyOutDir no longer has any effect: exports always stay inside -ExportBase ($ExportBase)." }
Info "Starting server on http://localhost:$Port (logs -> $SrvOut / $SrvErr)"
$proc = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $AppDir -WindowStyle Hidden -RedirectStandardOutput $SrvOut -RedirectStandardError $SrvErr -PassThru
Start-Sleep -Seconds 2
try { $health = Invoke-RestMethod -TimeoutSec 10 -Uri "http://127.0.0.1:$Port/api/health"; Write-Host ("Proxy OK. User: {0}" -f ($health.user)) -ForegroundColor Green } catch { Write-Warning "Health check failed. Check logs." }
$ui = "http://localhost:$Port/"
Write-Host "UI: $ui" -ForegroundColor Yellow
if ($OpenBrowser) { Start-Process $ui }
