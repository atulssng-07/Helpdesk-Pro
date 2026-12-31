CREATE TABLE "tracking_link_access" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"link_id" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"visitor" varchar(16) DEFAULT '' NOT NULL,
	"result" varchar(12) NOT NULL,
	"device" varchar(40) DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracking_links" (
	"id" serial PRIMARY KEY NOT NULL,
	"call_id" bigint NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"token_enc" text,
	"status" varchar(10) DEFAULT 'Active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"revoked_at" timestamp with time zone,
	"revoked_by" integer,
	"revoke_reason" varchar(200) DEFAULT '' NOT NULL,
	"shared_at" timestamp with time zone,
	"shared_via" varchar(20) DEFAULT '' NOT NULL,
	"access_count" integer DEFAULT 0 NOT NULL,
	"last_access_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "tracking_link_access" ADD CONSTRAINT "tracking_link_access_link_id_tracking_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."tracking_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD CONSTRAINT "tracking_links_call_id_service_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."service_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD CONSTRAINT "tracking_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_links" ADD CONSTRAINT "tracking_links_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tracking_link_access_link_idx" ON "tracking_link_access" USING btree ("link_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_links_hash_uq" ON "tracking_links" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_links_one_active_uq" ON "tracking_links" USING btree ("call_id") WHERE "tracking_links"."status" = 'Active';--> statement-breakpoint
CREATE INDEX "tracking_links_call_idx" ON "tracking_links" USING btree ("call_id");