-- Additive Phase 2 migration: Director Command Centre Runo Business Intelligence
-- Strictly additive; does not alter runo_call_logs or any existing table.

CREATE TABLE IF NOT EXISTS "director_call_attributions" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "call_id" bigint NOT NULL UNIQUE REFERENCES "runo_call_logs"("id") ON DELETE CASCADE,
  "disposition" varchar(40) NOT NULL DEFAULT 'unclassified',
  "opportunity_key" varchar(80),
  "is_qualified_enquiry" boolean NOT NULL DEFAULT false,
  "service_entitlement" varchar(24) NOT NULL DEFAULT 'unclassified',
  "billing_status" varchar(24) NOT NULL DEFAULT 'unknown',
  "linked_ticket_id" bigint REFERENCES "tickets"("id") ON DELETE SET NULL,
  "customer_id" bigint REFERENCES "customers"("id") ON DELETE SET NULL,
  "contact_id" bigint REFERENCES "contacts"("id") ON DELETE SET NULL,
  "callback_status" varchar(24) NOT NULL DEFAULT 'not_required',
  "callback_due_at" timestamp with time zone,
  "callback_completed_at" timestamp with time zone,
  "callback_call_id" bigint REFERENCES "runo_call_logs"("id") ON DELETE SET NULL,
  "owner_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "notes" text NOT NULL DEFAULT '',
  "reviewed_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "reviewed_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "director_call_attr_disposition_check" CHECK (
    "disposition" IN (
      'new_sales_enquiry', 'existing_customer_support', 'service_complaint',
      'amc_enquiry', 'warranty_enquiry', 'quotation_followup',
      'payment_followup', 'general_followup', 'no_answer',
      'wrong_number', 'other', 'unclassified'
    )
  ),
  CONSTRAINT "director_call_attr_entitlement_check" CHECK (
    "service_entitlement" IN ('chargeable', 'amc', 'warranty', 'complimentary', 'unclassified')
  ),
  CONSTRAINT "director_call_attr_billing_check" CHECK (
    "billing_status" IN ('not_invoiced', 'invoiced', 'outstanding', 'partially_paid', 'paid', 'unknown')
  ),
  CONSTRAINT "director_call_attr_callback_check" CHECK (
    "callback_status" IN ('not_required', 'pending', 'attempted', 'completed', 'overdue')
  )
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_call_attr_disp_idx" ON "director_call_attributions" ("disposition", "callback_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_call_attr_opp_idx" ON "director_call_attributions" ("opportunity_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_call_attr_owner_idx" ON "director_call_attributions" ("owner_user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_call_attr_ticket_idx" ON "director_call_attributions" ("linked_ticket_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "director_call_attribution_audit" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "attribution_id" bigint NOT NULL REFERENCES "director_call_attributions"("id") ON DELETE CASCADE,
  "call_id" bigint NOT NULL REFERENCES "runo_call_logs"("id") ON DELETE CASCADE,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "action" varchar(40) NOT NULL,
  "reason" text NOT NULL DEFAULT '',
  "before_json" jsonb,
  "after_json" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_call_attr_audit_call_idx" ON "director_call_attribution_audit" ("call_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runo_calls_src_user_dir_idx" ON "runo_call_logs" ("source_date", "runo_user_id", "direction");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runo_calls_phone_started_idx" ON "runo_call_logs" ("normalized_phone", "started_at");
