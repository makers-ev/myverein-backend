CREATE TABLE "club_archive_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" text NOT NULL,
	"requested_by" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"storage_key" text,
	"size_bytes" integer,
	"file_count" integer,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "club_archive_exports_status_chk" CHECK ("club_archive_exports"."status" IN ('queued', 'running', 'ready', 'failed', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "club_archive_exports" ADD CONSTRAINT "club_archive_exports_club_id_organization_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_archive_exports" ADD CONSTRAINT "club_archive_exports_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "club_archive_exports_club_idx" ON "club_archive_exports" USING btree ("club_id","created_at");--> statement-breakpoint
CREATE INDEX "club_archive_exports_status_expires_idx" ON "club_archive_exports" USING btree ("status","expires_at");