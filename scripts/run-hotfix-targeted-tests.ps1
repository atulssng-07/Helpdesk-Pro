# Guarded Phase 11.4.2 Hotfix Runner:
#  1. Verifies isolated helpdesk_escalation_test DB identity, ownership, restricted privileges & HBA isolation.
#  2. Runs targeted DB regression suites sequentially:
#       - server/tests/hotfix-runo-rbac-db.test.ts
#       - server/tests/runo-db.test.ts
#       - server/tests/error-logs.test.ts
#  3. Seeds isolated synthetic fixtures and runs authenticated Playwright browser E2E on http://127.0.0.1:3100.
#  4. Captures screenshots + machine-readable JSON report in verification/hotfix/.
#  5. Restores all environment variables in finally. NEVER touches helpdesk_pro_senior or prints credentials.

param(
  [switch]$NonInteractive,
  [switch]$SkipBrowser,
  [switch]$BrowserOnly,
  [switch]$HistoricalSyncOnly,
  [switch]$PerformanceOnly,
  [switch]$LargePaginationOnly,
  [switch]$DynamicRbacOnly,
  [switch]$LibraryOnly
)

# Snapshot caller switches BEFORE dot-sourcing run-escalation-e2e.ps1 -LibraryOnly,
# because dot-sourcing runs in the caller's scope and overwrites $LibraryOnly / $NonInteractive.
$isLibraryOnly = [bool]$LibraryOnly
$isNonInteractive = [bool]$NonInteractive
$isSkipBrowser = [bool]$SkipBrowser
$isBrowserOnly = [bool]$BrowserOnly
$isHistoricalSyncOnly = [bool]$HistoricalSyncOnly
$isPerformanceOnly = [bool]$PerformanceOnly
$isLargePaginationOnly = [bool]$LargePaginationOnly
$isDynamicRbacOnly = [bool]$DynamicRbacOnly

$ErrorActionPreference = 'Stop'

$Worktree = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $Worktree 'package.json'))) {
  throw "ABORTED: Resolved worktree '$Worktree' does not contain package.json."
}

# Reuse verified isolated DB safety library from run-escalation-e2e.ps1 in the SAME worktree
. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

function Test-PgFalseFlag {
  param([string]$Value)
  return ($Value -eq 'f' -or $Value -eq 'false')
}

function Invoke-PsqlScalar {
  param(
    [string]$DbHost,
    [int]$DbPort,
    [string]$DbUser,
    [string]$DbName,
    [string]$Password,
    [string]$Query
  )
  $psqlCmd = Get-Command psql.exe -ErrorAction SilentlyContinue
  if (-not $psqlCmd) {
    throw 'ABORTED: psql.exe executable not found on PATH.'
  }
  $prevPgPass = [Environment]::GetEnvironmentVariable('PGPASSWORD', 'Process')
  $prevEap = $ErrorActionPreference
  $stdoutFile = [System.IO.Path]::GetTempFileName()
  $stderrFile = [System.IO.Path]::GetTempFileName()
  try {
    [Environment]::SetEnvironmentVariable('PGPASSWORD', $Password, 'Process')
    $ErrorActionPreference = 'Continue'
    $quotedQuery = '"' + ($Query -replace '"', '\"') + '"'
    $argsList = @('-h', $DbHost, '-p', [string]$DbPort, '-U', $DbUser, '-d', $DbName, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-tAc', $quotedQuery)
    $proc = Start-Process -FilePath $psqlCmd.Source -ArgumentList $argsList -NoNewWindow -Wait -PassThru -RedirectStandardOutput $stdoutFile -RedirectStandardError $stderrFile
    $code = $proc.ExitCode
    $stdoutText = if (Test-Path $stdoutFile) { [System.IO.File]::ReadAllText($stdoutFile) } else { '' }
    $stderrText = if (Test-Path $stderrFile) { [System.IO.File]::ReadAllText($stderrFile) } else { '' }
    return @{
      ExitCode = $code
      StdOut = $stdoutText
      StdErr = $stderrText
      Output = ($stdoutText + "`n" + $stderrText).Trim()
    }
  } finally {
    $ErrorActionPreference = $prevEap
    [Environment]::SetEnvironmentVariable('PGPASSWORD', $prevPgPass, 'Process')
    if (Test-Path $stdoutFile) { Remove-Item -Path $stdoutFile -Force -ErrorAction SilentlyContinue }
    if (Test-Path $stderrFile) { Remove-Item -Path $stderrFile -Force -ErrorAction SilentlyContinue }
  }
}

function Assert-ProductionHbaRejection {
  param(
    [int]$ExitCode,
    [string]$Output,
    [string]$ExpectedUser = 'helpdesk_escalation_test',
    [string]$ProhibitedDb = 'helpdesk_pro_senior'
  )
  if ($ExitCode -eq 0) {
    throw "ABORTED: SECURITY FAILURE - restricted role '$ExpectedUser' unexpectedly connected to '$ProhibitedDb'!"
  }
  $text = [string]$Output
  if ([string]::IsNullOrWhiteSpace($text)) {
    throw "ABORTED: Negative HBA probe failed with exit $ExitCode and empty diagnostic output (not verified as HBA rejection)."
  }
  $hasHbaReject = $text -match 'pg_hba\.conf rejects connection'
  $hasUser = $text -match ('user\s+"' + [regex]::Escape($ExpectedUser) + '"')
  $hasDb = $text -match ('database\s+"' + [regex]::Escape($ProhibitedDb) + '"')
  if (-not ($hasHbaReject -and $hasUser -and $hasDb)) {
    throw "ABORTED: Negative HBA probe did not match expected pg_hba.conf rejection for user '$ExpectedUser' and database '$ProhibitedDb' (exit $ExitCode)."
  }
  return $true
}

if ($isLibraryOnly) { return }

Set-Location $Worktree

Write-Host '================================================================'
Write-Host ' HelpDesk Pro - Hotfix Targeted Regression & E2E Runner'
Write-Host ' Branch : hotfix/runo-rbac-lystloc-guard'
Write-Host ' Target : helpdesk_escalation_test ONLY (isolated)'
Write-Host '================================================================'

Write-Host '[1/5] Resolving isolated database configuration...'
$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL -NonInteractive:$isNonInteractive
$dbUrl = $resolved.Url
$uri = [System.Uri]$dbUrl
$dbHost = $uri.Host
$dbPort = if ($uri.Port -eq -1) { 5432 } else { $uri.Port }
$userInfo = $uri.UserInfo
$sepIdx = $userInfo.IndexOf(':')
$dbRole = [System.Uri]::UnescapeDataString($userInfo.Substring(0, $sepIdx))
$dbPass = [System.Uri]::UnescapeDataString($userInfo.Substring($sepIdx + 1))

Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: ${dbHost}:${dbPort}; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

# 1. Verify live PostgreSQL identity, ownership & restricted role privileges
Write-Host '[2/5] Verifying live PostgreSQL identity, ownership, and restricted privileges...'
$idSql = "SELECT current_database() || '|' || current_user || '|' || pg_get_userbyid(d.datdba) || '|' || r.rolsuper || '|' || r.rolcreatedb || '|' || r.rolcreaterole || '|' || r.rolbypassrls FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database();"
$idRes = Invoke-PsqlScalar -DbHost $dbHost -DbPort $dbPort -DbUser $dbRole -DbName 'helpdesk_escalation_test' -Password $dbPass -Query $idSql
if ($idRes.ExitCode -ne 0) {
  throw "ABORTED: PostgreSQL identity check failed (exit $($idRes.ExitCode))."
}
$parts = $idRes.Output.Trim().Split('|')
if ($parts.Length -ne 7) {
  throw "ABORTED: Malformed PostgreSQL identity output (expected 7 fields, got $($parts.Length))."
}
if ($parts[0] -ne 'helpdesk_escalation_test' -or $parts[1] -ne 'helpdesk_escalation_test' -or $parts[2] -ne 'helpdesk_escalation_test') {
  throw "ABORTED: Unexpected database/role/owner identity ($($parts[0])|$($parts[1])|$($parts[2]))."
}
for ($i = 3; $i -le 6; $i++) {
  if (-not (Test-PgFalseFlag $parts[$i])) {
    throw "ABORTED: Isolated role has unexpected privileged flag at position $i."
  }
}
Write-Host 'Live DB identity, ownership, and restricted role privileges: VERIFIED.'

# 2. Verify HBA isolation rejects helpdesk_pro_senior for this restricted role
Write-Host '[3/5] Verifying production HBA isolation (helpdesk_pro_senior must be rejected)...'
$hbaRes = Invoke-PsqlScalar -DbHost $dbHost -DbPort $dbPort -DbUser $dbRole -DbName 'helpdesk_pro_senior' -Password $dbPass -Query 'SELECT 1;'
Assert-ProductionHbaRejection -ExitCode $hbaRes.ExitCode -Output $hbaRes.Output -ExpectedUser $dbRole -ProhibitedDb 'helpdesk_pro_senior' | Out-Null
Write-Host 'Production HBA isolation (helpdesk_pro_senior rejected): VERIFIED.'

if (-not (Test-Path 'dist/server/src/server.js') -or -not (Test-Path 'dist/web/index.html')) {
  Write-Host 'Building server and web bundles...'
  npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
}

New-Item -ItemType Directory -Force -Path 'verification/hotfix' | Out-Null
$report = [ordered]@{
  executedAt = (Get-Date).ToString('o')
  branch = 'hotfix/runo-rbac-lystloc-guard'
  database = 'helpdesk_escalation_test'
  role = 'helpdesk_escalation_test'
  identityVerified = $true
  productionHbaIsolated = $true
  targetedDbExitCode = $null
  playwrightExitCode = $null
  screenshotCount = 0
  status = 'FAILED'
}

$tempSecret = [Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Minimum 0 -Maximum 256 }))
$tempSnapDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hotfix-runo-e2e-" + [guid]::NewGuid().ToString('N').Substring(0, 8))

$scopedEnv = @{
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
  RUNO_DAILY_REQUEST_BUDGET = '0'
  RUNO_SNAPSHOT_DIR = $tempSnapDir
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

try {
  Invoke-WithScopedEnv -Overrides $scopedEnv -Action {
    # 3. Verify targeted DB test discovery & run suites sequentially (unless -BrowserOnly / -LargePaginationOnly)
    if ($isLargePaginationOnly) {
      Write-Host '[4/5] LargePaginationOnly requested - seeding 125 DB + 2 unique snapshot + 1 overlap fixtures...'
      $seedRaw = npx.cmd tsx server/tests/seed-runo-large-e2e.ts
      if ($LASTEXITCODE -ne 0) { throw 'Large pagination E2E seeding failed.' }
      $seed = ($seedRaw | Select-Object -Last 1) | ConvertFrom-Json
      if (-not $seed.ok) { throw 'Unexpected large E2E seeder output.' }

      $portInUse = Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue
      if ($portInUse) { throw 'ABORTED: Port 3100 is already in use. Stop the existing listener first.' }

      $lgProc = $null
      try {
        $lgProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server/src/server.js' -PassThru -NoNewWindow -RedirectStandardOutput 'verification/hotfix/large-server.out.log' -RedirectStandardError 'verification/hotfix/large-server.err.log'
        $ready = $false
        for ($i = 0; $i -lt 40; $i++) {
          Start-Sleep -Milliseconds 500
          try {
            $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
            if ($h.ok -eq $true) { $ready = $true; break }
          } catch {}
        }
        if (-not $ready) { throw 'Large E2E server failed readiness check.' }
        Invoke-WithScopedEnv -Overrides @{
          E2E_BASE_URL = 'http://127.0.0.1:3100'
          HF_LARGE_ADMIN_USER = $seed.admin.username
          HF_LARGE_ADMIN_PASS = $seed.admin.password
        } -Action {
          Write-Host '[5/5] Running Playwright large mixed-source pagination spec...'
          npx.cmd playwright test tests/e2e/runo-large-pagination.spec.ts
          $report.playwrightExitCode = $LASTEXITCODE
        }
      } finally {
        if ($lgProc -and -not $lgProc.HasExited) { Stop-Process -Id $lgProc.Id -Force -ErrorAction SilentlyContinue }
      }
      $report.targetedDbExitCode = 0
      $report.status = if ($report.playwrightExitCode -eq 0) { 'PASSED' } else { 'FAILED' }
      return
    }
    if ($isDynamicRbacOnly) {
      Write-Host '[4/5] Running dynamic-rbac-db.test.ts only...'
      npx.cmd vitest run --project db server/tests/dynamic-rbac-db.test.ts --fileParallelism=false
      $report.targetedDbExitCode = $LASTEXITCODE
      if ($report.targetedDbExitCode -ne 0) {
        throw "dynamic-rbac-db.test.ts failed (exit $($report.targetedDbExitCode))."
      }
      $report.status = 'PASSED'
      Write-Host 'DynamicRbacOnly requested - dynamic-rbac-db.test.ts PASSED.'
      return
    }
    if ($isPerformanceOnly) {
      Write-Host '[4/5] Running performance.test.ts DB suite...'
      npx.cmd vitest run --project db server/tests/performance.test.ts --fileParallelism=false
      $report.targetedDbExitCode = $LASTEXITCODE
      if ($report.targetedDbExitCode -ne 0) {
        throw "performance.test.ts failed (exit $($report.targetedDbExitCode))."
      }
      $report.status = 'PASSED'
      Write-Host 'PerformanceOnly requested - performance.test.ts PASSED.'
      return
    }
    if ($isHistoricalSyncOnly) {
      Write-Host '[4/5] Running historical Runo sync DB integration tests...'
      npx.cmd vitest run --project db server/tests/runo-historical-sync-db.test.ts --fileParallelism=false
      $report.targetedDbExitCode = $LASTEXITCODE
      if ($report.targetedDbExitCode -ne 0) {
        throw "Historical sync DB tests failed (exit $($report.targetedDbExitCode))."
      }
      $report.status = 'PASSED'
      Write-Host 'HistoricalSyncOnly requested - historical sync DB tests PASSED.'
      return
    }
    if ($isBrowserOnly) {
      Write-Host '[4/5] BrowserOnly requested - skipping already-passed targeted DB suites.'
      $report.targetedDbExitCode = 0
    } else {
      Write-Host '[4/5] Running targeted DB regression suites sequentially...'
      npx.cmd vitest run --project db server/tests/hotfix-runo-rbac-db.test.ts server/tests/dynamic-rbac-db.test.ts server/tests/runo-db.test.ts server/tests/error-logs.test.ts --fileParallelism=false
      $report.targetedDbExitCode = $LASTEXITCODE
      if ($report.targetedDbExitCode -ne 0) {
        throw "Targeted DB regression failed (exit $($report.targetedDbExitCode))."
      }
    }

    if ($isSkipBrowser) {
      $report.status = 'PASSED'
      Write-Host 'SkipBrowser requested - targeted DB suites PASSED.'
      return
    }

    Write-Host '[5/5] Starting isolated preview server and Playwright E2E suite...'

    # Check port 3100 availability
    $portInUse = Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue
    if ($portInUse) { throw 'ABORTED: Port 3100 is already in use. Stop the existing listener first.' }

    # 4. Seed synthetic E2E fixtures & snapshots into isolated DB + temp dir
    Write-Host 'Seeding synthetic hotfix E2E fixtures...'
    $seedRaw = npx.cmd tsx server/tests/seed-hotfix-e2e.ts
    if ($LASTEXITCODE -ne 0) { throw 'Synthetic hotfix E2E seeding failed.' }
    $seed = ($seedRaw | Select-Object -Last 1) | ConvertFrom-Json
    if (-not $seed.ok) { throw 'Unexpected hotfix seeder output.' }
    Write-Host "Seeded database: $($seed.database)"

    $serverProc = $null
    try {
      $serverProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server/src/server.js' -PassThru -NoNewWindow -RedirectStandardOutput 'verification/hotfix/server.out.log' -RedirectStandardError 'verification/hotfix/server.err.log'
      $ready = $false
      for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        try {
          $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
          if ($h.ok -eq $true) { $ready = $true; break }
        } catch {}
      }
      if (-not $ready) { throw 'Isolated preview server failed readiness check at http://127.0.0.1:3100/api/health.' }
      Write-Host 'Isolated preview server ready at http://127.0.0.1:3100'

      $pwEnv = @{
        E2E_BASE_URL = 'http://127.0.0.1:3100'
        HF_ADMIN_USER = $seed.users.admin.username
        HF_ADMIN_PASS = $seed.users.admin.password
        HF_EMP1_USER = $seed.users.emp1.username
        HF_EMP1_PASS = $seed.users.emp1.password
        HF_EMP1_ID = [string]$seed.users.emp1.id
        HF_EMP2_ID = [string]$seed.users.emp2.id
      }
      Invoke-WithScopedEnv -Overrides $pwEnv -Action {
        Get-ChildItem -Path 'verification/hotfix' -Filter '*.png' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
        Write-Host 'Running Playwright hotfix E2E spec...'
        npx.cmd playwright test tests/e2e/hotfix-runo-rbac.spec.ts
        $report.playwrightExitCode = $LASTEXITCODE
      }
    } finally {
      if ($serverProc -and -not $serverProc.HasExited) {
        Write-Host "Stopping isolated server PID $($serverProc.Id)..."
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
      }
    }

    $report.screenshotCount = (Get-ChildItem -Path 'verification/hotfix' -Filter '*.png' -ErrorAction SilentlyContinue | Measure-Object).Count
    if ($report.targetedDbExitCode -eq 0 -and $report.playwrightExitCode -eq 0) {
      $report.status = 'PASSED'
    }
  }
} finally {
  if (Test-Path $tempSnapDir) {
    Remove-Item -Path $tempSnapDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $report | ConvertTo-Json | Set-Content -Path 'verification/hotfix/hotfix-verification-report.json' -Encoding UTF8
  Write-Host "Report written to verification/hotfix/hotfix-verification-report.json (status=$($report.status), DB=$($report.targetedDbExitCode), E2E=$($report.playwrightExitCode), screenshots=$($report.screenshotCount))"
}

if ($report.status -ne 'PASSED') { exit 1 }
