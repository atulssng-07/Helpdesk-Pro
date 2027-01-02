import { describe, expect, it } from 'vitest';
import { selectEligibleCandidates } from '../src/dashboard/recognition-bi.service.js';

describe('Phase 6 Weekly Recognition — Candidate Eligibility & Tie Handling', () => {
  it('excludes unapproved policies, provisional/unavailable scores, and handles ties deterministically', () => {
    const out = selectEligibleCandidates([
      { userId: 1, employeeName: 'Draft Eng', department: 'Field', policyStatus: 'draft', scoreStatus: 'verified', normalizedScore: 99, previousScore: 80 },
      { userId: 2, employeeName: 'Prov Eng', department: 'Field', policyStatus: 'approved', scoreStatus: 'provisional', normalizedScore: 98, previousScore: 80 },
      { userId: 3, employeeName: 'Null Eng', department: 'Field', policyStatus: 'approved', scoreStatus: 'verified', normalizedScore: null, previousScore: null },
      { userId: 4, employeeName: 'Asha', department: 'Field', policyStatus: 'approved', scoreStatus: 'verified', normalizedScore: 92, previousScore: 80 },
      { userId: 5, employeeName: 'Vikram', department: 'Field', policyStatus: 'approved', scoreStatus: 'verified', normalizedScore: 92, previousScore: 90 },
    ]);
    expect(out.length).toBe(2);
    expect(out[0]!.employeeName).toBe('Asha'); // tie broken by higher improvement (+12 vs +2)
    expect(out[0]!.improvementDelta).toBe(12);
    expect(out[1]!.employeeName).toBe('Vikram');
    expect(out[1]!.isTiedWithPrevious).toBe(true);
  });
});
