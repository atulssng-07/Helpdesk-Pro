CREATE TABLE "gps_device_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"device_id" integer NOT NULL,
	"action" varchar(40) NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"by_user" integer,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gps_devices" (
	"id" serial PRIMARY KEY NOT NULL,
	"engineer_id" bigint NOT NULL,
	"device_name" varchar(140) DEFAULT '' NOT NULL,
	"identifier_hash" varchar(64) NOT NULL,
	"identifier_hint" varchar(12) DEFAULT '' NOT NULL,
	"platform" varchar(20) DEFAULT 'Android' NOT NULL,
	"model" varchar(140) DEFAULT '' NOT NULL,
	"mobile" varchar(20) DEFAULT '' NOT NULL,
	"status" varchar(12) DEFAULT 'Pending' NOT NULL,
	"remarks" text DEFAULT '' NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"registered_by" integer,
	"verified_at" timestamp with time zone,
	"last_online_at" timestamp with time zone,
	"last_position_at" timestamp with time zone,
	"last_accuracy_m" integer,
	"last_battery_pct" integer,
	"last_charging" boolean,
	"messages_today" integer DEFAULT 0 NOT NULL,
	"replaced_by_id" integer,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "gps_devices_status_check" CHECK ("gps_devices"."status" in ('Pending', 'Active', 'Disabled', 'Replaced'))
);
--> statement-breakpoint
CREATE TABLE "tracking_sessions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ref" varchar(20) NOT NULL,
	"call_id" bigint NOT NULL,
	"engineer_id" bigint NOT NULL,
	"device_id" integer,
	"status" varchar(12) DEFAULT 'Active' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"arrival_detected_at" timestamp with time zone,
	"reached_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" varchar(200) DEFAULT '' NOT NULL,
	"start_lat" numeric(9, 6),
	"start_lng" numeric(9, 6),
	"dest_lat" numeric(9, 6),
	"dest_lng" numeric(9, 6),
	"last_lat" numeric(9, 6),
	"last_lng" numeric(9, 6),
	"last_at" timestamp with time zone,
	"last_accuracy_m" integer,
	"gps_km" numeric(8, 2) DEFAULT 0 NOT NULL,
	"road_km" numeric(8, 2),
	"road_method" varchar(12),
	"valid_points" integer DEFAULT 0 NOT NULL,
	"rejected_points" integer DEFAULT 0 NOT NULL,
	"started_by" integer,
	CONSTRAINT "tracking_sessions_status_check" CHECK ("tracking_sessions"."status" in ('Active', 'Completed', 'Cancelled', 'Abandoned'))
);
--> statement-breakpoint
ALTER TABLE "engineer_locations" DROP CONSTRAINT "engineer_locations_source_check";--> statement-breakpoint
ALTER TABLE "engineer_locations" ADD COLUMN "device_id" integer;--> statement-breakpoint
ALTER TABLE "engineer_locations" ADD COLUMN "session_id" bigint;--> statement-breakpoint
ALTER TABLE "engineer_locations" ADD COLUMN "quality" varchar(20);--> statement-breakpoint
ALTER TABLE "engineer_locations" ADD COLUMN "battery_pct" integer;--> statement-breakpoint
ALTER TABLE "gps_device_events" ADD CONSTRAINT "gps_device_events_device_id_gps_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."gps_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gps_device_events" ADD CONSTRAINT "gps_device_events_by_user_users_id_fk" FOREIGN KEY ("by_user") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gps_devices" ADD CONSTRAINT "gps_devices_engineer_id_engineers_id_fk" FOREIGN KEY ("engineer_id") REFERENCES "public"."engineers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gps_devices" ADD CONSTRAINT "gps_devices_registered_by_users_id_fk" FOREIGN KEY ("registered_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_sessions" ADD CONSTRAINT "tracking_sessions_call_id_service_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."service_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_sessions" ADD CONSTRAINT "tracking_sessions_engineer_id_engineers_id_fk" FOREIGN KEY ("engineer_id") REFERENCES "public"."engineers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_sessions" ADD CONSTRAINT "tracking_sessions_device_id_gps_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."gps_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_sessions" ADD CONSTRAINT "tracking_sessions_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gps_device_events_device_idx" ON "gps_device_events" USING btree ("device_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "gps_devices_identifier_uq" ON "gps_devices" USING btree ("identifier_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "gps_devices_one_live_uq" ON "gps_devices" USING btree ("engineer_id") WHERE "gps_devices"."status" in ('Pending', 'Active');--> statement-breakpoint
CREATE INDEX "gps_devices_engineer_idx" ON "gps_devices" USING btree ("engineer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_sessions_ref_uq" ON "tracking_sessions" USING btree ("ref");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_sessions_one_active_uq" ON "tracking_sessions" USING btree ("call_id","engineer_id") WHERE "tracking_sessions"."status" = 'Active';--> statement-breakpoint
CREATE INDEX "tracking_sessions_engineer_idx" ON "tracking_sessions" USING btree ("engineer_id","started_at");--> statement-breakpoint
CREATE INDEX "tracking_sessions_call_idx" ON "tracking_sessions" USING btree ("call_id");--> statement-breakpoint
CREATE INDEX "tracking_sessions_active_idx" ON "tracking_sessions" USING btree ("status") WHERE "tracking_sessions"."status" = 'Active';--> statement-breakpoint
CREATE INDEX "engineer_locations_session_idx" ON "engineer_locations" USING btree ("session_id","recorded_at");--> statement-breakpoint
ALTER TABLE "engineer_locations" ADD CONSTRAINT "engineer_locations_source_check" CHECK ("engineer_locations"."source" in ('App', 'Lystloc', 'Traccar'));