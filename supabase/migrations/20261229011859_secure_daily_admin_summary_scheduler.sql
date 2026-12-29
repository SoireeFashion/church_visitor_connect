-- Dedicated, narrowly scoped authentication for the nightly summary job.
create table public.daily_summary_scheduler_auth (
  id boolean primary key default true check (id),
  token_sha256 text not null check (token_sha256 ~ '^[a-f0-9]{64}$')
);
alter table public.daily_summary_scheduler_auth enable row level security;
revoke all on table public.daily_summary_scheduler_auth from public, anon, authenticated, service_role;
grant select on table public.daily_summary_scheduler_auth to service_role;

do $$
declare
  token text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  perform vault.create_secret(token, 'daily_admin_summary_scheduler', 'Dedicated nightly summary authentication token');
  insert into public.daily_summary_scheduler_auth(id, token_sha256)
  values(true, encode(sha256(convert_to(token, 'UTF8')), 'hex'));
end $$;

-- Run once at 8 PM Central, adjusting automatically for daylight saving.
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'daily-admin-summary-8pm'),
  schedule := '0 1,2 * * *',
  command := $job$
select net.http_post(
  url := 'https://qfgmgkbnfhkucheyuuai.supabase.co/functions/v1/daily-admin-summary',
  headers := jsonb_build_object('Content-Type', 'application/json', 'x-summary-token',
    (select decrypted_secret from vault.decrypted_secrets where name = 'daily_admin_summary_scheduler')),
  body := '{}'::jsonb, timeout_milliseconds := 60000)
where extract(hour from now() at time zone 'America/Chicago') = 20;
$job$);
