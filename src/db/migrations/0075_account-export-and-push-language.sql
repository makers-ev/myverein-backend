CREATE TABLE "account_export_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"requested_by" text,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_tokens" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "account_export_requests" ADD CONSTRAINT "account_export_requests_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_export_requests" ADD CONSTRAINT "account_export_requests_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_export_requests_user_idx" ON "account_export_requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "account_export_requests_created_idx" ON "account_export_requests" USING btree ("created_at");