-- Additive Phase 3 migration: Director Command Centre ERPNext Financial Intelligence
-- Strictly additive; does not alter any existing operational table.

CREATE TABLE IF NOT EXISTS "erp_financial_documents" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "doctype" varchar(40) NOT NULL,
  "docname" varchar(140) NOT NULL,
  "docstatus" integer NOT NULL DEFAULT 1,
  "is_return" boolean NOT NULL DEFAULT false,
  "return_against" varchar(140),
  "status" varchar(60) NOT NULL DEFAULT '',
  "customer_id" bigint REFERENCES "customers"("id") ON DELETE SET NULL,
  "erp_customer" varchar(255) NOT NULL DEFAULT '',
  "project_name" varchar(140) NOT NULL DEFAULT '',
  "department" varchar(140) NOT NULL DEFAULT '',
  "posting_date" date NOT NULL,
  "due_date" date,
  "currency" varchar(10) NOT NULL DEFAULT 'INR',
  "conversion_rate" numeric(14, 6) NOT NULL DEFAULT 1,
  "net_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "tax_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "grand_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "base_net_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "base_tax_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "base_grand_total" numeric(16, 2) NOT NULL DEFAULT 0,
  "base_outstanding_amount" numeric(16, 2) NOT NULL DEFAULT 0,
  "cost_verified" boolean NOT NULL DEFAULT false,
  "service_classification" varchar(24) NOT NULL DEFAULT 'unclassified',
  "source_modified_at" timestamp with time zone,
  "synced_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "erp_fin_docs_unique" UNIQUE ("doctype", "docname"),
  CONSTRAINT "erp_fin_docs_doctype_check" CHECK (
    "doctype" IN ('Quotation', 'Sales Order', 'Sales Invoice', 'Payment Entry', 'Purchase Invoice')
  ),
  CONSTRAINT "erp_fin_docs_docstatus_check" CHECK ("docstatus" IN (0, 1, 2)),
  CONSTRAINT "erp_fin_docs_rate_check" CHECK ("conversion_rate" > 0),
  CONSTRAINT "erp_fin_docs_class_check" CHECK (
    "service_classification" IN ('chargeable', 'amc', 'warranty', 'complimentary', 'unclassified')
  )
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_fin_docs_type_date_idx" ON "erp_financial_documents" ("doctype", "posting_date", "docstatus");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_fin_docs_customer_idx" ON "erp_financial_documents" ("customer_id", "posting_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_fin_docs_project_idx" ON "erp_financial_documents" ("project_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_fin_docs_dept_idx" ON "erp_financial_documents" ("department");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "erp_payment_allocations" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "payment_docname" varchar(140) NOT NULL,
  "reference_doctype" varchar(40) NOT NULL,
  "reference_name" varchar(140) NOT NULL,
  "allocated_amount_base" numeric(16, 2) NOT NULL DEFAULT 0,
  "posting_date" date NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "erp_pay_alloc_unique" UNIQUE ("payment_docname", "reference_doctype", "reference_name")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_pay_alloc_ref_idx" ON "erp_payment_allocations" ("reference_doctype", "reference_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_pay_alloc_date_idx" ON "erp_payment_allocations" ("posting_date");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "director_financial_targets" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "period_month" varchar(7) NOT NULL,
  "department" varchar(140) NOT NULL DEFAULT '',
  "target_net_sales" numeric(16, 2) NOT NULL,
  "currency" varchar(10) NOT NULL DEFAULT 'INR',
  "approved_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "approved_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "director_fin_targets_unique" UNIQUE ("period_month", "department")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "director_financial_audit" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "action" varchar(40) NOT NULL,
  "filters_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "director_fin_audit_created_idx" ON "director_financial_audit" ("created_at");
