# Guarded Interactive Provisioning & Hardened Isolation Verification
# for Director Command Centre Isolated Dev & Test DBs.
# Windows PowerShell 5.1 compatible, ASCII-only.
#
# Safety guarantees:
#  - Strictly targets helpdesk_director_dev and helpdesk_director_test only.
#  - NEVER modifies pg_hba.conf automatically (use scripts/apply-director-hba.ps1).
#  - NEVER modifies helpdesk_pro_senior, existing worktree DBs, or PUBLIC grants on prod.
#  - NEVER resets existing role passwords automatically.
#  - Fails closed (non-zero exit code) if ANY identity, attribute, membership,
#    ownership, or cross-database isolation check fails.
param(
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$AdminUser = 'postgres',
  [string]$DevDb = 'helpdesk_director_dev',
  [string]$DevUser = 'helpdesk_director_dev',
  [string]$TestDb = 'helpdesk_director_test',
  [string]$TestUser = 'helpdesk_director_test',
  [string]$ProdDb = 'helpdesk_pro_senior'
)

$ErrorActionPreference = 'Stop'

# Hard safety guards: refuse unexpected target names or non-local hosts.
if ($DevDb -ne 'helpdesk_director_dev' -or $DevUser -ne 'helpdesk_director_dev') {
  throw "Safety abort: Dev target must be 'helpdesk_director_dev'."
}
if ($TestDb -ne 'helpdesk_director_test' -or $TestUser -ne 'helpdesk_director_test') {
  throw "Safety abort: Test target must be 'helpdesk_director_test'."
}
if ($DbHost -notin @('127.0.0.1', 'localhost')) {
  throw "Safety abort: non-local host '$DbHost' rejected."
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

function ConvertFrom-PgBool {
  param([string]$Value, [string]$FieldName)
  $v = $Value.Trim().ToLowerInvariant()
  if ($v -eq 't' -or $v -eq 'true') { return $true }
  if ($v -eq 'f' -or $v -eq 'false') { return $false }
  throw "FAIL: Unexpected PostgreSQL boolean value '$Value' for attribute '$FieldName'."
}

function Assert-RoleAttributes {
  param(
    [string]$RoleName,
    [string]$RoleRow
  )
  $parts = $RoleRow.Trim() -split '\|'
  if ($parts.Count -ne 8) {
    throw "FAIL: Malformed role attribute row '$RoleRow' for '$RoleName' (expected 8 pipe-delimited fields, got $($parts.Count))."
  }
  $actualName    = $parts[0].Trim()
  $canLogin      = ConvertFrom-PgBool -Value $parts[1] -FieldName 'rolcanlogin'
  $isSuper       = ConvertFrom-PgBool -Value $parts[2] -FieldName 'rolsuper'
  $canCreateDb   = ConvertFrom-PgBool -Value $parts[3] -FieldName 'rolcreatedb'
  $canCreateRole = ConvertFrom-PgBool -Value $parts[4] -FieldName 'rolcreaterole'
  $canReplicate  = ConvertFrom-PgBool -Value $parts[5] -FieldName 'rolreplication'
  $bypassRls     = ConvertFrom-PgBool -Value $parts[6] -FieldName 'rolbypassrls'
  $canInherit    = ConvertFrom-PgBool -Value $parts[7] -FieldName 'rolinherit'

  if ($actualName -ne $RoleName) {
    throw "FAIL: Role name mismatch '$actualName' (expected '$RoleName')."
  }
  if (-not $canLogin) { throw "FAIL: Role '$RoleName' must have LOGIN enabled." }
  if ($isSuper)       { throw "FAIL: Role '$RoleName' must have NOSUPERUSER." }
  if ($canCreateDb)   { throw "FAIL: Role '$RoleName' must have NOCREATEDB." }
  if ($canCreateRole) { throw "FAIL: Role '$RoleName' must have NOCREATEROLE." }
  if ($canReplicate)  { throw "FAIL: Role '$RoleName' must have NOREPLICATION." }
  if ($bypassRls)     { throw "FAIL: Role '$RoleName' must have NOBYPASSRLS." }
  if ($canInherit)    { throw "FAIL: Role '$RoleName' must have NOINHERIT." }
}

function Assert-RoleRestrictedAndOwnsDb {
  param(
    [string]$RoleName,
    [string]$DbName
  )
  $roleSql = @"
select r.rolname || '|' || r.rolcanlogin || '|' || r.rolsuper || '|' || r.rolcreatedb || '|' ||
       r.rolcreaterole || '|' || r.rolreplication || '|' || r.rolbypassrls || '|' || r.rolinherit
from pg_roles r where r.rolname = '$RoleName';
"@
  $roleRow = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c $roleSql).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $roleRow) {
    throw "FAIL: Could not inspect role '$RoleName'."
  }
  Assert-RoleAttributes -RoleName $RoleName -RoleRow $roleRow
  Write-Host "PASS: Role attributes restricted for '$RoleName' ($roleRow)."

  $memberSql = "select count(*) from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = '$RoleName';"
  $memberCount = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c $memberSql).Trim()
  if ($LASTEXITCODE -ne 0 -or $memberCount -ne '0') {
    throw "FAIL: Role '$RoleName' has unexpected role membership count '$memberCount' (expected 0)."
  }
  Write-Host "PASS: Role '$RoleName' has zero unexpected role memberships."

  $ownerSql = "select pg_get_userbyid(datdba) from pg_database where datname = '$DbName';"
  $owner = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c $ownerSql).Trim()
  if ($LASTEXITCODE -ne 0 -or $owner -ne $RoleName) {
    throw "FAIL: Database '$DbName' owner is '$owner' (expected '$RoleName')."
  }
  Write-Host "PASS: Database '$DbName' is owned by '$RoleName'."
}

function Assert-CanConnect {
  param(
    [string]$RoleName,
    [string]$Password,
    [string]$TargetDb
  )
  $env:PGPASSWORD = $Password
  $out = (& psql -h $DbHost -p $DbPort -U $RoleName -d $TargetDb -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;" 2>&1)
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    throw "FAIL: Role '$RoleName' could NOT connect to its own database '$TargetDb' (exit $code): $out"
  }
  $actual = ($out | Out-String).Trim()
  if ($actual -ne "$TargetDb|$RoleName") {
    throw "FAIL: Unexpected identity '$actual' on '$TargetDb' (expected '$TargetDb|$RoleName')."
  }
  Write-Host "PASS: '$RoleName' connected to own database '$TargetDb' ($actual)."
}

function Test-ExpectedHbaRejection {
  param(
    [int]$ExitCode,
    [string]$OutputText,
    [string]$RoleName,
    [string]$ForbiddenDb
  )
  if ($ExitCode -eq 0) {
    return @{ Ok = $false; Reason = "SECURITY CHECK FAILED: '$RoleName' unexpectedly connected to '$ForbiddenDb' (exit 0)." }
  }
  $text = if ($null -eq $OutputText) { '' } else { $OutputText.Trim() }
  if (-not $text) {
    return @{ Ok = $false; Reason = "FAIL: Empty error output when testing '$RoleName' -> '$ForbiddenDb' (exit $ExitCode)." }
  }
  if ($text -match '(?i)password authentication failed') {
    return @{ Ok = $false; Reason = "FAIL: Password authentication failed instead of HBA rejection for '$RoleName' -> '$ForbiddenDb': $text" }
  }
  if ($text -match '(?i)could not connect to server|connection refused|timeout expired') {
    return @{ Ok = $false; Reason = "FAIL: Connection error instead of HBA rejection for '$RoleName' -> '$ForbiddenDb': $text" }
  }
  $hasHba = $text -match '(?i)pg_hba\.conf rejects connection'
  $escapedRole = [regex]::Escape($RoleName)
  $escapedDb = [regex]::Escape($ForbiddenDb)
  $hasUser = $text -match "(?i)user\s+`"$escapedRole`""
  $hasDb = $text -match "(?i)database\s+`"$escapedDb`""
  if ($hasHba -and $hasUser -and $hasDb) {
    return @{ Ok = $true; Reason = "Expected pg_hba.conf rejection verified for user '$RoleName' on database '$ForbiddenDb' (exit $ExitCode)." }
  }
  return @{ Ok = $false; Reason = "FAIL: Unexpected error (not matching HBA rejection for user '$RoleName', database '$ForbiddenDb', exit $ExitCode): $text" }
}

function Assert-CannotConnect {
  param(
    [string]$RoleName,
    [string]$Password,
    [string]$ForbiddenDb
  )
  $psqlCmd = Get-Command psql -ErrorAction SilentlyContinue
  if (-not $psqlCmd) {
    throw "FAIL: 'psql' executable not found in PATH."
  }
  $prevEap = $ErrorActionPreference
  $prevPass = $env:PGPASSWORD
  $rawLines = @()
  $exitCode = -1
  try {
    $ErrorActionPreference = 'Continue'
    $env:PGPASSWORD = $Password
    $rawLines = & $psqlCmd.Source -h $DbHost -p $DbPort -U $RoleName -d $ForbiddenDb -v ON_ERROR_STOP=1 -c "select 1;" 2>&1
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
    $env:PGPASSWORD = $prevPass
  }
  $outputText = ($rawLines | ForEach-Object { "$_" }) -join "`n"
  $verdict = Test-ExpectedHbaRejection -ExitCode $exitCode -OutputText $outputText -RoleName $RoleName -ForbiddenDb $ForbiddenDb
  if (-not $verdict.Ok) {
    throw $verdict.Reason
  }
  Write-Host "PASS: $($verdict.Reason)"
}

$prevPgPass = $env:PGPASSWORD
try {
  Write-Host "=== Provision & Verify Isolated Director Command Centre Databases ==="
  Write-Host "Dev DB/Role : $DevDb / $DevUser on ${DbHost}:${DbPort}"
  Write-Host "Test DB/Role: $TestDb / $TestUser on ${DbHost}:${DbPort}"
  Write-Host "Protected DB: $ProdDb (STRICT denial required for BOTH roles)"
  Write-Host ""

  $adminPlain = Read-PlainPassword "Enter password for PostgreSQL admin role '$AdminUser'"
  $devPlain = Read-PlainPassword "Enter password for least-privilege dev role '$DevUser'"
  $testPlain = Read-PlainPassword "Enter password for least-privilege test role '$TestUser'"

  $devEsc = $devPlain.Replace("'", "''")
  $testEsc = $testPlain.Replace("'", "''")

  $env:PGPASSWORD = $adminPlain
  $checkAdmin = & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select current_database() || '|' || current_user;"
  if ($LASTEXITCODE -ne 0) { throw "Admin authentication failed (exit $LASTEXITCODE)." }
  Write-Host "Admin verified: $(($checkAdmin | Out-String).Trim())"

  foreach ($pair in @(
    @{ Db = $DevDb; User = $DevUser; Esc = $devEsc; Label = 'dev' },
    @{ Db = $TestDb; User = $TestUser; Esc = $testEsc; Label = 'test' }
  )) {
    $roleExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_roles where rolname = '$($pair.User)';").Trim()
    if ($roleExists -eq '0') {
      & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "CREATE ROLE $($pair.User) WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT PASSWORD '$($pair.Esc)';"
      if ($LASTEXITCODE -ne 0) { throw "Failed to create $($pair.Label) role $($pair.User)." }
      Write-Host "Created least-privilege $($pair.Label) role: $($pair.User)"
    } else {
      Write-Host "Role $($pair.User) already exists; leaving password and definition unchanged."
    }

    $dbExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_database where datname = '$($pair.Db)';").Trim()
    if ($dbExists -eq '0') {
      & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "CREATE DATABASE $($pair.Db) OWNER $($pair.User);"
      if ($LASTEXITCODE -ne 0) { throw "Failed to create $($pair.Label) database $($pair.Db)." }
      Write-Host "Created isolated $($pair.Label) database: $($pair.Db)"
    } else {
      Write-Host "Database $($pair.Db) already exists; leaving unchanged."
    }

    & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "REVOKE ALL ON DATABASE $($pair.Db) FROM PUBLIC; GRANT CONNECT, TEMPORARY ON DATABASE $($pair.Db) TO $($pair.User);"
    if ($LASTEXITCODE -ne 0) { throw "Failed to lock down database $($pair.Db)." }
  }

  Write-Host ""
  Write-Host "=== Running Fail-Closed Role, Ownership & Isolation Verification ==="
  $env:PGPASSWORD = $adminPlain
  Assert-RoleRestrictedAndOwnsDb -RoleName $DevUser -DbName $DevDb
  Assert-RoleRestrictedAndOwnsDb -RoleName $TestUser -DbName $TestDb

  $prodExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_database where datname = '$ProdDb';").Trim()

  # Positive checks: each role can connect to its OWN DB.
  Assert-CanConnect -RoleName $DevUser -Password $devPlain -TargetDb $DevDb
  Assert-CanConnect -RoleName $TestUser -Password $testPlain -TargetDb $TestDb

  # Cross-database isolation: dev <-> test must be DENIED.
  Assert-CannotConnect -RoleName $DevUser -Password $devPlain -ForbiddenDb $TestDb
  Assert-CannotConnect -RoleName $TestUser -Password $testPlain -ForbiddenDb $DevDb

  # Production isolation: BOTH roles must be DENIED access to $ProdDb.
  if ($prodExists -eq '1') {
    Assert-CannotConnect -RoleName $DevUser -Password $devPlain -ForbiddenDb $ProdDb
    Assert-CannotConnect -RoleName $TestUser -Password $testPlain -ForbiddenDb $ProdDb
  } else {
    Write-Host "Note: Protected DB '$ProdDb' not present on this local instance."
  }

  Write-Host ""
  Write-Host "ALL ISOLATION CHECKS PASSED."
  exit 0
} finally {
  $env:PGPASSWORD = $prevPgPass
}
