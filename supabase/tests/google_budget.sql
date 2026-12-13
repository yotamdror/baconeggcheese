-- Run after the migrations as postgres on an isolated local database
-- (supabase/tests/run-local.sh). Everything rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.google_usage_daily;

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
rollback;
