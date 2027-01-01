# Guarded, Idempotent pg_hba.conf Isolation Script for Director Command Centre Roles
# Windows PowerShell 5.1 compatible, ASCII-only.
#
# Safety guarantees:
#  - Backs up active pg_hba.conf with a timestamp before any authorized edit.
#  - Inserts ONLY dedicated isolation blocks for helpdesk_director_dev and
#    helpdesk_director_test above the catch-all 'local all all' rule.
#  - Preserves EVERY existing rule (helpdesk_escalation_test,
#    helpdesk_runo_phase2_test, helpdesk_runo_budget_app,
#    helpdesk_escalation_v2_test, production roles, replication).
#  - NEVER touches PUBLIC privileges, role passwords, or database records.
#  - Validates pg_hba_file_rules (0 errors) and reloads via pg_reload_conf()
#    WITHOUT restarting PostgreSQL.
param(
  [string]$HbaPath = 'C:\Program Files\PostgreSQL\18\data\pg_hba.conf',
  [string]$BackupDir = 'C:\projects\backups',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$AdminUser = 'postgres',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ($DbHost -notin @('127.0.0.1', 'localhost')) {
  throw "Safety abort: non-local host '$DbHost' rejected."
}

if (-not (Test-Path -LiteralPath $HbaPath)) {
  throw "Active pg_hba.conf not found at '$HbaPath'."
}

$content = [System.IO.File]::ReadAllText($HbaPath)

$hasDev = [regex]::IsMatch($content, '(?m)^\s*(local|host)\s+\S+\s+helpdesk_director_dev\s+')
$hasTest = [regex]::IsMatch($content, '(?m)^\s*(local|host)\s+\S+\s+helpdesk_director_test\s+')

if ($hasDev -and $hasTest) {
  Write-Host "pg_hba.conf already contains rules for both helpdesk_director_dev and helpdesk_director_test. No edit needed."
} else {
  $blocks = @()
  if (-not $hasDev) {
    $blocks += @(
      '# Isolated Director Command Centre development database role (localhost only)',
      'local   helpdesk_director_dev       helpdesk_director_dev                           scram-sha-256',
      'local   all                         helpdesk_director_dev                           reject',
      'host    helpdesk_director_dev       helpdesk_director_dev       127.0.0.1/32        scram-sha-256',
      'host    helpdesk_director_dev       helpdesk_director_dev       ::1/128             scram-sha-256',
      'host    all                         helpdesk_director_dev       0.0.0.0/0           reject',
      'host    all                         helpdesk_director_dev       ::/0                reject',
      ''
    )
  } else {
    Write-Host "Note: rules for helpdesk_director_dev already exist; leaving unchanged."
  }

  if (-not $hasTest) {
    $blocks += @(
      '# Isolated Director Command Centre test database role (localhost only)',
      'local   helpdesk_director_test      helpdesk_director_test                          scram-sha-256',
      'local   all                         helpdesk_director_test                          reject',
      'host    helpdesk_director_test      helpdesk_director_test      127.0.0.1/32        scram-sha-256',
      'host    helpdesk_director_test      helpdesk_director_test      ::1/128             scram-sha-256',
      'host    all                         helpdesk_director_test      0.0.0.0/0           reject',
      'host    all                         helpdesk_director_test      ::/0                reject',
      ''
    )
  } else {
    Write-Host "Note: rules for helpdesk_director_test already exist; leaving unchanged."
  }

  $marker = [regex]::Match($content, '(?m)^local\s+all\s+all\s+')
  if (-not $marker.Success) {
    throw "Could not find catch-all 'local all all' line in pg_hba.conf. Aborting without changes."
  }

  $insertText = "`r`n" + ($blocks -join "`r`n")
  if ($DryRun) {
    Write-Host "=== DRY RUN: No files modified ==="
    Write-Host "Active file : $HbaPath"
    Write-Host "Insert at   : character offset $($marker.Index) (immediately before 'local all all')"
    Write-Host "Lines to add:"
    Write-Host $insertText
    exit 0
  }

  if (-not (Test-Path -LiteralPath $BackupDir)) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
  }
  $ts = Get-Date -Format 'yyyyMMdd_HHmmss'
  $backupPath = Join-Path $BackupDir "pg_hba.conf.pre_director_$ts.bak"
  Copy-Item -LiteralPath $HbaPath -Destination $backupPath -Force
  Write-Host "Backed up pg_hba.conf to: $backupPath"

  $updated = $content.Insert($marker.Index, $insertText)
  [System.IO.File]::WriteAllText($HbaPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Inserted Director isolation rules above catch-all 'local all all' line."
  Write-Host "Rollback command if needed:"
  Write-Host "  Copy-Item -LiteralPath '$backupPath' -Destination '$HbaPath' -Force"
}

if ($DryRun) {
  Write-Host "=== DRY RUN complete (no changes needed) ==="
  exit 0
}

$prevPgPass = $env:PGPASSWORD
try {
  $sec = Read-Host -AsSecureString "Enter password for PostgreSQL admin role '$AdminUser' to validate & reload"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  $env:PGPASSWORD = $plain

  $activeHba = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "SHOW hba_file;").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Failed to verify active hba_file (exit $LASTEXITCODE)." }
  Write-Host "Active PostgreSQL hba_file: $activeHba"
  if ($activeHba.Replace('/', '\').ToLowerInvariant() -ne $HbaPath.Replace('/', '\').ToLowerInvariant()) {
    throw "Mismatch: active hba_file '$activeHba' differs from edited '$HbaPath'. Verify immediately."
  }

  $errs = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_hba_file_rules where error is not null;").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Failed to query pg_hba_file_rules (exit $LASTEXITCODE)." }
  if ($errs -ne '0') {
    & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -P pager=off -c "select line_number, error from pg_hba_file_rules where error is not null;"
    throw "pg_hba.conf validation reported $errs error(s). Restore backup immediately and DO NOT reload."
  }

  & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "select pg_reload_conf();"
  if ($LASTEXITCODE -ne 0) { throw "pg_reload_conf() failed (exit $LASTEXITCODE)." }
  Write-Host "PostgreSQL configuration reloaded cleanly (zero restart). Validation errors: 0."
} finally {
  $env:PGPASSWORD = $prevPgPass
}
