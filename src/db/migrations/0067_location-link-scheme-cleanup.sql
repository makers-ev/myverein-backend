-- Link addresses used to be validated with z.string().url() only, which accepts script-capable schemes. Delete the rows that can run script
-- (never legitimate), and restrict every other unusual scheme (not http/https/mailto/tel) to the board so it is not shown to members.
DELETE FROM "location_links" WHERE regexp_replace("url", '[[:space:][:cntrl:]]', '', 'g') ~* '^(javascript|data|vbscript):';--> statement-breakpoint
UPDATE "location_links" SET "visibility" = 'vorstand' WHERE regexp_replace("url", '[[:space:][:cntrl:]]', '', 'g') !~* '^(https?://|mailto:|tel:)';
--> statement-breakpoint
-- A mailto: link that can add recipients (cc/bcc/to, also percent-encoded in the address part) is limited to the board as well.
UPDATE "location_links" SET "visibility" = 'vorstand' WHERE regexp_replace("url", '[[:space:][:cntrl:]]', '', 'g') ~* '^mailto:.*(\?|&|%3f|%26)(cc|bcc|to)(=|%3d)';
