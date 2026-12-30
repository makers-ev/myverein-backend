CREATE TABLE "club_deletion_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_user_id" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "club_deletion_events_action_chk" CHECK ("club_deletion_events"."action" IN ('expedite', 'hold', 'unhold', 'confirm', 'cancel'))
);
--> statement-breakpoint
CREATE TABLE "club_deletion_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" text NOT NULL,
	"proposed_by" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"request_id" uuid,
	CONSTRAINT "club_deletion_proposals_status_chk" CHECK ("club_deletion_proposals"."status" IN ('pending', 'confirmed', 'rejected', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "club_registrations" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD COLUMN "origin" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD COLUMN "snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "club_registrations" ADD COLUMN "anonymized_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "club_deletion_events" ADD CONSTRAINT "club_deletion_events_request_id_club_deletion_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."club_deletion_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_deletion_events" ADD CONSTRAINT "club_deletion_events_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_deletion_proposals" ADD CONSTRAINT "club_deletion_proposals_proposed_by_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_deletion_proposals" ADD CONSTRAINT "club_deletion_proposals_decided_by_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_deletion_proposals" ADD CONSTRAINT "club_deletion_proposals_request_id_club_deletion_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."club_deletion_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "club_deletion_events_request_idx" ON "club_deletion_events" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "club_deletion_proposals_pending_club_uq" ON "club_deletion_proposals" USING btree ("club_id") WHERE "club_deletion_proposals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "club_deletion_proposals_status_idx" ON "club_deletion_proposals" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD CONSTRAINT "club_deletion_requests_origin_chk" CHECK ("club_deletion_requests"."origin" IN ('owner', 'platform'));