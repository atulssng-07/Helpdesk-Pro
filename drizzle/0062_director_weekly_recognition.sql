-- Additive Phase 6 migration: Weekly Recognition, Revocation & Confidential Improvement Plans
-- Reuses existing employee_recognitions, employee_scorecard_reviews, and employee_score_audit.

ALTER TABLE "employee_recognitions"
  ADD COLUMN IF NOT EXISTS "category" varchar(60) NOT NULL DEFAULT 'best_engineer',
  ADD COLUMN IF NOT EXISTS "status" varchar(24) NOT NULL DEFAULT 'candidate',
  ADD COLUMN IF NOT EXISTS "highlights_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "revoked_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "revoke_reason" text NOT NULL DEFAULT '';--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "employee_recognitions" ADD CONSTRAINT "emp_recog_status_check"
    CHECK ("status" IN ('candidate', 'approved', 'published', 'revoked'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "emp_recog_unique_award"
  ON "employee_recognitions" ("user_id", "award_type", "period_label");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "employee_improvement_plans" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "review_id" bigint REFERENCES "employee_scorecard_reviews"("id") ON DELETE SET NULL,
  "manager_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "summary" text NOT NULL,
  "contributing_factors" text NOT NULL DEFAULT '',
  "coaching_tasks_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "review_due_date" date,
  "status" varchar(24) NOT NULL DEFAULT 'open',
  "employee_feedback" text NOT NULL DEFAULT '',
  "is_confidential" boolean NOT NULL DEFAULT true,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "emp_imp_status_check" CHECK ("status" IN ('open', 'in_progress', 'improved', 'closed', 'appealed'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "emp_imp_user_idx" ON "employee_improvement_plans" ("user_id", "status");
