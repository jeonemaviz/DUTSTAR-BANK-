CREATE TABLE IF NOT EXISTS public.customer_preferences (
  user_id bigint PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_preferences_object CHECK (jsonb_typeof(preferences) = 'object')
);

ALTER TABLE public.customer_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_preferences FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_preferences TO postgres, service_role;
