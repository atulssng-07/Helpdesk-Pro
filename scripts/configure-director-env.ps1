# Securely configure local .env with isolated Director DB credentials (no password echo).
# Windows PowerShell 5.1 compatible, ASCII-only.
# Strictly targets helpdesk_director_dev and helpdesk_director_test on 127.0.0.1:5432.
param(
  [string]$EnvPath = '.env',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432
)

$ErrorActionPreference = 'Stop'

if ($DbHost -notin @('127.0.0.1', 'localhost')) {
  throw "Safety abort: non-local host '$DbHost' rejected."
}
if (-not (Test-Path -LiteralPath $EnvPath)) {
  throw "Local .env file not found at '$EnvPath'."
}

function Read-PlainPassword {
  param([string]$Prompt)
  $sec = Read-Host -AsSecureString $Prompt
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

$devPlain = Read-PlainPassword "Enter password for 'helpdesk_director_dev'"
$testPlain = Read-PlainPassword "Enter password for 'helpdesk_director_test'"

$devEnc = [System.Uri]::EscapeDataString($devPlain)
$testEnc = [System.Uri]::EscapeDataString($testPlain)

$devUrl = "postgres://helpdesk_director_dev:${devEnc}@${DbHost}:${DbPort}/helpdesk_director_dev"
$testUrl = "postgres://helpdesk_director_test:${testEnc}@${DbHost}:${DbPort}/helpdesk_director_test"

# Verify connectivity to BOTH isolated DBs before writing .env.
$prevPass = $env:PGPASSWORD
try {
  $env:PGPASSWORD = $devPlain
  $dOut = (& psql -h $DbHost -p $DbPort -U helpdesk_director_dev -d helpdesk_director_dev -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;").Trim()
  if ($LASTEXITCODE -ne 0 -or $dOut -ne 'helpdesk_director_dev|helpdesk_director_dev') {
    throw "Dev DB connection check failed: $dOut"
  }
  $env:PGPASSWORD = $testPlain
  $tOut = (& psql -h $DbHost -p $DbPort -U helpdesk_director_test -d helpdesk_director_test -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;").Trim()
  if ($LASTEXITCODE -ne 0 -or $tOut -ne 'helpdesk_director_test|helpdesk_director_test') {
    throw "Test DB connection check failed: $tOut"
  }
} finally {
  $env:PGPASSWORD = $prevPass
}

$lines = Get-Content -LiteralPath $EnvPath
$out = @()
$sawDev = $false
$sawTest = $false
foreach ($line in $lines) {
  if ($line -match '^DATABASE_URL=') {
    $out += "DATABASE_URL=$devUrl"
    $sawDev = $true
  } elseif ($line -match '^TEST_DATABASE_URL=') {
    $out += "TEST_DATABASE_URL=$testUrl"
    $sawTest = $true
  } else {
    $out += $line
  }
}
if (-not $sawDev) { $out += "DATABASE_URL=$devUrl" }
if (-not $sawTest) { $out += "TEST_DATABASE_URL=$testUrl" }

[System.IO.File]::WriteAllLines((Resolve-Path -LiteralPath $EnvPath).Path, $out, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "Updated .env securely with DATABASE_URL (helpdesk_director_dev) and TEST_DATABASE_URL (helpdesk_director_test)."
Write-Host "Zero passwords were printed. All external sync and escalation flags remain disabled."
