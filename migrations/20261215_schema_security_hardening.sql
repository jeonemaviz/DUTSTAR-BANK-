-- DUTSTAR API privilege hardening.
-- The application accesses these tables through its trusted PostgreSQL backend,
-- not through anon/authenticated Data API clients. Keep service_role for controlled
-- server-side maintenance and keep RLS enabled on every public application table.

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;

-- Notification insertion is a backend operation. Do not expose a cross-user
-- SECURITY DEFINER RPC to public API roles.
CREATE OR REPLACE FUNCTION public.dutstar_add_notification(
  p_user_id bigint,
  p_category text,
  p_title text,
  p_body text,
  p_data jsonb DEFAULT '{}'::jsonb
) RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  new_id bigint;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.user_notifications(user_id, category, title, body, data)
  VALUES (
    p_user_id,
    COALESCE(NULLIF(p_category, ''), 'account'),
    COALESCE(NULLIF(p_title, ''), 'Account update'),
    COALESCE(p_body, ''),
    COALESCE(p_data, '{}'::jsonb)
  )
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$function$;

REVOKE ALL PRIVILEGES ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  TO postgres, service_role;

-- This event-trigger helper must never be exposed as a callable Data API RPC.
REVOKE ALL PRIVILEGES ON FUNCTION public.rls_auto_enable()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO postgres, service_role;
