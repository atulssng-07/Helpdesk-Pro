# Guarded Phase 7 isolated migration rehearsal runner (0000–0050 -> 0051 + idempotency).
# - Uses ONLY 127.0.0.1:5432 / database helpdesk_escalation_test / role helpdesk_escalation_test.
# - Reuses strict DB validation, secure password prompt, and scoped env restoration from run-escalation-e2e.ps1.
# - Executes server/tests/verify-escalation-upgrade.ts and saves sanitized JSON report to verification/escalations/phase7-rehearsal.json.
# - NEVER touches helpdesk_pro_senior or C:\projects\helpdesk-pro.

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

$exitCode = 1
Invoke-WithScopedEnv -Overrides $overrides -Action {
  Write-Host 'Running isolated migration rehearsal (0000-0050 -> 0051 + fingerprints + idempotency)...'
  $out = npx.cmd tsx server/tests/verify-escalation-upgrade.ts
  $script:exitCode = $LASTEXITCODE
  if ($script:exitCode -eq 0) {
    New-Item -ItemType Directory -Force -Path 'verification/escalations' | Out-Null
    $out | Set-Content -Path 'verification/escalations/phase7-rehearsal.json' -Encoding UTF8
    Write-Host 'Rehearsal PASSED. Report written to verification/escalations/phase7-rehearsal.json'
  }
}

if ($exitCode -ne 0) {
  Write-Host "Migration rehearsal FAILED (exit $exitCode)."
  exit $exitCode
}
