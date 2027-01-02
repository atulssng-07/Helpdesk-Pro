-- Additive Phase 7 migration: Director Executive Alerts & Business Action Centre
-- Strictly additive; reuses existing Escalation Hierarchy V2 tables with zero duplicate scheduler.

CREATE TABLE IF NOT EXISTS "director_action_items" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "occurrence_key" varchar(160) NOT NULL UNIQUE,
  "title" varchar(200) NOT NULL,
  "category" varchar(60) NOT NULL,
  "severity" varchar(16) NOT NULL DEFAULT 'medium',
  "source_system" varchar(60) NOT NULL,
  "source_ref" varchar(120) NOT NULL DEFAULT '',
  "escalation_id" bigint REFERENCES "escalations"("id") ON DELETE SET NULL,
  "department" varchar(140) NOT NULL DEFAULT '',
  "owner_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "recommended_action" text NOT NULL DEFAULT '',
  "due_date" date,
  "status" varchar(24) NOT NULL DEFAULT 'open',
  "verified_financial_impact" numeric(16, 2),
  "impact_kind" varchar(32) NOT NULL DEFAULT 'unavailable',
  "confidence" varchar(12) NOT NULL DEFAULT 'medium',
  "resolution_note" text NOT NULL DEFAULT '',
  "resolved_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "resolved_at" timestamp with time zone,
  "created_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "dir_action_severity_check" CHECK ("severity" IN ('critical', 'high', 'medium', 'low')),
  CONSTRAINT "dir_action_status_check" CHECK ("status" IN ('open', 'acknowledged', 'in_progress', 'blocked', 'resolved', 'cancelled')),
  CONSTRAINT "dir_action_impact_check" CHECK ("impact_kind" IN ('confirmed_loss', 'outstanding_receivable', 'estimated_opportunity', 'unavailable')),
  CONSTRAINT "dir_action_conf_check" CHECK ("confidence" IN ('high', 'medium', 'low'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dir_action_status_idx" ON "director_action_items" ("status", "severity");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dir_action_owner_idx" ON "director_action_items" ("owner_user_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "director_action_audit" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "action_item_id" bigint NOT NULL REFERENCES "director_action_items"("id") ON DELETE CASCADE,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "action" varchar(40) NOT NULL,
  "note" text NOT NULL DEFAULT '',
  "before_json" jsonb,
  "after_json" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dir_action_audit_item_idx" ON "director_action_audit" ("action_item_id", "created_at");
