-- DUTSTAR schema initialization parity.
-- Additive and rerunnable: preserve all existing customer, wallet, ledger and vault data.

ALTER TABLE public.customer_profiles
  ADD COLUMN IF NOT EXISTS profile_photo_url text,
  ADD COLUMN IF NOT EXISTS profile_avatar_key text;

UPDATE public.customer_profiles
SET profile_avatar_key = 'default'
WHERE profile_avatar_key IS NULL OR btrim(profile_avatar_key) = '';

ALTER TABLE public.customer_profiles
  ALTER COLUMN profile_avatar_key SET DEFAULT 'default',
  ALTER COLUMN profile_avatar_key SET NOT NULL;

ALTER TABLE public.ledger_requests
  ADD COLUMN IF NOT EXISTS ngn_equivalent_kobo bigint,
  ADD COLUMN IF NOT EXISTS fx_rate numeric,
  ADD COLUMN IF NOT EXISTS fx_rate_date date;

ALTER TABLE public.vault_mode_subscriptions
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'NGN';

ALTER TABLE public.user_notifications
  ALTER COLUMN category SET DEFAULT 'account';
