-- Additive Phase 5 migration: Employee Performance Framework & Role-Based Scorecards
-- Strictly additive; preserves all existing Phase 1-4 tables and records.

CREATE TABLE IF NOT EXISTS "employee_kpi_templates" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "template_key" varchar(60) NOT NULL,
  "role_label" varchar(100) NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "status" varchar(20) NOT NULL DEFAULT 'draft',
  "weights_json" jsonb NOT NULL,
  "min_sample_size" integer NOT NULL DEFAULT 5,
  "approved_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "approved_at" timestamp with time zone,
  "created_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "emp_kpi_tpl_unique" UNIQUE ("template_key", "version"),
  CONSTRAINT "emp_kpi_tpl_status_check" CHECK ("status" IN ('draft', 'approved', 'archived')),
  CONSTRAINT "emp_kpi_tpl_sample_check" CHECK ("min_sample_size" >= 1)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "employee_scorecard_reviews" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "template_id" bigint NOT NULL REFERENCES "employee_kpi_templates"("id") ON DELETE RESTRICT,
  "period_from" date NOT NULL,
  "period_to" date NOT NULL,
  "score_status" varchar(20) NOT NULL DEFAULT 'provisional',
  "normalized_score" numeric(6, 2),
  "raw_metrics_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "explanation_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "data_coverage_pct" numeric(5, 2) NOT NULL DEFAULT 0,
  "confidence" varchar(12) NOT NULL DEFAULT 'low',
  "eligibility_note" text NOT NULL DEFAULT '',
  "review_status" varchar(24) NOT NULL DEFAULT 'draft',
  "is_private_coaching" boolean NOT NULL DEFAULT true,
  "reviewer_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "review_notes" text NOT NULL DEFAULT '',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "emp_scorecard_unique" UNIQUE ("user_id", "template_id", "period_from", "period_to"),
  CONSTRAINT "emp_scorecard_status_check" CHECK ("score_status" IN ('verified', 'provisional', 'unavailable')),
  CONSTRAINT "emp_scorecard_conf_check" CHECK ("confidence" IN ('high', 'medium', 'low')),
  CONSTRAINT "emp_scorecard_review_check" CHECK ("review_status" IN ('draft', 'employee_commented', 'appealed', 'manager_reviewed', 'approved'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "emp_scorecard_user_idx" ON "employee_scorecard_reviews" ("user_id", "period_from");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "employee_recognitions" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "award_type" varchar(60) NOT NULL,
  "period_label" varchar(40) NOT NULL,
  "reason" text NOT NULL DEFAULT '',
  "consent_verified" boolean NOT NULL DEFAULT false,
  "approved_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "published_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "employee_score_audit" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "entity_type" varchar(30) NOT NULL,
  "entity_id" bigint NOT NULL,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "action" varchar(40) NOT NULL,
  "reason" text NOT NULL DEFAULT '',
  "before_json" jsonb,
  "after_json" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "emp_score_audit_entity_idx" ON "employee_score_audit" ("entity_type", "entity_id");
