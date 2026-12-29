# Guarded Phase 6 Full Project Regression Runner (HelpDesk Pro — Escalation Matrix).
# - Reuses strict isolated database resolution & scoped env restoration from run-escalation-e2e.ps1.
# - Runs: (1) PowerShell runner safety tests, (2) unit suite, (3) FULL sequential PostgreSQL
#   regression across ALL 57 test files (zero skipped), and (4) isolated Playwright E2E suite.
# - Never runs browser server and destructive DB tests simultaneously.
# - Never connects to helpdesk_pro_senior; disables all external integrations & schedulers.
# - Returns nonzero if ANY mandatory stage fails.

param(
  [switch]$SkipBrowser
)

$ErrorActionPreference = 'Stop'
$Worktree = 'C:\projects\helpdesk-pro.worktrees\escalation-matrix'
Set-Location $Worktree

. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL
$dbUrl = $resolved.Url
Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: 127.0.0.1:5432; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

$results = [ordered]@{
  executedAt = (Get-Date).ToString('o')
  database = 'helpdesk_escalation_test'
  safetyTestsExit = -1
  unitExit = -1
  fullDbExit = -1
  e2eExit = if ($SkipBrowser) { $null } else { -1 }
  status = 'FAILED'
}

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
  Write-Host '[1/4] Running PowerShell runner safety checks...'
  & (Join-Path $PSScriptRoot 'test-e2e-runner-safety.ps1')
  $results.safetyTestsExit = $LASTEXITCODE

  Write-Host '[2/4] Running complete unit test suite...'
  npx.cmd vitest run --project unit
  $results.unitExit = $LASTEXITCODE

  Write-Host '[3/4] Running FULL project-wide PostgreSQL regression (all DB test files, sequential)...'
  npx.cmd vitest run --project db --fileParallelism=false
  $results.fullDbExit = $LASTEXITCODE

  if (-not $SkipBrowser) {
    Write-Host '[4/4] Running isolated Playwright E2E suite (via run-escalation-e2e.ps1)...'
    & (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -NonInteractive
    $results.e2eExit = $LASTEXITCODE
  } else {
    Write-Host '[4/4] Browser E2E skipped (-SkipBrowser).'
  }
}

$allOk = ($results.safetyTestsExit -eq 0) -and ($results.unitExit -eq 0) -and ($results.fullDbExit -eq 0) -and ($SkipBrowser -or $results.e2eExit -eq 0)
$results.status = if ($allOk) { 'PASSED' } else { 'FAILED' }

New-Item -ItemType Directory -Force -Path 'verification/escalations' | Out-Null
$results | ConvertTo-Json | Set-Content -Path 'verification/escalations/phase6-full-regression.json' -Encoding UTF8
Write-Host "Phase 6 summary written to verification/escalations/phase6-full-regression.json (status=$($results.status))"
if (-not $allOk) { exit 1 }
