# Weekly Recognition Policy

1. **Eligible Pool:** Only employees evaluated under an **`approved`** KPI policy with **`verified`** scores are eligible as candidates (`selectEligibleCandidates`).
2. **Categories:** Best Engineer, Best Service Coordinator, Best Sales Performer, Most Improved Employee, Best Team.
3. **Tie Handling:** Deterministic tie-breaker by improvement delta over prior period, then alphabetical; tied candidates explicitly flagged (`isTiedWithPrevious: true`).
4. **No Automated Publishing:** `autoPublishEnabled` is `false`. Publishing requires explicit Admin approval **and** `consentVerified = true`.
5. **Duplicate Prevention:** Unique index `(user_id, award_type, period_label)`.
6. **Revocation:** Published awards may be revoked at any time with a logged reason and immediately disappear from the TV Display Wall.
