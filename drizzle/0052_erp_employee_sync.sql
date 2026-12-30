CREATE TABLE "erp_assign_reviews" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ticket_id" bigint NOT NULL,
	"mv_name" varchar(140) NOT NULL,
	"sales_person" varchar(140) DEFAULT '' NOT NULL,
	"erp_employee_id" varchar(140) DEFAULT '' NOT NULL,
	"engineer_id" bigint,
	"proposed_user_id" integer,
	"current_user_id" integer,
	"state" varchar(15) DEFAULT 'review' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"erp_modified" varchar(40) DEFAULT '' NOT NULL,
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erp_employee_sync_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" varchar(40) NOT NULL,
	"mode" varchar(20) NOT NULL,
	"employee_id" varchar(140) DEFAULT '' NOT NULL,
	"employee_name" varchar(200) DEFAULT '' NOT NULL,
	"engineer_id" bigint,
	"operation" varchar(30) NOT NULL,
	"direction" varchar(20) DEFAULT 'erp_to_hdp' NOT NULL,
	"status" varchar(15) NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"by_user" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "engineers_mobile_unique";
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "source" varchar(20) DEFAULT 'Manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "department" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "company" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "official_email" varchar(200) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "employment_status" varchar(30) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "date_of_joining" date;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "branch" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "reports_to" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "reports_to_name" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "erp_user_id" varchar(200) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "image_url" varchar(500) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "erp_synced_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "erp_sync_status" varchar(30) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "deactivated_by_sync" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "engineers" ADD COLUMN "details_pending" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "erp_assign_reviews" ADD CONSTRAINT "erp_assign_reviews_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_assign_reviews" ADD CONSTRAINT "erp_assign_reviews_engineer_id_engineers_id_fk" FOREIGN KEY ("engineer_id") REFERENCES "public"."engineers"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_assign_reviews" ADD CONSTRAINT "erp_assign_reviews_proposed_user_id_users_id_fk" FOREIGN KEY ("proposed_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_assign_reviews" ADD CONSTRAINT "erp_assign_reviews_current_user_id_users_id_fk" FOREIGN KEY ("current_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_assign_reviews" ADD CONSTRAINT "erp_assign_reviews_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_employee_sync_log" ADD CONSTRAINT "erp_employee_sync_log_engineer_id_engineers_id_fk" FOREIGN KEY ("engineer_id") REFERENCES "public"."engineers"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_employee_sync_log" ADD CONSTRAINT "erp_employee_sync_log_by_user_users_id_fk" FOREIGN KEY ("by_user") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "erp_assign_reviews_open" ON "erp_assign_reviews" USING btree ("ticket_id") WHERE "erp_assign_reviews"."state" in ('proposed', 'review');
--> statement-breakpoint
CREATE INDEX "erp_assign_reviews_state_idx" ON "erp_assign_reviews" USING btree ("state","created_at");
--> statement-breakpoint
CREATE INDEX "erp_emp_log_created_idx" ON "erp_employee_sync_log" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX "erp_emp_log_emp_idx" ON "erp_employee_sync_log" USING btree ("employee_id");
--> statement-breakpoint
CREATE INDEX "erp_emp_log_status_idx" ON "erp_employee_sync_log" USING btree ("status");
--> statement-breakpoint
CREATE UNIQUE INDEX "engineers_mobile_unique" ON "engineers" USING btree ("mobile") WHERE "engineers"."deleted_at" is null and "engineers"."mobile" <> '';
