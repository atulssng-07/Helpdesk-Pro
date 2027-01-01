# Guarded Interactive Provisioning for Director Command Centre Isolated Dev & Test DBs
# Windows PowerShell 5.1 compatible, ASCII-only.
# NEVER modifies helpdesk_pro_senior, existing worktree DBs, or Docker volumes.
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

$prevPgPass = $env:PGPASSWORD
try {
  Write-Host "=== Provision Isolated Director Command Centre Databases ==="
  Write-Host "Dev DB/Role : $DevDb / $DevUser on ${DbHost}:${DbPort}"
  Write-Host "Test DB/Role: $TestDb / $TestUser on ${DbHost}:${DbPort}"
  Write-Host "Protected DB: $ProdDb (will verify roles CANNOT connect)"
  Write-Host ""

  $adminPlain = Read-PlainPassword "Enter password for PostgreSQL admin role '$AdminUser'"
  $devPlain = Read-PlainPassword "Enter NEW password for least-privilege dev role '$DevUser'"
  $testPlain = Read-PlainPassword "Enter NEW password for least-privilege test role '$TestUser'"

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
      Write-Host "Role $($pair.User) already exists; leaving unchanged."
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

  # Verify isolation: test role MUST NOT be able to connect to protected DB.
  $prodExists = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_database where datname = '$ProdDb';").Trim()
  if ($prodExists -eq '1') {
    $env:PGPASSWORD = $testPlain
    & psql -h $DbHost -p $DbPort -U $TestUser -d $ProdDb -v ON_ERROR_STOP=1 -c "select 1;" 2>$null
    if ($LASTEXITCODE -eq 0) {
      Write-Warning "SECURITY CHECK FAILED: '$TestUser' CAN connect to '$ProdDb'. Check pg_hba.conf and PUBLIC CONNECT grants."
      exit 2
    } else {
      Write-Host "Isolation verified: '$TestUser' CANNOT connect to '$ProdDb'."
    }
  } else {
    Write-Host "Note: Protected DB '$ProdDb' not present on this local instance (nothing to probe)."
  }

  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  1. Create a separate .env inside this worktree (do NOT copy production .env)."
  Write-Host "  2. Set APP_PORT=3300, RUNO_ENABLED=false, RUNO_AUTO_SYNC=false, and all 7 ESCALATION_* flags=false."
  Write-Host "  3. Set DATABASE_URL=postgres://${DevUser}:<password>@${DbHost}:${DbPort}/${DevDb}"
  Write-Host "  4. Run npm ci && npm run db:migrate in this worktree."
} finally {
  $env:PGPASSWORD = $prevPgPass
}
