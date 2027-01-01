/**
 * Fail-closed deployment compatibility check for dynamic Call Management all/own RBAC.
 * - Never silently modifies permissions.
 * - Does not hardcode production row IDs in general authorization logic.
 * - Allows fresh installs (0 rows), compatible own-scope rows, and intentional custom all-scope roles.
 * - Aborts startup when legacy Service Employee Call Management grants remain only_if_owner=false.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';

export type CallManagementGrantRow = {
  id: number;
  roleName: string;
  onlyIfOwner: boolean;
  isEnabled: boolean;
  actions: string[];
};

export type CompatibilityResult = {
  compatible: boolean;
  blockingGrants: CallManagementGrantRow[];
};

export function evaluateCallManagementCompatibility(
  rows: readonly CallManagementGrantRow[],
): CompatibilityResult {
  const blockingGrants = rows.filter(
    (r) =>
      r.isEnabled &&
      r.roleName.toLowerCase() === 'service employee' &&
      r.onlyIfOwner === false,
  );
  return {
    compatible: blockingGrants.length === 0,
    blockingGrants,
  };
}

export async function assertCallManagementCompatibility(db: Db): Promise<void> {
  const res = await db.execute(sql`
    SELECT dp.id, r.name AS role_name, dp.only_if_owner, dp.is_enabled, dp.actions
      FROM doc_permissions dp
      JOIN roles r ON r.id = dp.role_id
     WHERE dp.doctype = 'Call Management'
       AND r.is_system = false
  `);
  const rows: CallManagementGrantRow[] = (res.rows as Record<string, unknown>[]).map((r) => ({
    id: Number(r.id),
    roleName: String(r.role_name ?? ''),
    onlyIfOwner: Boolean(r.only_if_owner),
    isEnabled: Boolean(r.is_enabled),
    actions: Array.isArray(r.actions) ? r.actions.map(String) : [],
  }));
  const check = evaluateCallManagementCompatibility(rows);
  if (!check.compatible) {
    const ids = check.blockingGrants.map((g) => g.id).join(', ');
    throw new Error(
      `ABORTED: Incompatible legacy Call Management grant(s) detected (id=${ids}, role=Service Employee, only_if_owner=false). Apply the approved guarded compatibility migration before starting dynamic RBAC code.`,
    );
  }
}
