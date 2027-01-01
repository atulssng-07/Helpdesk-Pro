# Guarded Interactive Provisioning for Escalation Hierarchy V2 Isolated Test DB
# Windows PowerShell 5.1 compatible, ASCII-only.
# NEVER modifies helpdesk_pro_senior or helpdesk_escalation_test.
param(
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$AdminUser = 'postgres',
  [string]$DbName = 'helpdesk_escalation_v2_test',
  [string]$DbUser = 'helpdesk_escalation_v2_test',
  [string]$ProdDb = 'helpdesk_pro_senior'
)

$ErrorActionPreference = 'Stop'

if ($DbName -ne 'helpdesk_escalation_v2_test' -or $DbUser -ne 'helpdesk_escalation_v2_test') {
  throw "Safety abort: script only provisions 'helpdesk_escalation_v2_test'."
}
if ($DbHost -notin @('127.0.0.1', 'localhost')) {
  throw "Safety abort: non-local host '$DbHost' rejected."
}

$prevPgPass = $env:PGPASSWORD
try {
  Write-Host "=== Provision Isolated Escalation Hierarchy V2 Test DB ==="
  Write-Host "Target: $DbName (owner/role: $DbUser) on ${DbHost}:${DbPort}"

  $adminSec = Read-Host -AsSecureString "Enter password for PostgreSQL admin role '$AdminUser'"
  $adminBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($adminSec)
  $adminPlain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($adminBstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($adminBstr)

  $appSec = Read-Host -AsSecureString "Enter NEW password for restricted test role '$DbUser'"
  $appBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($appSec)
  $appPlain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($appBstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($appBstr)
  $appEscaped = $appPlain.Replace("'", "''")

  $env:PGPASSWORD = $adminPlain
  $checkAdmin = & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;"
  if ($LASTEXITCODE -ne 0) { throw "Admin authentication failed (exit $LASTEXITCODE)." }
  Write-Host "Admin verified: $(($checkAdmin | Out-String).Trim())"

  $roleExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_roles where rolname = '$DbUser';").Trim()
  if ($roleExists -eq '0') {
    & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "CREATE ROLE $DbUser WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT PASSWORD '$appEscaped';"
    if ($LASTEXITCODE -ne 0) { throw "Failed to create role $DbUser." }
    Write-Host "Created restricted role: $DbUser"
  } else {
    Write-Host "Role $DbUser already exists; leaving unchanged."
  }

  $dbExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_database where datname = '$DbName';").Trim()
  if ($dbExists -eq '0') {
    & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "CREATE DATABASE $DbName OWNER $DbUser;"
    if ($LASTEXITCODE -ne 0) { throw "Failed to create database $DbName." }
    Write-Host "Created isolated database: $DbName"
  } else {
    Write-Host "Database $DbName already exists; leaving unchanged."
  }

  & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "REVOKE ALL ON DATABASE $ProdDb FROM $DbUser;" | Out-Null

  $attrLine = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select rolsuper::text || '|' || rolcreatedb::text || '|' || rolcreaterole::text || '|' || rolbypassrls::text || '|' || rolinherit::text from pg_roles where rolname = '$DbUser';").Trim()
  if ($attrLine -ne 'false|false|false|false|false') {
    throw "Role attribute safety check failed: expected false|false|false|false|false, got '$attrLine'."
  }
  Write-Host "Role attributes verified: $attrLine"

  # Verify restricted role login + identity
  $env:PGPASSWORD = $appPlain
  $idLine = (& psql -h $DbHost -p $DbPort -U $DbUser -d $DbName -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;").Trim()
  if ($idLine -ne "$DbName|$DbUser") { throw "Unexpected isolated DB identity: '$idLine'." }
  Write-Host "Isolated DB identity verified: $idLine"

  # Verify production DB access is DENIED by pg_hba.conf
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $negOut = (& psql -h $DbHost -p $DbPort -U $DbUser -d $ProdDb -P pager=off -c "select 1;" 2>&1 | Out-String)
  $prodExit = $LASTEXITCODE
  $ErrorActionPreference = $prevPref
  if ($prodExit -eq 0) {
    throw "CRITICAL: restricted role '$DbUser' was able to connect to '$ProdDb'! Apply pg_hba.conf isolation first."
  }
  if ($negOut -notmatch 'pg_hba\.conf rejects connection') {
    Write-Host "WARNING: Production DB denied (exit $prodExit) but not via pg_hba.conf rejection."
  }
  Write-Host "Production DB denial verified (exit $prodExit)."
  Write-Host "=== Provisioning Complete ==="
} finally {
  $env:PGPASSWORD = $prevPgPass
}
