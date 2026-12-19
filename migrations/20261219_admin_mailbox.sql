-- Private administrator mailbox for support@dutstar.online.
CREATE TABLE IF NOT EXISTS public.admin_mailbox_messages (
  id bigserial PRIMARY KEY,
  provider_message_id text UNIQUE,
  rfc_message_id text,
  thread_key text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  folder text NOT NULL DEFAULT 'inbox' CHECK (folder IN ('inbox','sent','drafts','archive','trash')),
  from_email text NOT NULL,
  from_name text,
  to_emails jsonb NOT NULL DEFAULT '[]'::jsonb,
  cc_emails jsonb NOT NULL DEFAULT '[]'::jsonb,
  subject text NOT NULL DEFAULT '(no subject)',
  text_body text NOT NULL DEFAULT '',
  html_body text,
  preview text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','queued','sent','failed','draft')),
  is_read boolean NOT NULL DEFAULT false,
  in_reply_to text,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  sent_at timestamptz,
  received_at timestamptz,
  created_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_mailbox_folder_date_idx
  ON public.admin_mailbox_messages(folder, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_mailbox_thread_idx
  ON public.admin_mailbox_messages(thread_key, created_at ASC);
CREATE INDEX IF NOT EXISTS admin_mailbox_unread_idx
  ON public.admin_mailbox_messages(is_read, created_at DESC) WHERE folder='inbox';
