-- Security tidy-up from Supabase's security advisor (17 Dec 2026).
--
-- 1. Trigger functions that run with their owner's rights (SECURITY DEFINER)
--    were executable by anon and authenticated through /rest/v1/rpc. Postgres
--    refuses to call a trigger function directly, so this was never usable,
--    but nobody outside should hold the right. Triggers keep firing: EXECUTE
--    is only checked when a trigger is created, not when it fires.
--    user_can / user_permission_level stay executable by authenticated: the
--    perm_* row-level policies call them.
-- 2. Functions without a fixed search_path could be steered to a same-named
--    table or function in another schema. Pinned to public (pg_catalog is
--    always searched first).

REVOKE EXECUTE ON FUNCTION public.communications_kpi() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.inspections_kpi() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reports_kpi() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.mark_job_cards_changed() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.mark_job_phase_stale() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.mark_job_plan_signal() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.scope_items_refuse_sent_work_order() FROM PUBLIC, anon, authenticated;

ALTER FUNCTION public.generate_job_number(uuid) SET search_path = public;
ALTER FUNCTION public.generate_work_order_ref(uuid, uuid) SET search_path = public;
ALTER FUNCTION public.seed_prompts_for_tenant(uuid) SET search_path = public;
ALTER FUNCTION public.revoke_portal_tokens_on_cancel() SET search_path = public;
ALTER FUNCTION public.auto_generate_work_order_ref() SET search_path = public;
ALTER FUNCTION public.auto_seed_prompts_on_tenant_create() SET search_path = public;
ALTER FUNCTION public.update_user_preferences_updated_at() SET search_path = public;
ALTER FUNCTION public.reports_clear_stale_embedding() SET search_path = public;
ALTER FUNCTION public.clients_kpi_touch() SET search_path = public;
ALTER FUNCTION public.jobs_phase_fields_changed() SET search_path = public;
