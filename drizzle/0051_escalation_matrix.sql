ALTER TABLE "tickets" ADD COLUMN "assigned_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "tickets_assigned_at_idx" ON "tickets" USING btree ("assigned_at");
--> statement-breakpoint
CREATE TABLE "escalation_rules" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"is_active" boolean DEFAULT false NOT NULL,
	"source_type" varchar(20) DEFAULT 'ticket' NOT NULL,
	"trigger_type" varchar(40) NOT NULL,
	"target_level" varchar(2) DEFAULT 'L2' NOT NULL,
	"direct_to_management" boolean DEFAULT false NOT NULL,
	"priority" varchar(2),
	"customer_id" bigint,
	"customer_group" varchar(140),
	"coverage" varchar(20),
	"category_id" bigint,
	"sla_policy_id" bigint,
	"threshold_minutes" integer DEFAULT 0 NOT NULL,
	"use_business_hours" boolean DEFAULT true NOT NULL,
	"include_saturday" boolean DEFAULT false NOT NULL,
	"reminder_interval_minutes" integer DEFAULT 60 NOT NULL,
	"max_reminders" integer DEFAULT 0 NOT NULL,
	"recipient_mode" varchar(20) DEFAULT 'user' NOT NULL,
	"recipient_user_id" integer,
	"recipient_role_id" integer,
	"channels" jsonb DEFAULT '["in_app"]'::jsonb NOT NULL,
	"resolve_condition" jsonb DEFAULT '{"autoResolveOnTicketClose":false}'::jsonb NOT NULL,
	"include_existing_open" boolean DEFAULT false NOT NULL,
	"effective_from" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"activated_by" integer,
	"created_by" integer,
	"updated_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "escalation_rules_source_check" CHECK ("source_type" in ('ticket', 'service_call')),
	CONSTRAINT "escalation_rules_trigger_check" CHECK ("trigger_type" in ('ticket_unassigned', 'ticket_unacknowledged', 'first_response_sla_breached', 'resolution_sla_breached', 'scheduled_visit_missed', 'work_order_overdue', 'complaint_reopened', 'repeated_complaint', 'critical_complaint', 'manual')),
	CONSTRAINT "escalation_rules_level_check" CHECK ("target_level" in ('L1', 'L2')),
	CONSTRAINT "escalation_rules_priority_check" CHECK ("priority" is null or "priority" in ('P1', 'P2', 'P3', 'P4')),
	CONSTRAINT "escalation_rules_coverage_check" CHECK ("coverage" is null or "coverage" in ('Warranty', 'AMC', 'Chargeable')),
	CONSTRAINT "escalation_rules_recipient_mode_check" CHECK ("recipient_mode" in ('user', 'role', 'sla_policy_l1', 'sla_policy_l2', 'coordinator')),
	CONSTRAINT "escalation_rules_threshold_check" CHECK ("threshold_minutes" >= 0),
	CONSTRAINT "escalation_rules_reminder_interval_check" CHECK ("reminder_interval_minutes" >= 0),
	CONSTRAINT "escalation_rules_max_reminders_check" CHECK ("max_reminders" >= 0 and "max_reminders" <= 50),
	CONSTRAINT "escalation_rules_direct_level_check" CHECK (not "direct_to_management" or "target_level" = 'L2')
);
--> statement-breakpoint
CREATE TABLE "escalation_rule_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"rule_id" bigint NOT NULL,
	"action" varchar(30) NOT NULL,
	"actor_id" integer,
	"old_values" jsonb,
	"new_values" jsonb,
	"remarks" varchar(500) DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "escalations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"escalation_no" varchar(24) NOT NULL,
	"rule_id" bigint,
	"source_type" varchar(20) NOT NULL,
	"ticket_id" bigint,
	"service_call_id" bigint,
	"customer_id" bigint NOT NULL,
	"assigned_user_id" integer,
	"coordinator_user_id" integer,
	"trigger_type" varchar(40) NOT NULL,
	"level" varchar(2) NOT NULL,
	"direct_management" boolean DEFAULT false NOT NULL,
	"status" varchar(20) DEFAULT 'OPEN' NOT NULL,
	"reason" text NOT NULL,
	"occurrence_key" varchar(240) NOT NULL,
	"sla_deadline_at" timestamp with time zone,
	"breached_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reminder_count" integer DEFAULT 0 NOT NULL,
	"last_reminded_at" timestamp with time zone,
	"next_reminder_at" timestamp with time zone,
	"acknowledged_by" integer,
	"acknowledged_at" timestamp with time zone,
	"acknowledgement_note" text DEFAULT '' NOT NULL,
	"resolved_by" integer,
	"resolved_at" timestamp with time zone,
	"resolution_note" text DEFAULT '' NOT NULL,
	"cancelled_by" integer,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text DEFAULT '' NOT NULL,
	"context_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "escalations_escalation_no_unique" UNIQUE("escalation_no"),
	CONSTRAINT "escalations_source_check" CHECK ("source_type" in ('ticket', 'service_call')),
	CONSTRAINT "escalations_exactly_one_source_check" CHECK (("source_type" = 'ticket' and "ticket_id" is not null and "service_call_id" is null) or ("source_type" = 'service_call' and "service_call_id" is not null and "ticket_id" is null)),
	CONSTRAINT "escalations_trigger_check" CHECK ("trigger_type" in ('ticket_unassigned', 'ticket_unacknowledged', 'first_response_sla_breached', 'resolution_sla_breached', 'scheduled_visit_missed', 'work_order_overdue', 'complaint_reopened', 'repeated_complaint', 'critical_complaint', 'manual')),
	CONSTRAINT "escalations_level_check" CHECK ("level" in ('L0', 'L1', 'L2')),
	CONSTRAINT "escalations_status_check" CHECK ("status" in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED')),
	CONSTRAINT "escalations_reminder_count_check" CHECK ("reminder_count" >= 0),
	CONSTRAINT "escalations_ack_consistency_check" CHECK ("status" <> 'ACKNOWLEDGED' or "acknowledged_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "escalation_actions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"escalation_id" bigint NOT NULL,
	"action_type" varchar(40) NOT NULL,
	"from_status" varchar(20),
	"to_status" varchar(20),
	"actor_id" integer,
	"note" text DEFAULT '' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "escalation_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"escalation_id" bigint NOT NULL,
	"recipient_user_id" integer NOT NULL,
	"channel" varchar(20) NOT NULL,
	"dedupe_key" varchar(260) NOT NULL,
	"status" varchar(12) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"last_error" text DEFAULT '' NOT NULL,
	"sent_at" timestamp with time zone,
	"payload_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "escalation_deliveries_channel_check" CHECK ("channel" in ('in_app', 'email')),
	CONSTRAINT "escalation_deliveries_status_check" CHECK ("status" in ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
	CONSTRAINT "escalation_deliveries_attempts_check" CHECK ("attempts" >= 0 and "max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "escalation_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"trigger_source" varchar(30) DEFAULT 'scheduler' NOT NULL,
	"status" varchar(20) DEFAULT 'RUNNING' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"evaluated_count" integer DEFAULT 0 NOT NULL,
	"opened_count" integer DEFAULT 0 NOT NULL,
	"reminded_count" integer DEFAULT 0 NOT NULL,
	"resolved_count" integer DEFAULT 0 NOT NULL,
	"error_summary" text DEFAULT '' NOT NULL,
	CONSTRAINT "escalation_runs_status_check" CHECK ("status" in ('RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED_LOCKED')),
	CONSTRAINT "escalation_runs_counts_check" CHECK ("evaluated_count" >= 0 and "opened_count" >= 0 and "reminded_count" >= 0 and "resolved_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_category_id_ticket_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."ticket_categories"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_sla_policy_id_sla_policies_id_fk" FOREIGN KEY ("sla_policy_id") REFERENCES "public"."sla_policies"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_recipient_role_id_roles_id_fk" FOREIGN KEY ("recipient_role_id") REFERENCES "public"."roles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_activated_by_users_id_fk" FOREIGN KEY ("activated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rule_audit" ADD CONSTRAINT "escalation_rule_audit_rule_id_escalation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."escalation_rules"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_rule_audit" ADD CONSTRAINT "escalation_rule_audit_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_rule_id_escalation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."escalation_rules"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_service_call_id_service_calls_id_fk" FOREIGN KEY ("service_call_id") REFERENCES "public"."service_calls"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_assigned_user_id_users_id_fk" FOREIGN KEY ("assigned_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_coordinator_user_id_users_id_fk" FOREIGN KEY ("coordinator_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_acknowledged_by_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_actions" ADD CONSTRAINT "escalation_actions_escalation_id_escalations_id_fk" FOREIGN KEY ("escalation_id") REFERENCES "public"."escalations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_actions" ADD CONSTRAINT "escalation_actions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_deliveries" ADD CONSTRAINT "escalation_deliveries_escalation_id_escalations_id_fk" FOREIGN KEY ("escalation_id") REFERENCES "public"."escalations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "escalation_deliveries" ADD CONSTRAINT "escalation_deliveries_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "escalation_rules_name_unique" ON "escalation_rules" USING btree (lower("name")) WHERE "escalation_rules"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX "escalation_rules_active_trigger_idx" ON "escalation_rules" USING btree ("is_active","source_type","trigger_type");
--> statement-breakpoint
CREATE INDEX "escalation_rules_customer_idx" ON "escalation_rules" USING btree ("customer_id");
--> statement-breakpoint
CREATE INDEX "escalation_rules_sla_idx" ON "escalation_rules" USING btree ("sla_policy_id");
--> statement-breakpoint
CREATE INDEX "escalation_rule_audit_rule_idx" ON "escalation_rule_audit" USING btree ("rule_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "escalations_occurrence_key_unique" ON "escalations" USING btree ("occurrence_key");
--> statement-breakpoint
CREATE INDEX "escalations_status_level_idx" ON "escalations" USING btree ("status","level","breached_at");
--> statement-breakpoint
CREATE INDEX "escalations_ticket_idx" ON "escalations" USING btree ("ticket_id");
--> statement-breakpoint
CREATE INDEX "escalations_service_call_idx" ON "escalations" USING btree ("service_call_id");
--> statement-breakpoint
CREATE INDEX "escalations_customer_idx" ON "escalations" USING btree ("customer_id");
--> statement-breakpoint
CREATE INDEX "escalations_assigned_idx" ON "escalations" USING btree ("assigned_user_id");
--> statement-breakpoint
CREATE INDEX "escalations_reminder_idx" ON "escalations" USING btree ("status","next_reminder_at");
--> statement-breakpoint
CREATE INDEX "escalation_actions_escalation_idx" ON "escalation_actions" USING btree ("escalation_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "escalation_deliveries_dedupe_unique" ON "escalation_deliveries" USING btree ("dedupe_key");
--> statement-breakpoint
CREATE INDEX "escalation_deliveries_queue_idx" ON "escalation_deliveries" USING btree ("status","next_retry_at");
--> statement-breakpoint
CREATE INDEX "escalation_deliveries_escalation_idx" ON "escalation_deliveries" USING btree ("escalation_id");
--> statement-breakpoint
CREATE INDEX "escalation_runs_started_idx" ON "escalation_runs" USING btree ("started_at");
