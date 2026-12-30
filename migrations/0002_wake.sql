-- The doorbell of a one-role app: an email with no mail text, sent when new mail waits for it (src/wake.ts).
ALTER TABLE connections ADD COLUMN wake_email TEXT NOT NULL DEFAULT '';
ALTER TABLE connections ADD COLUMN wake_day TEXT NOT NULL DEFAULT '';        -- for the daily limit
ALTER TABLE connections ADD COLUMN wake_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE connections ADD COLUMN wake_error TEXT NOT NULL DEFAULT '';      -- why the last one did not go out
