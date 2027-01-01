# Guarded Full Project Regression Runner (HelpDesk Pro - Runo, Lystloc & Escalation Matrix).
# - Targets the CURRENT worktree (never hardcoded to an older worktree).
# - Reuses strict isolated database resolution & scoped env restoration from run-escalation-e2e.ps1.
# - Verifies PostgreSQL auth, DB identity, ownership, restricted privileges & HBA isolation BEFORE any suite runs.
# - Fails fast on every mandatory stage; consistent stage numbering [1/6] through [6/6]:
#     [1/6] PowerShell runner safety checks
#     [2/6] Complete unit test suite
#     [3/6] Complete sequential PostgreSQL regression (ALL DB suites)
#     [4/6] Runo Admin Aggregate RBAC & Non-admin 403 Playwright E2E (BrowserOnly)
#     [5/6] Escalation Matrix Playwright E2E (BrowserOnly)
#     [6/6] Large Mixed-Source Pagination Playwright E2E (125 DB + 2 unique snap + 1 overlap)
# - Never connects to helpdesk_pro_senior; disables all external integrations & schedulers.
# - ASCII-only for Windows PowerShell 5.1 compatibility.

param(
  [switch]$SkipBrowser,
  [switch]$TargetedTwoOnly,
  [switch]$OptionsOnly
)

# Snapshot caller switches BEFORE dot-sourcing library scripts.
$isSkipBrowser = [bool]$SkipBrowser
$isTargetedTwoOnly = [bool]$TargetedTwoOnly
$isOptionsOnly = [bool]$OptionsOnly

$ErrorActionPreference = 'Stop'
$Worktree = Split-Path -Parent $PSScriptRoot
Set-Location $Worktree

. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

function Test-PgFalseFlag {
  param([string]$Value)
  return ($Value -eq 'f' -or $Value -eq 'false')
}

function Invoke-PreflightPsql {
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
      StdOut = $stdoutText.Trim()
      StdErr = $stderrText.Trim()
      Output = ($stdoutText + "`n" + $stderrText).Trim()
    }
  } finally {
    $ErrorActionPreference = $prevEap
    [Environment]::SetEnvironmentVariable('PGPASSWORD', $prevPgPass, 'Process')
    if (Test-Path $stdoutFile) { Remove-Item -Path $stdoutFile -Force -ErrorAction SilentlyContinue }
    if (Test-Path $stderrFile) { Remove-Item -Path $stderrFile -Force -ErrorAction SilentlyContinue }
  }
}

$results = [ordered]@{
  executedAt = (Get-Date).ToString('o')
  worktree = $Worktree
  database = 'helpdesk_escalation_test'
  preflightPassed = $false
  safetyTestsExit = -1
  hotfixSafetyTestsExit = -1
  unitExit = -1
  fullDbExit = -1
  runoBrowserE2eExit = if ($isSkipBrowser) { $null } else { -1 }
  escalationBrowserE2eExit = if ($isSkipBrowser) { $null } else { -1 }
  largePaginationE2eExit = if ($isSkipBrowser) { $null } else { -1 }
  status = 'ABORTED'
  error = $null
}

$dbUrl = $null
$overrides = $null

try {
  $resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL
  $dbUrl = $resolved.Url
  Write-Host "Worktree: $Worktree"
  Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: 127.0.0.1:5432; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

  # Decode credentials from resolved isolated URL in memory (never print URL or password).
  $parsedUri = [Uri]$dbUrl
  $userInfo = $parsedUri.UserInfo
  $colonIdx = $userInfo.IndexOf(':')
  if ($colonIdx -lt 1) {
    throw 'ABORTED: Resolved TEST_DATABASE_URL is missing isolated role credentials.'
  }
  $dbUser = [Uri]::UnescapeDataString($userInfo.Substring(0, $colonIdx))
  $dbPass = [Uri]::UnescapeDataString($userInfo.Substring($colonIdx + 1))
  $dbHost = $parsedUri.Host
  $dbPort = if ($parsedUri.Port -gt 0) { $parsedUri.Port } else { 5432 }
  $dbName = $parsedUri.AbsolutePath.TrimStart('/')

  if ($dbName -ne 'helpdesk_escalation_test' -or $dbUser -ne 'helpdesk_escalation_test') {
    throw 'ABORTED: Safety guard rejected unexpected database or role name.'
  }

  # Mandatory preflight BEFORE running any test suites:
  # 1. Authenticate + verify DB identity, ownership, and restricted role privileges.
  Write-Host '[Preflight] Verifying isolated PostgreSQL authentication, identity, and restricted privileges...'
  $idQuery = "SELECT current_database() || '|' || current_user || '|' || pg_get_userbyid(datdba) || '|' || rolsuper || '|' || rolcreatedb || '|' || rolcreaterole || '|' || rolreplication FROM pg_database JOIN pg_roles ON rolname = current_user WHERE datname = current_database();"
  $idRes = Invoke-PreflightPsql -DbHost $dbHost -DbPort $dbPort -DbUser $dbUser -DbName $dbName -Password $dbPass -Query $idQuery
  if ($idRes.ExitCode -ne 0) {
    $sanitized = ($idRes.Output -replace [regex]::Escape($dbPass), '***')
    throw "ABORTED: Isolated PostgreSQL authentication/identity check failed (exit=$($idRes.ExitCode)). $sanitized"
  }
  $parts = $idRes.StdOut.Split('|')
  if ($parts.Count -ne 7 -or $parts[0] -ne 'helpdesk_escalation_test' -or $parts[1] -ne 'helpdesk_escalation_test' -or $parts[2] -ne 'helpdesk_escalation_test' -or
      -not (Test-PgFalseFlag $parts[3]) -or -not (Test-PgFalseFlag $parts[4]) -or -not (Test-PgFalseFlag $parts[5]) -or -not (Test-PgFalseFlag $parts[6])) {
    throw "ABORTED: Unexpected isolated DB identity or privileged attribute: $($idRes.StdOut)"
  }

  # 2. Negative HBA probe: confirm restricted role CANNOT connect to helpdesk_pro_senior.
  Write-Host '[Preflight] Verifying production database HBA isolation...'
  $negRes = Invoke-PreflightPsql -DbHost $dbHost -DbPort $dbPort -DbUser $dbUser -DbName 'helpdesk_pro_senior' -Password $dbPass -Query 'SELECT current_database();'
  if ($negRes.ExitCode -eq 0) {
    throw 'ABORTED: SECURITY FAILURE - restricted test role connected to helpdesk_pro_senior!'
  }
  if ($negRes.Output -notmatch 'pg_hba\.conf rejects connection') {
    throw "ABORTED: Negative HBA probe did not confirm pg_hba.conf rejection (exit=$($negRes.ExitCode))."
  }
  $results.preflightPassed = $true
  Write-Host '[Preflight] Isolated DB identity, restricted role, and HBA isolation VERIFIED.' -ForegroundColor Green

  $overrides = @{
    NODE_ENV = 'test'
    TEST_DATABASE_URL = $dbUrl
    DATABASE_URL = $dbUrl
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

  Invoke-WithScopedEnv -Overrides $overrides -Action {
    if ($isOptionsOnly) {
      Write-Host '[Targeted] Running server/tests/options.test.ts 3 consecutive times (preflight verified)...'
      for ($run = 1; $run -le 3; $run++) {
        Write-Host "[OptionsOnly] Run $run/3..."
        $global:LASTEXITCODE = 0
        npx.cmd vitest run --project db server/tests/options.test.ts --fileParallelism=false
        $runExit = [int]$LASTEXITCODE
        Write-Host "[OptionsOnly] Run $run/3 exit=$runExit"
        $results.fullDbExit = $runExit
        if ($runExit -ne 0) {
          throw "OptionsOnly run $run/3 failed (exit=$runExit)."
        }
      }
      $results.safetyTestsExit = 0
      $results.hotfixSafetyTestsExit = 0
      $results.unitExit = 0
      $results.status = 'PASSED'
      return
    }
    if ($isTargetedTwoOnly) {
      Write-Host '[Targeted] Running dashboard360.test.ts and runo-sync.test.ts ONLY (preflight verified)...'
      $global:LASTEXITCODE = 0
      npx.cmd vitest run --project db server/tests/dashboard360.test.ts server/tests/runo-sync.test.ts --fileParallelism=false
      $results.fullDbExit = [int]$LASTEXITCODE
      if ($results.fullDbExit -ne 0) {
        throw "Targeted two-file DB check failed (exit=$($results.fullDbExit))."
      }
      $results.safetyTestsExit = 0
      $results.hotfixSafetyTestsExit = 0
      $results.unitExit = 0
      $results.status = 'PASSED'
      return
    }
    Write-Host '[1/6] Running PowerShell runner safety checks...'
    $global:LASTEXITCODE = 0
    & (Join-Path $PSScriptRoot 'test-e2e-runner-safety.ps1')
    $results.safetyTestsExit = if ($?) { if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 } } else { 1 }
    if ($results.safetyTestsExit -ne 0) {
      throw "Stage [1/6] test-e2e-runner-safety.ps1 failed (exit=$($results.safetyTestsExit))."
    }
    $global:LASTEXITCODE = 0
    & (Join-Path $PSScriptRoot 'test-hotfix-runner-safety.ps1')
    $results.hotfixSafetyTestsExit = if ($?) { if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 } } else { 1 }
    if ($results.hotfixSafetyTestsExit -ne 0) {
      throw "Stage [1/6] test-hotfix-runner-safety.ps1 failed (exit=$($results.hotfixSafetyTestsExit))."
    }

    Write-Host '[2/6] Running complete unit test suite...'
    $global:LASTEXITCODE = 0
    npx.cmd vitest run --project unit
    $results.unitExit = [int]$LASTEXITCODE
    if ($results.unitExit -ne 0) {
      throw "Stage [2/6] Unit test suite failed (exit=$($results.unitExit))."
    }

    Write-Host '[3/6] Running FULL project-wide PostgreSQL regression (all DB test files, sequential)...'
    $global:LASTEXITCODE = 0
    npx.cmd vitest run --project db --fileParallelism=false
    $results.fullDbExit = [int]$LASTEXITCODE
    if ($results.fullDbExit -ne 0) {
      throw "Stage [3/6] Full PostgreSQL DB regression failed (exit=$($results.fullDbExit))."
    }

    if (-not $isSkipBrowser) {
      Write-Host '[4/6] Running Runo Admin Aggregate RBAC & Non-admin Playwright E2E...'
      $global:LASTEXITCODE = 0
      & (Join-Path $PSScriptRoot 'run-hotfix-targeted-tests.ps1') -BrowserOnly -NonInteractive
      $results.runoBrowserE2eExit = if ($?) { if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 } } else { 1 }
      if ($results.runoBrowserE2eExit -ne 0) {
        throw "Stage [4/6] Runo RBAC Playwright E2E failed (exit=$($results.runoBrowserE2eExit))."
      }

      Write-Host '[5/6] Running Escalation Matrix Playwright E2E (BrowserOnly - no duplicate DB suites)...'
      $global:LASTEXITCODE = 0
      & (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -BrowserOnly -NonInteractive
      $results.escalationBrowserE2eExit = if ($?) { if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 } } else { 1 }
      if ($results.escalationBrowserE2eExit -ne 0) {
        throw "Stage [5/6] Escalation Matrix Playwright E2E failed (exit=$($results.escalationBrowserE2eExit))."
      }

      Write-Host '[6/6] Running Large Mixed-Source Pagination Playwright E2E (125 DB + 2 unique snap + 1 overlap)...'
      $global:LASTEXITCODE = 0
      & (Join-Path $PSScriptRoot 'run-hotfix-targeted-tests.ps1') -LargePaginationOnly -NonInteractive
      $results.largePaginationE2eExit = if ($?) { if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 } } else { 1 }
      if ($results.largePaginationE2eExit -ne 0) {
        throw "Stage [6/6] Large Mixed-Source Pagination Playwright E2E failed (exit=$($results.largePaginationE2eExit))."
      }
    } else {
      Write-Host '[4/6]-[6/6] Browser E2E skipped (-SkipBrowser).'
    }
  }

  $allOk = if ($isTargetedTwoOnly -or $isOptionsOnly) { ($results.preflightPassed -eq $true) -and ($results.fullDbExit -eq 0) } else { ($results.preflightPassed -eq $true) -and `
           ($results.safetyTestsExit -eq 0) -and `
           ($results.hotfixSafetyTestsExit -eq 0) -and `
           ($results.unitExit -eq 0) -and `
           ($results.fullDbExit -eq 0) -and `
           ($isSkipBrowser -or (($results.runoBrowserE2eExit -eq 0) -and ($results.escalationBrowserE2eExit -eq 0) -and ($results.largePaginationE2eExit -eq 0))) }
  $results.status = if ($allOk) { 'PASSED' } else { 'FAILED' }
} catch {
  $msg = $_.Exception.Message
  if ($dbPass) { $msg = $msg.Replace($dbPass, '***') }
  if ($dbUrl) { $msg = $msg.Replace($dbUrl, '***') }
  $results.error = $msg
  $results.status = if ($results.preflightPassed) { 'FAILED' } else { 'ABORTED' }
  Write-Host "ERROR: $msg" -ForegroundColor Red
} finally {
  New-Item -ItemType Directory -Force -Path 'verification/full-regression' | Out-Null
  $results | ConvertTo-Json | Set-Content -Path 'verification/full-regression/summary.json' -Encoding UTF8
  Write-Host "Full regression summary written to verification/full-regression/summary.json (status=$($results.status))"
  $dbPass = $null
  $dbUrl = $null
}

if ($results.status -ne 'PASSED') { exit 1 }
