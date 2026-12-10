-- Work orders belong to the job, not to a quote (lib/work-orders/placement.ts).
--
-- A quote line is on a work order only when it has been placed on it
-- (scope_items.assigned_work_order_id). Until now most lines were on a work
-- order implicitly — "the work order on the line's quote whose trade matches"
-- — so a second approved quote's lines for a trade that already had a work
-- order were on none, and one work order could never hold lines from two
-- quotes. The app now reads only the explicit placement.
--
-- 1. Backfill: write down where every line already is, by the old implicit
--    rule (same quote, trade equal to the work order's trade label), so
--    nothing moves on jobs in progress. Where two work orders on a quote
--    matched the same line, the earliest-created one keeps it. Declined
--    lines are left off. Safe to run again.
-- 2. A sent work order is locked: the database refuses to place a line on
--    one ("Send & Lock" moves gary_state off not_started).

UPDATE scope_items si
SET assigned_work_order_id = m.work_order_id
FROM (
  SELECT DISTINCT ON (s.id) s.id AS scope_item_id, w.id AS work_order_id
  FROM scope_items s
  JOIN work_orders w
    ON w.quote_id = s.quote_id
   AND w.tenant_id = s.tenant_id
  LEFT JOIN trades t ON t.id = w.trade_id
  WHERE s.assigned_work_order_id IS NULL
    AND s.trade IS NOT NULL AND btrim(s.trade) <> ''
    AND s.approval_status IS DISTINCT FROM 'declined'
    AND s.trade = COALESCE(w.trade_name, t.primary_trade, CASE WHEN w.work_type = 'make_safe' THEN 'Make Safe' END)
  ORDER BY s.id, w.created_at ASC, w.id ASC
) m
WHERE si.id = m.scope_item_id
  AND si.assigned_work_order_id IS NULL;

CREATE OR REPLACE FUNCTION public.scope_items_refuse_sent_work_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.assigned_work_order_id IS NOT NULL
     AND NEW.assigned_work_order_id IS DISTINCT FROM OLD.assigned_work_order_id
     AND EXISTS (
       SELECT 1 FROM public.work_orders w
       WHERE w.id = NEW.assigned_work_order_id
         AND COALESCE(NULLIF(btrim(w.gary_state), ''), 'not_started') <> 'not_started'
     ) THEN
    RAISE EXCEPTION 'That work order has been sent, so it is locked. Put the extra work on a new work order.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_scope_items_refuse_sent_work_order ON scope_items;
CREATE TRIGGER trg_scope_items_refuse_sent_work_order
  BEFORE UPDATE OF assigned_work_order_id ON scope_items
  FOR EACH ROW EXECUTE FUNCTION public.scope_items_refuse_sent_work_order();
