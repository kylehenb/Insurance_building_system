-- The business phone: calls and texts on the office's mobile number, through
-- Twilio (tech spec §30, lib/phone). Texts and calls are communications
-- (type 'sms' / 'phone') so they sit on the job's Comms feed with everything
-- else; these columns tie them to Twilio. The phone web app (/phone) sends
-- notifications to the devices people turned them on for.

-- The office's number(s) and how incoming calls are handled
CREATE TABLE IF NOT EXISTS public.phone_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  -- The Twilio number, E.164 (+614…)
  number TEXT NOT NULL UNIQUE CHECK (number ~ '^\+[1-9][0-9]{6,14}$'),
  label TEXT,
  -- Whose phones ring for an incoming call (users.phone): all at once, first to answer gets it
  ring_user_ids UUID[] NOT NULL DEFAULT '{}',
  -- Seconds to ring before voicemail — keep it shorter than the phones' own voicemail
  ring_seconds INT NOT NULL DEFAULT 15 CHECK (ring_seconds BETWEEN 5 AND 60),
  -- "Press 1 to answer": a call your own voicemail picks up is never connected
  screen_calls BOOLEAN NOT NULL DEFAULT false,
  -- What your phone shows for an incoming call: the caller's number, or the business number
  show_caller TEXT NOT NULL DEFAULT 'caller' CHECK (show_caller IN ('caller', 'business')),
  voicemail_greeting TEXT,
  -- Unread texts after this many minutes are emailed (0 = never)
  unread_email_minutes INT NOT NULL DEFAULT 20 CHECK (unread_email_minutes >= 0),
  unread_email_to TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS phone_lines_tenant ON public.phone_lines (tenant_id);
ALTER TABLE public.phone_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.phone_lines FROM anon, authenticated;

-- A device that asked for notifications (Web Push), per person
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ok_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON public.push_subscriptions (tenant_id, user_id);
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_subscriptions FROM anon, authenticated;

-- Texts and calls on communications
ALTER TABLE public.communications
  ADD COLUMN IF NOT EXISTS provider_sid TEXT,          -- Twilio message / call SID
  ADD COLUMN IF NOT EXISTS delivery_status TEXT,       -- texts: queued, sent, delivered, failed…; calls: ringing, completed, no-answer, voicemail…
  ADD COLUMN IF NOT EXISTS call_seconds INT,
  ADD COLUMN IF NOT EXISTS recording_sid TEXT,         -- voicemail recording (played through /api/phone/recording/[id])
  ADD COLUMN IF NOT EXISTS unread_emailed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS communications_provider_sid ON public.communications (tenant_id, provider_sid) WHERE provider_sid IS NOT NULL;
-- The phone app's conversation list: texts and calls by number
CREATE INDEX IF NOT EXISTS communications_phone_by_number ON public.communications (tenant_id, contact_detail, created_at DESC) WHERE type IN ('sms', 'phone');

-- New permissions (lib/permissions/catalogue.ts): send.texts, phone.calls
CREATE OR REPLACE FUNCTION public.user_permission_level(p_action text)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  v_tenant uuid;
  v_role   text;
  v_level  text;
BEGIN
  IF v_uid IS NULL THEN RETURN 'blocked'; END IF;
  SELECT u.tenant_id, u.role INTO v_tenant, v_role FROM public.users u WHERE u.id = v_uid;
  IF v_tenant IS NULL THEN RETURN 'blocked'; END IF;
  IF v_role = 'admin' THEN RETURN 'allowed'; END IF;
  IF v_role IS NULL OR v_role NOT IN ('office', 'inspector') THEN v_role := 'inspector'; END IF;

  SELECT o.level INTO v_level FROM public.user_permission_overrides o
   WHERE o.tenant_id = v_tenant AND o.user_id = v_uid AND o.action = p_action;
  IF v_level IS NULL THEN
    SELECT d.level INTO v_level FROM public.permission_defaults d
     WHERE d.tenant_id = v_tenant AND d.role = v_role AND d.action = p_action;
  END IF;
  IF v_level IS NULL THEN
    SELECT b.level INTO v_level FROM (VALUES
      ('office', 'jobs.notes', 'allowed'),
      ('office', 'jobs.edit', 'allowed'),
      ('office', 'jobs.change_stage', 'allowed'),
      ('office', 'orders.lodge', 'allowed'),
      ('office', 'orders.manage', 'allowed'),
      ('office', 'records.delete', 'blocked'),
      ('office', 'mail.view', 'allowed'),
      ('office', 'mail.organise', 'allowed'),
      ('office', 'mail.send', 'allowed'),
      ('office', 'actions.review', 'allowed'),
      ('office', 'send.work_orders', 'allowed'),
      ('office', 'send.documents', 'approval'),
      ('office', 'send.signing', 'approval'),
      ('office', 'send.replies', 'allowed'),
      ('office', 'financials.view', 'allowed'),
      ('office', 'invoices.manage', 'approval'),
      ('office', 'excess.decide', 'allowed'),
      ('office', 'settings.edit', 'blocked'),
      ('office', 'users.manage', 'blocked'),
      ('office', 'health.view', 'blocked'),
      ('office', 'manual.view', 'blocked'),
      ('office', 'bills.approve', 'blocked'),
      ('office', 'bills.bank_details', 'blocked'),
      ('office', 'send.texts', 'allowed'),
      ('office', 'phone.calls', 'allowed'),
      ('inspector', 'jobs.notes', 'allowed'),
      ('inspector', 'jobs.edit', 'allowed'),
      ('inspector', 'jobs.change_stage', 'blocked'),
      ('inspector', 'orders.lodge', 'blocked'),
      ('inspector', 'orders.manage', 'blocked'),
      ('inspector', 'records.delete', 'blocked'),
      ('inspector', 'mail.view', 'blocked'),
      ('inspector', 'mail.organise', 'blocked'),
      ('inspector', 'mail.send', 'blocked'),
      ('inspector', 'actions.review', 'blocked'),
      ('inspector', 'send.work_orders', 'blocked'),
      ('inspector', 'send.documents', 'blocked'),
      ('inspector', 'send.signing', 'blocked'),
      ('inspector', 'send.replies', 'approval'),
      ('inspector', 'financials.view', 'blocked'),
      ('inspector', 'invoices.manage', 'blocked'),
      ('inspector', 'excess.decide', 'blocked'),
      ('inspector', 'settings.edit', 'blocked'),
      ('inspector', 'users.manage', 'blocked'),
      ('inspector', 'health.view', 'blocked'),
      ('inspector', 'manual.view', 'blocked'),
      ('inspector', 'bills.approve', 'blocked'),
      ('inspector', 'bills.bank_details', 'blocked'),
      ('inspector', 'send.texts', 'approval'),
      ('inspector', 'phone.calls', 'blocked')
    ) AS b(role, action, level)
     WHERE b.role = v_role AND b.action = p_action;
  END IF;
  RETURN coalesce(v_level, 'blocked');
END
$$;

REVOKE ALL ON FUNCTION public.user_permission_level(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_permission_level(text) TO authenticated, service_role;
