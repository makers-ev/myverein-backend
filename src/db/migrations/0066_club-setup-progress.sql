ALTER TABLE "club_settings" ADD COLUMN "setup_dismissed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "setup_acknowledged" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "setup_intro_pending" boolean DEFAULT false NOT NULL;