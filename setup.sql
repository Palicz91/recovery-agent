-- setup.sql - Database migration for the recovery agent
-- Run this in your Supabase SQL editor.

-- 1. Recovery attempts table
create table if not exists recovery_attempts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),

  customer_id text not null,
  user_id uuid,
  email text not null default '',
  business_name text,

  engagement_level text,
  recovery_strategy text,
  discount_suggestion text,
  likely_reason text,

  subject_line text,
  email_body text,

  customer_data jsonb default '{}'::jsonb,

  status text default 'scheduled',
  -- Status flow: scheduled → processing → pending_approval → sent/skipped/let_go/send_failed/editing/resubscribed
  scheduled_at timestamptz,
  sent_at timestamptz,
  replied_at timestamptz,
  notes text
);

create index if not exists idx_recovery_customer on recovery_attempts(customer_id);
create index if not exists idx_recovery_status on recovery_attempts(status);
create index if not exists idx_recovery_created on recovery_attempts(created_at desc);
create index if not exists idx_recovery_scheduled on recovery_attempts(status, scheduled_at)
  where status = 'scheduled';

alter table recovery_attempts enable row level security;

-- 2. Atomic claim function (prevents race conditions)
create or replace function claim_scheduled_recoveries(max_rows int default 3)
returns table(id uuid, customer_id text)
language plpgsql
security definer
as $$
begin
  return query
  with claimed as (
    select ra.id, ra.customer_id
    from recovery_attempts ra
    where ra.status = 'scheduled'
      and ra.scheduled_at <= now()
    order by ra.scheduled_at asc
    limit max_rows
    for update skip locked
  )
  update recovery_attempts ra
  set status = 'processing'
  from claimed
  where ra.id = claimed.id
  returning ra.id, ra.customer_id;
end;
$$;

-- 3. Cron job (runs every 10 minutes)
-- IMPORTANT: Replace YOUR_SERVICE_ROLE_KEY and YOUR_PROJECT_REF below.
--
-- select cron.schedule(
--   'process-scheduled-recoveries',
--   '*/10 * * * *',
--   $$
--   select net.http_post(
--     url := 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/recovery-agent',
--     headers := '{"Content-Type": "application/json", "Authorization": "Bearer YOUR_SERVICE_ROLE_KEY"}'::jsonb,
--     body := '{"process_scheduled": true}'::jsonb
--   );
--   $$
-- );
