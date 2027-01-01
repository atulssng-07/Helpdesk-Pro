# Guarded Escalation Hierarchy V2 Playwright E2E Runner (Windows PowerShell 5.1)
# Starts an isolated preview server on 127.0.0.1:3200 against helpdesk_escalation_v2_test ONLY.
# Never touches port 3000, helpdesk_pro_senior, or external notifications.
param(
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$DbName = 'helpdesk_escalation_v2_test',
  [string]$DbUser = 'helpdesk_escalation_v2_test',
  [int]$AppPort = 3200
)

$ErrorActionPreference = 'Stop'
if ($DbName -ne 'helpdesk_escalation_v2_test') {
  throw "Refusing unsafe database name '$DbName'."
}
if ($AppPort -eq 3000) {
  throw "Refusing production port 3000."
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
$serverProc = $null
$prevDbUrl = $env:DATABASE_URL
$prevTestUrl = $env:TEST_DATABASE_URL
$prevPgPass = $env:PGPASSWORD

try {
  $sec = Read-Host -AsSecureString "Enter password for PostgreSQL role $DbUser"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  $encoded = [Uri]::EscapeDataString($plain)
  $dbUrl = "postgres://${DbUser}:${encoded}@${DbHost}:${DbPort}/${DbName}"

  $env:PGPASSWORD = $plain
  $idLine = (& psql -h $DbHost -p $DbPort -U $DbUser -d $DbName -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;").Trim()
  if ($LASTEXITCODE -ne 0 -or $idLine -ne "$DbName|$DbUser") {
    throw "Isolated DB identity check failed: '$idLine'."
  }

  $env:TEST_DATABASE_URL = $dbUrl
  $env:DATABASE_URL = $dbUrl
  $env:NODE_ENV = 'test'
  $env:PORT = [string]$AppPort
  $env:ESCALATION_HIERARCHY_V2_ENABLED = 'true'
  $env:ESCALATION_EXTERNAL_NOTIFICATIONS_ENABLED = 'false'
  $env:ESCALATION_SCHEDULER_ENABLED = 'false'
  $env:RUNO_ENABLED = 'false'
  $env:RUNO_AUTO_SYNC = 'false'

  $seedRaw = & npx.cmd tsx server/tests/seed-hierarchy-v2-e2e.ts
  if ($LASTEXITCODE -ne 0) { throw "V2 E2E seeding failed." }
  $seed = ($seedRaw | Select-Object -Last 1) | ConvertFrom-Json

  $serverProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server/src/server.js' -WorkingDirectory $repoRoot -PassThru -NoNewWindow
  Start-Sleep -Seconds 3

  $env:V2_E2E_BASE_URL = "http://127.0.0.1:$AppPort"
  $env:V2_E2E_DIRECTOR_USER = $seed.directorUser
  $env:V2_E2E_DIRECTOR_PASS = $seed.directorPass
  $env:V2_E2E_ESCALATION_ID = [string]$seed.escalationIds.l3Id

  $global:LASTEXITCODE = 0
  & npx.cmd playwright test tests/e2e/escalation-hierarchy-v2.spec.ts --reporter=list
  $pwExit = [int]$LASTEXITCODE
  Write-Host "Playwright exit code: $pwExit"
  exit $pwExit
} finally {
  if ($serverProc -and -not $serverProc.HasExited) {
    Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
  }
  $env:DATABASE_URL = $prevDbUrl
  $env:TEST_DATABASE_URL = $prevTestUrl
  $env:PGPASSWORD = $prevPgPass
  Pop-Location
}
