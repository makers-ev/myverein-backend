CREATE TABLE "club_deletion_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"requested_by" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone,
	"executed_at" timestamp with time zone,
	"reason" text,
	"step" text,
	"last_error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "club_deletion_requests_status_chk" CHECK ("club_deletion_requests"."status" IN ('requested', 'cancelled', 'deleting', 'deleted', 'on_hold')),
	CONSTRAINT "club_deletion_requests_attempts_chk" CHECK ("club_deletion_requests"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "deleted_clubs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug_hash" text NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" uuid NOT NULL,
	"member_count" integer DEFAULT 0 NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"requested_by_hash" text
);
--> statement-breakpoint
CREATE TABLE "slug_reservations" (
	"slug_hash" text PRIMARY KEY NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD CONSTRAINT "club_deletion_requests_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deleted_clubs" ADD CONSTRAINT "deleted_clubs_request_id_club_deletion_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."club_deletion_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "club_deletion_requests_open_club_uq" ON "club_deletion_requests" USING btree ("club_id") WHERE "club_deletion_requests"."status" IN ('requested', 'on_hold', 'deleting');--> statement-breakpoint
CREATE INDEX "club_deletion_requests_status_scheduled_idx" ON "club_deletion_requests" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "club_deletion_requests_club_idx" ON "club_deletion_requests" USING btree ("club_id");--> statement-breakpoint
CREATE UNIQUE INDEX "deleted_clubs_request_uq" ON "deleted_clubs" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "deleted_clubs_slug_hash_idx" ON "deleted_clubs" USING btree ("slug_hash");--> statement-breakpoint
CREATE INDEX "slug_reservations_until_idx" ON "slug_reservations" USING btree ("until");