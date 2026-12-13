-- Google request accounting for the Edge Functions (docs/lower-costs/google.md
-- G1-G2). Only the service role can call these RPCs. The phone never writes
-- counts, chooses a SKU or sees an allowance.

-- G1. Daily aggregate counts of outbound Google calls, keyed by billing SKU
-- (endpoint + field-mask tier). Labels only: no dish, typed text,
-- coordinates, route, place ID, session token, address or device ID.
-- `day` is the America/Los_Angeles date, matching Google's daily reset.
create table public.google_usage_daily (
  day date not null,
  sku text not null check (sku in (
    'places_text_enterprise_atmosphere', 'places_nearby_enterprise_atmosphere',
    'places_text_enterprise', 'places_nearby_enterprise', 'places_text_pro',
    'places_text_ids', 'places_details_enterprise_atmosphere',
    'places_details_enterprise', 'places_details_essentials',
    'places_autocomplete', 'directions', 'compute_routes_essentials',
    'static_maps')),
  operation text not null check (operation ~ '^[a-z][a-z0-9_]{1,31}$'),
  client text not null check (client in ('legacy', 'v2')),
  outcome text not null check (outcome in ('attempt', 'success', 'empty', 'failure', 'denied')),
  status_class text not null check (status_class in
    ('none', '1xx', '2xx', '3xx', '4xx', '5xx', 'other', 'timeout', 'network')),
  latency text not null check (latency in
    ('none', 'lt250', 'lt500', 'lt1000', 'lt2000', 'lt5000', 'ge5000')),
  count bigint not null check (count > 0),
  primary key (day, sku, operation, client, outcome, status_class, latency)
);
alter table public.google_usage_daily enable row level security;
revoke all on public.google_usage_daily from public, anon, authenticated, service_role;

-- One call per phone request, written after the response. Callers ignore
-- errors, so a rejected batch never affects the phone.
create function public.google_meter_record(p_events jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  today date := (clock_timestamp() at time zone 'America/Los_Angeles')::date;
  recorded integer;
begin
  if jsonb_typeof(p_events) is distinct from 'array'
      or jsonb_array_length(p_events) not between 1 and 16 then
    raise exception 'invalid meter batch';
  end if;
  insert into public.google_usage_daily as u
    (day, sku, operation, client, outcome, status_class, latency, count)
  select today, e.sku, e.operation, e.client, e.outcome,
         coalesce(e.status_class, 'none'), coalesce(e.latency, 'none'), count(*)
    from jsonb_to_recordset(p_events) as e(sku text, operation text, client text,
                                           outcome text, status_class text, latency text)
   group by e.sku, e.operation, e.client, e.outcome,
            coalesce(e.status_class, 'none'), coalesce(e.latency, 'none')
  on conflict (day, sku, operation, client, outcome, status_class, latency)
    do update set count = u.count + excluded.count;
  get diagnostics recorded = row_count;
  return recorded;
end;
$$;

revoke execute on function public.google_meter_record(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.google_meter_record(jsonb) to service_role;

-- G2. Shared spend guard. The Edge Function reserves one unit immediately
-- before each outbound Google fetch, including both legacy map subcalls.
-- Units are attempts: never refunded (a timeout may still be billed).
-- Separate from the food art quotas.

-- Global emergency switch: true denies every Google call.
create table public.google_budget_switch (
  id smallint primary key default 1 check (id = 1),
  emergency_stop boolean not null default false
);
insert into public.google_budget_switch default values;

-- Server-owned SKU set: every SKU in docs/lower-costs/economics.md. observe
-- counts and allows; enforce also applies the limits (null = no limit); off
-- denies. SKUs shipped paths use start in observe with no limits, including
-- the review-bearing Atmosphere SKUs so the Places mask can be rolled back
-- on its own. SKUs only new optional paths would use start off.
create table public.google_budget_skus (
  sku text primary key check (sku in (
    'places_text_enterprise_atmosphere', 'places_nearby_enterprise_atmosphere',
    'places_text_enterprise', 'places_nearby_enterprise', 'places_text_pro',
    'places_text_ids', 'places_details_enterprise_atmosphere',
    'places_details_enterprise', 'places_details_essentials',
    'places_autocomplete', 'directions', 'compute_routes_essentials',
    'static_maps')),
  mode text not null default 'off' check (mode in ('observe', 'enforce', 'off')),
  daily_limit integer check (daily_limit >= 0),
  monthly_limit integer check (monthly_limit >= 0)
);
insert into public.google_budget_skus (sku, mode) values
  ('places_text_enterprise_atmosphere', 'observe'),
  ('places_nearby_enterprise_atmosphere', 'observe'),
  ('places_text_enterprise', 'observe'), ('places_nearby_enterprise', 'observe'),
  ('places_text_pro', 'observe'), ('directions', 'observe'), ('static_maps', 'observe'),
  ('places_text_ids', 'off'), ('places_details_enterprise_atmosphere', 'off'),
  ('places_details_enterprise', 'off'), ('places_details_essentials', 'off'),
  ('places_autocomplete', 'off'), ('compute_routes_essentials', 'off');

-- Phone-facing features. Shipped apps' operations stay on; new optional
-- ones start off and need an explicit switch (and an enforced SKU ceiling).
create table public.google_budget_operations (
  operation text primary key check (operation ~ '^[a-z][a-z0-9_]{1,31}$'),
  enabled boolean not null default false
);
insert into public.google_budget_operations (operation, enabled) values
  ('food_search', true), ('directions_legacy', true), ('maps_legacy', true),
  ('geocode', true), ('spot_find', false), ('spot_details', false),
  ('route_preview', false), ('origin_suggest', false);

-- Counters per SKU and Pacific day or month. Allowed attempts and blocked
-- requests are kept apart. Deleting a SKU with history is refused.
create table public.google_budget_usage (
  sku text not null references public.google_budget_skus (sku),
  period text not null check (period in ('day', 'month')),
  starts date not null check (period = 'day' or extract(day from starts) = 1),
  attempts bigint not null default 0 check (attempts >= 0),
  blocked bigint not null default 0 check (blocked >= 0),
  primary key (sku, period, starts)
);

alter table public.google_budget_switch enable row level security;
alter table public.google_budget_skus enable row level security;
alter table public.google_budget_operations enable row level security;
alter table public.google_budget_usage enable row level security;
revoke all on public.google_budget_switch, public.google_budget_skus,
  public.google_budget_operations, public.google_budget_usage
  from public, anon, authenticated, service_role;

-- One transaction: lock switch, operation and SKU rows (stable order), then
-- the day and month counters; check both caps; increment both or neither.
-- Day and month boundaries come from p_now in America/Los_Angeles, Google's
-- daily reset. Anything missing denies (fail closed). Returns
-- {allowed, code, mode?, retry_after}. Not granted to anyone: tests pass
-- p_now to exercise rollover and DST; google_reserve passes database time.
create function public.google_reserve_at(p_sku text, p_operation text, p_now timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  stopped boolean;
  op_enabled boolean;
  cfg public.google_budget_skus;
  local_now timestamp := p_now at time zone 'America/Los_Angeles';
  day_start date := local_now::date;
  month_start date := date_trunc('month', local_now)::date;
  day_used bigint;
  month_used bigint;
  wait_seconds numeric;
begin
  select emergency_stop into stopped from public.google_budget_switch
    where id = 1 for share;
  if found and p_now is not null then
    select enabled into op_enabled from public.google_budget_operations
      where operation = p_operation for share;
  end if;
  if op_enabled is not null then
    select * into cfg from public.google_budget_skus where sku = p_sku for update;
  end if;
  if cfg.sku is null then
    return jsonb_build_object('allowed', false, 'code', 'not_configured', 'retry_after', null);
  end if;

  insert into public.google_budget_usage (sku, period, starts)
    values (p_sku, 'day', day_start), (p_sku, 'month', month_start)
    on conflict do nothing;
  select attempts into day_used from public.google_budget_usage
    where sku = p_sku and period = 'day' and starts = day_start for update;
  select attempts into month_used from public.google_budget_usage
    where sku = p_sku and period = 'month' and starts = month_start for update;

  if stopped or not op_enabled or cfg.mode = 'off' then
    update public.google_budget_usage set blocked = blocked + 1
      where sku = p_sku and ((period = 'day' and starts = day_start)
                          or (period = 'month' and starts = month_start));
    return jsonb_build_object('allowed', false, 'code', 'disabled', 'retry_after', null);
  end if;

  if cfg.mode = 'enforce' then
    -- Seconds until every exhausted period has reset.
    wait_seconds := greatest(
      case when month_used >= cfg.monthly_limit then extract(epoch from
        ((month_start + interval '1 month')::timestamp at time zone 'America/Los_Angeles') - p_now) end,
      case when day_used >= cfg.daily_limit then extract(epoch from
        ((day_start + 1)::timestamp at time zone 'America/Los_Angeles') - p_now) end);
    if wait_seconds is not null then
      update public.google_budget_usage set blocked = blocked + 1
        where sku = p_sku and ((period = 'day' and starts = day_start)
                            or (period = 'month' and starts = month_start));
      return jsonb_build_object('allowed', false, 'code', 'budget_exhausted',
                                'retry_after', greatest(1, ceil(wait_seconds))::integer);
    end if;
  end if;

  update public.google_budget_usage set attempts = attempts + 1
    where sku = p_sku and ((period = 'day' and starts = day_start)
                        or (period = 'month' and starts = month_start));
  return jsonb_build_object('allowed', true, 'code', 'ok', 'mode', cfg.mode, 'retry_after', null);
end;
$$;

create function public.google_reserve(p_sku text, p_operation text) returns jsonb
language sql volatile security definer set search_path = '' as $$
  select public.google_reserve_at(p_sku, p_operation, clock_timestamp());
$$;

revoke execute on function public.google_reserve_at(text, text, timestamptz),
  public.google_reserve(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.google_reserve(text, text) to service_role;
