ALTER TABLE "club_deletion_proposals" ALTER COLUMN "reason" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "club_deletion_requests" ADD COLUMN "lock_token" text;