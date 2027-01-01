# Guarded Escalation Hierarchy V2 DB Test Runner (Windows PowerShell 5.1)
# Targets an isolated V2 database ONLY (never helpdesk_pro_senior or helpdesk_escalation_test).
param(
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$DbName = 'helpdesk_escalation_v2_test',
  [string]$DbUser = 'helpdesk_escalation_v2_test'
)

$ErrorActionPreference = 'Stop'

if ($DbName -ne 'helpdesk_escalation_v2_test') {
  throw "Refusing unsafe database name '$DbName'. Must be 'helpdesk_escalation_v2_test'."
}
if ($DbHost -notin @('127.0.0.1', 'localhost')) {
  throw "Refusing non-local host '$DbHost'."
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
$prevTestUrl = $env:TEST_DATABASE_URL
$prevPgPass = $env:PGPASSWORD

try {
  Write-Host "=== Escalation Hierarchy V2 Guarded Test Runner ==="
  Write-Host "Target DB: $DbName on ${DbHost}:${DbPort} as $DbUser"
  $sec = Read-Host -AsSecureString "Enter password for PostgreSQL role $DbUser"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)

  $env:PGPASSWORD = $plain
  $idOut = & psql -h $DbHost -p $DbPort -U $DbUser -d $DbName -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;"
  if ($LASTEXITCODE -ne 0) {
    throw "PostgreSQL identity check failed (exit $LASTEXITCODE)."
  }
  $idLine = ($idOut | Out-String).Trim()
  if ($idLine -ne "$DbName|$DbUser") {
    throw "Unexpected DB identity '$idLine'. Aborting."
  }
  Write-Host "Verified isolated DB identity: $idLine"

  $encoded = [Uri]::EscapeDataString($plain)
  $env:TEST_DATABASE_URL = "postgres://${DbUser}:${encoded}@${DbHost}:${DbPort}/${DbName}"

  $global:LASTEXITCODE = 0
  & npx.cmd vitest run --project db server/tests/escalation-hierarchy-v2-db.test.ts
  $vitestExit = [int]$LASTEXITCODE
  Write-Host "Vitest exit code: $vitestExit"
  exit $vitestExit
} finally {
  $env:TEST_DATABASE_URL = $prevTestUrl
  $env:PGPASSWORD = $prevPgPass
  Pop-Location
}
