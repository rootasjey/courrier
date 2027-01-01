-- updated_at is for display, not for concurrency: two saves can share a millisecond.
-- Older or restored drafts use their own unique id until the first edit.
ALTER TABLE drafts ADD COLUMN revision TEXT;
ALTER TABLE outgoing_drafts ADD COLUMN revision TEXT;
