# Mocked safety tests for scripts/run-hotfix-targeted-tests.ps1 HBA probe & error-preference handling.
# Runs purely offline with zero database connections.

$ErrorActionPreference = 'Stop'
$Worktree = 'C:\projects\helpdesk-pro.worktrees\hotfix-runo-lystloc'
. "$Worktree\scripts\run-hotfix-targeted-tests.ps1" -LibraryOnly

$passed = 0
$failed = 0

function Assert-Test {
  param([string]$Name, [scriptblock]$Body)
  try {
    & $Body
    Write-Host "PASS: $Name"
    $script:passed++
  } catch {
    Write-Host "FAIL: $Name -> $($_.Exception.Message)" -ForegroundColor Red
    $script:failed++
  }
}

function Assert-Throws {
  param([scriptblock]$Body, [string]$ExpectedPattern)
  $threw = $false
  try {
    & $Body | Out-Null
  } catch {
    $threw = $true
    if ($ExpectedPattern -and $_.Exception.Message -notmatch $ExpectedPattern) {
      throw "Expected error matching '$ExpectedPattern', got '$($_.Exception.Message)'"
    }
  }
  if (-not $threw) {
    throw "Expected exception matching '$ExpectedPattern', but command succeeded."
  }
}

# 1. Expected HBA rejection -> PASS
Assert-Test 'Expected HBA rejection passes' {
  $msg = 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  pg_hba.conf rejects connection for host "127.0.0.1", user "helpdesk_escalation_test", database "helpdesk_pro_senior", no encryption'
  $ok = Assert-ProductionHbaRejection -ExitCode 2 -Output $msg
  if (-not $ok) { throw 'Expected true return value.' }
}

# 2. Unexpected successful production connection -> ABORT
Assert-Test 'Unexpected successful production connection aborts' {
  Assert-Throws { Assert-ProductionHbaRejection -ExitCode 0 -Output '1' } 'SECURITY FAILURE'
}

# 3. Incorrect password -> ABORT
Assert-Test 'Password authentication failure aborts' {
  $msg = 'FATAL: password authentication failed for user "helpdesk_escalation_test"'
  Assert-Throws { Assert-ProductionHbaRejection -ExitCode 2 -Output $msg } 'did not match expected pg_hba\.conf rejection'
}

# 4. Connection refused -> ABORT
Assert-Test 'Connection refused aborts' {
  $msg = 'psql: error: connection to server at "127.0.0.1", port 5432 failed: Connection refused'
  Assert-Throws { Assert-ProductionHbaRejection -ExitCode 2 -Output $msg } 'did not match expected pg_hba\.conf rejection'
}

# 5. Missing psql executable -> ABORT
Assert-Test 'Missing psql executable aborts cleanly' {
  $prevPath = [Environment]::GetEnvironmentVariable('PATH', 'Process')
  $prevEap = $ErrorActionPreference
  try {
    [Environment]::SetEnvironmentVariable('PATH', 'C:\nonexistent-path-for-test-only', 'Process')
    Assert-Throws {
      Invoke-PsqlScalar -DbHost '127.0.0.1' -DbPort 5432 -DbUser 'helpdesk_escalation_test' -DbName 'helpdesk_pro_senior' -Password 'dummy' -Query 'SELECT 1;'
    } 'psql\.exe executable not found'
  } finally {
    [Environment]::SetEnvironmentVariable('PATH', $prevPath, 'Process')
    $ErrorActionPreference = $prevEap
  }
}

# 6. Unexpected native command failure (wrong db/user or empty stderr) -> ABORT
Assert-Test 'Wrong database in HBA message and empty output abort' {
  $wrongDb = 'FATAL: pg_hba.conf rejects connection for host "127.0.0.1", user "helpdesk_escalation_test", database "other_db", no encryption'
  Assert-Throws { Assert-ProductionHbaRejection -ExitCode 2 -Output $wrongDb } 'did not match expected pg_hba\.conf rejection'
  Assert-Throws { Assert-ProductionHbaRejection -ExitCode 1 -Output '' } 'empty diagnostic output'
}

# 7. Environment and error-preference restoration
Assert-Test 'PGPASSWORD and ErrorActionPreference restored after Invoke-PsqlScalar' {
  $prevPgPass = [Environment]::GetEnvironmentVariable('PGPASSWORD', 'Process')
  $prevPath = [Environment]::GetEnvironmentVariable('PATH', 'Process')
  try {
    [Environment]::SetEnvironmentVariable('PGPASSWORD', 'sentinel-original', 'Process')
    $ErrorActionPreference = 'Stop'
    [Environment]::SetEnvironmentVariable('PATH', 'C:\nonexistent-path-for-test-only', 'Process')
    try {
      Invoke-PsqlScalar -DbHost '127.0.0.1' -DbPort 5432 -DbUser 'helpdesk_escalation_test' -DbName 'helpdesk_pro_senior' -Password 'temp-secret' -Query 'SELECT 1;' | Out-Null
    } catch {}
    if ([Environment]::GetEnvironmentVariable('PGPASSWORD', 'Process') -ne 'sentinel-original') {
      throw 'PGPASSWORD was not restored!'
    }
    if ($ErrorActionPreference -ne 'Stop') {
      throw "ErrorActionPreference was not restored (got $ErrorActionPreference)!"
    }
  } finally {
    [Environment]::SetEnvironmentVariable('PGPASSWORD', $prevPgPass, 'Process')
    [Environment]::SetEnvironmentVariable('PATH', $prevPath, 'Process')
  }
}

Write-Host "Summary: $passed passed, $failed failed."
if ($failed -gt 0) { exit 1 }
