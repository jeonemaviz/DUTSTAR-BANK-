-- Administrator browser push subscriptions for DUTSTAR PWA alerts.
CREATE TABLE IF NOT EXISTS public.admin_push_subscriptions (
  id bigserial PRIMARY KEY,
  admin_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS admin_push_subscriptions_user_idx
  ON public.admin_push_subscriptions(admin_user_id);
