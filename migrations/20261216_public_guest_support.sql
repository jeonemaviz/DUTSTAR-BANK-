-- Public guest-accessible DUTSTAR support conversations.
ALTER TABLE public.support_conversations
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS guest_name text,
  ADD COLUMN IF NOT EXISTS guest_email text,
  ADD COLUMN IF NOT EXISTS guest_access_token_hash text;
ALTER TABLE public.support_messages
  ALTER COLUMN sender_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS sender_label text;
CREATE INDEX IF NOT EXISTS support_guest_email_created_idx
  ON public.support_conversations(lower(guest_email), created_at DESC)
  WHERE user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS support_guest_token_hash_uq
  ON public.support_conversations(guest_access_token_hash)
  WHERE guest_access_token_hash IS NOT NULL;
