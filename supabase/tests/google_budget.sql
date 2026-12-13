-- Run after the migrations as postgres on an isolated local database
-- (supabase/tests/run-local.sh). Everything rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.google_usage_daily, public.google_budget_usage;

-- Privileges: the phone's roles cannot read or write counts or call the RPC.
do $$
declare
  role text;
  priv text;
begin
  foreach role in array array['anon', 'authenticated', 'service_role'] loop
    foreach priv in array array['select', 'insert', 'update', 'delete'] loop
      assert not has_table_privilege(role, 'public.google_usage_daily', priv),
        format('%s can %s google_usage_daily', role, priv);
    end loop;
  end loop;
  assert not has_function_privilege('anon', 'public.google_meter_record(jsonb)', 'execute');
  assert not has_function_privilege('authenticated', 'public.google_meter_record(jsonb)', 'execute');
  assert has_function_privilege('service_role', 'public.google_meter_record(jsonb)', 'execute');
end;
$$;

set local role anon;
do $$
begin
  begin
    perform public.google_meter_record('[{"sku":"directions","operation":"geocode","client":"legacy","outcome":"attempt"}]');
    assert false, 'anon recorded usage';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.google_usage_daily;
    assert false, 'anon read usage';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

-- Batches aggregate by label. The date is Pacific.
set local role service_role;
do $$
begin
  assert public.google_meter_record($j$[
    {"sku":"places_text_enterprise","operation":"food_search","client":"legacy","outcome":"attempt"},
    {"sku":"places_text_enterprise","operation":"food_search","client":"legacy","outcome":"success","status_class":"2xx","latency":"lt500"},
    {"sku":"directions","operation":"maps_legacy","client":"v2","outcome":"attempt","status_class":"none","latency":"none"},
    {"sku":"directions","operation":"maps_legacy","client":"v2","outcome":"failure","status_class":"timeout","latency":"ge5000"},
    {"sku":"static_maps","operation":"maps_legacy","client":"v2","outcome":"attempt"},
    {"sku":"static_maps","operation":"maps_legacy","client":"v2","outcome":"denied"}
  ]$j$) = 6;
  assert public.google_meter_record($j$[
    {"sku":"places_text_enterprise","operation":"food_search","client":"legacy","outcome":"attempt"},
    {"sku":"places_text_enterprise","operation":"food_search","client":"legacy","outcome":"attempt"}
  ]$j$) = 1;
end;
$$;
reset role;

do $$
begin
  assert (select count from public.google_usage_daily
          where sku = 'places_text_enterprise' and outcome = 'attempt') = 3;
  assert (select count(*) from public.google_usage_daily) = 6;
  assert (select bool_and(day = (now() at time zone 'America/Los_Angeles')::date)
          from public.google_usage_daily);
  assert (select count from public.google_usage_daily
          where sku = 'directions' and outcome = 'failure'
            and status_class = 'timeout' and latency = 'ge5000') = 1;
end;
$$;

-- Unknown labels and oversized or malformed batches are rejected whole.
do $$
declare
  bad jsonb;
  before bigint := (select sum(count) from public.google_usage_daily);
begin
  foreach bad in array array[
    '[{"sku":"places_text_enterprise","operation":"food_search","client":"legacy","outcome":"opened"}]',
    '[{"sku":"gemini","operation":"food_search","client":"legacy","outcome":"attempt"}]',
    '[{"sku":"directions","operation":"40.7128,-74.0060","client":"legacy","outcome":"attempt"}]',
    '[{"sku":"directions","operation":"geocode","client":"ios-17.2","outcome":"attempt"}]',
    '[{"sku":"directions","operation":"geocode","client":"legacy","outcome":"attempt","latency":"812ms"}]',
    '[{"sku":"directions","operation":"geocode","client":"legacy","outcome":"attempt"}, 1]',
    '{"sku":"directions"}',
    '[]'
  ]::jsonb[] loop
    begin
      perform public.google_meter_record(bad);
      assert false, 'accepted ' || bad::text;
    exception when check_violation or not_null_violation or raise_exception
                   or invalid_parameter_value then null;
    end;
  end loop;
  begin
    perform public.google_meter_record((select jsonb_agg(
      '{"sku":"directions","operation":"geocode","client":"legacy","outcome":"attempt"}'::jsonb)
      from generate_series(1, 17)));
    assert false, 'accepted 17 events';
  exception when raise_exception then null;
  end;
  assert (select sum(count) from public.google_usage_daily) = before;
end;
$$;

-- ===== G2 spend guard =====

-- Privileges: no phone role (nor the service role) can read or change
-- counters, caps or switches directly, or call the _at variant.
do $$
declare
  role text;
  tbl text;
  priv text;
begin
  foreach role in array array['anon', 'authenticated', 'service_role'] loop
    foreach tbl in array array['google_budget_switch', 'google_budget_skus',
                               'google_budget_operations', 'google_budget_usage'] loop
      foreach priv in array array['select', 'insert', 'update', 'delete'] loop
        assert not has_table_privilege(role, 'public.' || tbl, priv),
          format('%s can %s %s', role, priv, tbl);
      end loop;
    end loop;
    assert not has_function_privilege(role,
      'public.google_reserve_at(text,text,timestamptz)', 'execute'), role || ' can call _at';
  end loop;
  assert not has_function_privilege('anon', 'public.google_reserve(text,text)', 'execute');
  assert not has_function_privilege('authenticated', 'public.google_reserve(text,text)', 'execute');
  assert has_function_privilege('service_role', 'public.google_reserve(text,text)', 'execute');
  assert (select bool_and(relrowsecurity) from pg_class where oid in (
    'public.google_budget_switch'::regclass, 'public.google_budget_skus'::regclass,
    'public.google_budget_operations'::regclass, 'public.google_budget_usage'::regclass,
    'public.google_usage_daily'::regclass));
end;
$$;

set local role anon;
do $$
begin
  begin
    perform public.google_reserve('places_text_enterprise', 'food_search');
    assert false, 'anon reserved';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.google_budget_skus set mode = 'observe', daily_limit = null;
    assert false, 'anon changed a cap';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.google_budget_usage set attempts = 0;
    assert false, 'anon reset a counter';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.google_budget_switch set emergency_stop = false;
    assert false, 'anon flipped the switch';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

set local role authenticated;
do $$
begin
  begin
    perform public.google_reserve('places_text_enterprise', 'food_search');
    assert false, 'authenticated reserved';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.google_budget_operations values ('spot_find_2', true);
    assert false, 'authenticated enabled an operation';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from public.google_budget_usage;
    assert false, 'authenticated deleted counters';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

set local role service_role;
do $$
begin
  assert public.google_reserve('places_text_enterprise', 'food_search')
    = '{"allowed": true, "code": "ok", "mode": "observe", "retry_after": null}'::jsonb;
  begin
    update public.google_budget_skus set daily_limit = 1000000;
    assert false, 'service role changed a cap directly';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.google_reserve_at('places_text_enterprise', 'food_search', now());
    assert false, 'service role called _at';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

-- Seeds: shipped paths observe without limits; new optional paths are off.
-- Includes 20261213060000_route_and_spot.sql (places_details_ids observes,
-- walk_route is on); route_and_spot.sql covers those rows.
do $$
begin
  assert (select array_agg(sku order by sku) from public.google_budget_skus
          where mode = 'observe' and daily_limit is null and monthly_limit is null)
    = array['directions', 'places_details_ids', 'places_nearby_enterprise',
            'places_nearby_enterprise_atmosphere', 'places_text_enterprise',
            'places_text_enterprise_atmosphere', 'places_text_pro', 'static_maps'];
  assert (select array_agg(sku order by sku) from public.google_budget_skus where mode = 'off')
    = array['compute_routes_essentials', 'places_autocomplete',
            'places_details_enterprise', 'places_details_enterprise_atmosphere',
            'places_details_essentials', 'places_text_ids'];
  -- The meter accepts exactly the guard's SKUs.
  assert (select pg_get_constraintdef(oid) from pg_constraint
          where conrelid = 'public.google_usage_daily'::regclass and conname like '%sku_check')
    = (select pg_get_constraintdef(oid) from pg_constraint
       where conrelid = 'public.google_budget_skus'::regclass and conname like '%sku_check');
  assert (select array_agg(operation order by operation) from public.google_budget_operations
          where enabled)
    = array['directions_legacy', 'food_search', 'geocode', 'maps_legacy', 'walk_route'];
  assert (select array_agg(operation order by operation) from public.google_budget_operations
          where not enabled) = array['origin_suggest', 'route_preview', 'spot_details', 'spot_find'];
  assert not (select emergency_stop from public.google_budget_switch);
end;
$$;

truncate public.google_budget_usage;

-- Observe counts every attempt and allows past any limit.
update public.google_budget_skus set daily_limit = 1, monthly_limit = 1 where sku = 'directions';
do $$
declare
  r jsonb;
begin
  for i in 1..3 loop
    r := public.google_reserve_at('directions', 'directions_legacy', '2026-12-13 20:00Z');
    assert r = '{"allowed": true, "code": "ok", "mode": "observe", "retry_after": null}', r::text;
  end loop;
  assert (select attempts from public.google_budget_usage
          where sku = 'directions' and period = 'day' and starts = '2026-12-13') = 3;
  assert (select attempts from public.google_budget_usage
          where sku = 'directions' and period = 'month' and starts = '2026-12-01') = 3;
  assert (select sum(blocked) from public.google_budget_usage) = 0;
end;
$$;

-- A zero limit blocks, counts the block apart and says when to retry.
update public.google_budget_skus set mode = 'enforce', daily_limit = 0 where sku = 'static_maps';
do $$
declare
  r jsonb;
begin
  -- Noon Pacific. The next Pacific midnight is 12 hours away.
  r := public.google_reserve_at('static_maps', 'maps_legacy', '2026-12-13 20:00Z');
  assert r = '{"allowed": false, "code": "budget_exhausted", "retry_after": 43200}', r::text;
  assert (select (attempts, blocked) = (0, 1) from public.google_budget_usage
          where sku = 'static_maps' and period = 'day' and starts = '2026-12-13');
  assert (select (attempts, blocked) = (0, 1) from public.google_budget_usage
          where sku = 'static_maps' and period = 'month' and starts = '2026-12-01');
end;
$$;

-- Disabled operation and off SKU deny without spending a unit.
do $$
declare
  r jsonb;
begin
  r := public.google_reserve_at('places_text_pro', 'spot_find', '2026-12-13 20:00Z');
  assert r = '{"allowed": false, "code": "disabled", "retry_after": null}', r::text;
  update public.google_budget_operations set enabled = true where operation = 'spot_details';
  r := public.google_reserve_at('places_details_enterprise', 'spot_details', '2026-12-13 20:00Z');
  assert r->>'code' = 'disabled', r::text;
  assert (select sum(attempts) from public.google_budget_usage
          where sku in ('places_text_pro', 'places_details_enterprise')) = 0;
  assert (select sum(blocked) from public.google_budget_usage
          where sku in ('places_text_pro', 'places_details_enterprise') and period = 'day') = 2;
  update public.google_budget_operations set enabled = false where operation = 'spot_details';
end;
$$;

-- Daily rollover at Pacific midnight.
update public.google_budget_skus set mode = 'enforce', daily_limit = 2, monthly_limit = null
  where sku = 'places_nearby_enterprise';
do $$
declare
  r jsonb;
begin
  for i in 1..2 loop
    r := public.google_reserve_at('places_nearby_enterprise', 'food_search',
                                  '2026-12-13 23:59:00 America/Los_Angeles');
    assert r = '{"allowed": true, "code": "ok", "mode": "enforce", "retry_after": null}', r::text;
  end loop;
  r := public.google_reserve_at('places_nearby_enterprise', 'food_search',
                                '2026-12-13 23:59:00 America/Los_Angeles');
  assert r = '{"allowed": false, "code": "budget_exhausted", "retry_after": 60}', r::text;
  r := public.google_reserve_at('places_nearby_enterprise', 'food_search',
                                '2026-12-14 00:00:00 America/Los_Angeles');
  assert (r->>'allowed')::boolean, r::text;
  assert (select attempts from public.google_budget_usage
          where sku = 'places_nearby_enterprise' and period = 'day' and starts = '2026-12-14') = 1;
  assert (select (attempts, blocked) = (3, 1) from public.google_budget_usage
          where sku = 'places_nearby_enterprise' and period = 'month' and starts = '2026-12-01');
end;
$$;

-- Monthly rollover; with both caps full, wait for the later reset.
update public.google_budget_skus set mode = 'enforce', daily_limit = null, monthly_limit = 3
  where sku = 'places_text_enterprise';
do $$
declare
  r jsonb;
begin
  perform public.google_reserve_at('places_text_enterprise', 'food_search', '2026-12-15 12:00 America/Los_Angeles');
  perform public.google_reserve_at('places_text_enterprise', 'food_search', '2026-12-30 12:00 America/Los_Angeles');
  r := public.google_reserve_at('places_text_enterprise', 'food_search', '2026-12-31 23:00 America/Los_Angeles');
  assert (r->>'allowed')::boolean, r::text;
  r := public.google_reserve_at('places_text_enterprise', 'food_search', '2026-12-31 23:00 America/Los_Angeles');
  assert r = '{"allowed": false, "code": "budget_exhausted", "retry_after": 3600}', r::text;
  update public.google_budget_skus set daily_limit = 1 where sku = 'places_text_enterprise';
  r := public.google_reserve_at('places_text_enterprise', 'food_search', '2026-12-15 12:00 America/Los_Angeles');
  assert (r->>'retry_after')::integer = 16 * 86400 + 12 * 3600, r::text;
  r := public.google_reserve_at('places_text_enterprise', 'food_search', '2027-01-01 00:00 America/Los_Angeles');
  assert r = '{"allowed": true, "code": "ok", "mode": "enforce", "retry_after": null}', r::text;
  assert (select attempts from public.google_budget_usage
          where sku = 'places_text_enterprise' and period = 'month' and starts = '2027-01-01') = 1;
  assert (select (attempts, blocked) = (3, 2) from public.google_budget_usage
          where sku = 'places_text_enterprise' and period = 'month' and starts = '2026-12-01');
end;
$$;

-- DST. 8 March 2026 has 23 Pacific hours, 1 November 2026 has 25.
do $$
declare
  r jsonb;
begin
  r := public.google_reserve_at('static_maps', 'maps_legacy', '2026-03-08 08:30Z'); -- 00:30 PST
  assert (r->>'retry_after')::integer = 81000, r::text; -- to 00:00 PDT, 22.5 h
  r := public.google_reserve_at('static_maps', 'maps_legacy', '2026-03-08 07:59:59Z');
  assert (r->>'retry_after')::integer = 1, r::text;
  r := public.google_reserve_at('static_maps', 'maps_legacy', '2026-11-01 07:30Z'); -- 00:30 PDT
  assert (r->>'retry_after')::integer = 88200, r::text; -- to 00:00 PST, 24.5 h
  assert (select array_agg(starts order by starts) from public.google_budget_usage
          where sku = 'static_maps' and period = 'day' and starts < '2026-12-01')
    = array['2026-03-07', '2026-03-08', '2026-11-01']::date[];

  -- Month boundary on the DST day: 06:59:59Z is still October in Los Angeles.
  perform public.google_reserve_at('directions', 'maps_legacy', '2026-11-01 06:59:59Z');
  perform public.google_reserve_at('directions', 'maps_legacy', '2026-11-01 07:00:00Z');
  perform public.google_reserve_at('directions', 'maps_legacy', '2026-11-01 08:30Z'); -- 01:30 PDT
  perform public.google_reserve_at('directions', 'maps_legacy', '2026-11-01 09:30Z'); -- 01:30 PST
  assert (select array_agg((period, starts, attempts)::text order by period, starts)
          from public.google_budget_usage
          where sku = 'directions' and starts between '2026-10-01' and '2026-11-30')
    = array['(day,2026-10-31,1)', '(day,2026-11-01,3)',
            '(month,2026-10-01,1)', '(month,2026-11-01,3)'];
end;
$$;

-- Emergency switch denies even observe-mode legacy paths.
do $$
declare
  r jsonb;
begin
  update public.google_budget_switch set emergency_stop = true;
  r := public.google_reserve_at('places_text_pro', 'geocode', '2026-12-13 20:00Z');
  assert r = '{"allowed": false, "code": "disabled", "retry_after": null}', r::text;
  update public.google_budget_switch set emergency_stop = false;
  r := public.google_reserve_at('places_text_pro', 'geocode', '2026-12-13 20:00Z');
  assert (r->>'allowed')::boolean, r::text;
end;
$$;

-- Counters only move together: every month equals the sum of its days.
do $$
begin
  assert not exists (
    select from public.google_budget_usage m,
      lateral (select coalesce(sum(d.attempts), 0) as attempts,
                      coalesce(sum(d.blocked), 0) as blocked
               from public.google_budget_usage d
               where d.period = 'day' and d.sku = m.sku
                 and date_trunc('month', d.starts)::date = m.starts) days
    where m.period = 'month'
      and (m.attempts, m.blocked) is distinct from (days.attempts, days.blocked));
  assert (select count(*) from public.google_budget_usage where period = 'month') >= 8;
end;
$$;

-- Missing configuration denies without writing anything (fail closed).
do $$
declare
  rows bigint;
  r jsonb;
begin
  delete from public.google_budget_skus where sku = 'places_details_essentials';
  delete from public.google_budget_operations where operation = 'origin_suggest';
  rows := (select count(*) from public.google_budget_usage);
  foreach r in array array[
    public.google_reserve_at('places_details_essentials', 'spot_details', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_autocomplete', 'origin_suggest', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_text_enterprise_plus', 'food_search', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_text_pro', 'teleport', '2026-12-13 20:00Z'),
    public.google_reserve_at(null, 'geocode', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_text_pro', 'geocode', null)
  ] loop
    assert r = '{"allowed": false, "code": "not_configured", "retry_after": null}', r::text;
  end loop;
  delete from public.google_budget_switch;
  r := public.google_reserve_at('places_text_pro', 'geocode', '2026-12-13 20:00Z');
  assert r->>'code' = 'not_configured', r::text;
  assert (select count(*) from public.google_budget_usage) = rows;
  -- History cannot be dropped by deleting a SKU.
  begin
    delete from public.google_budget_skus where sku = 'directions';
    assert false, 'deleted a SKU with counters';
  exception when foreign_key_violation then null;
  end;
end;
$$;
rollback;
