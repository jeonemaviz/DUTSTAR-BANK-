-- DUTSTAR API privilege hardening.
-- The application accesses its public tables through a trusted PostgreSQL backend.
-- Keep service_role available for controlled server-side maintenance.

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;

-- Notification creation and the RLS event-trigger helper are backend-only.
-- Preserve their existing return types and bodies; remove public RPC execution.
REVOKE ALL PRIVILEGES ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb)
  TO postgres, service_role;

REVOKE ALL PRIVILEGES ON FUNCTION public.rls_auto_enable()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO postgres, service_role;
