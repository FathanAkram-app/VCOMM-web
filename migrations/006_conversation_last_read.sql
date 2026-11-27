-- Per-member read position: unread counts in a group are counted for each member separately
-- (messages.is_read is shared by everyone in the conversation and stays for read receipts).
-- When the column is added, each existing member starts at the newest message that was already
-- read or written by them, so counts carry over from the old shared flag (exact for direct chats).
-- Idempotent: safe to run on every container start (see migrations/README.md)

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversation_members' AND column_name = 'last_read_message_id'
  ) THEN
    ALTER TABLE conversation_members ADD COLUMN last_read_message_id INTEGER;
    UPDATE conversation_members cm
       SET last_read_message_id = COALESCE((
             SELECT MAX(m.id) FROM messages m
              WHERE m.conversation_id = cm.conversation_id
                AND (m.is_read = TRUE OR m.sender_id = cm.user_id)
           ), 0);
  END IF;
END $$;
