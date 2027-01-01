-- Keep the original table, its primary keys, FTS rowids, foreign keys and
-- outgoing IDs intact. Pre-migration rows store the RFC ID in message_id.
-- For new inbound rows message_id is the unique internal delivery key.
ALTER TABLE messages ADD COLUMN rfc_message_id TEXT;

-- The address is globally unique (mailboxes.address, migration 0016).
-- This also covers retries of messages received before this migration.
CREATE UNIQUE INDEX messages_inbound_recipient_rfc_idx
ON messages(lower(trim(envelope_to)), coalesce(rfc_message_id, message_id))
WHERE is_outgoing = 0;

-- The sending identity is not always the mailbox that received the message.
-- Before this migration the RFC ID was globally unique, so old replies with
-- a known parent can be anchored without guessing between deliveries.
ALTER TABLE messages ADD COLUMN reply_source_id TEXT REFERENCES messages(id) ON DELETE SET NULL;
CREATE INDEX messages_reply_source_idx ON messages(reply_source_id) WHERE reply_source_id IS NOT NULL;

UPDATE messages SET reply_source_id = (
  SELECT source.id FROM messages AS source
  WHERE source.message_id = messages.in_reply_to
    AND source.mailbox_domain = messages.mailbox_domain AND source.id <> messages.id
)
WHERE is_outgoing = 1 AND in_reply_to IS NOT NULL;
