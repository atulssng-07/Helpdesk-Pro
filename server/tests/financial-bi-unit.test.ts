import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import { normalizeErpFinancialRow } from '../src/dashboard/erp-financial-sync.service.js';
import { canAccessFinancialBi, computeGrossProfit } from '../src/dashboard/financial-bi.service.js';

const access = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

describe('Phase 3 Financial BI — Pure Normalization & Profit Guards', () => {
  it('normalizes multi-currency documents using explicit conversion_rate', () => {
    const row = normalizeErpFinancialRow('Sales Invoice', {
      name: 'SINV-USD-1',
      docstatus: 1,
      customer: 'Global Corp',
      posting_date: '2026-12-15',
      due_date: '2027-01-15',
      currency: 'USD',
      conversion_rate: 84,
      net_total: 1000,
      total_taxes_and_charges: 180,
      grand_total: 1180,
      outstanding_amount: 590,
    });
    expect(row.baseNetTotal).toBe(84000);
    expect(row.baseTaxTotal).toBe(15120);
    expect(row.baseGrandTotal).toBe(99120);
    expect(row.baseOutstandingAmount).toBe(49560);
  });

  it('rejects non-INR documents missing a valid conversion_rate', () => {
    expect(() =>
      normalizeErpFinancialRow('Sales Invoice', {
        name: 'SINV-BAD',
        currency: 'USD',
        conversion_rate: 0,
        net_total: 100,
      }),
    ).toThrow();
  });

  it('returns null gross profit & margin when cost data is unavailable (never 0)', () => {
    expect(computeGrossProfit(100000, null)).toEqual({ grossProfit: null, grossMarginPct: null });
    expect(computeGrossProfit(100000, 60000)).toEqual({ grossProfit: 40000, grossMarginPct: 40 });
  });

  it('enforces explicit financial RBAC', () => {
    expect(canAccessFinancialBi(access({ isAdmin: true }))).toBe(true);
    expect(canAccessFinancialBi(access({ perms: { Ticket: { report: 'all' }, 'AMC Contract': { read: 'all' } } }))).toBe(true);
    expect(canAccessFinancialBi(access({ perms: { Ticket: { report: 'all' } } }))).toBe(false);
    expect(canAccessFinancialBi(access({ perms: { Ticket: { report: 'own' }, 'AMC Contract': { read: 'all' } } }))).toBe(false);
  });
});
