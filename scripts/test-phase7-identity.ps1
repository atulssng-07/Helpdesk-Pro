$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'run-phase7-backup-restore.ps1') -LibraryOnly

$passed = 0
function Assert-Id([string]$line, [bool]$expected, [string]$label) {
  $r = Test-LivePgIdentity -IdentityLine $line
  if ($r.Ok -ne $expected) { throw "FAIL: $label (got Ok=$($r.Ok), Reason=$($r.Reason))" }
  Write-Host "PASS: $label"
  $script:passed++
}

Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|f|f|f|f' $true 'Valid short f flags'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|false|false|false|false' $true 'Valid full false flags'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|f|false|f|false' $true 'Valid mixed f/false flags'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|t|f|f|f' $false 'Reject rolsuper=t'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|false|true|false|false' $false 'Reject rolcreatedb=true'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|false|false|true|false' $false 'Reject rolcreaterole=true'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|false|false|false|t' $false 'Reject rolbypassrls=t'
Assert-Id 'helpdesk_pro_senior|helpdesk_escalation_test|helpdesk_escalation_test|false|false|false|false' $false 'Reject wrong database'
Assert-Id 'helpdesk_escalation_test|postgres|helpdesk_escalation_test|false|false|false|false' $false 'Reject wrong role'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|postgres|false|false|false|false' $false 'Reject wrong owner'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test||false|false|false' $false 'Reject empty/NULL flag'
Assert-Id 'helpdesk_escalation_test|helpdesk_escalation_test|helpdesk_escalation_test|false|false' $false 'Reject missing fields'
Assert-Id '' $false 'Reject empty output'
Write-Host "ALL $passed IDENTITY CHECKS PASSED."
