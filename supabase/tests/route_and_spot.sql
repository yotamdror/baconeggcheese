-- Run after the migrations as postgres on an isolated local database
-- (supabase/tests/run-local.sh). Covers 20261213060000_route_and_spot.sql.
-- Everything rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.google_usage_daily, public.google_budget_usage;

-- Seeds: walk_route on, the IDs-only refresh SKU observes, previews and
-- spots stay off.
do $$
begin
  assert (select enabled from public.google_budget_operations where operation = 'walk_route');
  assert (select array_agg(operation order by operation) from public.google_budget_operations
          where operation in ('route_preview', 'spot_find', 'spot_details') and not enabled)
    = array['route_preview', 'spot_details', 'spot_find'];
  assert (select (mode, daily_limit, monthly_limit)
                   is not distinct from ('observe', null::integer, null::integer)
          from public.google_budget_skus where sku = 'places_details_ids');
  -- Paid SKUs the new paths would use keep their earlier modes.
  assert (select mode from public.google_budget_skus where sku = 'places_details_enterprise') = 'off';
  assert (select mode from public.google_budget_skus where sku = 'places_text_pro') = 'observe';
  assert (select mode from public.google_budget_skus where sku = 'static_maps') = 'observe';
  -- Exactly one SKU check per table, and the meter and guard agree on it.
  assert (select count(*) from pg_constraint
          where contype = 'c' and conname = 'google_usage_daily_sku_check'
            and conrelid = 'public.google_usage_daily'::regclass) = 1;
  assert (select count(*) from pg_constraint c join pg_attribute a
            on a.attrelid = c.conrelid and a.attname = 'sku' and c.conkey = array[a.attnum]
          where c.contype = 'c' and c.conrelid in ('public.google_usage_daily'::regclass,
                                                   'public.google_budget_skus'::regclass)) = 2;
  assert (select pg_get_constraintdef(oid) from pg_constraint
          where conname = 'google_usage_daily_sku_check')
    = (select pg_get_constraintdef(oid) from pg_constraint
       where conname = 'google_budget_skus_sku_check');
  assert (select pg_get_constraintdef(oid) from pg_constraint
          where conname = 'google_budget_skus_sku_check') like '%places_details_ids%';
end;
$$;

-- The check still rejects unknown SKUs on both tables.
do $$
begin
  begin
    insert into public.google_budget_skus (sku, mode) values ('places_details_pro', 'off');
    assert false, 'accepted an unknown SKU';
  exception when check_violation then null;
  end;
  begin
    insert into public.google_usage_daily (day, sku, operation, client, outcome, status_class, latency, count)
      values (current_date, 'places_details_ids_2', 'spot_details', 'v2', 'attempt', 'none', 'none', 1);
    assert false, 'meter accepted an unknown SKU';
  exception when check_violation then null;
  end;
end;
$$;

-- The meter takes the new labels through the service-role RPC.
set local role service_role;
do $$
begin
  assert public.google_meter_record($j$[
    {"sku":"directions","operation":"walk_route","client":"v2","outcome":"attempt"},
    {"sku":"directions","operation":"walk_route","client":"v2","outcome":"success","status_class":"2xx","latency":"lt500"},
    {"sku":"places_details_ids","operation":"spot_details","client":"v2","outcome":"denied"}
  ]$j$) = 3;
end;
$$;
reset role;

-- walk_route is allowed and counted on the directions SKU.
do $$
declare
  r jsonb;
begin
  r := public.google_reserve_at('directions', 'walk_route', '2026-12-13 20:00Z');
  assert r = '{"allowed": true, "code": "ok", "mode": "observe", "retry_after": null}', r::text;
  assert (select attempts from public.google_budget_usage
          where sku = 'directions' and period = 'day' and starts = '2026-12-13') = 1;
end;
$$;

-- Previews and spots are off: denied without spending a unit.
do $$
declare
  r jsonb;
begin
  foreach r in array array[
    public.google_reserve_at('static_maps', 'route_preview', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_text_pro', 'spot_find', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_details_ids', 'spot_details', '2026-12-13 20:00Z'),
    public.google_reserve_at('places_details_enterprise', 'spot_details', '2026-12-13 20:00Z')
  ] loop
    assert r = '{"allowed": false, "code": "disabled", "retry_after": null}', r::text;
  end loop;
  assert (select coalesce(sum(attempts), 0) from public.google_budget_usage
          where sku in ('static_maps', 'places_text_pro', 'places_details_ids',
                        'places_details_enterprise')) = 0;
  assert (select sum(blocked) from public.google_budget_usage
          where period = 'day' and sku in ('static_maps', 'places_text_pro',
                                           'places_details_ids', 'places_details_enterprise')) = 4;
end;
$$;

-- Turning spot_details on alone allows only the free refresh: the paid
-- Details SKU also needs a mode (GOOGLE_BUDGET.md).
do $$
declare
  r jsonb;
begin
  update public.google_budget_operations set enabled = true where operation = 'spot_details';
  r := public.google_reserve_at('places_details_ids', 'spot_details', '2026-12-13 20:00Z');
  assert (r->>'allowed')::boolean, r::text;
  r := public.google_reserve_at('places_details_enterprise', 'spot_details', '2026-12-13 20:00Z');
  assert r->>'code' = 'disabled', r::text;
  update public.google_budget_skus set mode = 'enforce', daily_limit = 1, monthly_limit = 30
    where sku = 'places_details_enterprise';
  r := public.google_reserve_at('places_details_enterprise', 'spot_details', '2026-12-13 20:00Z');
  assert r = '{"allowed": true, "code": "ok", "mode": "enforce", "retry_after": null}', r::text;
  r := public.google_reserve_at('places_details_enterprise', 'spot_details', '2026-12-13 20:00Z');
  assert r->>'code' = 'budget_exhausted', r::text;
end;
$$;

-- Switching walk_route off denies the v2 route (the phone keeps its estimate).
do $$
declare
  r jsonb;
begin
  update public.google_budget_operations set enabled = false where operation = 'walk_route';
  r := public.google_reserve_at('directions', 'walk_route', '2026-12-13 20:00Z');
  assert r->>'code' = 'disabled', r::text;
  r := public.google_reserve_at('directions', 'directions_legacy', '2026-12-13 20:00Z');
  assert (r->>'allowed')::boolean, r::text;
end;
$$;
rollback;
