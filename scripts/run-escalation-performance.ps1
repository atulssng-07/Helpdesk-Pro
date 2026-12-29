# Guarded Phase 6.4.1 performance + targeted backend verification runner.
# - Uses ONLY 127.0.0.1:5432 / database helpdesk_escalation_test / role helpdesk_escalation_test.
# - Reuses strict DB validation, secure password prompt, and scoped env restoration from run-escalation-e2e.ps1.
# - Runs: (1) targeted escalation-phase52-db.test.ts, and (2) benchmark-escalations.ts (EXPLAIN ANALYZE + latency).
# - Restores parent environment variables in finally and propagates nonzero exit codes.

$ErrorActionPreference = 'Stop'
$Worktree = 'C:\projects\helpdesk-pro.worktrees\escalation-matrix'
Set-Location $Worktree

. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL
$dbUrl = $resolved.Url
Write-Host "Using approved isolated DB config (source: $($resolved.Source); host: 127.0.0.1:5432; db: helpdesk_escalation_test; role: helpdesk_escalation_test)."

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

$dbExit = 1
$benchExit = 1
Invoke-WithScopedEnv -Overrides $overrides -Action {
  Write-Host '[1/2] Running targeted backend validation (escalation-phase52-db.test.ts)...'
  npx.cmd vitest run --project db server/tests/escalation-phase52-db.test.ts --fileParallelism=false
  $script:dbExit = $LASTEXITCODE
  if ($script:dbExit -ne 0) { return }

  Write-Host '[2/2] Running read-only performance benchmark & EXPLAIN (ANALYZE, BUFFERS)...'
  npx.cmd tsx server/tests/benchmark-escalations.ts
  $script:benchExit = $LASTEXITCODE
}

if ($dbExit -ne 0 -or $benchExit -ne 0) {
  Write-Host "FAILED (dbExit=$dbExit, benchExit=$benchExit)"
  exit 1
}
Write-Host 'PASSED: targeted validation + perf-report.json written to verification/escalations/perf-report.json'
