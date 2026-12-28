CREATE TABLE "erp_dn_asset_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" varchar(40) NOT NULL,
	"mode" varchar(20) NOT NULL,
	"delivery_note" varchar(140) DEFAULT '' NOT NULL,
	"dn_item" varchar(140) DEFAULT '' NOT NULL,
	"item_code" varchar(140) DEFAULT '' NOT NULL,
	"serial_no" varchar(140) DEFAULT '' NOT NULL,
	"erp_customer" varchar(255) DEFAULT '' NOT NULL,
	"customer_id" bigint,
	"asset_id" bigint,
	"action" varchar(20) NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"by_user" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "source" varchar(30) DEFAULT 'Manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "asset_name" varchar(200) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "floor_id" bigint;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "remarks" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "item_name" varchar(200) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "item_group" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "description" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "batch_no" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "delivered_qty" numeric(14, 3);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "uom" varchar(40) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "erp_delivery_note" varchar(140);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "erp_dn_item" varchar(140);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "delivery_date" date;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "erp_project" varchar(140) DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "erp_synced_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "erp_dn_asset_log" ADD CONSTRAINT "erp_dn_asset_log_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "erp_dn_asset_log" ADD CONSTRAINT "erp_dn_asset_log_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "erp_dn_asset_log_run_idx" ON "erp_dn_asset_log" USING btree ("run_id");
--> statement-breakpoint
CREATE INDEX "erp_dn_asset_log_dn_idx" ON "erp_dn_asset_log" USING btree ("delivery_note");
--> statement-breakpoint
CREATE INDEX "erp_dn_asset_log_created_idx" ON "erp_dn_asset_log" USING btree ("created_at");
--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_floor_id_site_floors_id_fk" FOREIGN KEY ("floor_id") REFERENCES "public"."site_floors"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "assets_dn_idx" ON "assets" USING btree ("erp_delivery_note");
--> statement-breakpoint
CREATE UNIQUE INDEX "assets_dn_row_serial" ON "assets" USING btree ("erp_dn_item",lower("serial_no")) WHERE "assets"."erp_dn_item" is not null;
