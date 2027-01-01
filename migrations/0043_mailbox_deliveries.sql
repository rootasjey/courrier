-- Keep the original table, its primary keys, FTS rowids, foreign keys and
-- outgoing rows intact. Pre-migration rows store the RFC ID in message_id.
-- For new inbound rows message_id is the unique internal delivery key.
ALTER TABLE messages ADD COLUMN rfc_message_id TEXT;

-- The address is globally unique (mailboxes.address, migration 0016).
-- This also covers retries of messages received before this migration.
CREATE UNIQUE INDEX messages_inbound_recipient_rfc_idx
ON messages(lower(trim(envelope_to)), coalesce(rfc_message_id, message_id))
WHERE is_outgoing = 0;
