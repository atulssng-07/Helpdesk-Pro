CREATE TABLE "email_account_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" integer,
	"action" varchar(40) NOT NULL,
	"field" varchar(60) DEFAULT '' NOT NULL,
	"previous" text DEFAULT '' NOT NULL,
	"next" text DEFAULT '' NOT NULL,
	"by_user" integer,
	"ip" varchar(64) DEFAULT '' NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_accounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(140) NOT NULL,
	"email" varchar(200) NOT NULL,
	"company" varchar(140) DEFAULT '' NOT NULL,
	"provider" varchar(30) NOT NULL,
	"purpose" varchar(40) DEFAULT 'Notifications' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"display_name" varchar(140) DEFAULT '' NOT NULL,
	"reply_to" varchar(200) DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_default_outgoing" boolean DEFAULT false NOT NULL,
	"is_default_incoming" boolean DEFAULT false NOT NULL,
	"auth_method" varchar(40) NOT NULL,
	"tenant_id" varchar(100) DEFAULT '' NOT NULL,
	"client_id" varchar(100) DEFAULT '' NOT NULL,
	"client_secret_enc" text,
	"username" varchar(200) DEFAULT '' NOT NULL,
	"password_enc" text,
	"outgoing_enabled" boolean DEFAULT true NOT NULL,
	"smtp_host" varchar(200) DEFAULT '' NOT NULL,
	"smtp_port" integer DEFAULT 587 NOT NULL,
	"smtp_security" varchar(10) DEFAULT 'STARTTLS' NOT NULL,
	"smtp_auth_required" boolean DEFAULT true NOT NULL,
	"always_bcc" varchar(200) DEFAULT '' NOT NULL,
	"incoming_enabled" boolean DEFAULT false NOT NULL,
	"imap_host" varchar(200) DEFAULT '' NOT NULL,
	"imap_port" integer DEFAULT 993 NOT NULL,
	"imap_security" varchar(10) DEFAULT 'SSL' NOT NULL,
	"imap_folder" varchar(200) DEFAULT 'INBOX' NOT NULL,
	"validate_cert" boolean DEFAULT true NOT NULL,
	"signature_enabled" boolean DEFAULT false NOT NULL,
	"signature_html" text DEFAULT '' NOT NULL,
	"footer_enabled" boolean DEFAULT false NOT NULL,
	"footer_html" text DEFAULT '' NOT NULL,
	"timeout_seconds" integer DEFAULT 20 NOT NULL,
	"max_attachment_mb" integer DEFAULT 20 NOT NULL,
	"health_monitoring" boolean DEFAULT true NOT NULL,
	"error_recipient" varchar(200) DEFAULT '' NOT NULL,
	"connection_status" varchar(20) DEFAULT 'Not tested' NOT NULL,
	"health_status" varchar(30) DEFAULT 'Not checked' NOT NULL,
	"health_checked_at" timestamp with time zone,
	"last_test_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"last_incoming_check_at" timestamp with time zone,
	"last_error" text DEFAULT '' NOT NULL,
	"last_error_at" timestamp with time zone,
	"token_expires_at" timestamp with time zone,
	"granted_scopes" varchar(500) DEFAULT '' NOT NULL,
	"last_auth_at" timestamp with time zone,
	"created_by" integer,
	"updated_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" integer,
	"account_label" varchar(200) DEFAULT '' NOT NULL,
	"sender" varchar(300) DEFAULT '' NOT NULL,
	"recipients" text DEFAULT '' NOT NULL,
	"subject" varchar(500) DEFAULT '' NOT NULL,
	"source" varchar(60) DEFAULT 'System' NOT NULL,
	"status" varchar(15) DEFAULT 'Queued' NOT NULL,
	"delivery" varchar(60) DEFAULT '' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text DEFAULT '' NOT NULL,
	"message_id" varchar(300) DEFAULT '' NOT NULL,
	"retryable" boolean DEFAULT false NOT NULL,
	"body" jsonb,
	"error_code" varchar(20) DEFAULT '' NOT NULL,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_test_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" varchar(40) NOT NULL,
	"account_id" integer,
	"test" varchar(60) NOT NULL,
	"result" varchar(20) NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"ms" integer DEFAULT 0 NOT NULL,
	"code" varchar(60) DEFAULT '' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"solution" text DEFAULT '' NOT NULL,
	"field" varchar(60) DEFAULT '' NOT NULL,
	"run_by" integer
);
--> statement-breakpoint
ALTER TABLE "email_account_audit" ADD CONSTRAINT "email_account_audit_account_id_email_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."email_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_account_audit" ADD CONSTRAINT "email_account_audit_by_user_users_id_fk" FOREIGN KEY ("by_user") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_accounts" ADD CONSTRAINT "email_accounts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_accounts" ADD CONSTRAINT "email_accounts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_log" ADD CONSTRAINT "email_log_account_id_email_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."email_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_log" ADD CONSTRAINT "email_log_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_test_runs" ADD CONSTRAINT "email_test_runs_account_id_email_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."email_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_test_runs" ADD CONSTRAINT "email_test_runs_run_by_users_id_fk" FOREIGN KEY ("run_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_account_audit_acc_idx" ON "email_account_audit" USING btree ("account_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_accounts_name_uq" ON "email_accounts" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "email_accounts_default_out_uq" ON "email_accounts" USING btree ("is_default_outgoing") WHERE "email_accounts"."is_default_outgoing";--> statement-breakpoint
CREATE UNIQUE INDEX "email_accounts_default_in_uq" ON "email_accounts" USING btree ("is_default_incoming") WHERE "email_accounts"."is_default_incoming";--> statement-breakpoint
CREATE INDEX "email_log_created_idx" ON "email_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "email_log_status_idx" ON "email_log" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "email_log_account_idx" ON "email_log" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "email_test_runs_acc_idx" ON "email_test_runs" USING btree ("account_id","started_at");
