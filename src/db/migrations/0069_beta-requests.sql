CREATE TABLE "beta_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"referral" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	"credentials_sent_at" timestamp with time zone,
	"mail_error" text,
	"decline_mail_sent" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "beta_requests" ADD CONSTRAINT "beta_requests_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "beta_requests_open_email_uq" ON "beta_requests" USING btree ("email") WHERE "beta_requests"."status" IN ('pending', 'accepting');--> statement-breakpoint
CREATE INDEX "beta_requests_status_created_idx" ON "beta_requests" USING btree ("status","created_at");