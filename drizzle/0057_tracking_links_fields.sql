ALTER TABLE "tracking_link_access" ALTER COLUMN "link_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_link_access" ALTER COLUMN "result" SET DATA TYPE varchar(14);--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD COLUMN "call_id" bigint;--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD COLUMN "customer_id" bigint;--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD COLUMN "failure_reason" varchar(200) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD COLUMN "source" varchar(20) DEFAULT 'Customer page' NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD COLUMN "user_agent" varchar(200) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "session_id" bigint;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "customer_id" bigint;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "engineer_id" bigint;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "share_status" varchar(20) DEFAULT 'Not prepared' NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "prepared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "shared_by" integer;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD COLUMN "share_mobile" varchar(20) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD CONSTRAINT "tracking_links_shared_by_users_id_fk" FOREIGN KEY ("shared_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;