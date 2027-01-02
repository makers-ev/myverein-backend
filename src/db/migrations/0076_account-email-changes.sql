CREATE TABLE "account_email_changes" (
	"user_id" text PRIMARY KEY NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_email_changes" ADD CONSTRAINT "account_email_changes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Recorded in the transaction of the change itself, whoever makes it (Better Auth, scripts, SQL): the waiting period of the account export relies on it.
CREATE FUNCTION account_email_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "account_email_changes" ("user_id", "changed_at") VALUES (NEW."id", now())
  ON CONFLICT ("user_id") DO UPDATE SET "changed_at" = excluded."changed_at";
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER account_email_changed AFTER UPDATE OF "email" ON "user" FOR EACH ROW WHEN (lower(OLD."email") IS DISTINCT FROM lower(NEW."email")) EXECUTE FUNCTION account_email_changed();
--> statement-breakpoint
-- Changes before this migration are known from the security notice to the previous address.
INSERT INTO "account_email_changes" ("user_id", "changed_at")
SELECT "user_id", max("created_at") FROM "message_deliveries" WHERE "event_key" = 'account.email_changed' AND "user_id" IS NOT NULL GROUP BY "user_id";
