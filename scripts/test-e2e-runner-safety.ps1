# Automated safety tests for scripts/run-escalation-e2e.ps1 (Phase 5.3.1).
# Uses mocked inputs only — ZERO real PostgreSQL connections are made.

$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'run-escalation-e2e.ps1'
. $runner -LibraryOnly

$passed = 0
function Assert-True([bool]$cond, [string]$name) {
  if (-not $cond) { throw "FAIL: $name" }
  Write-Host "PASS: $name"
  $script:passed++
}

# 1. Valid isolated TEST_DATABASE_URL
$validUrl = 'postgresql://helpdesk_escalation_test:dummy@127.0.0.1:5432/helpdesk_escalation_test'
$r1 = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $validUrl -NonInteractive
Assert-True ($r1.Source -eq 'TEST_DATABASE_URL' -and $r1.Url -eq $validUrl) '1. Valid isolated TEST_DATABASE_URL accepted'

# 2. Missing TEST_DATABASE_URL
$threw2 = $false
try { Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl '' -NonInteractive | Out-Null } catch { $threw2 = $true }
Assert-True $threw2 '2a. Missing TEST_DATABASE_URL rejected in NonInteractive mode'
$r2b = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl '' -PasswordProvider { 'safe-pass' }
Assert-True ($r2b.Source -eq 'prompted_password' -and $r2b.Url -match '/helpdesk_escalation_test$') '2b. Missing TEST_DATABASE_URL constructs isolated URL from prompt'

# 3. Original DATABASE_URL inherited from another terminal is NEVER used as fallback
$origDb = [Environment]::GetEnvironmentVariable('DATABASE_URL', 'Process')
try {
  [Environment]::SetEnvironmentVariable('DATABASE_URL', 'postgresql://other:x@127.0.0.1:5432/helpdesk_pro_senior', 'Process')
  $threw3 = $false
  try { Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl '' -NonInteractive | Out-Null } catch { $threw3 = $true }
  Assert-True $threw3 '3. Inherited DATABASE_URL is ignored and never used as fallback'
} finally {
  [Environment]::SetEnvironmentVariable('DATABASE_URL', $origDb, 'Process')
}

# 4. Unsafe TEST_DATABASE_URL pointing to helpdesk_pro_senior
$c4 = Test-ApprovedTestDatabaseUrl -CandidateUrl 'postgresql://helpdesk_escalation_test:x@127.0.0.1:5432/helpdesk_pro_senior'
Assert-True (-not $c4.Ok) '4a. TEST_DATABASE_URL targeting helpdesk_pro_senior rejected'
$r4b = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl 'postgresql://helpdesk_escalation_test:x@127.0.0.1:5432/helpdesk_pro_senior' -PasswordProvider { 'fallback-pass' }
Assert-True ($r4b.Source -eq 'prompted_password') '4b. Unsafe TEST_DATABASE_URL triggers secure password prompt instead of connecting'

# 5. Incorrect database role
$c5 = Test-ApprovedTestDatabaseUrl -CandidateUrl 'postgresql://postgres:x@127.0.0.1:5432/helpdesk_escalation_test'
Assert-True (-not $c5.Ok) '5. Incorrect database role rejected'

# 6. Incorrect host or port
$c6a = Test-ApprovedTestDatabaseUrl -CandidateUrl 'postgresql://helpdesk_escalation_test:x@db.example.com:5432/helpdesk_escalation_test'
$c6b = Test-ApprovedTestDatabaseUrl -CandidateUrl 'postgresql://helpdesk_escalation_test:x@127.0.0.1:5433/helpdesk_escalation_test'
Assert-True (-not $c6a.Ok -and -not $c6b.Ok) '6. Incorrect host or port rejected'

# 7. Password containing special characters is properly URL-encoded
$special = 'p@ss:w/o#rd %!'
$u7 = New-ApprovedTestDatabaseUrlFromPassword -PlainPassword $special
$parsed7 = [System.Uri]$u7
$roundTrip7 = [System.Uri]::UnescapeDataString($parsed7.UserInfo.Substring($parsed7.UserInfo.IndexOf(':') + 1))
Assert-True ($roundTrip7 -eq $special -and $parsed7.Host -eq '127.0.0.1' -and $parsed7.Port -eq 5432 -and $parsed7.AbsolutePath -eq '/helpdesk_escalation_test') '7. Special-character password properly URL-encoded and round-trips safely'

# 8. Environment restoration after success
$k = 'HDP_E2E_TEST_VAR'
[Environment]::SetEnvironmentVariable($k, 'original-value', 'Process')
$inside8 = ''
Invoke-WithScopedEnv -Overrides @{ $k = 'override-value' } -Action {
  $script:inside8 = [Environment]::GetEnvironmentVariable($k, 'Process')
}
Assert-True ($inside8 -eq 'override-value' -and [Environment]::GetEnvironmentVariable($k, 'Process') -eq 'original-value') '8. Parent environment restored after success'

# 9. Environment restoration after failure
[Environment]::SetEnvironmentVariable($k, 'original-value-2', 'Process')
$threw9 = $false
try {
  Invoke-WithScopedEnv -Overrides @{ $k = 'override-value-2' } -Action {
    throw 'simulated failure'
  }
} catch { $threw9 = $true }
Assert-True ($threw9 -and [Environment]::GetEnvironmentVariable($k, 'Process') -eq 'original-value-2') '9. Parent environment restored after failure'
[Environment]::SetEnvironmentVariable($k, $null, 'Process')

Write-Host "ALL $passed SAFETY CHECKS PASSED."
