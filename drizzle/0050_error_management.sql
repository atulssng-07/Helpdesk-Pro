CREATE TABLE "error_log_deletions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" varchar(20) NOT NULL,
	"title" varchar(300) NOT NULL,
	"status" varchar(15) NOT NULL,
	"by_user" integer,
	"reason" text DEFAULT '' NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "error_log_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"log_id" bigint NOT NULL,
	"user_id" integer,
	"action" varchar(30) NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "error_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" varchar(20) NOT NULL,
	"fingerprint" varchar(64) NOT NULL,
	"title" varchar(300) NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"category" varchar(20) NOT NULL,
	"module" varchar(60) DEFAULT 'System' NOT NULL,
	"page" varchar(300) DEFAULT '' NOT NULL,
	"field_name" varchar(120) DEFAULT '' NOT NULL,
	"record_id" varchar(60) DEFAULT '' NOT NULL,
	"user_id" integer,
	"role" varchar(200) DEFAULT '' NOT NULL,
	"severity" varchar(10) NOT NULL,
	"source" varchar(20) NOT NULL,
	"operation" varchar(200) DEFAULT '' NOT NULL,
	"http_status" integer,
	"assigned_to" integer,
	"status" varchar(15) DEFAULT 'New' NOT NULL,
	"resolution_notes" text DEFAULT '' NOT NULL,
	"resolved_by" integer,
	"resolved_at" timestamp with time zone,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"trace_id" varchar(40) NOT NULL,
	"technical" text DEFAULT '' NOT NULL,
	"retry" text,
	"notified_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "error_logs_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "error_occurrences" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"log_id" bigint NOT NULL,
	"user_id" integer,
	"role" varchar(200) DEFAULT '' NOT NULL,
	"page" varchar(300) DEFAULT '' NOT NULL,
	"record_id" varchar(60) DEFAULT '' NOT NULL,
	"trace_id" varchar(40) NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "error_log_deletions" ADD CONSTRAINT "error_log_deletions_by_user_users_id_fk" FOREIGN KEY ("by_user") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_log_events" ADD CONSTRAINT "error_log_events_log_id_error_logs_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."error_logs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_log_events" ADD CONSTRAINT "error_log_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_logs" ADD CONSTRAINT "error_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_logs" ADD CONSTRAINT "error_logs_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_logs" ADD CONSTRAINT "error_logs_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_occurrences" ADD CONSTRAINT "error_occurrences_log_id_error_logs_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."error_logs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_occurrences" ADD CONSTRAINT "error_occurrences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "error_events_log_idx" ON "error_log_events" USING btree ("log_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "error_logs_open_fp" ON "error_logs" USING btree ("fingerprint") WHERE "error_logs"."status" in ('New', 'Acknowledged', 'Investigating');--> statement-breakpoint
CREATE INDEX "error_logs_last_idx" ON "error_logs" USING btree ("last_at");--> statement-breakpoint
CREATE INDEX "error_logs_status_idx" ON "error_logs" USING btree ("status","severity");--> statement-breakpoint
CREATE INDEX "error_logs_module_idx" ON "error_logs" USING btree ("module");--> statement-breakpoint
CREATE INDEX "error_logs_category_idx" ON "error_logs" USING btree ("category");--> statement-breakpoint
CREATE INDEX "error_logs_assigned_idx" ON "error_logs" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "error_logs_trace_idx" ON "error_logs" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "error_occ_log_idx" ON "error_occurrences" USING btree ("log_id","at");--> statement-breakpoint
CREATE INDEX "error_occ_user_idx" ON "error_occurrences" USING btree ("user_id","at");--> statement-breakpoint
CREATE INDEX "error_occ_trace_idx" ON "error_occurrences" USING btree ("trace_id");