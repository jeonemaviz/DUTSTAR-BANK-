-- Shared customer and administrator Web Push subscriptions.
CREATE TABLE IF NOT EXISTS public.user_push_subscriptions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS user_push_subscriptions_user_idx ON public.user_push_subscriptions(user_id);

-- Notify the application after an in-app notification is committed.
CREATE OR REPLACE FUNCTION public.dutstar_add_notification(
  p_user_id bigint, p_category text, p_title text, p_body text, p_data jsonb DEFAULT '{}'::jsonb
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE new_id bigint;
BEGIN
  INSERT INTO public.user_notifications(user_id, category, title, body, data)
  VALUES (p_user_id, COALESCE(NULLIF(p_category,''),'account'),
          COALESCE(NULLIF(p_title,''),'Account update'),
          COALESCE(p_body,''), COALESCE(p_data,'{}'::jsonb))
  RETURNING id INTO new_id;
  PERFORM pg_notify('dutstar_user_notification',
    json_build_object('userId',p_user_id,'category',COALESCE(NULLIF(p_category,''),'account'),
      'title',COALESCE(NULLIF(p_title,''),'Account update'),
      'body',left(COALESCE(p_body,''),240))::text);
  RETURN new_id;
END;
$$;


-- Fan out every newly-created in-app notification, including notifications written outside the helper RPC.
CREATE OR REPLACE FUNCTION public.dutstar_notify_user_notification()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $
BEGIN
  PERFORM pg_notify('dutstar_user_notification',
    json_build_object('userId',NEW.user_id,
      'category',COALESCE(NULLIF(NEW.category,''),'account'),
      'title',COALESCE(NULLIF(NEW.title,''),'Account update'),
      'body',left(COALESCE(NEW.body,''),240))::text);
  RETURN NEW;
END;
$;
DROP TRIGGER IF EXISTS dutstar_user_notification_push ON public.user_notifications;
CREATE TRIGGER dutstar_user_notification_push
AFTER INSERT ON public.user_notifications
FOR EACH ROW EXECUTE FUNCTION public.dutstar_notify_user_notification();

-- Keep browser/API roles from reading or writing device endpoints and keys.
ALTER TABLE public.user_push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.user_push_subscriptions FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.user_push_subscriptions TO postgres, service_role;

-- The notification RPC is only for trusted server-side callers.
REVOKE ALL PRIVILEGES ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  TO postgres, service_role;
