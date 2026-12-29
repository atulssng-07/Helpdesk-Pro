# Interactive isolated preview runner for HelpDesk Pro — Escalation Matrix.
# - Serves http://127.0.0.1:3100 using ONLY helpdesk_escalation_test (role: helpdesk_escalation_test).
# - Reuses strict DB validation, secure password prompt, and scoped env restoration from run-escalation-e2e.ps1.
# - Blocks startup if Vitest DB regression appears to be running in this worktree.
# - Seeds repeatable synthetic fixtures and prints disposable Director/Restricted credentials locally only.
# - Opens the Director Dashboard in your default browser and stops only its own child server on Ctrl+C.
# - Keeps ALL external integrations, notifications, and escalation automation disabled.

param(
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$Worktree = 'C:\projects\helpdesk-pro.worktrees\escalation-matrix'
Set-Location $Worktree

. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

# Prevent startup while database regression tests are actively running
$activeVitest = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'vitest' -and $_.CommandLine -match 'escalation-matrix' }
if ($activeVitest) {
  throw 'ABORTED: A Vitest test process appears to be running against this worktree. Wait for it to finish before starting the preview server.'
}

# Check port 3100 availability
$portInUse = Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue
if ($portInUse) {
  throw 'ABORTED: Port 3100 is already in use. Stop the existing listener first.'
}

# Resolve approved isolated database configuration (never falls back to DATABASE_URL)
$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL
$dbUrl = $resolved.Url
Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: 127.0.0.1:5432; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

if (-not (Test-Path 'dist/server/src/server.js') -or -not (Test-Path 'dist/web/index.html')) {
  Write-Host 'Building server and web bundles...'
  npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
}

$tempSecret = [Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Minimum 0 -Maximum 256 }))
$childOverrides = @{
  NODE_ENV = 'test'
  HOST = '127.0.0.1'
  PORT = '3100'
  DATABASE_URL = $dbUrl
  TEST_DATABASE_URL = $dbUrl
  SESSION_SECRET = $tempSecret
  COOKIE_SECURE = 'false'
  ESCALATION_ENGINE_ENABLED = 'false'
  ESCALATION_SCHEDULER_ENABLED = 'false'
  ESCALATION_DELIVERY_WORKER_ENABLED = 'false'
  ESCALATION_IN_APP_NOTIFICATIONS_ENABLED = 'false'
  ESCALATION_EXTERNAL_NOTIFICATIONS_ENABLED = 'false'
  ESCALATION_REMINDERS_ENABLED = 'false'
  RUNO_ENABLED = 'false'
  RUNO_AUTO_SYNC = 'false'
  RUNO_API_KEY = ''
  ERPNEXT_API_KEY = ''
  ERPNEXT_API_SECRET = ''
  LYSTLOC_API_KEY = ''
  LYSTLOC_LIVE_API_KEY = ''
  LYSTLOC_CUSTOMER_API_KEY = ''
  SMTP_HOST = ''
  MS_TENANT_ID = ''
  MS_CLIENT_ID = ''
  MS_CLIENT_SECRET = ''
  VAPID_PUBLIC_KEY = ''
  VAPID_PRIVATE_KEY = ''
}

Invoke-WithScopedEnv -Overrides $childOverrides -Action {
  Write-Host 'Seeding synthetic demonstration fixtures into helpdesk_escalation_test...'
  $seedRaw = npx.cmd tsx server/tests/seed-escalation-e2e.ts
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic fixture seeding failed.' }
  $seed = ($seedRaw | Select-Object -Last 1) | ConvertFrom-Json
  if (-not $seed.ok) { throw 'Unexpected seeder output.' }

  $serverProc = $null
  try {
    New-Item -ItemType Directory -Force -Path 'verification/escalations' | Out-Null
    $serverProc = Start-Process -FilePath 'node' `
      -ArgumentList 'dist/server/src/server.js' `
      -PassThru -NoNewWindow `
      -RedirectStandardOutput 'verification/escalations/preview.out.log' `
      -RedirectStandardError 'verification/escalations/preview.err.log'

    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
        if ($h.ok -eq $true) { $ready = $true; break }
      } catch {}
    }
    if (-not $ready) {
      throw 'Preview server failed readiness check at http://127.0.0.1:3100/api/health.'
    }

    Write-Host ''
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host ' HelpDesk Pro — Escalation Matrix Preview Server READY' -ForegroundColor Green
    Write-Host ' URL: http://127.0.0.1:3100/escalations' -ForegroundColor Green
    Write-Host ' DB : helpdesk_escalation_test (isolated synthetic fixtures)'
    Write-Host ' External APIs, email, push & schedulers: DISABLED'
    Write-Host '----------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host " Director Login   : $($seed.users.director.username)"
    Write-Host " Director Password: $($seed.users.director.password)"
    Write-Host " Restricted Login : $($seed.users.restricted.username)"
    Write-Host " Restricted Pass  : $($seed.users.restricted.password)"
    Write-Host '----------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host ' Press Ctrl+C to stop the preview server safely.' -ForegroundColor Yellow
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host ''

    if (-not $NoOpen) {
      Start-Process 'http://127.0.0.1:3100/escalations'
    }

    while (-not $serverProc.HasExited) {
      Start-Sleep -Milliseconds 500
    }
  } finally {
    if ($serverProc -and -not $serverProc.HasExited) {
      Write-Host ''
      Write-Host "Stopping preview server PID $($serverProc.Id)..."
      Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
      Write-Host 'Preview server stopped.'
    }
  }
}
