# Guarded, Idempotent pg_hba.conf Isolation Script for helpdesk_escalation_v2_test
# Windows PowerShell 5.1 compatible, ASCII-only.
# - Backs up active pg_hba.conf before editing.
# - Adds ONLY the 6-line isolation block for helpdesk_escalation_v2_test above catch-all rules.
# - Never touches other roles, PUBLIC privileges, or restarts PostgreSQL.
param(
  [string]$HbaPath = 'C:\Program Files\PostgreSQL\18\data\pg_hba.conf',
  [string]$BackupDir = 'C:\projects\backups',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$AdminUser = 'postgres'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $HbaPath)) {
  throw "Active pg_hba.conf not found at '$HbaPath'."
}

$content = [System.IO.File]::ReadAllText($HbaPath)
if ($content -match 'helpdesk_escalation_v2_test') {
  Write-Host "pg_hba.conf already contains rules for helpdesk_escalation_v2_test. No edit needed."
} else {
  $ts = Get-Date -Format 'yyyyMMdd_HHmmss'
  $backupPath = Join-Path $BackupDir "pg_hba.conf.pre_v2_$ts.bak"
  Copy-Item -Path $HbaPath -Destination $backupPath -Force
  Write-Host "Backed up pg_hba.conf to: $backupPath"

  $block = @(
    '',
    '# Isolated Escalation Hierarchy V2 test database role (localhost only)',
    'local   helpdesk_escalation_v2_test helpdesk_escalation_v2_test                     scram-sha-256',
    'local   all                         helpdesk_escalation_v2_test                     reject',
    'host    helpdesk_escalation_v2_test helpdesk_escalation_v2_test   127.0.0.1/32      scram-sha-256',
    'host    helpdesk_escalation_v2_test helpdesk_escalation_v2_test   ::1/128           scram-sha-256',
    'host    all                         helpdesk_escalation_v2_test   0.0.0.0/0         reject',
    'host    all                         helpdesk_escalation_v2_test   ::/0              reject',
    ''
  ) -join "`r`n"

  $marker = [regex]::Match($content, '(?m)^local\s+all\s+all\s+')
  if (-not $marker.Success) {
    throw "Could not find catch-all 'local all all' line in pg_hba.conf. Aborting without changes."
  }

  $updated = $content.Insert($marker.Index, $block)
  [System.IO.File]::WriteAllText($HbaPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Inserted 6-line isolation block for helpdesk_escalation_v2_test above catch-all rules."
}

$prevPgPass = $env:PGPASSWORD
try {
  $sec = Read-Host -AsSecureString "Enter password for PostgreSQL admin role '$AdminUser' to validate & reload"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  $env:PGPASSWORD = $plain

  $errs = (& psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -t -A -c "select count(*) from pg_hba_file_rules where error is not null;").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Failed to query pg_hba_file_rules (exit $LASTEXITCODE)." }
  if ($errs -ne '0') {
    & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -P pager=off -c "select line_number, error from pg_hba_file_rules where error is not null;"
    throw "pg_hba.conf validation reported $errs error(s). Restore backup immediately."
  }

  & psql -h $DbHost -p $DbPort -U $AdminUser -d postgres -v ON_ERROR_STOP=1 -P pager=off -c "select pg_reload_conf();"
  if ($LASTEXITCODE -ne 0) { throw "pg_reload_conf() failed (exit $LASTEXITCODE)." }
  Write-Host "PostgreSQL configuration reloaded cleanly (zero restart). Validation errors: 0."
} finally {
  $env:PGPASSWORD = $prevPgPass
}
