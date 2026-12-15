-- Preview schema parity: in-app notifications and Private Vault modes.
CREATE TABLE IF NOT EXISTS public.user_notifications (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'account',
  title text NOT NULL,
  body text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_notifications_user_created_idx
  ON public.user_notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_notifications_user_unread_idx
  ON public.user_notifications(user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS public.user_notification_preferences (
  user_id bigint PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  preferences jsonb NOT NULL DEFAULT '{"transactions":true,"wallets":true,"security":true,"account":true,"announcements":true}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vault_mode_subscriptions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mode smallint NOT NULL CHECK (mode BETWEEN 1 AND 4),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  paystack_reference text UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','active','expired','failed','revoked')),
  starts_at timestamptz,
  expires_at timestamptz,
  granted_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
  grant_reason text,
  paystack_transaction_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR starts_at IS NULL OR expires_at > starts_at)
);
CREATE INDEX IF NOT EXISTS vault_mode_subscriptions_user_status_idx
  ON public.vault_mode_subscriptions(user_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS vault_mode_subscriptions_pending_idx
  ON public.vault_mode_subscriptions(created_at) WHERE status = 'pending';

CREATE OR REPLACE FUNCTION public.dutstar_add_notification(
  p_user_id bigint, p_category text, p_title text, p_body text, p_data jsonb DEFAULT '{}'::jsonb
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE new_id bigint;
BEGIN
  INSERT INTO public.user_notifications(user_id, category, title, body, data)
  VALUES (p_user_id, COALESCE(NULLIF(p_category,''),'account'),
          COALESCE(NULLIF(p_title,''),'Account update'),
          COALESCE(p_body,''), COALESCE(p_data,'{}'::jsonb))
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$$;

ALTER TABLE public.user_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_mode_subscriptions ENABLE ROW LEVEL SECURITY;
