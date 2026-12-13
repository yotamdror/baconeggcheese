-- Meter, monthly ceilings and editorial allocation. Run as postgres on an
-- isolated local database after every migration. Everything rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.food_art_jobs, public.food_art_usage, public.food_art_meter,
  public.food_art_monthly;

-- Server-only: the phone roles see nothing, the service role only the RPCs.
do $$
declare
  client text;
  relation text;
begin
  foreach relation in array array['public.food_art_meter', 'public.food_art_rates',
                                  'public.food_art_spend'] loop
    foreach client in array array['anon', 'authenticated', 'service_role'] loop
      assert not has_table_privilege(client, relation, 'select, insert, update, delete');
    end loop;
  end loop;
  foreach client in array array['anon', 'authenticated', 'service_role'] loop
    assert has_function_privilege(client,
      'public.food_usage_record(text,text,integer,text,bigint,bigint,bigint,bigint,bigint,bigint,bigint)',
      'execute') = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_art_request_editorial(text)', 'execute')
      = (client = 'service_role');
    -- Internal: only the security definer RPCs and the Cron owner call these.
    assert not has_function_privilege(client, 'public.food_art_admit(text,text,boolean)', 'execute');
    assert not has_function_privilege(client, 'public.food_art_due()', 'execute');
    assert not has_table_privilege(client, 'public.food_art_monthly', 'select, insert, update, delete');
    -- Unchanged grants on the replaced queue functions.
    assert has_function_privilege(client, 'public.food_art_request(text,text)', 'execute')
      = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_art_claim()', 'execute')
      = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_resolve_reserve(text)', 'execute')
      = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_art_finish(text,uuid,text,boolean)', 'execute')
      = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_art_status(text)', 'execute')
      = (client = 'service_role');
  end loop;
  -- Every food function stays closed to the phone roles.
  assert not exists (
    select from pg_proc p cross join (values ('anon'), ('authenticated')) r(role)
    where p.pronamespace = 'public'::regnamespace and p.proname like 'food\_%'
      and has_function_privilege(r.role, p.oid, 'execute')
  );
  assert (select relrowsecurity from pg_class where oid = 'public.food_art_meter'::regclass);
end;
$$;

-- Meter: one row per day and dimension, usage by modality, unknowns counted.
set local role service_role;
do $$
begin
  assert public.food_usage_record('edit', 'gpt-image-2.5-flare', 1, 'ok',
    240, 1060, 0, 0, 0, 439, 0);
  assert public.food_usage_record('edit', 'gpt-image-2.5-flare', 1, 'ok',
    260, 1060, 0, 0, 0, 561, 0);
  assert public.food_usage_record('edit', 'gpt-image-2.5-flare', 1, 'transient',
    null, null, null, null, null, null, null);
  assert public.food_usage_record('review', 'text-mini', 1, 'rejected',
    0, 0, 610, 0, 48, 0, 16);
  assert public.food_usage_record('classify', 'text-mini', 1, 'incomplete',
    412, 0, 0, 128, 256, 0, 0);
end;
$$;
reset role;

do $$
declare
  row public.food_art_meter;
begin
  select * into strict row from public.food_art_meter
    where operation = 'edit' and outcome = 'ok';
  assert row.day = (clock_timestamp() at time zone 'UTC')::date;
  assert row.attempts = 2 and row.missing_usage = 0;
  assert row.input_text_tokens = 500 and row.input_image_tokens = 2120;
  assert row.output_image_tokens = 1000 and row.rate_version = '2026-12-13';
  select * into strict row from public.food_art_meter where outcome = 'transient';
  assert row.attempts = 1 and row.missing_usage = 1 and row.output_image_tokens = 0;
  assert (select count(*) from public.food_art_meter) = 4;

  -- Aggregate only: no key, requester, name or free text column exists.
  assert not exists (
    select from information_schema.columns
    where table_schema = 'public' and table_name = 'food_art_meter'
      and column_name in ('key', 'requester', 'name', 'alias', 'error', 'body', 'path')
  );
end;
$$;

-- Bad dimensions and partial usage are rejected, never stored.
set local role service_role;
do $$
declare
  bad text[];
begin
  foreach bad slice 1 in array array[
    array['draw', 'm', '1', 'ok', '1'],
    array['edit', 'bad model!', '1', 'ok', '1'],
    array['edit', 'm', '-1', 'ok', '1'],
    array['edit', 'm', '1', 'charged', '1'],
    array['edit', 'm', '1', 'ok', '-5'],
    array['edit', 'm', '1', 'ok', '2000000000']
  ] loop
    begin
      perform public.food_usage_record(bad[1], bad[2], bad[3]::integer, bad[4],
        bad[5]::bigint, 0, 0, 0, 0, 0, 0);
      assert false, 'accepted ' || array_to_string(bad, ',');
    exception when check_violation or raise_exception then
      null;
    end;
  end loop;
  begin
    perform public.food_usage_record('edit', 'm', 1, 'ok', 1, null, 0, 0, 0, 0, 0);
    assert false, 'accepted partial usage';
  exception when raise_exception then
    null;
  end;
end;
$$;
reset role;

-- Spend estimate: priced modalities only; unknowns stay visible.
do $$
declare
  spend record;
begin
  select * into strict spend from public.food_art_spend
    where operation = 'edit' and model = 'gpt-image-2.5-flare';
  assert spend.calls = 3 and spend.calls_without_usage = 1 and spend.unpriced_tokens = 0;
  -- 500 text x $5 + 2120 image x $8 + 1000 output x $30 per million.
  assert spend.estimated_usd = 0.04946, spend.estimated_usd::text;
  select * into strict spend from public.food_art_spend where operation = 'review';
  assert spend.estimated_usd = 0 and spend.unpriced_tokens = 658;
end;
$$;

-- Defaults: daily limits and the editorial allocation are zero, no monthly
-- ceiling. Nothing is admitted, claimed or dispatched.
do $$
declare
  cfg public.food_art_settings;
begin
  select * into strict cfg from public.food_art_settings;
  assert cfg.art_daily_limit = 0 and cfg.resolve_daily_limit = 0;
  assert cfg.art_monthly_limit is null and cfg.resolve_monthly_limit is null;
  assert cfg.editorial_daily_limit = 0 and cfg.editorial_monthly_limit = 0;
  insert into public.food_art_jobs (key) values ('ramen');
  assert not public.food_art_due(), 'disabled scheduler must not dispatch';
  truncate public.food_art_jobs;
end;
$$;
set local role service_role;
do $$
begin
  assert public.food_art_request_editorial('ramen') = '{"status":"limited","path":null}'::jsonb;
  assert public.food_art_request('ramen', 'a') = '{"status":"limited","path":null}'::jsonb;
  assert public.food_art_claim() is null;
  assert not public.food_resolve_reserve('a');
end;
$$;
reset role;
do $$ begin
  assert not exists (select from public.food_art_jobs);
  assert not exists (select from public.food_art_monthly);
end $$;

-- Monthly art ceiling: admission and claims stop at the month total even with
-- daily room; a new UTC month starts fresh and old totals are kept.
update public.food_art_settings set art_daily_limit = 10, art_per_requester = 5,
  art_monthly_limit = 2;
do $$
declare
  job jsonb;
begin
  assert public.food_art_request('ramen', 'a')->>'status' = 'queued';
  assert public.food_art_request('sushi', 'b')->>'status' = 'queued';
  assert public.food_art_request('taco', 'a')->>'status' = 'limited', 'queued reserve the month';
  -- Exact response shape preserved.
  assert (select array_agg(k order by k) from jsonb_object_keys(
    public.food_art_request('ramen', 'a')) k) = array['path', 'status'];
  job := public.food_art_claim();
  assert job->>'key' = 'ramen';
  assert (select array_agg(k order by k) from jsonb_object_keys(job) k)
    @> array['attempt', 'key', 'lease', 'prompt', 'version'];
  assert public.food_art_finish('ramen', (job->>'lease')::uuid, null, false);
  job := public.food_art_claim();
  assert job->>'key' = 'sushi';
  assert public.food_art_finish('sushi', (job->>'lease')::uuid, null, true);
  update public.food_art_jobs set available_at = clock_timestamp() where key = 'sushi';
  assert (select art from public.food_art_monthly) = 2;
  assert (select art from public.food_art_usage where requester = '') = 2;
  assert public.food_art_claim() is null, 'monthly ceiling reached';
  assert not public.food_art_due(), 'Cron respects an exhausted month';
  assert public.food_art_request('taco', 'b')->>'status' = 'limited';

  -- Expired leases are still cleaned up when the month is exhausted.
  update public.food_art_jobs set status = 'processing', lease = gen_random_uuid(),
    lease_until = clock_timestamp() - interval '1 second' where key = 'sushi';
  assert public.food_art_due(), 'stale lease needs cleanup';
  assert public.food_art_claim() is null;
  assert public.food_art_status('sushi')->>'status' = 'queued';
  update public.food_art_jobs set attempt = 1 where key = 'sushi';
  assert not public.food_art_due();

  -- Month rollover. The previous month's total is durable.
  update public.food_art_monthly set month = (month - interval '1 month')::date;
  update public.food_art_usage set day = day - 1;
  assert public.food_art_due();
  job := public.food_art_claim();
  assert job->>'key' = 'sushi' and job->>'attempt' = '2';
  assert not exists (select from public.food_art_usage
                     where day < (clock_timestamp() at time zone 'UTC')::date), 'days cleared';
  assert (select count(*) from public.food_art_monthly) = 2;
  assert (select art from public.food_art_monthly
          where month = date_trunc('month', clock_timestamp() at time zone 'UTC')::date) = 1;
  assert (select art from public.food_art_monthly
          where month < date_trunc('month', clock_timestamp() at time zone 'UTC')::date) = 2;
  assert public.food_art_finish('sushi', (job->>'lease')::uuid, null, true);
  assert public.food_art_status('sushi')->>'status' = 'fallback', 'one retry only';
end;
$$;

-- Monthly resolution ceiling, independent of the daily counters.
update public.food_art_settings set resolve_daily_limit = 10, resolve_per_requester = 10,
  resolve_monthly_limit = 2;
do $$
begin
  assert public.food_resolve_reserve('a');
  assert public.food_resolve_reserve('b');
  assert not public.food_resolve_reserve('c'), 'monthly resolutions reached';
  update public.food_art_monthly set resolves = 0
    where month < date_trunc('month', clock_timestamp() at time zone 'UTC')::date;
  update public.food_art_monthly set month = (month - interval '2 months')::date
    where month = date_trunc('month', clock_timestamp() at time zone 'UTC')::date;
  assert public.food_resolve_reserve('c'), 'new month';
  update public.food_art_settings set resolve_monthly_limit = null;
  assert public.food_resolve_reserve('d'), 'NULL is no monthly ceiling';
end;
$$;

-- Editorial allocation: same admission and queue, its own daily and monthly
-- bounds, always inside the global caps, never a requester identity.
truncate public.food_art_jobs, public.food_art_usage, public.food_art_monthly;
update public.food_art_settings set art_daily_limit = 3, art_monthly_limit = null,
  art_per_requester = 1, editorial_daily_limit = 2, editorial_monthly_limit = 5;
set local role service_role;
do $$
declare
  job jsonb;
begin
  assert public.food_art_request_editorial('bec')->>'status' = 'ineligible';
  assert public.food_art_request_editorial('dumplings')->>'status' = 'ineligible', 'override';
  assert public.food_art_request_editorial('not-in-catalog')->>'status' = 'ineligible';
  assert public.food_art_request_editorial(null)->>'status' = 'ineligible';

  assert public.food_art_request_editorial('ramen') = '{"status":"queued","path":null}'::jsonb;
  assert public.food_art_request_editorial('ramen')->>'status' = 'queued', 'replay reuses';
  assert public.food_art_request_editorial('sushi')->>'status' = 'queued';
  assert public.food_art_request_editorial('taco')->>'status' = 'limited', 'editorial daily';
  assert public.food_art_request('hot-dog', 'a')->>'status' = 'queued', 'phones keep room';
  assert public.food_art_request('falafel', 'b')->>'status' = 'limited', 'global daily';
end;
$$;
reset role;
do $$
begin
  assert (select count(*) from public.food_art_jobs) = 3;
  assert (select editorial from public.food_art_usage where requester = '') = 2;
  assert (select editorial from public.food_art_monthly) = 2;
  assert (select array_agg(requester order by requester) from public.food_art_usage)
    = array['', 'a'], 'no synthesized requester';
end;
$$;
set local role service_role;
do $$
declare
  job jsonb;
begin
  -- Claims are shared: the global cap covers editorial and phone jobs alike.
  for i in 1..3 loop
    job := public.food_art_claim();
    assert job is not null;
    assert public.food_art_finish(job->>'key', (job->>'lease')::uuid,
      format('v%s/%s/%s.png', job->>'version', job->>'key', job->>'lease'), false);
  end loop;
  assert public.food_art_claim() is null, 'global daily cap';
  assert public.food_art_request_editorial('ramen')->>'status' = 'ready', 'skips ready';
end;
$$;
reset role;

-- Next day: editorial monthly bound and the global monthly ceiling both apply.
update public.food_art_usage set day = day - 1;
update public.food_art_settings set editorial_monthly_limit = 3, art_per_requester = 0;
set local role service_role;
do $$
begin
  assert public.food_art_request('falafel', 'b')->>'status' = 'limited', 'phones off';
  assert public.food_art_request_editorial('taco')->>'status' = 'queued', 'separate allocation';
  assert public.food_art_request_editorial('falafel')->>'status' = 'limited', 'editorial month';
end;
$$;
reset role;
update public.food_art_settings set editorial_monthly_limit = 10, art_monthly_limit = 4;
set local role service_role;
do $$
begin
  -- Month so far: 3 claims + 1 queued = 4.
  assert public.food_art_request_editorial('falafel')->>'status' = 'limited', 'global month';
end;
$$;
reset role;

-- Terminal failures and lost acknowledgements are never resurrected.
update public.food_art_settings set art_monthly_limit = null;
set local role service_role;
do $$
declare
  job jsonb;
  path text;
begin
  job := public.food_art_claim();
  assert job->>'key' = 'taco';
  path := format('v%s/taco/%s.png', job->>'version', job->>'lease');
  assert public.food_art_finish('taco', (job->>'lease')::uuid, path, false);
  -- The worker never saw that true. Nothing it can repeat changes the result.
  assert not public.food_art_finish('taco', (job->>'lease')::uuid, path, false);
  assert not public.food_art_finish('taco', (job->>'lease')::uuid, null, true);
  assert public.food_art_status('taco') = jsonb_build_object('status', 'ready', 'path', path);
  assert public.food_art_claim() is null;
end;
$$;
reset role;
update public.food_art_jobs set status = 'fallback', path = null, attempt = 2 where key = 'taco';
set local role service_role;
do $$
begin
  assert public.food_art_request_editorial('taco')->>'status' = 'fallback';
  assert public.food_art_request('taco', 'z')->>'status' = 'fallback';
end;
$$;
reset role;
do $$ begin
  assert (select count(*) from public.food_art_jobs where key = 'taco') = 1;
end $$;
rollback;
