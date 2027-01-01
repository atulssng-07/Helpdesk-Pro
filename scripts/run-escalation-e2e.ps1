# Guarded isolated Escalation Matrix Phase 5.3 browser E2E runner.
# - Uses ONLY 127.0.0.1:5432 / database helpdesk_escalation_test / role helpdesk_escalation_test.
# - NEVER reads or falls back to inherited DATABASE_URL.
# - If TEST_DATABASE_URL is missing or unsafe (e.g., points to helpdesk_pro_senior),
#   prompts securely for the isolated helpdesk_escalation_test password and constructs
#   the URL-encoded connection string in memory only (never printed or persisted).
# - Preserves and restores parent environment variables in finally (on success or failure).
# - Disables ALL external integrations, notifications, and automatic schedulers.

param(
  [switch]$NonInteractive,
  [switch]$LibraryOnly,
  [switch]$FixtureOnly,
  [switch]$BrowserOnly
)

$_e2eNonInteractive = [bool]$NonInteractive
$_e2eLibraryOnly = [bool]$LibraryOnly
$_e2eFixtureOnly = [bool]$FixtureOnly
$_e2eBrowserOnly = [bool]$BrowserOnly

$ErrorActionPreference = 'Stop'

$script:ApprovedHosts = @('127.0.0.1', 'localhost')
$script:ApprovedPort = 5432
$script:ApprovedDb = 'helpdesk_escalation_test'
$script:ApprovedRole = 'helpdesk_escalation_test'

function Test-ApprovedTestDatabaseUrl {
  param([string]$CandidateUrl)

  if ([string]::IsNullOrWhiteSpace($CandidateUrl)) {
    return @{ Ok = $false; Reason = 'empty' }
  }
  if ($CandidateUrl -match 'helpdesk_pro_senior') {
    return @{ Ok = $false; Reason = 'targets prohibited database helpdesk_pro_senior' }
  }
  try {
    $uri = [System.Uri]$CandidateUrl
  } catch {
    return @{ Ok = $false; Reason = 'invalid URI format' }
  }
  if ($uri.Scheme -ne 'postgres' -and $uri.Scheme -ne 'postgresql') {
    return @{ Ok = $false; Reason = 'unsupported scheme (must be postgres or postgresql)' }
  }
  if ($script:ApprovedHosts -notcontains $uri.Host.ToLowerInvariant()) {
    return @{ Ok = $false; Reason = 'host is not localhost or 127.0.0.1' }
  }
  $port = if ($uri.Port -eq -1) { 5432 } else { $uri.Port }
  if ($port -ne $script:ApprovedPort) {
    return @{ Ok = $false; Reason = 'port is not 5432' }
  }
  $dbName = $uri.AbsolutePath.TrimStart('/')
  if ($dbName -ne $script:ApprovedDb) {
    return @{ Ok = $false; Reason = 'database is not helpdesk_escalation_test' }
  }
  $userInfo = $uri.UserInfo
  if ([string]::IsNullOrWhiteSpace($userInfo) -or -not $userInfo.Contains(':')) {
    return @{ Ok = $false; Reason = 'missing role/password credentials' }
  }
  $rolePart = $userInfo.Substring(0, $userInfo.IndexOf(':'))
  $roleName = [System.Uri]::UnescapeDataString($rolePart)
  if ($roleName -ne $script:ApprovedRole) {
    return @{ Ok = $false; Reason = 'role is not helpdesk_escalation_test' }
  }
  return @{ Ok = $true; Reason = 'ok'; Url = $CandidateUrl }
}

function New-ApprovedTestDatabaseUrlFromPassword {
  param([string]$PlainPassword)

  if ([string]::IsNullOrEmpty($PlainPassword)) {
    throw 'Password for helpdesk_escalation_test cannot be empty.'
  }
  $encoded = [System.Uri]::EscapeDataString($PlainPassword)
  $url = "postgresql://$($script:ApprovedRole):$encoded@127.0.0.1:$($script:ApprovedPort)/$($script:ApprovedDb)"
  $check = Test-ApprovedTestDatabaseUrl -CandidateUrl $url
  if (-not $check.Ok) {
    throw "Constructed URL failed safety check: $($check.Reason)"
  }
  return $url
}

function Resolve-IsolatedTestDatabaseUrl {
  param(
    [string]$CandidateTestUrl,
    [switch]$NonInteractive,
    [scriptblock]$PasswordProvider
  )

  # Intentionally NEVER inspects or falls back to DATABASE_URL.
  if (-not [string]::IsNullOrWhiteSpace($CandidateTestUrl)) {
    $check = Test-ApprovedTestDatabaseUrl -CandidateUrl $CandidateTestUrl
    if ($check.Ok) {
      return @{ Url = $CandidateTestUrl; Source = 'TEST_DATABASE_URL' }
    }
    Write-Warning "Ignoring unsafe TEST_DATABASE_URL ($($check.Reason))."
  }

  if ($NonInteractive) {
    throw 'No approved isolated TEST_DATABASE_URL supplied and running in NonInteractive mode.'
  }

  $plain = $null
  if ($PasswordProvider) {
    $plain = & $PasswordProvider
  } else {
    $sec = Read-Host "Enter password for isolated role '$($script:ApprovedRole)' on 127.0.0.1:$($script:ApprovedPort)/$($script:ApprovedDb) (hidden)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  }

  return @{
    Url = (New-ApprovedTestDatabaseUrlFromPassword -PlainPassword $plain)
    Source = 'prompted_password'
  }
}

function Invoke-WithScopedEnv {
  param(
    [hashtable]$Overrides,
    [scriptblock]$Action
  )

  $saved = @{}
  foreach ($k in $Overrides.Keys) {
    $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
    [Environment]::SetEnvironmentVariable($k, $Overrides[$k], 'Process')
  }
  try {
    & $Action
  } finally {
    foreach ($k in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process')
    }
  }
}

if ($_e2eLibraryOnly) { return }

$Worktree = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $Worktree 'package.json'))) {
  throw "ABORTED: Resolved worktree '$Worktree' does not contain package.json."
}
Set-Location $Worktree
Write-Host "Escalation E2E worktree: $Worktree"

$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL -NonInteractive:$_e2eNonInteractive
$dbUrl = $resolved.Url
Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: 127.0.0.1:5432; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

# Check port 3100 availability
$portInUse = Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue
if ($portInUse) { throw 'ABORTED: Port 3100 is already in use. Stop the existing listener first.' }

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

$e2eExit = 1
$dbExit = 1
$seedDb = $script:ApprovedDb

Invoke-WithScopedEnv -Overrides $childOverrides -Action {
  # Mandatory pre-browser fixture verification gate
  Write-Host 'Running E2E fixture verification gate (escalation-e2e-seed-db.test.ts)...'
  npx.cmd vitest run --project db server/tests/escalation-e2e-seed-db.test.ts --fileParallelism=false
  $fixtureExit = $LASTEXITCODE
  if ($fixtureExit -ne 0) { throw "Fixture verification gate failed (exit $fixtureExit)." }

  Write-Host 'Seeding fresh synthetic E2E fixtures into isolated test database...'
  $seedRaw = npx.cmd tsx server/tests/seed-escalation-e2e.ts
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic E2E fixture seeding failed.' }
  $seed = ($seedRaw | Select-Object -Last 1) | ConvertFrom-Json
  if (-not $seed.ok) { throw 'Unexpected seeder output.' }
  $script:seedDb = $seed.database
  Write-Host "Seeded database: $($seed.database)"

  if ($_e2eFixtureOnly) {
    $script:e2eExit = 0
    $script:dbExit = 0
    Write-Host 'FixtureOnly mode succeeded (browser server not started).'
    return
  }

  $serverProc = $null
  $e2eEnv = @{
    E2E_BASE_URL = 'http://127.0.0.1:3100'
    E2E_ADMIN_USER = $seed.users.admin.username
    E2E_ADMIN_PASS = $seed.users.admin.password
    E2E_DIRECTOR_USER = $seed.users.director.username
    E2E_DIRECTOR_PASS = $seed.users.director.password
    E2E_RESTRICTED_USER = $seed.users.restricted.username
    E2E_RESTRICTED_PASS = $seed.users.restricted.password
    E2E_COORD_ID = [string]$seed.users.coord.id
    E2E_TICKET_ID = [string]$seed.ids.ticketId
    E2E_CALL_ID = [string]$seed.ids.serviceCallId
    E2E_LIFECYCLE_ESC_ID = [string]$seed.ids.lifecycleEscalationId
    E2E_CANCEL_ESC_ID = [string]$seed.ids.cancelEscalationId
  }

  try {
    New-Item -ItemType Directory -Force -Path 'verification/escalations' | Out-Null
    $serverProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server/src/server.js' -PassThru -NoNewWindow -RedirectStandardOutput 'verification/escalations/server.out.log' -RedirectStandardError 'verification/escalations/server.err.log'

    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
        if ($h.ok -eq $true) { $ready = $true; break }
      } catch {}
    }
    if (-not $ready) { throw 'Isolated server failed readiness check at http://127.0.0.1:3100/api/health.' }
    Write-Host 'Isolated server ready on http://127.0.0.1:3100'

    Invoke-WithScopedEnv -Overrides $e2eEnv -Action {
      # Clear stale screenshots from previous runs so screenshotCount reflects ONLY this run
      Get-ChildItem -Path 'verification/escalations' -Filter '*.png' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      Write-Host 'Running Playwright Escalation Matrix E2E suite...'
      npx.cmd playwright test tests/e2e/escalation-matrix.spec.ts
      $script:e2eExit = $LASTEXITCODE
    }
  } finally {
    if ($serverProc -and -not $serverProc.HasExited) {
      Write-Host "Stopping isolated server PID $($serverProc.Id)..."
      Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
  }

  if ($_e2eBrowserOnly) {
    Write-Host 'BrowserOnly mode - skipping duplicate targeted PostgreSQL regression.'
    $script:dbExit = 0
  } else {
    Write-Host 'Running targeted PostgreSQL regression after server shutdown...'
    npx.cmd vitest run --project db server/tests/escalation-e2e-seed-db.test.ts server/tests/escalation-phase52-db.test.ts server/tests/escalation-phase5-db.test.ts server/tests/escalation-phase4-db.test.ts server/tests/escalation-engine-db.test.ts server/tests/escalation-db.test.ts server/tests/error-logs.test.ts --fileParallelism=false
    $script:dbExit = $LASTEXITCODE
  }
}

New-Item -ItemType Directory -Force -Path 'verification/escalations' | Out-Null
$shotCount = (Get-ChildItem -Path 'verification/escalations' -Filter '*.png' -ErrorAction SilentlyContinue | Measure-Object).Count
$overallStatus = if ($e2eExit -eq 0 -and $dbExit -eq 0) { 'PASSED' } else { 'FAILED' }
$summary = [ordered]@{
  executedAt = (Get-Date).ToString('o')
  worktree = $Worktree
  mode = if ($_e2eFixtureOnly) { 'FixtureOnly' } elseif ($_e2eBrowserOnly) { 'BrowserOnly' } else { 'Full' }
  status = $overallStatus
  database = $seedDb
  playwrightExitCode = if ($_e2eFixtureOnly) { $null } else { $e2eExit }
  targetedDbExitCode = if ($_e2eFixtureOnly -or $_e2eBrowserOnly) { $null } else { $dbExit }
  screenshotCount = $shotCount
  screenshotsDir = 'verification/escalations'
}
$summary | ConvertTo-Json | Set-Content -Path 'verification/escalations/e2e-summary.json' -Encoding UTF8
Write-Host "Summary written to verification/escalations/e2e-summary.json (status=$overallStatus, mode=$($summary.mode), E2E=$e2eExit, DB=$dbExit, screenshots=$shotCount)"
if ($e2eExit -ne 0 -or $dbExit -ne 0) { exit 1 }
