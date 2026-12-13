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
    'places_details_enterprise', 'places_details_essentials',
    'places_autocomplete', 'places_text_ids', 'directions', 'static_maps')),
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
