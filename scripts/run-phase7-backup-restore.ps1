# Guarded Phase 7.2 isolated PostgreSQL backup & restoration rehearsal.
# - Uses ONLY 127.0.0.1:5432 / database helpdesk_escalation_test / role helpdesk_escalation_test.
# - Verifies database owner AND all restricted role flags (rolsuper, rolcreatedb, rolcreaterole, rolbypassrls).
# - Performs: (1) pg_dump -Fc, (2) SHA-256 checksum, (3) pg_restore --list readability check,
#   (4) immediate pre-restore SHA-256 re-verification, (5) atomic pg_restore --single-transaction
#   --exit-on-error --clean --if-exists --no-owner --no-privileges, (6) pre/post deterministic
#   SHA-256 data fingerprints + migration journal + FK/index count comparison.
# - Never leaves a stale PASSED report on failure; propagates nonzero exit codes.

param(
  [switch]$LibraryOnly
)

$ErrorActionPreference = 'Stop'
$Worktree = 'C:\projects\helpdesk-pro.worktrees\escalation-matrix'

function Test-LivePgIdentity {
  param([string]$IdentityLine)
  if ([string]::IsNullOrWhiteSpace($IdentityLine)) {
    return @{ Ok = $false; Reason = 'empty identity output' }
  }
  $parts = $IdentityLine.Trim().Split('|')
  if ($parts.Length -ne 7) {
    return @{ Ok = $false; Reason = "expected 7 fields, got $($parts.Length)" }
  }
  $approved = 'helpdesk_escalation_test'
  if ($parts[0] -cne $approved -or $parts[1] -cne $approved -or $parts[2] -cne $approved) {
    return @{ Ok = $false; Reason = 'database, role, or owner does not match helpdesk_escalation_test' }
  }
  $flagNames = @('rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolbypassrls')
  for ($i = 0; $i -lt 4; $i++) {
    $val = $parts[$i + 3].ToLowerInvariant()
    if ($val -ne 'f' -and $val -ne 'false') {
      return @{ Ok = $false; Reason = "privilege flag $($flagNames[$i]) is not false" }
    }
  }
  return @{ Ok = $true; Reason = 'ok' }
}

if ($LibraryOnly) { return }

Set-Location $Worktree

. (Join-Path $PSScriptRoot 'run-escalation-e2e.ps1') -LibraryOnly

$pgDump = Get-Command 'pg_dump' -ErrorAction SilentlyContinue
$pgRestore = Get-Command 'pg_restore' -ErrorAction SilentlyContinue
$psql = Get-Command 'psql' -ErrorAction SilentlyContinue
if (-not $pgDump -or -not $pgRestore -or -not $psql) {
  throw 'ABORTED: pg_dump, pg_restore, and psql must be on PATH.'
}

$resolved = Resolve-IsolatedTestDatabaseUrl -CandidateTestUrl $env:TEST_DATABASE_URL
$uri = [System.Uri]$resolved.Url
$plainPass = [System.Uri]::UnescapeDataString($uri.UserInfo.Substring($uri.UserInfo.IndexOf(':') + 1))

$reportPath = Join-Path $Worktree 'verification\escalations\phase7-backup-restore.json'
$backupDir = Join-Path $Worktree 'verification\escalations\backups'
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$dumpFile = Join-Path $backupDir "helpdesk_escalation_test_$(Get-Date -Format 'yyyyMMdd_HHmmss').dump"

$pgEnv = @{
  PGHOST = '127.0.0.1'
  PGPORT = '5432'
  PGDATABASE = 'helpdesk_escalation_test'
  PGUSER = 'helpdesk_escalation_test'
  PGPASSWORD = $plainPass
}

function Get-DbIntegritySnapshot {
  $sql = @"
select
  (select count(*) from drizzle.__drizzle_migrations) || '|' ||
  (select count(*) from pg_tables where schemaname='public' and tablename like 'runo_%') || '|' ||
  (select count(*) from pg_tables where schemaname='public' and tablename like 'escalation%') || '|' ||
  (select count(*) from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = 'public' and c.contype = 'f') || '|' ||
  (select count(*) from pg_indexes where schemaname = 'public') || '|' ||
  coalesce((select md5(string_agg(t::text, ',' order by t.id)) from customers t), 'empty') || '|' ||
  coalesce((select md5(string_agg(t::text, ',' order by t.id)) from tickets t), 'empty') || '|' ||
  coalesce((select md5(string_agg(t::text, ',' order by t.id)) from service_calls t), 'empty') || '|' ||
  coalesce((select md5(string_agg(t::text, ',' order by t.id)) from doc_permissions t), 'empty') || '|' ||
  coalesce((select md5(string_agg(t::text, ',' order by t.id)) from runo_sync_state t), 'empty');
"@
  $res = & psql -t -A -c $sql
  if ($LASTEXITCODE -ne 0) { throw 'Integrity snapshot query failed.' }
  return $res.Trim()
}

try {
  Invoke-WithScopedEnv -Overrides $pgEnv -Action {
    # 1. Verify live connected database identity, owner, AND all restricted role flags
    $idOut = & psql -t -A -c "select current_database() || '|' || current_user || '|' || (select pg_get_userbyid(datdba) from pg_database where datname = current_database()) || '|' || rolsuper || '|' || rolcreatedb || '|' || rolcreaterole || '|' || rolbypassrls from pg_roles where rolname = current_user;"
    if ($LASTEXITCODE -ne 0) { throw 'Live identity check failed.' }
    $idCheck = Test-LivePgIdentity -IdentityLine $idOut
    if (-not $idCheck.Ok) {
      throw "ABORTED: Unexpected live PostgreSQL identity/privilege ($($idCheck.Reason))."
    }

    $preSnap = Get-DbIntegritySnapshot

    # 2. Create custom-format backup
    Write-Host 'Creating pg_dump custom-format backup...'
    & pg_dump -Fc -f $dumpFile
    if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed.' }
    $item = Get-Item $dumpFile
    $sha256 = (Get-FileHash -Algorithm SHA256 $dumpFile).Hash

    # 3. Verify archive readability
    Write-Host 'Verifying archive readability via pg_restore --list...'
    $toc = & pg_restore --list $dumpFile
    if ($LASTEXITCODE -ne 0 -or -not $toc) { throw 'pg_restore --list failed.' }
    $tocCount = ($toc | Measure-Object -Line).Lines

    # 4. Re-verify SHA-256 checksum immediately before restoration
    $preRestoreHash = (Get-FileHash -Algorithm SHA256 $dumpFile).Hash
    if ($preRestoreHash -ne $sha256) {
      throw 'ABORTED: Backup SHA-256 mismatch immediately prior to restore.'
    }

    # 5. Atomic restore into the approved isolated database
    Write-Host 'Restoring backup atomically into isolated helpdesk_escalation_test...'
    & pg_restore --single-transaction --exit-on-error --clean --if-exists --no-owner --no-privileges -d helpdesk_escalation_test $dumpFile
    if ($LASTEXITCODE -ne 0) { throw 'pg_restore failed.' }

    # 6. Verify deterministic pre/post snapshot (migrations, tables, FKs, indexes, row fingerprints)
    $postSnap = Get-DbIntegritySnapshot
    if ($preSnap -ne $postSnap) {
      throw "Post-restore integrity snapshot mismatch.`nPRE : $preSnap`nPOST: $postSnap"
    }

    $report = [ordered]@{
      executedAt = (Get-Date).ToString('o')
      database = 'helpdesk_escalation_test'
      role = 'helpdesk_escalation_test'
      backupPath = $dumpFile
      backupSizeBytes = $item.Length
      sha256 = $sha256
      checksumVerifiedBeforeRestore = $true
      tocEntries = $tocCount
      preSnapshot = $preSnap
      postSnapshot = $postSnap
      fingerprintsAndCountsMatch = $true
      status = 'PASSED'
    }
    $report | ConvertTo-Json | Set-Content -Path $reportPath -Encoding UTF8
    Write-Host "PASSED: Atomic backup/restore + fingerprints verified ($($item.Length) bytes, SHA256=$sha256, tocEntries=$tocCount)."
  }
} catch {
  $failReport = [ordered]@{
    executedAt = (Get-Date).ToString('o')
    database = 'helpdesk_escalation_test'
    status = 'FAILED'
    error = $_.Exception.Message
  }
  $failReport | ConvertTo-Json | Set-Content -Path $reportPath -Encoding UTF8
  throw
}
