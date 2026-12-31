CREATE TABLE "tracking_team_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"team_id" integer NOT NULL,
	"engineer_id" bigint NOT NULL,
	"start_at" timestamp with time zone DEFAULT now() NOT NULL,
	"end_at" timestamp with time zone,
	"added_by" integer,
	"ended_by" integer
);
--> statement-breakpoint
CREATE TABLE "tracking_teams" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"manager_user_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tracking_team_members" ADD CONSTRAINT "tracking_team_members_team_id_tracking_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."tracking_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_team_members" ADD CONSTRAINT "tracking_team_members_engineer_id_engineers_id_fk" FOREIGN KEY ("engineer_id") REFERENCES "public"."engineers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_team_members" ADD CONSTRAINT "tracking_team_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_team_members" ADD CONSTRAINT "tracking_team_members_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_teams" ADD CONSTRAINT "tracking_teams_manager_user_id_users_id_fk" FOREIGN KEY ("manager_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_teams" ADD CONSTRAINT "tracking_teams_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_team_members_one_current_uq" ON "tracking_team_members" USING btree ("engineer_id") WHERE "tracking_team_members"."end_at" is null;--> statement-breakpoint
CREATE INDEX "tracking_team_members_team_idx" ON "tracking_team_members" USING btree ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_teams_name_uq" ON "tracking_teams" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "tracking_teams_manager_idx" ON "tracking_teams" USING btree ("manager_user_id");