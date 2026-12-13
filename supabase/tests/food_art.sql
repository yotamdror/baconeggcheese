-- Run after the migration as postgres on an isolated local database.
begin;
set local plpgsql.check_asserts = on;
truncate public.food_art_jobs, public.food_art_usage;

do $$
declare
  routine regprocedure;
begin
  for routine in
    select oid from pg_proc where pronamespace = 'public'::regnamespace
      and (proname like 'food_art_%' or proname = 'food_resolve_reserve')
  loop
    assert not has_function_privilege('anon', routine, 'execute');
    assert not has_function_privilege('authenticated', routine, 'execute');
  end loop;
  assert not has_table_privilege('anon','public.food_art_jobs','select');
  assert not has_table_privilege('authenticated','public.food_art_settings','update');
end;
$$;

set local role service_role;
do $$
begin
  assert public.food_art_claim() is null;
  assert public.food_art_request('ramen','a')->>'status' = 'limited';
  assert public.food_art_status('ramen') = '{"status":"fallback","path":null}'::jsonb;
  assert not public.food_resolve_reserve('a');
end;
$$;
reset role;

update public.food_art_settings set art_daily_limit = 3, art_per_requester = 1,
                                    resolve_daily_limit = 2, resolve_per_requester = 1;
do $$
declare
  job jsonb;
  token uuid;
  path text;
begin
  assert not public.food_resolve_reserve('');
  assert public.food_resolve_reserve('a');
  assert not public.food_resolve_reserve('a');
  assert public.food_resolve_reserve('b');
  assert not public.food_resolve_reserve('c');

  assert public.food_art_request('ramen','a')->>'status' = 'queued';
  assert public.food_art_request('ramen','b')->>'status' = 'queued';
  assert public.food_art_request('hot-dog','a')->>'status' = 'limited';
  job := public.food_art_claim();
  token := (job->>'lease')::uuid;
  assert job->>'key' = 'ramen' and job->>'version' = '1' and job->>'attempt' = '1';
  assert length(job->>'prompt') > 0;
  assert public.food_art_request('ramen','b')->>'status' = 'processing';
  assert public.food_art_claim() is null;
  assert not public.food_art_finish('ramen', token, 'not-the-approved-path.png', false);
  update public.food_art_settings set prompt = 'New pen';
  path := 'v1/ramen/' || token || '.png';
  assert public.food_art_finish('ramen', token, path, false);
  assert not public.food_art_finish('ramen', token, null, true);
  assert public.food_art_request('ramen','a') = jsonb_build_object('status','ready','path',path);

  assert public.food_art_request('hot-dog','b')->>'status' = 'queued';
  job := public.food_art_claim();
  assert job->>'version' = '2' and job->>'prompt' = 'New pen';
  token := (job->>'lease')::uuid;
  assert public.food_art_finish('hot-dog', token, null, true);
  assert public.food_art_claim() is null, 'must wait for retry';
  assert public.food_art_request('tacos','c')->>'status' = 'limited', 'one attempt left, one queued';
  update public.food_art_jobs set available_at = now() where key = 'hot-dog';
  job := public.food_art_claim();
  assert job->>'attempt' = '2';
  assert not public.food_art_finish('hot-dog', token, null, false);
  assert public.food_art_finish('hot-dog', (job->>'lease')::uuid, null, true);
  assert public.food_art_request('hot-dog','c')->>'status' = 'fallback';
  assert public.food_art_request('tacos','c')->>'status' = 'limited', 'retries use quota';
  assert public.food_art_claim() is null;
end;
$$;

-- Simulate a new UTC day. Expired leases are recoverable exactly once.
update public.food_art_usage set day = day - 1;
do $$
declare
  job jsonb;
begin
  assert public.food_resolve_reserve('a');
  assert public.food_art_request('tacos','a')->>'status' = 'queued';
  job := public.food_art_claim();
  assert job->>'attempt' = '1';
  update public.food_art_jobs set lease_until = now() - interval '1 second' where key = 'tacos';
  assert not public.food_art_finish('tacos', (job->>'lease')::uuid, null, true);
  job := public.food_art_claim();
  assert job->>'attempt' = '2';
  update public.food_art_jobs set lease_until = now() - interval '1 second' where key = 'tacos';
  assert public.food_art_claim() is null;
  assert public.food_art_status('tacos')->>'status' = 'fallback';

  assert public.food_art_request('sushi','c')->>'status' = 'queued';
  update public.food_art_settings set art_daily_limit = 0;
  assert public.food_art_claim() is null;
  assert public.food_art_request('ramen','a')->>'status' = 'ready';
  update public.food_art_settings set art_daily_limit = 3;
  job := public.food_art_claim();
  assert public.food_art_finish('sushi', (job->>'lease')::uuid, null, false);
  assert public.food_art_status('sushi')->>'status' = 'fallback';
end;
$$;
rollback;
