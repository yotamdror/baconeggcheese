-- Opt in after deploying the worker and seeding Storage. Run as the privileged
-- cron owner in Supabase. Vault must contain food_project_url (an HTTPS origin
-- without a trailing slash) and food_worker_secret (the worker's shared secret).
-- Re-running as the same owner updates the named job. To stop dispatch:
-- select cron.unschedule('bec-food-art');
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule('bec-food-art', '* * * * *', $command$
  do $tick$
  declare
    project_url text;
    worker_secret text;
  begin
    -- A claim also reconciles expired leases, including the final failed
    -- attempt. Allow that cleanup even after today's generation cap is reached.
    if not exists (
      select from public.food_art_jobs
      where status = 'processing' and lease_until <= now()
    ) and not (
      exists (
        select from public.food_art_jobs
        where status = 'queued' and available_at <= now()
      ) and exists (
        select from public.food_art_settings s
        left join public.food_art_usage u
          on u.day = (now() at time zone 'UTC')::date and u.requester = ''
        where s.id = 1 and s.art_daily_limit > coalesce(u.art, 0)
      )
    ) then
      return;
    end if;

    -- Resolve secrets at execution so rotations require no cron changes.
    select decrypted_secret into strict project_url
      from vault.decrypted_secrets where name = 'food_project_url';
    select decrypted_secret into strict worker_secret
      from vault.decrypted_secrets where name = 'food_worker_secret';
    if project_url is null or project_url !~ '^https://[a-zA-Z0-9.-]+$'
      or worker_secret is null or length(worker_secret) < 32 then
      raise exception 'Invalid food worker Vault configuration';
    end if;
    perform net.http_post(
      url := project_url || '/functions/v1/food-art-worker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-food-worker-secret', worker_secret
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 145000
    );
  end;
  $tick$;
$command$);
